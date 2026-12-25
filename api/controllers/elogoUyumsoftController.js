import axios from 'axios';
import AdmZip from 'adm-zip';
import { verifyToken } from '../auth.js';
import { XMLParser } from 'fast-xml-parser';
import { v4 as uuidv4 } from 'uuid';
import { client } from '../db.js';
import { ElogoClient } from '../services/elogoClient.js';
import { UyumsoftClient } from '../services/uyumsoftClient.js';
import { UblBuilder } from '../services/ublBuilder.js';
import { autoInvoiceFetcher } from '../services/autoInvoiceFetcher.js';
import { stockSyncService } from '../services/stockSyncService.js';
import { evrenClient } from '../services/evrenClient.js';
import { saveBase64File, saveBufferFile, saveTextFile, getTextFileIfExists } from '../services/fileStorage.js';
import { xmlParser, n } from '../utils/shared.js';
import { createSpecialTaxAccumulator } from '../utils/ublTaxClassifier.js';
import { parseUblArchiveOrXmlAsync, parseUblDocument, extractXmlString } from '../services/ublParser.js';

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await worker(items[current], current);
    }
  });
  await Promise.all(runners);
  return results;
}

function isUblSubtotalKdv(taxCat, getText) {
  const schemeObj = taxCat?.['TaxScheme'] || {};
  const rawCode =
    schemeObj?.['TaxTypeCode']?.['#text'] ??
    schemeObj?.['TaxTypeCode'] ??
    schemeObj?.['ID']?.['#text'] ??
    schemeObj?.['ID'];
  const taxCode = String(getText(rawCode) || '').trim();
  const rawTaxName = `${getText(schemeObj?.['Name']) || ''} ${getText(taxCat?.['Name']) || ''}`
    .toLocaleUpperCase('tr-TR')
    .trim();

  if (taxCode === '0015' || taxCode === '15') return true;
  if (taxCode && taxCode !== '0015' && taxCode !== '15' && taxCode.toUpperCase() !== 'KDV') {
    return false;
  }

  // Vergi kodu boş bırakılmışsa isimden ÖİV / ÖTV / Konaklama / Telsiz / BTV olup olmadığını kontrol et
  if (
    /ÖİV|OIV|İLETİŞİM|ILETISIM|ÖTV|OTV|ÖZEL TÜKETİM|OZEL TUKETIM|KONAKLAMA|TELSİZ|TELSIZ|TÜKETİM VERGİSİ|TUKETIM VERGISI|BTV|DAMGA|BSMV|TRT/.test(
      rawTaxName
    )
  ) {
    return false;
  }

  return !rawTaxName || /KDV|KATMA DEĞER|KATMA DEGER/.test(rawTaxName);
}

export async function getIntegratorSettings(req, res) {
  try {
    const keys = [
      'active_integrator',
      'elogo_username', 'elogo_password', 'elogo_is_test',
      'uyumsoft_username', 'uyumsoft_password', 'uyumsoft_is_test'
    ];
    const placeholders = keys.map(() => '?').join(',');
    const rs = await client.execute({
      sql: `SELECT setting_key, setting_value FROM company_settings WHERE company_id = ? AND setting_key IN (${placeholders})`,
      args: [req.user.companyId, ...keys]
    });
    const settings = { elogo_is_test: 'false', uyumsoft_is_test: 'false', active_integrator: 'elogo' };
    for (const row of rs.rows) {
      settings[row.setting_key] = row.setting_value;
    }
    res.json({ success: true, settings });
  } catch (error) {
    console.error('Entegratör ayarları okuma hatası:', error);
    res.status(500).json({ success: false, message: 'Ayarlar okunamadı.' });
  }
}

