import axios from 'axios';
import AdmZip from 'adm-zip';
import { v4 as uuidv4 } from 'uuid';
import { client } from '../db.js';
import { createFaturaClient } from '../fatura-client.js';
import { gibSessionManager } from '../gibSessionManager.js';
import { dijitalGibClient } from '../services/dijitalGibClient.js';
import { getTextFileIfExists, saveTextFile } from '../services/fileStorage.js';
import { xmlParser } from '../utils/shared.js';
import { parseUblArchiveOrXmlAsync } from '../services/ublParser.js';

function formatGIBTime(d) {
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

async function getGibInvoiceDetails(client, token, uuid, signed) {
  const downloadUrl = client.getDownloadURL(token, uuid, { signed: signed !== false });

  let xmlContent = null;
  let htmlContent = null;

  try {
    const zipResponse = await axios.get(downloadUrl, {
      responseType: 'arraybuffer',
      headers: client.buildHeaders()
    });
    const zip = new AdmZip(Buffer.from(zipResponse.data));
    const zipEntries = zip.getEntries();
    
    const xmlEntry = zipEntries.find(entry => entry.entryName.endsWith('.xml'));
    if (xmlEntry) {
      xmlContent = xmlEntry.getData().toString('utf8');
    } else {
      const htmlEntry = zipEntries.find(entry => entry.entryName.endsWith('.html') || entry.entryName.endsWith('.htm'));
      if (htmlEntry) htmlContent = htmlEntry.getData().toString('utf8');
    }
  } catch (zipErr) {
    // ZIP okunamadı, doğrudan HTML alınacak
  }

  if (!xmlContent && !htmlContent) {
    htmlContent = await client.getInvoiceHTML(token, uuid, { signed: signed !== false });
  }
  
  if (!xmlContent && !htmlContent) {
    throw new Error('Fatura detayı (XML veya HTML) alınamadı.');
  }

  let parsedData = { success: true, tutar: 0, matrah: 0, kdvTutari: 0, tevkifatTutari: 0, stopajTutari: 0, aliciVknTckn: '', aliciUnvan: '' };
  
  if (xmlContent) {
    const ublDoc = await parseUblArchiveOrXmlAsync(xmlContent, { direction: 'outgoing', uuid });
    if (ublDoc) {
      parsedData = {
        success: true,
        tutar: ublDoc.payableAmount,
        matrah: ublDoc.matrah,
        kdvOrani: ublDoc.kdvOrani,
        kdvTutari: ublDoc.kdvTutari,
        tevkifatTutari: ublDoc.tevkifatTutari,
        stopajTutari: ublDoc.stopajTutari,
        faturaTipi: ublDoc.faturaTipi,
        paraBirimi: ublDoc.paraBirimi,
        dovizKuru: ublDoc.dovizKuru,
        dovizTutari: ublDoc.dovizTutari,
        aliciVknTckn: ublDoc.aliciVkn === '-' ? '' : ublDoc.aliciVkn,
        aliciUnvan: ublDoc.aliciAdi === 'Bilinmiyor' ? '' : ublDoc.aliciAdi,
        faturaAciklama: ublDoc.faturaAciklama,
        items: ublDoc.items || [],
        rawXml: xmlContent
      };
    } else {
      throw new Error('XML formatı standart UBL-TR değil.');
    }
  } else if (htmlContent) {
    const parseAmount = (str) => {
      if (!str) return 0;
      let clean = str.replace(/[^\d\.,]/g, '');
      if (!clean) return 0;
      if (clean.includes(',') && clean.includes('.')) {
        if (clean.lastIndexOf(',') > clean.lastIndexOf('.')) {
          clean = clean.replace(/\./g, '').replace(/,/g, '.');
        } else {
          clean = clean.replace(/,/g, '');
        }
      } else if (clean.includes(',')) {
        clean = clean.replace(/,/g, '.');
      }
      return parseFloat(clean) || 0;
    };

    const rows = [];
    const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch;
    while ((trMatch = trRegex.exec(htmlContent)) !== null) {
      const tdRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;
      const tds = [];
      let tdMatch;
      while ((tdMatch = tdRegex.exec(trMatch[1])) !== null) {
        const text = tdMatch[1].replace(/<[^>]+>/g, '').trim();
        if (text) tds.push(text);
      }
      if (tds.length >= 2) {
        rows.push(tds);
      }
    }

    const summaryRows = rows.filter(r => r.length <= 4);

    const extractAmount = (keywords, excludeKeywords = []) => {
      // 1. Önce summaryRows içinde (kısa satırlar)
      for (const tds of summaryRows) {
        const allExceptLast = tds.slice(0, -1).join(' ');
        const amountCell = tds[tds.length - 1];
        const matchesKeyword = keywords.some(k => new RegExp(k, 'i').test(allExceptLast));
        const matchesExclude = excludeKeywords.some(k => new RegExp(k, 'i').test(allExceptLast));
        if (matchesKeyword && !matchesExclude) {
          const val = parseAmount(amountCell);
          if (val > 0) return val;
        }
      }
      // 2. Tüm satırlar içinde
      for (const tds of rows) {
        const allExceptLast = tds.slice(0, -1).join(' ');
        const amountCell = tds[tds.length - 1];
        const matchesKeyword = keywords.some(k => new RegExp(k, 'i').test(allExceptLast));
        const matchesExclude = excludeKeywords.some(k => new RegExp(k, 'i').test(allExceptLast));
        if (matchesKeyword && !matchesExclude && !allExceptLast.includes('=')) {
          const val = parseAmount(amountCell);
          if (val > 0) return val;
        }
      }
      // 3. Doğrudan HTML regex eşleşmesi
      for (const kw of keywords) {
        const regex = new RegExp(kw + '[\\s\\S]{0,120}?([0-9]{1,3}(?:\\.[0-9]{3})*,[0-9]{2}|[0-9]+(?:\\.[0-9]{2}))', 'i');
        const match = htmlContent.match(regex);
        if (match && match[1]) {
          const val = parseAmount(match[1]);
          if (val > 0) return val;
        }
      }
      return 0;
    };

    parsedData.tutar = extractAmount(['Ödenecek Tutar', 'Genel Toplam']);
    parsedData.matrah = extractAmount(['Mal Hizmet Toplam', 'Tevkifata Tabi İşlem Tutarı']);
    parsedData.kdvTutari = extractAmount(['Hesaplanan KDV'], ['Tevkifat', 'Tevkifata Tabi', 'İade']);
    parsedData.tevkifatTutari = extractAmount(['KDV Tevkifat']);
    parsedData.stopajTutari = extractAmount(['STOPAJ', 'KV. STOPAJ']);
    parsedData.rawHtml = htmlContent;
  }

  return parsedData;
}

export async function gibCreateDraft(req, res) {
  const { credentials, invoice, autoSign } = req.body;
  if (!credentials?.username || !credentials?.password)
    return res.status(400).json({ success: false, message: 'GİB kullanıcı adı ve şifre gereklidir.' });
  if (!invoice)
    return res.status(400).json({ success: false, message: 'Fatura verisi eksik.' });

  const vknStr = String(invoice.vknTckn || '').trim().replace(/\D/g, '');
  if (!vknStr || (vknStr.length !== 10 && vknStr.length !== 11) || /^0+$/.test(vknStr)) {
    return res.status(400).json({ success: false, message: 'Geçerli bir VKN (10 hane) veya TCKN (11 hane) zorunludur.' });
  }
  const companyId = req.user?.company_id ?? null;

  const parseTevkifatOran = (raw) => {
    if (raw === undefined || raw === null || raw === '') return { multiplier: 0, percent: 0 };
    const str = String(raw).trim().replace(',', '.');
    if (str.includes('/')) {
      const [numStr, denStr] = str.split('/');
      const num = parseFloat(numStr);
      const den = parseFloat(denStr);
      if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
        const multiplier = Math.min(1, num / den);
        return { multiplier, percent: Math.round(multiplier * 100) };
      }
      return { multiplier: 0, percent: 0 };
    }
    const n = parseFloat(str);
    if (!Number.isFinite(n) || n <= 0) return { multiplier: 0, percent: 0 };
    if (n < 10) {
      return { multiplier: n / 10, percent: Math.round(n * 10) };
    }
    if (n <= 100) {
      return { multiplier: n / 100, percent: Math.round(n) };
    }
    return { multiplier: 0, percent: 0 };
  };

  const rootKdvRate =
    invoice.kdvOrani !== undefined && invoice.kdvOrani !== null && invoice.kdvOrani !== '' && Number.isFinite(Number(invoice.kdvOrani))
      ? Number(invoice.kdvOrani)
      : 20;
  const rootTev = parseTevkifatOran(invoice.tevkifatOrani);
  const rootIsTevkifat =
    invoice.faturaTipi === 'TEVKIFAT' ||
    invoice.faturaTipi === 'TEVKIFATIADE' ||
    rootTev.multiplier > 0 ||
    parseFloat(invoice.tevkifatTutari) > 0 ||
    Boolean(invoice.tevkifatKodu);

  let subtotal = 0;
  let vatAmount = 0;
  let tevkifatAmount = 0;
  let stopajAmount = 0;

  let items = [];
  if (invoice.kalemler && invoice.kalemler.length > 0) {
    items = invoice.kalemler.map(k => {
      const qty = parseFloat(k.miktar) || 1;
      let price = parseFloat(k.birimFiyat) || 0;
      const rawVatRate = k.kdvOrani !== undefined && k.kdvOrani !== null && k.kdvOrani !== '' ? parseFloat(k.kdvOrani) : NaN;
      const vatRate = Number.isFinite(rawVatRate) ? rawVatRate : rootKdvRate;
      
      if (invoice.kdvDahil) {
        price = price / (1 + (vatRate / 100));
      }

      const itemMatrah = qty * price;
      const itemKdv = itemMatrah * (vatRate / 100);
      
      let itemTev = parseTevkifatOran(k.tevkifatOrani);
      if (itemTev.multiplier === 0 && rootIsTevkifat) {
        itemTev = rootTev.multiplier > 0 ? rootTev : { multiplier: 0, percent: 0 };
      }
      const itemTevkifat = itemKdv * itemTev.multiplier;
      
      const stopajRate = parseFloat(invoice.stopajOrani) || 0;
      const itemStopaj = itemMatrah * (stopajRate / 100);

      subtotal += itemMatrah;
      vatAmount += itemKdv;
      tevkifatAmount += itemTevkifat;
      stopajAmount += itemStopaj;

      // Tevkifat kodu boşsa ama tevkifat oranı varsa varsayılan 616 (Diğer Hizmetler) ata
      let itemTevkifatKodu = k.tevkifatKodu || '';
      if (itemTev.multiplier > 0 && !itemTevkifatKodu) {
        itemTevkifatKodu = invoice.tevkifatKodu || '616';
      }

      return {
        name: k.ad || 'Hizmet',
        quantity: qty,
        unitPrice: price,
        price: price,
        VATRate: vatRate,
        VATAmount: itemKdv,
        tevkifatKodu: itemTevkifatKodu,
        tevkifatOrani: itemTev.percent,
        tevkifatAmount: itemTevkifat,
        stopajRate: stopajRate,
        stopajAmount: itemStopaj,
        stopajTipi: invoice.stopajTipi || '',
        unitType: k.birim || 'C62'
      };
    });
  } else {
    const matrah = invoice.kdvDahil ? invoice.tutar / (1 + rootKdvRate / 100) : invoice.tutar;
    const itemKdv = matrah * (rootKdvRate / 100);
    
    const itemTev = rootTev;
    const itemTevkifat = itemKdv * itemTev.multiplier;
    
    const stopajRate = parseFloat(invoice.stopajOrani) || 0;
    const itemStopaj = matrah * (stopajRate / 100);

    subtotal = matrah;
    vatAmount = itemKdv;
    tevkifatAmount = itemTevkifat;
    stopajAmount = itemStopaj;

    const tevkifatKodu = (itemTev.multiplier > 0) ? (invoice.tevkifatKodu || '616') : '';

    items = [{
      name: invoice.aciklama || 'Hizmet / Mal Bedeli',
      quantity: 1,
      unitPrice: matrah,
      price: matrah,
      VATRate: rootKdvRate,
      VATAmount: itemKdv,
      tevkifatKodu: tevkifatKodu,
      tevkifatOrani: itemTev.percent,
      tevkifatAmount: itemTevkifat,
      stopajRate: stopajRate,
      stopajAmount: itemStopaj,
      stopajTipi: invoice.stopajTipi || '',
      unitType: 'C62'
    }];
  }

  const grandTotalInclVAT = subtotal + vatAmount;
  const paymentTotal = subtotal + vatAmount - stopajAmount - tevkifatAmount;

  const now = new Date();
  let formattedGibDate = '';
  if (invoice.faturaTarihi) {
    const raw = String(invoice.faturaTarihi).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
      const p = raw.split('T')[0].split('-');
      formattedGibDate = `${p[2]}/${p[1]}/${p[0]}`;
    } else if (/^\d{2}[./-]\d{2}[./-]\d{4}/.test(raw)) {
      const p = raw.split(/[./-]/);
      formattedGibDate = `${p[0]}/${p[1]}/${p[2]}`;
    } else {
      const d = new Date(raw);
      if (!isNaN(d.getTime())) {
        formattedGibDate = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
      }
    }
  }
  if (!formattedGibDate) {
    formattedGibDate = `${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
  }
  
  // TEVKIFATIADE korunur; aksi halde tevkifat tutarı/tipi varsa TEVKIFAT yapılır
  const isTevkifat = tevkifatAmount > 0 || invoice.faturaTipi === 'TEVKIFAT';
  const effectiveInvoiceType =
    invoice.faturaTipi === 'TEVKIFATIADE'
      ? 'TEVKIFATIADE'
      : (isTevkifat ? 'TEVKIFAT' : (invoice.faturaTipi || 'SATIS'));

  // VKN/TCKN Ayrımı: 10 haneli VKN için sadece Unvan, 11 haneli TCKN için Ad/Soyad
  const isCorporate = vknStr.length === 10 && vknStr !== '11111111111';
  const fullRecipientTitle = `${invoice.ad || ''} ${invoice.soyad || ''}`.trim();

  const invoiceDetails = {
    uuid: invoice.gibUuid || invoice.uuid || '',
    date: formattedGibDate,
    time: formatGIBTime(now),
    taxIDOrTRID: vknStr,
    title: isCorporate ? fullRecipientTitle : (vknStr === '11111111111' ? (fullRecipientTitle || 'NİHAİ TÜKETİCİ') : ''),
    name: isCorporate ? '' : (invoice.ad || ''),
    surname: isCorporate ? '' : (invoice.soyad || ''),
    invoiceType: effectiveInvoiceType,
    stopajTipi: stopajAmount > 0 ? (invoice.stopajTipi || 'V0003') : '',
    hangiTip: "5000/30000",
    fullAddress: invoice.adres || 'Adres Bulunmuyor',
    district: invoice.ilce || '',
    city: invoice.il || '',
    country: invoice.ulke || 'Türkiye',
    taxOffice: invoice.vergiDairesi || '',
    items: items,
    subtotal: subtotal,
    grandTotal: subtotal,
    totalVAT: vatAmount,
    totalStopaj: stopajAmount,
    totalTevkifat: tevkifatAmount,
    gelirVergisiOrani: parseFloat(invoice.stopajOrani) || 0,
    gelirVergisiTevkifatiTutari: stopajAmount.toFixed(2),
    grandTotalInclVAT: grandTotalInclVAT,
    paymentTotal: paymentTotal,
    note: invoice.aciklama || ''
  };

  const isTest = process.env.GIB_TEST_MODE === 'true';
  const client = createFaturaClient(isTest ? 'TEST' : 'PROD');
  
  let lastError = null;
  // GİB anlık yoğunluklarına ve geçici düşmelerine karşı 2 kez otomatik deneme (Self-Healing Retry)
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const token = await gibSessionManager.getSessionToken(client, credentials.username, credentials.password, isTest ? 'TEST' : 'PROD', companyId);
      const createdInvoice = await client.createDraftInvoice(token, invoiceDetails);
      const invoiceUUID = createdInvoice.uuid || '';

      const dataStr = String(createdInvoice.data || '');
      const isGibSuccess = dataStr.includes('başarı') || dataStr.includes('basari') || dataStr.includes('oluşturulmuştur') || Boolean(invoiceUUID);
      if (!isGibSuccess) {
        return res.status(400).json({
          success: false,
          message: dataStr || 'GİB faturası oluşturulamadı.'
        });
      }

      let signResult = null;
      let invoiceNo = null;
      if (autoSign === true && invoiceUUID) {
        const details = await client.findInvoice(token, createdInvoice);
        if (details !== undefined) {
          signResult = await client.signDraftInvoice(token, details);
          invoiceNo = details.belgeNumarasi || (signResult && signResult.belgeNumarasi) || null;
          if (!invoiceNo) {
            try {
              const signedDetails = await client.findInvoice(token, createdInvoice);
              if (signedDetails && signedDetails.belgeNumarasi) {
                invoiceNo = signedDetails.belgeNumarasi;
              }
            } catch (e) {}
          }
        }
      }

      let msg = autoSign ? 'Fatura başarıyla oluşturuldu ve imzalandı.' : 'Fatura taslak olarak GİB portalına gönderildi.';
      if (!invoiceUUID) {
        msg = `Fatura taslak olarak GİB portalına iletildi. (GİB: ${createdInvoice.data || 'Başarılı'})`;
      }

      return res.json({
        success: true,
        message: msg,
        data: {
          invoiceUUID,
          invoiceNo,
          signed: autoSign === true,
          signResult,
          ...(process.env.NODE_ENV !== 'production' ? { debug: createdInvoice } : {})
        }
      });
    } catch (error) {
      lastError = error;
      const errMsg = String(error.message || '').toLowerCase();
      console.warn(`[GIB Create Draft] Deneme ${attempt}/2 başarısız:`, error.message);

      // Token veya oturum sorunu varsa önbelleği temizle ki 2. denemede taze token alsın
      const isAuthError = errMsg.includes('token') || errMsg.includes('oturum') || errMsg.includes('yetki') || errMsg.includes('giriş');
      if (isAuthError) {
        gibSessionManager.invalidate(credentials.username, isTest ? 'TEST' : 'PROD', companyId);
      }

      // Geçici GİB / ağ hatası ise 1.8 sn bekle ve tekrar dene
      if (attempt < 2) {
        await new Promise(r => setTimeout(r, 1800));
        continue;
      }
    }
  }

  console.error('[GIB] Hata Oluştu (Tüm denemeler tükendi):', lastError);
  return res.status(500).json({
    success: false,
    message: 'GİB fatura hatası: ' + (lastError?.message || 'Bilinmeyen hata'),
  });
}

export async function gibRecipientInfo(req, res) {
  const { credentials, vknTckn } = req.body;
  if (!credentials?.username || !credentials?.password)
    return res.status(400).json({ success: false, message: 'GİB kullanıcı adı ve şifre gereklidir.' });
  if (!vknTckn)
    return res.status(400).json({ success: false, message: 'VKN veya TCKN gereklidir.' });

  const companyId = req.user?.company_id ?? null;
  const isTest = process.env.GIB_TEST_MODE === 'true';
  const client = createFaturaClient(isTest ? 'TEST' : 'PROD');
  try {
    const token = await gibSessionManager.getSessionToken(client, credentials.username, credentials.password, isTest ? 'TEST' : 'PROD', companyId);
    const data = await client.getRecipientData(token, vknTckn);
    res.json({ success: true, data });
  } catch (error) {
    console.error('GIB recipient info error:', error.message);
    res.status(500).json({ success: false, message: error.message || 'Alıcı bilgileri getirilemedi.' });
  }
}

export async function gibGetInvoices(req, res) {
  const { credentials, startDate, endDate } = req.body;
  if (!credentials?.username || !credentials?.password)
    return res.status(400).json({ success: false, message: 'GİB kullanıcı adı ve şifre gereklidir.' });
  if (!startDate || !endDate)
    return res.status(400).json({ success: false, message: 'Başlangıç ve bitiş tarihleri gereklidir.' });

  const isTest = process.env.GIB_TEST_MODE === 'true';
  const client = createFaturaClient(isTest ? 'TEST' : 'PROD');
  try {
    const formatToGIB = (dateStr) => {
      if (!dateStr) return '';
      let clean = String(dateStr).trim();
      if (clean.includes('T')) clean = clean.split('T')[0];
      if (clean.includes('-')) {
        const parts = clean.split('-');
        if (parts.length === 3) {
          // YYYY-MM-DD -> DD/MM/YYYY
          return `${parts[2].padStart(2, '0')}/${parts[1].padStart(2, '0')}/${parts[0]}`;
        }
      }
      if (clean.includes('.')) {
        const parts = clean.split('.');
        if (parts.length === 3) {
          // DD.MM.YYYY -> DD/MM/YYYY
          return `${parts[0].padStart(2, '0')}/${parts[1].padStart(2, '0')}/${parts[2]}`;
        }
      }
      return clean;
    };

    const gibStart = formatToGIB(startDate);
    const gibEnd = formatToGIB(endDate);

    console.log(`[GIB Invoices Fetch] Sorgu başlatılıyor: ${gibStart} - ${gibEnd} (Kullanıcı: ${credentials.username})`);

    const companyId = req.user?.company_id ?? null;
    const token = await gibSessionManager.getSessionToken(client, credentials.username, credentials.password, isTest ? 'TEST' : 'PROD', companyId);
    const invoices = await client.getAllInvoicesByDateRange(token, { startDate: gibStart, endDate: gibEnd });

    console.log(`[GIB Invoices Fetch] Başarılı! GİB'den dönen fatura adedi: ${invoices?.length || 0}`);

    const parseGibMoney = (str) => {
      if (typeof str === 'number') return str;
      if (!str) return 0;
      let clean = String(str).replace(/[^\d\.,]/g, '');
      if (!clean) return 0;
      if (clean.includes(',') && clean.includes('.')) {
        if (clean.lastIndexOf(',') > clean.lastIndexOf('.')) {
          clean = clean.replace(/\./g, '').replace(/,/g, '.');
        } else {
          clean = clean.replace(/,/g, '');
        }
      } else if (clean.includes(',')) {
        clean = clean.replace(/,/g, '.');
      }
      return parseFloat(clean) || 0;
    };

    // Her faturanın temel tutar bilgisini odenecek alanından al (Y-2: %20 KDV varsayımı kaldırıldı)
    if (Array.isArray(invoices)) {
      for (const inv of invoices) {
        const rawAmt = inv.odenecek ?? inv.odenecekTutar ?? inv.belgeTutari ?? inv.belgeToplamTutar ?? inv.toplamTutar ?? inv.tutar;
        const baseAmt = parseGibMoney(rawAmt);
        inv.tutar = baseAmt;
        inv.odenecekTutar = baseAmt;
        inv.matrah = 0;
        inv.kdvTutari = 0;
      }
    }

    // Faturaların matrah, kdv ve toplam tutar detaylarını otomatik çözümle (varsa ayrıntılı XML/HTML'den üzerine yaz)
    if (Array.isArray(invoices) && invoices.length > 0 && req.body.includeDetails !== false) {
      console.log(`[GIB Invoices Fetch] Faturaların matrah, kdv ve toplam tutar bilgileri çözümleniyor (${invoices.length} adet)...`);
      // Y-4: GİB rate-limit riskini azaltmak için eşzamanlılık 2'ye düşürüldü ve kısa gecikme eklendi
      const chunkSize = 2;
      for (let i = 0; i < invoices.length; i += chunkSize) {
        if (i > 0) await new Promise(r => setTimeout(r, 200));
        const chunk = invoices.slice(i, i + chunkSize);
        await Promise.all(chunk.map(async (inv) => {
          try {
            const details = await getGibInvoiceDetails(client, token, inv.ettn, inv.onayDurumu === 'Onaylandı');
            if (details && details.success) {
              if (details.tutar > 0) {
                inv.tutar = details.tutar;
                inv.odenecekTutar = details.tutar;
              }
              if (details.matrah !== undefined && details.matrah >= 0 && (details.matrah > 0 || details.kdvTutari === 0)) {
                inv.matrah = details.matrah;
              }
              if (details.kdvTutari !== undefined && details.kdvTutari >= 0) {
                inv.kdvTutari = details.kdvTutari;
                if (details.kdvOrani !== undefined) inv.kdvOrani = details.kdvOrani;
              }
              if (details.tevkifatTutari) inv.tevkifatTutari = details.tevkifatTutari;
              if (details.stopajTutari) inv.stopajTutari = details.stopajTutari;
              if (details.aliciUnvan && !inv.aliciUnvanAdSoyad) inv.aliciUnvanAdSoyad = details.aliciUnvan;
              if (details.aliciVknTckn && !inv.aliciVknTckn) inv.aliciVknTckn = details.aliciVknTckn;
            }
          } catch (detErr) {
            console.warn(`[GIB Invoices Fetch] ${inv.ettn} detay çözümlenemedi:`, detErr.message);
          }
        }));
      }
    }

    return res.json({
      success: true,
      data: invoices || [],
      queryRange: { startDate: gibStart, endDate: gibEnd }
    });
  } catch (error) {
    console.error('[GIB Invoices Fetch] Hata Oluştu:', error);
    return res.status(500).json({
      success: false,
      message: 'GİB faturaları getirme hatası: ' + error.message,
    });
  }
}

