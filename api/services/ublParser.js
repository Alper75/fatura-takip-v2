import AdmZip from 'adm-zip';
import axios from 'axios';
import { XMLParser } from 'fast-xml-parser';
import { createSpecialTaxAccumulator } from '../utils/ublTaxClassifier.js';

const ublXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
});

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

// Günlük TCMB döviz kuru bellek önbelleği (dateKey -> { USD: 34.5, EUR: 37.2, ... })
const tcmbRateCache = new Map();

export function getText(node) {
  if (node === undefined || node === null) return '';
  if (typeof node === 'object') return node['#text'] !== undefined ? String(node['#text']) : '';
  return String(node);
}

export function normalizeCurrency(code) {
  const c = String(code || 'TRY').trim().toUpperCase();
  if (!c || c === 'TRL' || c === 'TL' || c === '₺') return 'TRY';
  return c;
}

/**
 * Buffer, Base64 string veya ham XML string içinden UBL XML metnini güvenli şekilde çıkarır.
 * ZIP arşivlerinde .xslt / .pdf / klasör girdilerini atlayıp gerçek .xml belgesini seçer.
 */
export function extractXmlString(input) {
  if (!input) return '';
  let buffer = null;

  if (Buffer.isBuffer(input)) {
    buffer = input;
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('<') || trimmed.startsWith('\uFEFF<')) {
      return trimmed.replace(/^\uFEFF/, '');
    }
    try {
      buffer = Buffer.from(trimmed, 'base64');
    } catch {
      return '';
    }
  }

  if (!buffer || buffer.length === 0) return '';

  // PK (ZIP arşivi) kontrolü
  if (buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b) {
    try {
      const zip = new AdmZip(buffer);
      const entries = zip.getEntries().filter((e) => !e.isDirectory);
      if (entries.length === 0) return '';
      const xmlEntry =
        entries.find((e) => e.entryName.toLowerCase().endsWith('.xml') && !e.entryName.toLowerCase().endsWith('.xslt')) ||
        entries.find((e) => {
          try {
            const head = e.getData().slice(0, 400).toString('utf8');
            return head.includes('Invoice') || head.includes('CreditNote');
          } catch {
            return false;
          }
        }) ||
        entries[0];
      return xmlEntry ? xmlEntry.getData().toString('utf8').replace(/^\uFEFF/, '') : '';
    } catch (zipErr) {
      console.warn('[UblParser] ZIP açma hatası:', zipErr.message);
      return '';
    }
  }

  return buffer.toString('utf8').replace(/^\uFEFF/, '');
}

/**
 * TCMB'den ilgili tarihin (veya son iş gününün) ForexSelling kurunu çeker.
 */
export async function fetchTcmbExchangeRate(currencyCode, issueDate = '') {
  const cur = normalizeCurrency(currencyCode);
  if (cur === 'TRY') return 1;

  const dateKey = String(issueDate || '').split('T')[0] || 'today';
  if (tcmbRateCache.has(`${dateKey}:${cur}`)) {
    return tcmbRateCache.get(`${dateKey}:${cur}`);
  }

  const urls = [];
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    const [yyyy, mm, dd] = dateKey.split('-');
    urls.push(`https://www.tcmb.gov.tr/kurlar/${yyyy}${mm}/${dd}${mm}${yyyy}.xml`);
  }
  urls.push('https://www.tcmb.gov.tr/kurlar/today.xml');

  for (const url of urls) {
    try {
      const resp = await axios.get(url, { timeout: 6000, responseType: 'text' });
      const parsed = ublXmlParser.parse(resp.data);
      const list = parsed?.Tarih_Date?.Currency;
      const arr = Array.isArray(list) ? list : list ? [list] : [];
      for (const item of arr) {
        const code = String(item?.['@_CurrencyCode'] || item?.['@_Kod'] || '').trim().toUpperCase();
        const unit = parseFloat(getText(item?.Unit)) || 1;
        const rawRate =
          parseFloat(String(getText(item?.ForexSelling) || getText(item?.BanknoteSelling) || getText(item?.ForexBuying)).replace(',', '.')) || 0;
        if (code && rawRate > 0) {
          tcmbRateCache.set(`${dateKey}:${code}`, rawRate / unit);
        }
      }
      if (tcmbRateCache.has(`${dateKey}:${cur}`)) {
        return tcmbRateCache.get(`${dateKey}:${cur}`);
      }
    } catch {
      // Tatil/hafta sonu ise bir sonraki URL'ye (today.xml) düş
    }
  }

  return 1;
}

