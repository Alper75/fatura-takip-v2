import { client } from '../db.js';
import { v4 as uuidv4 } from 'uuid';
import { telegramBotService } from './telegramBot.js';
import { stockCostingService, round2, round4, round6 } from './stockCostingService.js';

class StockSyncService {
  /**
   * Varsayılan depoyu bul veya oluştur
   */
  async getTargetDepo(companyId, preferredDepoId = null) {
    if (preferredDepoId) {
      const rs = await client.execute({
        sql: 'SELECT id FROM stok_depolar WHERE id = ? AND company_id = ? LIMIT 1',
        args: [preferredDepoId, companyId]
      });
      if (rs.rows.length > 0) return rs.rows[0].id;
    }

    const defRs = await client.execute({
      sql: 'SELECT id FROM stok_depolar WHERE company_id = ? AND varsayilan = 1 LIMIT 1',
      args: [companyId]
    });
    if (defRs.rows.length > 0) return defRs.rows[0].id;

    const firstRs = await client.execute({
      sql: 'SELECT id FROM stok_depolar WHERE company_id = ? ORDER BY id ASC LIMIT 1',
      args: [companyId]
    });
    if (firstRs.rows.length > 0) return firstRs.rows[0].id;

    const newDepoId = uuidv4();
    const depoKod = Number(companyId) === 1 ? 'DEP01' : `DEP01-${companyId}`;
    await client.execute({
      sql: `INSERT INTO stok_depolar (id, kod, ad, varsayilan, aktif, company_id) 
            VALUES (?, ?, 'Merkez Depo', 1, 1, ?)`,
      args: [newDepoId, depoKod, companyId]
    });
    return newDepoId;
  }

