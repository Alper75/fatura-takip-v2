import express from 'express';
import nodemailer from 'nodemailer';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { client } from '../db.js';
import { authMiddleware, permissionMiddleware } from '../auth.js';
import { n } from '../utils/shared.js';

const router = express.Router();
const teklifPerm = permissionMiddleware('teklifSiparis');

const escapeHtml = (str) => String(str ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

async function attachChildItems(rows, childTable, fkCol) {
  if (!rows || rows.length === 0) return [];
  const ids = rows.map(r => r.id).filter(id => id !== undefined && id !== null);
  const itemsByParent = new Map();
  const CHUNK = 150;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const slice = ids.slice(i, i + CHUNK);
    const ph = slice.map(() => '?').join(',');
    const childRs = await client.execute({
      sql: `SELECT * FROM ${childTable} WHERE ${fkCol} IN (${ph}) ORDER BY id ASC`,
      args: slice
    });
    for (const c of childRs.rows || []) {
      const key = String(c[fkCol]);
      if (!itemsByParent.has(key)) itemsByParent.set(key, []);
      itemsByParent.get(key).push(c);
    }
  }
  return rows.map(r => ({ ...r, kalemler: itemsByParent.get(String(r.id)) || [] }));
}

async function generateNextDocNo(table, col, prefix, companyId) {
  const rs = await client.execute({
    sql: `SELECT ${col} as doc_no FROM ${table} WHERE company_id = ? AND ${col} LIKE ?`,
    args: [companyId, `${prefix}%`]
  });
  let maxSeq = 0;
  for (const r of rs.rows || []) {
    const raw = String(r.doc_no || '').slice(prefix.length);
    const num = parseInt(raw, 10);
    if (Number.isFinite(num) && num > maxSeq) maxSeq = num;
  }
  return `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;
}

router.get('/api/teklifler', authMiddleware, teklifPerm, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: 'SELECT * FROM teklifler WHERE company_id = ? ORDER BY created_at DESC',
      args: [req.user.companyId]
    });
    const data = await attachChildItems(rs.rows || [], 'teklif_kalemleri', 'teklif_id');
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/teklifler', authMiddleware, teklifPerm, async (req, res) => {
  const { tarih, vade_tarihi, cari_id, musteri_adi, musteri_vkn, musteri_vergi_dairesi, musteri_adres, musteri_eposta, musteri_telefon, notlar, kalemler } = req.body;
  const companyId = req.user.companyId;
  const safeKalemler = Array.isArray(kalemler) ? kalemler : [];

  try {
    // 1. Otomatik No Üret: TK-YYYY-XXXX (silinen kayıtlardan etkilenmemesi için MAX sıra no kullanır)
    const year = new Date().getFullYear();
    const teklifNo = await generateNextDocNo('teklifler', 'teklif_no', `TK-${year}-`, companyId);

    // 2. Onay Token Üret ve kalem toplamlarını sunucu tarafında doğrula/hesapla
    const token = crypto.randomBytes(32).toString('hex');
    const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const verifiedKalemler = safeKalemler.map((k) => {
      const miktar = Math.max(0, Number(k.miktar) || 0);
      const birimFiyat = Math.max(0, Number(k.birim_fiyat) || 0);
      const iskontoOrani = Math.min(100, Math.max(0, Number(k.iskonto_orani) || 0));
      const bruto = miktar * birimFiyat;
      const iskontoTutari =
        k.iskonto_tutari !== undefined && k.iskonto_tutari !== null && Number(k.iskonto_tutari) > 0
          ? Math.min(bruto, Number(k.iskonto_tutari))
          : round2(bruto * (iskontoOrani / 100));
      const kdvOrani = k.kdv_orani !== undefined && k.kdv_orani !== null ? Math.max(0, Number(k.kdv_orani)) : 20;
      const netMatrah = Math.max(0, bruto - iskontoTutari);
      const serverToplam = round2(netMatrah * (1 + kdvOrani / 100));
      return { ...k, miktar, birim_fiyat: birimFiyat, iskonto_orani: iskontoOrani, iskonto_tutari: iskontoTutari, kdv_orani: kdvOrani, toplam_tutar: serverToplam };
    });
    const totalTutar = round2(verifiedKalemler.reduce((sum, k) => sum + k.toplam_tutar, 0));

    const result = await client.execute({
      sql: `INSERT INTO teklifler (teklif_no, tarih, vade_tarihi, cari_id, musteri_adi, musteri_vkn, musteri_vergi_dairesi, musteri_adres, musteri_eposta, musteri_telefon, toplam_tutar, durum, notlar, onay_token, company_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [teklifNo, n(tarih) || new Date().toISOString().split('T')[0], n(vade_tarihi), n(cari_id), n(musteri_adi), n(musteri_vkn), n(musteri_vergi_dairesi), n(musteri_adres), n(musteri_eposta), n(musteri_telefon), totalTutar, 'Bekliyor', n(notlar), token, companyId]
    });

    const teklifId = Number(result.lastInsertRowid);

    // 3. Kalemleri Ekle
    if (verifiedKalemler.length > 0) {
      const stmts = verifiedKalemler.map(k => ({
        sql: `INSERT INTO teklif_kalemleri (teklif_id, urun_id, urun_adi, miktar, birim, birim_fiyat, iskonto_orani, iskonto_tutari, kdv_orani, toplam_tutar)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
           teklifId, n(k.urun_id), n(k.urun_adi), n(k.miktar), n(k.birim) || 'Adet',
           n(k.birim_fiyat), k.iskonto_orani, k.iskonto_tutari,
           k.kdv_orani, k.toplam_tutar
        ]
      }));
      await client.batch(stmts, "write");
    }

    res.json({ success: true, id: teklifId, teklif_no: teklifNo, toplam_tutar: totalTutar, token });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.put('/api/teklifler/:id', authMiddleware, teklifPerm, async (req, res) => {
  const { id } = req.params;
  const { durum, notlar } = req.body;
  try {
    await client.execute({
      sql: 'UPDATE teklifler SET durum = COALESCE(?, durum), notlar = COALESCE(?, notlar) WHERE id = ? AND company_id = ?',
      args: [n(durum), n(notlar), id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/api/teklifler/:id', authMiddleware, teklifPerm, async (req, res) => {
  try {
    const checkRs = await client.execute({
      sql: 'SELECT id FROM teklifler WHERE id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    if (checkRs.rows.length > 0) {
      await client.batch([
        { sql: 'DELETE FROM teklif_kalemleri WHERE teklif_id = ? AND teklif_id IN (SELECT id FROM teklifler WHERE company_id = ?)', args: [req.params.id, req.user.companyId] },
        { sql: 'DELETE FROM teklifler WHERE id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] }
      ], 'write');
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// --- PUBLIC TEKLIF ROUTES ---
router.get('/api/public/teklif/:token', async (req, res) => {
  const { token } = req.params;
  try {
    const rs = await client.execute({
      sql: 'SELECT * FROM teklifler WHERE onay_token = ?',
      args: [token]
    });
    const t = rs.rows[0];
    if (!t) return res.status(404).json({ success: false, message: 'Teklif bulunamadı.' });

    const kalemlerRs = await client.execute({
      sql: 'SELECT * FROM teklif_kalemleri WHERE teklif_id = ?',
      args: [t.id]
    });

    const companyRs = await client.execute({
      sql: 'SELECT id, name, address, tax_no, email FROM companies WHERE id = ?',
      args: [t.company_id]
    });

    res.json({ success: true, teklif: t, kalemler: kalemlerRs.rows, company: companyRs.rows[0] });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/public/teklif/:token/approve', async (req, res) => {
  const { token } = req.params;
  try {
    const rsT = await client.execute({
      sql: 'SELECT * FROM teklifler WHERE onay_token = ?',
      args: [token]
    });
    const t = rsT.rows[0];
    if (!t) return res.status(404).json({ success: false, message: 'Teklif bulunamadı.' });
    if (t.durum !== 'Bekliyor') return res.status(400).json({ success: false, message: 'Bu teklif zaten işlem görmüş.' });

    // Atomik durum kilidi (aynı anda çift tıklamada 2 sipariş oluşmasını engeller)
    const claimRs = await client.execute({
      sql: "UPDATE teklifler SET durum = 'Onaylandı (Siparişe Dönüştü)' WHERE id = ? AND durum = 'Bekliyor'",
      args: [t.id]
    });
    if (!claimRs.rowsAffected) {
      return res.status(400).json({ success: false, message: 'Bu teklif zaten işlem görmüş.' });
    }

    // 2. Sipariş No Üret: S-YYYY-XXXX (MAX sıra numarası üzerinden)
    const year = new Date().getFullYear();
    const siparisNo = await generateNextDocNo('siparisler', 'siparis_no', `S-${year}-`, t.company_id);

    // 3. Sipariş Oluştur
    const resS = await client.execute({
      sql: `INSERT INTO siparisler (siparis_no, teklif_id, tarih, cari_id, musteri_adi, toplam_tutar, durum, company_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [siparisNo, t.id, new Date().toISOString().split('T')[0], n(t.cari_id), n(t.musteri_adi), t.toplam_tutar, 'Bekliyor', t.company_id]
    });
    const siparisId = Number(resS.lastInsertRowid);

    // 4. Sipariş Kalemlerini İskonto Bilgileriyle Birlikte Aktar
    const kalemlerRs = await client.execute({
      sql: 'SELECT * FROM teklif_kalemleri WHERE teklif_id = ?',
      args: [t.id]
    });

    const sipStmts = (kalemlerRs.rows || []).map(k => ({
      sql: `INSERT INTO siparis_kalemleri (siparis_id, urun_id, urun_adi, miktar, birim, birim_fiyat, iskonto_orani, iskonto_tutari, kdv_orani, toplam_tutar)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        siparisId,
        n(k.urun_id),
        n(k.urun_adi),
        n(k.miktar),
        n(k.birim) || 'Adet',
        n(k.birim_fiyat),
        Number(k.iskonto_orani) || 0,
        Number(k.iskonto_tutari) || 0,
        k.kdv_orani !== undefined && k.kdv_orani !== null ? Number(k.kdv_orani) : 20,
        n(k.toplam_tutar)
      ]
    }));
    if (sipStmts.length > 0) {
      await client.batch(sipStmts, "write");
    }

    res.json({ success: true, siparis_no: siparisNo });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/public/teklif/:token/reject', async (req, res) => {
  const { token } = req.params;
  const { reason } = req.body || {};
  try {
    const rsT = await client.execute({
      sql: 'SELECT id, durum, notlar FROM teklifler WHERE onay_token = ?',
      args: [token]
    });
    const t = rsT.rows[0];
    if (!t) return res.status(404).json({ success: false, message: 'Teklif bulunamadı.' });
    if (t.durum !== 'Bekliyor') return res.status(400).json({ success: false, message: 'Bu teklif zaten işlem görmüş.' });

    const updatedNotes = reason
      ? `${t.notlar ? t.notlar + '\n' : ''}[Müşteri Red Notu]: ${String(reason).trim()}`
      : t.notlar;

    await client.execute({
      sql: "UPDATE teklifler SET durum = 'Reddedildi', notlar = ? WHERE id = ? AND durum = 'Bekliyor'",
      args: [updatedNotes, t.id]
    });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// --- ORDERS (SIPARISLER) ---
router.get('/api/siparisler', authMiddleware, teklifPerm, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: `SELECT s.*, t.musteri_vkn, t.musteri_vergi_dairesi, t.musteri_adres, t.notlar
            FROM siparisler s
            LEFT JOIN teklifler t ON s.teklif_id = t.id
            WHERE s.company_id = ?
            ORDER BY s.created_at DESC`,
      args: [req.user.companyId]
    });
    const data = await attachChildItems(rs.rows || [], 'siparis_kalemleri', 'siparis_id');
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.put('/api/siparisler/:id', authMiddleware, teklifPerm, async (req, res) => {
  const { id } = req.params;
  const { durum } = req.body;
  try {
    await client.execute({
      sql: 'UPDATE siparisler SET durum = ? WHERE id = ? AND company_id = ?',
      args: [durum, id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/api/siparisler/:id', authMiddleware, teklifPerm, async (req, res) => {
  try {
    const checkRs = await client.execute({
      sql: 'SELECT id FROM siparisler WHERE id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    if (checkRs.rows.length > 0) {
      await client.batch([
        { sql: 'DELETE FROM siparis_kalemleri WHERE siparis_id = ? AND siparis_id IN (SELECT id FROM siparisler WHERE company_id = ?)', args: [req.params.id, req.user.companyId] },
        { sql: 'DELETE FROM siparisler WHERE id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] }
      ], 'write');
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// --- LUCA HESAP PLANI ENTEGRASYONU ---

router.post('/api/teklifler/:id/send-email', authMiddleware, teklifPerm, async (req, res) => {
  const { to, subject, message } = req.body;
  const { id } = req.params;
  
  try {
    // 1. SMTP Ayarlarını Çek
    const configRs = await client.execute({
      sql: "SELECT setting_key, setting_value FROM company_settings WHERE company_id = ? AND setting_key IN ('smtp_host','smtp_port','smtp_user','smtp_pass', 'smtp_secure')",
      args: [req.user.companyId]
    });
    
    let config = {};
    configRs.rows.forEach(r => { config[r.setting_key] = r.setting_value; });
    
    if (!config.smtp_host || !config.smtp_user || !config.smtp_pass) {
      return res.status(400).json({ success: false, message: 'SMTP ayarları eksik. Lütfen önce "Ayarlar" sekmesinden e-posta bilgilerinizi tanımlayın.' });
    }

    // 2. Teklif token bilgisini ve şirket bilgisini çek (Gerekirse link olarak konacak, zaten ön yüzden hazır metin dönüyor ama backend de bilebilir)
    const teklifRs = await client.execute({
      sql: 'SELECT onay_token FROM teklifler WHERE id = ? AND company_id = ?',
      args: [id, req.user.companyId]
    });
    
    if (!teklifRs.rows.length) return res.status(404).json({ success: false, message: 'Teklif bulunamadı.' });
    
    const transporter = nodemailer.createTransport({
      host: config.smtp_host,
      port: parseInt(config.smtp_port) || 465,
      secure: config.smtp_secure === 'true' || config.smtp_port == '465',
      auth: {
        user: config.smtp_user,
        pass: config.smtp_pass
      }
    });

    const mailOptions = {
      from: config.smtp_user,
      to,
      subject,
      text: message,
      html: escapeHtml(message).replace(/\r?\n/g, '<br/>')
    };

    const info = await transporter.sendMail(mailOptions);
    res.json({ success: true, info });

  } catch (e) {
    console.error("Mail Send Error: ", e);
    res.status(500).json({ success: false, message: e.message || "E-posta gönderilirken teknik bir hata oluştu." });
  }
});


export default router;