export async function gibDownloadPdf(req, res) {
  const { credentials, uuid, signed } = req.body;
  if (!credentials?.username || !credentials?.password)
    return res.status(400).json({ success: false, message: 'GİB kullanıcı adı ve şifre gereklidir.' });
  if (!uuid)
    return res.status(400).json({ success: false, message: 'Fatura UUID (ETTN) gereklidir.' });

  // O-4: Şirket bazlı izole disk önbelleği
  const companyId = req.user?.company_id ?? null;
  const cacheSubdir = companyId ? `faturalar/company_${companyId}` : 'faturalar';
  const cachedHtml = getTextFileIfExists(`gib_${uuid}.html`, cacheSubdir);
  if (cachedHtml) {
    return res.json({ success: true, html: cachedHtml, cached: true });
  }

  const isTest = process.env.GIB_TEST_MODE === 'true';
  const client = createFaturaClient(isTest ? 'TEST' : 'PROD');
  try {
    const token = await gibSessionManager.getSessionToken(client, credentials.username, credentials.password, isTest ? 'TEST' : 'PROD', companyId);
    const html = await client.getInvoiceHTML(token, uuid, { signed: signed !== false });
    
    // Sunucu diskine şirket klasörüne kaydet
    if (html) {
      saveTextFile(html, `gib_${uuid}.html`, cacheSubdir);
    }

    return res.json({ success: true, html });
  } catch (error) {
    console.error('[GIB PDF Download/HTML] Hata Oluştu:', error);
    return res.status(500).json({
      success: false,
      message: 'GİB faturası HTML okuma hatası: ' + error.message,
    });
  }
}

