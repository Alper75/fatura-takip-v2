import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { client } from '../db.js';
import { authMiddleware } from '../auth.js';
import { uploadsDir, n } from '../utils/shared.js';

const router = express.Router();

const anyOkcPermission = (req, res, next) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Unauthorized' });
  if (req.user.role === 'super_admin' || req.user.role === 'admin') return next();
  const p = req.user.permissions || {};
  if (p.alisFaturalari === true || p.satisFaturalari === true || p.muhasebeLuca === true) return next();
  return res.status(403).json({ success: false, message: 'Bu işlem için yetkiniz bulunmamaktadır (alisFaturalari/satisFaturalari/muhasebeLuca).' });
};

const num = (v) => {
  const parsed = Number(v);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
};

function saveDataUrlToDisk(dataUrl, companyId, originalName = 'belge.jpg') {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;

  const mime = match[1];
  const base64Data = match[2];
  let ext = '.jpg';
  if (mime.includes('png')) ext = '.png';
  else if (mime.includes('webp')) ext = '.webp';
  else if (mime.includes('pdf')) ext = '.pdf';

  const okcDir = path.join(uploadsDir, 'okc', String(companyId));
  if (!fs.existsSync(okcDir)) {
    fs.mkdirSync(okcDir, { recursive: true });
  }

  const safeBase = String(originalName || 'belge').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
  const fileName = `${Date.now()}-${crypto.randomBytes(5).toString('hex')}-${safeBase}${ext}`;
  const fullPath = path.join(okcDir, fileName);
  fs.writeFileSync(fullPath, Buffer.from(base64Data, 'base64'));
  return `/uploads/okc/${companyId}/${fileName}`;
}

function mapRow(row) {
  return {
    id: row.id,
    companyId: row.company_id,
    belgeTipi: row.belge_tipi || 'okc_fis',
    tarih: row.tarih || '',
    saat: row.saat || '',
    belgeNo: row.belge_no || '',
    zNo: row.z_no || '',
    ekuNo: row.eku_no || '',
    vknTckn: row.vkn_tckn || '',
    unvan: row.unvan || '',
    isyeriAdi: row.isyeri_adi || '',
    matrah: Number(row.matrah) || 0,
    kdvTutari: Number(row.kdv_tutari) || 0,
    toplamTutar: Number(row.toplam_tutar) || 0,
    kdv0Matrah: Number(row.kdv0_matrah) || 0,
    kdv1Matrah: Number(row.kdv1_matrah) || 0,
    kdv1Tutar: Number(row.kdv1_tutar) || 0,
    kdv10Matrah: Number(row.kdv10_matrah) || 0,
    kdv10Tutar: Number(row.kdv10_tutar) || 0,
    kdv20Matrah: Number(row.kdv20_matrah) || 0,
    kdv20Tutar: Number(row.kdv20_tutar) || 0,
    nakitTutar: Number(row.nakit_tutar) || 0,
    krediKartiTutar: Number(row.kredi_karti_tutar) || 0,
    yemekKartiTutar: Number(row.yemek_karti_tutar) || 0,
    odemeYontemi: row.odeme_yontemi || 'NAKIT',
    giderSatisHesapKodu: row.gider_satis_hesap_kodu || (row.belge_tipi === 'z_raporu' ? '600.01' : '770.01'),
    kasaHesapKodu: row.kasa_hesap_kodu || '100.01',
    posHesapKodu: row.pos_hesap_kodu || '108.01',
    karsiHesapKodu: row.karsi_hesap_kodu || '100.01',
    aciklama: row.aciklama || '',
    okumaYontemi: row.okuma_yontemi || 'yerel_ocr',
    ocrGuven: Number(row.ocr_guven) || 0,
    hamOcrMetni: row.ham_ocr_metni || '',
    dosyaAdi: row.dosya_adi || '',
    dosyaYolu: row.dosya_yolu || '',
    durum: row.durum || 'bekliyor',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Sunucu içi ücretsiz RapidOCR (PaddleOCR PP-OCRv4) proxy uç noktası
router.post('/api/okc/local-ocr', authMiddleware, anyOkcPermission, async (req, res) => {
  const imageDataUrl = req.body?.imageDataUrl || '';
  if (!imageDataUrl || typeof imageDataUrl !== 'string') {
    return res.status(400).json({ success: false, message: 'Görsel verisi gerekli.' });
  }
  const ocrUrl = process.env.OCR_SERVICE_URL || 'http://127.0.0.1:8088/ocr';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const resp = await fetch(ocrUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageBase64: imageDataUrl }),
        signal: controller.signal
      });
      if (!resp.ok) {
        return res.status(502).json({ success: false, fallback: true, message: `OCR servisi HTTP ${resp.status}` });
      }
      const data = await resp.json();
      if (!data?.success) {
        return res.status(502).json({ success: false, fallback: true, message: data?.message || 'OCR yanıtı başarısız' });
      }
      return res.json(data);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return res.status(503).json({
      success: false,
      fallback: true,
      message: `Sunucu OCR erişilemiyor: ${err.message}`
    });
  }
});