  /**
   * Ürünü barkod, stok kodu veya Türkçe büyük/küçük harf duyarlı ada göre eşle, yoksa otomatik oluştur.
   * Ürün kartı bilgisini ({ id, urunTipi, birimCarpani }) birlikte döndürür.
   */
  async matchOrCreateProductInfo(companyId, item) {
    const normTr = (s) =>
      String(s || '')
        .toLocaleLowerCase('tr-TR')
        .replace(/\s+/g, ' ')
        .trim();
    const compactCode = (s) =>
      String(s || '')
        .toLocaleLowerCase('tr-TR')
        .replace(/[\s\-_./]+/g, '')
        .trim();

    const toInfo = (row) => ({
      id: row.id,
      urunTipi: String(row.urun_tipi || 'STOK').toUpperCase(),
      birimCarpani: Number(row.birim_carpani) > 0 ? Number(row.birim_carpani) : 1,
    });

    if (item.urunId && item.urunId !== 'yok' && item.urunId !== '') {
      const rs = await client.execute({
        sql: 'SELECT id, urun_tipi, birim_carpani FROM stok_urunler WHERE id = ? AND company_id = ? LIMIT 1',
        args: [item.urunId, companyId]
      });
      if (rs.rows.length > 0) return toInfo(rs.rows[0]);
    }

    const rawBarcode = String(item.barcode || item.barkod || '').trim();
    const rawCode = String(item.stokKodu || item.stok_kodu || item.code || '').trim();
    const rawName = String(item.name || item.urunAdi || item.urun_adi || item.malHizmetAdi || item.aciklama || item.description || '').trim();

    // Şirketin mevcut ürün kartlarını çekip Türkçe karakter güvenli (İ/i, I/ı, Ü/ü, Ş/ş, Ğ/ğ, Ö/ö, Ç/ç) eşleştir
    if (rawBarcode || rawCode || rawName) {
      const allRs = await client.execute({
        sql: 'SELECT id, stok_kodu, barkod, urun_adi, urun_tipi, birim_carpani, aktif FROM stok_urunler WHERE company_id = ? ORDER BY aktif DESC, rowid ASC',
        args: [companyId]
      });
      const rows = allRs.rows || [];

      const candidateCodes = [rawBarcode, rawCode].filter(Boolean);
      for (const cand of candidateCodes) {
        const cExact = normTr(cand);
        const cComp = compactCode(cand);
        const hit =
          rows.find((r) => (r.barkod && normTr(r.barkod) === cExact) || (r.stok_kodu && normTr(r.stok_kodu) === cExact)) ||
          (cComp.length >= 2
            ? rows.find(
                (r) =>
                  (r.barkod && compactCode(r.barkod) === cComp) ||
                  (r.stok_kodu && compactCode(r.stok_kodu) === cComp) ||
                  (r.urun_adi && compactCode(r.urun_adi) === cComp)
              )
            : null);
        if (hit) return toInfo(hit);
      }

      if (rawName) {
        const nExact = normTr(rawName);
        const nComp = compactCode(rawName);
        const hitByName =
          rows.find(
            (r) =>
              normTr(r.urun_adi) === nExact ||
              (r.barkod && normTr(r.barkod) === nExact) ||
              (r.stok_kodu && normTr(r.stok_kodu) === nExact)
          ) ||
          (nComp.length >= 3
            ? rows.find((r) => compactCode(r.urun_adi) === nComp)
            : null);
        if (hitByName) return toInfo(hitByName);
      }
    }

    const reqTip = String(item.urunTipi || item.urun_tipi || 'STOK').toUpperCase() === 'HIZMET' ? 'HIZMET' : 'STOK';
    if (reqTip === 'HIZMET' && !rawName && !rawBarcode && !rawCode) {
      return null;
    }

    // "Mal/Hizmet" veya boş jenerik açıklama satırlarından anlamsız ürün kartı açılmasını önle
    const genericPlaceholders = new Set(['mal/hizmet', 'satış faturası', 'iade faturası', 'muhtelif işlemler', '']);
    if (!rawBarcode && !rawCode && genericPlaceholders.has(normTr(rawName))) {
      return null;
    }

    const newId = uuidv4();
    const cleanName = rawName || (rawBarcode ? `Ürün (${rawBarcode})` : '') || (rawCode ? `Ürün (${rawCode})` : '') || 'İsimsiz Ürün';
    const autoCode = rawCode || `STK-${companyId}-${Date.now().toString().slice(-6)}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
    const unitPrice = parseFloat(item.price || item.birimFiyat) || 0;

    await client.execute({
      sql: `INSERT INTO stok_urunler (
        id, stok_kodu, barkod, urun_adi, urun_tipi, birim_carpani, ana_birim, minimum_stok, aktif, birim_fiyat, company_id
      ) VALUES (?, ?, ?, ?, ?, 1, 'Adet', ?, 1, ?, ?)`,
      args: [newId, autoCode, rawBarcode || null, cleanName, reqTip, reqTip === 'HIZMET' ? 0 : 5, unitPrice, companyId]
    });

    console.log(`[StockSyncService] Otomatik yeni stok ürünü açıldı: ${cleanName} (${autoCode}, ${reqTip})`);
    return { id: newId, urunTipi: reqTip, birimCarpani: 1 };
  }

  // Geriye dönük uyumluluk için ID döndüren sarmalayıcı
  async matchOrCreateProduct(companyId, item) {
    const info = await this.matchOrCreateProductInfo(companyId, item);
    return info ? info.id : null;
  }

  /**
   * Hesap planı kodunun stok/ticari mal hesabı olup olmadığını kontrol eder (150/151/152/153/157).
   */
  isStockAccount(muhasebeKodu) {
    if (!muhasebeKodu) return false;
    const clean = String(muhasebeKodu).trim();
    return clean.startsWith('15');
  }

  /**
   * Faturaya bağlı tüm stok hareketlerini kontrollü şekilde iptal eder ve etkilenen ürünlerin FIFO'sunu yeniden hesaplar.
   */
  async removeInvoiceStockMovements(companyId, faturaId, { forceClosedPeriod = false } = {}) {
    if (!faturaId) return { removedCount: 0 };

    const exRs = await client.execute({
      sql: `SELECT id, urun_id, tarih FROM stok_hareketler
            WHERE company_id = ? AND bagli_fatura_id = ? AND (iptal IS NULL OR iptal = 0)`,
      args: [companyId, faturaId]
    });

    if (exRs.rows.length === 0) return { removedCount: 0 };

    for (const r of exRs.rows) {
      await stockCostingService.assertPeriodOpen(companyId, r.tarih, forceClosedPeriod);
    }

    const movIds = exRs.rows.map((r) => r.id);
    const affectedProducts = new Map();
    for (const r of exRs.rows) {
      const prev = affectedProducts.get(r.urun_id);
      if (!prev || String(r.tarih) < prev) {
        affectedProducts.set(r.urun_id, String(r.tarih));
      }
    }

    const ph = movIds.map(() => '?').join(',');
    await client.batch([
      // Bu çıkışların tahsislerini ve bu alış partilerinden yapılmış tahsisleri temizle (yeniden hesaplanacak)
      {
        sql: `DELETE FROM stok_lot_tahsisleri WHERE company_id = ? AND (cikis_hareket_id IN (${ph}) OR giris_hareket_id IN (${ph}))`,
        args: [companyId, ...movIds, ...movIds]
      },
      // Hareketleri geçmiş izlenebilirlik için iptal=1 olarak işaretle
      {
        sql: `UPDATE stok_hareketler SET iptal = 1 WHERE company_id = ? AND id IN (${ph})`,
        args: [companyId, ...movIds]
      }
    ], 'write');

    for (const [uId, earliestDate] of affectedProducts.entries()) {
      await stockCostingService.recalculateProductFifo(companyId, uId, {
        fromDate: earliestDate,
        forceClosedPeriod,
      });
    }

    return { removedCount: movIds.length };
  }

  /**
   * Fatura için stok hareketlerini FARK BAZLI (kalem_ref ile) senkronize eder ve FIFO maliyet motorunu çalıştırır.
   * - Değişmeyen satırların ID'si ve MANUEL parti tahsisleri %100 korunur.
   * - HIZMET tipi satırlar stok miktarını değiştirmez.
   * - Dövizli faturalarda birim maliyet TL'ye çevrilerek sabitlenir; ÖTV maliyete eklenir, genel iskonto dağıtılır.
   */
  async syncInvoiceStockMovements(companyId, {
    faturaId,
    faturaTipi,
    isIade = false,
    items,
    faturaNo,
    faturaTarihi,
    depoId,
    muhasebeKodu,
    paraBirimi = 'TRY',
    dovizKuru = 1,
    otvTutari = 0,
    genelIskontoTutari = 0,
    kaynakTipi = 'FATURA',
    forceClosedPeriod = false,
  }) {
    if (!faturaId || !Array.isArray(items) || items.length === 0) {
      await this.removeInvoiceStockMovements(companyId, faturaId, { forceClosedPeriod });
      return { success: true, processedCount: 0, criticalAlerts: [] };
    }

    // Fatura üst verisini (döviz kuru, ÖTV, muhasebe kodu) eksikse DB'den tamamla
    let effMuhasebeKodu = muhasebeKodu;
    let effKur = Number(dovizKuru) > 0 ? Number(dovizKuru) : 1;
    let effPb = paraBirimi || 'TRY';
    let effOtv = Number(otvTutari) || 0;

    if (faturaTipi === 'alis' && (!effMuhasebeKodu || (effKur === 1 && !paraBirimi))) {
      const fRs = await client.execute({
        sql: 'SELECT muhasebe_kodu, para_birimi, doviz_kuru, otv_tutari FROM alis_faturalari WHERE id = ? AND company_id = ? LIMIT 1',
        args: [faturaId, companyId]
      });
      if (fRs.rows.length > 0) {
        const row = fRs.rows[0];
        if (!effMuhasebeKodu) effMuhasebeKodu = row.muhasebe_kodu;
        if (!paraBirimi && row.para_birimi) effPb = row.para_birimi;
        if (Number(dovizKuru) <= 1 && Number(row.doviz_kuru) > 1) effKur = Number(row.doviz_kuru);
        if (!otvTutari && Number(row.otv_tutari) > 0) effOtv = Number(row.otv_tutari);
      }
    } else if (faturaTipi === 'satis' && effKur === 1 && !paraBirimi) {
      const fRs = await client.execute({
        sql: 'SELECT para_birimi, doviz_kuru FROM satis_faturalari WHERE id = ? AND company_id = ? LIMIT 1',
        args: [faturaId, companyId]
      });
      if (fRs.rows.length > 0) {
        const row = fRs.rows[0];
        if (row.para_birimi) effPb = row.para_birimi;
        if (Number(row.doviz_kuru) > 1) effKur = Number(row.doviz_kuru);
      }
    }

    // Alış faturalarında parti oluşma kuralı:
    // Muhasebe kodu 15x (150/153 vb.) VEYA satırda açıkça mevcut bir STOK ürünü (urunId) seçilmiş olmalı.
    // 770/760 gider faturalarında açık stok ürünü seçilmemişse stoğa girmez.
    if (faturaTipi === 'alis' && !this.isStockAccount(effMuhasebeKodu)) {
      const hasExplicitStockSelection = items.some((it) => it.urunId && it.urunId !== 'yok' && it.urunId !== '' && it.forceStock === true);
      if (!hasExplicitStockSelection) {
        await this.removeInvoiceStockMovements(companyId, faturaId, { forceClosedPeriod });
        return { success: true, processedCount: 0, criticalAlerts: [] };
      }
    }

    const dateStr = faturaTarihi || new Date().toISOString();
    await stockCostingService.assertPeriodOpen(companyId, dateStr, forceClosedPeriod);

    const tip = faturaTipi === 'satis'
      ? (isIade ? 'GIRIS' : 'CIKIS')
      : (isIade ? 'CIKIS' : 'GIRIS');
    const desc = faturaTipi === 'satis'
      ? `${isIade ? 'Satış İade' : 'Satış'} Faturası (${faturaNo || ''}) - Otomatik Stok ${tip === 'GIRIS' ? 'Girişi' : 'Çıkışı'}`
      : `${isIade ? 'Alış İade' : 'Alış'} Faturası (${faturaNo || ''}) - Otomatik Stok ${tip === 'GIRIS' ? 'Girişi' : 'Çıkışı'}`;

    const defaultDepoId = await this.getTargetDepo(companyId, depoId);

    // 1) Kalemleri ürün kartlarıyla eşleştir ve HIZMET satırlarını ayıkla
    const preparedLines = [];
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (String(item.urunTipi || item.urun_tipi || '').toUpperCase() === 'HIZMET') {
        continue; // Hizmet satırları stoğu değiştirmez
      }
      const pInfo = await this.matchOrCreateProductInfo(companyId, item);
      if (!pInfo || pInfo.urunTipi === 'HIZMET') {
        continue;
      }

      const rawQty = Math.abs(parseFloat(item.qty ?? item.miktar ?? item.quantity) || 1);
      const mult = Number(item.birimCarpani) > 0 ? Number(item.birimCarpani) : pInfo.birimCarpani;
      const miktar = round6(rawQty * mult);
      if (miktar <= 0) continue;

      const rawUnitPrice = parseFloat(item.price ?? item.birimFiyat) || 0;
      const lineDiscount = parseFloat(item.iskontoTutari ?? item.discountAmount) || 0;
      const netLineOriginalCurrency = Math.max(0, rawQty * rawUnitPrice - lineDiscount);

      const lineDepoId = item.depoId ? await this.getTargetDepo(companyId, item.depoId) : defaultDepoId;

      preparedLines.push({
        idx,
        rawItem: item,
        urunId: pInfo.id,
        depoId: lineDepoId,
        miktar,
        netLineOriginalCurrency,
      });
    }

    if (preparedLines.length === 0) {
      await this.removeInvoiceStockMovements(companyId, faturaId, { forceClosedPeriod });
      return { success: true, processedCount: 0, criticalAlerts: [] };
    }

    // Fatura altı genel iskonto ve maliyete giren ÖTV'yi satırlara tutar oranında dağıt
    const sumLinesOriginal = preparedLines.reduce((s, l) => s + l.netLineOriginalCurrency, 0);
    const totalDiscountOriginal = Math.max(0, Number(genelIskontoTutari) || 0);
    // ÖTV TL cinsinden gelebilir veya fatura para biriminde olabilir; fatura TL ise doğrudan, dövizliyse kurla uyumlu
    const totalOtvTry = faturaTipi === 'alis' ? Math.max(0, effOtv) : 0;

    for (const line of preparedLines) {
      const ratio = sumLinesOriginal > 0 ? line.netLineOriginalCurrency / sumLinesOriginal : 1 / preparedLines.length;
      const afterHeaderDiscOrig = Math.max(0, line.netLineOriginalCurrency - totalDiscountOriginal * ratio);
      const lineNetTry = afterHeaderDiscOrig * effKur + totalOtvTry * ratio;
      line.unitTry = line.miktar > 0 ? round4(lineNetTry / line.miktar) : 0;
      line.totalTry = round2(lineNetTry);
    }

    // 2) Mevcut aktif fatura stok hareketlerini çek ve kalem_ref / id / urun_id ile eşleştir
    const exMovRs = await client.execute({
      sql: `SELECT * FROM stok_hareketler
            WHERE company_id = ? AND bagli_fatura_id = ? AND (iptal IS NULL OR iptal = 0)
            ORDER BY rowid ASC, id ASC`,
      args: [companyId, faturaId]
    });
    const existingMovs = [...exMovRs.rows];
    const usedExistingIds = new Set();

    const batchStmts = [];
    const affectedProducts = new Map();
    const recordAffected = (uId, dStr) => {
      if (!uId) return;
      const prev = affectedProducts.get(uId);
      if (!prev || String(dStr) < prev) affectedProducts.set(uId, String(dStr));
    };

    for (const line of preparedLines) {
      const explicitId = line.rawItem.hareketId || line.rawItem.id;
      const explicitRef = line.rawItem.kalemRef || line.rawItem.kalem_ref;

      // Eşleşme önceliği: 1) hareket id, 2) kalem_ref, 3) aynı urun_id'li boşta mevcut satır
      let matched = null;
      if (explicitId) {
        matched = existingMovs.find((m) => m.id === explicitId && !usedExistingIds.has(m.id));
      }
      if (!matched && explicitRef) {
        matched = existingMovs.find((m) => m.kalem_ref === explicitRef && !usedExistingIds.has(m.id));
      }
      if (!matched) {
        matched = existingMovs.find((m) => m.urun_id === line.urunId && !usedExistingIds.has(m.id));
      }

      const kalemRef = explicitRef || (matched?.kalem_ref) || `${faturaId}:L${line.idx + 1}`;
      const isInbound = tip === 'GIRIS';

      if (matched) {
        usedExistingIds.add(matched.id);
        recordAffected(matched.urun_id, matched.tarih);
        recordAffected(line.urunId, dateStr);

        const productChanged = matched.urun_id !== line.urunId;
        const qtyChanged = Math.abs((Number(matched.miktar) || 0) - line.miktar) > 0.000001;
        const tipChanged = matched.tip !== tip;
        const depoChanged = matched.depo_id !== line.depoId;

        // Eğer ürün, miktar, yön veya depo değiştiyse bu harekete ait eski tahsisler geçersizdir -> silinsin ki FIFO güncellesin.
        // Değişmediyse MANUEL parti seçimi %100 korunur!
        if (productChanged || qtyChanged || tipChanged || depoChanged) {
          batchStmts.push({
            sql: 'DELETE FROM stok_lot_tahsisleri WHERE company_id = ? AND (cikis_hareket_id = ? OR giris_hareket_id = ?)',
            args: [companyId, matched.id, matched.id]
          });
        }

        if (isInbound) {
          const isSalesReturn = faturaTipi === 'satis' && isIade;
          const nextBirimMaliyet = isSalesReturn ? matched.birim_maliyet : line.unitTry;
          const nextSatisFiyat = isSalesReturn ? line.unitTry : null;

          batchStmts.push({
            sql: `UPDATE stok_hareketler
                  SET urun_id = ?, depo_id = ?, tip = ?, miktar = ?, birim_fiyat = ?, tutar = ?,
                      tarih = ?, aciklama = ?, referans_no = ?, kalem_ref = ?,
                      birim_maliyet = ?, satis_birim_fiyat = ?, kaynak_tipi = ?,
                      para_birimi = ?, doviz_kuru = ?
                  WHERE id = ? AND company_id = ?`,
            args: [
              line.urunId, line.depoId, tip, line.miktar, line.unitTry, line.totalTry,
              dateStr, desc, faturaNo || null, kalemRef,
              nextBirimMaliyet, nextSatisFiyat, kaynakTipi,
              effPb, effKur,
              matched.id, companyId
            ]
          });
        } else {
          // Çıkış (Satış veya Alış İadesi): satis_birim_fiyat ayrı tutulur; birim_maliyet FIFO motoru tarafından hesaplanır!
          batchStmts.push({
            sql: `UPDATE stok_hareketler
                  SET urun_id = ?, depo_id = ?, tip = ?, miktar = ?, birim_fiyat = ?, tutar = ?,
                      tarih = ?, aciklama = ?, referans_no = ?, kalem_ref = ?,
                      satis_birim_fiyat = ?, kaynak_tipi = ?,
                      para_birimi = ?, doviz_kuru = ?
                  WHERE id = ? AND company_id = ?`,
            args: [
              line.urunId, line.depoId, tip, line.miktar, line.unitTry, line.totalTry,
              dateStr, desc, faturaNo || null, kalemRef,
              faturaTipi === 'satis' ? line.unitTry : null, kaynakTipi,
              effPb, effKur,
              matched.id, companyId
            ]
          });
        }
      } else {
        // Yeni satır ekle
        const newMovId = uuidv4();
        const isInbound = tip === 'GIRIS';
        const isSalesReturn = faturaTipi === 'satis' && isIade;

        recordAffected(line.urunId, dateStr);

        batchStmts.push({
          sql: `INSERT INTO stok_hareketler (
                  id, urun_id, depo_id, tip, miktar, birim_fiyat, tutar, tarih, aciklama,
                  referans_no, bagli_fatura_id, kalem_ref, birim_maliyet, satis_birim_fiyat,
                  maliyet_durumu, kaynak_tipi, para_birimi, doviz_kuru, iptal, company_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          args: [
            newMovId,
            line.urunId,
            line.depoId,
            tip,
            line.miktar,
            line.unitTry,
            line.totalTry,
            dateStr,
            desc,
            faturaNo || null,
            faturaId,
            kalemRef,
            isInbound && !isSalesReturn ? line.unitTry : null,
            !isInbound && faturaTipi === 'satis' ? line.unitTry : (isSalesReturn ? line.unitTry : null),
            'KESIN',
            kaynakTipi,
            effPb,
            effKur,
            companyId
          ]
        });
      }
    }

    // 3) Faturadan silinmiş olan eski satırları iptal et ve tahsislerini temizle
    for (const oldMov of existingMovs) {
      if (usedExistingIds.has(oldMov.id)) continue;
      recordAffected(oldMov.urun_id, oldMov.tarih);
      batchStmts.push(
        {
          sql: 'DELETE FROM stok_lot_tahsisleri WHERE company_id = ? AND (cikis_hareket_id = ? OR giris_hareket_id = ?)',
          args: [companyId, oldMov.id, oldMov.id]
        },
        {
          sql: 'UPDATE stok_hareketler SET iptal = 1 WHERE id = ? AND company_id = ?',
          args: [oldMov.id, companyId]
        }
      );
    }

    if (batchStmts.length > 0) {
      await client.batch(batchStmts, 'write');
    }

    // 4) Etkilenen her ürün için FIFO maliyet motorunu çalıştır
    const fifoSummaries = [];
    for (const [uId, earliestDate] of affectedProducts.entries()) {
      const fifoRes = await stockCostingService.recalculateProductFifo(companyId, uId, {
        fromDate: earliestDate,
        forceClosedPeriod,
      });
      fifoSummaries.push(fifoRes);
    }

    // 5) Kritik stok seviyesi kontrolleri
    const criticalAlerts = [];
    for (const uId of affectedProducts.keys()) {
      const alert = await this._checkProductCriticalThreshold(companyId, uId, faturaNo, faturaTipi);
      if (alert) criticalAlerts.push(alert);
    }

    return {
      success: true,
      processedCount: preparedLines.length,
      fifoSummaries,
      criticalAlerts
    };
  }

  async _checkProductCriticalThreshold(companyId, urunId, faturaNo, faturaTipi) {
    try {
      const pRs = await client.execute({
        sql: 'SELECT id, stok_kodu, urun_adi, urun_tipi, ana_birim, minimum_stok FROM stok_urunler WHERE id = ? AND company_id = ?',
        args: [urunId, companyId]
      });
      if (pRs.rows.length === 0) return null;
      const product = pRs.rows[0];
      if (String(product.urun_tipi || 'STOK').toUpperCase() === 'HIZMET') return null;
      const minStock = parseFloat(product.minimum_stok) || 0;

      const bRs = await client.execute({
        sql: `SELECT COALESCE(SUM(
                CASE WHEN tip IN ('GIRIS', 'DEVIR', 'TRANSFER_GIRIS', 'SAYIM_GIRIS') THEN miktar 
                     ELSE -miktar END
              ), 0) as mevcut
              FROM stok_hareketler 
              WHERE urun_id = ? AND company_id = ? AND (iptal IS NULL OR iptal = 0)`,
        args: [urunId, companyId]
      });

      const currentStock = parseFloat(bRs.rows[0]?.mevcut || 0);

      if (currentStock <= minStock) {
        const alertId = 'su_' + Date.now().toString() + Math.random().toString(36).substr(2, 4);
        await client.execute({
          sql: `INSERT INTO stok_uyarilar (id, company_id, urun_id, mevcut_stok, minimum_stok, tetikleyen_fatura_no, olusturma_tarihi)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [alertId, companyId, urunId, currentStock, minStock, faturaNo || null, new Date().toISOString()]
        }).catch(err => console.warn('Kritik stok uyarısı kaydetme hatası:', err.message));

        if (faturaTipi === 'satis') {
          await this._sendCriticalStockTelegramAlert(companyId, product, currentStock, minStock, faturaNo);
        }

        return {
          urunId: product.id,
          urunAdi: product.urun_adi,
          stokKodu: product.stok_kodu,
          mevcutStok: currentStock,
          minimumStok: minStock,
          birim: product.ana_birim || 'Adet'
        };
      }
    } catch (e) {
      console.warn('[StockSyncService] Kritik stok kontrol hatası:', e.message);
    }
    return null;
  }

  async _sendCriticalStockTelegramAlert(companyId, product, currentStock, minStock, faturaNo) {
    try {
      if (!telegramBotService.isRunning || Number(telegramBotService.companyId) !== Number(companyId)) {
        return;
      }
      const compRs = await client.execute({
        sql: 'SELECT name FROM companies WHERE id = ?',
        args: [companyId]
      });
      const compName = compRs.rows[0]?.name || 'Şirketiniz';

      const unit = product.ana_birim || 'Adet';
      const statusIcon = currentStock <= 0 ? '🔴 TÜKENDİ' : '⚠️ KRİTİK SEVİYE';

      const msg = `🚨 *KRİTİK STOK UYARISI!*\n` +
        `🏢 *Firma:* ${compName}\n` +
        `📦 *Ürün:* *${product.urun_adi}* (\`${product.stok_kodu}\`)\n` +
        `📊 *Durum:* ${statusIcon}\n` +
        `🔻 *Kalan Stok:* *${currentStock} ${unit}*\n` +
        `🛑 *Asgari Eşik (Minimum):* ${minStock} ${unit}\n` +
        `📄 *Tetikleyen Belge:* ${faturaNo ? `Fatura \`${faturaNo}\`` : 'Stok Çıkışı'}\n\n` +
        `⚡ _Tedarikçiye yeni sipariş oluşturulması tavsiye edilir._`;

      await telegramBotService.broadcast(msg);
    } catch (e) {
      console.warn('[StockSyncService] Telegram kritik stok bildirim hatası:', e.message);
    }
  }

  async getCriticalProducts(companyId) {
    const pRs = await client.execute({
      sql: `SELECT id, stok_kodu as stokKodu, barkod, urun_adi as urunAdi, urun_tipi as urunTipi,
                   ana_birim as anaBirim, minimum_stok as minimumStok, birim_fiyat as birimFiyat
            FROM stok_urunler 
            WHERE company_id = ? AND aktif = 1 AND COALESCE(urun_tipi, 'STOK') != 'HIZMET'`,
      args: [companyId]
    });

    const products = pRs.rows;
    if (products.length === 0) return [];

    const hRs = await client.execute({
      sql: `SELECT urun_id, 
                   SUM(CASE WHEN tip IN ('GIRIS', 'DEVIR', 'TRANSFER_GIRIS', 'SAYIM_GIRIS') THEN miktar ELSE -miktar END) as bakiye
            FROM stok_hareketler 
            WHERE company_id = ? AND (iptal IS NULL OR iptal = 0)
            GROUP BY urun_id`,
      args: [companyId]
    });

    const balanceMap = new Map();
    for (const h of hRs.rows) {
      balanceMap.set(h.urun_id, parseFloat(h.bakiye) || 0);
    }

    const criticalList = [];
    for (const p of products) {
      const minStock = parseFloat(p.minimumStok) || 0;
      const currentStock = balanceMap.get(p.id) || 0;

      if (currentStock <= minStock) {
        criticalList.push({
          id: p.id,
          stokKodu: p.stokKodu,
          kod: p.stokKodu,
          barkod: p.barkod,
          urunAdi: p.urunAdi,
          ad: p.urunAdi,
          anaBirim: p.anaBirim || 'Adet',
          birim: p.anaBirim || 'Adet',
          minimumStok: minStock,
          mevcutStok: currentStock,
          fark: Math.max(0, minStock - currentStock),
          birimFiyat: parseFloat(p.birimFiyat) || 0,
          durum: currentStock <= 0 ? 'tukenmis' : 'kritik'
        });
      }
    }

    return criticalList.sort((a, b) => a.mevcutStok - b.mevcutStok);
  }
}

export const stockSyncService = new StockSyncService();