export async function saveIntegratorSettings(req, res) {
  try {
    const {
      active_integrator,
      elogo_username, elogo_password, elogo_is_test,
      uyumsoft_username, uyumsoft_password, uyumsoft_is_test
    } = req.body;

    const settings = {
      active_integrator: active_integrator || 'elogo',
      elogo_username,
      elogo_password,
      elogo_is_test: elogo_is_test ? 'true' : 'false',
      uyumsoft_username,
      uyumsoft_password,
      uyumsoft_is_test: uyumsoft_is_test ? 'true' : 'false'
    };

    for (const [key, value] of Object.entries(settings)) {
      if (value === undefined) continue;
      await client.execute({
        sql: `INSERT INTO company_settings (company_id, setting_key, setting_value) VALUES (?, ?, ?)
              ON CONFLICT(company_id, setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
        args: [req.user.companyId, key, value]
      });
    }
    res.json({ success: true, message: 'Entegratör ayarları kaydedildi.' });
  } catch (error) {
    console.error('Entegratör ayarları kaydetme hatası:', error);
    res.status(500).json({ success: false, message: 'Ayarlar kaydedilemedi: ' + error.message });
  }
}

export async function getAutoSyncSettings(req, res) {
  try {
    const settings = await autoInvoiceFetcher.getCompanySettings(req.user.companyId);
    const logs = await autoInvoiceFetcher.getLogs(req.user.companyId, 25);
    res.json({ success: true, settings, logs });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
}

export async function saveAutoSyncSettings(req, res) {
  try {
    const updates = req.body;
    await autoInvoiceFetcher.saveCompanySettings(req.user.companyId, updates);
    res.json({ success: true, message: 'Otomatik tarama ayarları başarıyla kaydedildi.' });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
}

export async function runAutoSyncNow(req, res) {
  try {
    const result = await autoInvoiceFetcher.scanCompany(req.user.companyId, 'manual');
    const logs = await autoInvoiceFetcher.getLogs(req.user.companyId, 25);
    res.json({ ...result, logs });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
}

export async function getAutoSyncLogs(req, res) {
  try {
    const logs = await autoInvoiceFetcher.getLogs(req.user.companyId, 50);
    res.json({ success: true, logs });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
}

export async function sendElogoInvoice(req, res) {
  try {
    const faturaId = req.params.id;
    const companyId = req.user.companyId;

    // Fetch settings
    const keys = ['elogo_username', 'elogo_password', 'elogo_is_test'];
    const placeholders = keys.map(() => '?').join(',');
    const rsSettings = await client.execute({
      sql: `SELECT setting_key, setting_value FROM company_settings WHERE company_id = ? AND setting_key IN (${placeholders})`,
      args: [companyId, ...keys]
    });
    const settings = { elogo_is_test: 'false' };
    for (const row of rsSettings.rows) settings[row.setting_key] = row.setting_value;

    if (!settings.elogo_username || !settings.elogo_password) {
      return res.status(400).json({ success: false, message: 'Logo ayarları eksik. Lütfen önce ayarları yapın.' });
    }

    // Fetch Invoice
    const rsFatura = await client.execute({
      sql: 'SELECT * FROM satis_faturalari WHERE id = ? AND company_id = ?',
      args: [faturaId, companyId]
    });
    if (rsFatura.rows.length === 0) return res.status(404).json({ success: false, message: 'Fatura bulunamadı' });
    const faturaData = rsFatura.rows[0];

    // Fetch Customer
    const rsCari = await client.execute({
      sql: 'SELECT * FROM cariler WHERE id = ? AND company_id = ?',
      args: [faturaData.cari_id, companyId]
    });
    const customer = rsCari.rows[0] || {};

    // Fetch Company details (Supplier)
    const rsCompany = await client.execute({
      sql: 'SELECT * FROM companies WHERE id = ?',
      args: [companyId]
    });
    const supplier = rsCompany.rows[0] || {};

    // Fetch Items (satis_fatura_kalemleri tablosu yoksa faturaData'dan türet)
    const rsItems = await client.execute({
      sql: 'SELECT * FROM satis_fatura_kalemleri WHERE fatura_id = ?',
      args: [faturaId]
    }).catch(() => ({ rows: [] }));

    const customerVkn = String(customer.vkn_tckn || faturaData.tc_vkn || '11111111111').trim();
    const isIndividual = customerVkn.length === 11 && customerVkn !== '11111111111';

    // eLogo Client — önce GİB e-Fatura mükellefiyetini sorgula (e-Fatura vs e-Arşiv otomatik ayrım)
    const elogo = new ElogoClient(settings.elogo_username, settings.elogo_password, settings.elogo_is_test === 'true');
    let receiverAlias = null;
    let isEfaturaUser = false;
    try {
      const gibUserCheck = await elogo.checkGibUser(customerVkn);
      if (gibUserCheck?.isEInvoice) {
        isEfaturaUser = true;
        receiverAlias = gibUserCheck.alias || null;
      }
    } catch (chkErr) {
      console.warn('[eLogo] checkGibUser uyarısı, varsayılan senaryo kullanılacak:', chkErr.message);
    }

    const requestedScenario = String(req.body?.profileId || faturaData.fatura_senaryo || '').toUpperCase();
    const effectiveScenario = isEfaturaUser
      ? (requestedScenario === 'TEMELFATURA' ? 'TEMELFATURA' : 'TICARIFATURA')
      : 'EARSIVFATURA';
    const docType = isEfaturaUser ? 'EINVOICE' : 'EARCHIVE';

    const rawFaturaTipi = String(faturaData.fatura_tipi || 'SATIS').toUpperCase();
    const hasTevkifat = Number(faturaData.tevkifat_tutari || 0) > 0 || Boolean(faturaData.tevkifat_kodu);
    const effectiveFaturaTipi =
      rawFaturaTipi === 'IADE' && hasTevkifat
        ? 'TEVKIFATIADE'
        : (rawFaturaTipi === 'SATIS' && hasTevkifat ? 'TEVKIFAT' : rawFaturaTipi);

    const faturaObj = {
      fatura_no: faturaData.fatura_no || `FAT${Date.now()}`,
      fatura_tarihi: faturaData.fatura_tarihi || faturaData.tarih || new Date().toISOString(),
      fatura_senaryo: effectiveScenario,
      fatura_tipi: effectiveFaturaTipi,
      para_birimi: String(faturaData.para_birimi || 'TRY').toUpperCase(),
      doviz_kuru: Number(faturaData.doviz_kuru || 0),
      kdv_orani: faturaData.kdv_orani !== undefined && faturaData.kdv_orani !== null ? Number(faturaData.kdv_orani) : 20,
      tevkifat_orani: faturaData.tevkifat_orani,
      tevkifat_kodu: faturaData.tevkifat_kodu,
      istisna_kodu: faturaData.istisna_kodu || req.body?.istisnaKodu || '',
      istisna_aciklamasi: faturaData.istisna_aciklamasi || req.body?.istisnaAciklamasi || '',
      iade_fatura_no: faturaData.iade_edilen_fatura_id || req.body?.iadeFaturaNo || '',
      iade_fatura_tarihi: req.body?.iadeFaturaTarihi || '',
      toplam_tutar: Number(faturaData.matrah || faturaData.toplam_tutar || faturaData.alinan_ucret || 0),
      toplam_kdv_tutar: Number(faturaData.kdv_tutari || faturaData.toplam_kdv || 0),
      genel_toplam: Number(faturaData.alinan_ucret || faturaData.genel_toplam || 0)
    };

    const fullCustomerName = customer.unvan || `${faturaData.ad || ''} ${faturaData.soyad || ''}`.trim();
    const customerObj = {
      firma_adi: isIndividual ? '' : fullCustomerName,
      ad: isIndividual ? (faturaData.ad || fullCustomerName.split(/\s+/).slice(0, -1).join(' ') || fullCustomerName) : '',
      soyad: isIndividual ? (faturaData.soyad || fullCustomerName.split(/\s+/).slice(-1)[0] || '') : '',
      vkn: customerVkn,
      vergi_dairesi: customer.vergi_dairesi || '',
      adres: customer.adres || faturaData.adres || '',
      il: customer.il || '',
      ilce: customer.ilce || ''
    };

    const supplierObj = {
      firma_adi: supplier.name,
      vkn: supplier.tax_no || '11111111111',
      vergi_dairesi: supplier.tax_office || supplier.vergi_dairesi || 'Merkez',
      adres: supplier.address || ''
    };

    const items = rsItems.rows.length > 0 ? rsItems.rows.map(row => ({
      urun_adi: row.aciklama,
      miktar: Number(row.miktar || 0),
      birim: row.birim || 'C62',
      birim_fiyat: Number(row.birim_fiyat || 0),
      iskonto_tutari: Number(row.iskonto_tutari || 0),
      kdv_orani: row.kdv_orani !== undefined && row.kdv_orani !== null ? Number(row.kdv_orani) : faturaObj.kdv_orani,
      tevkifat_orani: row.tevkifat_orani || faturaData.tevkifat_orani,
      tevkifat_kodu: row.tevkifat_kodu || faturaData.tevkifat_kodu
    })) : [{
      urun_adi: faturaData.aciklama || 'Satış Hizmet/Ürün Bedeli',
      miktar: 1,
      birim: 'C62',
      birim_fiyat: Number(faturaData.matrah || faturaData.alinan_ucret || 0),
      kdv_orani: faturaObj.kdv_orani,
      tevkifat_orani: faturaData.tevkifat_orani,
      tevkifat_kodu: faturaData.tevkifat_kodu
    }];

    const ettn = uuidv4();
    const ublXml = UblBuilder.buildInvoiceXml(faturaObj, supplierObj, customerObj, items, ettn);

    // Zip XML
    const zip = new AdmZip();
    const xmlFilename = `${faturaObj.fatura_no}.xml`;
    zip.addFile(xmlFilename, Buffer.from(ublXml, 'utf8'));
    const zipBuffer = zip.toBuffer();
    const zipBase64 = zipBuffer.toString('base64');

    const sendRes = await elogo.sendDocument(docType, zipBase64, `${faturaObj.fatura_no}.zip`, receiverAlias).finally(() => {
      elogo.logout().catch(() => { });
    });

    if (sendRes.success) {
      await client.execute({
        sql: 'UPDATE satis_faturalari SET gib_uuid = ? WHERE id = ? AND company_id = ?',
        args: [ettn, faturaId, companyId]
      });
      return res.json({
        success: true,
        message: `Fatura eLogo üzerinden (${docType} / ${effectiveScenario}) başarıyla gönderildi.`,
        docType,
        profileId: effectiveScenario,
        invoiceTypeCode: effectiveFaturaTipi,
        refId: sendRes.refId,
        ettn
      });
    } else {
      return res.status(500).json({ success: false, message: sendRes.message });
    }

  } catch (error) {
    console.error('eLogo fatura gönderim hatası:', error);
    res.status(500).json({ success: false, message: 'Fatura gönderilemedi.' });
  }
}

export async function sendUyumsoftInvoice(req, res) {
  const faturaId = req.params.id;
  const companyId = req.user.companyId;
  const saveAsDraft = Boolean(req.body?.saveAsDraft);

  try {
    const settings = await getCompanySettings(companyId);
    if (!settings.uyumsoft_username || !settings.uyumsoft_password) {
      return res.status(400).json({ success: false, message: 'Uyumsoft entegratör ayarları eksik.' });
    }

    const rsFatura = await client.execute({
      sql: 'SELECT * FROM satis_faturalari WHERE id = ? AND company_id = ?',
      args: [faturaId, companyId]
    });
    if (rsFatura.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Fatura bulunamadı.' });
    }
    const faturaData = rsFatura.rows[0];

    const rsCari = await client.execute({
      sql: 'SELECT * FROM cariler WHERE id = ? AND company_id = ?',
      args: [faturaData.cari_id, companyId]
    });
    const customer = rsCari.rows[0] || {};

    const rsCompany = await client.execute({
      sql: 'SELECT * FROM companies WHERE id = ?',
      args: [companyId]
    });
    const supplier = rsCompany.rows[0] || {};

    const rsItems = await client.execute({
      sql: 'SELECT * FROM satis_fatura_kalemleri WHERE fatura_id = ?',
      args: [faturaId]
    }).catch(() => ({ rows: [] }));

    const customerVkn = String(customer.vkn_tckn || faturaData.tc_vkn || '11111111111').trim();
    const isIndividual = customerVkn.length === 11 && customerVkn !== '11111111111';

    const uyumsoft = new UyumsoftClient(
      settings.uyumsoft_username,
      settings.uyumsoft_password,
      settings.uyumsoft_is_test === 'true'
    );

    const gibUserCheck = await uyumsoft.checkGibUser(customerVkn);
    const isEfaturaUser = Boolean(gibUserCheck?.isEInvoice);
    const receiverAlias = gibUserCheck?.alias || null;

    const requestedScenario = String(req.body?.profileId || faturaData.fatura_senaryo || '').toUpperCase();
    const effectiveScenario = isEfaturaUser
      ? (requestedScenario === 'TEMELFATURA' ? 'TEMELFATURA' : 'TICARIFATURA')
      : 'EARSIVFATURA';
    const docType = isEfaturaUser ? 'EINVOICE' : 'EARCHIVE';

    const rawFaturaTipi = String(faturaData.fatura_tipi || 'SATIS').toUpperCase();
    const hasTevkifat = Number(faturaData.tevkifat_tutari || 0) > 0 || Boolean(faturaData.tevkifat_kodu);
    const effectiveFaturaTipi =
      rawFaturaTipi === 'IADE' && hasTevkifat
        ? 'TEVKIFATIADE'
        : (rawFaturaTipi === 'SATIS' && hasTevkifat ? 'TEVKIFAT' : rawFaturaTipi);

    const faturaObj = {
      fatura_no: faturaData.fatura_no || `FAT${Date.now()}`,
      fatura_tarihi: faturaData.fatura_tarihi || faturaData.tarih || new Date().toISOString(),
      fatura_senaryo: effectiveScenario,
      fatura_tipi: effectiveFaturaTipi,
      para_birimi: String(faturaData.para_birimi || 'TRY').toUpperCase(),
      doviz_kuru: Number(faturaData.doviz_kuru || 0),
      kdv_orani: faturaData.kdv_orani !== undefined && faturaData.kdv_orani !== null ? Number(faturaData.kdv_orani) : 20,
      tevkifat_orani: faturaData.tevkifat_orani,
      tevkifat_kodu: faturaData.tevkifat_kodu,
      istisna_kodu: faturaData.istisna_kodu || req.body?.istisnaKodu || '',
      istisna_aciklamasi: faturaData.istisna_aciklamasi || req.body?.istisnaAciklamasi || '',
      iade_fatura_no: faturaData.iade_edilen_fatura_id || req.body?.iadeFaturaNo || '',
      iade_fatura_tarihi: req.body?.iadeFaturaTarihi || '',
      toplam_tutar: Number(faturaData.matrah || faturaData.toplam_tutar || faturaData.alinan_ucret || 0),
      toplam_kdv_tutar: Number(faturaData.kdv_tutari || faturaData.toplam_kdv || 0),
      genel_toplam: Number(faturaData.alinan_ucret || faturaData.genel_toplam || 0)
    };

    const fullCustomerName = customer.unvan || `${faturaData.ad || ''} ${faturaData.soyad || ''}`.trim();
    const customerObj = {
      firma_adi: isIndividual ? '' : fullCustomerName,
      ad: isIndividual ? (faturaData.ad || fullCustomerName.split(/\s+/).slice(0, -1).join(' ') || fullCustomerName) : '',
      soyad: isIndividual ? (faturaData.soyad || fullCustomerName.split(/\s+/).slice(-1)[0] || '') : '',
      vkn: customerVkn,
      vergi_dairesi: customer.vergi_dairesi || '',
      adres: customer.adres || faturaData.adres || '',
      il: customer.il || '',
      ilce: customer.ilce || ''
    };

    const supplierObj = {
      firma_adi: supplier.name,
      vkn: supplier.tax_no || '11111111111',
      vergi_dairesi: supplier.tax_office || supplier.vergi_dairesi || 'Merkez',
      adres: supplier.address || ''
    };

    const items = rsItems.rows.length > 0 ? rsItems.rows.map(row => ({
      urun_adi: row.aciklama,
      miktar: Number(row.miktar || 0),
      birim: row.birim || 'C62',
      birim_fiyat: Number(row.birim_fiyat || 0),
      iskonto_tutari: Number(row.iskonto_tutari || 0),
      kdv_orani: row.kdv_orani !== undefined && row.kdv_orani !== null ? Number(row.kdv_orani) : faturaObj.kdv_orani,
      tevkifat_orani: row.tevkifat_orani || faturaData.tevkifat_orani,
      tevkifat_kodu: row.tevkifat_kodu || faturaData.tevkifat_kodu
    })) : [{
      urun_adi: faturaData.aciklama || 'Satış Hizmet/Ürün Bedeli',
      miktar: 1,
      birim: 'C62',
      birim_fiyat: Number(faturaData.matrah || faturaData.alinan_ucret || 0),
      kdv_orani: faturaObj.kdv_orani,
      tevkifat_orani: faturaData.tevkifat_orani,
      tevkifat_kodu: faturaData.tevkifat_kodu
    }];

    const ettn = uuidv4();
    const ublXml = UblBuilder.buildInvoiceXml(faturaObj, supplierObj, customerObj, items, ettn);

    const sendRes = await uyumsoft.sendDocument(ublXml, {
      isEArchive: !isEfaturaUser,
      targetAlias: receiverAlias,
      targetVkn: customerVkn,
      targetTitle: fullCustomerName,
      localDocumentId: faturaObj.fatura_no,
      saveAsDraft
    });

    if (sendRes.success) {
      await client.execute({
        sql: 'UPDATE satis_faturalari SET gib_uuid = ? WHERE id = ? AND company_id = ?',
        args: [sendRes.refId || ettn, faturaId, companyId]
      });
      return res.json({
        success: true,
        message: `Fatura Uyumsoft üzerinden (${docType} / ${effectiveScenario}${saveAsDraft ? ' - Taslak' : ''}) başarıyla gönderildi.`,
        docType,
        profileId: effectiveScenario,
        invoiceTypeCode: effectiveFaturaTipi,
        refId: sendRes.refId || ettn,
        invoiceNo: sendRes.invoiceNo || faturaObj.fatura_no,
        ettn
      });
    }
    return res.status(500).json({ success: false, message: sendRes.message });
  } catch (error) {
    console.error('Uyumsoft fatura gönderim hatası:', error);
    return res.status(500).json({ success: false, message: 'Fatura Uyumsoft üzerinden gönderilemedi.' });
  }
}

export async function getElogoGelenFaturalar(req, res) {
  try {
    const companyId = req.user.companyId;

    // Fetch settings
    const keys = ['elogo_username', 'elogo_password', 'elogo_is_test'];
    const placeholders = keys.map(() => '?').join(',');
    const rsSettings = await client.execute({
      sql: `SELECT setting_key, setting_value FROM company_settings WHERE company_id = ? AND setting_key IN (${placeholders})`,
      args: [companyId, ...keys]
    });
    const settings = { elogo_is_test: 'false' };
    for (const row of rsSettings.rows) settings[row.setting_key] = row.setting_value;

    if (!settings.elogo_username || !settings.elogo_password) {
      return res.status(400).json({ success: false, message: 'Logo ayarları eksik. Lütfen önce ayarları yapın.' });
    }

    const elogo = new ElogoClient(settings.elogo_username, settings.elogo_password, settings.elogo_is_test === 'true');

    let beginDate, endDate;
    if (req.query.baslangic && req.query.bitis) {
      beginDate = req.query.baslangic;
      endDate = req.query.bitis;
    } else {
      endDate = new Date().toISOString();
      const beginDateObj = new Date();
      beginDateObj.setDate(beginDateObj.getDate() - 30); // Last 30 days
      beginDate = beginDateObj.toISOString();
    }

    // opType = 2 for INCOMING, dateBy = 1 (Fatura Düzenleme Tarihi)
    const response = await elogo.getDocumentList('EINVOICE', beginDate, endDate, 2, 1);
    console.log('eLogo Gelen GetDocumentList response:', JSON.stringify(response, null, 2));

    if (!response.success) {
      return res.status(500).json({ success: false, message: response.message });
    }

    const docListRaw = response.data?.docList?.Document || response.data?.docList?.document || response.data?.GetDocumentListResult?.document || [];
    const documents = Array.isArray(docListRaw) ? docListRaw : (docListRaw ? [docListRaw] : []);

    const ublParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true, parseTagValue: false });

    // 1. Veritabanında zaten kayıtlı olan faturaları anında eşle
    const existingMap = new Map();
    try {
      const existingInvoicesRs = await client.execute({
        sql: 'SELECT id, fatura_no, fatura_tarihi, tedarikci_adi, tedarikci_vkn, toplam_tutar, matrah, kdv_orani, kdv_tutari, oiv_tutari, otv_tutari, konaklama_vergisi, tevkifat_tutari, stopaj_tutari, fatura_tipi, para_birimi, doviz_kuru, doviz_tutari, mal_hizmet_adi, aciklama, gib_uuid, luca_transferred_at FROM alis_faturalari WHERE company_id = ?',
        args: [companyId]
      });
      for (const row of existingInvoicesRs.rows) {
        if (row.gib_uuid) existingMap.set(String(row.gib_uuid).toLowerCase().trim(), row);
        if (row.fatura_no) existingMap.set(String(row.fatura_no).toLowerCase().trim(), row);
      }
    } catch (dbErr) {
      console.warn('Existing invoices check warning:', dbErr.message);
    }

    const fetchInvoiceDetails = async (doc) => {
      try {
        const uuid = doc.documentUuid || doc.uuid;
        const docId = doc.documentId || '';

        // Eğer veritabanımızda varsa ve vergi dağılımı tutarlıysa doğrudan veritabanından al;
        // eski kayıtta ÖİV/ÖTV KDV'ye karışmışsa (matrah * oran != kdv_tutari) XML'den yeniden çözüp onar!
        const exByUuid = uuid ? existingMap.get(String(uuid).toLowerCase().trim()) : null;
        const exByNo = docId ? existingMap.get(String(docId).toLowerCase().trim()) : null;
        const ex = exByUuid || exByNo;
        let needsTaxHealRow = null;
        if (ex) {
          const exPayable = parseFloat(ex.toplam_tutar) || 0;
          const exMatrah = parseFloat(ex.matrah) || 0;
          const exKdvOrani = ex.kdv_orani !== null && ex.kdv_orani !== undefined ? parseFloat(ex.kdv_orani) : 20;
          const exKdv = parseFloat(ex.kdv_tutari) || 0;
          const exOiv = parseFloat(ex.oiv_tutari) || 0;
          const exTevkifat = parseFloat(ex.tevkifat_tutari) || 0;
          const exStopaj = parseFloat(ex.stopaj_tutari) || 0;
          const expectedSimpleKdv = Math.round(((exMatrah * exKdvOrani) / 100) * 100) / 100;
          const sumMismatch = exPayable > 0 && Math.abs(exMatrah + exKdv + exOiv - exTevkifat - exStopaj - exPayable) > 0.5;
          const lumpedSpecialTax =
            exOiv === 0 && exMatrah > 0 && exKdv > 0 && Math.abs(exKdv - expectedSimpleKdv) > 1.5;

          if (!sumMismatch && !lumpedSpecialTax) {
            return {
              ...doc,
              faturaNo: ex.fatura_no || docId,
              uuid: ex.gib_uuid || uuid,
              senderName: ex.tedarikci_adi || 'Kayıtlı Cari',
              senderVkn: ex.tedarikci_vkn || '-',
              issueDate: ex.fatura_tarihi,
              payableAmount: exPayable,
              currencyCode: ex.para_birimi || 'TRY',
              paraBirimi: ex.para_birimi || 'TRY',
              dovizKuru: Number(ex.doviz_kuru) || 1,
              dovizTutari: ex.doviz_tutari ? Number(ex.doviz_tutari) : null,
              faturaTipi: ex.fatura_tipi || 'SATIS',
              matrah: exMatrah,
              kdvOrani: exKdvOrani,
              kdvTutari: exKdv,
              oivTutari: exOiv,
              otvTutari: Number(ex.otv_tutari) || 0,
              konaklamaVergisi: Number(ex.konaklama_vergisi) || 0,
              tevkifatTutari: exTevkifat,
              stopajTutari: exStopaj,
              faturaAciklama: ex.aciklama || ex.mal_hizmet_adi || 'Kayıtlı Alış Faturası',
              isAlreadySaved: true
            };
          }
          needsTaxHealRow = ex;
        }

        if (!uuid) return { ...doc, senderName: 'Geçersiz UUID', faturaNo: doc.documentId || '-' };

        const docDataRes = await elogo.getDocumentData(uuid);
        if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) {
          console.log(`GetDocumentData failed for UUID ${uuid}. Response:`, JSON.stringify(docDataRes));
          const errMsg = docDataRes.data?.GetDocumentDataResult?.resultMsg || docDataRes.message || 'Hata';
          return { ...doc, senderName: 'XML Alınamadı (' + errMsg + ')', faturaNo: doc.documentId || '-' };
        }

        const ublDoc = await parseUblArchiveOrXmlAsync(docDataRes.data.document.binaryData.Value, {
          direction: 'incoming',
          defaultDocNo: doc.documentId || '',
          uuid
        });
        if (!ublDoc) return { ...doc, senderName: 'Geçersiz XML', faturaNo: doc.documentId || '-' };

        if (needsTaxHealRow && !needsTaxHealRow.luca_transferred_at) {
          await client
            .execute({
              sql: `UPDATE alis_faturalari
                    SET matrah = ?, kdv_orani = ?, kdv_tutari = ?, kdv1 = ?, kdv10 = ?, kdv20 = ?, oiv_tutari = ?,
                        otv_tutari = ?, konaklama_vergisi = ?, vergi_detay_json = ?,
                        tevkifat_orani = ?, tevkifat_tutari = ?, stopaj_orani = ?, stopaj_tutari = ?,
                        fatura_tipi = ?, para_birimi = ?, doviz_kuru = ?, doviz_tutari = ?, toplam_tutar = ?
                    WHERE id = ? AND company_id = ?`,
              args: [
                ublDoc.matrah,
                ublDoc.kdvOrani,
                ublDoc.kdvTutari,
                ublDoc.kdv1,
                ublDoc.kdv10,
                ublDoc.kdv20,
                ublDoc.oivTutari,
                ublDoc.otvTutari,
                ublDoc.konaklamaVergisi,
                ublDoc.vergiDetayJson,
                String(ublDoc.tevkifatOrani || '0'),
                ublDoc.tevkifatTutari,
                String(ublDoc.stopajOrani || '0'),
                ublDoc.stopajTutari,
                ublDoc.faturaTipi,
                ublDoc.paraBirimi,
                ublDoc.dovizKuru,
                ublDoc.dovizTutari,
                ublDoc.payableAmount,
                needsTaxHealRow.id,
                companyId,
              ],
            })
            .catch((e) => console.warn('Auto tax heal warning:', e.message));
        }

        return {
          ...doc,
          ...ublDoc,
          currencyCode: 'TRY', // payableAmount/matrah TRY'ye dönüştürülmüştür; orijinal döviz paraBirimi/dovizTutari içindedir
          isAlreadySaved: Boolean(needsTaxHealRow)
        };
      } catch (err) {
        console.error('Invoice parse error for UUID', doc.documentUuid, err);
        return { ...doc, senderName: 'Hata', faturaNo: doc.documentId || '-' };
      }
    };

    const formattedDocs = await runWithConcurrency(documents, 10, fetchInvoiceDetails);
    await elogo.logout().catch(() => { });

    res.json({ success: true, veriler: formattedDocs, rawLogoResponse: response.data });
  } catch (error) {
    console.error('eLogo gelen faturalar hatası:', error);
    res.status(500).json({ success: false, message: 'Gelen faturalar alınamadı: ' + error.message });
  }
}

export async function getElogoGidenFaturalar(req, res) {
  try {
    const companyId = req.user.companyId;

    // Fetch settings
    const keys = ['elogo_username', 'elogo_password', 'elogo_is_test'];
    const placeholders = keys.map(() => '?').join(',');
    const rsSettings = await client.execute({
      sql: `SELECT setting_key, setting_value FROM company_settings WHERE company_id = ? AND setting_key IN (${placeholders})`,
      args: [companyId, ...keys]
    });
    const settings = { elogo_is_test: 'false' };
    for (const row of rsSettings.rows) settings[row.setting_key] = row.setting_value;

    if (!settings.elogo_username || !settings.elogo_password) {
      return res.status(400).json({ success: false, message: 'Logo ayarları eksik. Lütfen önce ayarları yapın.' });
    }

    const elogo = new ElogoClient(settings.elogo_username, settings.elogo_password, settings.elogo_is_test === 'true');

    let beginDate, endDate;
    if (req.query.baslangic && req.query.bitis) {
      beginDate = req.query.baslangic;
      endDate = req.query.bitis;
    } else {
      endDate = new Date().toISOString();
      const beginDateObj = new Date();
      beginDateObj.setDate(beginDateObj.getDate() - 30); // Last 30 days
      beginDate = beginDateObj.toISOString();
    }

    // opType = 1 for OUTBOX (e-Fatura + e-Arşiv giden satış faturalarının tamamını çek)
    const documents = [];
    const seenOutUuids = new Set();
    let lastRawResponse = null;
    for (const dType of ['EINVOICE', 'EARCHIVE']) {
      const response = await elogo.getDocumentList(dType, beginDate, endDate, 1, 1);
      if (!lastRawResponse) lastRawResponse = response.data;
      if (!response.success) continue;
      const docListRaw = response.data?.docList?.Document || response.data?.docList?.document || response.data?.GetDocumentListResult?.document || [];
      const arr = Array.isArray(docListRaw) ? docListRaw : (docListRaw ? [docListRaw] : []);
      for (const d of arr) {
        const u = String(d.documentUuid || d.uuid || '').trim();
        if (u && seenOutUuids.has(u.toLowerCase())) continue;
        if (u) seenOutUuids.add(u.toLowerCase());
        documents.push({ ...d, _docType: dType });
      }
    }

    const fetchInvoiceDetails = async (doc) => {
      try {
        const uuid = doc.documentUuid || doc.uuid;
        if (!uuid) return { ...doc, senderName: 'Geçersiz UUID', faturaNo: doc.documentId || '-' };

        const docDataRes = await elogo.getDocumentData(uuid, doc._docType || null);
        if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) {
          console.log(`GetDocumentData failed for UUID ${uuid}. Response:`, JSON.stringify(docDataRes));
          const errMsg = docDataRes.data?.GetDocumentDataResult?.resultMsg || docDataRes.message || 'Hata';
          return { ...doc, senderName: 'XML Alınamadı (' + errMsg + ')', faturaNo: doc.documentId || '-' };
        }

        const ublDoc = await parseUblArchiveOrXmlAsync(docDataRes.data.document.binaryData.Value, {
          direction: 'outgoing',
          defaultDocNo: doc.documentId || '',
          uuid
        });
        if (!ublDoc) return { ...doc, senderName: 'Geçersiz XML', faturaNo: doc.documentId || '-' };

        return {
          ...doc,
          ...ublDoc,
          currencyCode: 'TRY'
        };
      } catch (err) {
        console.error('Invoice parse error for UUID', doc.documentUuid, err);
        return { ...doc, senderName: 'Hata', faturaNo: doc.documentId || '-' };
      }
    };

    const formattedDocs = await runWithConcurrency(documents, 10, fetchInvoiceDetails);
    await elogo.logout().catch(() => { });

    res.json({ success: true, veriler: formattedDocs, rawLogoResponse: lastRawResponse });
  } catch (error) {
    console.error('eLogo giden faturalar hatası:', error);
    res.status(500).json({ success: false, message: 'Giden faturalar alınamadı: ' + error.message });
  }
}

export async function getUyumsoftGidenFaturalar(req, res) {
  try {
    let { baslangic, bitis } = req.query; let beginDate = baslangic; let endDate = bitis;

    if (!beginDate || !endDate) {
      endDate = new Date().toISOString();
      const beginDateObj = new Date();
      beginDateObj.setDate(beginDateObj.getDate() - 30); // Son 30 gün
      beginDate = beginDateObj.toISOString();
    }

    const keys = ['uyumsoft_username', 'uyumsoft_password', 'uyumsoft_is_test'];
    const placeholders = keys.map(() => '?').join(',');

    const rs = await client.execute({
      sql: `SELECT setting_key, setting_value FROM company_settings WHERE company_id = ? AND setting_key IN (${placeholders})`,
      args: [req.user.companyId, ...keys]
    });

    const settings = { uyumsoft_is_test: 'false' };
    rs.rows.forEach(r => { settings[r.setting_key] = r.setting_value; });

    if (!settings.uyumsoft_username || !settings.uyumsoft_password) {
      return res.status(400).json({ success: false, message: 'Uyumsoft bilgileri eksik' });
    }

    const uyumsoft = new UyumsoftClient(settings.uyumsoft_username, settings.uyumsoft_password, settings.uyumsoft_is_test === 'true');
    const response = await uyumsoft.getDocumentList('EINVOICE', beginDate, endDate, 1 /* OUTBOX */);

    if (!response.success) {
      return res.status(500).json({ success: false, message: response.message });
    }

    const docListRaw = response.data?.docList?.Document || [];
    const documents = Array.isArray(docListRaw) ? docListRaw : (docListRaw ? [docListRaw] : []);

    const ublParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true, parseTagValue: false });

    const fetchInvoiceDetails = async (doc) => {
      try {
        if (doc.isPrePopulated) return doc;

        const uuid = doc.documentUuid || doc.uuid;
        if (!uuid) return { ...doc, senderName: 'Geçersiz UUID', faturaNo: doc.documentId || '-' };

        const docDataRes = await uyumsoft.getDocumentData(uuid, 1);
        if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) {
          return { ...doc, senderName: 'XML Alınamadı', faturaNo: doc.documentId || '-' };
        }

        const ublDoc = await parseUblArchiveOrXmlAsync(docDataRes.data.document.binaryData.Value, {
          direction: 'outgoing',
          defaultDocNo: doc.documentId || '',
          uuid
        });
        if (!ublDoc) return { ...doc, senderName: 'Geçersiz XML', faturaNo: doc.documentId || '-' };

        return {
          ...doc,
          ...ublDoc,
          currencyCode: 'TRY'
        };
      } catch (err) {
        return { ...doc, senderName: 'Hata', faturaNo: doc.documentId || '-' };
      }
    };

    const formattedDocs = await runWithConcurrency(documents, 10, fetchInvoiceDetails);
    res.json({ success: true, veriler: formattedDocs, rawLogoResponse: response.data });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Giden faturalar alınamadı: ' + error.message });
  }
}

export async function getUyumsoftGidenEsmm(req, res) {
  try {
    let { baslangic, bitis } = req.query; let beginDate = baslangic; let endDate = bitis;

    if (!beginDate || !endDate) {
      endDate = new Date().toISOString();
      const beginDateObj = new Date();
      beginDateObj.setDate(beginDateObj.getDate() - 30); // Son 30 gün
      beginDate = beginDateObj.toISOString();
    }

    const keys = ['uyumsoft_username', 'uyumsoft_password', 'uyumsoft_is_test'];
    const placeholders = keys.map(() => '?').join(',');

    const rs = await client.execute({
      sql: `SELECT setting_key, setting_value FROM company_settings WHERE company_id = ? AND setting_key IN (${placeholders})`,
      args: [req.user.companyId, ...keys]
    });

    const settings = { uyumsoft_is_test: 'false' };
    rs.rows.forEach(r => { settings[r.setting_key] = r.setting_value; });

    if (!settings.uyumsoft_username || !settings.uyumsoft_password) {
      return res.status(400).json({ success: false, message: 'Uyumsoft bilgileri eksik' });
    }

    const uyumsoft = new UyumsoftClient(settings.uyumsoft_username, settings.uyumsoft_password, settings.uyumsoft_is_test === 'true');
    const response = await uyumsoft.getVoucherList(beginDate, endDate, 1 /* OUTBOX */);

    if (!response.success) {
      return res.status(500).json({ success: false, message: response.message });
    }

    const docListRaw = response.data?.docList?.Document || [];
    const documents = Array.isArray(docListRaw) ? docListRaw : (docListRaw ? [docListRaw] : []);

    // Uyumsoft getVoucherList already sets isPrePopulated=true and populates the fields
    res.json({ success: true, veriler: documents, rawLogoResponse: response.data });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Giden makbuzlar alınamadı: ' + error.message });
  }
}

export async function getElogoFaturaPdf(req, res) {
  try {
    // We don't have token in header since it's a window.open call. Let's get it from query if needed,
    // but for simplicity we can allow it if the uuid is valid. Ideally, verify token from req.query.token.
    const { uuid } = req.params;
    if (!uuid) return res.status(400).send('UUID eksik');

    // Auth check via query token
    const token = req.query.token;
    if (!token) return res.status(401).send('Yetkisiz');
    const decoded = verifyToken(token);
    if (!decoded) return res.status(401).send('Geçersiz veya süresi dolmuş token');

    // Ayarları getir
    const settingsRes = await client.execute({
      sql: 'SELECT setting_key, setting_value FROM company_settings WHERE company_id = ?',
      args: [decoded.companyId]
    });
    const settings = settingsRes.rows.reduce((acc, row) => ({ ...acc, [row.setting_key]: row.setting_value }), {});

    if (!settings.elogo_username || !settings.elogo_password) {
      return res.status(400).send('Logo ayarları eksik.');
    }

    const elogo = new ElogoClient(settings.elogo_username, settings.elogo_password, settings.elogo_is_test === 'true');
    const docDataRes = await elogo.getDocumentPdf(uuid);

    if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) {
      return res.status(404).send('PDF bulunamadı veya Logo reddetti.');
    }

    const base64Data = docDataRes.data.document.binaryData.Value;
    const buffer = Buffer.from(base64Data, 'base64');

    // Check if it's a zip (PK)
    if (buffer[0] === 0x50 && buffer[1] === 0x4B) {
      const zip = new AdmZip(buffer);
      const zipEntries = zip.getEntries();
      const pdfEntry = zipEntries.find(e => e.entryName.toLowerCase().endsWith('.pdf'));

      if (pdfEntry) {
        return res.json({ success: true, base64: pdfEntry.getData().toString('base64'), filename: `${uuid}.pdf` });
      } else {
        return res.status(404).json({ success: false, message: 'ZIP içinde PDF bulunamadı.' });
      }
    }

    // If it's already a PDF (starts with %PDF)
    return res.json({ success: true, base64: buffer.toString('base64'), filename: `${uuid}.pdf` });
  } catch (error) {
    console.error('PDF indirme hatası:', error);
    res.status(500).json({ success: false, message: 'Sunucu hatası: ' + error.message });
  }
}

export async function getUyumsoftEsmmPdf(req, res) {
  try {
    const { uuid } = req.params;
    if (!uuid) return res.status(400).send('UUID eksik');

    const token = req.query.token;
    if (!token) return res.status(401).send('Yetkisiz');
    const decoded = verifyToken(token);
    if (!decoded) return res.status(401).send('Geçersiz veya süresi dolmuş token');

    const keys = ['uyumsoft_username', 'uyumsoft_password', 'uyumsoft_is_test'];
    const placeholders = keys.map(() => '?').join(',');
    const rsSettings = await client.execute({
      sql: `SELECT setting_key, setting_value FROM company_settings WHERE company_id = ? AND setting_key IN (${placeholders})`,
      args: [decoded.companyId, ...keys]
    });
    const settings = { uyumsoft_is_test: 'false' };
    for (const row of rsSettings.rows) settings[row.setting_key] = row.setting_value;

    if (!settings.uyumsoft_username || !settings.uyumsoft_password) {
      return res.status(400).send('Logo ayarları eksik.');
    }

    const elogo = new UyumsoftClient(settings.uyumsoft_username, settings.uyumsoft_password, settings.uyumsoft_is_test === 'true');
    const docDataRes = await elogo.getVoucherPdf(uuid);

    if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) {
      return res.status(404).send('PDF bulunamadı veya sunucu reddetti.');
    }

    const base64Data = docDataRes.data.document.binaryData.Value;
    const buffer = Buffer.from(base64Data, 'base64');

    if (buffer[0] === 0x50 && buffer[1] === 0x4B) {
      const zip = new AdmZip(buffer);
      const zipEntries = zip.getEntries();
      const pdfEntry = zipEntries.find(e => e.entryName.toLowerCase().endsWith('.pdf'));

      if (pdfEntry) {
        return res.json({ success: true, base64: pdfEntry.getData().toString('base64'), filename: `${uuid}.pdf` });
      }
    }

    return res.json({ success: true, base64: buffer.toString('base64'), filename: `${uuid}.pdf` });
  } catch (error) {
    console.error('ESMM PDF indirme hatası:', error);
    res.status(500).json({ success: false, message: 'Sunucu hatası: ' + error.message });
  }
}

export async function getUyumsoftGelenFaturalar(req, res) {
  try {
    const companyId = req.user.companyId;

    // Fetch settings
    const keys = ['uyumsoft_username', 'uyumsoft_password', 'uyumsoft_is_test'];
    const placeholders = keys.map(() => '?').join(',');
    const rsSettings = await client.execute({
      sql: `SELECT setting_key, setting_value FROM company_settings WHERE company_id = ? AND setting_key IN (${placeholders})`,
      args: [companyId, ...keys]
    });
    const settings = { uyumsoft_is_test: 'false' };
    for (const row of rsSettings.rows) settings[row.setting_key] = row.setting_value;

    if (!settings.uyumsoft_username || !settings.uyumsoft_password) {
      return res.status(400).json({ success: false, message: 'Logo ayarları eksik. Lütfen önce ayarları yapın.' });
    }

    const elogo = new UyumsoftClient(settings.uyumsoft_username, settings.uyumsoft_password, settings.uyumsoft_is_test === 'true');

    let beginDate, endDate;
    if (req.query.baslangic && req.query.bitis) {
      beginDate = req.query.baslangic;
      endDate = req.query.bitis;
    } else {
      endDate = new Date().toISOString();
      const beginDateObj = new Date();
      beginDateObj.setDate(beginDateObj.getDate() - 30); // Last 30 days
      beginDate = beginDateObj.toISOString();
    }

    const response = await elogo.getDocumentList('EINVOICE', beginDate, endDate, 2);
    console.log('Uyumsoft GetDocumentList response:', JSON.stringify(response, null, 2));

    if (!response.success) {
      return res.status(500).json({ success: false, message: response.message });
    }

    // response.data contains the list of documents
    const docListRaw = response.data?.docList?.Document || response.data?.docList?.document || response.data?.GetDocumentListResult?.document || [];
    const documents = Array.isArray(docListRaw) ? docListRaw : (docListRaw ? [docListRaw] : []);

    // Sadece başarılı olanları (veya parse edilebilenleri) dönelim

    const ublParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true, parseTagValue: false });

    // Concurrency limit for requests to avoid Logo rate limiting
    const fetchInvoiceDetails = async (doc) => {
      try {
        if (doc.isPrePopulated) {
          // Uyumsoft Makbuz/Outbox provides info directly in the list, skip XML fetch
          return doc;
        }

        const uuid = doc.documentUuid || doc.uuid;
        if (!uuid) return { ...doc, senderName: 'Geçersiz UUID', faturaNo: doc.documentId || '-' };

        const docDataRes = await elogo.getDocumentData(uuid, 2);
        if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) {
          const errMsg = docDataRes.data?.GetDocumentDataResult?.resultMsg || docDataRes.message || 'Hata';
          return { ...doc, senderName: 'XML Alınamadı (' + errMsg + ')', faturaNo: doc.documentId || '-' };
        }

        const ublDoc = await parseUblArchiveOrXmlAsync(docDataRes.data.document.binaryData.Value, {
          direction: 'incoming',
          defaultDocNo: doc.documentId || '',
          uuid
        });
        if (!ublDoc) return { ...doc, senderName: 'Geçersiz XML', faturaNo: doc.documentId || '-' };

        return {
          ...doc,
          ...ublDoc,
          currencyCode: 'TRY'
        };
      } catch (err) {
        console.error('Invoice parse error for UUID', doc.documentUuid, err);
        return { ...doc, senderName: 'Hata', faturaNo: doc.documentId || '-' };
      }
    };

    const formattedDocs = await runWithConcurrency(documents, 10, fetchInvoiceDetails);

    res.json({ success: true, veriler: formattedDocs, rawLogoResponse: response.data });
  } catch (error) {
    console.error('Uyumsoft gelen faturalar hatası:', error);
    res.status(500).json({ success: false, message: 'Gelen faturalar alınamadı: ' + error.message });
  }
}

export async function getUyumsoftFaturaPdf(req, res) {
  try {
    // We don't have token in header since it's a window.open call. Let's get it from query if needed,
    // but for simplicity we can allow it if the uuid is valid. Ideally, verify token from req.query.token.
    const { uuid } = req.params;
    if (!uuid) return res.status(400).send('UUID eksik');

    // Auth check via query token
    const token = req.query.token;
    if (!token) return res.status(401).send('Yetkisiz');
    const decoded = verifyToken(token);
    if (!decoded) return res.status(401).send('Geçersiz veya süresi dolmuş token');

    // Ayarları getir
    const settingsRes = await client.execute({
      sql: 'SELECT setting_key, setting_value FROM company_settings WHERE company_id = ?',
      args: [decoded.companyId]
    });
    const settings = settingsRes.rows.reduce((acc, row) => ({ ...acc, [row.setting_key]: row.setting_value }), {});

    if (!settings.uyumsoft_username || !settings.uyumsoft_password) {
      return res.status(400).send('Logo ayarları eksik.');
    }

    const elogo = new UyumsoftClient(settings.uyumsoft_username, settings.uyumsoft_password, settings.uyumsoft_is_test === 'true');
    const docDataRes = await elogo.getDocumentPdf(uuid);

    if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) {
      return res.status(404).send('PDF bulunamadı veya Logo reddetti.');
    }

    const base64Data = docDataRes.data.document.binaryData.Value;
    const buffer = Buffer.from(base64Data, 'base64');

    // Check if it's a zip (PK)
    if (buffer[0] === 0x50 && buffer[1] === 0x4B) {
      const zip = new AdmZip(buffer);
      const zipEntries = zip.getEntries();
      const pdfEntry = zipEntries.find(e => e.entryName.toLowerCase().endsWith('.pdf'));

      if (pdfEntry) {
        return res.json({ success: true, base64: pdfEntry.getData().toString('base64'), filename: `${uuid}.pdf` });
      } else {
        return res.status(404).json({ success: false, message: 'ZIP içinde PDF bulunamadı.' });
      }
    }

    // If it's already a PDF (starts with %PDF)
    return res.json({ success: true, base64: buffer.toString('base64'), filename: `${uuid}.pdf` });
  } catch (error) {
    console.error('PDF indirme hatası:', error);
    res.status(500).json({ success: false, message: 'Sunucu hatası: ' + error.message });
  }
}

export async function cronSyncElogo(req, res) {
  if (!process.env.CRON_SECRET) {
    return res.status(503).json({ success: false, message: 'CRON_SECRET ortam değişkeni tanımlı değil.' });
  }
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }

  try {
    const rsCompanies = await client.execute(`
      SELECT company_id 
      FROM company_settings 
      WHERE setting_key = 'elogo_username' AND setting_value IS NOT NULL AND setting_value != ''
    `);

    const companyIds = rsCompanies.rows.map(r => r.company_id);
    const endDate = new Date().toISOString();
    const beginDateObj = new Date();
    beginDateObj.setDate(beginDateObj.getDate() - 2);
    const beginDate = beginDateObj.toISOString();

    let totalSynced = 0;

    for (const companyId of companyIds) {
      let elogo = null;
      try {
        const keys = ['elogo_username', 'elogo_password', 'elogo_is_test'];
        const placeholders = keys.map(() => '?').join(',');
        const rsSettings = await client.execute({
          sql: `SELECT setting_key, setting_value FROM company_settings WHERE company_id = ? AND setting_key IN (${placeholders})`,
          args: [companyId, ...keys]
        });
        const settings = { elogo_is_test: 'false' };
        for (const row of rsSettings.rows) settings[row.setting_key] = row.setting_value;
        if (!settings.elogo_username || !settings.elogo_password) continue;

        const compRs = await client.execute({ sql: 'SELECT company_type FROM companies WHERE id = ?', args: [companyId] });
        const isIsletme = String(compRs.rows[0]?.company_type || '').toUpperCase().includes('İŞLETME') ||
          String(compRs.rows[0]?.company_type || '').toUpperCase().includes('ISLETME');

        elogo = new ElogoClient(settings.elogo_username, settings.elogo_password, settings.elogo_is_test === 'true');
        const response = await elogo.getDocumentList('EINVOICE', beginDate, endDate, 2);
        if (!response.success) continue;

        const docListRaw = response.data?.docList?.Document || response.data?.docList?.document || response.data?.GetDocumentListResult?.document || [];
        const documents = Array.isArray(docListRaw) ? docListRaw : (docListRaw ? [docListRaw] : []);

        for (const doc of documents) {
          try {
            const uuid = doc.documentUuid || doc.uuid;
            const docNo = doc.documentId || '';
            if (!uuid) continue;

            if (await autoInvoiceFetcher._isInvoiceExists(companyId, uuid, docNo, 'alis')) continue;

            const docDataRes = await elogo.getDocumentData(uuid);
            if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) continue;

            const ublDoc = await parseUblArchiveOrXmlAsync(docDataRes.data.document.binaryData.Value, {
              direction: 'incoming',
              defaultDocNo: docNo,
              uuid
            });
            if (!ublDoc) continue;
            if (await autoInvoiceFetcher._isInvoiceExists(companyId, uuid, ublDoc.faturaNo, 'alis', ublDoc.tedarikciVkn)) continue;

            // PDF'i kalıcı depolamaya kaydet (ham Base64 ile DB'yi şişirme)
            try {
              const pdfRes = await elogo.getDocumentPdf(uuid);
              if (pdfRes.success && pdfRes.data?.document?.binaryData?.Value) {
                const pBuffer = Buffer.from(pdfRes.data.document.binaryData.Value, 'base64');
                if (pBuffer.length > 4 && pBuffer[0] === 0x50 && pBuffer[1] === 0x4B) {
                  const pZip = new AdmZip(pBuffer);
                  const pEntry = pZip.getEntries().find(e => e.entryName.toLowerCase().endsWith('.pdf'));
                  if (pEntry) {
                    ublDoc.pdfDosya = saveBufferFile(pEntry.getData(), `${uuid}.pdf`, 'faturalar');
                    ublDoc.pdfDosyaAdi = `${uuid}.pdf`;
                  }
                } else {
                  ublDoc.pdfDosya = saveBufferFile(pBuffer, `${uuid}.pdf`, 'faturalar');
                  ublDoc.pdfDosyaAdi = `${uuid}.pdf`;
                }
              }
            } catch (pdfErr) {
              console.warn('Cron PDF fetch warning:', pdfErr.message);
            }

            await autoInvoiceFetcher._saveIncomingInvoice(companyId, ublDoc, isIsletme);
            totalSynced++;
          } catch (docErr) {
            console.warn(`Cron doc error (${doc?.documentUuid}):`, docErr.message);
          }
        }
      } catch (err) {
        console.error(`Cron error for company ${companyId}:`, err);
      } finally {
        if (elogo) await elogo.logout().catch(() => { });
      }
    }

    res.json({ success: true, message: `Cron tamamlandı. ${totalSynced} fatura aktarıldı.` });
  } catch (error) {
    console.error('Cron genel hatası:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}

function parseElogoXmlTaxes(xmlText) {
  const ublDoc = parseUblDocument(xmlText, { direction: 'incoming' });
  if (!ublDoc) return null;
  return {
    faturaNo: ublDoc.faturaNo,
    senderVkn: ublDoc.senderVkn === '-' ? '' : ublDoc.senderVkn,
    matrah: ublDoc.matrah,
    kdvOrani: ublDoc.kdvOrani,
    kdvTutari: ublDoc.kdvTutari,
    kdv1: ublDoc.kdv1,
    kdv10: ublDoc.kdv10,
    kdv20: ublDoc.kdv20,
    oivTutari: ublDoc.oivTutari,
    otvTutari: ublDoc.otvTutari,
    konaklamaVergisi: ublDoc.konaklamaVergisi,
    vergiDetayJson: ublDoc.vergiDetayJson,
    payableAmount: ublDoc.payableAmount,
  };
}

export async function recheckElogoInvoices(req, res) {
  try {
    const { startDate, endDate } = req.body || {};
    if (!startDate || !endDate) {
      return res.status(400).json({ success: false, message: 'Başlangıç ve bitiş tarihi gereklidir.' });
    }

    const settingsRes = await client.execute({
      sql: 'SELECT setting_key, setting_value FROM company_settings WHERE company_id = ?',
      args: [req.user.companyId]
    });
    const settings = settingsRes.rows.reduce((acc, row) => ({ ...acc, [row.setting_key]: row.setting_value }), {});
    if (!settings.elogo_username || !settings.elogo_password) {
      return res.status(400).json({ success: false, message: 'Bu şirket için e-Logo kullanıcı adı/şifre ayarlanmamış.' });
    }

    const dbRes = await client.execute({
      sql: 'SELECT id, fatura_no, fatura_tarihi, tedarikci_adi, tedarikci_vkn, toplam_tutar, matrah, kdv_orani, kdv_tutari, kdv1, kdv10, kdv20, oiv_tutari, gib_uuid, luca_transferred_at FROM alis_faturalari WHERE company_id = ? AND fatura_tarihi >= ? AND fatura_tarihi <= ?',
      args: [req.user.companyId, startDate, endDate]
    });

    const elogo = new ElogoClient(settings.elogo_username, settings.elogo_password, settings.elogo_is_test === 'true');

    // e-Logo 30 günden uzun aralıkları reddedebildiği için tarih aralığını 25 günlük parçalara böl
    const docs = [];
    const seenDocKeys = new Set();
    let elogoWarning = null;
    const sDate = new Date(startDate);
    const eDate = new Date(endDate);
    let cursor = new Date(sDate);

    while (cursor <= eDate) {
      const chunkEnd = new Date(cursor);
      chunkEnd.setDate(chunkEnd.getDate() + 25);
      if (chunkEnd > eDate) chunkEnd.setTime(eDate.getTime());

      const bStr = `${cursor.toISOString().split('T')[0]}T00:00:00`;
      const eStr = `${chunkEnd.toISOString().split('T')[0]}T23:59:59`;
      const docListRes = await elogo.getDocumentList('EINVOICE', bStr, eStr, 2, 1);

      if (!docListRes.success) {
        elogoWarning = docListRes.message || 'e-Logo liste alınamadı';
      } else {
        const resMeta = docListRes.data?.GetDocumentListResult;
        if (resMeta && resMeta.resultCode !== undefined && Number(resMeta.resultCode) !== 1 && resMeta.resultMsg) {
          elogoWarning = resMeta.resultMsg;
        }
        const docListRaw = docListRes.data?.docList?.Document || docListRes.data?.docList?.document || docListRes.data?.GetDocumentListResult?.document || [];
        const chunkArr = Array.isArray(docListRaw) ? docListRaw : (docListRaw ? [docListRaw] : []);
        for (const d of chunkArr) {
          const key = String(d.documentUuid || d.uuid || d.documentId || '').toLowerCase().trim();
          if (key && !seenDocKeys.has(key)) {
            seenDocKeys.add(key);
            docs.push(d);
          }
        }
      }

      cursor = new Date(chunkEnd);
      cursor.setDate(cursor.getDate() + 1);
    }

    const diffs = [];
    let checkedCount = 0;

    await runWithConcurrency(dbRes.rows, 8, async (dbInv) => {
      const dbNo = String(dbInv.fatura_no || '').trim();
      const dbNoLower = dbNo.toLowerCase();
      const dbUuidLower = String(dbInv.gib_uuid || '').trim().toLowerCase();
      const dbVkn = String(dbInv.tedarikci_vkn || '').trim();
      if (!dbNo && !dbUuidLower) return;

      const matchedDoc = docs.find(d => {
        const dId = String(d.documentId || '').trim().toLowerCase();
        const dUuid = String(d.documentUuid || d.uuid || '').trim().toLowerCase();
        return (dbUuidLower && dUuid === dbUuidLower) || (dbNoLower && (dId === dbNoLower || dUuid === dbNoLower));
      });

      const docUuid = dbInv.gib_uuid || matchedDoc?.documentUuid || matchedDoc?.uuid;
      if (!docUuid) return;

      try {
        const docDataRes = await elogo.getDocumentData(docUuid);
        if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) return;
        const xmlText = extractXmlString(docDataRes.data.document.binaryData.Value);
        if (!xmlText) return;

        const parsed = parseElogoXmlTaxes(xmlText);
        if (!parsed) return;
        if (parsed.senderVkn && dbVkn && parsed.senderVkn !== dbVkn) return;

        checkedCount++;
        const oldMatrah = Number(dbInv.matrah) || 0;
        const oldKdvOrani = Number(dbInv.kdv_orani) || 0;
        const oldKdvTutari = Number(dbInv.kdv_tutari) || 0;
        let oldKdv1 = Number(dbInv.kdv1) || 0;
        let oldKdv10 = Number(dbInv.kdv10) || 0;
        let oldKdv20 = Number(dbInv.kdv20) || 0;
        const oldOiv = Number(dbInv.oiv_tutari) || 0;

        if (oldKdv1 === 0 && oldKdv10 === 0 && oldKdv20 === 0 && oldKdvTutari > 0) {
          if (oldKdvOrani === 1) oldKdv1 = oldKdvTutari;
          else if (oldKdvOrani === 8 || oldKdvOrani === 10) oldKdv10 = oldKdvTutari;
          else if (oldKdvOrani === 18 || oldKdvOrani === 20) oldKdv20 = oldKdvTutari;
        }

        const hasDiff =
          Math.abs(oldMatrah - parsed.matrah) > 0.05 ||
          oldKdvOrani !== parsed.kdvOrani ||
          Math.abs(oldKdvTutari - parsed.kdvTutari) > 0.05 ||
          Math.abs(oldKdv1 - parsed.kdv1) > 0.05 ||
          Math.abs(oldKdv10 - parsed.kdv10) > 0.05 ||
          Math.abs(oldKdv20 - parsed.kdv20) > 0.05 ||
          Math.abs(oldOiv - parsed.oivTutari) > 0.05;

        if (hasDiff) {
          diffs.push({
            id: dbInv.id,
            faturaNo: dbNo,
            faturaTarihi: dbInv.fatura_tarihi,
            tedarikciAdi: dbInv.tedarikci_adi,
            tedarikciVkn: dbVkn,
            toplamTutar: Number(dbInv.toplam_tutar) || parsed.payableAmount,
            lucaTransferredAt: dbInv.luca_transferred_at || null,
            eski: {
              matrah: oldMatrah,
              kdvOrani: oldKdvOrani,
              kdvTutari: oldKdvTutari,
              kdv1: oldKdv1,
              kdv10: oldKdv10,
              kdv20: oldKdv20,
              oivTutari: oldOiv,
            },
            yeni: {
              matrah: parsed.matrah,
              kdvOrani: parsed.kdvOrani,
              kdvTutari: parsed.kdvTutari,
              kdv1: parsed.kdv1,
              kdv10: parsed.kdv10,
              kdv20: parsed.kdv20,
              oivTutari: parsed.oivTutari,
              otvTutari: parsed.otvTutari,
              konaklamaVergisi: parsed.konaklamaVergisi,
              vergiDetayJson: parsed.vergiDetayJson,
            }
          });
        }
      } catch (innerErr) {
        console.warn('Recheck parse warning:', dbNo, innerErr.message);
      }
    });

    await elogo.logout().catch(() => { });

    res.json({
      success: true,
      dbCount: dbRes.rows.length,
      elogoDocCount: docs.length,
      elogoWarning,
      checkedCount,
      diffCount: diffs.length,
      diffs
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
}

export async function applyRecheckAlisFaturalari(req, res) {
  try {
    const { updates } = req.body || {};
    if (!Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ success: false, message: 'Güncellenecek fatura bulunamadı.' });
    }

    let updatedCount = 0;
    for (const u of updates) {
      if (!u.id) continue;
      await client.execute({
        sql: `UPDATE alis_faturalari
              SET matrah = ?, kdv_orani = ?, kdv_tutari = ?, kdv1 = ?, kdv10 = ?, kdv20 = ?, oiv_tutari = ?,
                  otv_tutari = COALESCE(?, otv_tutari), konaklama_vergisi = COALESCE(?, konaklama_vergisi),
                  vergi_detay_json = COALESCE(?, vergi_detay_json)
              WHERE id = ? AND company_id = ?`,
        args: [
          Number(u.matrah) || 0,
          Number(u.kdvOrani) || 0,
          Number(u.kdvTutari) || 0,
          Number(u.kdv1) || 0,
          Number(u.kdv10) || 0,
          Number(u.kdv20) || 0,
          Number(u.oivTutari) || 0,
          u.otvTutari !== undefined ? Number(u.otvTutari) || 0 : null,
          u.konaklamaVergisi !== undefined ? Number(u.konaklamaVergisi) || 0 : null,
          u.vergiDetayJson !== undefined ? u.vergiDetayJson : null,
          u.id,
          req.user.companyId
        ]
      });
      updatedCount++;
    }

    res.json({ success: true, updatedCount });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
}
