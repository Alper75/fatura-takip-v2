import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { client } from '../db.js';
import { authMiddleware } from '../auth.js';
import { stockCostingService, round2 } from '../services/stockCostingService.js';
import { stockSyncService } from '../services/stockSyncService.js';
import { n } from '../utils/shared.js';

const router = express.Router();

// ============================================================
// 1. AÇIK / TÜM ALIŞ PARTİLERİ (LOTLAR) LİSTESİ
// ============================================================
router.get('/api/stok/partiler/:urunId', authMiddleware, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { depoId, onlyOpen } = req.query;
    const lots = await stockCostingService.getProductLots(companyId, req.params.urunId, {
      depoId: depoId || null,
      onlyOpen: onlyOpen === '1' || onlyOpen === 'true',
    });
    res.json({ success: true, data: lots });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Faturaya bağlı aktif stok hareketlerini (kalem_ref ve maliyet bilgileriyle) getir
router.get('/api/stok/fatura-hareketleri/:faturaId', authMiddleware, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: `SELECT sh.id, sh.kalem_ref as kalemRef, sh.urun_id as urunId, sh.depo_id as depoId,
                   sh.tip, sh.miktar, sh.birim_fiyat as birimFiyat, sh.birim_maliyet as birimMaliyet,
                   sh.satis_birim_fiyat as satisBirimFiyat, sh.maliyet_durumu as maliyetDurumu,
                   u.urun_adi as urunAdi, u.stok_kodu as stokKodu, COALESCE(u.urun_tipi, 'STOK') as urunTipi
            FROM stok_hareketler sh
            LEFT JOIN stok_urunler u ON u.id = sh.urun_id AND u.company_id = sh.company_id
            WHERE sh.company_id = ? AND sh.bagli_fatura_id = ? AND (sh.iptal IS NULL OR sh.iptal = 0)
            ORDER BY sh.created_at ASC`,
      args: [req.user.companyId, req.params.faturaId]
    });
    res.json({ success: true, data: rs.rows });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ============================================================
