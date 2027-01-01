import express from 'express';
import axios from 'axios';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { XMLParser } from 'fast-xml-parser';
import { client } from '../db.js';
import { authMiddleware, permissionMiddleware } from '../auth.js';
import { xmlParser, n } from '../utils/shared.js';

const router = express.Router();

const anyCariOrBankPermission = (req, res, next) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Unauthorized' });
  if (req.user.role === 'super_admin' || req.user.role === 'admin') return next();
  const p = req.user.permissions || {};
  if (p.cariler === true || p.bankaFinans === true) return next();
  return res.status(403).json({ success: false, message: 'Bu işlem için yetkiniz bulunmamaktadır (cariler/bankaFinans).' });
};
const tcmbRateCache = new Map();
const TCMB_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

const ARTIS_TURLERI = ['tahsilat', 'satis_faturasi', 'alis_iade', 'cek_senet_alinan', 'diger_gelir'];
const AZALIS_TURLERI = [
  'odeme', 'alis_faturasi', 'satis_iade', 'vergi_kdv', 'vergi_muhtasar', 'vergi_gecici',
  'vergi_damga', 'maas_odemesi', 'kira_odemesi', 'banka_masrafi', 'ssk_odemesi',
  'genel_gider', 'kredi_karti_odemesi', 'cek_senet_verilen'
];

function computeBankDelta({ islemTuru, tutar, dovizTuru, dovizTutar, aciklama }) {
  const isForeign = dovizTuru && String(dovizTuru).toUpperCase() !== 'TRY' && Number(dovizTutar) > 0;
  const amount = Math.abs(Number(isForeign ? dovizTutar : tutar) || 0);
  if (amount <= 0) return 0;
  if (ARTIS_TURLERI.includes(islemTuru)) return amount;
  if (AZALIS_TURLERI.includes(islemTuru)) return -amount;
  if (islemTuru === 'transfer') {
    return String(aciklama || '').toUpperCase().includes('GELEN') ? amount : -amount;
  }
  return 0;
}

