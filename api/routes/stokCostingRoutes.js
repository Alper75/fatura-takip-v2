import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { client } from '../db.js';
import { authMiddleware, permissionMiddleware, adminMiddleware } from '../auth.js';
import { stockCostingService, round2 } from '../services/stockCostingService.js';
import { stockSyncService } from '../services/stockSyncService.js';
import { n } from '../utils/shared.js';

const router = express.Router();

const stokAuth = [authMiddleware, permissionMiddleware('stokYonetimi')];
const stokAdminAuth = [authMiddleware, permissionMiddleware('stokYonetimi'), adminMiddleware];

// ============================================================
// 1. AÇIK / TÜM ALIŞ PARTİLERİ (LOTLAR) LİSTESİ
// ============================================================
router.get('/api/stok/partiler/:urunId', ...stokAuth, async (req, res) => {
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
router.get('/api/stok/fatura-hareketleri/:faturaId', ...stokAuth, async (req, res) => {
  try {
    const rs = await client.execute({
      sql: `SELECT sh.id, sh.kalem_ref as kalemRef, sh.urun_id as urunId, sh.depo_id as depoId,
                   sh.tip, sh.miktar, sh.birim_fiyat as birimFiyat, sh.birim_maliyet as birimMaliyet,
                   sh.satis_birim_fiyat as satisBirimFiyat, sh.maliyet_durumu as maliyetDurumu,
                   u.urun_adi as urunAdi, u.stok_kodu as stokKodu, COALESCE(u.urun_tipi, 'STOK') as urunTipi
            FROM stok_hareketler sh
            LEFT JOIN stok_urunler u ON u.id = sh.urun_id AND u.company_id = sh.company_id
            WHERE sh.company_id = ? AND sh.bagli_fatura_id = ? AND (sh.iptal IS NULL OR sh.iptal = 0)
            ORDER BY sh.rowid ASC`,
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
router.get('/api/stok/tahsisler', ...stokAuth, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { faturaId, cikisHareketId, girisHareketId } = req.query;

    let sql = `
      SELECT t.*, t.tutar as toplam_maliyet,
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
router.post('/api/stok/tahsisler/manuel', ...stokAuth, async (req, res) => {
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
router.post('/api/stok/fifo/yeniden-hesapla', ...stokAuth, async (req, res) => {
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
router.post('/api/stok/fifo/gecmis-tasima', ...stokAdminAuth, async (req, res) => {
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
router.get('/api/stok/mukerrer-urunler', ...stokAuth, async (req, res) => {
  try {
    const groups = await stockCostingService.findDuplicateProducts(req.user.companyId);
    res.json({ success: true, data: groups });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/api/stok/mukerrer-urunler/birlestir', ...stokAdminAuth, async (req, res) => {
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
router.get('/api/stok/ek-maliyetler', ...stokAuth, async (req, res) => {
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

router.post('/api/stok/ek-maliyetler', ...stokAuth, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const b = req.body || {};
    const tutar = round2(Number(b.tutar) || 0);
    if (!b.faturaId || tutar <= 0) {
      return res.status(400).json({ success: false, message: 'Geçerli fatura/hedef ve pozitif tutar zorunludur.' });
    }

    const hedefTipi = b.hedefTipi || 'SATIS_FATURA';
    const costDate = n(b.tarih) || new Date().toISOString().slice(0, 10);

    // Dönem kilidi kontrolü (ALIS_PARTI için hem maliyet tarihi hem bağlı hareket tarihleri)
    await stockCostingService.assertPeriodOpen(companyId, costDate);
    let affectedMovs = [];
    if (hedefTipi === 'ALIS_PARTI') {
      const movRs = await client.execute({
        sql: `SELECT DISTINCT urun_id, tarih FROM stok_hareketler
              WHERE company_id = ? AND (id = ? OR bagli_fatura_id = ?) AND (iptal IS NULL OR iptal = 0)`,
        args: [companyId, b.faturaId, b.faturaId]
      });
      affectedMovs = movRs.rows;
      for (const r of affectedMovs) {
        if (r.tarih) await stockCostingService.assertPeriodOpen(companyId, r.tarih);
      }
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
        costDate,
        n(b.aciklama),
        n(b.bagliAlisFaturaId),
        b.belgeli === false ? 0 : 1,
      ]
    });

    // Alış partisine doğrudan maliyet (nakliye vb.) eklendiyse ilgili ürünlerin FIFO birim maliyetini güncelle
    if (hedefTipi === 'ALIS_PARTI') {
      const uniqueUrunIds = [...new Set(affectedMovs.map((r) => r.urun_id).filter(Boolean))];
      for (const urunId of uniqueUrunIds) {
        await stockCostingService.recalculateProductFifo(companyId, urunId);
      }
    }

    res.json({ success: true, id });
  } catch (e) {
    res.status(e.message?.includes('dönem kilidi') ? 400 : 500).json({ success: false, message: e.message });
  }
});

router.delete('/api/stok/ek-maliyetler/:id', ...stokAuth, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const exRs = await client.execute({
      sql: 'SELECT * FROM satis_maliyet_kalemleri WHERE id = ? AND company_id = ? LIMIT 1',
      args: [req.params.id, companyId]
    });
    const ex = exRs.rows[0];
    if (!ex) return res.status(404).json({ success: false, message: 'Maliyet kaydı bulunamadı.' });

    if (ex.tarih) await stockCostingService.assertPeriodOpen(companyId, ex.tarih);
    let affectedMovs = [];
    if (ex.hedef_tipi === 'ALIS_PARTI') {
      const movRs = await client.execute({
        sql: `SELECT DISTINCT urun_id, tarih FROM stok_hareketler
              WHERE company_id = ? AND (id = ? OR bagli_fatura_id = ?) AND (iptal IS NULL OR iptal = 0)`,
        args: [companyId, ex.fatura_id, ex.fatura_id]
      });
      affectedMovs = movRs.rows;
      for (const r of affectedMovs) {
        if (r.tarih) await stockCostingService.assertPeriodOpen(companyId, r.tarih);
      }
    }

    await client.execute({
      sql: 'DELETE FROM satis_maliyet_kalemleri WHERE id = ? AND company_id = ?',
      args: [req.params.id, companyId]
    });

    if (ex.hedef_tipi === 'ALIS_PARTI') {
      const uniqueUrunIds = [...new Set(affectedMovs.map((r) => r.urun_id).filter(Boolean))];
      for (const urunId of uniqueUrunIds) {
        await stockCostingService.recalculateProductFifo(companyId, urunId);
      }
    }

    res.json({ success: true });
  } catch (e) {
    res.status(e.message?.includes('dönem kilidi') ? 400 : 500).json({ success: false, message: e.message });
  }
});

// ============================================================
// 8. KAPANMIŞ DÖNEM KİLİTLERİ
// ============================================================
router.get('/api/stok/donem-kilitleri', ...stokAuth, async (req, res) => {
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

router.post('/api/stok/donem-kilitleri', ...stokAdminAuth, async (req, res) => {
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

router.delete('/api/stok/donem-kilitleri/:id', ...stokAdminAuth, async (req, res) => {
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
router.get('/api/faturasiz-islemler', ...stokAuth, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const [islemRs, kalemRs, movRs, ekMaliyetRs] = await Promise.all([
      client.execute({
        sql: `SELECT fi.*, d.ad as depo_adi
              FROM faturasiz_islemler fi
              LEFT JOIN stok_depolar d ON d.id = fi.depo_id AND d.company_id = fi.company_id
              WHERE fi.company_id = ? AND (fi.iptal IS NULL OR fi.iptal = 0)
              ORDER BY fi.tarih DESC, fi.created_at DESC`,
        args: [companyId]
      }),
      client.execute({
        sql: 'SELECT * FROM faturasiz_islem_kalemleri WHERE company_id = ? ORDER BY created_at ASC',
        args: [companyId]
      }),
      client.execute({
        sql: `SELECT id, bagli_fatura_id, kalem_ref, urun_id, depo_id, tip, miktar, birim_maliyet, maliyet_durumu
              FROM stok_hareketler
              WHERE company_id = ? AND kaynak_tipi = 'FATURASIZ' AND (iptal IS NULL OR iptal = 0)`,
        args: [companyId]
      }),
      client.execute({
        sql: `SELECT fatura_id, maliyet_turu, tutar
              FROM satis_maliyet_kalemleri
              WHERE company_id = ? AND hedef_tipi = 'FATURASIZ_SATIS'`,
        args: [companyId]
      })
    ]);

    const movByIslem = new Map();
    const movByRef = new Map();
    for (const m of movRs.rows) {
      if (m.bagli_fatura_id) {
        const arr = movByIslem.get(m.bagli_fatura_id) || [];
        arr.push(m);
        movByIslem.set(m.bagli_fatura_id, arr);
      }
      if (m.kalem_ref) {
        movByRef.set(`${m.bagli_fatura_id}::${m.kalem_ref}`, m);
      }
    }

    const ekByIslem = new Map();
    for (const em of ekMaliyetRs.rows) {
      const arr = ekByIslem.get(em.fatura_id) || [];
      arr.push(em);
      ekByIslem.set(em.fatura_id, arr);
    }

    const kalemMap = new Map();
    for (const k of kalemRs.rows) {
      const mov = k.kalem_ref ? movByRef.get(`${k.islem_id}::${k.kalem_ref}`) : null;
      const arr = kalemMap.get(k.islem_id) || [];
      arr.push({
        ...k,
        hareket_id: mov?.id || null,
        birim_maliyet: mov?.birim_maliyet !== undefined && mov?.birim_maliyet !== null ? Number(mov.birim_maliyet) : null,
        maliyet_durumu: mov?.maliyet_durumu || null,
      });
      kalemMap.set(k.islem_id, arr);
    }

    const data = islemRs.rows.map((r) => {
      const kalemler = kalemMap.get(r.id) || [];
      const movs = movByIslem.get(r.id) || [];
      const eks = ekByIslem.get(r.id) || [];
      const toplamTutar = round2(Number(r.toplam_tutar) || 0);

      const smmMaliyeti = round2(
        movs.reduce((s, m) => s + (Number(m.miktar) || 0) * (Number(m.birim_maliyet) || 0), 0)
      );
      const ekMaliyetToplam = round2(eks.reduce((s, e) => s + (Number(e.tutar) || 0), 0));
      const toplamMaliyet = r.islem_tipi === 'ALIS' ? toplamTutar : round2(smmMaliyeti + ekMaliyetToplam);
      const brutKar = r.islem_tipi === 'SATIS' ? round2(toplamTutar - toplamMaliyet) : 0;
      const karMarji = r.islem_tipi === 'SATIS' && toplamTutar > 0 ? round2((brutKar / toplamTutar) * 100) : 0;

      let maliyetDurumu = 'KESIN';
      if (r.islem_tipi === 'SATIS') {
        if (movs.length === 0 && eks.length === 0) maliyetDurumu = 'GIRILMEDI';
        else if (movs.some((m) => m.maliyet_durumu === 'BELIRSIZ' || m.birim_maliyet === null)) maliyetDurumu = 'BELIRSIZ';
        else if (movs.some((m) => m.maliyet_durumu === 'TAHMINI')) maliyetDurumu = 'TAHMINI';
        else if (movs.some((m) => m.maliyet_durumu === 'MANUEL')) maliyetDurumu = 'MANUEL';
      }

      return {
        ...r,
        kalemler,
        smmMaliyeti,
        ekMaliyetToplam,
        toplamMaliyet,
        brutKar,
        karMarji,
        maliyetDurumu,
      };
    });
    res.json({ success: true, data });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/api/faturasiz-islemler', ...stokAuth, async (req, res) => {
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
    const islemNo = n(b.islemNo) || `FTS-${Date.now().toString().slice(-6)}`;

    const stmts = [
      {
        sql: `INSERT INTO faturasiz_islemler (
                id, company_id, islem_tipi, islem_no, tarih, cari_id, taraf_adi, depo_id,
                toplam_tutar, para_birimi, doviz_kuru, belge_durumu, aciklama, iptal
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        args: [
          id, companyId, islemTipi,
          islemNo,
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
        faturaNo: islemNo,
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

router.put('/api/faturasiz-islemler/:id', ...stokAuth, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const id = req.params.id;
    const b = req.body || {};
    const exRs = await client.execute({
      sql: 'SELECT * FROM faturasiz_islemler WHERE id = ? AND company_id = ? AND (iptal IS NULL OR iptal = 0) LIMIT 1',
      args: [id, companyId]
    });
    const ex = exRs.rows[0];
    if (!ex) return res.status(404).json({ success: false, message: 'Faturasız işlem bulunamadı.' });

    const islemTipi = String(b.islemTipi || ex.islem_tipi || 'SATIS').toUpperCase() === 'ALIS' ? 'ALIS' : 'SATIS';
    const tarih = b.tarih || ex.tarih;
    const kalemler = Array.isArray(b.kalemler) ? b.kalemler : [];

    // Hem eski hem yeni tarih için dönem kilidi kontrolü
    await stockCostingService.assertPeriodOpen(companyId, ex.tarih);
    await stockCostingService.assertPeriodOpen(companyId, tarih);

    const toplamTutar = round2(
      kalemler.reduce((s, k) => s + ((Number(k.miktar) || 1) * (Number(k.birimFiyat) || 0)), 0)
    );
    const islemNo = n(b.islemNo) || ex.islem_no;

    const stmts = [
      {
        sql: `UPDATE faturasiz_islemler
              SET islem_tipi = ?, islem_no = ?, tarih = ?, cari_id = ?, taraf_adi = ?, depo_id = ?,
                  toplam_tutar = ?, para_birimi = ?, doviz_kuru = ?, belge_durumu = ?, aciklama = ?,
                  updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND company_id = ?`,
        args: [
          islemTipi, islemNo, tarih, n(b.cariId), n(b.tarafAdi), n(b.depoId),
          toplamTutar, b.paraBirimi || 'TRY', Number(b.dovizKuru) || 1,
          b.belgeDurumu || 'BELGESIZ', n(b.aciklama),
          id, companyId
        ]
      },
      {
        sql: 'DELETE FROM faturasiz_islem_kalemleri WHERE islem_id = ? AND company_id = ?',
        args: [id, companyId]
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

    await stockSyncService.syncInvoiceStockMovements(companyId, {
      faturaId: id,
      faturaTipi: islemTipi === 'ALIS' ? 'alis' : 'satis',
      items: syncItems,
      faturaNo: islemNo,
      faturaTarihi: tarih,
      depoId: b.depoId,
      muhasebeKodu: islemTipi === 'ALIS' ? '153' : undefined,
      paraBirimi: b.paraBirimi || 'TRY',
      dovizKuru: Number(b.dovizKuru) || 1,
      kaynakTipi: 'FATURASIZ',
    });

    res.json({ success: true, id });
  } catch (e) {
    res.status(400).json({ success: false, message: e.message });
  }
});

router.delete('/api/faturasiz-islemler/:id', ...stokAuth, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const exRs = await client.execute({
      sql: 'SELECT id, tarih FROM faturasiz_islemler WHERE id = ? AND company_id = ? AND (iptal IS NULL OR iptal = 0) LIMIT 1',
      args: [req.params.id, companyId]
    });
    const ex = exRs.rows[0];
    if (!ex) return res.status(404).json({ success: false, message: 'Faturasız işlem bulunamadı.' });

    await stockCostingService.assertPeriodOpen(companyId, ex.tarih);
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

// ============================================================
// 10. KÂRLILIK, FIFO PARTİ İZLENEBİLİRLİK VE FIFO STOK DEĞERLEME RAPORLARI
// ============================================================
function normalizeReportDate(d) {
  if (!d) return null;
  const s = String(d).trim();
  const tr = s.match(/^(\d{2})[./-](\d{2})[./-](\d{4})/);
  if (tr) return `${tr[3]}-${tr[2]}-${tr[1]}`;
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return null;
}

function getPeriodKey(dateStr, donemTipi) {
  const d = normalizeReportDate(dateStr) || String(dateStr || '').slice(0, 10);
  if (!d || d.length < 10) return 'Belirsiz';
  if (donemTipi === 'GUNLUK') return d;
  if (donemTipi === 'YILLIK') return d.slice(0, 4);
  if (donemTipi === 'HAFTALIK') {
    const dt = new Date(d + 'T00:00:00Z');
    if (isNaN(dt.getTime())) return d.slice(0, 7);
    const dayNum = dt.getUTCDay() || 7;
    dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((dt - yearStart) / 86400000) + 1) / 7);
    return `${dt.getUTCFullYear()}-H${String(weekNo).padStart(2, '0')}`;
  }
  return d.slice(0, 7); // AYLIK (YYYY-MM)
}

router.get('/api/stok/rapor/karlilik', ...stokAuth, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const {
      startDate,
      endDate,
      kapsam = 'FATURALI', // FATURALI | FATURASIZ | BIRLIKTE
      donemTipi = 'AYLIK', // GUNLUK | HAFTALIK | AYLIK | YILLIK
      depoId,
      urunId,
    } = req.query;

    const normStart = normalizeReportDate(startDate);
    const normEnd = normalizeReportDate(endDate);

    const includeFaturali = kapsam === 'FATURALI' || kapsam === 'BIRLIKTE';
    const includeFaturasiz = kapsam === 'FATURASIZ' || kapsam === 'BIRLIKTE';

    const [sfRs, fiRs, movRs, ekRs] = await Promise.all([
      includeFaturali
        ? client.execute({
            sql: `SELECT id, fatura_no, fatura_tarihi, ad, soyad, tc_vkn, matrah, fatura_tipi
                  FROM satis_faturalari
                  WHERE company_id = ?
                  ORDER BY fatura_tarihi DESC`,
            args: [companyId],
          })
        : Promise.resolve({ rows: [] }),
      includeFaturasiz
        ? client.execute({
            sql: `SELECT id, islem_no, tarih, taraf_adi, toplam_tutar
                  FROM faturasiz_islemler
                  WHERE company_id = ? AND islem_tipi = 'SATIS' AND (iptal IS NULL OR iptal = 0)
                  ORDER BY tarih DESC`,
            args: [companyId],
          })
        : Promise.resolve({ rows: [] }),
      client.execute({
        sql: `SELECT sh.id, sh.bagli_fatura_id, sh.urun_id, sh.depo_id, sh.tip, sh.miktar,
                     sh.birim_fiyat, sh.satis_birim_fiyat, sh.birim_maliyet, sh.maliyet_durumu, sh.kaynak_tipi,
                     u.urun_adi, u.stok_kodu, COALESCE(u.urun_tipi, 'STOK') as urun_tipi, d.ad as depo_adi
              FROM stok_hareketler sh
              LEFT JOIN stok_urunler u ON u.id = sh.urun_id AND u.company_id = sh.company_id
              LEFT JOIN stok_depolar d ON d.id = sh.depo_id AND d.company_id = sh.company_id
              WHERE sh.company_id = ? AND sh.bagli_fatura_id IS NOT NULL AND (sh.iptal IS NULL OR sh.iptal = 0)`,
        args: [companyId],
      }),
      client.execute({
        sql: `SELECT fatura_id, hedef_tipi, maliyet_turu, tutar
              FROM satis_maliyet_kalemleri
              WHERE company_id = ? AND hedef_tipi IN ('SATIS_FATURA', 'FATURASIZ_SATIS')`,
        args: [companyId],
      }),
    ]);

    const movByDoc = new Map();
    for (const m of movRs.rows) {
      const arr = movByDoc.get(m.bagli_fatura_id) || [];
      arr.push(m);
      movByDoc.set(m.bagli_fatura_id, arr);
    }

    const ekByDoc = new Map();
    for (const e of ekRs.rows) {
      const arr = ekByDoc.get(e.fatura_id) || [];
      arr.push(e);
      ekByDoc.set(e.fatura_id, arr);
    }

    const rawDocs = [
      ...sfRs.rows.map((r) => ({
        id: r.id,
        kaynakTipi: 'FATURALI',
        belgeNo: r.fatura_no || '-',
        tarih: r.fatura_tarihi,
        normTarih: normalizeReportDate(r.fatura_tarihi),
        musteriAdi: `${r.ad || ''} ${r.soyad || ''}`.trim() || r.tc_vkn || 'Müşteri',
        tcVkn: r.tc_vkn || '',
        faturaTipi: r.fatura_tipi || 'SATIS',
        docNetSatis: round2(Number(r.matrah) || 0),
      })),
      ...fiRs.rows.map((r) => ({
        id: r.id,
        kaynakTipi: 'FATURASIZ',
        belgeNo: r.islem_no || '-',
        tarih: r.tarih,
        normTarih: normalizeReportDate(r.tarih),
        musteriAdi: r.taraf_adi || 'Operasyonel Müşteri',
        tcVkn: '',
        faturaTipi: 'SATIS',
        docNetSatis: round2(Number(r.toplam_tutar) || 0),
      })),
    ].filter((doc) => {
      if (normStart && (!doc.normTarih || doc.normTarih < normStart)) return false;
      if (normEnd && (!doc.normTarih || doc.normTarih > normEnd)) return false;
      return true;
    });

    const periodMap = new Map();
    const productMap = new Map();
    const customerMap = new Map();
    const warehouseMap = new Map();
    const byDocument = [];

    let totalNetSatis = 0;
    let totalSmm = 0;
    let totalHizmet = 0;
    let totalEk = 0;
    let belirsizSayisi = 0;
    let tahminiSayisi = 0;

    for (const doc of rawDocs) {
      const allDocMovs = movByDoc.get(doc.id) || [];
      const filteredMovs = allDocMovs.filter((m) => {
        if (depoId && m.depo_id !== depoId) return false;
        if (urunId && m.urun_id !== urunId) return false;
        return true;
      });

      if ((depoId || urunId) && filteredMovs.length === 0) continue;

      const eks = (depoId || urunId) ? [] : (ekByDoc.get(doc.id) || []);
      const isIade = doc.faturaTipi === 'IADE';
      const sign = isIade ? -1 : 1;

      // Net satışı filtre varsa satır oranına göre paylaştır
      const allMovGross = allDocMovs.reduce(
        (s, m) => s + (Number(m.miktar) || 0) * (Number(m.satis_birim_fiyat ?? m.birim_fiyat) || 0),
        0
      );
      const filtMovGross = filteredMovs.reduce(
        (s, m) => s + (Number(m.miktar) || 0) * (Number(m.satis_birim_fiyat ?? m.birim_fiyat) || 0),
        0
      );
      let effectiveNetSatis = doc.docNetSatis;
      if ((depoId || urunId) && allDocMovs.length > 0) {
        effectiveNetSatis = allMovGross > 0
          ? round2(doc.docNetSatis * (filtMovGross / allMovGross))
          : round2(doc.docNetSatis * (filteredMovs.length / allDocMovs.length));
      }

      const smm = round2(
        filteredMovs.reduce((s, m) => s + (Number(m.miktar) || 0) * (Number(m.birim_maliyet) || 0), 0)
      );
      let hizmet = 0;
      let ek = 0;
      for (const e of eks) {
        const amt = Number(e.tutar) || 0;
        if (e.maliyet_turu === 'HIZMET_MALIYETI' || e.maliyet_turu === 'TASERON') hizmet += amt;
        else ek += amt;
      }
      hizmet = round2(hizmet);
      ek = round2(ek);
      const toplamMaliyet = round2(smm + hizmet + ek);

      const signedNetSatis = round2(sign * effectiveNetSatis);
      const signedSmm = round2(sign * smm);
      const signedHizmet = round2(sign * hizmet);
      const signedEk = round2(sign * ek);
      const signedToplamMaliyet = round2(sign * toplamMaliyet);
      const brutKar = round2(signedNetSatis - signedToplamMaliyet);
      const karMarji = effectiveNetSatis > 0 ? round2((brutKar / Math.abs(effectiveNetSatis)) * 100) : 0;

      let maliyetDurumu = 'KESIN';
      if (filteredMovs.length === 0 && eks.length === 0) maliyetDurumu = 'GIRILMEDI';
      else if (filteredMovs.some((m) => m.maliyet_durumu === 'BELIRSIZ' || m.birim_maliyet === null)) {
        maliyetDurumu = 'BELIRSIZ';
        belirsizSayisi++;
      } else if (filteredMovs.some((m) => m.maliyet_durumu === 'TAHMINI')) {
        maliyetDurumu = 'TAHMINI';
        tahminiSayisi++;
      } else if (filteredMovs.some((m) => m.maliyet_durumu === 'MANUEL')) {
        maliyetDurumu = 'MANUEL';
      }

      totalNetSatis = round2(totalNetSatis + signedNetSatis);
      totalSmm = round2(totalSmm + signedSmm);
      totalHizmet = round2(totalHizmet + signedHizmet);
      totalEk = round2(totalEk + signedEk);

      byDocument.push({
        id: doc.id,
        kaynakTipi: doc.kaynakTipi,
        belgeNo: doc.belgeNo,
        tarih: doc.tarih,
        musteriAdi: doc.musteriAdi,
        faturaTipi: doc.faturaTipi,
        netSatis: signedNetSatis,
        smmMaliyeti: signedSmm,
        hizmetMaliyeti: signedHizmet,
        ekMaliyetToplam: signedEk,
        toplamMaliyet: signedToplamMaliyet,
        brutKar,
        karMarji,
        maliyetDurumu,
      });

      // Dönem kırılımı
      const pKey = getPeriodKey(doc.tarih, donemTipi);
      const pEntry = periodMap.get(pKey) || {
        period: pKey,
        netSatis: 0,
        smmMaliyeti: 0,
        hizmetVeEkMaliyet: 0,
        toplamMaliyet: 0,
        brutKar: 0,
        adet: 0,
      };
      pEntry.netSatis = round2(pEntry.netSatis + signedNetSatis);
      pEntry.smmMaliyeti = round2(pEntry.smmMaliyeti + signedSmm);
      pEntry.hizmetVeEkMaliyet = round2(pEntry.hizmetVeEkMaliyet + signedHizmet + signedEk);
      pEntry.toplamMaliyet = round2(pEntry.toplamMaliyet + signedToplamMaliyet);
      pEntry.brutKar = round2(pEntry.brutKar + brutKar);
      pEntry.adet += 1;
      periodMap.set(pKey, pEntry);

      // Müşteri kırılımı
      const cKey = doc.tcVkn || doc.musteriAdi || 'Diğer';
      const cEntry = customerMap.get(cKey) || {
        musteriAdi: doc.musteriAdi,
        tcVkn: doc.tcVkn,
        faturaSayisi: 0,
        netSatis: 0,
        toplamMaliyet: 0,
        brutKar: 0,
      };
      cEntry.faturaSayisi += 1;
      cEntry.netSatis = round2(cEntry.netSatis + signedNetSatis);
      cEntry.toplamMaliyet = round2(cEntry.toplamMaliyet + signedToplamMaliyet);
      cEntry.brutKar = round2(cEntry.brutKar + brutKar);
      customerMap.set(cKey, cEntry);

      // Ürün ve Depo kırılımı
      for (const m of filteredMovs) {
        const qty = Number(m.miktar) || 0;
        const lineGross = qty * (Number(m.satis_birim_fiyat ?? m.birim_fiyat) || 0);
        const lineShare = filtMovGross > 0
          ? effectiveNetSatis * (lineGross / filtMovGross)
          : effectiveNetSatis / filteredMovs.length;
        const lineNetRev = round2(sign * lineShare);
        const lineCost = round2(sign * qty * (Number(m.birim_maliyet) || 0));

        const uKey = m.urun_id || 'BILINMEYEN';
        const uEntry = productMap.get(uKey) || {
          urunId: m.urun_id,
          urunAdi: m.urun_adi || 'Ürün',
          stokKodu: m.stok_kodu || '',
          urunTipi: m.urun_tipi || 'STOK',
          miktar: 0,
          netSatis: 0,
          smmMaliyeti: 0,
          brutKar: 0,
        };
        uEntry.miktar = round2(uEntry.miktar + sign * qty);
        uEntry.netSatis = round2(uEntry.netSatis + lineNetRev);
        uEntry.smmMaliyeti = round2(uEntry.smmMaliyeti + lineCost);
        uEntry.brutKar = round2(uEntry.netSatis - uEntry.smmMaliyeti);
        productMap.set(uKey, uEntry);

        const dKey = m.depo_id || 'VARSAYILAN';
        const dEntry = warehouseMap.get(dKey) || {
          depoId: m.depo_id,
          depoAdi: m.depo_adi || 'Varsayılan Depo',
          miktar: 0,
          netSatis: 0,
          smmMaliyeti: 0,
          brutKar: 0,
        };
        dEntry.miktar = round2(dEntry.miktar + sign * qty);
        dEntry.netSatis = round2(dEntry.netSatis + lineNetRev);
        dEntry.smmMaliyeti = round2(dEntry.smmMaliyeti + lineCost);
        dEntry.brutKar = round2(dEntry.netSatis - dEntry.smmMaliyeti);
        warehouseMap.set(dKey, dEntry);
      }
    }

    const toplamMaliyetAll = round2(totalSmm + totalHizmet + totalEk);
    const toplamBrutKar = round2(totalNetSatis - toplamMaliyetAll);
    const toplamKarMarji = totalNetSatis > 0 ? round2((toplamBrutKar / totalNetSatis) * 100) : 0;

    const addMargin = (arr) =>
      arr.map((x) => ({
        ...x,
        karMarji: x.netSatis > 0 ? round2((x.brutKar / x.netSatis) * 100) : 0,
      }));

    res.json({
      success: true,
      data: {
        summary: {
          netSatis: totalNetSatis,
          smmMaliyeti: totalSmm,
          hizmetMaliyeti: totalHizmet,
          ekMaliyetToplam: totalEk,
          toplamMaliyet: toplamMaliyetAll,
          brutKar: toplamBrutKar,
          karMarji: toplamKarMarji,
          islemSayisi: byDocument.length,
          belirsizSayisi,
          tahminiSayisi,
        },
        byPeriod: addMargin(Array.from(periodMap.values()).sort((a, b) => b.period.localeCompare(a.period))),
        byProduct: addMargin(Array.from(productMap.values()).sort((a, b) => b.brutKar - a.brutKar)),
        byCustomer: addMargin(Array.from(customerMap.values()).sort((a, b) => b.brutKar - a.brutKar)),
        byWarehouse: addMargin(Array.from(warehouseMap.values()).sort((a, b) => b.brutKar - a.brutKar)),
        byDocument,
      },
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.get('/api/stok/rapor/fifo-partiler', ...stokAuth, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { urunId, depoId, durum = 'TUMU', kaynak = 'TUMU' } = req.query;

    let sql = `
      SELECT sh.id as giris_hareket_id, sh.urun_id, sh.depo_id, sh.tip, sh.miktar,
             sh.birim_fiyat, sh.birim_maliyet, sh.tarih, sh.referans_no, sh.kaynak_tipi,
             sh.bagli_fatura_id,
             u.urun_adi, u.stok_kodu, COALESCE(u.ana_birim, 'Adet') as birim,
             d.ad as depo_adi,
             af.fatura_no as alis_fatura_no, af.tedarikci_adi,
             fi.islem_no as faturasiz_no, fi.taraf_adi as faturasiz_taraf
      FROM stok_hareketler sh
      JOIN stok_urunler u ON u.id = sh.urun_id AND u.company_id = sh.company_id
      LEFT JOIN stok_depolar d ON d.id = sh.depo_id AND d.company_id = sh.company_id
      LEFT JOIN alis_faturalari af ON af.id = sh.bagli_fatura_id AND af.company_id = sh.company_id
      LEFT JOIN faturasiz_islemler fi ON fi.id = sh.bagli_fatura_id AND fi.company_id = sh.company_id
      WHERE sh.company_id = ?
        AND (sh.iptal IS NULL OR sh.iptal = 0)
        AND COALESCE(u.urun_tipi, 'STOK') = 'STOK'
        AND sh.tip IN ('GIRIS', 'DEVIR', 'TRANSFER_GIRIS', 'SAYIM_GIRIS')
    `;
    const args = [companyId];
    if (urunId) {
      sql += ' AND sh.urun_id = ?';
      args.push(urunId);
    }
    if (depoId) {
      sql += ' AND sh.depo_id = ?';
      args.push(depoId);
    }
    if (kaynak === 'FATURALI') {
      sql += " AND COALESCE(sh.kaynak_tipi, 'FATURA') != 'FATURASIZ'";
    } else if (kaynak === 'FATURASIZ') {
      sql += " AND sh.kaynak_tipi = 'FATURASIZ'";
    }
    sql += ' ORDER BY sh.tarih DESC, sh.rowid DESC';

    const [lotRs, allocRs] = await Promise.all([
      client.execute({ sql, args }),
      client.execute({
        sql: `SELECT t.giris_hareket_id, t.cikis_hareket_id, t.miktar, t.birim_maliyet, t.tutar as toplam_maliyet, t.tahsis_tipi,
                     sh_out.tarih as satis_tarihi, sh_out.kaynak_tipi as satis_kaynak,
                     sf.fatura_no as satis_fatura_no, sf.ad as musteri_ad, sf.soyad as musteri_soyad,
                     fi.islem_no as faturasiz_satis_no, fi.taraf_adi as faturasiz_musteri
              FROM stok_lot_tahsisleri t
              JOIN stok_hareketler sh_out ON sh_out.id = t.cikis_hareket_id AND sh_out.company_id = t.company_id
              LEFT JOIN satis_faturalari sf ON sf.id = sh_out.bagli_fatura_id AND sf.company_id = t.company_id
              LEFT JOIN faturasiz_islemler fi ON fi.id = sh_out.bagli_fatura_id AND fi.company_id = t.company_id
              WHERE t.company_id = ? AND (t.iptal IS NULL OR t.iptal = 0) AND t.giris_hareket_id IS NOT NULL`,
        args: [companyId],
      }),
    ]);

    const allocByLot = new Map();
    for (const a of allocRs.rows) {
      const arr = allocByLot.get(a.giris_hareket_id) || [];
      arr.push({
        cikisHareketId: a.cikis_hareket_id,
        miktar: Number(a.miktar) || 0,
        birimMaliyet: Number(a.birim_maliyet) || 0,
        toplamMaliyet: Number(a.toplam_maliyet) || 0,
        tahsisTipi: a.tahsis_tipi,
        satisTarihi: a.satis_tarihi,
        belgeNo: a.satis_fatura_no || a.faturasiz_satis_no || '-',
        musteriAdi:
          `${a.musteri_ad || ''} ${a.musteri_soyad || ''}`.trim() ||
          a.faturasiz_musteri ||
          '-',
        kaynak: a.satis_kaynak || 'FATURA',
      });
      allocByLot.set(a.giris_hareket_id, arr);
    }

    let acikPartiSayisi = 0;
    let toplamGirisMiktar = 0;
    let toplamKalanMiktar = 0;
    let toplamAcikStokDegeri = 0;

    const lots = [];
    for (const r of lotRs.rows) {
      const tuketimler = allocByLot.get(r.giris_hareket_id) || [];
      const ilkMiktar = Number(r.miktar) || 0;
      const kullanilanMiktar = round2(tuketimler.reduce((s, t) => s + t.miktar, 0));
      const kalanMiktar = Math.max(0, round2(ilkMiktar - kullanilanMiktar));
      const birimMaliyet = Number(r.birim_maliyet ?? r.birim_fiyat) || 0;
      const kalanDeger = round2(kalanMiktar * birimMaliyet);

      if (durum === 'ACIK' && kalanMiktar <= 0.0001) continue;
      if (durum === 'KAPALI' && kalanMiktar > 0.0001) continue;

      if (kalanMiktar > 0.0001) acikPartiSayisi++;
      toplamGirisMiktar = round2(toplamGirisMiktar + ilkMiktar);
      toplamKalanMiktar = round2(toplamKalanMiktar + kalanMiktar);
      toplamAcikStokDegeri = round2(toplamAcikStokDegeri + kalanDeger);

      lots.push({
        girisHareketId: r.giris_hareket_id,
        tarih: r.tarih,
        tip: r.tip,
        kaynakTipi: r.kaynak_tipi || 'FATURA',
        belgeNo: r.alis_fatura_no || r.faturasiz_no || r.referans_no || r.tip,
        tedarikciAdi: r.tedarikci_adi || r.faturasiz_taraf || '-',
        urunId: r.urun_id,
        urunAdi: r.urun_adi,
        stokKodu: r.stok_kodu || '',
        birim: r.birim || 'Adet',
        depoId: r.depo_id,
        depoAdi: r.depo_adi || 'Varsayılan Depo',
        ilkMiktar,
        kullanilanMiktar,
        kalanMiktar,
        birimMaliyet,
        kalanDeger,
        tuketimler,
      });
    }

    res.json({
      success: true,
      data: {
        summary: {
          toplamPartiSayisi: lots.length,
          acikPartiSayisi,
          toplamGirisMiktar,
          toplamKalanMiktar,
          toplamAcikStokDegeri,
        },
        lots,
      },
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.get('/api/stok/rapor/fifo-degerleme', ...stokAuth, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { depoId } = req.query;

    const [urunRs, movRs, allocRs] = await Promise.all([
      client.execute({
        sql: `SELECT u.id, u.stok_kodu, u.urun_adi, COALESCE(sk.ad, 'Genel') as kategori,
                     COALESCE(u.ana_birim, 'Adet') as birim, COALESCE(u.urun_tipi, 'STOK') as urun_tipi
              FROM stok_urunler u
              LEFT JOIN stok_kategoriler sk ON sk.id = u.kategori_id AND sk.company_id = u.company_id
              WHERE u.company_id = ? AND COALESCE(u.urun_tipi, 'STOK') = 'STOK'
              ORDER BY u.urun_adi ASC`,
        args: [companyId],
      }),
      client.execute({
        sql: `SELECT sh.id, sh.urun_id, sh.depo_id, sh.tip, sh.miktar, sh.birim_fiyat, sh.birim_maliyet, sh.tarih,
                     d.ad as depo_adi
              FROM stok_hareketler sh
              LEFT JOIN stok_depolar d ON d.id = sh.depo_id AND d.company_id = sh.company_id
              WHERE sh.company_id = ? AND (sh.iptal IS NULL OR sh.iptal = 0)
                ${depoId ? 'AND sh.depo_id = ?' : ''}
              ORDER BY sh.tarih ASC, sh.rowid ASC`,
        args: [companyId, ...(depoId ? [depoId] : [])],
      }),
      client.execute({
        sql: `SELECT giris_hareket_id, SUM(miktar) as tuketilen
              FROM stok_lot_tahsisleri
              WHERE company_id = ? AND (iptal IS NULL OR iptal = 0) AND giris_hareket_id IS NOT NULL
              GROUP BY giris_hareket_id`,
        args: [companyId],
      }),
    ]);

    const usedByLot = new Map();
    for (const a of allocRs.rows) {
      usedByLot.set(a.giris_hareket_id, Number(a.tuketilen) || 0);
    }

    const inboundSet = new Set(['GIRIS', 'DEVIR', 'TRANSFER_GIRIS', 'SAYIM_GIRIS']);
    const outboundSet = new Set(['CIKIS', 'TRANSFER_CIKIS', 'SAYIM_CIKIS']);

    const prodStats = new Map();
    for (const u of urunRs.rows) {
      prodStats.set(u.id, {
        urunId: u.id,
        stokKodu: u.stok_kodu || '',
        urunAdi: u.urun_adi,
        kategori: u.kategori || 'Genel',
        birim: u.birim || 'Adet',
        mevcutFizikselStok: 0,
        acikPartiMiktari: 0,
        fifoToplamDeger: 0,
        ortFifoBirimMaliyet: 0,
        enEskiPartiTarihi: null,
        enYeniBirimMaliyet: 0,
        acikPartiSayisi: 0,
      });
    }

    const warehouseStats = new Map();

    for (const m of movRs.rows) {
      const ps = prodStats.get(m.urun_id);
      if (!ps) continue;
      const qty = Number(m.miktar) || 0;

      if (inboundSet.has(m.tip)) {
        ps.mevcutFizikselStok = round2(ps.mevcutFizikselStok + qty);
        const used = usedByLot.get(m.id) || 0;
        const rem = Math.max(0, round2(qty - used));
        const unitCost = Number(m.birim_maliyet ?? m.birim_fiyat) || 0;
        ps.enYeniBirimMaliyet = unitCost;

        if (rem > 0.0001) {
          const val = round2(rem * unitCost);
          ps.acikPartiMiktari = round2(ps.acikPartiMiktari + rem);
          ps.fifoToplamDeger = round2(ps.fifoToplamDeger + val);
          ps.acikPartiSayisi += 1;
          if (!ps.enEskiPartiTarihi || (m.tarih && m.tarih < ps.enEskiPartiTarihi)) {
            ps.enEskiPartiTarihi = m.tarih;
          }

          const dKey = m.depo_id || 'VARSAYILAN';
          const ws = warehouseStats.get(dKey) || {
            depoId: m.depo_id,
            depoAdi: m.depo_adi || 'Varsayılan Depo',
            urunSet: new Set(),
            toplamMiktar: 0,
            fifoToplamDeger: 0,
          };
          ws.urunSet.add(m.urun_id);
          ws.toplamMiktar = round2(ws.toplamMiktar + rem);
          ws.fifoToplamDeger = round2(ws.fifoToplamDeger + val);
          warehouseStats.set(dKey, ws);
        }
      } else if (outboundSet.has(m.tip)) {
        ps.mevcutFizikselStok = round2(ps.mevcutFizikselStok - qty);
      }
    }

    let totalFifoValue = 0;
    let totalOpenQty = 0;
    let negativeStockCount = 0;

    const byProduct = [];
    for (const ps of prodStats.values()) {
      if (ps.mevcutFizikselStok < -0.0001) negativeStockCount++;
      ps.ortFifoBirimMaliyet = ps.acikPartiMiktari > 0
        ? Math.round((ps.fifoToplamDeger / ps.acikPartiMiktari) * 10000) / 10000
        : ps.enYeniBirimMaliyet;
      totalFifoValue = round2(totalFifoValue + ps.fifoToplamDeger);
      totalOpenQty = round2(totalOpenQty + ps.acikPartiMiktari);
      if (ps.mevcutFizikselStok !== 0 || ps.acikPartiMiktari > 0) {
        byProduct.push(ps);
      }
    }
    byProduct.sort((a, b) => b.fifoToplamDeger - a.fifoToplamDeger);

    const byWarehouse = Array.from(warehouseStats.values())
      .map((w) => ({
        depoId: w.depoId,
        depoAdi: w.depoAdi,
        urunCesidi: w.urunSet.size,
        toplamMiktar: w.toplamMiktar,
        fifoToplamDeger: w.fifoToplamDeger,
      }))
      .sort((a, b) => b.fifoToplamDeger - a.fifoToplamDeger);

    res.json({
      success: true,
      data: {
        summary: {
          totalFifoValue,
          totalOpenQty,
          productCount: byProduct.length,
          negativeStockCount,
        },
        byProduct,
        byWarehouse,
      },
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ============================================================
// 11. GEÇMİŞ OTOMATİK SATIŞ FATURALARININ STOK & FIFO BAĞLANTISINI TAMAMLAMA
// ============================================================
router.post('/api/stok/otomatik-satis-eslestir', ...stokAuth, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { faturaId } = req.body || {};

    // Henüz stok hareketi olmayan ve gib_uuid'si bulunan satış faturalarını bul
    const invRs = await client.execute({
      sql: `SELECT sf.id, sf.fatura_no, sf.fatura_tarihi, sf.gib_uuid, sf.fatura_tipi,
                   sf.para_birimi, sf.doviz_kuru, sf.aciklama, sf.adres
            FROM satis_faturalari sf
            WHERE sf.company_id = ?
              AND sf.gib_uuid IS NOT NULL AND TRIM(sf.gib_uuid) != ''
              ${faturaId ? 'AND sf.id = ?' : ''}
              AND NOT EXISTS (
                SELECT 1 FROM stok_hareketler sh
                WHERE sh.company_id = sf.company_id
                  AND sh.bagli_fatura_id = sf.id
                  AND (sh.iptal IS NULL OR sh.iptal = 0)
              )
            ORDER BY sf.fatura_tarihi ASC`,
      args: faturaId ? [companyId, faturaId] : [companyId],
    });

    if (invRs.rows.length === 0) {
      return res.json({
        success: true,
        matchedCount: 0,
        totalChecked: 0,
        message: 'Stok bağlantısı eksik otomatik e-Fatura/e-Arşiv satış kaydı bulunmuyor.',
      });
    }

    const setRs = await client.execute({
      sql: `SELECT setting_key, setting_value FROM company_settings
            WHERE company_id = ? AND setting_key IN (
              'elogo_username', 'elogo_password', 'elogo_is_test',
              'uyumsoft_username', 'uyumsoft_password', 'uyumsoft_is_test',
              'gib_username', 'gib_password'
            )`,
      args: [companyId],
    });
    const settings = {};
    for (const r of setRs.rows) settings[r.setting_key] = r.setting_value;

    const { parseUblArchiveOrXmlAsync } = await import('../services/ublParser.js');
    let elogo = null;
    let uyumsoft = null;

    if (settings.elogo_username && settings.elogo_password) {
      const { ElogoClient } = await import('../services/elogoClient.js');
      elogo = new ElogoClient(settings.elogo_username, settings.elogo_password, settings.elogo_is_test === 'true');
    }
    if (settings.uyumsoft_username && settings.uyumsoft_password) {
      const { UyumsoftClient } = await import('../services/uyumsoftClient.js');
      uyumsoft = new UyumsoftClient(settings.uyumsoft_username, settings.uyumsoft_password, settings.uyumsoft_is_test === 'true');
    }

    let matchedCount = 0;
    const providerErrors = new Set();

    try {
      for (const inv of invRs.rows) {
        const uuid = String(inv.gib_uuid || '').trim();
        if (!uuid) continue;

        let ublDoc = null;

        if (elogo) {
          const dRes = await elogo.getDocumentData(uuid);
          if (dRes.success && dRes.data?.document?.binaryData?.Value) {
            ublDoc = await parseUblArchiveOrXmlAsync(dRes.data.document.binaryData.Value, {
              direction: 'outgoing',
              defaultDocNo: inv.fatura_no || '',
              uuid,
            });
          } else if (dRes.message) {
            providerErrors.add(`eLogo: ${dRes.message}`);
          }
        }

        if (!ublDoc && uyumsoft) {
          const dRes = await uyumsoft.getDocumentData(uuid, 1);
          if (dRes.success && dRes.data?.document?.binaryData?.Value) {
            ublDoc = await parseUblArchiveOrXmlAsync(dRes.data.document.binaryData.Value, {
              direction: 'outgoing',
              defaultDocNo: inv.fatura_no || '',
              uuid,
            });
          } else if (dRes.message) {
            providerErrors.add(`Uyumsoft: ${dRes.message}`);
          }
        }

        if (ublDoc && Array.isArray(ublDoc.items) && ublDoc.items.length > 0) {
          await stockSyncService.syncInvoiceStockMovements(companyId, {
            faturaId: inv.id,
            faturaTipi: 'satis',
            isIade: inv.fatura_tipi === 'IADE',
            items: ublDoc.items,
            faturaNo: inv.fatura_no,
            faturaTarihi: inv.fatura_tarihi,
            paraBirimi: inv.para_birimi || ublDoc.paraBirimi || 'TRY',
            dovizKuru: Number(inv.doviz_kuru) || Number(ublDoc.dovizKuru) || 1,
          });

          if ((!inv.adres && ublDoc.customer?.address) || (inv.aciklama && inv.aciklama.startsWith('Otomatik Satış Faturası') && ublDoc.faturaAciklama)) {
            await client.execute({
              sql: `UPDATE satis_faturalari
                    SET adres = COALESCE(adres, ?),
                        aciklama = ?
                    WHERE id = ? AND company_id = ?`,
              args: [
                ublDoc.customer?.address || null,
                ublDoc.faturaAciklama ? `${ublDoc.faturaAciklama} (${inv.fatura_no})` : inv.aciklama,
                inv.id,
                companyId,
              ],
            });
          }

          matchedCount++;
        }
      }
    } finally {
      if (elogo) await elogo.logout().catch(() => {});
    }

    const errList = Array.from(providerErrors);
    let message = `${matchedCount} / ${invRs.rows.length} satış faturasının XML kalemleri çekilerek stok ve FIFO maliyetleriyle eşleştirildi.`;
    if (matchedCount === 0 && errList.length > 0) {
      message = `Entegratörden XML kalemleri çekilemedi (${errList.join(' | ')}). Faturayı düzenleyip kalemi elle seçebilir veya entegratör bakiyesini kontrol edebilirsiniz.`;
    }

    res.json({
      success: matchedCount > 0 || errList.length === 0,
      matchedCount,
      totalChecked: invRs.rows.length,
      providerErrors: errList,
      message,
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

export default router;
