import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { uploadsDir, isEphemeralFs } from '../utils/shared.js';

export { uploadsDir, isEphemeralFs };

// Otomatik klasörleri güvenli şekilde hazırla (salt-okunur dosya sisteminde çökmeyi önle)
const folders = ['faturalar', 'fisler', 'dekontlar', 'mutabakat'];
for (const f of folders) {
  try {
    const p = path.join(uploadsDir, f);
    if (!fs.existsSync(p)) {
      fs.mkdirSync(p, { recursive: true });
    }
  } catch (err) {
    console.warn(`[FileStorage] Klasör hazırlama uyarısı (${f}):`, err.message);
  }
}

function extToMime(ext) {
  const e = String(ext || '').toLowerCase();
  if (e === 'jpg' || e === 'jpeg') return 'image/jpeg';
  if (e === 'png') return 'image/png';
  if (e === 'webp') return 'image/webp';
  if (e === 'xml') return 'application/xml';
  if (e === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (e === 'xls') return 'application/vnd.ms-excel';
  return 'application/pdf';
}

/**
 * Base64 veriyi kalıcı sunucu diskine kaydeder ve erişim URL'ini (/uploads/...) döner.
 * Eğer ortam geçici diskli (Cloud Run / GAE / Vercel ve PERSISTENT_UPLOADS_DIR tanımsız) ise,
 * yeni deploy sonrası PDF/fiş kaybı yaşanmaması için veriyi güvenli data: URI olarak korur.
 */
export function saveBase64File(dataUriOrBase64, originalName = 'belge.pdf', folder = 'faturalar') {
  if (!dataUriOrBase64 || typeof dataUriOrBase64 !== 'string') return null;

  if (
    dataUriOrBase64.startsWith('/uploads/') ||
    dataUriOrBase64.startsWith('http://') ||
    dataUriOrBase64.startsWith('https://')
  ) {
    return dataUriOrBase64;
  }

  let base64Data = dataUriOrBase64;
  let ext = 'pdf';

  const match = dataUriOrBase64.match(/^data:([a-zA-Z0-9/+.-]+)(?:;[^,]*)?;base64,(.+)$/s);
  if (match) {
    const mime = match[1].toLowerCase();
    base64Data = match[2];
    if (mime.includes('pdf')) ext = 'pdf';
    else if (mime.includes('jpeg') || mime.includes('jpg')) ext = 'jpg';
    else if (mime.includes('png')) ext = 'png';
    else if (mime.includes('xml')) ext = 'xml';
    else if (mime.includes('webp')) ext = 'webp';
    else if (mime.includes('sheet') || mime.includes('excel')) ext = 'xlsx';
  } else if (originalName && originalName.includes('.')) {
    ext = originalName.split('.').pop().toLowerCase();
  }

  if (isEphemeralFs) {
    return match ? dataUriOrBase64 : `data:${extToMime(ext)};base64,${base64Data}`;
  }

  try {
    const cleanBaseName = (originalName || `belge.${ext}`)
      .replace(/[^a-zA-Z0-9_.-]/g, '_')
      .replace(new RegExp(`\\.${ext}$`, 'i'), '')
      .slice(0, 60);

    const uniqueFileName = `${Date.now()}_${crypto.randomBytes(8).toString('hex')}_${cleanBaseName}.${ext}`;
    const safeFolder = path.basename(String(folder || 'faturalar'));
    const targetDir = path.join(uploadsDir, safeFolder);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    const fullPath = path.join(targetDir, uniqueFileName);
    const buffer = Buffer.from(base64Data, 'base64');
    fs.writeFileSync(fullPath, buffer);

    return `/uploads/${safeFolder}/${uniqueFileName}`;
  } catch (error) {
    console.error('[FileStorage] Dosya kaydetme hatası:', error.message);
    return match ? dataUriOrBase64 : `data:${extToMime(ext)};base64,${base64Data}`;
  }
}

/**
 * Buffer veriyi doğrudan kalıcı sunucu diskine kaydeder.
 * Geçici dosya sistemlerinde (Cloud Run vb.) veri kaybını önlemek için data: URI döner.
 */
export function saveBufferFile(buffer, fileName = 'belge.pdf', folder = 'faturalar') {
  if (!buffer || !Buffer.isBuffer(buffer)) return null;

  const ext = fileName.includes('.') ? fileName.split('.').pop().toLowerCase() : 'pdf';
  if (isEphemeralFs) {
    return `data:${extToMime(ext)};base64,${buffer.toString('base64')}`;
  }

  try {
    const cleanBaseName = fileName
      .replace(/[^a-zA-Z0-9_.-]/g, '_')
      .replace(new RegExp(`\\.${ext}$`, 'i'), '')
      .slice(0, 60);
    const uniqueFileName = `${Date.now()}_${crypto.randomBytes(8).toString('hex')}_${cleanBaseName}.${ext}`;

    const safeFolder = path.basename(String(folder || 'faturalar'));
    const targetDir = path.join(uploadsDir, safeFolder);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    const fullPath = path.join(targetDir, uniqueFileName);
    fs.writeFileSync(fullPath, buffer);

    return `/uploads/${safeFolder}/${uniqueFileName}`;
  } catch (error) {
    console.error('[FileStorage] Buffer kaydetme hatası:', error.message);
    return `data:${extToMime(ext)};base64,${buffer.toString('base64')}`;
  }
}

/**
 * Metin/HTML içeriğini sunucu diskine kaydeder (Örn. GİB fatura HTML önbelleği)
 */
export function saveTextFile(content, fileName, folder = 'faturalar') {
  if (!content) return null;
  try {
    const safeFolder = path.basename(String(folder || 'faturalar'));
    const safeName = path.basename(String(fileName || 'belge.html')).replace(/[^a-zA-Z0-9_.-]/g, '_');
    const targetDir = path.join(uploadsDir, safeFolder);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    const fullPath = path.join(targetDir, safeName);
    fs.writeFileSync(fullPath, content, 'utf8');
    return `/uploads/${safeFolder}/${safeName}`;
  } catch (error) {
    console.error('[FileStorage] Metin dosyası kaydetme hatası:', error.message);
    return null;
  }
}

/**
 * Sunucu diskinde kayıtlı metin dosyasını okur
 */
export function getTextFileIfExists(fileName, folder = 'faturalar') {
  try {
    const safeFolder = path.basename(String(folder || 'faturalar'));
    const safeName = path.basename(String(fileName || '')).replace(/[^a-zA-Z0-9_.-]/g, '_');
    if (!safeName) return null;
    const fullPath = path.join(uploadsDir, safeFolder, safeName);
    if (fs.existsSync(fullPath)) {
      return fs.readFileSync(fullPath, 'utf8');
    }
  } catch { }
  return null;
}
