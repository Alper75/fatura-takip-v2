import path from 'path';
import fs from 'fs';
import xlsx from 'xlsx';
import AdmZip from 'adm-zip';
import { v4 as uuidv4 } from 'uuid';
import { client } from '../db.js';
import { ElogoClient } from '../services/elogoClient.js';
import { UyumsoftClient } from '../services/uyumsoftClient.js';
import { autoInvoiceFetcher } from '../services/autoInvoiceFetcher.js';
import { stockSyncService } from '../services/stockSyncService.js';
import { parseUblArchiveOrXmlAsync } from '../services/ublParser.js';
import { saveBase64File, saveBufferFile, saveTextFile, getTextFileIfExists } from '../services/fileStorage.js';
import { uploadsDir, xmlParser, n } from '../utils/shared.js';

const USE_TEST_MODE = false;

export async function markLucaTransferred(req, res) {
  const { items } = req.body; // Array of { id, type: 'ALIS'|'SATIS'|'BANKA', transferredAt: string | null }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ success: false, message: 'Güncellenecek kayıt listesi boş.' });
  }

  try {
    let updatedCount = 0;
    for (const item of items) {
      if (!item || !item.id) continue;
      const tType = String(item.type || '').toUpperCase();
      const table = tType === 'SATIS'
        ? 'satis_faturalari'
        : tType === 'BANKA'
          ? 'cari_hareketler'
          : 'alis_faturalari';
      const val = item.transferredAt || null;

      await client.execute({
        sql: `UPDATE ${table} SET luca_transferred_at = ? WHERE id = ? AND company_id = ?`,
        args: [val, item.id, req.user.companyId]
      });
      updatedCount++;
    }
    res.json({ success: true, updatedCount });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
}