export async function gibInvoiceDetails(req, res) {
  const { credentials, uuid, signed } = req.body;
  if (!credentials?.username || !credentials?.password)
    return res.status(400).json({ success: false, message: 'GİB kullanıcı adı ve şifre gereklidir.' });
  if (!uuid)
    return res.status(400).json({ success: false, message: 'Fatura UUID (ETTN) gereklidir.' });

  const companyId = req.user?.company_id ?? null;
  const isTest = process.env.GIB_TEST_MODE === 'true';
  const client = createFaturaClient(isTest ? 'TEST' : 'PROD');
  try {
    const token = await gibSessionManager.getSessionToken(client, credentials.username, credentials.password, isTest ? 'TEST' : 'PROD', companyId);
    const parsedData = await getGibInvoiceDetails(client, token, uuid, signed !== false);
    return res.json(parsedData);
  } catch (error) {
    console.error('[GIB Invoice Details] Hata Oluştu:', error);
    return res.status(500).json({
      success: false,
      message: 'GİB faturasından detay okunamadı: ' + error.message,
    });
  }
}

export async function gibForceLogout(req, res) {
  const { username, credentials, token } = req.body;
  const userToLogout = credentials?.username || username;
  if (!userToLogout && !token) {
    return res.status(400).json({ success: false, message: 'GİB kullanıcı adı veya oturum anahtarı gereklidir.' });
  }
  const companyId = req.user?.company_id ?? null;
  const isTest = process.env.GIB_TEST_MODE === 'true';
  const client = createFaturaClient(isTest ? 'TEST' : 'PROD');
  try {
    const result = await gibSessionManager.forceLogout(client, userToLogout, isTest ? 'TEST' : 'PROD', token, companyId);
    return res.json(result);
  } catch (error) {
    console.error('[GIB Force Logout] Hata:', error);
    return res.status(500).json({ success: false, message: 'Güvenli çıkış yapılırken hata: ' + error.message });
  }
}

