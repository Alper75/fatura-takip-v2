import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { client } from '../db.js';
import { authMiddleware } from '../auth.js';
import {
  DEFAULT_ASSET_GROUPS,
  calculatePeriodDepreciation,
  calculateDisposal,
  normalizeRateAndLife,
  round2
} from '../services/depreciationEngine.js';

const router = express.Router();

const getCompanyId = (req) => req.user?.companyId ?? req.user?.company_id ?? null;

async function ensureDefaultGroups(companyId) {
  const rs = await client.execute({
    sql: 'SELECT COUNT(*) AS cnt FROM demirbas_gruplari WHERE company_id = ?',
    args: [companyId]
  });
  if (Number(rs.rows[0]?.cnt || 0) > 0) return;
  for (const g of DEFAULT_ASSET_GROUPS) {
    await client.execute({
      sql: `INSERT OR IGNORE INTO demirbas_gruplari
            (id, company_id, kod, ad, faydali_omur, amortisman_orani, yontem, yururluk_tarihi, kaynak_mevzuat,
             aktif_hesap_kodu, gider_hesap_kodu, birikmis_hesap_kodu, satis_kar_hesap_kodu, satis_zarar_hesap_kodu,
             kist_varsayilan, binek_otomobil)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        uuidv4(), companyId, g.kod, g.ad, g.faydali_omur, g.amortisman_orani, g.yontem,
        g.yururluk_tarihi, g.kaynak_mevzuat, g.aktif_hesap_kodu, g.gider_hesap_kodu,
        g.birikmis_hesap_kodu, g.satis_kar_hesap_kodu, g.satis_zarar_hesap_kodu,
        g.kist_varsayilan, g.binek_otomobil
      ]
    });
  }
}

async function getAssetAccumulated(companyId, demirbasId, raporlamaTipi = 'vergi') {
  const [assetRs, logRs] = await Promise.all([
    client.execute({
      sql: 'SELECT onceki_birikmis_amortisman FROM demirbaslar WHERE id = ? AND company_id = ?',
      args: [demirbasId, companyId]
    }),
    client.execute({
      sql: `SELECT kaynak, COALESCE(SUM(tutar), 0) AS toplam
            FROM demirbas_amortisman_kayitlari
            WHERE company_id = ? AND demirbas_id = ? AND raporlama_tipi = ?
            GROUP BY kaynak`,
      args: [companyId, demirbasId, raporlamaTipi]
    })
  ]);
  const assetPrior = Number(assetRs.rows[0]?.onceki_birikmis_amortisman || 0);
  let priorFromLogs = 0;
  let systemFromLogs = 0;
  for (const r of logRs.rows) {
    if (r.kaynak === 'onceki_devir') priorFromLogs += Number(r.toplam || 0);
    else systemFromLogs += Number(r.toplam || 0);
  }
  const effectivePrior = Math.max(assetPrior, priorFromLogs);
  return {
    prior: round2(effectivePrior),
    system: round2(systemFromLogs),
    total: round2(effectivePrior + systemFromLogs)
  };
}

function parseInvoiceLines(fatura) {
  let lines = [];
  if (fatura.vergi_detay_json) {
    try {
      const parsed = JSON.parse(fatura.vergi_detay_json);
      if (Array.isArray(parsed?.kalemler)) lines = parsed.kalemler;
      else if (Array.isArray(parsed?.satirlar)) lines = parsed.satirlar;
      else if (Array.isArray(parsed)) lines = parsed;
    } catch {}
  }
  if (lines.length === 0 && fatura.mahsup_satirlari) {
    try {
      const parsed = JSON.parse(fatura.mahsup_satirlari);
      if (Array.isArray(parsed)) {
        lines = parsed
          .filter(s => Number(s.borc) > 0 && !String(s.hesapKodu || '').startsWith('191'))
          .map(s => ({
            ad: s.aciklama || s.hesapAdi || fatura.mal_hizmet_adi || 'Fatura Kalemi',
            miktar: 1,
            birimFiyat: Number(s.borc) || 0,
            tutar: Number(s.borc) || 0,
            kdvOrani: Number(fatura.kdv_orani) || 0,
            kdvTutari: 0
          }));
      }
    } catch {}
  }
  if (lines.length === 0) {
    const matrah = Number(fatura.matrah) || (Number(fatura.toplam_tutar) - Number(fatura.kdv_tutari || 0)) || 0;
    const kdv = Number(fatura.kdv_tutari) || 0;
    lines = [{
      ad: fatura.mal_hizmet_adi || fatura.aciklama || `Fatura ${fatura.fatura_no || fatura.id}`,
      miktar: 1,
      birimFiyat: round2(matrah),
      tutar: round2(matrah),
      kdvOrani: Number(fatura.kdv_orani) || 0,
      kdvTutari: round2(kdv)
    }];
  }

  return lines.map((l, idx) => {
    const qty = Number(l.miktar || l.quantity || 1) || 1;
    const rawTotal = Number(l.tutar ?? l.matrah ?? l.lineTotal ?? l.toplam ?? (Number(l.birimFiyat ?? l.unitPrice ?? 0) * qty)) || 0;
    const unitPrice = Number(l.birimFiyat ?? l.unitPrice ?? (qty > 0 ? rawTotal / qty : rawTotal)) || 0;
    const kdvRate = Number(l.kdvOrani ?? l.vatRate ?? fatura.kdv_orani ?? 0) || 0;
    const kdvAmt = l.kdvTutari !== undefined ? Number(l.kdvTutari) : round2(rawTotal * (kdvRate / 100));
    return {
      kalemIndex: idx,
      ad: String(l.ad || l.urunAdi || l.name || l.aciklama || `Kalem ${idx + 1}`).trim(),
      miktar: qty,
      birimFiyat: round2(unitPrice),
      tutar: round2(rawTotal),
      kdvOrani: kdvRate,
      kdvTutari: round2(kdvAmt)
    };
  });
}

// Tüm Demirbaş rotaları kimlik doğrulamalı ve company_id izolelidir
router.use('/api/demirbas', authMiddleware, (req, res, next) => {
  const companyId = getCompanyId(req);
  if (!companyId) return res.status(401).json({ success: false, message: 'Şirket bilgisi bulunamadı.' });
  next();
});

// ==================== 1. GRUPLAR & HESAP PLANI EŞLEŞTİRME ====================
router.get('/api/demirbas/gruplar', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    await ensureDefaultGroups(companyId);
    const rs = await client.execute({
      sql: 'SELECT * FROM demirbas_gruplari WHERE company_id = ? ORDER BY ad ASC',
      args: [companyId]
    });
    res.json({ success: true, data: rs.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/demirbas/gruplar', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const g = req.body || {};
    if (!g.kod || !g.ad) return res.status(400).json({ success: false, message: 'Grup kodu ve adı zorunludur.' });
    const { faydaliOmur, amortismanOrani } = normalizeRateAndLife(g.faydali_omur, g.amortisman_orani);
    const id = uuidv4();
    await client.execute({
      sql: `INSERT INTO demirbas_gruplari
            (id, company_id, kod, ad, faydali_omur, amortisman_orani, yontem, yururluk_tarihi, kaynak_mevzuat,
             aktif_hesap_kodu, gider_hesap_kodu, birikmis_hesap_kodu, satis_kar_hesap_kodu, satis_zarar_hesap_kodu,
             kist_varsayilan, binek_otomobil)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id, companyId, String(g.kod).trim().toUpperCase(), String(g.ad).trim(),
        faydaliOmur, amortismanOrani, g.yontem || 'normal',
        g.yururluk_tarihi || null, g.kaynak_mevzuat || null,
        g.aktif_hesap_kodu || '255', g.gider_hesap_kodu || '770.05',
        g.birikmis_hesap_kodu || '257.01', g.satis_kar_hesap_kodu || '679', g.satis_zarar_hesap_kodu || '689',
        g.kist_varsayilan ? 1 : 0, g.binek_otomobil ? 1 : 0
      ]
    });
    res.json({ success: true, id, message: 'Demirbaş grubu oluşturuldu.' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.put('/api/demirbas/gruplar/:id', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const g = req.body || {};
    const { faydaliOmur, amortismanOrani } = normalizeRateAndLife(g.faydali_omur, g.amortisman_orani);
    await client.execute({
      sql: `UPDATE demirbas_gruplari SET
              ad = ?, faydali_omur = ?, amortisman_orani = ?, yontem = ?, yururluk_tarihi = ?, kaynak_mevzuat = ?,
              aktif_hesap_kodu = ?, gider_hesap_kodu = ?, birikmis_hesap_kodu = ?,
              satis_kar_hesap_kodu = ?, satis_zarar_hesap_kodu = ?,
              kist_varsayilan = ?, binek_otomobil = ?
            WHERE id = ? AND company_id = ?`,
      args: [
        String(g.ad || '').trim(), faydaliOmur, amortismanOrani, g.yontem || 'normal',
        g.yururluk_tarihi || null, g.kaynak_mevzuat || null,
        g.aktif_hesap_kodu || '255', g.gider_hesap_kodu || '770.05', g.birikmis_hesap_kodu || '257.01',
        g.satis_kar_hesap_kodu || '679', g.satis_zarar_hesap_kodu || '689',
        g.kist_varsayilan ? 1 : 0, g.binek_otomobil ? 1 : 0,
        req.params.id, companyId
      ]
    });
    res.json({ success: true, message: 'Grup ve hesap eşleştirmesi güncellendi.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.delete('/api/demirbas/gruplar/:id', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const used = await client.execute({
      sql: 'SELECT COUNT(*) AS cnt FROM demirbaslar WHERE company_id = ? AND grup_id = ?',
      args: [companyId, req.params.id]
    });
    if (Number(used.rows[0]?.cnt || 0) > 0) {
      return res.status(409).json({ success: false, message: 'Bu gruba bağlı demirbaşlar bulunduğu için silinemez.' });
    }
    await client.execute({
      sql: 'DELETE FROM demirbas_gruplari WHERE id = ? AND company_id = ?',
      args: [req.params.id, companyId]
    });
    res.json({ success: true, message: 'Grup silindi.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==================== 2. DEMİRBAŞ LİSTESİ & KARTI ====================
router.get('/api/demirbas/liste', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    await ensureDefaultGroups(companyId);
    const [assetsRs, sumsRs] = await Promise.all([
      client.execute({
        sql: 'SELECT * FROM demirbaslar WHERE company_id = ? ORDER BY created_at DESC',
        args: [companyId]
      }),
      client.execute({
        sql: `SELECT demirbas_id, kaynak, COALESCE(SUM(tutar), 0) AS toplam
              FROM demirbas_amortisman_kayitlari
              WHERE company_id = ? AND raporlama_tipi = 'vergi'
              GROUP BY demirbas_id, kaynak`,
        args: [companyId]
      })
    ]);

    const agg = new Map();
    for (const r of sumsRs.rows) {
      const cur = agg.get(r.demirbas_id) || { priorLog: 0, sysLog: 0 };
      if (r.kaynak === 'onceki_devir') cur.priorLog += Number(r.toplam || 0);
      else cur.sysLog += Number(r.toplam || 0);
      agg.set(r.demirbas_id, cur);
    }

    const enriched = assetsRs.rows.map(a => {
      const s = agg.get(a.id) || { priorLog: 0, sysLog: 0 };
      const oncekiBirikmis = round2(Math.max(Number(a.onceki_birikmis_amortisman || 0), s.priorLog));
      const cariBirikmis = round2(s.sysLog);
      const toplamBirikmis = round2(oncekiBirikmis + cariBirikmis);
      const base = round2(Number(a.amortismana_tabi_deger) > 0 ? a.amortismana_tabi_deger : a.alis_bedeli);
      const kalanNetDeger = round2(Math.max(0, base - toplamBirikmis));
      return {
        ...a,
        onceki_birikmis_amortisman: oncekiBirikmis,
        sistem_birikmis_amortisman: cariBirikmis,
        toplam_birikmis_amortisman: toplamBirikmis,
        kalan_net_deger: kalanNetDeger
      };
    });

    res.json({ success: true, data: enriched });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/demirbas/liste', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const d = req.body || {};
    if (!d.demirbas_adi || !d.alis_tarihi) {
      return res.status(400).json({ success: false, message: 'Demirbaş adı ve alış tarihi zorunludur.' });
    }
    const { faydaliOmur, amortismanOrani } = normalizeRateAndLife(d.faydali_omur, d.amortisman_orani);
    const alisBedeli = round2(Number(d.alis_bedeli) || 0);
    const kdvTutari = round2(Number(d.kdv_tutari) || 0);
    const tabiiDeger = round2(Number(d.amortismana_tabi_deger) > 0 ? d.amortismana_tabi_deger : alisBedeli);
    const oncekiBirikmis = round2(Math.max(0, Number(d.onceki_birikmis_amortisman) || 0));
    const kod = String(d.demirbas_kodu || `DMB-${Date.now().toString().slice(-6)}`).trim().toUpperCase();
    const id = uuidv4();

    await client.execute({
      sql: `INSERT INTO demirbaslar
            (id, company_id, demirbas_kodu, demirbas_adi, grup_id, grup_adi, alis_tarihi, aktife_giris_tarihi,
             fatura_id, fatura_no, satici_adi, satici_vkn, alis_bedeli, kdv_tutari, amortismana_tabi_deger,
             amortisman_yontemi, faydali_omur, amortisman_orani, kist_uygulansin, binek_otomobil, binek_maliyet_siniri,
             onceki_birikmis_amortisman, onceki_detay_var, son_amortisman_donemi, durum, kaynak_tipi, aciklama)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'aktif', ?, ?)`,
      args: [
        id, companyId, kod, String(d.demirbas_adi).trim(), d.grup_id || null, d.grup_adi || null,
        d.alis_tarihi, d.aktife_giris_tarihi || d.alis_tarihi,
        d.fatura_id || null, d.fatura_no || null, d.satici_adi || null, d.satici_vkn || null,
        alisBedeli, kdvTutari, tabiiDeger,
        d.amortisman_yontemi || 'normal', faydaliOmur, amortismanOrani,
        d.kist_uygulansin ? 1 : 0, d.binek_otomobil ? 1 : 0,
        d.binek_maliyet_siniri ? Number(d.binek_maliyet_siniri) : null,
        oncekiBirikmis, 0, d.son_amortisman_donemi || null,
        d.kaynak_tipi || 'manuel', d.aciklama || null
      ]
    });

    if (oncekiBirikmis > 0) {
      await client.execute({
        sql: `INSERT INTO demirbas_amortisman_kayitlari
              (id, company_id, demirbas_id, donem_yil, donem_ay, kaynak, raporlama_tipi, yontem,
               matrah, oran, tutar, onceki_birikmis, yeni_birikmis, kalan_net_deger, aciklama)
              VALUES (?, ?, ?, ?, NULL, 'onceki_devir', 'vergi', ?, ?, ?, ?, 0, ?, ?, ?)`,
        args: [
          uuidv4(), companyId, id, Number(String(d.son_amortisman_donemi || d.alis_tarihi).slice(0, 4)) || new Date().getFullYear(),
          d.amortisman_yontemi || 'normal', tabiiDeger, amortismanOrani, oncekiBirikmis,
          oncekiBirikmis, round2(Math.max(0, tabiiDeger - oncekiBirikmis)),
          'Geçmiş dönem devri (toplam birikmiş amortisman; detaylı yıllık döküm eklenebilir)'
        ]
      });
    }

    res.json({ success: true, id, demirbas_kodu: kod, message: 'Demirbaş kaydedildi.' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.put('/api/demirbas/liste/:id', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const d = req.body || {};
    const { faydaliOmur, amortismanOrani } = normalizeRateAndLife(d.faydali_omur, d.amortisman_orani);
    await client.execute({
      sql: `UPDATE demirbaslar SET
              demirbas_adi = ?, grup_id = ?, grup_adi = ?, alis_tarihi = ?, aktife_giris_tarihi = ?,
              satici_adi = ?, satici_vkn = ?, alis_bedeli = ?, kdv_tutari = ?, amortismana_tabi_deger = ?,
              amortisman_yontemi = ?, faydali_omur = ?, amortisman_orani = ?,
              kist_uygulansin = ?, binek_otomobil = ?, binek_maliyet_siniri = ?,
              aciklama = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND company_id = ?`,
      args: [
        String(d.demirbas_adi || '').trim(), d.grup_id || null, d.grup_adi || null,
        d.alis_tarihi, d.aktife_giris_tarihi || d.alis_tarihi,
        d.satici_adi || null, d.satici_vkn || null,
        round2(d.alis_bedeli), round2(d.kdv_tutari), round2(d.amortismana_tabi_deger || d.alis_bedeli),
        d.amortisman_yontemi || 'normal', faydaliOmur, amortismanOrani,
        d.kist_uygulansin ? 1 : 0, d.binek_otomobil ? 1 : 0,
        d.binek_maliyet_siniri ? Number(d.binek_maliyet_siniri) : null,
        d.aciklama || null, req.params.id, companyId
      ]
    });
    res.json({ success: true, message: 'Demirbaş kartı güncellendi.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.delete('/api/demirbas/liste/:id', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const hasLogs = await client.execute({
      sql: `SELECT COUNT(*) AS cnt FROM demirbas_amortisman_kayitlari
            WHERE company_id = ? AND demirbas_id = ? AND kaynak = 'sistem_hesap'`,
      args: [companyId, req.params.id]
    });
    if (Number(hasLogs.rows[0]?.cnt || 0) > 0 && req.query.force !== 'true') {
      return res.status(409).json({
        success: false,
        message: 'Bu demirbaşa ait amortisman kayıtları var. Silmek yerine satış/hurda/kullanım dışı yapmanız önerilir.'
      });
    }
    await client.batch([
      { sql: 'DELETE FROM demirbas_fatura_baglantilari WHERE company_id = ? AND demirbas_id = ?', args: [companyId, req.params.id] },
      { sql: 'DELETE FROM demirbas_amortisman_kayitlari WHERE company_id = ? AND demirbas_id = ?', args: [companyId, req.params.id] },
      { sql: 'DELETE FROM demirbas_islemleri WHERE company_id = ? AND demirbas_id = ?', args: [companyId, req.params.id] },
      { sql: 'DELETE FROM demirbaslar WHERE company_id = ? AND id = ?', args: [companyId, req.params.id] }
    ], 'write');
    res.json({ success: true, message: 'Demirbaş silindi.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==================== 3. FATURADAN DOĞRUDAN DEMİRBAŞ AKTARMA ====================
router.get('/api/demirbas/fatura-satirlari/:faturaId', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const [invRs, linkRs] = await Promise.all([
      client.execute({
        sql: 'SELECT * FROM alis_faturalari WHERE id = ? AND company_id = ?',
        args: [req.params.faturaId, companyId]
      }),
      client.execute({
        sql: 'SELECT kalem_index, demirbas_id FROM demirbas_fatura_baglantilari WHERE company_id = ? AND fatura_id = ?',
        args: [companyId, req.params.faturaId]
      })
    ]);
    if (invRs.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Alış faturası bulunamadı.' });
    }
    const fatura = invRs.rows[0];
    const linkedMap = new Map(linkRs.rows.map(r => [Number(r.kalem_index), r.demirbas_id]));
    const lines = parseInvoiceLines(fatura).map(l => ({
      ...l,
      aktarildi: linkedMap.has(l.kalemIndex),
      demirbasId: linkedMap.get(l.kalemIndex) || null
    }));

    res.json({
      success: true,
      fatura: {
        id: fatura.id,
        fatura_no: fatura.fatura_no,
        fatura_tarihi: fatura.fatura_tarihi,
        tedarikci_adi: fatura.tedarikci_adi,
        tedarikci_vkn: fatura.tedarikci_vkn,
        toplam_tutar: fatura.toplam_tutar,
        matrah: fatura.matrah,
        kdv_tutari: fatura.kdv_tutari
      },
      satirlar: lines
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/demirbas/faturadan-aktar', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const { faturaId, seciliSatirlar, birlestir = false, ortakBilgi = {} } = req.body || {};
    if (!faturaId || !Array.isArray(seciliSatirlar) || seciliSatirlar.length === 0) {
      return res.status(400).json({ success: false, message: 'Fatura ve en az bir satır seçilmelidir.' });
    }

    const invRs = await client.execute({
      sql: 'SELECT * FROM alis_faturalari WHERE id = ? AND company_id = ?',
      args: [faturaId, companyId]
    });
    if (invRs.rows.length === 0) return res.status(404).json({ success: false, message: 'Alış faturası bulunamadı.' });
    const fatura = invRs.rows[0];

    const existingLinks = await client.execute({
      sql: 'SELECT kalem_index FROM demirbas_fatura_baglantilari WHERE company_id = ? AND fatura_id = ?',
      args: [companyId, faturaId]
    });
    const usedIdx = new Set(existingLinks.rows.map(r => Number(r.kalem_index)));
    for (const s of seciliSatirlar) {
      if (usedIdx.has(Number(s.kalemIndex))) {
        return res.status(409).json({
          success: false,
          message: `"${s.ad || `Kalem ${s.kalemIndex + 1}`}" satırı daha önce demirbaş olarak aktarılmış.`
        });
      }
    }

    const createdIds = [];
    const batchStmts = [];

    if (birlestir) {
      const totalBase = round2(seciliSatirlar.reduce((acc, s) => acc + (Number(s.tutar) || 0), 0));
      const totalKdv = round2(seciliSatirlar.reduce((acc, s) => acc + (Number(s.kdvTutari) || 0), 0));
      const { faydaliOmur, amortismanOrani } = normalizeRateAndLife(ortakBilgi.faydali_omur, ortakBilgi.amortisman_orani);
      const id = uuidv4();
      const kod = String(ortakBilgi.demirbas_kodu || `DMB-F${Date.now().toString().slice(-5)}`).trim().toUpperCase();
      const name = String(ortakBilgi.demirbas_adi || seciliSatirlar.map(s => s.ad).join(' + ')).trim();
      batchStmts.push({
        sql: `INSERT INTO demirbaslar
              (id, company_id, demirbas_kodu, demirbas_adi, grup_id, grup_adi, alis_tarihi, aktife_giris_tarihi,
               fatura_id, fatura_no, fatura_kalem_ref, satici_adi, satici_vkn, alis_bedeli, kdv_tutari, amortismana_tabi_deger,
               amortisman_yontemi, faydali_omur, amortisman_orani, kist_uygulansin, binek_otomobil, binek_maliyet_siniri,
               onceki_birikmis_amortisman, durum, kaynak_tipi, aciklama)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'aktif', 'fatura', ?)`,
        args: [
          id, companyId, kod, name, ortakBilgi.grup_id || null, ortakBilgi.grup_adi || null,
          fatura.fatura_tarihi, ortakBilgi.aktife_giris_tarihi || fatura.fatura_tarihi,
          fatura.id, fatura.fatura_no || null, seciliSatirlar.map(s => s.kalemIndex).join(','),
          fatura.tedarikci_adi || null, fatura.tedarikci_vkn || null,
          totalBase, totalKdv, totalBase,
          ortakBilgi.amortisman_yontemi || 'normal', faydaliOmur, amortismanOrani,
          ortakBilgi.kist_uygulansin ? 1 : 0, ortakBilgi.binek_otomobil ? 1 : 0,
          ortakBilgi.binek_maliyet_siniri ? Number(ortakBilgi.binek_maliyet_siniri) : null,
          ortakBilgi.aciklama || `${seciliSatirlar.length} fatura satırı birleştirildi`
        ]
      });
      for (const s of seciliSatirlar) {
        batchStmts.push({
          sql: `INSERT INTO demirbas_fatura_baglantilari (id, company_id, fatura_id, kalem_index, kalem_aciklama, kalem_tutar, demirbas_id)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [uuidv4(), companyId, fatura.id, Number(s.kalemIndex), String(s.ad || ''), round2(s.tutar), id]
        });
      }
      createdIds.push(id);
    } else {
      for (let i = 0; i < seciliSatirlar.length; i++) {
        const s = seciliSatirlar[i];
        const { faydaliOmur, amortismanOrani } = normalizeRateAndLife(
          s.faydali_omur ?? ortakBilgi.faydali_omur,
          s.amortisman_orani ?? ortakBilgi.amortisman_orani
        );
        const id = uuidv4();
        const kod = String(s.demirbas_kodu || `DMB-F${Date.now().toString().slice(-5)}-${i + 1}`).trim().toUpperCase();
        const amt = round2(Number(s.tutar) || 0);
        const kdv = round2(Number(s.kdvTutari) || 0);
        batchStmts.push({
          sql: `INSERT INTO demirbaslar
                (id, company_id, demirbas_kodu, demirbas_adi, grup_id, grup_adi, alis_tarihi, aktife_giris_tarihi,
                 fatura_id, fatura_no, fatura_kalem_ref, satici_adi, satici_vkn, alis_bedeli, kdv_tutari, amortismana_tabi_deger,
                 amortisman_yontemi, faydali_omur, amortisman_orani, kist_uygulansin, binek_otomobil, binek_maliyet_siniri,
                 onceki_birikmis_amortisman, durum, kaynak_tipi, aciklama)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'aktif', 'fatura', ?)`,
          args: [
            id, companyId, kod, String(s.demirbas_adi || s.ad).trim(),
            s.grup_id || ortakBilgi.grup_id || null, s.grup_adi || ortakBilgi.grup_adi || null,
            fatura.fatura_tarihi, s.aktife_giris_tarihi || ortakBilgi.aktife_giris_tarihi || fatura.fatura_tarihi,
            fatura.id, fatura.fatura_no || null, String(s.kalemIndex),
            fatura.tedarikci_adi || null, fatura.tedarikci_vkn || null,
            amt, kdv, amt,
            s.amortisman_yontemi || ortakBilgi.amortisman_yontemi || 'normal', faydaliOmur, amortismanOrani,
            (s.kist_uygulansin ?? ortakBilgi.kist_uygulansin) ? 1 : 0,
            (s.binek_otomobil ?? ortakBilgi.binek_otomobil) ? 1 : 0,
            s.binek_maliyet_siniri ? Number(s.binek_maliyet_siniri) : (ortakBilgi.binek_maliyet_siniri ? Number(ortakBilgi.binek_maliyet_siniri) : null),
            s.aciklama || ortakBilgi.aciklama || `Kaynak fatura: ${fatura.fatura_no || fatura.id}`
          ]
        });
        batchStmts.push({
          sql: `INSERT INTO demirbas_fatura_baglantilari (id, company_id, fatura_id, kalem_index, kalem_aciklama, kalem_tutar, demirbas_id)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [uuidv4(), companyId, fatura.id, Number(s.kalemIndex), String(s.ad || ''), amt, id]
        });
        createdIds.push(id);
      }
    }

    await client.batch(batchStmts, 'write');
    res.json({ success: true, createdIds, count: createdIds.length, message: `${createdIds.length} demirbaş faturadan oluşturuldu.` });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// ==================== 4. EXCEL ÖNİZLEME & AKTARIM (GEÇMİŞ AMORTİSMAN DEVRİ) ====================
function validateExcelRow(row, existingCodes, seenInBatch, rowIdx) {
  const errors = [];
  const warnings = [];
  const kod = String(row.demirbas_kodu || '').trim().toUpperCase();
  const ad = String(row.demirbas_adi || '').trim();
  const alisTarihi = String(row.alis_tarihi || '').trim();
  const aktifeTarih = String(row.aktife_giris_tarihi || alisTarihi).trim();
  const alisBedeli = round2(Number(row.alis_bedeli) || 0);
  const kdv = round2(Number(row.kdv_tutari) || 0);
  const tabiiDeger = round2(Number(row.amortismana_tabi_deger) > 0 ? Number(row.amortismana_tabi_deger) : alisBedeli);
  const oncekiBirikmis = round2(Math.max(0, Number(row.onceki_birikmis_amortisman) || 0));
  const rawRate = row.amortisman_orani !== undefined && row.amortisman_orani !== '' ? Number(row.amortisman_orani) : null;
  const rawLife = row.faydali_omur !== undefined && row.faydali_omur !== '' ? Number(row.faydali_omur) : null;

  if (!kod) errors.push('Demirbaş kodu eksik');
  if (!ad) errors.push('Demirbaş adı eksik');
  if (!alisTarihi) errors.push('Alış tarihi eksik');
  if (alisBedeli <= 0 && tabiiDeger <= 0) errors.push('Alış bedeli / amortismana tabi değer 0 veya geçersiz');
  if (rawRate !== null && (!Number.isFinite(rawRate) || rawRate <= 0 || rawRate > 100)) {
    errors.push(`Geçersiz amortisman oranı: ${row.amortisman_orani}`);
  }
  if (rawLife !== null && (!Number.isFinite(rawLife) || rawLife <= 0 || rawLife > 100)) {
    errors.push(`Geçersiz faydalı ömür: ${row.faydali_omur}`);
  }
  if (oncekiBirikmis > tabiiDeger + 0.01) {
    errors.push(`Önceki birikmiş amortisman (${oncekiBirikmis}) amortismana tabi değeri (${tabiiDeger}) aşıyor`);
  }

  let duplicate = false;
  if (kod && (existingCodes.has(kod) || seenInBatch.has(kod))) {
    duplicate = true;
    warnings.push('Aynı demirbaş kodu sistemde/dosyada mevcut (atlanacak)');
  } else if (kod) {
    seenInBatch.add(kod);
  }

  const { faydaliOmur, amortismanOrani } = normalizeRateAndLife(rawLife, rawRate);
  if (oncekiBirikmis > 0 && !Array.isArray(row.onceki_yillik_dokum)) {
    warnings.push('Sadece toplam birikmiş amortisman devredilecek (yıllık döküm sonradan eklenebilir)');
  }

  return {
    rowIndex: rowIdx,
    valid: errors.length === 0 && !duplicate,
    skipped: duplicate,
    errors,
    warnings,
    normalized: {
      demirbas_kodu: kod,
      demirbas_adi: ad,
      grup_adi: String(row.grup_adi || 'Diğer Demirbaşlar').trim(),
      alis_tarihi: alisTarihi,
      aktife_giris_tarihi: aktifeTarih,
      fatura_no: row.fatura_no ? String(row.fatura_no).trim() : null,
      satici_adi: row.satici_adi ? String(row.satici_adi).trim() : null,
      alis_bedeli: alisBedeli,
      kdv_tutari: kdv,
      amortismana_tabi_deger: tabiiDeger,
      amortisman_yontemi: String(row.amortisman_yontemi || 'normal').toLowerCase().includes('azalan')
        ? 'azalan'
        : (String(row.amortisman_yontemi || '').toLowerCase().includes('özel') || String(row.amortisman_yontemi || '').toLowerCase().includes('ozel') ? 'ozel_maliyet' : 'normal'),
      faydali_omur: faydaliOmur,
      amortisman_orani: amortismanOrani,
      onceki_birikmis_amortisman: oncekiBirikmis,
      kalan_net_deger: round2(Math.max(0, tabiiDeger - oncekiBirikmis)),
      son_amortisman_donemi: row.son_amortisman_donemi ? String(row.son_amortisman_donemi).trim() : null,
      onceki_yillik_dokum: Array.isArray(row.onceki_yillik_dokum) ? row.onceki_yillik_dokum : null,
      kist_uygulansin: row.kist_uygulansin ? 1 : 0,
      binek_otomobil: row.binek_otomobil ? 1 : 0,
      aciklama: row.aciklama ? String(row.aciklama).trim() : null
    }
  };
}

router.post('/api/demirbas/excel-onizle', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const { satirlar = [] } = req.body || {};
    const existingRs = await client.execute({
      sql: 'SELECT demirbas_kodu FROM demirbaslar WHERE company_id = ?',
      args: [companyId]
    });
    const existingCodes = new Set(existingRs.rows.map(r => String(r.demirbas_kodu).toUpperCase()));
    const seen = new Set();

    const preview = satirlar.map((row, idx) => validateExcelRow(row, existingCodes, seen, idx + 1));
    const validRows = preview.filter(p => p.valid);
    const totals = {
      toplamSatir: preview.length,
      gecerli: validRows.length,
      hatali: preview.filter(p => p.errors.length > 0).length,
      atlanan: preview.filter(p => p.skipped).length,
      toplamBedel: round2(validRows.reduce((a, r) => a + r.normalized.amortismana_tabi_deger, 0)),
      toplamOncekiAmortisman: round2(validRows.reduce((a, r) => a + r.normalized.onceki_birikmis_amortisman, 0)),
      toplamKalanNet: round2(validRows.reduce((a, r) => a + r.normalized.kalan_net_deger, 0))
    };

    res.json({ success: true, preview, totals });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/demirbas/excel-aktar', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    await ensureDefaultGroups(companyId);
    const { satirlar = [] } = req.body || {};
    const [existingRs, groupsRs] = await Promise.all([
      client.execute({ sql: 'SELECT demirbas_kodu FROM demirbaslar WHERE company_id = ?', args: [companyId] }),
      client.execute({ sql: 'SELECT id, ad, kod FROM demirbas_gruplari WHERE company_id = ?', args: [companyId] })
    ]);
    const existingCodes = new Set(existingRs.rows.map(r => String(r.demirbas_kodu).toUpperCase()));
    const seen = new Set();

    const basarili = [];
    const hatali = [];
    const atlanan = [];

    for (let idx = 0; idx < satirlar.length; idx++) {
      const checked = validateExcelRow(satirlar[idx], existingCodes, seen, idx + 1);
      if (checked.skipped) {
        atlanan.push({ rowIndex: checked.rowIndex, demirbas_kodu: checked.normalized.demirbas_kodu, neden: checked.warnings[0] });
        continue;
      }
      if (!checked.valid) {
        hatali.push({ rowIndex: checked.rowIndex, demirbas_kodu: checked.normalized.demirbas_kodu, hatalar: checked.errors });
        continue;
      }

      const n = checked.normalized;
      const gMatch = groupsRs.rows.find(
        g => g.ad.toLowerCase() === n.grup_adi.toLowerCase() || g.kod.toLowerCase() === n.grup_adi.toLowerCase()
      );
      const id = uuidv4();
      const hasDetail = Array.isArray(n.onceki_yillik_dokum) && n.onceki_yillik_dokum.length > 0;

      const stmts = [{
        sql: `INSERT INTO demirbaslar
              (id, company_id, demirbas_kodu, demirbas_adi, grup_id, grup_adi, alis_tarihi, aktife_giris_tarihi,
               fatura_no, satici_adi, alis_bedeli, kdv_tutari, amortismana_tabi_deger,
               amortisman_yontemi, faydali_omur, amortisman_orani, kist_uygulansin, binek_otomobil,
               onceki_birikmis_amortisman, onceki_detay_var, son_amortisman_donemi, durum, kaynak_tipi, aciklama)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'aktif', 'excel', ?)`,
        args: [
          id, companyId, n.demirbas_kodu, n.demirbas_adi, gMatch?.id || null, gMatch?.ad || n.grup_adi,
          n.alis_tarihi, n.aktife_giris_tarihi, n.fatura_no, n.satici_adi,
          n.alis_bedeli, n.kdv_tutari, n.amortismana_tabi_deger,
          n.amortisman_yontemi, n.faydali_omur, n.amortisman_orani,
          n.kist_uygulansin, n.binek_otomobil,
          n.onceki_birikmis_amortisman, hasDetail ? 1 : 0, n.son_amortisman_donemi, n.aciklama
        ]
      }];

      if (hasDetail) {
        let running = 0;
        for (const dItem of n.onceki_yillik_dokum) {
          const amt = round2(Number(dItem.tutar) || 0);
          if (amt <= 0) continue;
          const prev = running;
          running = round2(running + amt);
          stmts.push({
            sql: `INSERT INTO demirbas_amortisman_kayitlari
                  (id, company_id, demirbas_id, donem_yil, donem_ay, kaynak, raporlama_tipi, yontem,
                   matrah, oran, tutar, onceki_birikmis, yeni_birikmis, kalan_net_deger, aciklama)
                  VALUES (?, ?, ?, ?, NULL, 'onceki_devir', 'vergi', ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [
              uuidv4(), companyId, id, Number(dItem.yil), n.amortisman_yontemi,
              n.amortismana_tabi_deger, n.amortisman_orani, amt, prev, running,
              round2(Math.max(0, n.amortismana_tabi_deger - running)),
              dItem.aciklama || 'Excel geçmiş dönem yıllık amortisman devri'
            ]
          });
        }
      } else if (n.onceki_birikmis_amortisman > 0) {
        const yil = Number(String(n.son_amortisman_donemi || n.alis_tarihi).slice(0, 4)) || new Date().getFullYear() - 1;
        stmts.push({
          sql: `INSERT INTO demirbas_amortisman_kayitlari
                (id, company_id, demirbas_id, donem_yil, donem_ay, kaynak, raporlama_tipi, yontem,
                 matrah, oran, tutar, onceki_birikmis, yeni_birikmis, kalan_net_deger, aciklama)
                VALUES (?, ?, ?, ?, NULL, 'onceki_devir', 'vergi', ?, ?, ?, ?, 0, ?, ?, ?)`,
          args: [
            uuidv4(), companyId, id, yil, n.amortisman_yontemi,
            n.amortismana_tabi_deger, n.amortisman_orani, n.onceki_birikmis_amortisman,
            n.onceki_birikmis_amortisman, n.kalan_net_deger,
            'Excel toplam birikmiş amortisman devri (detaylı yıllık döküm bulunmuyor)'
          ]
        });
      }

      await client.batch(stmts, 'write');
      existingCodes.add(n.demirbas_kodu);
      basarili.push({ rowIndex: checked.rowIndex, id, demirbas_kodu: n.demirbas_kodu });
    }

    res.json({
      success: true,
      rapor: {
        basariliSayisi: basarili.length,
        hataliSayisi: hatali.length,
        atlananSayisi: atlanan.length,
        basarili,
        hatali,
        atlanan
      },
      message: `${basarili.length} aktarıldı, ${atlanan.length} atlandı, ${hatali.length} hatalı.`
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Geçmiş dönem toplam devrini sonradan yıl bazında dökümle güncelle
router.post('/api/demirbas/:id/gecmis-dokum', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const { dokum = [] } = req.body || {};
    const assetRs = await client.execute({
      sql: 'SELECT * FROM demirbaslar WHERE id = ? AND company_id = ?',
      args: [req.params.id, companyId]
    });
    if (assetRs.rows.length === 0) return res.status(404).json({ success: false, message: 'Demirbaş bulunamadı.' });
    const asset = assetRs.rows[0];
    const base = round2(Number(asset.amortismana_tabi_deger) > 0 ? asset.amortismana_tabi_deger : asset.alis_bedeli);
    const sum = round2(dokum.reduce((acc, d) => acc + (Number(d.tutar) || 0), 0));
    if (sum > base + 0.01) {
      return res.status(400).json({ success: false, message: 'Yıllık döküm toplamı amortismana tabi değeri aşamaz.' });
    }

    const stmts = [
      {
        sql: "DELETE FROM demirbas_amortisman_kayitlari WHERE company_id = ? AND demirbas_id = ? AND kaynak = 'onceki_devir'",
        args: [companyId, asset.id]
      }
    ];
    let running = 0;
    for (const d of dokum.sort((a, b) => Number(a.yil) - Number(b.yil))) {
      const amt = round2(Number(d.tutar) || 0);
      if (amt <= 0) continue;
      const prev = running;
      running = round2(running + amt);
      stmts.push({
        sql: `INSERT INTO demirbas_amortisman_kayitlari
              (id, company_id, demirbas_id, donem_yil, donem_ay, kaynak, raporlama_tipi, yontem,
               matrah, oran, tutar, onceki_birikmis, yeni_birikmis, kalan_net_deger, aciklama)
              VALUES (?, ?, ?, ?, NULL, 'onceki_devir', 'vergi', ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          uuidv4(), companyId, asset.id, Number(d.yil), asset.amortisman_yontemi,
          base, asset.amortisman_orani, amt, prev, running, round2(Math.max(0, base - running)),
          d.aciklama || 'Sonradan eklenen geçmiş dönem amortisman dökümü'
        ]
      });
    }
    stmts.push({
      sql: 'UPDATE demirbaslar SET onceki_birikmis_amortisman = ?, onceki_detay_var = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND company_id = ?',
      args: [running, asset.id, companyId]
    });
    await client.batch(stmts, 'write');
    res.json({ success: true, toplam: running, message: 'Geçmiş dönem yıllık amortisman dökümü kaydedildi.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==================== 5. AMORTİSMAN HESAPLAMA (ÖNİZLEME & KAYIT) ====================
router.post('/api/demirbas/amortisman-hesapla', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const { yil, ay = null, raporlamaTipi = 'vergi', kaydet = false } = req.body || {};
    const periodYear = Number(yil);
    const periodMonth = ay !== null && ay !== undefined && ay !== '' ? Number(ay) : null;
    if (!Number.isFinite(periodYear) || periodYear < 1990 || periodYear > 2100) {
      return res.status(400).json({ success: false, message: 'Geçerli bir dönem yılı giriniz.' });
    }

    const [assetsRs, existingPeriodRs] = await Promise.all([
      client.execute({
        sql: 'SELECT * FROM demirbaslar WHERE company_id = ? ORDER BY demirbas_kodu ASC',
        args: [companyId]
      }),
      client.execute({
        sql: `SELECT demirbas_id FROM demirbas_amortisman_kayitlari
              WHERE company_id = ? AND donem_yil = ? AND COALESCE(donem_ay, 0) = ? AND kaynak = 'sistem_hesap' AND raporlama_tipi = ?`,
        args: [companyId, periodYear, periodMonth || 0, raporlamaTipi]
      })
    ]);
    const alreadyDone = new Set(existingPeriodRs.rows.map(r => r.demirbas_id));

    const results = [];
    const insertStmts = [];
    let totalAmount = 0;
    let totalKkeg = 0;

    for (const asset of assetsRs.rows) {
      const acc = await getAssetAccumulated(companyId, asset.id, raporlamaTipi);
      if (alreadyDone.has(asset.id)) {
        results.push({
          demirbas_id: asset.id,
          demirbas_kodu: asset.demirbas_kodu,
          demirbas_adi: asset.demirbas_adi,
          grup_adi: asset.grup_adi,
          yontem: asset.amortisman_yontemi,
          tutar: 0,
          kkegTutari: 0,
          oncekiBirikmis: acc.total,
          yeniBirikmis: acc.total,
          kalanNetDeger: round2(Math.max(0, (Number(asset.amortismana_tabi_deger) || Number(asset.alis_bedeli)) - acc.total)),
          atlandi: true,
          skippedReason: 'Bu dönem için amortisman zaten hesaplanmış (mükerrer engellendi).'
        });
        continue;
      }

      const calc = calculatePeriodDepreciation(asset, periodYear, periodMonth, acc.total, { raporlamaTipi });
      results.push({
        demirbas_id: asset.id,
        demirbas_kodu: asset.demirbas_kodu,
        demirbas_adi: asset.demirbas_adi,
        grup_id: asset.grup_id,
        grup_adi: asset.grup_adi,
        ...calc,
        atlandi: Boolean(calc.skippedReason)
      });

      if (!calc.skippedReason && calc.tutar > 0) {
        totalAmount = round2(totalAmount + calc.tutar);
        totalKkeg = round2(totalKkeg + (calc.kkegTutari || 0));
        if (kaydet) {
          insertStmts.push({
            sql: `INSERT INTO demirbas_amortisman_kayitlari
                  (id, company_id, demirbas_id, donem_yil, donem_ay, kaynak, raporlama_tipi, yontem,
                   matrah, oran, tutar, onceki_birikmis, yeni_birikmis, kalan_net_deger, kkeg_tutari, aciklama)
                  VALUES (?, ?, ?, ?, ?, 'sistem_hesap', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [
              uuidv4(), companyId, asset.id, periodYear, periodMonth, raporlamaTipi, calc.yontem,
              calc.matrah, calc.oran, calc.tutar, calc.oncekiBirikmis, calc.yeniBirikmis,
              calc.kalanNetDeger, calc.kkegTutari || 0, calc.aciklama
            ]
          });
          insertStmts.push({
            sql: 'UPDATE demirbaslar SET son_amortisman_donemi = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND company_id = ?',
            args: [periodMonth ? `${periodYear}-${String(periodMonth).padStart(2, '0')}` : String(periodYear), asset.id, companyId]
          });
        }
      }
    }

    if (kaydet && insertStmts.length > 0) {
      await client.batch(insertStmts, 'write');
    }

    res.json({
      success: true,
      kaydedildi: Boolean(kaydet),
      donem: { yil: periodYear, ay: periodMonth, raporlamaTipi },
      toplamAmortisman: totalAmount,
      toplamKkeg: totalKkeg,
      hesaplananAdet: results.filter(r => !r.atlandi && r.tutar > 0).length,
      atlananAdet: results.filter(r => r.atlandi).length,
      data: results
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==================== 6. MUHASEBE FİŞİ ÖNİZLEME, ONAY & İPTAL ====================
router.get('/api/demirbas/fisler', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const rs = await client.execute({
      sql: 'SELECT * FROM demirbas_muhasebe_fisleri WHERE company_id = ? ORDER BY created_at DESC',
      args: [companyId]
    });
    res.json({
      success: true,
      data: rs.rows.map(r => ({ ...r, satirlar: JSON.parse(r.satirlar_json || '[]') }))
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

async function buildAmortismanVoucherLines(companyId, yil, ay, raporlamaTipi = 'vergi') {
  const [logsRs, groupsRs] = await Promise.all([
    client.execute({
      sql: `SELECT k.*, d.demirbas_kodu, d.demirbas_adi, d.grup_id, d.grup_adi
            FROM demirbas_amortisman_kayitlari k
            JOIN demirbaslar d ON d.id = k.demirbas_id
            WHERE k.company_id = ? AND k.donem_yil = ? AND COALESCE(k.donem_ay, 0) = ?
              AND k.kaynak = 'sistem_hesap' AND k.raporlama_tipi = ? AND k.fis_id IS NULL`,
      args: [companyId, Number(yil), ay ? Number(ay) : 0, raporlamaTipi]
    }),
    client.execute({
      sql: 'SELECT * FROM demirbas_gruplari WHERE company_id = ?',
      args: [companyId]
    })
  ]);

  const gMap = new Map(groupsRs.rows.map(g => [g.id, g]));
  const debitMap = new Map();
  const creditMap = new Map();

  for (const log of logsRs.rows) {
    const g = gMap.get(log.grup_id) || {};
    const giderKod = g.gider_hesap_kodu || '770.05';
    const birikmisKod = g.birikmis_hesap_kodu || '257.01';
    const amt = round2(log.tutar);
    if (amt <= 0) continue;
    debitMap.set(giderKod, round2((debitMap.get(giderKod) || 0) + amt));
    creditMap.set(birikmisKod, round2((creditMap.get(birikmisKod) || 0) + amt));
  }

  const satirlar = [];
  for (const [kod, tutar] of debitMap.entries()) {
    satirlar.push({ hesapKodu: kod, aciklama: `${yil}${ay ? `-${String(ay).padStart(2, '0')}` : ''} Amortisman Gideri`, borc: tutar, alacak: 0 });
  }
  for (const [kod, tutar] of creditMap.entries()) {
    satirlar.push({ hesapKodu: kod, aciklama: `${yil}${ay ? `-${String(ay).padStart(2, '0')}` : ''} Birikmiş Amortisman`, borc: 0, alacak: tutar });
  }
  const toplamBorc = round2(satirlar.reduce((a, s) => a + s.borc, 0));
  const toplamAlacak = round2(satirlar.reduce((a, s) => a + s.alacak, 0));
  return { satirlar, toplamBorc, toplamAlacak, kayitIds: logsRs.rows.map(r => r.id) };
}

router.post('/api/demirbas/fis-onizle', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const { yil, ay = null, raporlamaTipi = 'vergi' } = req.body || {};
    const built = await buildAmortismanVoucherLines(companyId, yil, ay, raporlamaTipi);
    res.json({ success: true, ...built, dengeli: Math.abs(built.toplamBorc - built.toplamAlacak) < 0.01 });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/demirbas/fis-olustur', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const { yil, ay = null, raporlamaTipi = 'vergi', aciklama = '' } = req.body || {};
    const periodYear = Number(yil);
    const periodMonth = ay !== null && ay !== undefined && ay !== '' ? Number(ay) : null;

    // Aynı dönem için aktif/taslak mükerrer fiş kontrolü
    const dup = await client.execute({
      sql: `SELECT id, durum FROM demirbas_muhasebe_fisleri
            WHERE company_id = ? AND donem_yil = ? AND COALESCE(donem_ay, 0) = ?
              AND fis_tipi = 'amortisman' AND durum IN ('taslak', 'onaylandi')`,
      args: [companyId, periodYear, periodMonth || 0]
    });
    if (dup.rows.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Bu dönem için zaten bir amortisman muhasebe fişi bulunuyor (mükerrer fiş engellendi).'
      });
    }

    const built = await buildAmortismanVoucherLines(companyId, periodYear, periodMonth, raporlamaTipi);
    if (built.satirlar.length === 0 || built.toplamBorc <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Bu dönem için fiş oluşturulacak yeni sistem amortisman kaydı bulunamadı (geçmiş dönem devirleri tekrar gider yazılmaz).'
      });
    }
    if (Math.abs(built.toplamBorc - built.toplamAlacak) >= 0.01) {
      return res.status(400).json({ success: false, message: 'Fiş borç ve alacak toplamları eşit değil.' });
    }

    const fisId = uuidv4();
    const fisNo = `AMR-${periodYear}${periodMonth ? String(periodMonth).padStart(2, '0') : '12'}-${Date.now().toString().slice(-4)}`;
    const fisTarihi = periodMonth
      ? `${periodYear}-${String(periodMonth).padStart(2, '0')}-28`
      : `${periodYear}-12-31`;

    const stmts = [
      {
        sql: `INSERT INTO demirbas_muhasebe_fisleri
              (id, company_id, fis_no, fis_tarihi, donem_yil, donem_ay, fis_tipi, toplam_borc, toplam_alacak,
               durum, satirlar_json, aciklama, created_by)
              VALUES (?, ?, ?, ?, ?, ?, 'amortisman', ?, ?, 'taslak', ?, ?, ?)`,
        args: [
          fisId, companyId, fisNo, fisTarihi, periodYear, periodMonth,
          built.toplamBorc, built.toplamAlacak, JSON.stringify(built.satirlar),
          aciklama || `${periodYear} Amortisman Mahsup Fişi`, req.user?.username || 'sistem'
        ]
      }
    ];
    for (const kid of built.kayitIds) {
      stmts.push({
        sql: 'UPDATE demirbas_amortisman_kayitlari SET fis_id = ? WHERE id = ? AND company_id = ?',
        args: [fisId, kid, companyId]
      });
    }
    await client.batch(stmts, 'write');
    res.json({ success: true, id: fisId, fis_no: fisNo, toplam: built.toplamBorc, message: 'Taslak amortisman fişi oluşturuldu.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/demirbas/fis/:id/onayla', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    await client.execute({
      sql: "UPDATE demirbas_muhasebe_fisleri SET durum = 'onaylandi', onay_tarihi = CURRENT_TIMESTAMP WHERE id = ? AND company_id = ? AND durum = 'taslak'",
      args: [req.params.id, companyId]
    });
    res.json({ success: true, message: 'Muhasebe fişi onaylandı.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/demirbas/fis/:id/iptal', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    await client.batch([
      {
        sql: "UPDATE demirbas_muhasebe_fisleri SET durum = 'iptal' WHERE id = ? AND company_id = ?",
        args: [req.params.id, companyId]
      },
      {
        sql: 'UPDATE demirbas_amortisman_kayitlari SET fis_id = NULL WHERE fis_id = ? AND company_id = ?',
        args: [req.params.id, companyId]
      }
    ], 'write');
    res.json({ success: true, message: 'Muhasebe fişi iptal edildi ve amortisman bağlantısı serbest bırakıldı.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==================== 7. SATIŞ / HURDAYA AYIRMA ====================
router.post('/api/demirbas/:id/elden-cikar', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const { islemTipi = 'satis', tarih, satisBedeli = 0, aciklama = '' } = req.body || {};
    if (!tarih) return res.status(400).json({ success: false, message: 'İşlem tarihi zorunludur.' });

    const assetRs = await client.execute({
      sql: 'SELECT * FROM demirbaslar WHERE id = ? AND company_id = ?',
      args: [req.params.id, companyId]
    });
    if (assetRs.rows.length === 0) return res.status(404).json({ success: false, message: 'Demirbaş bulunamadı.' });
    const asset = assetRs.rows[0];
    if (asset.durum !== 'aktif') {
      return res.status(409).json({ success: false, message: `Demirbaş zaten "${asset.durum}" durumunda.` });
    }

    const groupRs = asset.grup_id
      ? await client.execute({ sql: 'SELECT * FROM demirbas_gruplari WHERE id = ? AND company_id = ?', args: [asset.grup_id, companyId] })
      : { rows: [] };
    const g = groupRs.rows[0] || {};
    const acc = await getAssetAccumulated(companyId, asset.id, 'vergi');
    const disp = calculateDisposal(asset, acc.total, satisBedeli, islemTipi);

    const aktifKod = g.aktif_hesap_kodu || '255';
    const birikmisKod = g.birikmis_hesap_kodu || '257.01';
    const karKod = g.satis_kar_hesap_kodu || '679';
    const zararKod = g.satis_zarar_hesap_kodu || '689';

    const satirlar = [];
    if (disp.birikmisAmortisman > 0) {
      satirlar.push({ hesapKodu: birikmisKod, aciklama: `${asset.demirbas_kodu} birikmiş amortisman kapatma`, borc: disp.birikmisAmortisman, alacak: 0 });
    }
    if (islemTipi === 'satis' && disp.satisBedeli > 0) {
      satirlar.push({ hesapKodu: '120', aciklama: `${asset.demirbas_kodu} satış alacağı`, borc: disp.satisBedeli, alacak: 0 });
    }
    if (disp.isLoss) {
      satirlar.push({ hesapKodu: zararKod, aciklama: `${asset.demirbas_kodu} satış/hurda zararı`, borc: Math.abs(disp.karZarar), alacak: 0 });
    }
    satirlar.push({ hesapKodu: aktifKod, aciklama: `${asset.demirbas_kodu} aktiften çıkış`, borc: 0, alacak: disp.alisBedeli });
    if (disp.isProfit) {
      satirlar.push({ hesapKodu: karKod, aciklama: `${asset.demirbas_kodu} satış kârı`, borc: 0, alacak: disp.karZarar });
    }

    const toplamBorc = round2(satirlar.reduce((a, s) => a + s.borc, 0));
    const toplamAlacak = round2(satirlar.reduce((a, s) => a + s.alacak, 0));
    const fisId = uuidv4();
    const fisNo = `${islemTipi === 'hurda' ? 'HRD' : 'STS'}-${Date.now().toString().slice(-5)}`;
    const newStatus = islemTipi === 'hurda' ? 'hurda' : (islemTipi === 'kullanim_disi' ? 'kullanim_disi' : 'satildi');

    await client.batch([
      {
        sql: `INSERT INTO demirbas_muhasebe_fisleri
              (id, company_id, fis_no, fis_tarihi, donem_yil, donem_ay, fis_tipi, toplam_borc, toplam_alacak,
               durum, satirlar_json, aciklama, created_by)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'taslak', ?, ?, ?)`,
        args: [
          fisId, companyId, fisNo, tarih, Number(String(tarih).slice(0, 4)), Number(String(tarih).slice(5, 7)) || null,
          islemTipi === 'hurda' ? 'hurda' : 'satis', toplamBorc, toplamAlacak,
          JSON.stringify(satirlar), aciklama || `${asset.demirbas_kodu} ${newStatus}`, req.user?.username || 'sistem'
        ]
      },
      {
        sql: `INSERT INTO demirbas_islemleri
              (id, company_id, demirbas_id, islem_tipi, tarih, birikmis_amortisman, net_defter_degeri,
               satis_bedeli, kar_zarar, fis_id, aciklama)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          uuidv4(), companyId, asset.id, newStatus, tarih,
          disp.birikmisAmortisman, disp.netDefterDegeri, disp.satisBedeli, disp.karZarar, fisId, aciklama || null
        ]
      },
      {
        sql: `UPDATE demirbaslar SET
                durum = ?, satis_tarihi = ?, satis_bedeli = ?, satis_kar_zarar = ?, updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND company_id = ?`,
        args: [newStatus, tarih, disp.satisBedeli, disp.karZarar, asset.id, companyId]
      }
    ], 'write');

    res.json({ success: true, ...disp, durum: newStatus, fisId, fisNo, satirlar, message: `İşlem kaydedildi (${newStatus}).` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==================== 8. RAPORLAR (9 RAPOR TİPİ) ====================
router.get('/api/demirbas/raporlar', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const tip = String(req.query.tip || 'liste');
    const yil = req.query.yil ? Number(req.query.yil) : null;

    const [assetsRs, logsRs] = await Promise.all([
      client.execute({ sql: 'SELECT * FROM demirbaslar WHERE company_id = ? ORDER BY demirbas_kodu ASC', args: [companyId] }),
      client.execute({
        sql: `SELECT k.*, d.demirbas_kodu, d.demirbas_adi, d.grup_adi
              FROM demirbas_amortisman_kayitlari k
              JOIN demirbaslar d ON d.id = k.demirbas_id
              WHERE k.company_id = ? ORDER BY k.donem_yil DESC, COALESCE(k.donem_ay, 0) DESC`,
        args: [companyId]
      })
    ]);

    const agg = new Map();
    for (const r of logsRs.rows) {
      const cur = agg.get(r.demirbas_id) || { prior: 0, sys: 0 };
      if (r.kaynak === 'onceki_devir') cur.prior += Number(r.tutar || 0);
      else cur.sys += Number(r.tutar || 0);
      agg.set(r.demirbas_id, cur);
    }
    const assets = assetsRs.rows.map(a => {
      const s = agg.get(a.id) || { prior: 0, sys: 0 };
      const onceki = round2(Math.max(Number(a.onceki_birikmis_amortisman || 0), s.prior));
      const cari = round2(s.sys);
      const top = round2(onceki + cari);
      const base = round2(Number(a.amortismana_tabi_deger) > 0 ? a.amortismana_tabi_deger : a.alis_bedeli);
      return { ...a, onceki_birikmis: onceki, sistem_amortisman: cari, toplam_birikmis: top, kalan_net_deger: round2(Math.max(0, base - top)) };
    });

    if (tip === 'yillik') {
      const filtered = logsRs.rows.filter(r => !yil || Number(r.donem_yil) === yil);
      return res.json({ success: true, tip, data: filtered });
    }
    if (tip === 'aylik') {
      const filtered = logsRs.rows.filter(r => r.donem_ay !== null && (!yil || Number(r.donem_yil) === yil));
      return res.json({ success: true, tip, data: filtered });
    }
    if (tip === 'devir') {
      return res.json({ success: true, tip, data: logsRs.rows.filter(r => r.kaynak === 'onceki_devir') });
    }
    if (tip === 'elden-cikarilan') {
      return res.json({ success: true, tip, data: assets.filter(a => a.durum !== 'aktif') });
    }
    if (tip === 'grup') {
      const byGroup = new Map();
      for (const a of assets) {
        const key = a.grup_adi || 'Diğer';
        const g = byGroup.get(key) || { grup_adi: key, adet: 0, toplam_bedel: 0, onceki_birikmis: 0, sistem_amortisman: 0, toplam_birikmis: 0, kalan_net_deger: 0 };
        g.adet += 1;
        g.toplam_bedel = round2(g.toplam_bedel + (Number(a.amortismana_tabi_deger) || Number(a.alis_bedeli) || 0));
        g.onceki_birikmis = round2(g.onceki_birikmis + a.onceki_birikmis);
        g.sistem_amortisman = round2(g.sistem_amortisman + a.sistem_amortisman);
        g.toplam_birikmis = round2(g.toplam_birikmis + a.toplam_birikmis);
        g.kalan_net_deger = round2(g.kalan_net_deger + a.kalan_net_deger);
        byGroup.set(key, g);
      }
      return res.json({ success: true, tip, data: Array.from(byGroup.values()) });
    }
    // 'liste' | 'demirbas-amortisman' | 'birikmis' | 'net-deger'
    return res.json({ success: true, tip, data: assets });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==================== TEK DEMİRBAŞ DETAYI (en sona kondu ki sabit rotaları ezmesin) ====================
router.get('/api/demirbas/:id', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const [assetRs, logsRs, opsRs, linksRs] = await Promise.all([
      client.execute({ sql: 'SELECT * FROM demirbaslar WHERE id = ? AND company_id = ?', args: [req.params.id, companyId] }),
      client.execute({
        sql: 'SELECT * FROM demirbas_amortisman_kayitlari WHERE company_id = ? AND demirbas_id = ? ORDER BY donem_yil ASC, COALESCE(donem_ay, 0) ASC',
        args: [companyId, req.params.id]
      }),
      client.execute({
        sql: 'SELECT * FROM demirbas_islemleri WHERE company_id = ? AND demirbas_id = ? ORDER BY tarih DESC',
        args: [companyId, req.params.id]
      }),
      client.execute({
        sql: 'SELECT * FROM demirbas_fatura_baglantilari WHERE company_id = ? AND demirbas_id = ?',
        args: [companyId, req.params.id]
      })
    ]);
    if (assetRs.rows.length === 0) return res.status(404).json({ success: false, message: 'Demirbaş bulunamadı.' });
    const acc = await getAssetAccumulated(companyId, req.params.id, 'vergi');
    const asset = assetRs.rows[0];
    const base = round2(Number(asset.amortismana_tabi_deger) > 0 ? asset.amortismana_tabi_deger : asset.alis_bedeli);
    res.json({
      success: true,
      data: {
        ...asset,
        onceki_birikmis_amortisman: acc.prior,
        sistem_birikmis_amortisman: acc.system,
        toplam_birikmis_amortisman: acc.total,
        kalan_net_deger: round2(Math.max(0, base - acc.total)),
        amortismanGecmisi: logsRs.rows,
        islemler: opsRs.rows,
        faturaBaglantilari: linksRs.rows
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