function buildMovementHash(companyId, item, seq = 0) {
  if (item.islemHash) return String(item.islemHash);
  const normDesc = String(item.aciklama || '')
    .replace(/\[.*?TRANSFER\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
  const amt = Number(item.dovizTutar && item.dovizTuru && item.dovizTuru !== 'TRY' ? item.dovizTutar : item.tutar) || 0;
  const raw = `${companyId}|${item.bankaId || ''}|${item.tarih || ''}|${item.islemTuru || ''}|${amt.toFixed(2)}|${normDesc}|${seq}`;
  return crypto.createHash('sha1').update(raw).digest('hex');
}

router.post('/api/reconciliation/batch-close', authMiddleware, permissionMiddleware('bankaFinans'), async (req, res) => {
  const { matches } = req.body; // Array of { hareketId, faturaId, faturaTipi: 'satis'|'alis', odemeTarihi, tutar }
  if (!Array.isArray(matches) || matches.length === 0) {
    return res.status(400).json({ success: false, message: 'Eşleşme listesi boş.' });
  }

  let closedCount = 0;
  for (const m of matches) {
    try {
      const isSatis = m.faturaTipi === 'satis';
      const table = isSatis ? 'satis_faturalari' : 'alis_faturalari';
      const totalCol = isSatis ? 'alinan_ucret' : 'toplam_tutar';
      const odemeTarihi = m.odemeTarihi || new Date().toISOString().split('T')[0];

      // Mükerrer cari_hareket_id kontrolü
      if (m.hareketId) {
        const dupRs = await client.execute({
          sql: `SELECT id FROM fatura_tahsilatlar WHERE company_id = ? AND cari_hareket_id = ? LIMIT 1`,
          args: [req.user.companyId, m.hareketId]
        });
        if (dupRs.rows.length > 0) {
          continue;
        }
      }

      // Mevcut fatura bilgilerini çek (Tam / Kısmi ödeme ve cari_id kontrolü için)
      const invRs = await client.execute({
        sql: `SELECT id, ${totalCol} as total_amount, COALESCE(odenen_tutar, 0) as odenen_tutar, cari_id, muhasebe_kodu FROM ${table} WHERE id = ? AND company_id = ?`,
        args: [m.faturaId, req.user.companyId]
      });
      const invRow = invRs.rows[0];
      if (!invRow) continue;

      const totalAmount = Number(invRow.total_amount) || 0;
      const currentPaid = Number(invRow.odenen_tutar) || 0;
      const paymentAmount = Number(m.tutar) > 0 ? Number(m.tutar) : Math.max(0, totalAmount - currentPaid);

      const newPaid = Math.min(totalAmount, Math.round((currentPaid + paymentAmount) * 100) / 100);
      const newRemaining = Math.max(0, Math.round((totalAmount - newPaid) * 100) / 100);
      const newStatus = newRemaining <= 0.005 ? 'odendi' : 'kismi_odendi';

      const batchStmts = [
        {
          sql: `UPDATE ${table} SET odeme_durumu = ?, odeme_tarihi = ?, odenen_tutar = ?, kalan_tutar = ? WHERE id = ? AND company_id = ?`,
          args: [newStatus, odemeTarihi, newPaid, newRemaining, m.faturaId, req.user.companyId]
        }
      ];

      // Banka hareketine bağlı fatura ID'sini ve eksikse cari_id'sini bağla
      if (m.hareketId) {
        batchStmts.push({
          sql: `UPDATE cari_hareketler SET bagli_fatura_id = ?, cari_id = COALESCE(NULLIF(cari_id, ''), ?) WHERE id = ? AND company_id = ?`,
          args: [m.faturaId, invRow.cari_id || null, m.hareketId, req.user.companyId]
        });
      }

      // Fatura tahsilat/ödeme geçmişine kaydet
      if (paymentAmount > 0) {
        const ftId = 'ft_rec_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
        batchStmts.push({
          sql: `INSERT INTO fatura_tahsilatlar (id, company_id, fatura_id, fatura_tipi, tarih, tutar, aciklama, cari_hareket_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            ftId,
            req.user.companyId,
            m.faturaId,
            isSatis ? 'satis' : 'alis',
            odemeTarihi,
            paymentAmount,
            newStatus === 'odendi' ? 'Otomatik Banka Eşleştirme (Tam Kapama)' : 'Otomatik Banka Eşleştirme (Kısmi Ödeme)',
            m.hareketId || null
          ]
        });
      }

      await client.batch(batchStmts, 'write');
      closedCount++;
    } catch (e) {
      console.warn(`[Reconciliation] Eşleşme kapatılamadı (${m.faturaId}):`, e.message);
    }
  }

  res.json({ success: true, message: `${closedCount} adet fatura ve banka hareketi başarıyla eşleştirilip kapatıldı.`, closedCount });
});

// ==========================================
// --- LUCA AKTARIM DURUMU (KALICI VERİTABANI KAYDI) ---
// ==========================================

// Cari Yaşlandırma Raporu (0-30 / 31-60 / 61-90 / 90+ gün)
router.get('/api/cariler/yaslandirma', authMiddleware, permissionMiddleware('cariler'), async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const tipFilter = String(req.query.tip || 'all'); // 'all' | 'alacak' | 'borc'
    const refDateStr = req.query.tarih ? String(req.query.tarih).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const refMs = Date.parse(`${refDateStr}T00:00:00Z`) || Date.now();
    const r2 = (v) => Math.round(((Number(v) || 0) + Number.EPSILON) * 100) / 100;

    const [carilerRs, satisRs, alisRs] = await Promise.all([
      client.execute({ sql: 'SELECT id, unvan, vkn_tckn, tip FROM cariler WHERE company_id = ?', args: [companyId] }),
      client.execute({
        sql: `SELECT id, cari_id, tc_vkn, ad, soyad, fatura_no, fatura_tarihi, vade_tarihi, alinan_ucret,
                     COALESCE(odenen_tutar, 0) AS odenen_tutar, kalan_tutar, odeme_durumu, fatura_tipi
              FROM satis_faturalari
              WHERE company_id = ? AND COALESCE(fatura_tipi, 'SATIS') != 'IADE' AND COALESCE(odeme_durumu, 'odenmedi') != 'odendi'`,
        args: [companyId]
      }),
      client.execute({
        sql: `SELECT id, cari_id, tedarikci_vkn, tedarikci_adi, fatura_no, fatura_tarihi, vade_tarihi, toplam_tutar,
                     COALESCE(odenen_tutar, 0) AS odenen_tutar, kalan_tutar, odeme_durumu, fatura_tipi
              FROM alis_faturalari
              WHERE company_id = ? AND COALESCE(fatura_tipi, 'SATIS') != 'IADE' AND COALESCE(odeme_durumu, 'odenmedi') != 'odendi'`,
        args: [companyId]
      })
    ]);

    const cariMap = new Map(carilerRs.rows.map(c => [c.id, c]));
    const buckets = new Map();

    const addEntry = (key, label, vkn, tur, dueDateStr, kalan) => {
      if (kalan <= 0.005) return;
      if (tipFilter === 'alacak' && tur !== 'alacak') return;
      if (tipFilter === 'borc' && tur !== 'borc') return;
      const dueMs = dueDateStr ? Date.parse(`${String(dueDateStr).slice(0, 10)}T00:00:00Z`) : refMs;
      const diffDays = Number.isFinite(dueMs) ? Math.floor((refMs - dueMs) / 86400000) : 0;

      const cur = buckets.get(key) || {
        cariId: key,
        unvan: label || 'Bilinmeyen Cari',
        vknTckn: vkn || '',
        tur,
        guncel: 0,
        gun0_30: 0,
        gun31_60: 0,
        gun61_90: 0,
        gun90Plus: 0,
        toplamAcik: 0,
        faturaAdedi: 0,
        enEskiGecikme: 0
      };
      if (diffDays <= 0) cur.guncel = r2(cur.guncel + kalan);
      else if (diffDays <= 30) cur.gun0_30 = r2(cur.gun0_30 + kalan);
      else if (diffDays <= 60) cur.gun31_60 = r2(cur.gun31_60 + kalan);
      else if (diffDays <= 90) cur.gun61_90 = r2(cur.gun61_90 + kalan);
      else cur.gun90Plus = r2(cur.gun90Plus + kalan);
      cur.toplamAcik = r2(cur.toplamAcik + kalan);
      cur.faturaAdedi += 1;
      if (diffDays > cur.enEskiGecikme) cur.enEskiGecikme = diffDays;
      buckets.set(key, cur);
    };

    for (const r of satisRs.rows) {
      const total = Number(r.alinan_ucret) || 0;
      const kalan = r.kalan_tutar !== null && r.kalan_tutar !== undefined && Number(r.kalan_tutar) >= 0
        ? Number(r.kalan_tutar)
        : Math.max(0, total - (Number(r.odenen_tutar) || 0));
      const c = r.cari_id ? cariMap.get(r.cari_id) : null;
      const unvan = c?.unvan || `${r.ad || ''} ${r.soyad || ''}`.trim() || r.tc_vkn || 'Müşteri';
      addEntry(`alacak:${r.cari_id || r.tc_vkn || r.id}`, unvan, c?.vkn_tckn || r.tc_vkn, 'alacak', r.vade_tarihi || r.fatura_tarihi, r2(kalan));
    }

    for (const r of alisRs.rows) {
      const total = Number(r.toplam_tutar) || 0;
      const kalan = r.kalan_tutar !== null && r.kalan_tutar !== undefined && Number(r.kalan_tutar) >= 0
        ? Number(r.kalan_tutar)
        : Math.max(0, total - (Number(r.odenen_tutar) || 0));
      const c = r.cari_id ? cariMap.get(r.cari_id) : null;
      const unvan = c?.unvan || r.tedarikci_adi || r.tedarikci_vkn || 'Tedarikçi';
      addEntry(`borc:${r.cari_id || r.tedarikci_vkn || r.id}`, unvan, c?.vkn_tckn || r.tedarikci_vkn, 'borc', r.vade_tarihi || r.fatura_tarihi, r2(kalan));
    }

    const data = Array.from(buckets.values()).sort((a, b) => b.toplamAcik - a.toplamAcik);
    const ozet = data.reduce((acc, row) => ({
      guncel: r2(acc.guncel + row.guncel),
      gun0_30: r2(acc.gun0_30 + row.gun0_30),
      gun31_60: r2(acc.gun31_60 + row.gun31_60),
      gun61_90: r2(acc.gun61_90 + row.gun61_90),
      gun90Plus: r2(acc.gun90Plus + row.gun90Plus),
      toplamAcik: r2(acc.toplamAcik + row.toplamAcik),
      cariAdedi: acc.cariAdedi + 1
    }), { guncel: 0, gun0_30: 0, gun31_60: 0, gun61_90: 0, gun90Plus: 0, toplamAcik: 0, cariAdedi: 0 });

    res.json({ success: true, referenceDate: refDateStr, tip: tipFilter, ozet, data });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.get('/api/cariler', authMiddleware, permissionMiddleware('cariler'), async (req, res) => {
  try {
    const rs = await client.execute({
      sql: 'SELECT * FROM cariler WHERE company_id = ? ORDER BY olusturma_tarihi DESC',
      args: [req.user.companyId]
    });
    const mapped = rs.rows.map(r => ({
      id: r.id,
      tip: r.tip,
      unvan: r.unvan,
      vknTckn: r.vkn_tckn,
      vergiDairesi: r.vergi_dairesi,
      adres: r.adres,
      telefon: r.telefon,
      eposta: r.eposta,
      muhasebeKodu: r.muhasebe_kodu,
      olusturmaTarihi: r.olusturma_tarihi
    }));
    res.json({ success: true, data: mapped });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/cariler', authMiddleware, permissionMiddleware('cariler'), async (req, res) => {
  const f = req.body;
  try {
    await client.execute({
      sql: 'INSERT INTO cariler (id,tip,unvan,vkn_tckn,vergi_dairesi,adres,telefon,eposta,muhasebe_kodu,olusturma_tarihi,company_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      args: [n(f.id), n(f.tip), n(f.unvan), n(f.vknTckn), n(f.vergiDairesi), n(f.adres), n(f.telefon), n(f.eposta), n(f.muhasebeKodu), n(f.olusturmaTarihi), req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.post('/api/cariler/bulk-import', authMiddleware, permissionMiddleware('cariler'), async (req, res) => {
  const { cariler } = req.body;
  if (!cariler || !Array.isArray(cariler)) {
    return res.status(400).json({ success: false, message: 'Geçersiz veri formatı' });
  }

  try {
    let successCount = 0;
    for (const cari of cariler) {
      if (!cari.unvan) continue;

      const id = 'c' + Date.now() + Math.random().toString(36).substr(2, 5);
      const tip = cari.tip || 'musteri';

      // VKN veya muhasebe kodu ile eşleşen var mı kontrol et
      let targetId = null;
      if (cari.muhasebeKodu) {
        const rs = await client.execute({ sql: 'SELECT id FROM cariler WHERE muhasebe_kodu = ? AND company_id = ?', args: [cari.muhasebeKodu, req.user.companyId] });
        if (rs.rows.length > 0) targetId = rs.rows[0].id;
      }

      if (!targetId && cari.vknTckn) {
        const rs = await client.execute({ sql: 'SELECT id FROM cariler WHERE vkn_tckn = ? AND company_id = ?', args: [cari.vknTckn, req.user.companyId] });
        if (rs.rows.length > 0) targetId = rs.rows[0].id;
      }

      if (targetId) {
        // Mevcut cariyi güncelle (adres, eposta ve muhasebe kodu boş değilse üzerine yaz)
        await client.execute({
          sql: 'UPDATE cariler SET unvan = COALESCE(?, unvan), vkn_tckn = COALESCE(nullif(?, \'\'), vkn_tckn), adres = COALESCE(nullif(?, \'\'), adres), eposta = COALESCE(nullif(?, \'\'), eposta), muhasebe_kodu = COALESCE(nullif(?, \'\'), muhasebe_kodu), tip = COALESCE(nullif(?, \'\'), tip) WHERE id = ? AND company_id = ?',
          args: [n(cari.unvan), n(cari.vknTckn), n(cari.adres), n(cari.eposta), n(cari.muhasebeKodu), n(tip), targetId, req.user.companyId]
        });
      } else {
        // Yeni ekle
        await client.execute({
          sql: 'INSERT INTO cariler (id,tip,unvan,vkn_tckn,vergi_dairesi,adres,telefon,eposta,muhasebe_kodu,olusturma_tarihi,company_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          args: [id, tip, n(cari.unvan), n(cari.vknTckn), null, n(cari.adres), null, n(cari.eposta), n(cari.muhasebeKodu), new Date().toISOString().split('T')[0], req.user.companyId]
        });
      }
      successCount++;
    }
    res.json({ success: true, count: successCount });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.put('/api/cariler/:id', authMiddleware, permissionMiddleware('cariler'), async (req, res) => {
  const f = req.body;
  try {
    const oldRs = await client.execute({
      sql: 'SELECT * FROM cariler WHERE id = ? AND company_id = ? LIMIT 1',
      args: [req.params.id, req.user.companyId]
    });
    const old = oldRs.rows[0];
    if (!old) return res.status(404).json({ success: false, message: 'Cari bulunamadı' });

    const merged = {
      tip: f.tip !== undefined ? f.tip : old.tip,
      unvan: f.unvan !== undefined ? f.unvan : old.unvan,
      vknTckn: f.vknTckn !== undefined ? f.vknTckn : old.vkn_tckn,
      vergiDairesi: f.vergiDairesi !== undefined ? f.vergiDairesi : old.vergi_dairesi,
      adres: f.adres !== undefined ? f.adres : old.adres,
      telefon: f.telefon !== undefined ? f.telefon : old.telefon,
      eposta: f.eposta !== undefined ? f.eposta : old.eposta,
      muhasebeKodu: f.muhasebeKodu !== undefined ? f.muhasebeKodu : old.muhasebe_kodu,
    };

    await client.execute({
      sql: 'UPDATE cariler SET tip=?,unvan=?,vkn_tckn=?,vergi_dairesi=?,adres=?,telefon=?,eposta=?,muhasebe_kodu=? WHERE id=? AND company_id = ?',
      args: [n(merged.tip), n(merged.unvan), n(merged.vknTckn), n(merged.vergiDairesi), n(merged.adres), n(merged.telefon), n(merged.eposta), n(merged.muhasebeKodu), req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/api/cariler/:id', authMiddleware, permissionMiddleware('cariler'), async (req, res) => {
  try {
    await client.batch([
      {
        sql: "UPDATE cari_hareketler SET cari_id = 'genel-cari' WHERE cari_id = ? AND company_id = ? AND banka_id IS NOT NULL",
        args: [req.params.id, req.user.companyId]
      },
      {
        sql: 'DELETE FROM cari_hareketler WHERE cari_id = ? AND company_id = ? AND banka_id IS NULL',
        args: [req.params.id, req.user.companyId]
      },
      {
        sql: 'UPDATE satis_faturalari SET cari_id = NULL WHERE cari_id = ? AND company_id = ?',
        args: [req.params.id, req.user.companyId]
      },
      {
        sql: 'UPDATE alis_faturalari SET cari_id = NULL WHERE cari_id = ? AND company_id = ?',
        args: [req.params.id, req.user.companyId]
      },
      {
        sql: 'DELETE FROM cariler WHERE id = ? AND company_id = ?',
        args: [req.params.id, req.user.companyId]
      }
    ], 'write');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.get('/api/kur', async (req, res) => {
  try {
    const rawDate = req.query.date ? String(req.query.date).split('T')[0] : '';
    const cacheKey = rawDate || `today_${new Date().toISOString().split('T')[0]}`;
    const cached = tcmbRateCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < TCMB_CACHE_TTL_MS) {
      return res.json(cached.payload);
    }

    let response;
    let success = false;
    let attemptDate;
    if (rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      const [y, m, d] = rawDate.split('-').map(Number);
      attemptDate = new Date(y, m - 1, d, 12, 0, 0);
    } else {
      attemptDate = new Date();
    }

    // Muhasebe kuralları gereği işlemin bir önceki gününün kuru baz alınır
    attemptDate.setDate(attemptDate.getDate() - 1);

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    for (let i = 0; i < 7; i++) {
      let url = 'https://www.tcmb.gov.tr/kurlar/today.xml';
      const checkDay = new Date(attemptDate.getFullYear(), attemptDate.getMonth(), attemptDate.getDate());

      if (checkDay.getTime() < today.getTime()) {
        const year = attemptDate.getFullYear();
        const month = String(attemptDate.getMonth() + 1).padStart(2, '0');
        const day = String(attemptDate.getDate()).padStart(2, '0');
        url = `https://www.tcmb.gov.tr/kurlar/${year}${month}/${day}${month}${year}.xml`;
      }

      try {
        response = await axios.get(url, { responseType: 'text', timeout: 5000 });
        success = true;
        break;
      } catch {
        attemptDate.setDate(attemptDate.getDate() - 1);
      }
    }

    if (!success) {
      response = await axios.get('https://www.tcmb.gov.tr/kurlar/today.xml', { responseType: 'text', timeout: 5000 });
    }

    const result = xmlParser.parse(response.data);
    const currencies = result.Tarih_Date?.Currency || [];
    const rates = {};

    if (Array.isArray(currencies)) {
      currencies.forEach(c => {
        rates[c['@_CurrencyCode']] = {
          ForexBuying: parseFloat(c.ForexBuying),
          ForexSelling: parseFloat(c.ForexSelling),
          BanknoteBuying: parseFloat(c.BanknoteBuying),
          BanknoteSelling: parseFloat(c.BanknoteSelling)
        };
      });
    }

    const payload = { success: true, date: result.Tarih_Date?.['@_Date'], rates };
    tcmbRateCache.set(cacheKey, { ts: Date.now(), payload });
    res.json(payload);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/api/cari-hareketler', authMiddleware, anyCariOrBankPermission, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: 'SELECT * FROM cari_hareketler WHERE company_id = ? ORDER BY tarih DESC',
      args: [req.user.companyId]
    });
    const mapped = rs.rows.map(r => ({
      id: r.id,
      cariId: r.cari_id,
      tarih: r.tarih,
      islemTuru: r.islem_turu,
      tutar: r.tutar,
      aciklama: r.aciklama,
      bagliFaturaId: r.bagli_fatura_id,
      bankaId: r.banka_id,
      dekontDosya: r.dekont_dosya,
      olusturmaTarihi: r.olusturma_tarihi,
      kategoriId: r.kategori_id,
      muhasebeKodu: r.muhasebe_kodu,
      dovizTuru: r.doviz_turu,
      dovizTutar: r.doviz_tutar,
      dovizKuru: r.doviz_kuru,
      lucaTransferredAt: r.luca_transferred_at || null
    }));
    res.json({ success: true, data: mapped });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/cari-hareketler', authMiddleware, anyCariOrBankPermission, async (req, res) => {
  const f = req.body;
  try {
    const safeCariId = f.cariId || 'sistem';
    const safeBankaId = f.bankaId && f.bankaId !== 'nakit' ? f.bankaId : null;
    const stmts = [
      {
        sql: 'INSERT INTO cari_hareketler (id,cari_id,tarih,islem_turu,tutar,aciklama,bagli_fatura_id,banka_id,dekont_dosya,olusturma_tarihi,kategori_id,company_id,muhasebe_kodu,doviz_turu,doviz_tutar,doviz_kuru,islem_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        args: [n(f.id), safeCariId, n(f.tarih), n(f.islemTuru), n(f.tutar), n(f.aciklama), n(f.bagliFaturaId), safeBankaId, n(f.dekontDosya), n(f.olusturmaTarihi), n(f.kategoriId), req.user.companyId, n(f.muhasebeKodu), n(f.dovizTuru), n(f.dovizTutar), n(f.dovizKuru), n(f.islemHash)]
      }
    ];

    if (safeBankaId && (f.tutar || f.dovizTutar)) {
      const degisim = computeBankDelta({
        islemTuru: f.islemTuru,
        tutar: f.tutar,
        dovizTuru: f.dovizTuru,
        dovizTutar: f.dovizTutar,
        aciklama: f.aciklama
      });
      if (degisim !== 0) {
        stmts.push({
          sql: 'UPDATE banka_hesaplari SET guncel_bakiye = COALESCE(guncel_bakiye, 0) + ? WHERE id = ? AND company_id = ?',
          args: [degisim, safeBankaId, req.user.companyId]
        });
      }
    }
    await client.batch(stmts, 'write');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/cari-hareketler/bulk', authMiddleware, anyCariOrBankPermission, async (req, res) => {
  const { items, deduplicate = true } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) {
    return res.json({ success: true, insertedCount: 0, skippedCount: 0, inserted: [] });
  }

  try {
    const companyId = req.user.companyId;
    const todayStr = new Date().toISOString().split('T')[0];

    // Aynı dosya içindeki özdeş satırlar (ör. aynı gün 2 ayrı EFT komisyonu) için sıra numarası üret,
    // ancak aynı dosya ikinci kez yüklendiğinde aynı hash'i üreterek mükerrerliği %100 engelle!
    const occurrenceMap = new Map();
    const prepared = items.map((f, idx) => {
      const safeCariId = f.cariId || 'sistem';
      const safeBankaId = f.bankaId && f.bankaId !== 'nakit' ? f.bankaId : null;
      const baseSig = `${safeBankaId || ''}|${f.tarih || ''}|${f.islemTuru || ''}|${(Number(f.dovizTutar || f.tutar) || 0).toFixed(2)}|${String(f.aciklama || '').trim().toUpperCase()}`;
      const seq = occurrenceMap.get(baseSig) || 0;
      occurrenceMap.set(baseSig, seq + 1);
      const islemHash = deduplicate ? buildMovementHash(companyId, { ...f, bankaId: safeBankaId }, seq) : (f.islemHash || null);
      return {
        id: f.id || (`ch_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`),
        cariId: safeCariId,
        tarih: f.tarih || todayStr,
        islemTuru: f.islemTuru,
        tutar: Number(f.tutar) || 0,
        aciklama: f.aciklama || '',
        bagliFaturaId: f.bagliFaturaId || null,
        bankaId: safeBankaId,
        dekontDosya: f.dekontDosya || null,
        olusturmaTarihi: f.olusturmaTarihi || todayStr,
        kategoriId: f.kategoriId || null,
        muhasebeKodu: f.muhasebeKodu || null,
        dovizTuru: f.dovizTuru || 'TRY',
        dovizTutar: f.dovizTutar !== undefined && f.dovizTutar !== null ? Number(f.dovizTutar) : null,
        dovizKuru: f.dovizKuru !== undefined && f.dovizKuru !== null ? Number(f.dovizKuru) : null,
        islemHash
      };
    });

    const existingHashes = new Set();
    if (deduplicate) {
      const hashes = prepared.map(p => p.islemHash).filter(Boolean);
      const CHUNK = 150;
      for (let i = 0; i < hashes.length; i += CHUNK) {
        const slice = hashes.slice(i, i + CHUNK);
        const placeholders = slice.map(() => '?').join(',');
        const exRs = await client.execute({
          sql: `SELECT islem_hash FROM cari_hareketler WHERE company_id = ? AND islem_hash IN (${placeholders})`,
          args: [companyId, ...slice]
        });
        for (const r of exRs.rows || []) {
          if (r.islem_hash) existingHashes.add(String(r.islem_hash));
        }
      }
    }

    const toInsert = [];
    let skippedCount = 0;
    const skippedTrfGroups = new Set();

    for (const p of prepared) {
      if (deduplicate && p.islemHash && existingHashes.has(p.islemHash)) {
        skippedCount++;
        if (p.bagliFaturaId && String(p.bagliFaturaId).startsWith('trf_')) {
          skippedTrfGroups.add(String(p.bagliFaturaId));
        }
        continue;
      }
      toInsert.push(p);
    }

    // Kaynak bacağı mükerrer diye atlanan virmanın sentetik karşı bacağını da atla
    const finalInsert = skippedTrfGroups.size > 0
      ? toInsert.filter(p => !p.bagliFaturaId || !skippedTrfGroups.has(String(p.bagliFaturaId)))
      : toInsert;

    if (finalInsert.length === 0) {
      return res.json({ success: true, insertedCount: 0, skippedCount, inserted: [] });
    }

    // Banka döviz türlerini kontrol et (TRY bankasında yanlışlıkla doviz_tutar düşülmesin)
    const bankRs = await client.execute({
      sql: 'SELECT id, doviz_turu FROM banka_hesaplari WHERE company_id = ?',
      args: [companyId]
    });
    const bankCurrencyMap = new Map((bankRs.rows || []).map(b => [String(b.id), String(b.doviz_turu || 'TRY')]));

    const bankDeltas = new Map();
    const BATCH_SIZE = 100;
    for (let i = 0; i < finalInsert.length; i += BATCH_SIZE) {
      const chunk = finalInsert.slice(i, i + BATCH_SIZE);
      const stmts = chunk.map(p => {
        if (p.bankaId) {
          const bankCurr = bankCurrencyMap.get(String(p.bankaId)) || p.dovizTuru || 'TRY';
          const delta = computeBankDelta({
            islemTuru: p.islemTuru,
            tutar: p.tutar,
            dovizTuru: bankCurr,
            dovizTutar: bankCurr !== 'TRY' ? p.dovizTutar : null,
            aciklama: p.aciklama
          });
          if (delta !== 0) {
            bankDeltas.set(p.bankaId, (bankDeltas.get(p.bankaId) || 0) + delta);
          }
        }
        return {
          sql: 'INSERT INTO cari_hareketler (id,cari_id,tarih,islem_turu,tutar,aciklama,bagli_fatura_id,banka_id,dekont_dosya,olusturma_tarihi,kategori_id,company_id,muhasebe_kodu,doviz_turu,doviz_tutar,doviz_kuru,islem_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          args: [p.id, p.cariId, p.tarih, p.islemTuru, p.tutar, p.aciklama, p.bagliFaturaId, p.bankaId, p.dekontDosya, p.olusturmaTarihi, p.kategoriId, companyId, p.muhasebeKodu, p.dovizTuru, p.dovizTutar, p.dovizKuru, p.islemHash]
        };
      });
      await client.batch(stmts, 'write');
    }

    if (bankDeltas.size > 0) {
      const deltaStmts = [];
      for (const [bId, delta] of bankDeltas.entries()) {
        const roundedDelta = Math.round(delta * 100) / 100;
        if (roundedDelta !== 0) {
          deltaStmts.push({
            sql: 'UPDATE banka_hesaplari SET guncel_bakiye = COALESCE(guncel_bakiye, 0) + ? WHERE id = ? AND company_id = ?',
            args: [roundedDelta, bId, companyId]
          });
        }
      }
      if (deltaStmts.length > 0) await client.batch(deltaStmts, 'write');
    }

    res.json({
      success: true,
      insertedCount: finalInsert.length,
      skippedCount,
      inserted: finalInsert
    });
  } catch (e) {
    console.error('[Bulk Cari Hareket Error]:', e);
    res.status(500).json({ success: false, message: e.message });
  }
});

router.put('/api/cari-hareketler/:id', authMiddleware, anyCariOrBankPermission, async (req, res) => {
  const f = req.body;
  try {
    const rs = await client.execute({
      sql: 'SELECT * FROM cari_hareketler WHERE id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    const old = rs.rows[0];
    if (!old) {
      return res.status(404).json({ success: false, message: 'Cari hareket bulunamadı' });
    }

    const updatedCariId = f.cariId !== undefined ? f.cariId : old.cari_id;
    const updatedTarih = f.tarih !== undefined ? f.tarih : old.tarih;
    const updatedIslemTuru = f.islemTuru !== undefined ? f.islemTuru : old.islem_turu;
    const updatedTutar = f.tutar !== undefined ? f.tutar : old.tutar;
    const updatedAciklama = f.aciklama !== undefined ? f.aciklama : old.aciklama;
    const updatedBagliFaturaId = f.bagliFaturaId !== undefined ? f.bagliFaturaId : old.bagli_fatura_id;
    const updatedBankaId = f.bankaId !== undefined ? f.bankaId : old.banka_id;
    const updatedDekontDosya = f.dekontDosya !== undefined ? f.dekontDosya : old.dekont_dosya;
    const updatedKategoriId = f.kategoriId !== undefined ? f.kategoriId : old.kategori_id;
    const updatedMuhasebeKodu = f.muhasebeKodu !== undefined ? f.muhasebeKodu : old.muhasebe_kodu;
    const updatedDovizTuru = f.dovizTuru !== undefined ? f.dovizTuru : old.doviz_turu;
    const updatedDovizTutar = f.dovizTutar !== undefined ? f.dovizTutar : old.doviz_tutar;
    const updatedDovizKuru = f.dovizKuru !== undefined ? f.dovizKuru : old.doviz_kuru;

    const batchStmts = [];

    if (old.banka_id && (old.tutar || old.doviz_tutar)) {
      const oldDelta = computeBankDelta({
        islemTuru: old.islem_turu,
        tutar: old.tutar,
        dovizTuru: old.doviz_turu,
        dovizTutar: old.doviz_tutar,
        aciklama: old.aciklama
      });
      if (oldDelta !== 0) {
        batchStmts.push({
          sql: 'UPDATE banka_hesaplari SET guncel_bakiye = COALESCE(guncel_bakiye, 0) + ? WHERE id = ? AND company_id = ?',
          args: [-oldDelta, old.banka_id, req.user.companyId]
        });
      }
    }

    batchStmts.push({
      sql: 'UPDATE cari_hareketler SET cari_id=?,tarih=?,islem_turu=?,tutar=?,aciklama=?,bagli_fatura_id=?,banka_id=?,dekont_dosya=?,kategori_id=?,muhasebe_kodu=?,doviz_turu=?,doviz_tutar=?,doviz_kuru=? WHERE id=? AND company_id = ?',
      args: [n(updatedCariId), n(updatedTarih), n(updatedIslemTuru), n(updatedTutar), n(updatedAciklama), n(updatedBagliFaturaId), n(updatedBankaId), n(updatedDekontDosya), n(updatedKategoriId), n(updatedMuhasebeKodu), n(updatedDovizTuru), n(updatedDovizTutar), n(updatedDovizKuru), req.params.id, req.user.companyId]
    });

    if (updatedBankaId && (updatedTutar || updatedDovizTutar)) {
      const newDelta = computeBankDelta({
        islemTuru: updatedIslemTuru,
        tutar: updatedTutar,
        dovizTuru: updatedDovizTuru,
        dovizTutar: updatedDovizTutar,
        aciklama: updatedAciklama
      });
      if (newDelta !== 0) {
        batchStmts.push({
          sql: 'UPDATE banka_hesaplari SET guncel_bakiye = COALESCE(guncel_bakiye, 0) + ? WHERE id = ? AND company_id = ?',
          args: [newDelta, updatedBankaId, req.user.companyId]
        });
      }
    }

    await client.batch(batchStmts, 'write');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

async function deleteMovementsInternal(companyId, rawIds) {
  const ids = Array.from(new Set((rawIds || []).filter(Boolean).map(String)));
  if (ids.length === 0) return { deletedIds: [] };

  const rowsToDelete = new Map();
  const trfGroupIds = new Set();
  const CHUNK = 150;

  for (let i = 0; i < ids.length; i += CHUNK) {
    const slice = ids.slice(i, i + CHUNK);
    const ph = slice.map(() => '?').join(',');
    const rs = await client.execute({
      sql: `SELECT * FROM cari_hareketler WHERE company_id = ? AND id IN (${ph})`,
      args: [companyId, ...slice]
    });
    for (const r of rs.rows || []) {
      rowsToDelete.set(String(r.id), r);
      if (r.bagli_fatura_id && String(r.bagli_fatura_id).startsWith('trf_')) {
        trfGroupIds.add(String(r.bagli_fatura_id));
      }
    }
  }

  // Virman karşı bacaklarını da bul ve silme listesine ekle (yetim virman bacağı kalmasın)
  if (trfGroupIds.size > 0) {
    const trfArr = Array.from(trfGroupIds);
    for (let i = 0; i < trfArr.length; i += CHUNK) {
      const slice = trfArr.slice(i, i + CHUNK);
      const ph = slice.map(() => '?').join(',');
      const pRs = await client.execute({
        sql: `SELECT * FROM cari_hareketler WHERE company_id = ? AND bagli_fatura_id IN (${ph})`,
        args: [companyId, ...slice]
      });
      for (const r of pRs.rows || []) {
        rowsToDelete.set(String(r.id), r);
      }
    }
  }

  const allIds = Array.from(rowsToDelete.keys());
  if (allIds.length === 0) return { deletedIds: [] };

  const bankRs = await client.execute({
    sql: 'SELECT id, doviz_turu FROM banka_hesaplari WHERE company_id = ?',
    args: [companyId]
  });
  const bankCurrencyMap = new Map((bankRs.rows || []).map(b => [String(b.id), String(b.doviz_turu || 'TRY')]));

  const bankDeltas = new Map();
  for (const r of rowsToDelete.values()) {
    if (r.banka_id && (r.tutar || r.doviz_tutar)) {
      const bankCurr = bankCurrencyMap.get(String(r.banka_id)) || r.doviz_turu || 'TRY';
      const forwardDelta = computeBankDelta({
        islemTuru: r.islem_turu,
        tutar: r.tutar,
        dovizTuru: bankCurr,
        dovizTutar: bankCurr !== 'TRY' ? r.doviz_tutar : null,
        aciklama: r.aciklama
      });
      if (forwardDelta !== 0) {
        bankDeltas.set(r.banka_id, (bankDeltas.get(r.banka_id) || 0) - forwardDelta);
      }
    }
  }

  const stmts = [];

  // Bağlı fatura_tahsilatlar kayıtlarını bul ve fatura odenen_tutar / odeme_durumu değerlerini geri al
  for (let i = 0; i < allIds.length; i += CHUNK) {
    const slice = allIds.slice(i, i + CHUNK);
    const ph = slice.map(() => '?').join(',');
    const ftRs = await client.execute({
      sql: `SELECT * FROM fatura_tahsilatlar WHERE company_id = ? AND cari_hareket_id IN (${ph})`,
      args: [companyId, ...slice]
    }).catch(() => ({ rows: [] }));

    const affectedInvoices = new Map();
    for (const ft of ftRs.rows || []) {
      const key = `${ft.fatura_tipi}:${ft.fatura_id}`;
      affectedInvoices.set(key, (affectedInvoices.get(key) || 0) + (Number(ft.tutar) || 0));
    }
    for (const [key, removedPaid] of affectedInvoices.entries()) {
      const [tip, faturaId] = key.split(':');
      const table = tip === 'satis' ? 'satis_faturalari' : 'alis_faturalari';
      const totalCol = tip === 'satis' ? 'alinan_ucret' : 'toplam_tutar';
      const invRs = await client.execute({
        sql: `SELECT ${totalCol} as total_amount, COALESCE(odenen_tutar, 0) as odenen_tutar FROM ${table} WHERE id = ? AND company_id = ?`,
        args: [faturaId, companyId]
      }).catch(() => ({ rows: [] }));
      if (invRs.rows.length > 0) {
        const totalAmt = Number(invRs.rows[0].total_amount) || 0;
        const newPaid = Math.max(0, Math.round(((Number(invRs.rows[0].odenen_tutar) || 0) - removedPaid) * 100) / 100);
        const newRem = Math.max(0, Math.round((totalAmt - newPaid) * 100) / 100);
        const newStatus = newPaid <= 0.01 ? 'odenmedi' : (newRem <= 0.005 ? 'odendi' : 'kismi_odendi');
        stmts.push({
          sql: `UPDATE ${table} SET odenen_tutar = ?, kalan_tutar = ?, odeme_durumu = ?, odeme_tarihi = CASE WHEN ? <= 0.01 THEN NULL ELSE odeme_tarihi END WHERE id = ? AND company_id = ?`,
          args: [newPaid, newRem, newStatus, newPaid, faturaId, companyId]
        });
      }
    }
    if ((ftRs.rows || []).length > 0) {
      stmts.push({
        sql: `DELETE FROM fatura_tahsilatlar WHERE company_id = ? AND cari_hareket_id IN (${ph})`,
        args: [companyId, ...slice]
      });
    }

    stmts.push({
      sql: `DELETE FROM cari_hareketler WHERE company_id = ? AND id IN (${ph})`,
      args: [companyId, ...slice]
    });
  }

  for (const [bId, delta] of bankDeltas.entries()) {
    const roundedDelta = Math.round(delta * 100) / 100;
    if (roundedDelta !== 0) {
      stmts.push({
        sql: 'UPDATE banka_hesaplari SET guncel_bakiye = COALESCE(guncel_bakiye, 0) + ? WHERE id = ? AND company_id = ?',
        args: [roundedDelta, bId, companyId]
      });
    }
  }

  if (stmts.length > 0) {
    await client.batch(stmts, 'write');
  }
  return { deletedIds: allIds };
}

router.post('/api/cari-hareketler/bulk-delete', authMiddleware, anyCariOrBankPermission, async (req, res) => {
  try {
    const { ids } = req.body || {};
    const result = await deleteMovementsInternal(req.user.companyId, ids);
    res.json({ success: true, deletedCount: result.deletedIds.length, deletedIds: result.deletedIds });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.delete('/api/cari-hareketler/:id', authMiddleware, anyCariOrBankPermission, async (req, res) => {
  try {
    const result = await deleteMovementsInternal(req.user.companyId, [req.params.id]);
    res.json({ success: true, deletedIds: result.deletedIds });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});
// ============================================================
// --- SATIŞ FATURALARI ---
// ============================================================

router.get('/api/cek-senetler', authMiddleware, permissionMiddleware('bankaFinans'), async (req, res) => {
  try {
    const rs = await client.execute({
      sql: 'SELECT * FROM cek_senetler WHERE company_id = ? ORDER BY vade_tarihi ASC',
      args: [req.user.companyId]
    });
    const mapped = rs.rows.map(r => ({ id: r.id, tip: r.tip, islemTipi: r.islem_tipi, cariId: r.cari_id, belgeNo: r.belge_no, tutar: r.tutar, vadeTarihi: r.vade_tarihi, verilisTarihi: r.verilis_tarihi, durum: r.durum, aciklama: r.aciklama }));
    res.json({ success: true, data: mapped });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/cek-senetler', authMiddleware, permissionMiddleware('bankaFinans'), async (req, res) => {
  const c = req.body;
  try {
    await client.execute({
      sql: 'INSERT INTO cek_senetler (id,tip,islem_tipi,cari_id,belge_no,tutar,vade_tarihi,verilis_tarihi,durum,aciklama,company_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      args: [n(c.id), n(c.tip), n(c.islemTipi), n(c.cariId), n(c.belgeNo), n(c.tutar), n(c.vadeTarihi), n(c.verilisTarihi), c.durum || 'bekliyor', n(c.aciklama), req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.put('/api/cek-senetler/:id', authMiddleware, permissionMiddleware('bankaFinans'), async (req, res) => {
  const c = req.body || {};
  const VALID_DURUMLAR = ['bekliyor', 'odendi', 'karsiliksiz'];
  try {
    const oldRs = await client.execute({
      sql: 'SELECT * FROM cek_senetler WHERE id = ? AND company_id = ? LIMIT 1',
      args: [req.params.id, req.user.companyId]
    });
    const old = oldRs.rows[0];
    if (!old) return res.status(404).json({ success: false, message: 'Çek/Senet bulunamadı' });

    const nextTip = n(c.tip !== undefined ? c.tip : old.tip);
    const nextIslemTipi = n(c.islemTipi !== undefined ? c.islemTipi : old.islem_tipi);
    const nextCariId = n(c.cariId !== undefined ? c.cariId : old.cari_id);
    const nextBelgeNo = n(c.belgeNo !== undefined ? c.belgeNo : old.belge_no);
    const nextTutar = Number(c.tutar !== undefined ? c.tutar : old.tutar) || 0;
    const nextVadeTarihi = n(c.vadeTarihi !== undefined ? c.vadeTarihi : old.vade_tarihi);
    const nextVerilisTarihi = n(c.verilisTarihi !== undefined ? c.verilisTarihi : old.verilis_tarihi);
    const nextDurum = String(c.durum !== undefined ? c.durum : old.durum || 'bekliyor').trim();
    const nextAciklama = n(c.aciklama !== undefined ? c.aciklama : old.aciklama);
    const cleanBankaId = c.bankaId && c.bankaId !== 'nakit' ? String(c.bankaId).trim() : null;
    if (cleanBankaId) {
      const bankCheck = await client.execute({
        sql: 'SELECT id FROM banka_hesaplari WHERE id = ? AND company_id = ? LIMIT 1',
        args: [cleanBankaId, req.user.companyId]
      });
      if (bankCheck.rows.length === 0) {
        return res.status(400).json({ success: false, message: 'Geçersiz veya şirketinize ait olmayan banka hesabı.' });
      }
    }

    if (!VALID_DURUMLAR.includes(nextDurum)) {
      return res.status(400).json({
        success: false,
        message: `Geçersiz çek/senet durumu: "${nextDurum}". Geçerli değerler: ${VALID_DURUMLAR.join(', ')}.`
      });
    }

    // Koşullu durum geçişi (eşzamanlı çift ödeme/ters kayıt yarışını engelle)
    const lockRs = await client.execute({
      sql: 'UPDATE cek_senetler SET tip=?,islem_tipi=?,cari_id=?,belge_no=?,tutar=?,vade_tarihi=?,verilis_tarihi=?,durum=?,aciklama=? WHERE id=? AND company_id = ? AND durum = ?',
      args: [
        nextTip, nextIslemTipi, nextCariId, nextBelgeNo, nextTutar,
        nextVadeTarihi, nextVerilisTarihi, nextDurum, nextAciklama,
        req.params.id, req.user.companyId, old.durum
      ]
    });
    if (!lockRs.rowsAffected) {
      return res.status(409).json({ success: false, message: 'Çek/Senet durumu eşzamanlı olarak değiştirildi; lütfen sayfayı yenileyin.' });
    }

    const batchStmts = [];
    let cariHareketId = null;
    const odemeTarihi = (c.odemeTarihi && String(c.odemeTarihi).trim()) || new Date().toISOString().split('T')[0];

    if (nextDurum === 'odendi' && old.durum !== 'odendi' && nextTutar > 0) {
      // Mükerrer hareket kontrolü
      const existingCh = await client.execute({
        sql: `SELECT id FROM cari_hareketler
              WHERE bagli_fatura_id = ? AND company_id = ?
                AND islem_turu IN ('tahsilat', 'odeme', 'cek_senet_alinan', 'cek_senet_verilen')
              LIMIT 1`,
        args: [req.params.id, req.user.companyId]
      });

      if (existingCh.rows.length === 0) {
        cariHareketId = 'ch_' + uuidv4().replace(/-/g, '').slice(0, 16);
        const hTuru = nextIslemTipi === 'alinan' ? 'tahsilat' : 'odeme';
        const aciklamaText = `${String(nextTip || 'CEK').toUpperCase()} Ödemesi (${nextBelgeNo || req.params.id})`;
        batchStmts.push({
          sql: `INSERT INTO cari_hareketler (id, cari_id, tarih, islem_turu, tutar, aciklama, bagli_fatura_id, banka_id, olusturma_tarihi, company_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            cariHareketId, nextCariId, odemeTarihi, hTuru, nextTutar,
            aciklamaText, req.params.id, cleanBankaId, odemeTarihi, req.user.companyId
          ]
        });

        if (cleanBankaId) {
          const delta = nextIslemTipi === 'alinan' ? nextTutar : -nextTutar;
          batchStmts.push({
            sql: 'UPDATE banka_hesaplari SET guncel_bakiye = COALESCE(guncel_bakiye, 0) + ? WHERE id = ? AND company_id = ?',
            args: [delta, cleanBankaId, req.user.companyId]
          });
        }
      }
    } else if (old.durum === 'odendi' && nextDurum !== 'odendi') {
      // 'odendi' durumundan geri dönüldüyse bağlı cari hareketi ve banka bakiyesini geri al
      const linkedRs = await client.execute({
        sql: `SELECT id, islem_turu, tutar, banka_id FROM cari_hareketler
              WHERE bagli_fatura_id = ? AND company_id = ?
                AND islem_turu IN ('tahsilat', 'odeme', 'cek_senet_alinan', 'cek_senet_verilen')`,
        args: [req.params.id, req.user.companyId]
      });
      for (const row of linkedRs.rows) {
        batchStmts.push({
          sql: 'DELETE FROM cari_hareketler WHERE id = ? AND company_id = ?',
          args: [row.id, req.user.companyId]
        });
        if (row.banka_id) {
          const revertDelta = ['tahsilat', 'cek_senet_alinan'].includes(row.islem_turu)
            ? -(Number(row.tutar) || 0)
            : (Number(row.tutar) || 0);
          batchStmts.push({
            sql: 'UPDATE banka_hesaplari SET guncel_bakiye = COALESCE(guncel_bakiye, 0) + ? WHERE id = ? AND company_id = ?',
            args: [revertDelta, row.banka_id, req.user.companyId]
          });
        }
      }
    }

    if (batchStmts.length > 0) {
      await client.batch(batchStmts, 'write');
    }
    res.json({ success: true, cariHareketId });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/api/cek-senetler/:id', authMiddleware, permissionMiddleware('bankaFinans'), async (req, res) => {
  try {
    const oldRs = await client.execute({
      sql: 'SELECT id, durum FROM cek_senetler WHERE id = ? AND company_id = ? LIMIT 1',
      args: [req.params.id, req.user.companyId]
    });
    const old = oldRs.rows[0];
    if (!old) return res.status(404).json({ success: false, message: 'Çek/Senet bulunamadı' });

    const batchStmts = [];
    if (old.durum === 'odendi') {
      const linkedRs = await client.execute({
        sql: `SELECT id, islem_turu, tutar, banka_id FROM cari_hareketler
              WHERE bagli_fatura_id = ? AND company_id = ?
                AND islem_turu IN ('tahsilat', 'odeme', 'cek_senet_alinan', 'cek_senet_verilen')`,
        args: [req.params.id, req.user.companyId]
      });
      for (const row of linkedRs.rows) {
        batchStmts.push({
          sql: 'DELETE FROM cari_hareketler WHERE id = ? AND company_id = ?',
          args: [row.id, req.user.companyId]
        });
        if (row.banka_id) {
          const revertDelta = ['tahsilat', 'cek_senet_alinan'].includes(row.islem_turu)
            ? -(Number(row.tutar) || 0)
            : (Number(row.tutar) || 0);
          batchStmts.push({
            sql: 'UPDATE banka_hesaplari SET guncel_bakiye = COALESCE(guncel_bakiye, 0) + ? WHERE id = ? AND company_id = ?',
            args: [revertDelta, row.banka_id, req.user.companyId]
          });
        }
      }
    }

    batchStmts.push({
      sql: 'DELETE FROM cek_senetler WHERE id=? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });

    await client.batch(batchStmts, 'write');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.get('/api/banka-hesaplari', authMiddleware, permissionMiddleware('bankaFinans'), async (req, res) => {
  try {
    const rs = await client.execute({
      sql: `
        SELECT
          b.*,
          COALESCE(b.acilis_bakiyesi, 0) + COALESCE(
            (SELECT SUM(
              CASE
                WHEN h.islem_turu IN ('tahsilat', 'satis_faturasi', 'alis_iade', 'cek_senet_alinan', 'diger_gelir')
                  THEN (CASE WHEN b.doviz_turu IS NOT NULL AND b.doviz_turu != 'TRY' AND COALESCE(h.doviz_tutar, 0) > 0 THEN h.doviz_tutar ELSE h.tutar END)
                WHEN h.islem_turu IN ('odeme', 'alis_faturasi', 'satis_iade', 'vergi_kdv', 'vergi_muhtasar', 'vergi_gecici', 'vergi_damga', 'maas_odemesi', 'kira_odemesi', 'banka_masrafi', 'ssk_odemesi', 'genel_gider', 'kredi_karti_odemesi', 'cek_senet_verilen')
                  THEN -(CASE WHEN b.doviz_turu IS NOT NULL AND b.doviz_turu != 'TRY' AND COALESCE(h.doviz_tutar, 0) > 0 THEN h.doviz_tutar ELSE h.tutar END)
                WHEN h.islem_turu = 'transfer' AND UPPER(h.aciklama) LIKE '%GELEN%'
                  THEN (CASE WHEN b.doviz_turu IS NOT NULL AND b.doviz_turu != 'TRY' AND COALESCE(h.doviz_tutar, 0) > 0 THEN h.doviz_tutar ELSE h.tutar END)
                WHEN h.islem_turu = 'transfer'
                  THEN -(CASE WHEN b.doviz_turu IS NOT NULL AND b.doviz_turu != 'TRY' AND COALESCE(h.doviz_tutar, 0) > 0 THEN h.doviz_tutar ELSE h.tutar END)
                ELSE 0
              END
            ) FROM cari_hareketler h WHERE h.banka_id = b.id AND h.company_id = b.company_id), 0
          ) as hesaplanan_bakiye
        FROM banka_hesaplari b
        WHERE b.company_id = ?
      `,
      args: [req.user.companyId]
    });
    const mapped = rs.rows.map(r => ({ id: r.id, hesapAdi: r.hesap_adi, bankaAdi: r.banka_adi, iban: r.iban, hesapNo: r.hesap_no, kartNo: r.kart_no, dovizTuru: r.doviz_turu, acilisBakiyesi: r.acilis_bakiyesi, guncelBakiye: r.hesaplanan_bakiye, muhasebeKodu: r.muhasebe_kodu }));
    res.json({ success: true, data: mapped });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/banka-hesaplari', authMiddleware, permissionMiddleware('bankaFinans'), async (req, res) => {
  const b = req.body;
  try {
    await client.execute({
      sql: 'INSERT INTO banka_hesaplari (id,hesap_adi,banka_adi,iban,hesap_no,kart_no,doviz_turu,acilis_bakiyesi,guncel_bakiye,company_id,muhasebe_kodu) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      args: [n(b.id), n(b.hesapAdi), n(b.bankaAdi), n(b.iban), n(b.hesapNo), n(b.kartNo), n(b.dovizTuru) || 'TRY', n(b.acilisBakiyesi) || 0, n(b.guncelBakiye) || 0, req.user.companyId, n(b.muhasebeKodu)]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.put('/api/banka-hesaplari/:id', authMiddleware, permissionMiddleware('bankaFinans'), async (req, res) => {
  const b = req.body;
  try {
    await client.execute({
      sql: 'UPDATE banka_hesaplari SET hesap_adi=?,banka_adi=?,iban=?,hesap_no=?,kart_no=?,doviz_turu=?,acilis_bakiyesi=?,guncel_bakiye=?,muhasebe_kodu=? WHERE id=? AND company_id = ?',
      args: [n(b.hesapAdi), n(b.bankaAdi), n(b.iban), n(b.hesapNo), n(b.kartNo), n(b.dovizTuru), n(b.acilisBakiyesi), n(b.guncelBakiye), n(b.muhasebeKodu), req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/api/banka-hesaplari/:id', authMiddleware, permissionMiddleware('bankaFinans'), async (req, res) => {
  try {
    await client.execute({
      sql: 'DELETE FROM banka_hesaplari WHERE id=? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
// ============================================================
// --- MASRAF KURALLARI ---
// ============================================================
router.get('/api/masraf-kurallari', authMiddleware, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: 'SELECT * FROM masraf_kurallari WHERE company_id = ?',
      args: [req.user.companyId]
    });
    const mapped = rs.rows.map(r => ({ id: r.id, anahtarKelime: r.anahtar_kelime, islemTuru: r.islem_turu, aciklama: r.aciklama, kategoriId: r.kategori_id, muhasebeKodu: r.muhasebe_kodu }));
    res.json({ success: true, data: mapped });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/masraf-kurallari', authMiddleware, async (req, res) => {
  const m = req.body;
  try {
    await client.execute({
      sql: 'INSERT INTO masraf_kurallari (id,anahtar_kelime,islem_turu,aciklama,company_id,kategori_id,muhasebe_kodu) VALUES (?,?,?,?,?,?,?)',
      args: [n(m.id), n(m.anahtarKelime), n(m.islemTuru), n(m.aciklama), req.user.companyId, n(m.kategoriId), n(m.muhasebeKodu)]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/api/masraf-kurallari/:id', authMiddleware, async (req, res) => {
  try {
    await client.execute({
      sql: 'DELETE FROM masraf_kurallari WHERE id=? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.get('/api/kesilecek-faturalar', authMiddleware, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: 'SELECT * FROM kesilecek_faturalar WHERE company_id = ? ORDER BY olusturma_tarihi DESC',
      args: [req.user.companyId]
    });
    const mapped = rs.rows.map(r => ({
      id: r.id, ad: r.ad, soyad: r.soyad, vknTckn: r.vkn_tckn, vergiDairesi: r.vergi_dairesi,
      adres: r.adres, il: r.il, ilce: r.ilce, tutar: r.tutar, kdvDahil: !!r.kdv_dahil,
      kdvOrani: r.kdv_orani, faturaTarihi: r.fatura_tarihi, aciklama: r.aciklama,
      olusturmaTarihi: r.olusturma_tarihi, durum: r.durum, cariId: r.cari_id,
      gibUuid: r.gib_uuid, faturaNo: r.fatura_no
    }));
    res.json({ success: true, data: mapped });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/kesilecek-faturalar', authMiddleware, async (req, res) => {
  const f = req.body;
  try {
    await client.execute({
      sql: 'INSERT INTO kesilecek_faturalar (id,ad,soyad,vkn_tckn,vergi_dairesi,adres,il,ilce,tutar,kdv_dahil,kdv_orani,fatura_tarihi,aciklama,olusturma_tarihi,durum,cari_id,company_id,gib_uuid,fatura_no) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      args: [n(f.id), n(f.ad), n(f.soyad), n(f.vknTckn), n(f.vergiDairesi), n(f.adres), n(f.il), n(f.ilce), n(f.tutar), f.kdvDahil ? 1 : 0, n(f.kdvOrani), n(f.faturaTarihi), n(f.aciklama), n(f.olusturmaTarihi), n(f.durum) || 'bekliyor', n(f.cariId), req.user.companyId, n(f.gibUuid), n(f.faturaNo)]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.put('/api/kesilecek-faturalar/:id', authMiddleware, async (req, res) => {
  const f = req.body;
  try {
    await client.execute({
      sql: 'UPDATE kesilecek_faturalar SET ad=?,soyad=?,vkn_tckn=?,vergi_dairesi=?,adres=?,il=?,ilce=?,tutar=?,kdv_dahil=?,kdv_orani=?,fatura_tarihi=?,aciklama=?,durum=?,cari_id=?,gib_uuid=?,fatura_no=? WHERE id=? AND company_id = ?',
      args: [n(f.ad), n(f.soyad), n(f.vknTckn), n(f.vergiDairesi), n(f.adres), n(f.il), n(f.ilce), n(f.tutar), f.kdvDahil ? 1 : 0, n(f.kdvOrani), n(f.faturaTarihi), n(f.aciklama), n(f.durum), n(f.cariId), n(f.gibUuid), n(f.faturaNo), req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/api/kesilecek-faturalar/:id', authMiddleware, async (req, res) => {
  try {
    await client.execute({
      sql: 'DELETE FROM kesilecek_faturalar WHERE id=? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// --- SUPER ADMIN COMPANY MANAGEMENT ---

router.get('/api/gider-kategorileri', authMiddleware, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: 'SELECT * FROM gider_kategorileri WHERE company_id = ? ORDER BY ad ASC',
      args: [req.user.companyId]
    });
    const mapped = rs.rows.map(r => ({ id: r.id, ad: r.ad, muhasebeKodu: r.muhasebe_kodu, tip: r.tip || 'GIDER' }));
    res.json({ success: true, data: mapped });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/gider-kategorileri', authMiddleware, async (req, res) => {
  const k = req.body;
  try {
    await client.execute({
      sql: 'INSERT INTO gider_kategorileri (id, ad, company_id, muhasebe_kodu, tip) VALUES (?, ?, ?, ?, ?)',
      args: [n(k.id), n(k.ad), req.user.companyId, n(k.muhasebeKodu), k.tip || 'GIDER']
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/api/gider-kategorileri/:id', authMiddleware, async (req, res) => {
  try {
    await client.execute({
      sql: 'DELETE FROM gider_kategorileri WHERE id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.put('/api/gider-kategorileri/:id', authMiddleware, async (req, res) => {
  const k = req.body;
  try {
    await client.execute({
      sql: 'UPDATE gider_kategorileri SET ad = ?, muhasebe_kodu = ?, tip = ? WHERE id = ? AND company_id = ?',
      args: [n(k.ad), n(k.muhasebeKodu), k.tip || 'GIDER', req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

export default router;