export async function gibLogout(req, res) {
  const { username, credentials, token } = req.body;
  const userToLogout = credentials?.username || username;
  if (!userToLogout && !token) {
    return res.status(400).json({ success: false, message: 'GİB kullanıcı adı veya oturum anahtarı gereklidir.' });
  }
  const companyId = req.user?.company_id ?? null;
  const isTest = process.env.GIB_TEST_MODE === 'true';
  const client = createFaturaClient(isTest ? 'TEST' : 'PROD');
  try {
    const result = await gibSessionManager.forceLogout(client, userToLogout, isTest ? 'TEST' : 'PROD', token, companyId);
    return res.json(result);
  } catch (error) {
    console.error('[GIB Logout] Hata:', error);
    return res.status(500).json({ success: false, message: 'Güvenli çıkış yapılırken hata: ' + error.message });
  }
}

export async function gibSessionStatus(req, res) {
  const username = req.query.username;
  if (!username) {
    return res.json({ active: false });
  }
  const companyId = req.user?.company_id ?? null;
  const isTest = process.env.GIB_TEST_MODE === 'true';
  const active = gibSessionManager.hasActiveSession(username, isTest ? 'TEST' : 'PROD', companyId);
  return res.json({ active });
}

export async function gibDijitalCaptcha(req, res) {
  try {
    const data = await dijitalGibClient.fetchCaptcha();
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

export async function gibDijitalLogin(req, res) {
  try {
    const { userid, password, captchaText, captchaCid, autoSolve, geminiApiKey } = req.body;
    if (!userid || !password) {
      return res.status(400).json({ success: false, message: 'Kullanıcı kodu ve şifre zorunludur.' });
    }

    if (autoSolve) {
      // O-8: Gemini API anahtarı yalnızca sunucu ortam değişkeninden okunur
      const apiKey = process.env.VITE_GEMINI_API_KEY || process.env.GEMINI_API_KEY;
      const result = await dijitalGibClient.autoLogin(userid, password, apiKey);
      return res.json(result);
    }

    if (!captchaText || !captchaCid) {
      return res.status(400).json({ success: false, message: 'Güvenlik kodu veya referansı eksik.' });
    }

    const result = await dijitalGibClient.login(userid, password, captchaText, captchaCid);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

export async function gibDijitalTebligatlar(req, res) {
  try {
    const { token, userid, password, pageNo, pageSize, arsivDurum, geminiApiKey } = req.body;
    let authToken = token;

    if (!authToken && userid && password) {
      // O-8: Gemini API anahtarı yalnızca sunucu ortam değişkeninden okunur
      const apiKey = process.env.VITE_GEMINI_API_KEY || process.env.GEMINI_API_KEY;
      const loginRes = await dijitalGibClient.autoLogin(userid, password, apiKey);
      if (!loginRes.success) {
        return res.status(401).json(loginRes);
      }
      authToken = loginRes.token;
    }

    if (!authToken) {
      return res.status(401).json({ success: false, message: 'Geçerli bir GİB oturum token\'ı veya giriş bilgisi bulunamadı.' });
    }

    const data = await dijitalGibClient.listTebligatlar({
      token: authToken,
      pageNo: Number(pageNo) || 1,
      pageSize: Number(pageSize) || 50,
      arsivDurum: arsivDurum !== undefined ? arsivDurum : null
    });

    res.json({ success: true, token: authToken, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.response?.data?.messages?.[0]?.text || err.message });
  }
}

export async function gibDijitalTebligatBelgeleri(req, res) {
  try {
    const { token, tebligId, tebligSecureId } = req.body;
    if (!token || !tebligId || !tebligSecureId) {
      return res.status(400).json({ success: false, message: 'Eksik parametreler (token, tebligId, tebligSecureId).' });
    }

    const data = await dijitalGibClient.getTebligatBelgeleri({ token, tebligId, tebligSecureId });
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

export async function gibDijitalTebligatIndir(req, res) {
  try {
    const { token, params, dosyaAdi } = req.body;
    if (!token || !params) {
      return res.status(400).json({ success: false, message: 'Eksik parametreler.' });
    }

    const linkData = await dijitalGibClient.getDocumentLink({ token, params });
    const reportLink = linkData?.reportLink || linkData?.data?.reportLink;
    if (!reportLink) {
      return res.status(404).json({ success: false, message: 'İndirme bağlantısı üretilemedi.' });
    }

    const pdfBuffer = await dijitalGibClient.downloadDocumentBuffer({ token, reportLink });
    const downloadName = (dosyaAdi || 'tebligat_belgesi').replace(/\.imz$/i, '') + '.pdf';

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.send(pdfBuffer);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}
