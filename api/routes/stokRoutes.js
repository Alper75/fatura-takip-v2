import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { client } from '../db.js';
import { authMiddleware, permissionMiddleware } from '../auth.js';
import { stockSyncService } from '../services/stockSyncService.js';
import { stockCostingService, INBOUND_TYPES } from '../services/stockCostingService.js';
import { n } from '../utils/shared.js';

const ensureId = (id) => id || uuidv4();

const router = express.Router();
const stokAuth = [authMiddleware, permissionMiddleware('stokYonetimi')];

router.get('/api/stok/kritik-seviyedekiler', ...stokAuth, async (req, res) => {
  try {
    const list = await stockSyncService.getCriticalProducts(req.user.companyId);
    res.json({ success: true, data: list });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});


router.get('/api/stok/kategoriler', ...stokAuth, async (req, res) => {
  try {
    const companyId = n(req.user?.companyId);
    const rs = await client.execute({
      sql: `SELECT * FROM stok_kategoriler 
            WHERE company_id = ? OR (? IS NULL AND company_id IS NULL)
            ORDER BY ad ASC`,
      args: [companyId, companyId]
    });
    res.json({ success: true, data: rs.rows });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/stok/kategoriler', ...stokAuth, async (req, res) => {
  const { id, ad } = req.body;
  try {
    await client.execute({
      sql: 'INSERT INTO stok_kategoriler (id, ad, company_id) VALUES (?, ?, ?)',
      args: [ensureId(id), ad, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/api/stok/kategoriler/:id', ...stokAuth, async (req, res) => {
  try {
    await client.execute({
      sql: 'DELETE FROM stok_kategoriler WHERE id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Products
router.get('/api/stok/urunler', ...stokAuth, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: `SELECT id, stok_kodu as stokKodu, barkod, urun_adi as urunAdi, 
            COALESCE(urun_tipi, 'STOK') as urunTipi, COALESCE(birim_carpani, 1) as birimCarpani,
            kategori_id as kategoriId, ana_birim as anaBirim, minimum_stok as minimumStok, 
            maksimum_stok as maksimumStok, lot_takibi as lotTakibi, 
            son_kullanma_tarihli as sonKullanma_tarihli, aktif, birim_fiyat as birimFiyat, aciklama 
            FROM stok_urunler WHERE company_id = ? ORDER BY urun_adi ASC`,
      args: [req.user.companyId]
    });
    res.json({ success: true, data: rs.rows });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/stok/urunler', ...stokAuth, async (req, res) => {
  const u = req.body;
  try {
    await client.execute({
      sql: `INSERT INTO stok_urunler (
        id, stok_kodu, barkod, urun_adi, urun_tipi, birim_carpani, kategori_id, ana_birim, 
        minimum_stok, maksimum_stok, lot_takibi, son_kullanma_tarihli, 
        aktif, birim_fiyat, aciklama, company_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        ensureId(u.id), n(u.stokKodu), n(u.barkod), n(u.urunAdi),
        String(u.urunTipi || 'STOK').toUpperCase() === 'HIZMET' ? 'HIZMET' : 'STOK',
        Number(u.birimCarpani) > 0 ? Number(u.birimCarpani) : 1,
        n(u.kategoriId), n(u.anaBirim) || 'Adet',
        u.minimumStok || 0, n(u.maksimumStok), u.lotTakibi ? 1 : 0, (u.sonKullanma_tarihli || u.sonKullanmaTarihli) ? 1 : 0,
        u.aktif !== false ? 1 : 0, u.birimFiyat || 0, n(u.aciklama), req.user.companyId
      ]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.put('/api/stok/urunler/:id', ...stokAuth, async (req, res) => {
  const u = req.body;
  try {
    await client.execute({
      sql: `UPDATE stok_urunler SET 
        stok_kodu = ?, barkod = ?, urun_adi = ?,
        urun_tipi = COALESCE(?, urun_tipi, 'STOK'),
        birim_carpani = COALESCE(?, birim_carpani, 1),
        kategori_id = ?, ana_birim = ?, 
        minimum_stok = ?, maksimum_stok = ?, lot_takibi = ?, son_kullanma_tarihli = ?, 
        aktif = ?, birim_fiyat = ?, aciklama = ?
        WHERE id = ? AND company_id = ?`,
      args: [
        n(u.stokKodu), n(u.barkod), n(u.urunAdi),
        u.urunTipi ? (String(u.urunTipi).toUpperCase() === 'HIZMET' ? 'HIZMET' : 'STOK') : null,
        Number(u.birimCarpani) > 0 ? Number(u.birimCarpani) : null,
        n(u.kategoriId), n(u.anaBirim) || 'Adet',
        u.minimumStok || 0, n(u.maksimumStok), u.lotTakibi ? 1 : 0, (u.sonKullanma_tarihli || u.sonKullanmaTarihli) ? 1 : 0,
        u.aktif !== false ? 1 : 0, u.birimFiyat || 0, n(u.aciklama),
        req.params.id, req.user.companyId
      ]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/api/stok/urunler/:id', ...stokAuth, async (req, res) => {
  try {
    await client.execute({
      sql: 'DELETE FROM stok_urunler WHERE id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Ürüne ait Alış ve Satış Fatura Detayları & Tedarikçi Analizi
router.get('/api/stok/urunler/:id/faturalar', ...stokAuth, async (req, res) => {
  const urunId = req.params.id;
  const companyId = req.user.companyId;

  try {
    // 1. Ürün bilgilerini çek
    const uRs = await client.execute({
      sql: `SELECT id, stok_kodu as stokKodu, barkod, urun_adi as urunAdi, ana_birim as anaBirim, birim_fiyat as birimFiyat, minimum_stok as minimumStok 
            FROM stok_urunler WHERE id = ? AND company_id = ?`,
      args: [urunId, companyId]
    });

    if (uRs.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Ürün bulunamadı.' });
    }
    const urun = uRs.rows[0];
    const urunAdi = String(urun.urunAdi || '').trim();

    // 2. Alış Faturaları (Tedarikçiden Alımlar)
    const alisRs = await client.execute({
      sql: `SELECT DISTINCT
              a.id as faturaId,
              a.fatura_no as faturaNo,
              a.fatura_tarihi as faturaTarihi,
              COALESCE(a.tedarikci_adi, 'Belirtilmemiş Tedarikçi') as tedarikciAdi,
              a.tedarikci_vkn as tedarikciVkn,
              a.mal_hizmet_adi as malHizmetAdi,
              a.toplam_tutar as faturaToplamTutar,
              a.matrah as faturaMatrah,
              a.kdv_orani as kdvOrani,
              a.kdv_tutari as kdvTutari,
              a.odeme_durumu as odemeDurumu,
              a.pdf_dosya as pdfDosya,
              h.id as hareketId,
              h.miktar,
              h.birim_fiyat as birimFiyat,
              h.tutar as hareketTutar,
              h.tarih as hareketTarihi,
              d.ad as depoAdi
            FROM alis_faturalari a
            LEFT JOIN stok_hareketler h ON h.bagli_fatura_id = a.id AND h.urun_id = ? AND h.tip = 'GIRIS'
            LEFT JOIN stok_depolar d ON h.depo_id = d.id
            WHERE a.company_id = ?
              AND (
                h.id IS NOT NULL
                OR a.urun_id = ?
                OR (a.mal_hizmet_adi IS NOT NULL AND LOWER(a.mal_hizmet_adi) LIKE LOWER(?))
                OR (a.aciklama IS NOT NULL AND LOWER(a.aciklama) LIKE LOWER(?))
              )
            ORDER BY COALESCE(a.fatura_tarihi, h.tarih) DESC`,
      args: [urunId, companyId, urunId, `%${urunAdi}%`, `%${urunAdi}%`]
    });

    // 3. Satış Faturaları (Müşteriye Satışlar)
    const satisRs = await client.execute({
      sql: `SELECT DISTINCT
              s.id as faturaId,
              s.fatura_no as faturaNo,
              s.fatura_tarihi as faturaTarihi,
              TRIM(COALESCE(s.ad, '') || ' ' || COALESCE(s.soyad, '')) as musteriAdi,
              s.tc_vkn as musteriVkn,
              s.alinan_ucret as faturaToplamTutar,
              s.matrah as faturaMatrah,
              s.kdv_orani as kdvOrani,
              s.kdv_tutari as kdvTutari,
              s.aciklama,
              s.odeme_durumu as odemeDurumu,
              s.pdf_dosya as pdfDosya,
              h.id as hareketId,
              h.miktar,
              h.birim_fiyat as birimFiyat,
              h.tutar as hareketTutar,
              h.tarih as hareketTarihi,
              d.ad as depoAdi
            FROM satis_faturalari s
            LEFT JOIN stok_hareketler h ON h.bagli_fatura_id = s.id AND h.urun_id = ? AND h.tip = 'CIKIS'
            LEFT JOIN stok_depolar d ON h.depo_id = d.id
            WHERE s.company_id = ?
              AND (
                h.id IS NOT NULL
                OR s.urun_id = ?
                OR (s.aciklama IS NOT NULL AND LOWER(s.aciklama) LIKE LOWER(?))
              )
            ORDER BY COALESCE(s.fatura_tarihi, h.tarih) DESC`,
      args: [urunId, companyId, urunId, `%${urunAdi}%`]
    });

    // 4. İstatistik ve Tedarikçi Özeti Hesapla
    let toplamAlisMiktari = 0;
    let toplamAlisTutari = 0;
    let minAlisFiyati = Infinity;
    let maxAlisFiyati = 0;
    const tedarikciMap = {};

    const alisFaturalari = alisRs.rows.map(row => {
      const miktar = parseFloat(row.miktar) || 1;
      const birimFiyat = parseFloat(row.birimFiyat) || (parseFloat(row.faturaMatrah) ? parseFloat(row.faturaMatrah) / miktar : parseFloat(row.faturaToplamTutar) / miktar) || 0;
      const tutar = parseFloat(row.hareketTutar) || (miktar * birimFiyat) || parseFloat(row.faturaToplamTutar) || 0;

      toplamAlisMiktari += miktar;
      toplamAlisTutari += tutar;

      if (birimFiyat > 0) {
        if (birimFiyat < minAlisFiyati) minAlisFiyati = birimFiyat;
        if (birimFiyat > maxAlisFiyati) maxAlisFiyati = birimFiyat;
      }

      const tedAd = row.tedarikciAdi || 'Bilinmeyen Firma';
      if (!tedarikciMap[tedAd]) {
        tedarikciMap[tedAd] = {
          tedarikciAdi: tedAd,
          tedarikciVkn: row.tedarikciVkn || '',
          faturaSayisi: 0,
          toplamMiktar: 0,
          toplamTutar: 0,
          sonTarih: row.faturaTarihi || '',
          sonBirimFiyat: birimFiyat
        };
      }
      tedarikciMap[tedAd].faturaSayisi += 1;
      tedarikciMap[tedAd].toplamMiktar += miktar;
      tedarikciMap[tedAd].toplamTutar += tutar;

      return {
        ...row,
        hesaplananMiktar: miktar,
        hesaplananBirimFiyat: birimFiyat,
        hesaplananTutar: tutar
      };
    });

    const ortalamaAlisFiyati = toplamAlisMiktari > 0 ? (toplamAlisTutari / toplamAlisMiktari) : 0;
    const tedarikciler = Object.values(tedarikciMap).sort((a, b) => b.toplamTutar - a.toplamTutar);

    let toplamSatisMiktari = 0;
    let toplamSatisTutari = 0;
    const satisFaturalari = satisRs.rows.map(row => {
      const miktar = parseFloat(row.miktar) || 1;
      const birimFiyat = parseFloat(row.birimFiyat) || (parseFloat(row.faturaMatrah) ? parseFloat(row.faturaMatrah) / miktar : parseFloat(row.faturaToplamTutar) / miktar) || 0;
      const tutar = parseFloat(row.hareketTutar) || (miktar * birimFiyat) || parseFloat(row.faturaToplamTutar) || 0;

      toplamSatisMiktari += miktar;
      toplamSatisTutari += tutar;

      return {
        ...row,
        hesaplananMiktar: miktar,
        hesaplananBirimFiyat: birimFiyat,
        hesaplananTutar: tutar
      };
    });

    res.json({
      success: true,
      data: {
        urun,
        istatistik: {
          toplamAlisMiktari,
          toplamAlisTutari,
          ortalamaAlisFiyati,
          minAlisFiyati: minAlisFiyati === Infinity ? 0 : minAlisFiyati,
          maxAlisFiyati,
          alisFaturaSayisi: alisFaturalari.length,
          toplamSatisMiktari,
          toplamSatisTutari,
          satisFaturaSayisi: satisFaturalari.length,
          anaTedarikci: tedarikciler[0] || null,
          enSonAlis: alisFaturalari[0] || null
        },
        tedarikciler,
        alisFaturalari,
        satisFaturalari
      }
    });
  } catch (e) {
    console.error('Stok fatura detayları hatası:', e);
    res.status(500).json({ success: false, message: e.message });
  }
});

// Warehouses
router.get('/api/stok/depolar', ...stokAuth, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: 'SELECT * FROM stok_depolar WHERE company_id = ? ORDER BY kod ASC',
      args: [req.user.companyId]
    });
    res.json({ success: true, data: rs.rows });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/stok/depolar', ...stokAuth, async (req, res) => {
  const d = req.body;
  try {
    if (d.varsayilan) {
      await client.execute({
        sql: 'UPDATE stok_depolar SET varsayilan = 0 WHERE company_id = ?',
        args: [req.user.companyId]
      });
    }
    await client.execute({
      sql: 'INSERT INTO stok_depolar (id, kod, ad, varsayilan, aktif, adres, company_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      args: [ensureId(d.id), d.kod, d.ad, d.varsayilan ? 1 : 0, d.aktif !== false ? 1 : 0, d.adres || null, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.put('/api/stok/depolar/:id', ...stokAuth, async (req, res) => {
  const d = req.body;
  try {
    if (d.varsayilan) {
      await client.execute({
        sql: 'UPDATE stok_depolar SET varsayilan = 0 WHERE company_id = ?',
        args: [req.user.companyId]
      });
    }
    await client.execute({
      sql: 'UPDATE stok_depolar SET kod = ?, ad = ?, varsayilan = ?, aktif = ?, adres = ? WHERE id = ? AND company_id = ?',
      args: [d.kod, d.ad, d.varsayilan ? 1 : 0, d.aktif !== false ? 1 : 0, d.adres || null, req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/api/stok/depolar/:id', ...stokAuth, async (req, res) => {
  try {
    await client.execute({
      sql: 'DELETE FROM stok_depolar WHERE id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Movements
router.get('/api/stok/hareketler', ...stokAuth, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: `SELECT id, urun_id as urunId, depo_id as depoId, tip, miktar, 
            birim_fiyat as birimFiyat, birim_maliyet as birimMaliyet,
            satis_birim_fiyat as satisBirimFiyat, maliyet_durumu as maliyetDurumu,
            kalem_ref as kalemRef, kaynak_tipi as kaynakTipi, bagli_fatura_id as bagliFaturaId,
            tutar, tarih, aciklama, referans_no as referansNo, iptal
            FROM stok_hareketler WHERE company_id = ? ORDER BY tarih DESC`,
      args: [req.user.companyId]
    });
    res.json({ success: true, data: rs.rows });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/stok/hareketler', ...stokAuth, async (req, res) => {
  const h = req.body;
  console.log('[Stok API] Hareket Kaydı İsteği:', JSON.stringify(h, null, 2));
  try {
    const companyId = n(req.user?.companyId);
    if (!companyId) {
      return res.status(403).json({ success: false, message: 'Şirket bilgisi bulunamadı.' });
    }
    const movDate = n(h.tarih) || new Date().toISOString();
    await stockCostingService.assertPeriodOpen(companyId, movDate);
    
    if (h.tip === 'TRANSFER') {
      const miktar = Number(h.miktar);
      if (!Number.isFinite(miktar) || miktar <= 0) {
        return res.status(400).json({ success: false, message: 'Transfer miktarı 0\'dan büyük olmalıdır.' });
      }
      if (!h.depoId || !h.hedefDepoId || h.depoId === h.hedefDepoId) {
        return res.status(400).json({ success: false, message: 'Kaynak ve hedef depo farklı ve geçerli olmalıdır.' });
      }
      const transId1 = uuidv4();
      const transId2 = uuidv4();
      const refNo = n(h.referansNo) || n(h.referans) || `TRA-${Date.now().toString().slice(-6)}`;
      
      const stmts = [
        {
          sql: `INSERT INTO stok_hareketler (id, urun_id, depo_id, tip, miktar, birim_fiyat, tutar, tarih, aciklama, referans_no, lot_no, son_kullanma_tarihi, bagli_hareket_id, kaynak_tipi, company_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'TRANSFER', ?)`,
          args: [
            n(transId1), n(h.urunId), n(h.depoId), 'TRANSFER_CIKIS', n(h.miktar) || 0, 
            n(h.birimFiyat) || 0, n(h.tutar) || 0, movDate, 
            n(h.aciklama), n(refNo), n(h.lotNo), n(h.sonKullanmaTarihi), transId2, companyId
          ]
        },
        {
          sql: `INSERT INTO stok_hareketler (id, urun_id, depo_id, tip, miktar, birim_fiyat, tutar, tarih, aciklama, referans_no, lot_no, son_kullanma_tarihi, bagli_hareket_id, kaynak_tipi, company_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'TRANSFER', ?)`,
          args: [
            n(transId2), n(h.urunId), n(h.hedefDepoId), 'TRANSFER_GIRIS', n(h.miktar) || 0, 
            n(h.birimFiyat) || 0, n(h.tutar) || 0, movDate, 
            n(h.aciklama), n(refNo), n(h.lotNo), n(h.sonKullanmaTarihi), transId1, companyId
          ]
        }
      ];
      await client.batch(stmts, "write");
      await stockCostingService.recalculateProductFifo(companyId, h.urunId, { fromDate: movDate });
    } else {
      const isInbound = INBOUND_TYPES.has(h.tip);
      const unitVal = Number(h.birimMaliyet ?? h.birimFiyat) || 0;
      const kaynakTipi = h.tip === 'DEVIR' ? 'DEVIR' : 'MANUEL';
      const args = [
        ensureId(h.id), n(h.urunId), n(h.depoId), n(h.tip), n(h.miktar) || 0, 
        n(h.birimFiyat) || 0, n(h.tutar) || 0, movDate, 
        n(h.aciklama), n(h.referansNo) || n(h.referans), n(h.lotNo), 
        n(h.sonKullanmaTarihi), n(h.bagliFaturaId),
        isInbound ? unitVal : null,
        !isInbound ? (Number(h.satisBirimFiyat ?? h.birimFiyat) || 0) : null,
        kaynakTipi,
        companyId
      ];

      await client.execute({
        sql: `INSERT INTO stok_hareketler (id, urun_id, depo_id, tip, miktar, birim_fiyat, tutar, tarih, aciklama, referans_no, lot_no, son_kullanma_tarihi, bagli_fatura_id, birim_maliyet, satis_birim_fiyat, kaynak_tipi, company_id)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: args
      });
      await stockCostingService.recalculateProductFifo(companyId, h.urunId, { fromDate: movDate });
    }
    res.json({ success: true });
  } catch (e) { 
    console.error('[Stok API] Hata:', e);
    res.status(500).json({ success: false, message: e.message }); 
  }
});

router.put('/api/stok/hareketler/:id/iptal', ...stokAuth, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const movRs = await client.execute({
      sql: 'SELECT id, urun_id, tarih, tip, referans_no, bagli_hareket_id FROM stok_hareketler WHERE id = ? AND company_id = ? LIMIT 1',
      args: [req.params.id, companyId]
    });
    const mov = movRs.rows[0];
    if (!mov) {
      return res.status(404).json({ success: false, message: 'Stok hareketi bulunamadı.' });
    }

    await stockCostingService.assertPeriodOpen(companyId, mov.tarih);

    const cancelIds = [mov.id];
    if (mov.bagli_hareket_id) {
      cancelIds.push(mov.bagli_hareket_id);
    } else if ((mov.tip === 'TRANSFER_CIKIS' || mov.tip === 'TRANSFER_GIRIS') && mov.referans_no && String(mov.referans_no).startsWith('TRA-')) {
      const pairRs = await client.execute({
        sql: "SELECT id FROM stok_hareketler WHERE referans_no = ? AND company_id = ? AND tip IN ('TRANSFER_CIKIS', 'TRANSFER_GIRIS')",
        args: [mov.referans_no, companyId]
      });
      for (const p of pairRs.rows) {
        if (!cancelIds.includes(p.id)) cancelIds.push(p.id);
      }
    }

    const ph = cancelIds.map(() => '?').join(',');
    await client.batch([
      {
        sql: `DELETE FROM stok_lot_tahsisleri WHERE company_id = ? AND (cikis_hareket_id IN (${ph}) OR giris_hareket_id IN (${ph}))`,
        args: [companyId, ...cancelIds, ...cancelIds]
      },
      {
        sql: `UPDATE stok_hareketler SET iptal = 1 WHERE company_id = ? AND id IN (${ph})`,
        args: [companyId, ...cancelIds]
      }
    ], 'write');

    await stockCostingService.recalculateProductFifo(companyId, mov.urun_id, { fromDate: mov.tarih });
    res.json({ success: true, data: { cancelled: true } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Inventory Sessions (Sayım)
router.get('/api/stok/sayimlar', ...stokAuth, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: `SELECT id, depo_id as depoId, tarih, durum, onay_tarihi as onayTarihi, 
            onaylayan_kullanici as onaylayanKullanici, aciklama
            FROM stok_sayimlar WHERE company_id = ? ORDER BY tarih DESC`,
      args: [req.user.companyId]
    });
    res.json({ success: true, data: rs.rows });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.get('/api/stok/sayimlar/:id', ...stokAuth, async (req, res) => {
  try {
    const sayimRs = await client.execute({
      sql: `SELECT id, depo_id as depoId, tarih, durum, onay_tarihi as onayTarihi, 
            onaylayan_kullanici as onaylayanKullanici, aciklama
            FROM stok_sayimlar WHERE id = ? AND company_id = ?`,
      args: [req.params.id, req.user.companyId]
    });
    const kalemlerRs = await client.execute({
      sql: `SELECT id, sayim_id as sayimId, urun_id as urunId, 
            sistem_miktari as sistemMiktari, sayim_miktari as sayimMiktari,
            (COALESCE(sayim_miktari, 0) - COALESCE(sistem_miktari, 0)) as fark
            FROM stok_sayim_kalemler WHERE sayim_id = ? AND company_id = ?`,
      args: [req.params.id, req.user.companyId]
    });
    res.json({
      success: true,
      sayim: sayimRs.rows[0],
      kalemler: kalemlerRs.rows,
      data: { sayim: sayimRs.rows[0], kalemler: kalemlerRs.rows }
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/stok/sayimlar/baslat', ...stokAuth, async (req, res) => {
  const { depoId } = req.body;
  try {
    const sayimId = uuidv4();
    const now = new Date().toISOString();
    
    // 1. Create session
    await client.execute({
      sql: 'INSERT INTO stok_sayimlar (id, depo_id, tarih, durum, company_id) VALUES (?, ?, ?, ?, ?)',
      args: [sayimId, depoId, now, 'TASLAK', req.user.companyId]
    });

    // 2. Capture snapshot of all active products
    const urunlerRs = await client.execute({
      sql: 'SELECT id FROM stok_urunler WHERE aktif = 1 AND company_id = ?',
      args: [req.user.companyId]
    });

    const batch = urunlerRs.rows.map(u => {
      // For each product, calculate current stock in this warehouse
      return {
        sql: `INSERT INTO stok_sayim_kalemler (id, sayim_id, urun_id, sistem_miktari, sayim_miktari, company_id)
              SELECT ?, ?, ?,
              COALESCE((SELECT SUM(CASE WHEN tip IN ('GIRIS', 'DEVIR', 'TRANSFER_GIRIS', 'SAYIM_GIRIS') THEN miktar ELSE -miktar END)
               FROM stok_hareketler WHERE urun_id = ? AND depo_id = ? AND (iptal IS NULL OR iptal = 0) AND company_id = ?), 0),
              COALESCE((SELECT SUM(CASE WHEN tip IN ('GIRIS', 'DEVIR', 'TRANSFER_GIRIS', 'SAYIM_GIRIS') THEN miktar ELSE -miktar END)
               FROM stok_hareketler WHERE urun_id = ? AND depo_id = ? AND (iptal IS NULL OR iptal = 0) AND company_id = ?), 0),
              ?`,
        args: [uuidv4(), sayimId, u.id, u.id, depoId, req.user.companyId, u.id, depoId, req.user.companyId, req.user.companyId]
      };
    });

    if (batch.length > 0) {
      await client.batch(batch, "write");
    }

    res.json({ success: true, id: sayimId, data: { id: sayimId } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/stok/sayimlar/kalem-kaydet', ...stokAuth, async (req, res) => {
  const { kalemId, sayimMiktari } = req.body;
  try {
    await client.execute({
      sql: 'UPDATE stok_sayim_kalemler SET sayim_miktari = ? WHERE id = ? AND company_id = ?',
      args: [sayimMiktari, kalemId, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/api/stok/sayimlar/onayla', ...stokAuth, async (req, res) => {
  const { id, kullanici } = req.body;
  try {
    const sayimRs = await client.execute({
      sql: 'SELECT * FROM stok_sayimlar WHERE id = ? AND company_id = ?',
      args: [id, req.user.companyId]
    });
    const sayim = sayimRs.rows[0];
    if (!sayim) return res.status(404).json({ success: false, message: 'Sayım kaydı bulunamadı.' });
    if (sayim.durum !== 'TASLAK') return res.status(400).json({ success: false, message: 'Bu sayım zaten onaylanmış.' });

    const now = new Date().toISOString();
    await stockCostingService.assertPeriodOpen(req.user.companyId, sayim.tarih || now);
    await stockCostingService.assertPeriodOpen(req.user.companyId, now);

    const kalemlerRs = await client.execute({
      sql: 'SELECT * FROM stok_sayim_kalemler WHERE sayim_id = ? AND company_id = ?',
      args: [id, req.user.companyId]
    });

    const movements = [];
    const refNo = `SAYIM-${Date.now().toString().slice(-6)}`;

    const affectedSayimUrunler = new Set();
    for (const k of kalemlerRs.rows) {
      const diff = k.sayim_miktari - k.sistem_miktari;
      if (diff !== 0) {
        affectedSayimUrunler.add(k.urun_id);
        movements.push({
          sql: `INSERT INTO stok_hareketler (id, urun_id, depo_id, tip, miktar, tarih, aciklama, referans_no, kaynak_tipi, company_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'SAYIM', ?)`,
          args: [uuidv4(), k.urun_id, sayim.depo_id, diff > 0 ? 'SAYIM_GIRIS' : 'SAYIM_CIKIS', Math.abs(diff), now, 'SAYIM SONUCU DÜZELTME', refNo, req.user.companyId]
        });
      }
    }

    movements.push({
      sql: 'UPDATE stok_sayimlar SET durum = ?, onaylayan_kullanici = ?, onay_tarihi = ? WHERE id = ? AND company_id = ?',
      args: ['ONAYLANDI', kullanici || 'Admin', now, id, req.user.companyId]
    });

    await client.batch(movements, "write");
    for (const uId of affectedSayimUrunler) {
      await stockCostingService.recalculateProductFifo(req.user.companyId, uId, { fromDate: now });
    }
    res.json({ success: true, data: { approved: true } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Analytics
router.get('/api/stok/analiz', ...stokAuth, async (req, res) => {
  try {
    const compId = req.user.companyId;

    const [urunlerRs, kategorilerRs, ozetRs, sonAlisRs] = await Promise.all([
      client.execute({
        sql: 'SELECT * FROM stok_urunler WHERE aktif = 1 AND company_id = ?',
        args: [compId]
      }),
      client.execute({
        sql: 'SELECT * FROM stok_kategoriler WHERE company_id = ?',
        args: [compId]
      }),
      client.execute({
        sql: `SELECT
                urun_id,
                COUNT(*) as move_count,
                SUM(CASE WHEN tip IN ('GIRIS', 'DEVIR', 'TRANSFER_GIRIS', 'SAYIM_GIRIS') THEN miktar ELSE -miktar END) as net_miktar
              FROM stok_hareketler
              WHERE (iptal IS NULL OR iptal = 0) AND company_id = ?
              GROUP BY urun_id`,
        args: [compId]
      }),
      client.execute({
        sql: `SELECT urun_id, birim_fiyat
              FROM stok_hareketler
              WHERE (iptal IS NULL OR iptal = 0) AND company_id = ? AND tip IN ('GIRIS', 'DEVIR') AND COALESCE(birim_fiyat, 0) > 0
              ORDER BY tarih DESC, rowid DESC`,
        args: [compId]
      })
    ]);

    const urunler = urunlerRs.rows;
    const kategoriler = kategorilerRs.rows;
    const ozetMap = new Map((ozetRs.rows || []).map(r => [String(r.urun_id), {
      moveCount: Number(r.move_count) || 0,
      netMiktar: Number(r.net_miktar) || 0
    }]));
    const latestPriceMap = new Map();
    for (const r of sonAlisRs.rows || []) {
      const uid = String(r.urun_id);
      if (!latestPriceMap.has(uid)) {
        latestPriceMap.set(uid, Number(r.birim_fiyat) || 0);
      }
    }

    const productStocks = urunler.map(u => {
      const stat = ozetMap.get(String(u.id)) || { moveCount: 0, netMiktar: 0 };
      const unitVal = latestPriceMap.get(String(u.id)) || Number(u.birim_fiyat) || 0;
      const totalVal = stat.netMiktar * unitVal;

      return {
        id: u.id,
        urunAdi: u.urun_adi,
        stokKodu: u.stok_kodu,
        kategoriId: u.kategori_id,
        miktar: stat.netMiktar,
        deger: totalVal,
        moveCount: stat.moveCount,
        minStok: u.minimum_stok
      };
    });

    const totalValuation = productStocks.reduce((sum, p) => sum + p.deger, 0);

    const categoryDist = kategoriler.map(cat => {
      const catVal = productStocks.filter(p => p.kategoriId === cat.id).reduce((sum, p) => sum + p.deger, 0);
      return {
        id: cat.id,
        ad: cat.ad,
        deger: catVal,
        yuzde: totalValuation > 0 ? (catVal / totalValuation) * 100 : 0
      };
    });

    const topMovers = [...productStocks]
      .sort((a, b) => b.moveCount - a.moveCount)
      .slice(0, 5)
      .map(p => ({
        urunAdi: p.urunAdi,
        stokKodu: p.stokKodu,
        moveCount: p.moveCount,
        miktar: p.miktar
      }));

    res.json({
      success: true,
      data: {
        totalValuation,
        categoryDist,
        topMovers,
        criticalCount: productStocks.filter(p => p.miktar <= p.minStok).length
      }
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Manual Database Initialization Route (For Migrations)

router.get('/api/stok/:id/history', ...stokAuth, async (req, res) => {
  const { id } = req.params;
  try {
    // 1. Get history (Only inputs to see costs, e.g. GIRIS types)
    const historyRs = await client.execute({
      sql: 'SELECT tip, miktar, birim_fiyat, tarih FROM stok_hareketler WHERE urun_id = ? AND company_id = ? AND (tip = ? OR tip = ?) ORDER BY tarih DESC',
      args: [id, req.user.companyId, 'GIRIS', 'DEVIR']
    });
    
    // 2. Calculate remaining stock across all active inventory
    const totalRs = await client.execute({
      sql: "SELECT SUM(CASE WHEN tip IN ('GIRIS', 'TRANSFER_GIRIS', 'SAYIM_GIRIS', 'DEVIR') THEN miktar ELSE -miktar END) as kalan_stok FROM stok_hareketler WHERE urun_id = ? AND company_id = ? AND (iptal IS NULL OR iptal = 0)",
      args: [id, req.user.companyId]
    });
    
    const kalan_stok = totalRs.rows[0]?.kalan_stok || 0;
    
    res.json({ success: true, history: historyRs.rows, kalan_stok });
  } catch (e) {
    console.error("Stok History Error:", e);
    res.status(500).json({ success: false, message: e.message });
  }
});


export default router;
