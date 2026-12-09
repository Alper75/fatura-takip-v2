import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { XMLParser } from 'fast-xml-parser';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// api/utils/shared.js -> api/uploads
const apiDir = path.resolve(__dirname, '..');

// Cloud Run (K_SERVICE), App Engine (GAE_ENV) veya Vercel'de kalıcı disk (PERSISTENT_UPLOADS_DIR) bağlı değilse
// container dosya sistemi geçicidir (yeni deploy veya ölçeklemede sıfırlanır).
export const isEphemeralFs = Boolean(
  (process.env.K_SERVICE || process.env.GAE_ENV || process.env.VERCEL) &&
  !process.env.PERSISTENT_UPLOADS_DIR
);

export const uploadsDir = process.env.PERSISTENT_UPLOADS_DIR
  ? path.resolve(process.env.PERSISTENT_UPLOADS_DIR)
  : (isEphemeralFs ? '/tmp/uploads' : path.join(apiDir, 'uploads'));

try {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
} catch (err) {
  console.warn('[Shared] uploadsDir oluşturulamadı:', err.message);
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
    } catch {}
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const safeOrig = String(file.originalname || 'file').replace(/[^a-zA-Z0-9_.-]/g, '_');
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${safeOrig}`);
  }
});

export const upload = multer({ storage });

export const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
});

// JSON.stringify undefined değerleri yoksaydığı için, req.body'den gelen undefined'ları null'a çevirir
// SQLite TypeError fırlatmasını (Bind parameter is undefined) engeller.
export const n = (val) => {
  if (val === undefined || val === null || val === '' || (typeof val === 'number' && isNaN(val))) return null;
  return val;
};