function isSubtotalKdv(taxCat) {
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

  if (taxCode === '0015' || taxCode === '15' || taxCode.toUpperCase() === 'KDV') return true;
  if (taxCode) return false;

  if (
    /ÖİV|OIV|İLETİŞİM|ILETISIM|ÖTV|OTV|ÖZEL TÜKETİM|OZEL TUKETIM|KONAKLAMA|TELSİZ|TELSIZ|TÜKETİM VERGİSİ|TUKETIM VERGISI|BTV|DAMGA|BSMV|TRT/.test(
      rawTaxName
    )
  ) {
    return false;
  }
  return !rawTaxName || /KDV|KATMA DEĞER|KATMA DEGER/.test(rawTaxName);
}

function extractPartyInfo(partyNode) {
  const party = partyNode?.['Party'] || partyNode;
  if (!party) return { name: 'Bilinmiyor', vkn: '-', taxOffice: '', address: '' };

  const partyNameEl = Array.isArray(party['PartyName']) ? party['PartyName'][0] : party['PartyName'];
  const personName = `${getText(party['Person']?.['FirstName'])} ${getText(party['Person']?.['FamilyName'])}`.trim();
  const name =
    getText(partyNameEl?.['Name']).trim() ||
    getText(party['PartyLegalEntity']?.['RegistrationName']).trim() ||
    personName ||
    'Bilinmiyor';

  let vkn = '-';
  const idNode = party['PartyIdentification'];
  const idArray = Array.isArray(idNode) ? idNode : idNode ? [idNode] : [];
  for (const ident of idArray) {
    const id = ident?.['ID'];
    if (!id) continue;
    const scheme = String(id?.['@_schemeID'] || '').toUpperCase();
    const val = getText(id).replace(/\.0$/, '').trim();
    if ((scheme === 'VKN' || scheme === 'TCKN') && val) {
      vkn = val;
      break;
    }
    if (val && vkn === '-' && /^\d{10,11}$/.test(val)) {
      vkn = val;
    }
  }

  const taxOffice = getText(party['PartyTaxScheme']?.['TaxScheme']?.['Name']).trim();
  const addr = party['PostalAddress'];
  const address = addr
    ? `${getText(addr['StreetName'])} ${getText(addr['BuildingNumber'])} ${getText(addr['CitySubdivisionName'])} ${getText(addr['CityName'])}`.replace(/\s+/g, ' ').trim()
    : '';

  return { name, vkn, taxOffice, address, firstName: getText(party['Person']?.['FirstName']).trim(), familyName: getText(party['Person']?.['FamilyName']).trim() };
}

function extractXmlExchangeRate(doc, docCurrency) {
  if (docCurrency === 'TRY') return 1;
  const candidates = [
    doc?.['PricingExchangeRate'],
    doc?.['TaxExchangeRate'],
    doc?.['PaymentExchangeRate'],
    doc?.['PaymentAlternativeExchangeRate'],
  ];
  for (const node of candidates) {
    if (!node) continue;
    const rate = parseFloat(String(getText(node['CalculationRate'])).replace(',', '.')) || 0;
    if (rate > 0 && rate !== 1) return rate;
  }
  return 0;
}

/**
 * Tekil UBL-TR Belge Çözümleyici (Senkron çekirdek; döviz kuru dışarıdan verilebilir veya XML'den okunur)
 */