export async function getFaturaOdemeler(req, res) {
  try {
    const faturaId = req.params.id;
    const rs = await client.execute({
      sql: `SELECT id, fatura_id, fatura_tipi, tarih, tutar, banka_id, aciklama, dekont_dosya, dekont_dosya_adi, created_at 
            FROM fatura_tahsilatlar 
            WHERE fatura_id = ? AND company_id = ? 
            ORDER BY tarih DESC, created_at DESC`,
      args: [faturaId, req.user.companyId]
    });
    res.json({ success: true, data: rs.rows });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
}

export async function addFaturaOdeme(req, res) {
  const faturaId = req.params.id;
  const { tutar, tarih, bankaId, aciklama, faturaTipi, dekontDosya, dekontDosyaAdi } = req.body;
  const paymentAmount = parseFloat(tutar);

  if (!paymentAmount || paymentAmount <= 0) {
    return res.status(400).json({ success: false, message: 'Geçerli bir ödeme tutarı giriniz.' });
  }

  const paymentDate = tarih || new Date().toISOString().split('T')[0];
  const type = faturaTipi === 'alis' ? 'alis' : 'satis';
  const table = type === 'satis' ? 'satis_faturalari' : 'alis_faturalari';
  const paymentId = 'ft_' + Date.now().toString() + Math.random().toString(36).substr(2, 4);

  try {
    const fRs = await client.execute({
      sql: `SELECT * FROM ${table} WHERE id = ? AND company_id = ?`,
      args: [faturaId, req.user.companyId]
    });
    if (fRs.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Fatura bulunamadı.' });
    }
    const fatura = fRs.rows[0];
    const totalInvoiceAmount = parseFloat(fatura.alinan_ucret || fatura.toplam_tutar || 0);

    const sumRs = await client.execute({
      sql: `SELECT COALESCE(SUM(tutar), 0) as total_odenen FROM fatura_tahsilatlar WHERE fatura_id = ? AND company_id = ?`,
      args: [faturaId, req.user.companyId]
    });
    const prevOdenen = parseFloat(sumRs.rows[0]?.total_odenen || 0);
    const totalOdenen = Math.round((prevOdenen + paymentAmount) * 100) / 100;
    const kalanTutar = Math.max(0, Math.round((totalInvoiceAmount - totalOdenen) * 100) / 100);

    let yeniDurum = 'odenmedi';
    if (kalanTutar <= 0.005) {
      yeniDurum = 'odendi';
    } else if (totalOdenen > 0) {
      yeniDurum = 'kismi_odendi';
    }

    let chId = null;
    const cariId = fatura.cari_id;
    const cleanBankaId = bankaId && bankaId !== 'nakit' ? bankaId : null;
    const chTuru = type === 'satis' ? 'tahsilat' : 'odeme';
    const savedDekont = dekontDosya ? saveBase64File(dekontDosya, dekontDosyaAdi || 'dekont.pdf', 'dekontlar') : null;

    const batchStmts = [];
    if (cariId || cleanBankaId) {
      chId = 'ch_' + Date.now().toString() + Math.random().toString(36).substr(2, 4);
      const cariDesc = aciklama || `${fatura.fatura_no || ''} nolu faturaya istinaden ${type === 'satis' ? 'kısmi tahsilat' : 'kısmi ödeme'}`;
      batchStmts.push({
        sql: `INSERT INTO cari_hareketler (id, company_id, cari_id, tarih, islem_turu, tutar, aciklama, bagli_fatura_id, banka_id, olusturma_tarihi)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [chId, req.user.companyId, cariId || 'sistem', paymentDate, chTuru, paymentAmount, cariDesc, faturaId, cleanBankaId, new Date().toISOString().split('T')[0]]
      });

      if (cleanBankaId) {
        const delta = type === 'satis' ? paymentAmount : -paymentAmount;
        batchStmts.push({
          sql: 'UPDATE banka_hesaplari SET guncel_bakiye = COALESCE(guncel_bakiye, 0) + ? WHERE id = ? AND company_id = ?',
          args: [delta, cleanBankaId, req.user.companyId]
        });
      }
    }

    batchStmts.push({
      sql: `INSERT INTO fatura_tahsilatlar (id, company_id, fatura_id, fatura_tipi, tarih, tutar, banka_id, aciklama, dekont_dosya, dekont_dosya_adi, cari_hareket_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [paymentId, req.user.companyId, faturaId, type, paymentDate, paymentAmount, cleanBankaId, aciklama || null, savedDekont, dekontDosyaAdi || null, chId]
    });

    batchStmts.push({
      sql: `UPDATE ${table} SET odenen_tutar = ?, kalan_tutar = ?, odeme_durumu = ?, odeme_tarihi = ? WHERE id = ? AND company_id = ?`,
      args: [totalOdenen, kalanTutar, yeniDurum, paymentDate, faturaId, req.user.companyId]
    });

    await client.batch(batchStmts, 'write');

    res.json({
      success: true,
      message: 'Ödeme başarıyla kaydedildi.',
      odenenTutar: totalOdenen,
      kalanTutar,
      odemeDurumu: yeniDurum,
      paymentId
    });
  } catch (e) {
    console.error('Ödeme ekleme hatası:', e);
    res.status(500).json({ success: false, message: e.message });
  }
}

export async function deleteFaturaOdeme(req, res) {
  const { faturaId, paymentId } = req.params;
  try {
    const pRs = await client.execute({
      sql: `SELECT * FROM fatura_tahsilatlar WHERE id = ? AND fatura_id = ? AND company_id = ?`,
      args: [paymentId, faturaId, req.user.companyId]
    });
    if (pRs.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Ödeme kaydı bulunamadı.' });
    }
    const payment = pRs.rows[0];
    const type = payment.fatura_tipi;
    const table = type === 'satis' ? 'satis_faturalari' : 'alis_faturalari';

    const fRs = await client.execute({
      sql: `SELECT * FROM ${table} WHERE id = ? AND company_id = ?`,
      args: [faturaId, req.user.companyId]
    });
    const fatura = fRs.rows[0];
    const totalInvoiceAmount = parseFloat(fatura?.alinan_ucret || fatura?.toplam_tutar || 0);

    const sumRs = await client.execute({
      sql: `SELECT COALESCE(SUM(tutar), 0) as total_odenen FROM fatura_tahsilatlar WHERE fatura_id = ? AND company_id = ? AND id != ?`,
      args: [faturaId, req.user.companyId, paymentId]
    });
    const totalOdenen = parseFloat(sumRs.rows[0]?.total_odenen || 0);
    const kalanTutar = Math.max(0, Math.round((totalInvoiceAmount - totalOdenen) * 100) / 100);

    let yeniDurum = 'odenmedi';
    if (kalanTutar <= 0.005 && totalOdenen > 0) {
      yeniDurum = 'odendi';
    } else if (totalOdenen > 0) {
      yeniDurum = 'kismi_odendi';
    }

    const batchStmts = [];
    if (payment.cari_hareket_id) {
      batchStmts.push({
        sql: `DELETE FROM cari_hareketler WHERE id = ? AND company_id = ?`,
        args: [payment.cari_hareket_id, req.user.companyId]
      });
    }
    if (payment.banka_id && payment.banka_id !== 'nakit') {
      const payAmt = parseFloat(payment.tutar) || 0;
      const reverseDelta = type === 'satis' ? -payAmt : payAmt;
      batchStmts.push({
        sql: 'UPDATE banka_hesaplari SET guncel_bakiye = COALESCE(guncel_bakiye, 0) + ? WHERE id = ? AND company_id = ?',
        args: [reverseDelta, payment.banka_id, req.user.companyId]
      });
    }

    batchStmts.push({
      sql: `DELETE FROM fatura_tahsilatlar WHERE id = ? AND company_id = ?`,
      args: [paymentId, req.user.companyId]
    });

    batchStmts.push({
      sql: `UPDATE ${table} SET odenen_tutar = ?, kalan_tutar = ?, odeme_durumu = ? WHERE id = ? AND company_id = ?`,
      args: [totalOdenen, kalanTutar, yeniDurum, faturaId, req.user.companyId]
    });

    await client.batch(batchStmts, 'write');

    res.json({
      success: true,
      message: 'Ödeme kaydı silindi.',
      odenenTutar: totalOdenen,
      kalanTutar,
      odemeDurumu: yeniDurum
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
}

export async function importSatis(req, res) {
  const invoice = req.body;
  if (!invoice || !invoice.faturaNo) {
    return res.status(400).json({ success: false, message: 'Geçersiz belge verisi.' });
  }

  try {
    const {
      faturaNo, senderName, senderVkn, issueDate, payableAmount, currencyCode,
      paraBirimi, dovizKuru, dovizTutari, faturaTipi, isIade,
      uuid, matrah, kdvOrani, kdvTutari, kdv1, kdv10, kdv20,
      oivTutari, otvTutari, konaklamaVergisi, vergiDetayJson,
      faturaAciklama, stopajOrani, stopajTutari, tevkifatOrani, tevkifatTutari,
      muhasebeKodu, cariId
    } = invoice;
    const islemTarihi = issueDate ? String(issueDate).split('T')[0] : new Date().toISOString().split('T')[0];

    if (await autoInvoiceFetcher._isInvoiceExists(req.user.companyId, uuid, faturaNo, 'satis', senderVkn)) {
      return res.status(400).json({ success: false, message: 'Bu belge zaten satış listesine kaydedilmiş.' });
    }

    let finalCariId = cariId || null;
    if (!finalCariId && senderVkn && senderVkn !== '-') {
      const matchedCari = await client.execute({
        sql: 'SELECT id FROM cariler WHERE company_id = ? AND vkn_tckn = ? LIMIT 1',
        args: [req.user.companyId, senderVkn]
      });
      if (matchedCari.rows?.length > 0) {
        finalCariId = matchedCari.rows[0].id;
      } else {
        finalCariId = uuidv4();
        await client.execute({
          sql: `INSERT INTO cariler (id, unvan, vkn_tckn, tip, olusturma_tarihi, company_id)
                VALUES (?, ?, ?, 'musteri', ?, ?)`,
          args: [finalCariId, senderName || 'Müşteri', senderVkn, new Date().toISOString().split('T')[0], req.user.companyId]
        }).catch(() => { });
      }
    }

    // Otomatik olarak PDF'i eLogo veya Uyumsoft'tan çekip kaydet
    let pdfDosyaBase64 = null;
    let pdfDosyaAdi = null;
    try {
      const settingsRes = await client.execute({
        sql: 'SELECT setting_key, setting_value FROM company_settings WHERE company_id = ?',
        args: [req.user.companyId]
      });
      const settings = settingsRes.rows.reduce((acc, row) => ({ ...acc, [row.setting_key]: row.setting_value }), {});

      if (uuid && settings.elogo_username && settings.elogo_password) {
        const elogo = new ElogoClient(settings.elogo_username, settings.elogo_password, settings.elogo_is_test === 'true');
        const docDataRes = await elogo.getDocumentPdf(uuid).finally(() => elogo.logout().catch(() => { }));
        if (docDataRes.success && docDataRes.data?.document?.binaryData?.Value) {
          const base64Data = docDataRes.data.document.binaryData.Value;
          const buffer = Buffer.from(base64Data, 'base64');
          pdfDosyaAdi = `${uuid}.pdf`;
          if (buffer[0] === 0x50 && buffer[1] === 0x4B) {
            const zip = new AdmZip(buffer);
            const pdfEntry = zip.getEntries().find(e => e.entryName.toLowerCase().endsWith('.pdf'));
            if (pdfEntry) pdfDosyaBase64 = saveBufferFile(pdfEntry.getData(), pdfDosyaAdi, 'faturalar');
          } else {
            pdfDosyaBase64 = saveBufferFile(buffer, pdfDosyaAdi, 'faturalar');
          }
        }
      }

      if (!pdfDosyaBase64 && uuid && settings.uyumsoft_username && settings.uyumsoft_password) {
        const uyumsoft = new UyumsoftClient(settings.uyumsoft_username, settings.uyumsoft_password, settings.uyumsoft_is_test === 'true');
        let docDataRes = await uyumsoft.getDocumentPdf(uuid);
        if (!docDataRes.success) docDataRes = await uyumsoft.getVoucherPdf(uuid);
        if (docDataRes.success && docDataRes.data?.document?.binaryData?.Value) {
          const base64Data = docDataRes.data.document.binaryData.Value;
          const buffer = Buffer.from(base64Data, 'base64');
          pdfDosyaAdi = `${uuid}.pdf`;
          if (buffer[0] === 0x50 && buffer[1] === 0x4B) {
            const zip = new AdmZip(buffer);
            const pdfEntry = zip.getEntries().find(e => e.entryName.toLowerCase().endsWith('.pdf'));
            if (pdfEntry) pdfDosyaBase64 = saveBufferFile(pdfEntry.getData(), pdfDosyaAdi, 'faturalar');
          } else {
            pdfDosyaBase64 = saveBufferFile(buffer, pdfDosyaAdi, 'faturalar');
          }
        }
      }
    } catch (e) {
      console.error('PDF otomatik çekme hatası (import-satis):', e);
    }

    const id = uuidv4();
    const kdvVal = Number(kdvTutari) || 0;
    const kdvOranVal = kdvOrani !== undefined && kdvOrani !== null ? Number(kdvOrani) : (kdvVal > 0 ? 20 : 0);
    const faturaTipiVal = faturaTipi || (isIade ? 'IADE' : 'SATIS');
    const isIadeInv = Boolean(isIade || faturaTipiVal === 'IADE');
    const paraBirimiVal = paraBirimi || (currencyCode && currencyCode !== 'TRY' ? currencyCode : 'TRY');
    const dovizKuruVal = paraBirimiVal !== 'TRY' ? Number(dovizKuru) : (Number(dovizKuru) || 1);
    if (paraBirimiVal !== 'TRY' && (!Number.isFinite(dovizKuruVal) || dovizKuruVal <= 0)) {
      return res.status(400).json({ success: false, message: 'Dövizli faturada geçerli ve pozitif bir döviz kuru zorunludur.' });
    }
    const dovizTutariVal = dovizTutari !== undefined && dovizTutari !== null ? Number(dovizTutari) : null;

    const customerAddr = invoice.customer?.address || invoice.adres || null;

    const importSatisBatch = [
      {
        sql: `INSERT INTO satis_faturalari 
          (id, fatura_no, fatura_tarihi, ad, tc_vkn, adres,
           alinan_ucret, kdv_orani, kdv_tutari, matrah, tevkifat_orani, tevkifat_tutari, 
           stopaj_orani, stopaj_tutari, muhasebe_kodu, pdf_dosya, pdf_dosya_adi, 
           odeme_tarihi, odeme_durumu, odenen_tutar, kalan_tutar, cari_id, vade_tarihi, aciklama, olusturma_tarihi, company_id, gib_uuid,
           kdv1, kdv10, kdv20, oiv_tutari, otv_tutari, konaklama_vergisi, vergi_detay_json,
           fatura_tipi, para_birimi, doviz_kuru, doviz_tutari) 
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'odenmedi',0,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [
          id, faturaNo, islemTarihi, senderName || 'Bilinmiyor', senderVkn || '', customerAddr,
          Number(payableAmount) || 0, kdvOranVal, kdvVal, Number(matrah) || 0, String(tevkifatOrani || '0'), Number(tevkifatTutari) || 0,
          String(stopajOrani || '0'), Number(stopajTutari) || 0, muhasebeKodu || null, pdfDosyaBase64, pdfDosyaAdi,
          null, Number(payableAmount) || 0, finalCariId, null, faturaAciklama || '', new Date().toISOString().split('T')[0], req.user.companyId, uuid || null,
          Number(kdv1) || (kdvOranVal === 1 ? kdvVal : 0),
          Number(kdv10) || (kdvOranVal === 10 || kdvOranVal === 8 ? kdvVal : 0),
          Number(kdv20) || (kdvOranVal === 20 || kdvOranVal === 18 ? kdvVal : 0),
          Number(oivTutari) || 0, Number(otvTutari) || 0, Number(konaklamaVergisi) || 0,
          typeof vergiDetayJson === 'string' ? vergiDetayJson : null,
          faturaTipiVal, paraBirimiVal, dovizKuruVal, dovizTutariVal
        ]
      }
    ];

    if (finalCariId) {
      const cariHareketId = 'ch' + Date.now().toString() + Math.random().toString(36).substr(2, 5);
      importSatisBatch.push({
        sql: 'INSERT INTO cari_hareketler (id,cari_id,tarih,islem_turu,tutar,aciklama,bagli_fatura_id,olusturma_tarihi,company_id,doviz_turu,doviz_tutar,doviz_kuru) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        args: [
          cariHareketId, finalCariId, islemTarihi, isIadeInv ? 'satis_iade' : 'satis_faturasi', Number(payableAmount) || 0,
          (faturaAciklama || 'Entegratör Satış Faturası').substring(0, 255), id, new Date().toISOString().split('T')[0], req.user.companyId,
          paraBirimiVal !== 'TRY' ? paraBirimiVal : null, dovizTutariVal, paraBirimiVal !== 'TRY' ? dovizKuruVal : null
        ]
      });
    }
    await client.batch(importSatisBatch, 'write');

    // Entegratörden (eLogo / Uyumsoft) içe aktarılan giden satış faturalarının stok kalemlerini otomatik düş (veya iadeyse geri al)
    const itemsToSync = Array.isArray(invoice.items) && invoice.items.length > 0
      ? invoice.items
      : (Array.isArray(invoice.stokKalemleri) ? invoice.stokKalemleri : []);
    if (itemsToSync.length > 0) {
      await stockSyncService.syncInvoiceStockMovements(req.user.companyId, {
        faturaId: id,
        faturaTipi: 'satis',
        isIade: isIadeInv,
        items: itemsToSync,
        faturaNo,
        faturaTarihi: islemTarihi,
        paraBirimi: paraBirimiVal,
        dovizKuru: dovizKuruVal,
      }).catch(err => console.warn('Entegratör satış stok senkronizasyon hatası:', err.message));
    }

    res.json({ success: true, message: 'Belge satış listesine başarıyla eklendi.', id });
  } catch (error) {
    console.error('Import from Logo/Uyumsoft (satis) hatası:', error);
    res.status(500).json({ success: false, message: 'Belge kaydedilirken hata oluştu: ' + error.message });
  }
}

export async function bulkImportSatis(req, res) {
  const { invoices } = req.body;
  if (!Array.isArray(invoices) || invoices.length === 0) {
    return res.status(400).json({ success: false, message: 'Aktarılacak belge listesi boş.' });
  }

  try {
    const companyId = req.user.companyId;

    // Get existing invoices to prevent duplicate insertion
    const exRs = await client.execute({
      sql: 'SELECT fatura_no, gib_uuid FROM satis_faturalari WHERE company_id = ?',
      args: [companyId]
    });
    const existingNos = new Set();
    const existingUuids = new Set();
    for (const r of exRs.rows) {
      if (r.fatura_no) existingNos.add(String(r.fatura_no).trim().toLowerCase());
      if (r.gib_uuid) existingUuids.add(String(r.gib_uuid).trim().toLowerCase());
    }

    // Get existing cariler for auto-linking
    const carilerRs = await client.execute({
      sql: 'SELECT id, unvan, vkn_tckn FROM cariler WHERE company_id = ?',
      args: [companyId]
    });
    const carilerMap = new Map();
    for (const c of carilerRs.rows) {
      if (c.vkn_tckn) carilerMap.set(String(c.vkn_tckn).trim(), c.id);
      if (c.unvan) carilerMap.set(String(c.unvan).trim().toLowerCase(), c.id);
    }

    let insertedCount = 0;
    let skippedCount = 0;

    for (const inv of invoices) {
      const faturaNo = String(inv.faturaNo || inv.invoiceNumber || '').trim();
      const uuid = String(inv.uuid || inv.gibUuid || '').trim();
      const vkn = String(inv.senderVkn || inv.tcVkn || inv.vknTckn || '').trim();
      const unvan = String(inv.senderName || inv.ad || 'Bilinmeyen Alıcı').trim();

      if (!faturaNo && !uuid) {
        skippedCount++;
        continue;
      }

      // Check duplicates
      if (faturaNo && existingNos.has(faturaNo.toLowerCase())) {
        skippedCount++;
        continue;
      }
      if (uuid && existingUuids.has(uuid.toLowerCase())) {
        skippedCount++;
        continue;
      }

      // Cari ID linking
      let cariId = inv.cariId || null;
      if (!cariId && vkn && carilerMap.has(vkn)) {
        cariId = carilerMap.get(vkn);
      } else if (!cariId && unvan && carilerMap.has(unvan.toLowerCase())) {
        cariId = carilerMap.get(unvan.toLowerCase());
      }

      const id = uuidv4();
      const islemTarihi = inv.issueDate || inv.faturaTarihi || new Date().toISOString().split('T')[0];
      const payableAmount = parseFloat(inv.payableAmount || inv.toplamTutar || inv.alinanUcret) || 0;
      const kdvTutari = parseFloat(inv.kdvTutari || inv.taxTotal) || 0;
      const stopajTutari = parseFloat(inv.stopajTutari) || 0;
      const stopajOrani = parseFloat(inv.stopajOrani) || 0;
      const tevkifatTutari = parseFloat(inv.tevkifatTutari) || 0;
      const tevkifatOrani = parseFloat(inv.tevkifatOrani) || 0;
      const parsedMatrah = inv.matrah !== undefined && inv.matrah !== null && inv.matrah !== '' ? parseFloat(inv.matrah) : NaN;
      const matrah = Number.isFinite(parsedMatrah)
        ? parsedMatrah
        : Math.max(0, Math.round((payableAmount + tevkifatTutari + stopajTutari - kdvTutari) * 100) / 100);
      const parsedKdvOrani = inv.kdvOrani !== undefined && inv.kdvOrani !== null && inv.kdvOrani !== '' ? parseFloat(inv.kdvOrani) : NaN;
      const kdvOrani = Number.isFinite(parsedKdvOrani)
        ? parsedKdvOrani
        : (matrah > 0 && kdvTutari > 0 ? Math.round((kdvTutari / matrah) * 100) : (kdvTutari === 0 ? 0 : 20));
      const aciklama = inv.faturaAciklama || inv.aciklama || 'Excel / CSV Satış Belgesi';

      const bulkBatch = [
        {
          sql: `INSERT INTO satis_faturalari 
            (id, fatura_no, fatura_tarihi, ad, tc_vkn, 
             alinan_ucret, kdv_orani, kdv_tutari, matrah, tevkifat_orani, tevkifat_tutari, 
             stopaj_orani, stopaj_tutari, muhasebe_kodu, pdf_dosya, pdf_dosya_adi, 
             odeme_tarihi, odeme_durumu, cari_id, vade_tarihi, aciklama, olusturma_tarihi, company_id, gib_uuid) 
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            id, faturaNo || 'BELGE-' + Date.now(), islemTarihi, unvan, vkn,
            payableAmount, kdvOrani, kdvTutari, matrah, tevkifatOrani, tevkifatTutari,
            stopajOrani, stopajTutari, inv.muhasebeKodu || null, null, null,
            null, 'odenmedi', cariId, null, aciklama, new Date().toISOString(), companyId, uuid || null
          ]
        }
      ];

      if (cariId) {
        const cariHareketId = 'ch' + Date.now().toString() + Math.random().toString(36).substr(2, 5);
        bulkBatch.push({
          sql: 'INSERT INTO cari_hareketler (id,cari_id,tarih,islem_turu,tutar,aciklama,bagli_fatura_id,olusturma_tarihi,company_id) VALUES (?,?,?,?,?,?,?,?,?)',
          args: [
            cariHareketId, cariId, islemTarihi, 'satis_faturasi', payableAmount,
            aciklama.substring(0, 255), id, new Date().toISOString().split('T')[0], companyId
          ]
        });
      }
      await client.batch(bulkBatch, 'write');

      const bulkItems = Array.isArray(inv.items) && inv.items.length > 0
        ? inv.items
        : (Array.isArray(inv.stokKalemleri) ? inv.stokKalemleri : []);
      if (bulkItems.length > 0) {
        await stockSyncService.syncInvoiceStockMovements(companyId, {
          faturaId: id,
          faturaTipi: 'satis',
          items: bulkItems,
          faturaNo: faturaNo || 'BELGE',
          faturaTarihi: islemTarihi,
        }).catch(err => console.warn('Bulk satış stok senkronizasyon hatası:', err.message));
      }

      if (faturaNo) existingNos.add(faturaNo.toLowerCase());
      if (uuid) existingUuids.add(uuid.toLowerCase());
      insertedCount++;
    }

    res.json({
      success: true,
      message: `${insertedCount} adet satış belgesi başarıyla içeri aktarıldı.${skippedCount > 0 ? ` (${skippedCount} adet mükerrer/geçersiz kayıt atlandı)` : ''}`,
      count: insertedCount,
      skipped: skippedCount
    });
  } catch (error) {
    console.error('Bulk import satis hatası:', error);
    res.status(500).json({ success: false, message: 'İçeri aktarma sırasında hata oluştu: ' + error.message });
  }
}

export async function importFromLogo(req, res) {
  const invoice = req.body;
  if (!invoice || !invoice.faturaNo) {
    return res.status(400).json({ success: false, message: 'Geçersiz fatura verisi.' });
  }

  try {
    const {
      faturaNo, senderName, senderVkn, issueDate, payableAmount, currencyCode,
      paraBirimi, dovizKuru, dovizTutari, faturaTipi, isIade,
      uuid, matrah, kdvOrani, kdvTutari, kdv1, kdv10, kdv20,
      oivTutari, otvTutari, konaklamaVergisi, vergiDetayJson,
      tevkifatOrani, tevkifatTutari, stopajOrani, stopajTutari,
      faturaAciklama, muhasebeKodu, cariId
    } = invoice;
    const islemTarihi = issueDate ? String(issueDate).split('T')[0] : new Date().toISOString().split('T')[0];

    if (await autoInvoiceFetcher._isInvoiceExists(req.user.companyId, uuid, faturaNo, 'alis', senderVkn)) {
      return res.status(400).json({ success: false, message: 'Bu fatura zaten sisteme kaydedilmiş.' });
    }

    let finalMuhasebeKodu = muhasebeKodu || null;
    let finalCariId = cariId || null;

    if (!finalCariId && senderVkn && senderVkn !== '-') {
      const matchedCari = await client.execute({
        sql: 'SELECT id, muhasebe_kodu FROM cariler WHERE company_id = ? AND vkn_tckn = ? LIMIT 1',
        args: [req.user.companyId, senderVkn]
      });
      if (matchedCari.rows && matchedCari.rows.length > 0) {
        finalCariId = matchedCari.rows[0].id;
        if (!finalMuhasebeKodu && matchedCari.rows[0].muhasebe_kodu) {
          finalMuhasebeKodu = matchedCari.rows[0].muhasebe_kodu;
        }
      } else {
        finalCariId = uuidv4();
        await client.execute({
          sql: `INSERT INTO cariler (id, unvan, vkn_tckn, tip, olusturma_tarihi, company_id)
                VALUES (?, ?, ?, 'tedarikci', ?, ?)`,
          args: [finalCariId, senderName || 'Tedarikçi', senderVkn, new Date().toISOString().split('T')[0], req.user.companyId]
        }).catch(() => { });
      }
    }

    if (!finalMuhasebeKodu && senderVkn && senderVkn !== '-') {
      const pastAlis = await client.execute({
        sql: "SELECT muhasebe_kodu FROM alis_faturalari WHERE company_id = ? AND tedarikci_vkn = ? AND muhasebe_kodu IS NOT NULL AND muhasebe_kodu != '' ORDER BY id DESC LIMIT 1",
        args: [req.user.companyId, senderVkn]
      });
      if (pastAlis.rows && pastAlis.rows.length > 0) {
        finalMuhasebeKodu = pastAlis.rows[0].muhasebe_kodu;
      }
    }

    if (!finalMuhasebeKodu) {
      finalMuhasebeKodu = await autoInvoiceFetcher._matchExpenseCodeFromCompanyPlan(
        req.user.companyId,
        `${senderName || ''} ${faturaAciklama || ''}`
      );
    }

    // Otomatik olarak PDF'i eLogo veya Uyumsoft'tan çekip kaydet
    let pdfDosyaBase64 = null;
    let pdfDosyaAdi = null;
    try {
      const settingsRes = await client.execute({
        sql: 'SELECT setting_key, setting_value FROM company_settings WHERE company_id = ?',
        args: [req.user.companyId]
      });
      const settings = settingsRes.rows.reduce((acc, row) => ({ ...acc, [row.setting_key]: row.setting_value }), {});
      const subFolder = (finalMuhasebeKodu && String(finalMuhasebeKodu).startsWith('7')) ? 'fisler' : 'faturalar';

      if (uuid && settings.elogo_username && settings.elogo_password) {
        const elogo = new ElogoClient(settings.elogo_username, settings.elogo_password, settings.elogo_is_test === 'true');
        const docDataRes = await elogo.getDocumentPdf(uuid).finally(() => elogo.logout().catch(() => { }));
        if (docDataRes.success && docDataRes.data?.document?.binaryData?.Value) {
          const buffer = Buffer.from(docDataRes.data.document.binaryData.Value, 'base64');
          if (buffer[0] === 0x50 && buffer[1] === 0x4B) {
            const zip = new AdmZip(buffer);
            const pdfEntry = zip.getEntries().find(e => e.entryName.toLowerCase().endsWith('.pdf'));
            if (pdfEntry) {
              pdfDosyaBase64 = saveBufferFile(pdfEntry.getData(), `${uuid}.pdf`, subFolder);
              pdfDosyaAdi = `${uuid}.pdf`;
            }
          } else {
            pdfDosyaBase64 = saveBufferFile(buffer, `${uuid}.pdf`, subFolder);
            pdfDosyaAdi = `${uuid}.pdf`;
          }
        }
      }

      if (!pdfDosyaBase64 && uuid && settings.uyumsoft_username && settings.uyumsoft_password) {
        const uyumsoft = new UyumsoftClient(settings.uyumsoft_username, settings.uyumsoft_password, settings.uyumsoft_is_test === 'true');
        const docDataRes = await uyumsoft.getDocumentPdf(uuid);
        if (docDataRes.success && docDataRes.data?.document?.binaryData?.Value) {
          const buffer = Buffer.from(docDataRes.data.document.binaryData.Value, 'base64');
          if (buffer[0] === 0x50 && buffer[1] === 0x4B) {
            const zip = new AdmZip(buffer);
            const pdfEntry = zip.getEntries().find(e => e.entryName.toLowerCase().endsWith('.pdf'));
            if (pdfEntry) {
              pdfDosyaBase64 = saveBufferFile(pdfEntry.getData(), `${uuid}.pdf`, subFolder);
              pdfDosyaAdi = `${uuid}.pdf`;
            }
          } else {
            pdfDosyaBase64 = saveBufferFile(buffer, `${uuid}.pdf`, subFolder);
            pdfDosyaAdi = `${uuid}.pdf`;
          }
        }
      }
    } catch (e) {
      console.error('PDF otomatik çekme hatası:', e);
    }

    const id = uuidv4();
    const cleanAciklama = senderName || 'Alış Faturası';
    const kdvVal = Number(kdvTutari) || 0;
    const kdvOranVal = kdvOrani !== undefined && kdvOrani !== null ? Number(kdvOrani) : (kdvVal > 0 ? 20 : 0);
    const faturaTipiVal = faturaTipi || (isIade ? 'IADE' : 'SATIS');
    const isIadeInv = Boolean(isIade || faturaTipiVal === 'IADE');
    const paraBirimiVal = paraBirimi || (currencyCode && currencyCode !== 'TRY' ? currencyCode : 'TRY');
    const dovizKuruVal = paraBirimiVal !== 'TRY' ? Number(dovizKuru) : (Number(dovizKuru) || 1);
    if (paraBirimiVal !== 'TRY' && (!Number.isFinite(dovizKuruVal) || dovizKuruVal <= 0)) {
      return res.status(400).json({ success: false, message: 'Dövizli faturada geçerli ve pozitif bir döviz kuru zorunludur.' });
    }
    const dovizTutariVal = dovizTutari !== undefined && dovizTutari !== null ? Number(dovizTutari) : null;
    const payableVal = Number(payableAmount) || 0;
    const effectiveEkVergi = (Number(oivTutari) || 0) + (Number(otvTutari) || 0) + (Number(konaklamaVergisi) || 0);
    const matrahVal = Number(matrah) || Math.max(0, Math.round((payableVal + (Number(tevkifatTutari) || 0) + (Number(stopajTutari) || 0) - kdvVal - effectiveEkVergi) * 100) / 100);

    const importLogoBatch = [
      {
        sql: `INSERT INTO alis_faturalari 
          (id, fatura_no, fatura_tarihi, tedarikci_adi, tedarikci_vkn, mal_hizmet_adi, 
           toplam_tutar, kdv_orani, kdv_tutari, matrah, tevkifat_orani, tevkifat_tutari, 
           stopaj_orani, stopaj_tutari, muhasebe_kodu, karsi_hesap_kodu, pdf_dosya, pdf_dosya_adi, 
           odeme_tarihi, odeme_durumu, odenen_tutar, kalan_tutar, odeme_dekontu, odeme_dekontu_adi, cari_id, vade_tarihi, 
           aciklama, olusturma_tarihi, company_id, gib_uuid, kdv1, kdv10, kdv20, oiv_tutari,
           otv_tutari, konaklama_vergisi, vergi_detay_json, fatura_tipi, para_birimi, doviz_kuru, doviz_tutari) 
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'odenmedi', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          id, faturaNo, islemTarihi, senderName, senderVkn, faturaAciklama || cleanAciklama,
          payableVal, kdvOranVal, kdvVal, matrahVal, String(tevkifatOrani || '0'), Number(tevkifatTutari) || 0,
          String(stopajOrani || '0'), Number(stopajTutari) || 0, finalMuhasebeKodu, null, pdfDosyaBase64, pdfDosyaAdi,
          null, payableVal, null, null, finalCariId, null,
          cleanAciklama, new Date().toISOString().split('T')[0], req.user.companyId, uuid || null,
          Number(kdv1) || (kdvOranVal === 1 ? kdvVal : 0),
          Number(kdv10) || (kdvOranVal === 10 || kdvOranVal === 8 ? kdvVal : 0),
          Number(kdv20) || (kdvOranVal === 20 || kdvOranVal === 18 ? kdvVal : 0),
          Number(oivTutari) || 0,
          Number(otvTutari) || 0,
          Number(konaklamaVergisi) || 0,
          typeof vergiDetayJson === 'string' ? vergiDetayJson : null,
          faturaTipiVal, paraBirimiVal, dovizKuruVal, dovizTutariVal
        ]
      }
    ];

    if (finalCariId) {
      const cariHareketId = 'ch' + Date.now().toString() + Math.random().toString(36).substr(2, 5);
      importLogoBatch.push({
        sql: 'INSERT INTO cari_hareketler (id,cari_id,tarih,islem_turu,tutar,aciklama,bagli_fatura_id,olusturma_tarihi,company_id,doviz_turu,doviz_tutar,doviz_kuru) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        args: [
          cariHareketId, finalCariId, islemTarihi, isIadeInv ? 'alis_iade' : 'alis_faturasi', payableVal,
          cleanAciklama.substring(0, 255), id, new Date().toISOString().split('T')[0], req.user.companyId,
          paraBirimiVal !== 'TRY' ? paraBirimiVal : null, dovizTutariVal, paraBirimiVal !== 'TRY' ? dovizKuruVal : null
        ]
      });
    }
    await client.batch(importLogoBatch, 'write');

    // Otomatik Stok Hareketi — Yalnızca 150/153 stok hesapları ve KDV hariç net birim maliyetle!
    if (stockSyncService.isStockAccount(finalMuhasebeKodu)) {
      const itemsToSync = Array.isArray(req.body.items) && req.body.items.length > 0
        ? req.body.items
        : [{ name: faturaAciklama || cleanAciklama, qty: 1, price: matrahVal || payableVal }];

      await stockSyncService.syncInvoiceStockMovements(req.user.companyId, {
        faturaId: id,
        faturaTipi: 'alis',
        isIade: isIadeInv,
        items: itemsToSync,
        faturaNo,
        faturaTarihi: islemTarihi,
        muhasebeKodu: finalMuhasebeKodu,
        paraBirimi: paraBirimiVal,
        dovizKuru: dovizKuruVal,
        otvTutari: Number(otvTutari) || 0
      }).catch(err => console.warn('İçe aktarım stok hareketi hatası:', err.message));
    }

    res.json({ success: true, message: 'Fatura başarıyla kaydedildi.', data: { id, faturaNo } });
  } catch (error) {
    console.error('Fatura import hatası:', error);
    res.status(500).json({ success: false, message: 'Veritabanına kaydedilirken hata oluştu: ' + error.message });
  }
}

export async function parseInvoiceXml(req, res) {
  if (!req.file) return res.status(400).json({ success: false, message: 'XML dosyası gereklidir.' });

  try {
    const xmlContent = fs.readFileSync(req.file.path, 'utf-8');
    const jsonObj = xmlParser.parse(xmlContent);
    let parsedData = null;

    // --- CASE 1: Standard UBL-TR Invoice / CreditNote ---
    if (jsonObj.Invoice || jsonObj.CreditNote) {
      const ublDoc = await parseUblArchiveOrXmlAsync(xmlContent, { direction: 'incoming' });
      if (ublDoc) {
        parsedData = {
          faturaNo: ublDoc.faturaNo,
          faturaTarihi: ublDoc.faturaTarihi,
          faturaTipi: ublDoc.faturaTipi,
          isIade: ublDoc.isIade,
          paraBirimi: ublDoc.paraBirimi,
          dovizKuru: ublDoc.dovizKuru,
          dovizTutari: ublDoc.dovizTutari,
          supplier: {
            vkn: ublDoc.supplier.vkn === '-' ? '' : ublDoc.supplier.vkn,
            ad: ublDoc.supplier.name,
            soyad: ublDoc.supplier.familyName || '',
            vergiDairesi: ublDoc.supplier.taxOffice || '',
            adres: ublDoc.supplier.address || '',
          },
          customer: {
            vkn: ublDoc.customer.vkn === '-' ? '' : ublDoc.customer.vkn,
            ad: ublDoc.customer.name,
            soyad: ublDoc.customer.familyName || '',
            vergiDairesi: ublDoc.customer.taxOffice || '',
            adres: ublDoc.customer.address || '',
          },
          matrah: ublDoc.matrah,
          toplamTutar: ublDoc.payableAmount,
          kdvOrani: ublDoc.kdvOrani,
          kdvTutari: ublDoc.kdvTutari,
          oivTutari: ublDoc.oivTutari,
          otvTutari: ublDoc.otvTutari,
          konaklamaVergisi: ublDoc.konaklamaVergisi,
          vergiDetayJson: ublDoc.vergiDetayJson,
          kdv1: ublDoc.kdv1,
          kdv10: ublDoc.kdv10,
          kdv20: ublDoc.kdv20,
          tevkifatOrani: ublDoc.tevkifatOrani,
          tevkifatTutari: ublDoc.tevkifatTutari,
          stopajOrani: ublDoc.stopajOrani,
          stopajTutari: ublDoc.stopajTutari,
          items: ublDoc.items,
          type: 'Invoice'
        };
      }
    }
    // --- CASE 2: e-SMM (VoucherSource) ---
    else if (jsonObj['VoucherSource']?.['eArsivVeriSerbestMeslekMakbuz']) {
      const smm = jsonObj['VoucherSource']['eArsivVeriSerbestMeslekMakbuz'];
      const alici = smm['aliciBilgileri'];

      const getVkn = (a) => {
        const val = a?.['tuzelKisi']?.['vkn'] || a?.['gercekKisi']?.['tckn'] || '';
        return val ? String(val).replace('.0', '') : '';
      };
      const getAd = (a) => a?.['tuzelKisi']?.['unvan'] || a?.['gercekKisi']?.['adiSoyadi'] || (a?.['gercekKisi']?.['ad'] ? `${a['gercekKisi']['ad']} ${a['gercekKisi']['soyad'] || ''}`.trim() : '') || 'Bilinmiyor';
      const getAddress = (a) => {
        const addr = a?.['adres'];
        if (!addr) return '';
        return `${addr['caddeSokak'] || ''} ${addr['binaNo'] || ''} ${addr['kapiNo'] || ''} ${addr['semt'] || ''} ${addr['sehir'] || ''}`.trim();
      };

      const vergiBilgisi = smm['vergiBilgisi']?.['vergi'];
      const vergiler = Array.isArray(vergiBilgisi) ? vergiBilgisi : (vergiBilgisi ? [vergiBilgisi] : []);

      const kdvVergisi = vergiler.find(v => v['vergiKodu'] === '0015');
      const stopajVergisi = vergiler.find(v => v['vergiKodu'] === '0003' || v['vergiKodu'] === '0011');

      const kdv = kdvVergisi?.['vergiTutari'] || 0;
      const stopaj = stopajVergisi?.['vergiTutari'] || 0;

      // Calculate rates from XML (or default)
      const kdvMatrah = parseFloat(kdvVergisi?.['matrah'] || 0);
      const calculatedKdvOrani = (kdvMatrah > 0 && kdv > 0) ? Math.round((parseFloat(kdv) / kdvMatrah) * 100) : 20;

      const stopajMatrah = parseFloat(stopajVergisi?.['matrah'] || 0);
      const calculatedStopajOrani = (stopajMatrah > 0 && stopaj > 0) ? Math.round((parseFloat(stopaj) / stopajMatrah) * 100) : 0;

      const tevkifatBilgisi = smm['vergiBilgisi']?.['tevkifat'];
      const tevkifatlar = Array.isArray(tevkifatBilgisi) ? tevkifatBilgisi : (tevkifatBilgisi ? [tevkifatBilgisi] : []);
      const tevkifat = tevkifatlar[0];

      const convertTevkifat = (val) => {
        if (!val) return '0';
        const num = parseFloat(val);
        if (Math.abs(num - 20) < 0.1) return '2/10';
        if (Math.abs(num - 30) < 0.1) return '3/10';
        if (Math.abs(num - 40) < 0.1) return '4/10';
        if (Math.abs(num - 50) < 0.1) return '5/10';
        if (Math.abs(num - 70) < 0.1) return '7/10';
        if (Math.abs(num - 90) < 0.1) return '9/10';
        if (Math.abs(num - 100) < 0.1) return '10/10';
        return val.toString();
      };

      // Matrah is usually the "Gross" (Bürüt) in SMM
      const malHizmet = smm['malHizmetBilgisi']?.['malHizmet'];
      const lines = Array.isArray(malHizmet) ? malHizmet : (malHizmet ? [malHizmet] : []);
      const burutUcret = lines.reduce((sum, item) => sum + parseFloat(item['burutUcret'] || 0), 0);

      const stopajVergiKodu = stopajVergisi?.['vergiKodu'];
      const stopajKodu = stopajVergisi ? (stopajVergiKodu === '0003' ? '022' : stopajVergiKodu) : '';

      parsedData = {
        faturaNo: smm['makbuzNo'],
        faturaTarihi: smm['belgeTarihi'],
        supplier: {
          vkn: '',
          ad: 'Serbest Meslek Erbabı',
          vergiDairesi: '',
          adres: '',
        },
        customer: {
          vkn: getVkn(alici),
          ad: getAd(alici),
          vergiDairesi: alici?.['adres']?.['vDaire'] || '',
          adres: getAddress(alici),
        },
        matrah: burutUcret || kdvMatrah || parseFloat(smm['toplamTutar'] || 0),
        toplamTutar: parseFloat(smm['odenecekTutar'] || 0),
        kdvTutari: parseFloat(kdv),
        kdvOrani: calculatedKdvOrani,
        stopajTutari: parseFloat(stopaj),
        stopajOrani: calculatedStopajOrani.toString(),
        stopajKodu: stopajKodu,
        tevkifatTutari: parseFloat(tevkifat?.['tevkifatTutari'] || 0),
        tevkifatOrani: convertTevkifat(tevkifat?.['tevkifatOrani']),
        tevkifatKodu: tevkifat ? (tevkifat['tevkifatKodu'] || '') : '',
        type: 'e-SMM'
      };

      if (lines.length > 0) {
        parsedData.items = lines.map(l => ({
          name: l['ad'],
          quantity: 1,
          price: parseFloat(l['burutUcret'] || 0),
        }));
      }
    } else {
      throw new Error('Geçersiz XML formatı: Invoice veya e-SMM kök etiketi bulunamadı.');
    }

    res.json({ success: true, data: parsedData });
  } catch (error) {
    console.error('XML Parse Error:', error);
    res.status(500).json({ success: false, message: 'XML ayrıştırma hatası: ' + error.message });
  } finally {
    // Cleanup
    if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
  }
}

export async function getSatisFaturalari(req, res) {
  try {
    const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const [rs, stokRs, ekMaliyetRs] = await Promise.all([
      client.execute({
        sql: `SELECT id, fatura_no, fatura_tarihi, ad, soyad, tc_vkn, adres, alinan_ucret, kdv_orani, kdv_tutari, matrah,
                     tevkifat_orani, tevkifat_tutari, tevkifat_kodu, stopaj_orani, stopaj_tutari, stopaj_kodu,
                     kdv1, kdv10, kdv20, oiv_tutari, otv_tutari, konaklama_vergisi, fatura_tipi, para_birimi, doviz_kuru, doviz_tutari,
                     muhasebe_kodu, karsi_hesap_kodu, pdf_dosya, pdf_dosya_adi, odeme_tarihi, odeme_durumu, odeme_dekontu, odeme_dekontu_adi,
                     cari_id, vade_tarihi, aciklama, olusturma_tarihi, urun_id, depo_id, gib_uuid, luca_transferred_at,
                     iade_edilen_fatura_id, COALESCE(odenen_tutar, 0) as odenen_tutar, kalan_tutar
              FROM satis_faturalari WHERE company_id = ? ORDER BY olusturma_tarihi DESC`,
        args: [req.user.companyId]
      }),
      client.execute({
        sql: `SELECT sh.id, sh.bagli_fatura_id, sh.urun_id, sh.depo_id, sh.tip, sh.miktar, sh.birim_fiyat,
                     sh.kalem_ref, sh.birim_maliyet, sh.satis_birim_fiyat, sh.maliyet_durumu,
                     u.urun_adi, u.stok_kodu, u.urun_tipi, d.ad as depo_adi
              FROM stok_hareketler sh
              LEFT JOIN stok_urunler u ON u.id = sh.urun_id AND u.company_id = sh.company_id
              LEFT JOIN stok_depolar d ON d.id = sh.depo_id AND d.company_id = sh.company_id
              WHERE sh.company_id = ? AND sh.bagli_fatura_id IS NOT NULL AND (sh.iptal IS NULL OR sh.iptal = 0)`,
        args: [req.user.companyId]
      }),
      client.execute({
        sql: `SELECT fatura_id, maliyet_turu, tutar
              FROM satis_maliyet_kalemleri
              WHERE company_id = ? AND hedef_tipi = 'SATIS_FATURA'`,
        args: [req.user.companyId]
      })
    ]);

    const stokByFatura = new Map();
    for (const sh of stokRs.rows) {
      if (!sh.bagli_fatura_id) continue;
      const arr = stokByFatura.get(sh.bagli_fatura_id) || [];
      const satisFiyat = sh.satis_birim_fiyat !== null && sh.satis_birim_fiyat !== undefined
        ? Number(sh.satis_birim_fiyat)
        : Number(sh.birim_fiyat) || 0;
      arr.push({
        id: sh.id,
        hareketId: sh.id,
        tip: sh.tip,
        kalemRef: sh.kalem_ref || null,
        urunId: sh.urun_id,
        depoId: sh.depo_id,
        depoAdi: sh.depo_adi || '',
        urunAdi: sh.urun_adi || '',
        stokKodu: sh.stok_kodu || '',
        urunTipi: sh.urun_tipi || 'STOK',
        miktar: Number(sh.miktar) || 0,
        birimFiyat: satisFiyat,
        satisBirimFiyat: satisFiyat,
        birimMaliyet: sh.birim_maliyet !== null && sh.birim_maliyet !== undefined ? Number(sh.birim_maliyet) : null,
        maliyetDurumu: sh.maliyet_durumu || 'KESIN'
      });
      stokByFatura.set(sh.bagli_fatura_id, arr);
    }

    const ekMaliyetByFatura = new Map();
    for (const em of ekMaliyetRs.rows) {
      if (!em.fatura_id) continue;
      const arr = ekMaliyetByFatura.get(em.fatura_id) || [];
      arr.push({
        maliyetTuru: em.maliyet_turu || 'DIGER',
        tutar: Number(em.tutar) || 0,
      });
      ekMaliyetByFatura.set(em.fatura_id, arr);
    }

    const mapped = rs.rows.map(r => {
      const bagliStoklar = stokByFatura.get(r.id) || [];
      const ekMaliyetler = ekMaliyetByFatura.get(r.id) || [];
      const totalAmount = parseFloat(r.alinan_ucret || 0);
      const odenen = parseFloat(r.odenen_tutar || 0);
      const kalan = r.kalan_tutar !== null && r.kalan_tutar !== undefined
        ? parseFloat(r.kalan_tutar)
        : (r.odeme_durumu === 'odendi' ? 0 : Math.max(0, totalAmount - odenen));

      const netSatis = r2(r.matrah);
      const smmMaliyeti = r2(
        bagliStoklar.reduce((s, sk) => s + ((Number(sk.miktar) || 0) * (Number(sk.birimMaliyet) || 0)), 0)
      );
      let hizmetMaliyeti = 0;
      let ekMaliyetToplam = 0;
      for (const em of ekMaliyetler) {
        if (em.maliyetTuru === 'HIZMET_MALIYETI' || em.maliyetTuru === 'TASERON') {
          hizmetMaliyeti += em.tutar;
        } else {
          ekMaliyetToplam += em.tutar;
        }
      }
      hizmetMaliyeti = r2(hizmetMaliyeti);
      ekMaliyetToplam = r2(ekMaliyetToplam);
      const toplamMaliyet = r2(smmMaliyeti + hizmetMaliyeti + ekMaliyetToplam);
      const isIade = (r.fatura_tipi || 'SATIS') === 'IADE';
      const brutKar = isIade ? r2(toplamMaliyet - netSatis) : r2(netSatis - toplamMaliyet);
      const karMarji = netSatis > 0 ? r2((brutKar / netSatis) * 100) : 0;

      let maliyetDurumu = 'KESIN';
      if (bagliStoklar.length === 0 && ekMaliyetler.length === 0) {
        maliyetDurumu = 'GIRILMEDI';
      } else if (bagliStoklar.some((sk) => sk.maliyetDurumu === 'BELIRSIZ' || sk.birimMaliyet === null)) {
        maliyetDurumu = 'BELIRSIZ';
      } else if (bagliStoklar.some((sk) => sk.maliyetDurumu === 'TAHMINI')) {
        maliyetDurumu = 'TAHMINI';
      } else if (bagliStoklar.some((sk) => sk.maliyetDurumu === 'MANUEL')) {
        maliyetDurumu = 'MANUEL';
      }

      return {
        id: r.id, faturaNo: r.fatura_no, tcVkn: r.tc_vkn, ad: r.ad, soyad: r.soyad, adres: r.adres,
        kdvOrani: r.kdv_orani, alinanUcret: r.alinan_ucret, matrah: r.matrah, kdvTutari: r.kdv_tutari,
        tevkifatOrani: r.tevkifat_orani, tevkifatTutari: r.tevkifat_tutari, tevkifatKodu: r.tevkifat_kodu,
        stopajOrani: r.stopaj_orani, stopajTutari: r.stopaj_tutari, stopajKodu: r.stopaj_kodu,
        kdv1: Number(r.kdv1) || 0, kdv10: Number(r.kdv10) || 0, kdv20: Number(r.kdv20) || 0,
        oivTutari: Number(r.oiv_tutari) || 0, otvTutari: Number(r.otv_tutari) || 0, konaklamaVergisi: Number(r.konaklama_vergisi) || 0,
        faturaTipi: r.fatura_tipi || 'SATIS',
        paraBirimi: r.para_birimi || 'TRY', dovizKuru: Number(r.doviz_kuru) || 1, dovizTutari: r.doviz_tutari ? Number(r.doviz_tutari) : undefined,
        muhasebeKodu: r.muhasebe_kodu, karsiHesapKodu: r.karsi_hesap_kodu,
        pdfDosya: r.pdf_dosya, pdfDosyaAdi: r.pdf_dosya_adi,
        faturaTarihi: r.fatura_tarihi, odemeTarihi: r.odeme_tarihi, odemeDurumu: r.odeme_durumu,
        odemeDekontu: r.odeme_dekontu, odemeDekontuAdi: r.odeme_dekontu_adi, cariId: r.cari_id,
        vadeTarihi: r.vade_tarihi, aciklama: r.aciklama, olusturmaTarihi: r.olusturma_tarihi,
        urunId: r.urun_id, depoId: r.depo_id,
        gibUuid: r.gib_uuid,
        iadeEdilenFaturaId: r.iade_edilen_fatura_id || null,
        lucaTransferredAt: r.luca_transferred_at || null,
        odenenTutar: odenen,
        kalanTutar: kalan,
        stokKalemleri: bagliStoklar.length > 0 ? bagliStoklar : undefined,
        netSatis,
        smmMaliyeti,
        hizmetMaliyeti,
        ekMaliyetToplam,
        toplamMaliyet,
        brutKar,
        karMarji,
        maliyetDurumu,
      };
    });
    res.json({ success: true, data: mapped });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
}

export async function createSatisFatura(req, res) {
  const f = req.body;
  try {
    const invId = n(f.id) || uuidv4();
    const cleanFaturaNo = n(f.faturaNo);
    const cleanGibUuid = n(f.gibUuid);
    const faturaTipiVal = f.faturaTipi || 'SATIS';
    const isIadeInv = faturaTipiVal === 'IADE';

    // Mükerrer satış faturası kontrolü (company_id + fatura_no veya gib_uuid)
    if (cleanGibUuid) {
      const dupUuid = await client.execute({
        sql: 'SELECT id FROM satis_faturalari WHERE company_id = ? AND gib_uuid = ? LIMIT 1',
        args: [req.user.companyId, cleanGibUuid]
      });
      if (dupUuid.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: `Bu GİB UUID (${cleanGibUuid}) ile kayıtlı bir satış faturası zaten mevcut.`
        });
      }
    }
    if (cleanFaturaNo) {
      const dupNo = await client.execute({
        sql: 'SELECT id FROM satis_faturalari WHERE company_id = ? AND UPPER(TRIM(fatura_no)) = UPPER(TRIM(?)) LIMIT 1',
        args: [req.user.companyId, cleanFaturaNo]
      });
      if (dupNo.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: `${cleanFaturaNo} numaralı satış faturası zaten kayıtlı.`
        });
      }
    }

    const pdfPath = saveBase64File(f.pdfDosya, f.pdfDosyaAdi || 'satis_faturasi.pdf', 'faturalar');
    const dekontPath = saveBase64File(f.odemeDekontu, f.odemeDekontuAdi || 'dekont.pdf', 'dekontlar');
    const olusturmaTarihi = n(f.olusturmaTarihi) || new Date().toISOString().split('T')[0];

    const insertInvStmt = {
      sql: `INSERT INTO satis_faturalari (
              id,fatura_no,tc_vkn,ad,soyad,adres,kdv_orani,alinan_ucret,matrah,kdv_tutari,
              tevkifat_orani,tevkifat_tutari,tevkifat_kodu,stopaj_orani,stopaj_tutari,stopaj_kodu,
              muhasebe_kodu,karsi_hesap_kodu,pdf_dosya,pdf_dosya_adi,fatura_tarihi,odeme_tarihi,odeme_durumu,
              odeme_dekontu,odeme_dekontu_adi,cari_id,vade_tarihi,aciklama,olusturma_tarihi,company_id,
              urun_id,depo_id,gib_uuid,kdv1,kdv10,kdv20,oiv_tutari,otv_tutari,konaklama_vergisi,
              fatura_tipi,para_birimi,doviz_kuru,doviz_tutari,iade_edilen_fatura_id
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [
        invId, cleanFaturaNo, n(f.tcVkn), n(f.ad), n(f.soyad), n(f.adres), n(f.kdvOrani), n(f.alinanUcret), n(f.matrah), n(f.kdvTutari),
        n(f.tevkifatOrani), n(f.tevkifatTutari), n(f.tevkifatKodu), n(f.stopajOrani), n(f.stopajTutari), n(f.stopajKodu),
        n(f.muhasebeKodu), n(f.karsiHesapKodu), pdfPath, n(f.pdfDosyaAdi), n(f.faturaTarihi), n(f.odemeTarihi), n(f.odemeDurumu || 'odenmedi'),
        dekontPath, n(f.odemeDekontuAdi), n(f.cariId), n(f.vadeTarihi), n(f.aciklama), olusturmaTarihi, req.user.companyId,
        n(f.urunId), n(f.depoId), cleanGibUuid,
        Number(f.kdv1) || 0, Number(f.kdv10) || 0, Number(f.kdv20) || 0,
        Number(f.oivTutari) || 0, Number(f.otvTutari) || 0, Number(f.konaklamaVergisi) || 0,
        faturaTipiVal, f.paraBirimi || 'TRY', Number(f.dovizKuru) || 1, n(f.dovizTutari), n(f.iadeEdilenFaturaId)
      ]
    };

    const batchStmts = [insertInvStmt];
    let cariHareketId = null;
    if (n(f.cariId)) {
      cariHareketId = 'ch_' + uuidv4().replace(/-/g, '').slice(0, 16);
      const islemTuru = isIadeInv ? 'satis_iade' : 'satis_faturasi';
      const hareketTutar = parseFloat(f.alinanUcret) || 0;
      const musteriLabel = `${f.ad || ''} ${f.soyad || ''}`.trim();
      const aciklamaText = isIadeInv
        ? `Satış İade Faturası (${musteriLabel})`
        : `Satış Faturası (${musteriLabel})`;
      batchStmts.push({
        sql: 'INSERT INTO cari_hareketler (id,cari_id,tarih,islem_turu,tutar,aciklama,bagli_fatura_id,olusturma_tarihi,company_id) VALUES (?,?,?,?,?,?,?,?,?)',
        args: [
          cariHareketId, n(f.cariId), n(f.faturaTarihi) || olusturmaTarihi, islemTuru,
          hareketTutar, aciklamaText, invId, olusturmaTarihi, req.user.companyId
        ]
      });
    }

    await client.batch(batchStmts, 'write');

    const stokKalemleri = f.stokKalemleri || [];
    if (stokKalemleri.length === 0 && f.urunId && f.urunId !== 'yok' && f.urunId !== '') {
      stokKalemleri.push({ urunId: f.urunId, miktar: 1, birimFiyat: parseFloat(f.matrah) || parseFloat(f.alinanUcret) || 0 });
    }

    if (stokKalemleri.length > 0) {
      await stockSyncService.syncInvoiceStockMovements(req.user.companyId, {
        faturaId: invId,
        faturaTipi: 'satis',
        isIade: isIadeInv,
        items: stokKalemleri,
        faturaNo: f.faturaNo,
        faturaTarihi: f.faturaTarihi,
        depoId: f.depoId,
        paraBirimi: f.paraBirimi || 'TRY',
        dovizKuru: Number(f.dovizKuru) || 1
      }).catch(err => console.warn('Satış stok senkronizasyon hatası:', err.message));
    }

    res.json({ success: true, id: invId, cariHareketId });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
}

export async function updateSatisFatura(req, res) {
  const f = req.body;
  try {
    const exRs = await client.execute({
      sql: 'SELECT * FROM satis_faturalari WHERE id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    if (exRs.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Satış faturası bulunamadı.' });
    }
    const ex = exRs.rows[0];
    const pick = (incoming, oldVal) => (incoming !== undefined ? n(incoming) : oldVal);
    const pickNum = (incoming, oldVal) => (incoming !== undefined ? (incoming === null || incoming === '' ? 0 : Number(incoming) || 0) : oldVal);

    const pdfPath = f.pdfDosya !== undefined ? saveBase64File(f.pdfDosya, f.pdfDosyaAdi || 'satis_faturasi.pdf', 'faturalar') : ex.pdf_dosya;
    const dekontPath = f.odemeDekontu !== undefined ? saveBase64File(f.odemeDekontu, f.odemeDekontuAdi || 'dekont.pdf', 'dekontlar') : ex.odeme_dekontu;

    const nextCariId = pick(f.cariId, ex.cari_id);
    const nextFaturaNo = pick(f.faturaNo, ex.fatura_no);
    const nextFaturaTarihi = pick(f.faturaTarihi, ex.fatura_tarihi);
    const nextAlinanUcret = f.alinanUcret !== undefined ? (parseFloat(f.alinanUcret) || 0) : (parseFloat(ex.alinan_ucret) || 0);
    const nextFaturaTipi = pick(f.faturaTipi, ex.fatura_tipi) || 'SATIS';
    const isIadeInv = nextFaturaTipi === 'IADE';

    // Ödeme durumu ve bakiye senkronizasyonu
    const sumRs = await client.execute({
      sql: 'SELECT COALESCE(SUM(tutar), 0) as total_odenen FROM fatura_tahsilatlar WHERE fatura_id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    const recordedPayments = parseFloat(sumRs.rows[0]?.total_odenen || 0);
    let nextOdemeDurumu = pick(f.odemeDurumu, ex.odeme_durumu) || 'odenmedi';
    let nextOdenen = recordedPayments;
    let nextKalan = Math.max(0, Math.round((nextAlinanUcret - recordedPayments) * 100) / 100);

    if (recordedPayments === 0) {
      if (nextOdemeDurumu === 'odendi') {
        nextOdenen = nextAlinanUcret;
        nextKalan = 0;
      } else {
        nextOdenen = 0;
        nextKalan = nextAlinanUcret;
      }
    } else {
      nextOdemeDurumu = nextKalan <= 0.005 ? 'odendi' : 'kismi_odendi';
    }

    const nextParaBirimiSatis = pick(f.paraBirimi, ex.para_birimi) || 'TRY';
    const nextDovizKuruSatis = nextParaBirimiSatis !== 'TRY'
      ? (f.dovizKuru !== undefined ? Number(f.dovizKuru) : Number(ex.doviz_kuru))
      : (pickNum(f.dovizKuru, ex.doviz_kuru || 1) || 1);
    if (nextParaBirimiSatis !== 'TRY' && (!Number.isFinite(nextDovizKuruSatis) || nextDovizKuruSatis <= 0)) {
      return res.status(400).json({ success: false, message: 'Dövizli faturada geçerli ve pozitif bir döviz kuru zorunludur.' });
    }

    const satisBatch = [
      {
        sql: `UPDATE satis_faturalari SET
          fatura_no=?, odeme_tarihi=?, odeme_durumu=?, odenen_tutar=?, kalan_tutar=?,
          odeme_dekontu=?, odeme_dekontu_adi=?, pdf_dosya=?, pdf_dosya_adi=?,
          muhasebe_kodu=?, karsi_hesap_kodu=?, cari_id=?, tc_vkn=?, ad=?, soyad=?, adres=?, aciklama=?,
          urun_id=?, depo_id=?, gib_uuid=?, kdv_orani=?, alinan_ucret=?, matrah=?, kdv_tutari=?,
          kdv1=?, kdv10=?, kdv20=?, oiv_tutari=?, otv_tutari=?, konaklama_vergisi=?,
          tevkifat_orani=?, tevkifat_tutari=?, stopaj_orani=?, stopaj_tutari=?,
          fatura_tarihi=?, vade_tarihi=?, tevkifat_kodu=?, stopaj_kodu=?,
          fatura_tipi=?, para_birimi=?, doviz_kuru=?, doviz_tutari=?, iade_edilen_fatura_id=?
        WHERE id=? AND company_id = ?`,
        args: [
          nextFaturaNo, pick(f.odemeTarihi, ex.odeme_tarihi), nextOdemeDurumu, nextOdenen, nextKalan,
          dekontPath, pick(f.odemeDekontuAdi, ex.odeme_dekontu_adi), pdfPath, pick(f.pdfDosyaAdi, ex.pdf_dosya_adi),
          pick(f.muhasebeKodu, ex.muhasebe_kodu), pick(f.karsiHesapKodu, ex.karsi_hesap_kodu), nextCariId,
          pick(f.tcVkn, ex.tc_vkn), pick(f.ad, ex.ad), pick(f.soyad, ex.soyad), pick(f.adres, ex.adres), pick(f.aciklama, ex.aciklama),
          pick(f.urunId, ex.urun_id), pick(f.depoId, ex.depo_id), pick(f.gibUuid, ex.gib_uuid),
          pickNum(f.kdvOrani, ex.kdv_orani), nextAlinanUcret, pickNum(f.matrah, ex.matrah), pickNum(f.kdvTutari, ex.kdv_tutari),
          pickNum(f.kdv1, ex.kdv1), pickNum(f.kdv10, ex.kdv10), pickNum(f.kdv20, ex.kdv20),
          pickNum(f.oivTutari, ex.oiv_tutari), pickNum(f.otvTutari, ex.otv_tutari), pickNum(f.konaklamaVergisi, ex.konaklama_vergisi),
          pick(f.tevkifatOrani, ex.tevkifat_orani), pickNum(f.tevkifatTutari, ex.tevkifat_tutari),
          pick(f.stopajOrani, ex.stopaj_orani), pickNum(f.stopajTutari, ex.stopaj_tutari),
          nextFaturaTarihi, pick(f.vadeTarihi, ex.vade_tarihi), pick(f.tevkifatKodu, ex.tevkifat_kodu), pick(f.stopajKodu, ex.stopaj_kodu),
          nextFaturaTipi, nextParaBirimiSatis, nextDovizKuruSatis, pick(f.dovizTutari, ex.doviz_tutari),
          pick(f.iadeEdilenFaturaId, ex.iade_edilen_fatura_id),
          req.params.id, req.user.companyId
        ]
      }
    ];

    // Cari Hareketler Senkronizasyonu (Fatura tutarı, tarihi veya cari değiştiğinde cari defteri de atomik güncelle)
    const chTuru = isIadeInv ? 'satis_iade' : 'satis_faturasi';
    const exChRs = await client.execute({
      sql: `SELECT id FROM cari_hareketler WHERE bagli_fatura_id = ? AND company_id = ? AND islem_turu IN ('satis_faturasi', 'satis_iade') LIMIT 1`,
      args: [req.params.id, req.user.companyId]
    });

    if (nextCariId) {
      const chDesc = `Satış Faturası (${`${pick(f.ad, ex.ad) || ''} ${pick(f.soyad, ex.soyad) || ''}`.trim() || nextFaturaNo || ''})`;
      if (exChRs.rows.length > 0) {
        satisBatch.push({
          sql: 'UPDATE cari_hareketler SET cari_id = ?, tarih = ?, islem_turu = ?, tutar = ?, aciklama = ? WHERE id = ? AND company_id = ?',
          args: [nextCariId, nextFaturaTarihi, chTuru, nextAlinanUcret, chDesc, exChRs.rows[0].id, req.user.companyId]
        });
      } else {
        const chId = 'ch' + Date.now().toString() + Math.random().toString(36).substr(2, 5);
        satisBatch.push({
          sql: 'INSERT INTO cari_hareketler (id, cari_id, tarih, islem_turu, tutar, aciklama, bagli_fatura_id, olusturma_tarihi, company_id) VALUES (?,?,?,?,?,?,?,?,?)',
          args: [chId, nextCariId, nextFaturaTarihi, chTuru, nextAlinanUcret, chDesc, req.params.id, new Date().toISOString().split('T')[0], req.user.companyId]
        });
      }

      // Hızlı "Ödendi" / "Ödenmedi" geçişinde parçalı tahsilat yoksa cari tahsilat hareketini de senkron tut
      if (recordedPayments === 0 && f.odemeDurumu !== undefined && f.odemeDurumu !== ex.odeme_durumu) {
        const quickPayRs = await client.execute({
          sql: `SELECT id FROM cari_hareketler WHERE bagli_fatura_id = ? AND company_id = ? AND islem_turu = 'tahsilat'`,
          args: [req.params.id, req.user.companyId]
        });
        if (nextOdemeDurumu === 'odendi' && quickPayRs.rows.length === 0) {
          const qpId = 'ch_qp_' + Date.now().toString() + Math.random().toString(36).substr(2, 4);
          satisBatch.push({
            sql: `INSERT INTO cari_hareketler (id, company_id, cari_id, tarih, islem_turu, tutar, aciklama, bagli_fatura_id, olusturma_tarihi)
                  VALUES (?, ?, ?, ?, 'tahsilat', ?, ?, ?, ?)`,
            args: [qpId, req.user.companyId, nextCariId, pick(f.odemeTarihi, ex.odeme_tarihi) || nextFaturaTarihi, nextAlinanUcret, `${nextFaturaNo || ''} nolu fatura tahsilatı`, req.params.id, new Date().toISOString().split('T')[0]]
          });
        } else if (nextOdemeDurumu === 'odenmedi' && quickPayRs.rows.length > 0) {
          satisBatch.push({
            sql: `DELETE FROM cari_hareketler WHERE bagli_fatura_id = ? AND company_id = ? AND islem_turu = 'tahsilat'`,
            args: [req.params.id, req.user.companyId]
          });
        }
      }
    } else if (exChRs.rows.length > 0) {
      satisBatch.push({
        sql: `DELETE FROM cari_hareketler WHERE bagli_fatura_id = ? AND company_id = ? AND islem_turu IN ('satis_faturasi', 'satis_iade')`,
        args: [req.params.id, req.user.companyId]
      });
    }

    await client.batch(satisBatch, 'write');

    if (f.stokKalemleri !== undefined || f.urunId !== undefined) {
      const stokKalemleri = f.stokKalemleri || [];
      const effUrunId = pick(f.urunId, ex.urun_id);
      if (stokKalemleri.length === 0 && effUrunId && effUrunId !== 'yok' && effUrunId !== '') {
        stokKalemleri.push({ urunId: effUrunId, miktar: 1, birimFiyat: parseFloat(f.matrah ?? ex.matrah) || nextAlinanUcret || 0 });
      }
      if (stokKalemleri.length > 0) {
        await stockSyncService.syncInvoiceStockMovements(req.user.companyId, {
          faturaId: req.params.id,
          faturaTipi: 'satis',
          isIade: isIadeInv,
          items: stokKalemleri,
          faturaNo: nextFaturaNo,
          faturaTarihi: nextFaturaTarihi,
          depoId: pick(f.depoId, ex.depo_id),
          paraBirimi: pick(f.paraBirimi, ex.para_birimi) || 'TRY',
          dovizKuru: pickNum(f.dovizKuru, ex.doviz_kuru || 1) || 1
        }).catch(err => console.warn('Satış güncelleme stok senkronizasyon hatası:', err.message));
      } else {
        await stockSyncService.removeInvoiceStockMovements(req.user.companyId, req.params.id)
          .catch(err => console.warn('Satış stok iptal hatası:', err.message));
      }
    }

    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
}

export async function deleteSatisFatura(req, res) {
  try {
    // 1. Varsa disk dosyalarını ve banka tahsilat bakiyelerini geri al
    const [fRs, pRs] = await Promise.all([
      client.execute({ sql: 'SELECT pdf_dosya, odeme_dekontu FROM satis_faturalari WHERE id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] }),
      client.execute({ sql: 'SELECT tutar, banka_id FROM fatura_tahsilatlar WHERE fatura_id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] })
    ]);

    if (fRs.rows.length > 0) {
      const f = fRs.rows[0];
      [f.pdf_dosya, f.odeme_dekontu].forEach(filePath => {
        if (filePath && typeof filePath === 'string' && filePath.startsWith('/uploads/')) {
          try {
            const diskFull = path.join(uploadsDir, filePath.replace(/^\/uploads\//, ''));
            if (fs.existsSync(diskFull)) fs.unlinkSync(diskFull);
          } catch { }
        }
      });
    }

    const batchStmts = [];
    for (const p of pRs.rows) {
      if (p.banka_id && p.banka_id !== 'nakit' && Number(p.tutar) > 0) {
        batchStmts.push({
          sql: 'UPDATE banka_hesaplari SET guncel_bakiye = COALESCE(guncel_bakiye, 0) - ? WHERE id = ? AND company_id = ?',
          args: [Number(p.tutar), p.banka_id, req.user.companyId]
        });
      }
    }

    await stockSyncService.removeInvoiceStockMovements(req.user.companyId, req.params.id, { forceClosedPeriod: true })
      .catch(err => console.warn('Satış silme stok iptal hatası:', err.message));

    batchStmts.push(
      { sql: 'DELETE FROM stok_hareketler WHERE bagli_fatura_id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] },
      { sql: 'DELETE FROM satis_maliyet_kalemleri WHERE fatura_id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] },
      { sql: 'DELETE FROM fatura_tahsilatlar WHERE fatura_id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] },
      { sql: 'DELETE FROM cari_hareketler WHERE bagli_fatura_id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] },
      { sql: 'DELETE FROM satis_faturalari WHERE id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] }
    );

    await client.batch(batchStmts, 'write');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
}
export async function getAlisFaturalari(req, res) {
  try {
    const [rs, stokRs] = await Promise.all([
      client.execute({
        sql: `SELECT id, fatura_no, fatura_tarihi, tedarikci_adi, tedarikci_vkn, mal_hizmet_adi, toplam_tutar,
                     kdv_orani, kdv_tutari, matrah, tevkifat_orani, tevkifat_tutari, stopaj_orani, stopaj_tutari,
                     kdv1, kdv10, kdv20, oiv_tutari, otv_tutari, konaklama_vergisi, vergi_detay_json,
                     fatura_tipi, para_birimi, doviz_kuru, doviz_tutari,
                     muhasebe_kodu, karsi_hesap_kodu, kdv_hesap_kodu, pdf_dosya, pdf_dosya_adi,
                     odeme_tarihi, odeme_durumu, odeme_dekontu, odeme_dekontu_adi, cari_id, vade_tarihi,
                     aciklama, olusturma_tarihi, urun_id, depo_id, vehicle_plate, gib_uuid, iade_edilen_fatura_id,
                     mahsup_satirlari, has_kkeg, luca_transferred_at, COALESCE(odenen_tutar, 0) as odenen_tutar, kalan_tutar
              FROM alis_faturalari WHERE company_id = ? ORDER BY olusturma_tarihi DESC`,
        args: [req.user.companyId]
      }),
      client.execute({
        sql: `SELECT sh.id, sh.bagli_fatura_id, sh.urun_id, sh.depo_id, sh.miktar, sh.birim_fiyat,
                     sh.kalem_ref, sh.birim_maliyet, sh.maliyet_durumu,
                     u.urun_adi, u.stok_kodu, u.urun_tipi
              FROM stok_hareketler sh
              LEFT JOIN stok_urunler u ON u.id = sh.urun_id AND u.company_id = sh.company_id
              WHERE sh.company_id = ? AND sh.bagli_fatura_id IS NOT NULL AND (sh.iptal IS NULL OR sh.iptal = 0)`,
        args: [req.user.companyId]
      })
    ]);

    const stokByFatura = new Map();
    for (const sh of stokRs.rows) {
      if (!sh.bagli_fatura_id) continue;
      const arr = stokByFatura.get(sh.bagli_fatura_id) || [];
      arr.push({
        id: sh.id,
        hareketId: sh.id,
        kalemRef: sh.kalem_ref || null,
        urunId: sh.urun_id,
        depoId: sh.depo_id,
        urunAdi: sh.urun_adi || '',
        stokKodu: sh.stok_kodu || '',
        urunTipi: sh.urun_tipi || 'STOK',
        miktar: sh.miktar,
        birimFiyat: sh.birim_fiyat,
        birimMaliyet: sh.birim_maliyet !== null && sh.birim_maliyet !== undefined ? Number(sh.birim_maliyet) : sh.birim_fiyat,
        maliyetDurumu: sh.maliyet_durumu || 'KESIN'
      });
      stokByFatura.set(sh.bagli_fatura_id, arr);
    }

    const mapped = rs.rows.map(r => {
      const bagliStoklar = stokByFatura.get(r.id) || [];
      const totalAmount = parseFloat(r.toplam_tutar || 0);
      const odenen = parseFloat(r.odenen_tutar || 0);
      const kalan = r.kalan_tutar !== null && r.kalan_tutar !== undefined
        ? parseFloat(r.kalan_tutar)
        : (r.odeme_durumu === 'odendi' ? 0 : Math.max(0, totalAmount - odenen));

      let parsedMahsup = undefined;
      if (r.mahsup_satirlari) {
        try {
          parsedMahsup = typeof r.mahsup_satirlari === 'string' ? JSON.parse(r.mahsup_satirlari) : r.mahsup_satirlari;
        } catch { }
      }

      return {
        id: r.id, faturaNo: r.fatura_no, faturaTarihi: r.fatura_tarihi, tedarikciAdi: r.tedarikci_adi,
        tedarikciVkn: r.tedarikci_vkn, malHizmetAdi: r.mal_hizmet_adi, toplamTutar: r.toplam_tutar,
        kdvOrani: r.kdv_orani, kdvTutari: r.kdv_tutari, matrah: r.matrah, tevkifatOrani: r.tevkifat_orani,
        tevkifatTutari: r.tevkifat_tutari, stopajOrani: r.stopaj_orani, stopajTutari: r.stopaj_tutari,
        kdv1: r.kdv1, kdv10: r.kdv10, kdv20: r.kdv20, oivTutari: r.oiv_tutari,
        otvTutari: Number(r.otv_tutari) || 0, konaklamaVergisi: Number(r.konaklama_vergisi) || 0,
        vergiDetayJson: r.vergi_detay_json || null,
        faturaTipi: r.fatura_tipi || 'SATIS',
        paraBirimi: r.para_birimi || 'TRY', dovizKuru: Number(r.doviz_kuru) || 1, dovizTutari: r.doviz_tutari ? Number(r.doviz_tutari) : undefined,
        muhasebeKodu: r.muhasebe_kodu, karsiHesapKodu: r.karsi_hesap_kodu, kdvHesapKodu: r.kdv_hesap_kodu,
        pdfDosya: r.pdf_dosya, pdfDosyaAdi: r.pdf_dosya_adi,
        odemeTarihi: r.odeme_tarihi, odemeDurumu: r.odeme_durumu, odemeDekontu: r.odeme_dekontu,
        odemeDekontuAdi: r.odeme_dekontu_adi, cariId: r.cari_id, vadeTarihi: r.vade_tarihi,
        aciklama: r.aciklama, olusturmaTarihi: r.olusturma_tarihi, urunId: r.urun_id, depoId: r.depo_id,
        vehiclePlate: r.vehicle_plate,
        gibUuid: r.gib_uuid,
        iadeEdilenFaturaId: r.iade_edilen_fatura_id || null,
        odenenTutar: odenen,
        kalanTutar: kalan,
        stokKalemleri: bagliStoklar.length > 0 ? bagliStoklar : undefined,
        mahsupSatirlari: parsedMahsup,
        hasKkeg: r.has_kkeg === 1 || r.has_kkeg === true,
        lucaTransferredAt: r.luca_transferred_at || null
      };
    });
    res.json({ success: true, data: mapped });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
}

export async function getAlisFaturaById(req, res) {
  try {
    const rs = await client.execute({
      sql: 'SELECT * FROM alis_faturalari WHERE id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    if (rs.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Fatura bulunamadı' });
    }
    const r = rs.rows[0];

    let parsedMahsup = undefined;
    if (r.mahsup_satirlari) {
      try {
        parsedMahsup = typeof r.mahsup_satirlari === 'string' ? JSON.parse(r.mahsup_satirlari) : r.mahsup_satirlari;
      } catch { }
    }

    const totalAmount = parseFloat(r.toplam_tutar || 0);
    const odenen = parseFloat(r.odenen_tutar || 0);
    const kalan = r.kalan_tutar !== null && r.kalan_tutar !== undefined
      ? parseFloat(r.kalan_tutar)
      : (r.odeme_durumu === 'odendi' ? 0 : Math.max(0, totalAmount - odenen));

    const fatura = {
      id: r.id, faturaNo: r.fatura_no, faturaTarihi: r.fatura_tarihi, tedarikciAdi: r.tedarikci_adi,
      tedarikciVkn: r.tedarikci_vkn, malHizmetAdi: r.mal_hizmet_adi, toplamTutar: r.toplam_tutar,
      kdvOrani: r.kdv_orani, kdvTutari: r.kdv_tutari, matrah: r.matrah, tevkifatOrani: r.tevkifat_orani,
      tevkifatTutari: r.tevkifat_tutari, stopajOrani: r.stopaj_orani, stopajTutari: r.stopaj_tutari,
      kdv1: r.kdv1, kdv10: r.kdv10, kdv20: r.kdv20, oivTutari: r.oiv_tutari,
      otvTutari: Number(r.otv_tutari) || 0, konaklamaVergisi: Number(r.konaklama_vergisi) || 0,
      vergiDetayJson: r.vergi_detay_json || null,
      faturaTipi: r.fatura_tipi || 'SATIS',
      paraBirimi: r.para_birimi || 'TRY', dovizKuru: Number(r.doviz_kuru) || 1, dovizTutari: r.doviz_tutari ? Number(r.doviz_tutari) : undefined,
      muhasebeKodu: r.muhasebe_kodu, karsiHesapKodu: r.karsi_hesap_kodu, kdvHesapKodu: r.kdv_hesap_kodu,
      pdfDosya: r.pdf_dosya, pdfDosyaAdi: r.pdf_dosya_adi,
      odemeTarihi: r.odeme_tarihi, odemeDurumu: r.odeme_durumu, odemeDekontu: r.odeme_dekontu,
      odemeDekontuAdi: r.odeme_dekontu_adi, cariId: r.cari_id, vadeTarihi: r.vade_tarihi,
      aciklama: r.aciklama, olusturmaTarihi: r.olusturma_tarihi, urunId: r.urun_id, depoId: r.depo_id,
      vehiclePlate: r.vehicle_plate,
      gibUuid: r.gib_uuid,
      odenenTutar: odenen,
      kalanTutar: kalan,
      mahsupSatirlari: parsedMahsup,
      hasKkeg: r.has_kkeg === 1 || r.has_kkeg === true
    };
    res.json({ success: true, data: fatura });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
}

export async function createAlisFatura(req, res) {
  const f = req.body;
  try {
    const invId = n(f.id) || uuidv4();
    const cleanFaturaNo = n(f.faturaNo);
    const cleanVkn = n(f.tedarikciVkn);
    const cleanGibUuid = n(f.gibUuid);
    const faturaTipiVal = f.faturaTipi || 'SATIS';
    const isIadeInv = faturaTipiVal === 'IADE';

    // Mükerrer alış faturası kontrolü (company_id + gib_uuid veya fatura_no + tedarikci_vkn)
    if (cleanGibUuid) {
      const dupUuid = await client.execute({
        sql: 'SELECT id FROM alis_faturalari WHERE company_id = ? AND gib_uuid = ? LIMIT 1',
        args: [req.user.companyId, cleanGibUuid]
      });
      if (dupUuid.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: `Bu GİB UUID (${cleanGibUuid}) ile kayıtlı bir alış faturası zaten mevcut.`
        });
      }
    }
    if (cleanFaturaNo && cleanVkn) {
      const dupKey = await client.execute({
        sql: `SELECT id FROM alis_faturalari
              WHERE company_id = ? AND UPPER(TRIM(fatura_no)) = UPPER(TRIM(?)) AND TRIM(tedarikci_vkn) = TRIM(?)
              LIMIT 1`,
        args: [req.user.companyId, cleanFaturaNo, cleanVkn]
      });
      if (dupKey.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: `${cleanVkn} VKN'li tedarikçiden ${cleanFaturaNo} numaralı alış faturası zaten kayıtlı.`
        });
      }
    }

    const isExpense = f.muhasebeKodu && String(f.muhasebeKodu).trim().startsWith('7');
    const folder = isExpense ? 'fisler' : 'faturalar';
    const pdfPath = saveBase64File(f.pdfDosya, f.pdfDosyaAdi || (isExpense ? 'fis.jpg' : 'alis_faturasi.pdf'), folder);
    const dekontPath = saveBase64File(f.odemeDekontu, f.odemeDekontuAdi || 'dekont.pdf', 'dekontlar');
    const mahsupJson = f.mahsupSatirlari ? (typeof f.mahsupSatirlari === 'string' ? f.mahsupSatirlari : JSON.stringify(f.mahsupSatirlari)) : null;
    const hasKkegVal = f.hasKkeg ? 1 : 0;
    const olusturmaTarihi = n(f.olusturmaTarihi) || new Date().toISOString().split('T')[0];

    const insertInvStmt = {
      sql: `INSERT INTO alis_faturalari (
              id,fatura_no,fatura_tarihi,tedarikci_adi,tedarikci_vkn,mal_hizmet_adi,toplam_tutar,
              kdv_orani,kdv_tutari,matrah,tevkifat_orani,tevkifat_tutari,stopaj_orani,stopaj_tutari,
              muhasebe_kodu,karsi_hesap_kodu,kdv_hesap_kodu,pdf_dosya,pdf_dosya_adi,odeme_tarihi,odeme_durumu,
              odeme_dekontu,odeme_dekontu_adi,cari_id,vade_tarihi,aciklama,olusturma_tarihi,company_id,
              urun_id,depo_id,vehicle_plate,kdv1,kdv10,kdv20,oiv_tutari,otv_tutari,konaklama_vergisi,vergi_detay_json,
              fatura_tipi,para_birimi,doviz_kuru,doviz_tutari,gib_uuid,mahsup_satirlari,has_kkeg,iade_edilen_fatura_id
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [
        invId, cleanFaturaNo, n(f.faturaTarihi), n(f.tedarikciAdi), cleanVkn, n(f.malHizmetAdi), n(f.toplamTutar),
        n(f.kdvOrani), n(f.kdvTutari), n(f.matrah), n(f.tevkifatOrani), n(f.tevkifatTutari), n(f.stopajOrani), n(f.stopajTutari),
        n(f.muhasebeKodu), n(f.karsiHesapKodu), n(f.kdvHesapKodu), pdfPath, n(f.pdfDosyaAdi), n(f.odemeTarihi), n(f.odemeDurumu || 'odenmedi'),
        dekontPath, n(f.odemeDekontuAdi), n(f.cariId), n(f.vadeTarihi), n(f.aciklama), olusturmaTarihi, req.user.companyId,
        n(f.urunId), n(f.depoId), n(f.vehiclePlate),
        Number(f.kdv1) || 0, Number(f.kdv10) || 0, Number(f.kdv20) || 0,
        Number(f.oivTutari) || 0, Number(f.otvTutari) || 0, Number(f.konaklamaVergisi) || 0,
        typeof f.vergiDetayJson === 'string' ? f.vergiDetayJson : null,
        faturaTipiVal, f.paraBirimi || 'TRY', Number(f.dovizKuru) || 1, n(f.dovizTutari), cleanGibUuid,
        mahsupJson, hasKkegVal, n(f.iadeEdilenFaturaId)
      ]
    };

    const batchStmts = [insertInvStmt];
    let cariHareketId = null;
    if (n(f.cariId)) {
      cariHareketId = 'ch_' + uuidv4().replace(/-/g, '').slice(0, 16);
      const islemTuru = isIadeInv ? 'alis_iade' : 'alis_faturasi';
      const hareketTutar = parseFloat(f.toplamTutar) || 0;
      const aciklamaText = isIadeInv
        ? `Alış İade Faturası (${f.tedarikciAdi || ''})`
        : `Alış Faturası (${f.tedarikciAdi || ''})`;
      batchStmts.push({
        sql: 'INSERT INTO cari_hareketler (id,cari_id,tarih,islem_turu,tutar,aciklama,bagli_fatura_id,olusturma_tarihi,company_id) VALUES (?,?,?,?,?,?,?,?,?)',
        args: [
          cariHareketId, n(f.cariId), n(f.faturaTarihi) || olusturmaTarihi, islemTuru,
          hareketTutar, aciklamaText, invId, olusturmaTarihi, req.user.companyId
        ]
      });
    }

    await client.batch(batchStmts, 'write');

    const stokKalemleriAlis = f.stokKalemleri || [];
    if (stokKalemleriAlis.length === 0 && f.urunId && f.urunId !== 'yok' && f.urunId !== '') {
      stokKalemleriAlis.push({ urunId: f.urunId, miktar: 1, birimFiyat: parseFloat(f.matrah) || parseFloat(f.toplamTutar) || 0 });
    }

    if (stokKalemleriAlis.length > 0) {
      await stockSyncService.syncInvoiceStockMovements(req.user.companyId, {
        faturaId: invId,
        faturaTipi: 'alis',
        isIade: isIadeInv,
        items: stokKalemleriAlis,
        faturaNo: f.faturaNo,
        faturaTarihi: f.faturaTarihi,
        depoId: f.depoId,
        muhasebeKodu: f.muhasebeKodu,
        paraBirimi: f.paraBirimi || 'TRY',
        dovizKuru: Number(f.dovizKuru) || 1,
        otvTutari: Number(f.otvTutari) || 0
      }).catch(err => console.warn('Alış stok senkronizasyon hatası:', err.message));
    }

    res.json({ success: true, id: invId, cariHareketId });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
}

export async function updateAlisFatura(req, res) {
  const f = req.body;
  try {
    const exRs = await client.execute({
      sql: 'SELECT * FROM alis_faturalari WHERE id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    if (exRs.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Alış faturası bulunamadı.' });
    }
    const ex = exRs.rows[0];
    const pick = (incoming, oldVal) => (incoming !== undefined ? n(incoming) : oldVal);
    const pickNum = (incoming, oldVal) => (incoming !== undefined ? (incoming === null || incoming === '' ? 0 : Number(incoming) || 0) : oldVal);

    const nextMuhasebeKodu = pick(f.muhasebeKodu, ex.muhasebe_kodu);
    const isExpense = nextMuhasebeKodu && String(nextMuhasebeKodu).trim().startsWith('7');
    const folder = isExpense ? 'fisler' : 'faturalar';
    const pdfPath = f.pdfDosya !== undefined ? saveBase64File(f.pdfDosya, f.pdfDosyaAdi || (isExpense ? 'fis.jpg' : 'alis_faturasi.pdf'), folder) : ex.pdf_dosya;
    const dekontPath = f.odemeDekontu !== undefined ? saveBase64File(f.odemeDekontu, f.odemeDekontuAdi || 'dekont.pdf', 'dekontlar') : ex.odeme_dekontu;
    const mahsupJson = f.mahsupSatirlari !== undefined
      ? (f.mahsupSatirlari ? (typeof f.mahsupSatirlari === 'string' ? f.mahsupSatirlari : JSON.stringify(f.mahsupSatirlari)) : null)
      : ex.mahsup_satirlari;
    const hasKkegVal = f.hasKkeg !== undefined ? (f.hasKkeg ? 1 : 0) : ex.has_kkeg;

    const nextCariId = pick(f.cariId, ex.cari_id);
    const nextFaturaNo = pick(f.faturaNo, ex.fatura_no);
    const nextFaturaTarihi = pick(f.faturaTarihi, ex.fatura_tarihi);
    const nextTedarikciAdi = pick(f.tedarikciAdi, ex.tedarikci_adi);
    const nextToplamTutar = f.toplamTutar !== undefined ? (parseFloat(f.toplamTutar) || 0) : (parseFloat(ex.toplam_tutar) || 0);
    const nextFaturaTipi = pick(f.faturaTipi, ex.fatura_tipi) || 'SATIS';
    const isIadeInv = nextFaturaTipi === 'IADE';

    const sumRs = await client.execute({
      sql: 'SELECT COALESCE(SUM(tutar), 0) as total_odenen FROM fatura_tahsilatlar WHERE fatura_id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    const recordedPayments = parseFloat(sumRs.rows[0]?.total_odenen || 0);
    let nextOdemeDurumu = pick(f.odemeDurumu, ex.odeme_durumu) || 'odenmedi';
    let nextOdenen = recordedPayments;
    let nextKalan = Math.max(0, Math.round((nextToplamTutar - recordedPayments) * 100) / 100);

    if (recordedPayments === 0) {
      if (nextOdemeDurumu === 'odendi') {
        nextOdenen = nextToplamTutar;
        nextKalan = 0;
      } else {
        nextOdenen = 0;
        nextKalan = nextToplamTutar;
      }
    } else {
      nextOdemeDurumu = nextKalan <= 0.005 ? 'odendi' : 'kismi_odendi';
    }

    const nextParaBirimiAlis = pick(f.paraBirimi, ex.para_birimi) || 'TRY';
    const nextDovizKuruAlis = nextParaBirimiAlis !== 'TRY'
      ? (f.dovizKuru !== undefined ? Number(f.dovizKuru) : Number(ex.doviz_kuru))
      : (pickNum(f.dovizKuru, ex.doviz_kuru || 1) || 1);
    if (nextParaBirimiAlis !== 'TRY' && (!Number.isFinite(nextDovizKuruAlis) || nextDovizKuruAlis <= 0)) {
      return res.status(400).json({ success: false, message: 'Dövizli faturada geçerli ve pozitif bir döviz kuru zorunludur.' });
    }

    const alisBatch = [
      {
        sql: `UPDATE alis_faturalari SET
          odeme_tarihi=?, odeme_durumu=?, odenen_tutar=?, kalan_tutar=?,
          odeme_dekontu=?, odeme_dekontu_adi=?, pdf_dosya=?, pdf_dosya_adi=?,
          vehicle_plate=?, cari_id=?, urun_id=?, depo_id=?,
          fatura_no=?, fatura_tarihi=?, tedarikci_adi=?, tedarikci_vkn=?, mal_hizmet_adi=?,
          toplam_tutar=?, kdv_orani=?, kdv_tutari=?, matrah=?,
          tevkifat_orani=?, tevkifat_tutari=?, stopaj_orani=?, stopaj_tutari=?,
          kdv1=?, kdv10=?, kdv20=?, oiv_tutari=?, otv_tutari=?, konaklama_vergisi=?, vergi_detay_json=?,
          fatura_tipi=?, para_birimi=?, doviz_kuru=?, doviz_tutari=?,
          muhasebe_kodu=?, karsi_hesap_kodu=?, kdv_hesap_kodu=?,
          aciklama=?, vade_tarihi=?, mahsup_satirlari=?, has_kkeg=?, iade_edilen_fatura_id=?
        WHERE id=? AND company_id = ?`,
        args: [
          pick(f.odemeTarihi, ex.odeme_tarihi), nextOdemeDurumu, nextOdenen, nextKalan,
          dekontPath, pick(f.odemeDekontuAdi, ex.odeme_dekontu_adi), pdfPath, pick(f.pdfDosyaAdi, ex.pdf_dosya_adi),
          pick(f.vehiclePlate, ex.vehicle_plate), nextCariId, pick(f.urunId, ex.urun_id), pick(f.depoId, ex.depo_id),
          nextFaturaNo, nextFaturaTarihi, nextTedarikciAdi, pick(f.tedarikciVkn, ex.tedarikci_vkn), pick(f.malHizmetAdi, ex.mal_hizmet_adi),
          nextToplamTutar, pickNum(f.kdvOrani, ex.kdv_orani), pickNum(f.kdvTutari, ex.kdv_tutari), pickNum(f.matrah, ex.matrah),
          pick(f.tevkifatOrani, ex.tevkifat_orani), pickNum(f.tevkifatTutari, ex.tevkifat_tutari),
          pick(f.stopajOrani, ex.stopaj_orani), pickNum(f.stopajTutari, ex.stopaj_tutari),
          pickNum(f.kdv1, ex.kdv1), pickNum(f.kdv10, ex.kdv10), pickNum(f.kdv20, ex.kdv20),
          pickNum(f.oivTutari, ex.oiv_tutari), pickNum(f.otvTutari, ex.otv_tutari), pickNum(f.konaklamaVergisi, ex.konaklama_vergisi),
          f.vergiDetayJson !== undefined ? f.vergiDetayJson : ex.vergi_detay_json,
          nextFaturaTipi, nextParaBirimiAlis, nextDovizKuruAlis, pick(f.dovizTutari, ex.doviz_tutari),
          nextMuhasebeKodu, pick(f.karsiHesapKodu, ex.karsi_hesap_kodu), pick(f.kdvHesapKodu, ex.kdv_hesap_kodu),
          pick(f.aciklama, ex.aciklama), pick(f.vadeTarihi, ex.vade_tarihi), mahsupJson, hasKkegVal,
          pick(f.iadeEdilenFaturaId, ex.iade_edilen_fatura_id),
          req.params.id, req.user.companyId
        ]
      }
    ];

    // Cari Hareketler Senkronizasyonu (Atomik batch)
    const chTuru = isIadeInv ? 'alis_iade' : 'alis_faturasi';
    const exChRs = await client.execute({
      sql: `SELECT id FROM cari_hareketler WHERE bagli_fatura_id = ? AND company_id = ? AND islem_turu IN ('alis_faturasi', 'alis_iade') LIMIT 1`,
      args: [req.params.id, req.user.companyId]
    });

    if (nextCariId) {
      const chDesc = `Alış Faturası (${nextTedarikciAdi || nextFaturaNo || ''})`;
      if (exChRs.rows.length > 0) {
        alisBatch.push({
          sql: 'UPDATE cari_hareketler SET cari_id = ?, tarih = ?, islem_turu = ?, tutar = ?, aciklama = ? WHERE id = ? AND company_id = ?',
          args: [nextCariId, nextFaturaTarihi, chTuru, nextToplamTutar, chDesc, exChRs.rows[0].id, req.user.companyId]
        });
      } else {
        const chId = 'ch' + Date.now().toString() + Math.random().toString(36).substr(2, 5);
        alisBatch.push({
          sql: 'INSERT INTO cari_hareketler (id, cari_id, tarih, islem_turu, tutar, aciklama, bagli_fatura_id, olusturma_tarihi, company_id) VALUES (?,?,?,?,?,?,?,?,?)',
          args: [chId, nextCariId, nextFaturaTarihi, chTuru, nextToplamTutar, chDesc, req.params.id, new Date().toISOString().split('T')[0], req.user.companyId]
        });
      }

      if (recordedPayments === 0 && f.odemeDurumu !== undefined && f.odemeDurumu !== ex.odeme_durumu) {
        const quickPayRs = await client.execute({
          sql: `SELECT id FROM cari_hareketler WHERE bagli_fatura_id = ? AND company_id = ? AND islem_turu = 'odeme'`,
          args: [req.params.id, req.user.companyId]
        });
        if (nextOdemeDurumu === 'odendi' && quickPayRs.rows.length === 0) {
          const qpId = 'ch_qp_' + Date.now().toString() + Math.random().toString(36).substr(2, 4);
          alisBatch.push({
            sql: `INSERT INTO cari_hareketler (id, company_id, cari_id, tarih, islem_turu, tutar, aciklama, bagli_fatura_id, olusturma_tarihi)
                  VALUES (?, ?, ?, ?, 'odeme', ?, ?, ?, ?)`,
            args: [qpId, req.user.companyId, nextCariId, pick(f.odemeTarihi, ex.odeme_tarihi) || nextFaturaTarihi, nextToplamTutar, `${nextFaturaNo || ''} nolu fatura ödemesi`, req.params.id, new Date().toISOString().split('T')[0]]
          });
        } else if (nextOdemeDurumu === 'odenmedi' && quickPayRs.rows.length > 0) {
          alisBatch.push({
            sql: `DELETE FROM cari_hareketler WHERE bagli_fatura_id = ? AND company_id = ? AND islem_turu = 'odeme'`,
            args: [req.params.id, req.user.companyId]
          });
        }
      }
    } else if (exChRs.rows.length > 0) {
      alisBatch.push({
        sql: `DELETE FROM cari_hareketler WHERE bagli_fatura_id = ? AND company_id = ? AND islem_turu IN ('alis_faturasi', 'alis_iade')`,
        args: [req.params.id, req.user.companyId]
      });
    }

    await client.batch(alisBatch, 'write');

    if (f.stokKalemleri !== undefined || f.urunId !== undefined || f.muhasebeKodu !== undefined) {
      const stokKalemleriAlis = f.stokKalemleri || [];
      const effUrunId = pick(f.urunId, ex.urun_id);
      if (stokKalemleriAlis.length === 0 && effUrunId && effUrunId !== 'yok' && effUrunId !== '') {
        stokKalemleriAlis.push({ urunId: effUrunId, miktar: 1, birimFiyat: parseFloat(f.matrah ?? ex.matrah) || nextToplamTutar || 0 });
      }
      if (stokKalemleriAlis.length > 0) {
        await stockSyncService.syncInvoiceStockMovements(req.user.companyId, {
          faturaId: req.params.id,
          faturaTipi: 'alis',
          isIade: isIadeInv,
          items: stokKalemleriAlis,
          faturaNo: nextFaturaNo,
          faturaTarihi: nextFaturaTarihi,
          depoId: pick(f.depoId, ex.depo_id),
          muhasebeKodu: nextMuhasebeKodu,
          paraBirimi: pick(f.paraBirimi, ex.para_birimi) || 'TRY',
          dovizKuru: pickNum(f.dovizKuru, ex.doviz_kuru || 1) || 1,
          otvTutari: pickNum(f.otvTutari, ex.otv_tutari)
        }).catch(err => console.warn('Alış güncelleme stok senkronizasyon hatası:', err.message));
      } else if (f.stokKalemleri !== undefined || !stockSyncService.isStockAccount(nextMuhasebeKodu)) {
        await stockSyncService.removeInvoiceStockMovements(req.user.companyId, req.params.id)
          .catch(err => console.warn('Alış stok iptal hatası:', err.message));
      }
    }

    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
}

export async function deleteAlisFatura(req, res) {
  try {
    // Demirbaş bağlantısı varsa kullanıcı onayı olmadan silme (amortisman geçmişi korunur)
    const linkedAssets = await client.execute({
      sql: 'SELECT DISTINCT demirbas_id FROM demirbas_fatura_baglantilari WHERE fatura_id = ? AND company_id = ?',
      args: [req.params.id, req.user.companyId]
    });
    if (linkedAssets.rows.length > 0 && req.query.confirmDemirbas !== 'true') {
      return res.status(409).json({
        success: false,
        code: 'LINKED_DEMIRBAS',
        message: `Bu faturaya bağlı ${linkedAssets.rows.length} demirbaş kaydı bulunuyor. Amortisman geçmişi silinmeyecektir; devam etmek için onaylayın.`
      });
    }

    const [rs, pRs] = await Promise.all([
      client.execute({ sql: 'SELECT pdf_dosya, odeme_dekontu FROM alis_faturalari WHERE id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] }),
      client.execute({ sql: 'SELECT tutar, banka_id FROM fatura_tahsilatlar WHERE fatura_id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] })
    ]);
    if (rs.rows.length > 0) {
      const f = rs.rows[0];
      [f.pdf_dosya, f.odeme_dekontu].forEach(filePath => {
        if (filePath && typeof filePath === 'string' && filePath.startsWith('/uploads/')) {
          try {
            const diskFull = path.join(uploadsDir, filePath.replace(/^\/uploads\//, ''));
            if (fs.existsSync(diskFull)) fs.unlinkSync(diskFull);
          } catch { }
        }
      });
    }

    const batchStmts = [];
    for (const p of pRs.rows) {
      if (p.banka_id && p.banka_id !== 'nakit' && Number(p.tutar) > 0) {
        batchStmts.push({
          sql: 'UPDATE banka_hesaplari SET guncel_bakiye = COALESCE(guncel_bakiye, 0) + ? WHERE id = ? AND company_id = ?',
          args: [Number(p.tutar), p.banka_id, req.user.companyId]
        });
      }
    }

    await stockSyncService.removeInvoiceStockMovements(req.user.companyId, req.params.id, { forceClosedPeriod: true })
      .catch(err => console.warn('Alış silme stok iptal hatası:', err.message));

    batchStmts.push(
      { sql: 'DELETE FROM stok_hareketler WHERE bagli_fatura_id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] },
      { sql: 'DELETE FROM fatura_tahsilatlar WHERE fatura_id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] },
      { sql: 'DELETE FROM cari_hareketler WHERE bagli_fatura_id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] },
      { sql: 'DELETE FROM alis_faturalari WHERE id = ? AND company_id = ?', args: [req.params.id, req.user.companyId] }
    );

    await client.batch(batchStmts, 'write');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
}

// ==================== TEK TIKLA FATURA İADE AKIŞI (STOK GERİ ALMA + CARİ DÜZELTME) ====================
export async function createSatisIade(req, res) {
  try {
    const companyId = req.user.companyId;
    const origId = req.params.id;
    const { iadeTarihi, faturaNo, aciklama, kismiTutar } = req.body || {};
    const r2 = (v) => Math.round(((Number(v) || 0) + Number.EPSILON) * 100) / 100;

    const origRs = await client.execute({
      sql: 'SELECT * FROM satis_faturalari WHERE id = ? AND company_id = ?',
      args: [origId, companyId]
    });
    if (origRs.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Satış faturası bulunamadı.' });
    }
    const orig = origRs.rows[0];
    if ((orig.fatura_tipi || 'SATIS') === 'IADE') {
      return res.status(400).json({ success: false, message: 'İade faturasına tekrar iade oluşturulamaz.' });
    }

    const origTotal = Number(orig.alinan_ucret) || 0;
    const reqPartial = kismiTutar !== undefined && kismiTutar !== null && kismiTutar !== '' ? Number(kismiTutar) : null;
    if (reqPartial !== null && (!Number.isFinite(reqPartial) || reqPartial <= 0 || reqPartial > origTotal + 0.01)) {
      return res.status(400).json({ success: false, message: `Geçerli bir iade tutarı girin (0 - ${origTotal.toFixed(2)} TL).` });
    }

    const existingIade = await client.execute({
      sql: "SELECT COALESCE(SUM(alinan_ucret), 0) AS toplam, COUNT(*) AS cnt FROM satis_faturalari WHERE company_id = ? AND iade_edilen_fatura_id = ? AND fatura_tipi = 'IADE'",
      args: [companyId, origId]
    });
    const alreadyReturned = Number(existingIade.rows[0]?.toplam || 0);
    const returnTotal = reqPartial !== null ? r2(reqPartial) : r2(origTotal);

    if (alreadyReturned + returnTotal > origTotal + 0.02) {
      return res.status(409).json({
        success: false,
        message: `Bu faturadan daha önce ${alreadyReturned.toFixed(2)} TL iade edilmiş; kalan en fazla ${Math.max(0, origTotal - alreadyReturned).toFixed(2)} TL iade edilebilir.`
      });
    }

    const ratio = origTotal > 0 ? returnTotal / origTotal : 1;
    const returnMatrah = r2((Number(orig.matrah) || 0) * ratio);
    const returnKdv = r2((Number(orig.kdv_tutari) || 0) * ratio);
    const returnTevkifat = r2((Number(orig.tevkifat_tutari) || 0) * ratio);
    const returnStopaj = r2((Number(orig.stopaj_tutari) || 0) * ratio);
    const newId = `SIADE-${uuidv4().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    const islemTarihi = iadeTarihi || nowIso.slice(0, 10);
    const newFaturaNo = String(faturaNo || `IADE-${orig.fatura_no || origId.slice(0, 6)}`).trim();
    const note = aciklama || `${orig.fatura_no || origId} nolu satış faturası iadesi`;

    const stmts = [
      {
        sql: `INSERT INTO satis_faturalari (
                id, fatura_no, tc_vkn, ad, soyad, adres, kdv_orani, alinan_ucret, matrah, kdv_tutari,
                tevkifat_orani, tevkifat_tutari, stopaj_orani, stopaj_tutari, fatura_tarihi, odeme_durumu,
                cari_id, aciklama, olusturma_tarihi, company_id, urun_id, depo_id, muhasebe_kodu,
                fatura_tipi, para_birimi, doviz_kuru, doviz_tutari, iade_edilen_fatura_id, odenen_tutar, kalan_tutar
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)`,
        args: [
          newId, newFaturaNo, orig.tc_vkn, orig.ad, orig.soyad, orig.adres,
          orig.kdv_orani, returnTotal, returnMatrah, returnKdv,
          orig.tevkifat_orani, returnTevkifat, orig.stopaj_orani, returnStopaj,
          islemTarihi, 'odenmedi', orig.cari_id, note, nowIso, companyId,
          orig.urun_id, orig.depo_id, orig.muhasebe_kodu,
          'IADE', orig.para_birimi || 'TRY', orig.doviz_kuru || 1,
          orig.doviz_tutari ? r2(Number(orig.doviz_tutari) * ratio) : null,
          origId, returnTotal
        ]
      }
    ];

    if (orig.cari_id) {
      stmts.push({
        sql: `INSERT INTO cari_hareketler (id, cari_id, tarih, islem_turu, tutar, aciklama, bagli_fatura_id, olusturma_tarihi, company_id)
              VALUES (?, ?, ?, 'satis_iade', ?, ?, ?, ?, ?)`,
        args: [`ch_${newId}`, orig.cari_id, islemTarihi, returnTotal, note, newId, nowIso, companyId]
      });
    }

    await client.batch(stmts, 'write');

    // Stok geri alma (tam iade ve ürün/hareket bağlantısı varsa otomatik)
    let stockReversed = false;
    try {
      const movRs = await client.execute({
        sql: 'SELECT urun_id, depo_id, miktar, birim_fiyat FROM stok_hareketler WHERE company_id = ? AND bagli_fatura_id = ? AND iptal = 0',
        args: [companyId, origId]
      });
      if (movRs.rows.length > 0 && ratio > 0) {
        const iadeKalemler = movRs.rows.map(m => ({
          urunId: m.urun_id,
          depoId: m.depo_id,
          miktar: r2(Number(m.miktar) * ratio),
          birimFiyat: Number(m.birim_fiyat) || 0
        }));
        await stockSyncService.syncInvoiceStockMovements({
          companyId,
          faturaId: newId,
          faturaNo: newFaturaNo,
          faturaTarihi: islemTarihi,
          tip: 'SATIS',
          isIade: true,
          kalemler: iadeKalemler
        });
        stockReversed = true;
      }
    } catch (stokErr) {
      console.warn('[SatisIade] Stok geri alma uyarısı:', stokErr.message);
    }

    res.json({
      success: true,
      id: newId,
      faturaNo: newFaturaNo,
      tutar: returnTotal,
      stockReversed,
      message: `Satış iade faturası oluşturuldu (${newFaturaNo})${stockReversed ? ' ve stok geri alındı.' : '.'}`
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
}

export async function createAlisIade(req, res) {
  try {
    const companyId = req.user.companyId;
    const origId = req.params.id;
    const { iadeTarihi, faturaNo, aciklama, kismiTutar } = req.body || {};
    const r2 = (v) => Math.round(((Number(v) || 0) + Number.EPSILON) * 100) / 100;

    const origRs = await client.execute({
      sql: 'SELECT * FROM alis_faturalari WHERE id = ? AND company_id = ?',
      args: [origId, companyId]
    });
    if (origRs.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Alış faturası bulunamadı.' });
    }
    const orig = origRs.rows[0];
    if ((orig.fatura_tipi || 'SATIS') === 'IADE') {
      return res.status(400).json({ success: false, message: 'İade faturasına tekrar iade oluşturulamaz.' });
    }

    const origTotal = Number(orig.toplam_tutar) || 0;
    const reqPartial = kismiTutar !== undefined && kismiTutar !== null && kismiTutar !== '' ? Number(kismiTutar) : null;
    if (reqPartial !== null && (!Number.isFinite(reqPartial) || reqPartial <= 0 || reqPartial > origTotal + 0.01)) {
      return res.status(400).json({ success: false, message: `Geçerli bir iade tutarı girin (0 - ${origTotal.toFixed(2)} TL).` });
    }

    const existingIade = await client.execute({
      sql: "SELECT COALESCE(SUM(toplam_tutar), 0) AS toplam FROM alis_faturalari WHERE company_id = ? AND iade_edilen_fatura_id = ? AND fatura_tipi = 'IADE'",
      args: [companyId, origId]
    });
    const alreadyReturned = Number(existingIade.rows[0]?.toplam || 0);
    const returnTotal = reqPartial !== null ? r2(reqPartial) : r2(origTotal);

    if (alreadyReturned + returnTotal > origTotal + 0.02) {
      return res.status(409).json({
        success: false,
        message: `Bu faturadan daha önce ${alreadyReturned.toFixed(2)} TL iade edilmiş; kalan en fazla ${Math.max(0, origTotal - alreadyReturned).toFixed(2)} TL iade edilebilir.`
      });
    }

    const ratio = origTotal > 0 ? returnTotal / origTotal : 1;
    const returnMatrah = r2((Number(orig.matrah) || 0) * ratio);
    const returnKdv = r2((Number(orig.kdv_tutari) || 0) * ratio);
    const newId = `AIADE-${uuidv4().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    const islemTarihi = iadeTarihi || nowIso.slice(0, 10);
    const newFaturaNo = String(faturaNo || `IADE-${orig.fatura_no || origId.slice(0, 6)}`).trim();
    const note = aciklama || `${orig.fatura_no || origId} nolu alış faturası iadesi`;

    const stmts = [
      {
        sql: `INSERT INTO alis_faturalari (
                id, fatura_no, fatura_tarihi, tedarikci_adi, tedarikci_vkn, mal_hizmet_adi,
                toplam_tutar, kdv_orani, kdv_tutari, matrah, tevkifat_orani, tevkifat_tutari,
                stopaj_orani, stopaj_tutari, odeme_durumu, cari_id, aciklama, olusturma_tarihi,
                company_id, muhasebe_kodu, urun_id, depo_id, fatura_tipi, para_birimi, doviz_kuru,
                doviz_tutari, iade_edilen_fatura_id, odenen_tutar, kalan_tutar
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)`,
        args: [
          newId, newFaturaNo, islemTarihi, orig.tedarikci_adi, orig.tedarikci_vkn, orig.mal_hizmet_adi,
          returnTotal, orig.kdv_orani, returnKdv, returnMatrah,
          orig.tevkifat_orani, r2((Number(orig.tevkifat_tutari) || 0) * ratio),
          orig.stopaj_orani, r2((Number(orig.stopaj_tutari) || 0) * ratio),
          'odenmedi', orig.cari_id, note, nowIso, companyId,
          orig.muhasebe_kodu, orig.urun_id, orig.depo_id,
          'IADE', orig.para_birimi || 'TRY', orig.doviz_kuru || 1,
          orig.doviz_tutari ? r2(Number(orig.doviz_tutari) * ratio) : null,
          origId, returnTotal
        ]
      }
    ];

    if (orig.cari_id) {
      stmts.push({
        sql: `INSERT INTO cari_hareketler (id, cari_id, tarih, islem_turu, tutar, aciklama, bagli_fatura_id, olusturma_tarihi, company_id)
              VALUES (?, ?, ?, 'alis_iade', ?, ?, ?, ?, ?)`,
        args: [`ch_${newId}`, orig.cari_id, islemTarihi, returnTotal, note, newId, nowIso, companyId]
      });
    }

    await client.batch(stmts, 'write');

    let stockReversed = false;
    try {
      const movRs = await client.execute({
        sql: 'SELECT urun_id, depo_id, miktar, birim_fiyat FROM stok_hareketler WHERE company_id = ? AND bagli_fatura_id = ? AND iptal = 0',
        args: [companyId, origId]
      });
      if (movRs.rows.length > 0 && ratio > 0) {
        const iadeKalemler = movRs.rows.map(m => ({
          urunId: m.urun_id,
          depoId: m.depo_id,
          miktar: r2(Number(m.miktar) * ratio),
          birimFiyat: Number(m.birim_fiyat) || 0
        }));
        await stockSyncService.syncInvoiceStockMovements({
          companyId,
          faturaId: newId,
          faturaNo: newFaturaNo,
          faturaTarihi: islemTarihi,
          tip: 'ALIS',
          isIade: true,
          kalemler: iadeKalemler
        });
        stockReversed = true;
      }
    } catch (stokErr) {
      console.warn('[AlisIade] Stok geri alma uyarısı:', stokErr.message);
    }

    res.json({
      success: true,
      id: newId,
      faturaNo: newFaturaNo,
      tutar: returnTotal,
      stockReversed,
      message: `Alış iade faturası oluşturuldu (${newFaturaNo})${stockReversed ? ' ve stok geri alındı.' : '.'}`
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
}