// 2. PARTİ TAHSİS DETAYLARI (Fatura / Çıkış Hareketi / Giriş Partisi Bazında)
// ============================================================
router.get('/api/stok/tahsisler', authMiddleware, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { faturaId, cikisHareketId, girisHareketId } = req.query;

    let sql = `
      SELECT t.*,
             sh_out.bagli_fatura_id as satis_fatura_id, sh_out.kalem_ref, sh_out.satis_birim_fiyat, sh_out.tarih as cikis_tarihi,
             sf.fatura_no as satis_fatura_no, sf.ad as musteri_ad, sf.soyad as musteri_soyad,
             sh_in.tarih as alis_tarihi, sh_in.referans_no as giris_ref_no, sh_in.tip as giris_tipi, sh_in.kaynak_tipi as giris_kaynak,
             af.fatura_no as alis_fatura_no, af.tedarikci_adi,
             fi.islem_no as faturasiz_no, fi.taraf_adi as faturasiz_taraf,
             u.urun_adi, u.stok_kodu, d.ad as depo_adi
      FROM stok_lot_tahsisleri t
      JOIN stok_hareketler sh_out ON sh_out.id = t.cikis_hareket_id AND sh_out.company_id = t.company_id
      LEFT JOIN satis_faturalari sf ON sf.id = sh_out.bagli_fatura_id AND sf.company_id = t.company_id
      LEFT JOIN stok_hareketler sh_in ON sh_in.id = t.giris_hareket_id AND sh_in.company_id = t.company_id
      LEFT JOIN alis_faturalari af ON af.id = sh_in.bagli_fatura_id AND af.company_id = t.company_id
      LEFT JOIN faturasiz_islemler fi ON fi.id = sh_in.bagli_fatura_id AND fi.company_id = t.company_id
      LEFT JOIN stok_urunler u ON u.id = t.urun_id AND u.company_id = t.company_id
      LEFT JOIN stok_depolar d ON d.id = t.depo_id AND d.company_id = t.company_id
      WHERE t.company_id = ? AND (t.iptal IS NULL OR t.iptal = 0)
    `;
    const args = [companyId];

    if (faturaId) {
      sql += ' AND sh_out.bagli_fatura_id = ?';
      args.push(faturaId);
    }
    if (cikisHareketId) {
      sql += ' AND t.cikis_hareket_id = ?';
      args.push(cikisHareketId);
    }
    if (girisHareketId) {
      sql += ' AND t.giris_hareket_id = ?';
      args.push(girisHareketId);
    }

    sql += ' ORDER BY t.created_at ASC';
    const rs = await client.execute({ sql, args });
    res.json({ success: true, data: rs.rows });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ============================================================
// 3. MANUEL PARTİ / MALİYET SEÇİMİ VEYA OTOMATİK FIFO'YA DÖNÜŞ
// ============================================================
router.post('/api/stok/tahsisler/manuel', authMiddleware, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const {
      cikisHareketId,
      mode,
      allocations,
      manualUnitCost,
      targetDepoId,
      approveCrossWarehouseTransfer,
      aciklama,
      forceClosedPeriod,
    } = req.body || {};

    const isAdmin = req.user.role === 'admin' || req.user.role === 'super_admin';
    const result = await stockCostingService.setManualAllocation(companyId, {
      cikisHareketId,
      mode,
      allocations,
      manualUnitCost,
      targetDepoId,
      approveCrossWarehouseTransfer: Boolean(approveCrossWarehouseTransfer),
      aciklama,
      user: req.user,
      forceClosedPeriod: isAdmin && Boolean(forceClosedPeriod),
    });

    res.json({ success: true, data: result });
  } catch (e) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// ============================================================
// 4. ÜRÜN BAZLI FIFO YENİDEN HESAPLAMA (Tüm şirketi sıfırlamak yasak; ürün bazlı çalışır)
// ============================================================
router.post('/api/stok/fifo/yeniden-hesapla', authMiddleware, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { urunId, fromDate, forceClosedPeriod } = req.body || {};
    if (!urunId) {
      return res.status(400).json({ success: false, message: 'Yeniden hesaplama için urunId zorunludur.' });
    }
    const isAdmin = req.user.role === 'admin' || req.user.role === 'super_admin';
    const result = await stockCostingService.recalculateProductFifo(companyId, urunId, {
      fromDate: fromDate || null,
      forceClosedPeriod: isAdmin && Boolean(forceClosedPeriod),
    });
    res.json({ success: true, data: result });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ============================================================
// 5. GEÇMİŞ VERİLERİN FIFO GEÇİŞİ (Varsayılan Dry-Run; Gerçek geçiş açık onay ister)
// ============================================================
router.post('/api/stok/fifo/gecmis-tasima', authMiddleware, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { dryRun = true, confirm = false } = req.body || {};
    const effectiveDryRun = dryRun !== false || confirm !== true;

    const report = await stockCostingService.migrateHistoricalFifo(companyId, {
      dryRun: effectiveDryRun,
      user: req.user,
    });

    res.json({ success: true, data: report });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ============================================================
// 6. MÜKERRER ÜRÜN TESPİTİ VE BİRLEŞTİRME
// ============================================================
router.get('/api/stok/mukerrer-urunler', authMiddleware, async (req, res) => {
  try {
    const groups = await stockCostingService.findDuplicateProducts(req.user.companyId);
    res.json({ success: true, data: groups });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/api/stok/mukerrer-urunler/birlestir', authMiddleware, async (req, res) => {
  try {
    const { targetUrunId, sourceUrunIds } = req.body || {};
    const result = await stockCostingService.mergeDuplicateProducts(req.user.companyId, {
      targetUrunId,
      sourceUrunIds,
      user: req.user,
    });
    res.json({ success: true, data: result });
  } catch (e) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// ============================================================
// 7. HİZMET MALİYETLERİ VE EK MALİYETLER (Mükerrer bağlama korumalı)
// ============================================================
router.get('/api/stok/ek-maliyetler', authMiddleware, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { faturaId, hedefTipi } = req.query;
    let sql = 'SELECT * FROM satis_maliyet_kalemleri WHERE company_id = ?';
    const args = [companyId];
    if (faturaId) {
      sql += ' AND fatura_id = ?';
      args.push(faturaId);
    }
    if (hedefTipi) {
      sql += ' AND hedef_tipi = ?';
      args.push(hedefTipi);
    }
    sql += ' ORDER BY created_at ASC';
    const rs = await client.execute({ sql, args });
    res.json({ success: true, data: rs.rows });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/api/stok/ek-maliyetler', authMiddleware, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const b = req.body || {};
    const tutar = round2(Number(b.tutar) || 0);
    if (!b.faturaId || tutar <= 0) {
      return res.status(400).json({ success: false, message: 'Geçerli fatura/hedef ve pozitif tutar zorunludur.' });
    }

    // Aynı alış/taşeron faturası aynı hedefe ikinci kez bağlanamaz (çift maliyet engeli)
    if (b.bagliAlisFaturaId) {
      const dupRs = await client.execute({
        sql: `SELECT id FROM satis_maliyet_kalemleri
              WHERE company_id = ? AND bagli_alis_fatura_id = ? AND fatura_id = ? LIMIT 1`,
        args: [companyId, b.bagliAlisFaturaId, b.faturaId]
      });
      if (dupRs.rows.length > 0) {
        return res.status(400).json({
          success: false,
          message: 'Bu alış/taşeron faturası bu kayda zaten maliyet olarak bağlanmış (mükerrer gider engellendi).'
        });
      }
    }

    const id = b.id || uuidv4();
    const hedefTipi = b.hedefTipi || 'SATIS_FATURA';
    await client.execute({
      sql: `INSERT INTO satis_maliyet_kalemleri (
              id, company_id, hedef_tipi, fatura_id, kalem_ref, urun_id,
              maliyet_turu, dagitim_yontemi, tutar, tarih, aciklama, bagli_alis_fatura_id, belgeli
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        companyId,
        hedefTipi,
        b.faturaId,
        n(b.kalemRef),
        n(b.urunId),
        b.maliyetTuru || 'HIZMET_MALIYETI',
        b.dagitimYontemi || 'DOGRUDAN',
        tutar,
        n(b.tarih) || new Date().toISOString().slice(0, 10),
        n(b.aciklama),
        n(b.bagliAlisFaturaId),
        b.belgeli === false ? 0 : 1,
      ]
    });

    // Alış partisine doğrudan maliyet (nakliye vb.) eklendiyse ilgili ürünlerin FIFO birim maliyetini güncelle
    if (hedefTipi === 'ALIS_PARTI') {
      const movRs = await client.execute({
        sql: `SELECT DISTINCT urun_id FROM stok_hareketler
              WHERE company_id = ? AND (id = ? OR bagli_fatura_id = ?) AND (iptal IS NULL OR iptal = 0)`,
        args: [companyId, b.faturaId, b.faturaId]
      });
      for (const r of movRs.rows) {
        await stockCostingService.recalculateProductFifo(companyId, r.urun_id);
      }
    }

    res.json({ success: true, id });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.delete('/api/stok/ek-maliyetler/:id', authMiddleware, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const exRs = await client.execute({
      sql: 'SELECT * FROM satis_maliyet_kalemleri WHERE id = ? AND company_id = ? LIMIT 1',
      args: [req.params.id, companyId]
    });
    const ex = exRs.rows[0];
    if (!ex) return res.status(404).json({ success: false, message: 'Maliyet kaydı bulunamadı.' });

    await client.execute({
      sql: 'DELETE FROM satis_maliyet_kalemleri WHERE id = ? AND company_id = ?',
      args: [req.params.id, companyId]
    });

    if (ex.hedef_tipi === 'ALIS_PARTI') {
      const movRs = await client.execute({
        sql: `SELECT DISTINCT urun_id FROM stok_hareketler
              WHERE company_id = ? AND (id = ? OR bagli_fatura_id = ?) AND (iptal IS NULL OR iptal = 0)`,
        args: [companyId, ex.fatura_id, ex.fatura_id]
      });
      for (const r of movRs.rows) {
        await stockCostingService.recalculateProductFifo(companyId, r.urun_id);
      }
    }

    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ============================================================
// 8. KAPANMIŞ DÖNEM KİLİTLERİ
// ============================================================
router.get('/api/stok/donem-kilitleri', authMiddleware, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: 'SELECT * FROM stok_donem_kilitleri WHERE company_id = ? ORDER BY bitis_tarihi DESC',
      args: [req.user.companyId]
    });
    res.json({ success: true, data: rs.rows });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/api/stok/donem-kilitleri', authMiddleware, async (req, res) => {
  try {
    const { bitisTarihi, aciklama } = req.body || {};
    if (!bitisTarihi) {
      return res.status(400).json({ success: false, message: 'bitisTarihi (YYYY-MM-DD) zorunludur.' });
    }
    const id = uuidv4();
    await client.execute({
      sql: `INSERT INTO stok_donem_kilitleri (id, company_id, bitis_tarihi, aciklama, kilitleyen_kullanici, aktif)
            VALUES (?, ?, ?, ?, ?, 1)`,
      args: [id, req.user.companyId, bitisTarihi, n(aciklama), req.user.name || req.user.tc || 'Admin']
    });
    res.json({ success: true, id });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.delete('/api/stok/donem-kilitleri/:id', authMiddleware, async (req, res) => {
  try {
    await client.execute({
      sql: 'UPDATE stok_donem_kilitleri SET aktif = 0 WHERE id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ============================================================
// 9. OPERASYONEL FATURASIZ İŞLEMLER (KDV, Luca ve GİB'den tamamen izole!)
// ============================================================
router.get('/api/faturasiz-islemler', authMiddleware, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const [islemRs, kalemRs] = await Promise.all([
      client.execute({
        sql: 'SELECT * FROM faturasiz_islemler WHERE company_id = ? AND (iptal IS NULL OR iptal = 0) ORDER BY tarih DESC, created_at DESC',
        args: [companyId]
      }),
      client.execute({
        sql: 'SELECT * FROM faturasiz_islem_kalemleri WHERE company_id = ? ORDER BY created_at ASC',
        args: [companyId]
      })
    ]);

    const kalemMap = new Map();
    for (const k of kalemRs.rows) {
      const arr = kalemMap.get(k.islem_id) || [];
      arr.push(k);
      kalemMap.set(k.islem_id, arr);
    }

    const data = islemRs.rows.map((r) => ({
      ...r,
      kalemler: kalemMap.get(r.id) || [],
    }));
    res.json({ success: true, data });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/api/faturasiz-islemler', authMiddleware, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const b = req.body || {};
    const id = b.id || uuidv4();
    const islemTipi = String(b.islemTipi || 'SATIS').toUpperCase() === 'ALIS' ? 'ALIS' : 'SATIS';
    const tarih = b.tarih || new Date().toISOString().slice(0, 10);
    const kalemler = Array.isArray(b.kalemler) ? b.kalemler : [];

    await stockCostingService.assertPeriodOpen(companyId, tarih);

    const toplamTutar = round2(
      kalemler.reduce((s, k) => s + ((Number(k.miktar) || 1) * (Number(k.birimFiyat) || 0)), 0)
    );

    const stmts = [
      {
        sql: `INSERT INTO faturasiz_islemler (
                id, company_id, islem_tipi, islem_no, tarih, cari_id, taraf_adi, depo_id,
                toplam_tutar, para_birimi, doviz_kuru, belge_durumu, aciklama, iptal
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        args: [
          id, companyId, islemTipi,
          n(b.islemNo) || `FTS-${Date.now().toString().slice(-6)}`,
          tarih, n(b.cariId), n(b.tarafAdi), n(b.depoId),
          toplamTutar, b.paraBirimi || 'TRY', Number(b.dovizKuru) || 1,
          b.belgeDurumu || 'BELGESIZ', n(b.aciklama)
        ]
      }
    ];

    const syncItems = [];
    for (let idx = 0; idx < kalemler.length; idx++) {
      const k = kalemler[idx];
      const kalemRef = k.kalemRef || `${id}:L${idx + 1}`;
      const miktar = Math.abs(Number(k.miktar) || 1);
      const birimFiyat = Number(k.birimFiyat) || 0;
      const tutar = round2(miktar * birimFiyat);

      stmts.push({
        sql: `INSERT INTO faturasiz_islem_kalemleri (
                id, company_id, islem_id, kalem_ref, urun_id, urun_tipi, urun_adi,
                depo_id, miktar, birim, birim_fiyat, tutar, aciklama
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          uuidv4(), companyId, id, kalemRef, n(k.urunId),
          String(k.urunTipi || 'STOK').toUpperCase(),
          n(k.urunAdi), n(k.depoId || b.depoId),
          miktar, k.birim || 'Adet', birimFiyat, tutar, n(k.aciklama)
        ]
      });

      syncItems.push({
        kalemRef,
        urunId: k.urunId,
        urunTipi: k.urunTipi || 'STOK',
        urunAdi: k.urunAdi,
        depoId: k.depoId || b.depoId,
        miktar,
        birimFiyat,
        forceStock: true,
      });
    }

    await client.batch(stmts, 'write');

    if (syncItems.length > 0) {
      await stockSyncService.syncInvoiceStockMovements(companyId, {
        faturaId: id,
        faturaTipi: islemTipi === 'ALIS' ? 'alis' : 'satis',
        items: syncItems,
        faturaNo: b.islemNo || `FTS-${id.slice(0, 6)}`,
        faturaTarihi: tarih,
        depoId: b.depoId,
        muhasebeKodu: islemTipi === 'ALIS' ? '153' : undefined,
        paraBirimi: b.paraBirimi || 'TRY',
        dovizKuru: Number(b.dovizKuru) || 1,
        kaynakTipi: 'FATURASIZ',
      });
    }

    res.json({ success: true, id });
  } catch (e) {
    res.status(400).json({ success: false, message: e.message });
  }
});

router.delete('/api/faturasiz-islemler/:id', authMiddleware, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    await stockSyncService.removeInvoiceStockMovements(companyId, req.params.id);
    await client.execute({
      sql: 'UPDATE faturasiz_islemler SET iptal = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND company_id = ?',
      args: [req.params.id, companyId]
    });
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ success: false, message: e.message });
  }
});

export default router;