export function parseUblDocument(xmlOrObj, options = {}) {
  const { direction = 'incoming', defaultDocNo = '', uuid: fallbackUuid = '', fallbackRate = 0 } = options;
  const parsed = typeof xmlOrObj === 'string' ? ublXmlParser.parse(xmlOrObj) : xmlOrObj;
  const isCreditNote = Boolean(!parsed?.Invoice && parsed?.CreditNote);
  const doc = parsed?.Invoice || parsed?.CreditNote;
  if (!doc) return null;

  const uuid = getText(doc['UUID']) || fallbackUuid || '';
  const faturaNo = getText(doc['ID']) || defaultDocNo || '';
  const issueDateRaw = getText(doc['IssueDate']);
  const issueDate = issueDateRaw ? issueDateRaw.split('T')[0] : new Date().toISOString().split('T')[0];

  const rawTypeCode = String(getText(doc['InvoiceTypeCode']) || getText(doc['CreditNoteTypeCode']) || 'SATIS')
    .trim()
    .toUpperCase();
  const isIade = isCreditNote || rawTypeCode.includes('IADE');
  const faturaTipi = isIade ? 'IADE' : (rawTypeCode || 'SATIS');

  const totals = doc['LegalMonetaryTotal'] || {};
  const rawDocCurrency =
    getText(doc['DocumentCurrencyCode']) ||
    (typeof totals['PayableAmount'] === 'object' ? totals['PayableAmount']?.['@_currencyID'] : '') ||
    'TRY';
  const currencyCode = normalizeCurrency(rawDocCurrency);

  let exchangeRate = currencyCode === 'TRY' ? 1 : (extractXmlExchangeRate(doc, currencyCode) || Number(fallbackRate) || 0);
  const needsRateLookup = currencyCode !== 'TRY' && exchangeRate <= 0;
  if (exchangeRate <= 0) exchangeRate = 1;

  // Düğüm kendi para birimini TRY olarak belirtmişse tekrar kurla çarpma
  const moneyToTry = (node) => {
    const rawVal = parseFloat(String(getText(node)).replace(',', '.')) || 0;
    if (currencyCode === 'TRY') return rawVal;
    const nodeCur = normalizeCurrency(typeof node === 'object' && node !== null ? node['@_currencyID'] || currencyCode : currencyCode);
    return nodeCur === 'TRY' ? rawVal : rawVal * exchangeRate;
  };

  const moneyOriginal = (node) => parseFloat(String(getText(node)).replace(',', '.')) || 0;

  const supplier = extractPartyInfo(doc['AccountingSupplierParty']);
  const customer = extractPartyInfo(doc['AccountingCustomerParty']);
  const counterParty = direction === 'outgoing' ? customer : supplier;

  const origPayableAmount = moneyOriginal(totals['PayableAmount']);
  const payableAmount = r2(moneyToTry(totals['PayableAmount']));
  const taxInclusiveAmount = r2(moneyToTry(totals['TaxInclusiveAmount'])) || payableAmount;
  const payableRoundingAmount = r2(moneyToTry(totals['PayableRoundingAmount']));
  let matrah = r2(moneyToTry(totals['TaxExclusiveAmount']));

  // 1. ÖNCE WithholdingTaxTotal (Tevkifat / Stopaj) oku!
  let stopajTutari = 0;
  let stopajOrani = 0;
  let tevkifatTutari = 0;
  let tevkifatOrani = '0';
  let tevkifatKodu = '';
  const formatTevkifatRatio = (pct) => {
    const p = Math.round(Number(pct) || 0);
    if (p <= 0) return '0';
    if (p <= 10) return `${p}/10`;
    if (p % 10 === 0 && p <= 100) return `${p / 10}/10`;
    return `${p}/100`;
  };

  const withholdingTaxTotal = doc['WithholdingTaxTotal'];
  const withhArr = Array.isArray(withholdingTaxTotal)
    ? withholdingTaxTotal
    : withholdingTaxTotal
      ? [withholdingTaxTotal]
      : [];

  for (const wt of withhArr) {
    const subtotals = wt?.['TaxSubtotal'];
    if (!subtotals) {
      const directAmt = moneyToTry(wt?.['TaxAmount']);
      if (directAmt > 0) tevkifatTutari += directAmt;
      continue;
    }
    const subArr = Array.isArray(subtotals) ? subtotals : [subtotals];
    for (const sub of subArr) {
      const taxCat = sub?.['TaxCategory'];
      const schemeObj = taxCat?.['TaxScheme'] || {};
      const taxCode = String(getText(schemeObj['TaxTypeCode']) || getText(schemeObj['ID']) || '').trim();
      const taxName = `${getText(schemeObj['Name'])} ${getText(taxCat?.['Name'])}`.toLocaleUpperCase('tr-TR');
      const percent = parseFloat(getText(sub?.['Percent'])) || parseFloat(getText(taxCat?.['Percent'])) || 0;
      const amount = moneyToTry(sub?.['TaxAmount']);

      if (taxCode === '0003' || taxCode === '0011' || taxName.includes('STOPAJ') || taxName.includes('GELİR VERGİSİ')) {
        stopajTutari += amount;
        if (percent > 0) stopajOrani = percent;
      } else {
        tevkifatTutari += amount;
        if (percent > 0) tevkifatOrani = formatTevkifatRatio(percent);
        if (taxCode && !tevkifatKodu) tevkifatKodu = taxCode;
      }
    }
  }
  stopajTutari = r2(stopajTutari);
  tevkifatTutari = r2(tevkifatTutari);

  // 2. TaxTotal (KDV + ÖTV/BTV + Konaklama/Damga + ÖİV/Telsiz)
  let kdvTutari = 0;
  let kdvOrani = null;
  let bestKdvWeight = -1;
  let oivTutari = 0;
  let kdv1 = 0;
  let kdv10 = 0;
  let kdv20 = 0;
  let kdvTaxableAmount = 0;
  let kdvPositiveBucketCount = 0;
  let hasZeroKdvSubtotal = false;
  const specialTaxAcc = createSpecialTaxAccumulator();

  const taxTotal = doc['TaxTotal'];
  const taxTotalArray = Array.isArray(taxTotal) ? taxTotal : taxTotal ? [taxTotal] : [];

  for (const tt of taxTotalArray) {
    const subtotals = tt?.['TaxSubtotal'];
    if (!subtotals) continue;
    const subArr = Array.isArray(subtotals) ? subtotals : [subtotals];
    for (const sub of subArr) {
      const taxCat = sub?.['TaxCategory'];
      const percent = parseFloat(getText(sub?.['Percent'])) || parseFloat(getText(taxCat?.['Percent'])) || 0;
      const amount = moneyToTry(sub?.['TaxAmount']);
      const taxable = moneyToTry(sub?.['TaxableAmount']);

      if (isSubtotalKdv(taxCat)) {
        kdvTutari += amount;
        kdvTaxableAmount += taxable;
        const weight = taxable > 0 ? taxable : amount;
        if (weight > bestKdvWeight) {
          bestKdvWeight = weight;
          kdvOrani = percent;
        }
        if (percent === 0 && amount === 0) {
          hasZeroKdvSubtotal = true;
        } else if (percent > 0) {
          kdvPositiveBucketCount++;
          if (percent === 1) kdv1 += amount;
          else if (percent === 8 || percent === 10) kdv10 += amount;
          else if (percent === 18 || percent === 20) kdv20 += amount;
        }
      } else {
        oivTutari += amount;
        // Dövizli alt vergi kalemi için TRY karşılığını simüle ederek sınıflandırıcıya gönder
        const subForClassifier =
          currencyCode === 'TRY'
            ? sub
            : {
                ...sub,
                TaxAmount: String(r2(amount)),
                TaxableAmount: String(r2(taxable)),
              };
        specialTaxAcc.add(taxCat, subForClassifier, getText);
      }
    }
  }

  kdvTutari = r2(kdvTutari);
  kdv1 = r2(kdv1);
  kdv10 = r2(kdv10);
  kdv20 = r2(kdv20);
  oivTutari = r2(oivTutari);
  if (kdvOrani === null) {
    kdvOrani = kdvTutari > 0 ? 20 : 0;
  }

  // 3. Telekom / Telsiz Kullanım fark kontrolü (YALNIZCA tevkifatsız, stopajsız ve %0 KDV istisna satırı olmayan faturalarda!)
  if (
    payableAmount > 0 &&
    kdvTutari > 0 &&
    tevkifatTutari === 0 &&
    stopajTutari === 0 &&
    !hasZeroKdvSubtotal
  ) {
    if (kdvPositiveBucketCount === 1 && kdvTaxableAmount > 0 && matrah > kdvTaxableAmount + 0.05) {
      matrah = r2(kdvTaxableAmount);
    }
    const expectedPayable = r2(matrah + kdvTutari + oivTutari + payableRoundingAmount);
    const fark = r2(payableAmount - expectedPayable);
    if (fark > 0.05) {
      oivTutari = r2(oivTutari + fark);
    }
  }

  const specialTaxSplit = specialTaxAcc.result(oivTutari);

  // 4. Fatura Kalemleri (InvoiceLine / CreditNoteLine)
  const rawLines = doc['InvoiceLine'] || doc['CreditNoteLine'];
  const lineArr = Array.isArray(rawLines) ? rawLines : rawLines ? [rawLines] : [];

  const items = lineArr.map((l) => {
    const qtyNode = l?.['InvoicedQuantity'] ?? l?.['CreditedQuantity'];
    const q = parseFloat(String(getText(qtyNode)).replace(',', '.')) || 1;
    const lineExtTry = moneyToTry(l?.['LineExtensionAmount']);
    const rawUnitPriceTry = moneyToTry(l?.['Price']?.['PriceAmount']);
    // İskontolu satırlarda net KDV hariç birim maliyeti önceliklendir
    const netUnitPrice = lineExtTry > 0 && q > 0 ? r2(lineExtTry / q) : r2(rawUnitPriceTry);

    const itemName =
      getText(l?.['Item']?.['Name']).trim() ||
      getText(l?.['Item']?.['Description']).trim() ||
      getText(l?.['Item']?.['SellersItemIdentification']?.['ID']).trim() ||
      getText(l?.['Item']?.['BuyersItemIdentification']?.['ID']).trim() ||
      'Mal/Hizmet';

    const sellerCode = getText(l?.['Item']?.['SellersItemIdentification']?.['ID']).trim();
    const buyerCode = getText(l?.['Item']?.['BuyersItemIdentification']?.['ID']).trim();
    const stdCode = getText(l?.['Item']?.['StandardItemIdentification']?.['ID']).trim();
    const mfgCode = getText(l?.['Item']?.['ManufacturersItemIdentification']?.['ID']).trim();
    const barcode = stdCode || sellerCode || buyerCode || mfgCode || '';
    const stokKodu = sellerCode || buyerCode || stdCode || mfgCode || '';

    return {
      name: itemName,
      urunAdi: itemName,
      qty: q,
      miktar: q,
      quantity: q,
      price: netUnitPrice,
      birimFiyat: netUnitPrice,
      lineTotal: r2(lineExtTry),
      barcode,
      stokKodu,
    };
  });

  let faturaAciklama = items
    .map((it) => it.name)
    .filter((n) => n && n !== 'Mal/Hizmet')
    .join(', ');

  if (!faturaAciklama) {
    const notes = doc['Note'];
    const noteArray = Array.isArray(notes) ? notes : notes ? [notes] : [];
    faturaAciklama = noteArray.map((n) => getText(n).trim()).filter(Boolean).join(' - ');
  }
  if (!faturaAciklama) {
    faturaAciklama = isIade ? 'İade Faturası' : direction === 'outgoing' ? 'Satış Faturası' : 'Alış Faturası';
  }

  return {
    uuid,
    faturaNo,
    issueDate,
    faturaTarihi: issueDate,
    faturaTipi,
    isIade,
    isCreditNote,
    currencyCode,
    paraBirimi: currencyCode,
    dovizKuru: r2(exchangeRate) || 1,
    dovizTutari: currencyCode !== 'TRY' ? r2(origPayableAmount) : null,
    needsRateLookup,
    payableAmount,
    toplamTutar: payableAmount,
    taxInclusiveAmount,
    matrah,
    kdvOrani,
    kdvTutari,
    kdv1,
    kdv10,
    kdv20,
    oivTutari,
    otvTutari: specialTaxSplit.otvTutari,
    konaklamaVergisi: specialTaxSplit.konaklamaVergisi,
    vergiDetayJson: specialTaxSplit.vergiDetayJson,
    tevkifatOrani,
    tevkifatTutari,
    tevkifatKodu,
    stopajOrani,
    stopajTutari,
    senderName: counterParty.name,
    senderVkn: counterParty.vkn,
    tedarikciAdi: supplier.name,
    tedarikciVkn: supplier.vkn,
    aliciAdi: customer.name,
    aliciVkn: customer.vkn,
    supplier,
    customer,
    faturaAciklama,
    items,
    direction,
  };
}

/**
 * Asenkron UBL Çözümleyici: ZIP/Base64/XML girdisini açar; dövizli faturada XML içinde kur yoksa
 * otomatik olarak TCMB kurunu çekip TRY tutarlarını yeniden hesaplar.
 */
export async function parseUblArchiveOrXmlAsync(input, options = {}) {
  const xmlString = extractXmlString(input);
  if (!xmlString) return null;
  const parsedXml = ublXmlParser.parse(xmlString);
  const firstPass = parseUblDocument(parsedXml, options);
  if (!firstPass) return null;

  if (firstPass.needsRateLookup && firstPass.currencyCode !== 'TRY') {
    const tcmbRate = await fetchTcmbExchangeRate(firstPass.currencyCode, firstPass.issueDate);
    if (tcmbRate > 1) {
      return { ...parseUblDocument(parsedXml, { ...options, fallbackRate: tcmbRate }), xmlString };
    }
  }

  return { ...firstPass, xmlString };
}