// Liste
router.get('/api/okc-records', authMiddleware, anyOkcPermission, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { belgeTipi } = req.query;

    let sql = 'SELECT * FROM okc_fis_z_raporlari WHERE company_id = ?';
    const args = [companyId];

    if (belgeTipi && (belgeTipi === 'okc_fis' || belgeTipi === 'z_raporu')) {
      sql += ' AND belge_tipi = ?';
      args.push(belgeTipi);
    }

    sql += ' ORDER BY COALESCE(tarih, created_at) DESC, created_at DESC LIMIT 1000';
    const rs = await client.execute({ sql, args });
    res.json({ success: true, data: rs.rows.map(mapRow) });
  } catch (err) {
    console.error('[OKC] List error:', err);
    res.status(500).json({ success: false, message: 'ÖKC/Z Raporu kayıtları getirilemedi: ' + err.message });
  }
});

// Yeni Kayıt Ekle
router.post('/api/okc-records', authMiddleware, anyOkcPermission, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const b = req.body || {};
    const id = b.id || `okc_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const belgeTipi = b.belgeTipi === 'z_raporu' ? 'z_raporu' : 'okc_fis';

    const matrahVal = num(b.matrah);
    const kdvVal = num(b.kdvTutari);
    const toplamVal = num(b.toplamTutar);
    if (toplamVal < 0 || matrahVal < 0 || kdvVal < 0) {
      return res.status(400).json({
        success: false,
        message: 'ÖKC tutarları negatif olamaz.'
      });
    }
    if ((matrahVal > 0 || kdvVal > 0 || toplamVal > 0) && Math.abs((matrahVal + kdvVal) - toplamVal) > 0.05) {
      return res.status(400).json({
        success: false,
        message: `Matrah (${matrahVal.toFixed(2)}) + KDV (${kdvVal.toFixed(2)}) toplamı (${(matrahVal + kdvVal).toFixed(2)}) genel toplama (${toplamVal.toFixed(2)}) eşit değil.`
      });
    }

    let dosyaYolu = b.dosyaYolu || null;
    if (b.imageDataUrl && typeof b.imageDataUrl === 'string' && b.imageDataUrl.startsWith('data:')) {
      try {
        dosyaYolu = saveDataUrlToDisk(b.imageDataUrl, companyId, b.dosyaAdi || 'belge.jpg');
      } catch (diskErr) {
        console.warn('[OKC] Görsel diske kaydedilemedi:', diskErr.message);
      }
    }

    await client.execute({
      sql: `
        INSERT INTO okc_fis_z_raporlari (
          id, company_id, belge_tipi, tarih, saat, belge_no, z_no, eku_no,
          vkn_tckn, unvan, isyeri_adi,
          matrah, kdv_tutari, toplam_tutar,
          kdv0_matrah, kdv1_matrah, kdv1_tutar, kdv10_matrah, kdv10_tutar, kdv20_matrah, kdv20_tutar,
          nakit_tutar, kredi_karti_tutar, yemek_karti_tutar, odeme_yontemi,
          gider_satis_hesap_kodu, kasa_hesap_kodu, pos_hesap_kodu, karsi_hesap_kodu,
          aciklama, okuma_yontemi, ocr_guven, ham_ocr_metni, dosya_adi, dosya_yolu, durum
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?
        )
      `,
      args: [
        id,
        companyId,
        belgeTipi,
        n(b.tarih),
        n(b.saat),
        n(b.belgeNo),
        n(b.zNo),
        n(b.ekuNo),
        n(b.vknTckn),
        n(b.unvan),
        n(b.isyeriAdi),
        num(b.matrah),
        num(b.kdvTutari),
        num(b.toplamTutar),
        num(b.kdv0Matrah),
        num(b.kdv1Matrah),
        num(b.kdv1Tutar),
        num(b.kdv10Matrah),
        num(b.kdv10Tutar),
        num(b.kdv20Matrah),
        num(b.kdv20Tutar),
        num(b.nakitTutar),
        num(b.krediKartiTutar),
        num(b.yemekKartiTutar),
        b.odemeYontemi || 'NAKIT',
        b.giderSatisHesapKodu || (belgeTipi === 'z_raporu' ? '600.01' : '770.01'),
        b.kasaHesapKodu || '100.01',
        b.posHesapKodu || '108.01',
        b.karsiHesapKodu || '100.01',
        n(b.aciklama),
        b.okumaYontemi || 'yerel_ocr',
        num(b.ocrGuven),
        n(b.hamOcrMetni),
        n(b.dosyaAdi),
        n(dosyaYolu),
        b.durum || 'bekliyor',
      ]
    });

    const created = await client.execute({
      sql: 'SELECT * FROM okc_fis_z_raporlari WHERE id = ? AND company_id = ?',
      args: [id, companyId]
    });
    res.json({ success: true, data: mapRow(created.rows[0]) });
  } catch (err) {
    console.error('[OKC] Create error:', err);
    res.status(500).json({ success: false, message: 'Kayıt oluşturulamadı: ' + err.message });
  }
});

// Kayıt Güncelle
router.put('/api/okc-records/:id', authMiddleware, anyOkcPermission, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { id } = req.params;
    const b = req.body || {};

    const existing = await client.execute({
      sql: 'SELECT * FROM okc_fis_z_raporlari WHERE id = ? AND company_id = ?',
      args: [id, companyId]
    });
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Kayıt bulunamadı.' });
    }

    const prev = existing.rows[0];
    const nextMatrahVal = b.matrah !== undefined ? num(b.matrah) : num(prev.matrah);
    const nextKdvVal = b.kdvTutari !== undefined ? num(b.kdvTutari) : num(prev.kdv_tutari);
    const nextToplamVal = b.toplamTutar !== undefined ? num(b.toplamTutar) : num(prev.toplam_tutar);
    if (nextToplamVal < 0 || nextMatrahVal < 0 || nextKdvVal < 0) {
      return res.status(400).json({
        success: false,
        message: 'ÖKC tutarları negatif olamaz.'
      });
    }
    if ((nextMatrahVal > 0 || nextKdvVal > 0 || nextToplamVal > 0) && Math.abs((nextMatrahVal + nextKdvVal) - nextToplamVal) > 0.05) {
      return res.status(400).json({
        success: false,
        message: `Matrah (${nextMatrahVal.toFixed(2)}) + KDV (${nextKdvVal.toFixed(2)}) toplamı (${(nextMatrahVal + nextKdvVal).toFixed(2)}) genel toplama (${nextToplamVal.toFixed(2)}) eşit değil.`
      });
    }

    let dosyaYolu = b.dosyaYolu !== undefined ? b.dosyaYolu : prev.dosya_yolu;
    if (b.imageDataUrl && typeof b.imageDataUrl === 'string' && b.imageDataUrl.startsWith('data:')) {
      try {
        dosyaYolu = saveDataUrlToDisk(b.imageDataUrl, companyId, b.dosyaAdi || prev.dosya_adi || 'belge.jpg');
      } catch {}
    }

    const belgeTipi = b.belgeTipi === 'z_raporu' ? 'z_raporu' : (b.belgeTipi === 'okc_fis' ? 'okc_fis' : prev.belge_tipi);

    await client.execute({
      sql: `
        UPDATE okc_fis_z_raporlari SET
          belge_tipi = ?, tarih = ?, saat = ?, belge_no = ?, z_no = ?, eku_no = ?,
          vkn_tckn = ?, unvan = ?, isyeri_adi = ?,
          matrah = ?, kdv_tutari = ?, toplam_tutar = ?,
          kdv0_matrah = ?, kdv1_matrah = ?, kdv1_tutar = ?, kdv10_matrah = ?, kdv10_tutar = ?, kdv20_matrah = ?, kdv20_tutar = ?,
          nakit_tutar = ?, kredi_karti_tutar = ?, yemek_karti_tutar = ?, odeme_yontemi = ?,
          gider_satis_hesap_kodu = ?, kasa_hesap_kodu = ?, pos_hesap_kodu = ?, karsi_hesap_kodu = ?,
          aciklama = ?, okuma_yontemi = ?, ocr_guven = ?, ham_ocr_metni = ?,
          dosya_adi = ?, dosya_yolu = ?, durum = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND company_id = ?
      `,
      args: [
        belgeTipi,
        b.tarih !== undefined ? n(b.tarih) : prev.tarih,
        b.saat !== undefined ? n(b.saat) : prev.saat,
        b.belgeNo !== undefined ? n(b.belgeNo) : prev.belge_no,
        b.zNo !== undefined ? n(b.zNo) : prev.z_no,
        b.ekuNo !== undefined ? n(b.ekuNo) : prev.eku_no,
        b.vknTckn !== undefined ? n(b.vknTckn) : prev.vkn_tckn,
        b.unvan !== undefined ? n(b.unvan) : prev.unvan,
        b.isyeriAdi !== undefined ? n(b.isyeriAdi) : prev.isyeri_adi,
        b.matrah !== undefined ? num(b.matrah) : prev.matrah,
        b.kdvTutari !== undefined ? num(b.kdvTutari) : prev.kdv_tutari,
        b.toplamTutar !== undefined ? num(b.toplamTutar) : prev.toplam_tutar,
        b.kdv0Matrah !== undefined ? num(b.kdv0Matrah) : prev.kdv0_matrah,
        b.kdv1Matrah !== undefined ? num(b.kdv1Matrah) : prev.kdv1_matrah,
        b.kdv1Tutar !== undefined ? num(b.kdv1Tutar) : prev.kdv1_tutar,
        b.kdv10Matrah !== undefined ? num(b.kdv10Matrah) : prev.kdv10_matrah,
        b.kdv10Tutar !== undefined ? num(b.kdv10Tutar) : prev.kdv10_tutar,
        b.kdv20Matrah !== undefined ? num(b.kdv20Matrah) : prev.kdv20_matrah,
        b.kdv20Tutar !== undefined ? num(b.kdv20Tutar) : prev.kdv20_tutar,
        b.nakitTutar !== undefined ? num(b.nakitTutar) : prev.nakit_tutar,
        b.krediKartiTutar !== undefined ? num(b.krediKartiTutar) : prev.kredi_karti_tutar,
        b.yemekKartiTutar !== undefined ? num(b.yemekKartiTutar) : prev.yemek_karti_tutar,
        b.odemeYontemi !== undefined ? b.odemeYontemi : prev.odeme_yontemi,
        b.giderSatisHesapKodu !== undefined ? b.giderSatisHesapKodu : prev.gider_satis_hesap_kodu,
        b.kasaHesapKodu !== undefined ? b.kasaHesapKodu : prev.kasa_hesap_kodu,
        b.posHesapKodu !== undefined ? b.posHesapKodu : prev.pos_hesap_kodu,
        b.karsiHesapKodu !== undefined ? b.karsiHesapKodu : prev.karsi_hesap_kodu,
        b.aciklama !== undefined ? n(b.aciklama) : prev.aciklama,
        b.okumaYontemi !== undefined ? b.okumaYontemi : prev.okuma_yontemi,
        b.ocrGuven !== undefined ? num(b.ocrGuven) : prev.ocr_guven,
        b.hamOcrMetni !== undefined ? n(b.hamOcrMetni) : prev.ham_ocr_metni,
        b.dosyaAdi !== undefined ? n(b.dosyaAdi) : prev.dosya_adi,
        n(dosyaYolu),
        b.durum !== undefined ? b.durum : prev.durum,
        id,
        companyId
      ]
    });

    const updated = await client.execute({
      sql: 'SELECT * FROM okc_fis_z_raporlari WHERE id = ? AND company_id = ?',
      args: [id, companyId]
    });
    res.json({ success: true, data: mapRow(updated.rows[0]) });
  } catch (err) {
    console.error('[OKC] Update error:', err);
    res.status(500).json({ success: false, message: 'Kayıt güncellenemedi: ' + err.message });
  }
});

// Tekil Sil
router.delete('/api/okc-records/:id', authMiddleware, anyOkcPermission, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { id } = req.params;
    await client.execute({
      sql: 'DELETE FROM okc_fis_z_raporlari WHERE id = ? AND company_id = ?',
      args: [id, companyId]
    });
    res.json({ success: true });
  } catch (err) {
    console.error('[OKC] Delete error:', err);
    res.status(500).json({ success: false, message: 'Kayıt silinemedi: ' + err.message });
  }
});

// Toplu Sil
router.post('/api/okc-records/bulk-delete', authMiddleware, anyOkcPermission, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : [];
    if (ids.length === 0) return res.json({ success: true, deleted: 0 });

    const placeholders = ids.map(() => '?').join(',');
    await client.execute({
      sql: `DELETE FROM okc_fis_z_raporlari WHERE company_id = ? AND id IN (${placeholders})`,
      args: [companyId, ...ids]
    });
    res.json({ success: true, deleted: ids.length });
  } catch (err) {
    console.error('[OKC] Bulk delete error:', err);
    res.status(500).json({ success: false, message: 'Toplu silme hatası: ' + err.message });
  }
});

// Toplu Durum Güncelle (onaylandi / luca_aktarildi / bekliyor)
router.post('/api/okc-records/bulk-status', authMiddleware, anyOkcPermission, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : [];
    const durum = String(req.body?.durum || 'onaylandi');
    if (ids.length === 0) return res.json({ success: true, updated: 0 });

    const placeholders = ids.map(() => '?').join(',');
    await client.execute({
      sql: `UPDATE okc_fis_z_raporlari SET durum = ?, updated_at = CURRENT_TIMESTAMP WHERE company_id = ? AND id IN (${placeholders})`,
      args: [durum, companyId, ...ids]
    });
    res.json({ success: true, updated: ids.length });
  } catch (err) {
    console.error('[OKC] Bulk status error:', err);
    res.status(500).json({ success: false, message: 'Toplu durum güncelleme hatası: ' + err.message });
  }
});

export default router;
