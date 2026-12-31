import { create } from 'xmlbuilder2';
import { v4 as uuidv4 } from 'uuid';

const round2 = (v) => Math.round(((Number(v) || 0) + Number.EPSILON) * 100) / 100;
const fmt2 = (v) => round2(v).toFixed(2);

const UNIT_CODE_MAP = {
  adet: 'C62',
  ad: 'C62',
  c62: 'C62',
  niu: 'NIU',
  kg: 'KGM',
  kilogram: 'KGM',
  kgm: 'KGM',
  gr: 'GRM',
  gram: 'GRM',
  grm: 'GRM',
  lt: 'LTR',
  litre: 'LTR',
  ltr: 'LTR',
  m: 'MTR',
  metre: 'MTR',
  mtr: 'MTR',
  m2: 'MTK',
  m3: 'MTQ',
  paket: 'PA',
  kutu: 'BX',
  saat: 'HUR',
  gün: 'DAY',
  gun: 'DAY',
  ay: 'MON'
};

const ALLOWED_UBL_UNIT_CODES = new Set([...Object.values(UNIT_CODE_MAP), 'SET', 'PR', 'PK', 'TON', 'CMT', 'MMT', 'KMT', 'MLT', 'GRM', 'DZN', 'EA', 'SEC', 'MIN', 'WEE', 'ANN']);

function resolveUnitCode(raw) {
  if (!raw) return 'C62';
  const key = String(raw).trim().toLowerCase();
  if (UNIT_CODE_MAP[key]) return UNIT_CODE_MAP[key];
  const upper = String(raw).trim().toUpperCase();
  return ALLOWED_UBL_UNIT_CODES.has(upper) ? upper : 'C62';
}

export function parseTevkifatRate(raw) {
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
  if (n < 10) return { multiplier: n / 10, percent: Math.round(n * 10) };
  if (n <= 100) return { multiplier: n / 100, percent: Math.round(n) };
  return { multiplier: 0, percent: 0 };
}

export class UblBuilder {
  /**
   * GİB UBL-TR 1.2 uyumlu XML üretici.
   * Desteklenen tipler: SATIS, TEVKIFAT, TEVKIFATIADE, ISTISNA, IADE, OZELMATRAH, IHRACKAYITLI
   * Desteklenen senaryolar: TICARIFATURA, TEMELFATURA, EARSIVFATURA
   */
  static buildInvoiceXml(fatura, supplier, customer, items = [], customEttn = null) {
    const ettn = customEttn || fatura.ettn || uuidv4();
    const rawDate = fatura.fatura_tarihi ? String(fatura.fatura_tarihi) : new Date().toISOString();
    const issueDate = rawDate.split('T')[0];
    const issueTime = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Istanbul',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(new Date()); // Türkiye saati HH:mm:ss (D-1)
    const currency = String(fatura.para_birimi || 'TRY').toUpperCase();
    const exchangeRate = Number(fatura.doviz_kuru || 0);
    const profileId = String(fatura.fatura_senaryo || 'TICARIFATURA').toUpperCase();

    const safeItems = Array.isArray(items) && items.length > 0
      ? items
      : [{
          urun_adi: fatura.aciklama || 'Satış Hizmet/Ürün Bedeli',
          miktar: 1,
          birim: 'C62',
          birim_fiyat: Number(fatura.toplam_tutar || fatura.matrah || 0),
          kdv_orani: fatura.kdv_orani !== undefined && fatura.kdv_orani !== null && fatura.kdv_orani !== ''
            ? Number(fatura.kdv_orani)
            : 20
        }];

    const rootTev = parseTevkifatRate(fatura.tevkifat_orani);
    const rootTevCode = String(fatura.tevkifat_kodu || '').trim();
    const rawInvoiceType = String(fatura.fatura_tipi || 'SATIS').toUpperCase();
    const rootExemptionCode = String(fatura.istisna_kodu || '').trim();
    const rootExemptionReason = String(fatura.istisna_aciklamasi || '').trim();

    // Satırları önceden hesapla — başlık toplamları daima satır toplamlarından üretilir (0,01 TL şematron farkını önler)
    const computedLines = safeItems.map((item, idx) => {
      const qty = Number(item.miktar || 1);
      const unitPrice = Number(item.birim_fiyat || 0);
      const grossLine = round2(qty * unitPrice);
      const discountAmount = Math.min(grossLine, Math.max(0, round2(item.iskonto_tutari || 0)));
      const lineNet = round2(grossLine - discountAmount);
      const vatRate =
        item.kdv_orani !== undefined && item.kdv_orani !== null && item.kdv_orani !== '' && Number.isFinite(Number(item.kdv_orani))
          ? Number(item.kdv_orani)
          : (fatura.kdv_orani !== undefined && fatura.kdv_orani !== null && fatura.kdv_orani !== '' ? Number(fatura.kdv_orani) : 20);
      const lineVat = round2(lineNet * (vatRate / 100));

      let itemTev = parseTevkifatRate(item.tevkifat_orani);
      if (itemTev.multiplier === 0 && (rawInvoiceType === 'TEVKIFAT' || rawInvoiceType === 'TEVKIFATIADE') && rootTev.multiplier > 0) {
        itemTev = rootTev;
      }
      const lineWithholding = itemTev.multiplier > 0 ? round2(lineVat * itemTev.multiplier) : 0;
      const itemTevCode = itemTev.multiplier > 0 ? String(item.tevkifat_kodu || rootTevCode || '616').trim() : '';
      const exemptionCode = String(item.istisna_kodu || rootExemptionCode || '').trim();
      const exemptionReason = String(item.istisna_aciklamasi || rootExemptionReason || '').trim();

      return {
        index: idx + 1,
        name: String(item.urun_adi || 'Mal / Hizmet'),
        qty,
        unitCode: resolveUnitCode(item.birim),
        unitPrice,
        grossLine,
        discountAmount,
        lineNet,
        vatRate,
        lineVat,
        tevPercent: itemTev.percent,
        tevCode: itemTevCode,
        lineWithholding,
        exemptionCode,
        exemptionReason
      };
    });

    const lineExtensionTotal = round2(computedLines.reduce((s, l) => s + l.lineNet, 0));
    const totalAllowance = round2(computedLines.reduce((s, l) => s + l.discountAmount, 0));
    const totalVat = round2(computedLines.reduce((s, l) => s + l.lineVat, 0));
    const totalWithholding = round2(computedLines.reduce((s, l) => s + l.lineWithholding, 0));
    const taxInclusiveTotal = round2(lineExtensionTotal + totalVat);
    const payableTotal = round2(taxInclusiveTotal - totalWithholding);

    // Effective InvoiceTypeCode
    let invoiceTypeCode = rawInvoiceType;
    if (invoiceTypeCode === 'SATIS' && totalWithholding > 0) {
      invoiceTypeCode = 'TEVKIFAT';
    } else if (!['SATIS', 'TEVKIFAT', 'TEVKIFATIADE', 'ISTISNA', 'IADE', 'OZELMATRAH', 'IHRACKAYITLI'].includes(invoiceTypeCode)) {
      invoiceTypeCode = 'SATIS';
    }

    const ns = {
      xmlns: 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2',
      'xmlns:cac': 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
      'xmlns:cbc': 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
      'xmlns:ccts': 'urn:un:unece:uncefact:documentation:2',
      'xmlns:ext': 'urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2',
      'xmlns:qdt': 'urn:oasis:names:specification:ubl:schema:xsd:QualifiedDatatypes-2',
      'xmlns:ubltr': 'urn:oasis:names:specification:ubl:schema:xsd:TurkishCustomizationExtensionComponents',
      'xmlns:udt': 'urn:un:unece:uncefact:data:specification:UnqualifiedDataTypesSchemaModule:2'
    };

    const doc = create({ version: '1.0', encoding: 'UTF-8' })
      .ele('Invoice', ns)
      .ele('cbc:UBLVersionID').txt('2.1').up()
      .ele('cbc:CustomizationID').txt('TR1.2').up()
      .ele('cbc:ProfileID').txt(profileId).up()
      .ele('cbc:ID').txt(fatura.fatura_no || '').up()
      .ele('cbc:CopyIndicator').txt('false').up()
      .ele('cbc:UUID').txt(ettn).up()
      .ele('cbc:IssueDate').txt(issueDate).up()
      .ele('cbc:IssueTime').txt(issueTime).up()
      .ele('cbc:InvoiceTypeCode').txt(invoiceTypeCode).up()
      .ele('cbc:DocumentCurrencyCode').txt(currency).up()
      .ele('cbc:LineCountNumeric').txt(computedLines.length.toString()).up();

    // İade faturası referansı (BillingReference)
    if ((invoiceTypeCode === 'IADE' || invoiceTypeCode === 'TEVKIFATIADE') && fatura.iade_fatura_no) {
      const refDate = fatura.iade_fatura_tarihi ? String(fatura.iade_fatura_tarihi).split('T')[0] : issueDate;
      doc.ele('cac:BillingReference')
        .ele('cac:InvoiceDocumentReference')
        .ele('cbc:ID').txt(String(fatura.iade_fatura_no)).up()
        .ele('cbc:IssueDate').txt(refDate).up()
        .up()
        .up();
    }

    // Supplier
    const supplierParty = doc.ele('cac:AccountingSupplierParty').ele('cac:Party');
    this.addParty(supplierParty, supplier);
    supplierParty.up().up();

    // Customer
    const customerParty = doc.ele('cac:AccountingCustomerParty').ele('cac:Party');
    this.addParty(customerParty, customer);
    customerParty.up().up();

    // Döviz Kuru (PricingExchangeRate)
    if (currency !== 'TRY' && exchangeRate > 0) {
      doc.ele('cac:PricingExchangeRate')
        .ele('cbc:SourceCurrencyCode').txt(currency).up()
        .ele('cbc:TargetCurrencyCode').txt('TRY').up()
        .ele('cbc:CalculationRate').txt(exchangeRate.toFixed(4)).up()
        .up();
    }

    // Header TaxTotal (satır toplamlarından KDV oranına göre gruplanmış)
    const rateGroups = new Map();
    for (const l of computedLines) {
      const key = `${l.vatRate}|${l.exemptionCode}`;
      const prev = rateGroups.get(key) || {
        rate: l.vatRate,
        taxable: 0,
        tax: 0,
        exemptionCode: l.exemptionCode,
        exemptionReason: l.exemptionReason
      };
      prev.taxable = round2(prev.taxable + l.lineNet);
      prev.tax = round2(prev.tax + l.lineVat);
      rateGroups.set(key, prev);
    }

    const taxTotal = doc.ele('cac:TaxTotal')
      .ele('cbc:TaxAmount', { currencyID: currency }).txt(fmt2(totalVat)).up();

    for (const grp of rateGroups.values()) {
      const sub = taxTotal.ele('cac:TaxSubtotal')
        .ele('cbc:TaxableAmount', { currencyID: currency }).txt(fmt2(grp.taxable)).up()
        .ele('cbc:TaxAmount', { currencyID: currency }).txt(fmt2(grp.tax)).up()
        .ele('cbc:Percent').txt(String(grp.rate)).up()
        .ele('cac:TaxCategory');
      if (grp.exemptionCode) {
        sub.ele('cbc:TaxExemptionReasonCode').txt(grp.exemptionCode).up();
        if (grp.exemptionReason) {
          sub.ele('cbc:TaxExemptionReason').txt(grp.exemptionReason).up();
        }
      }
      sub.ele('cac:TaxScheme')
        .ele('cbc:Name').txt('KDV').up()
        .ele('cbc:TaxTypeCode').txt('0015').up()
        .up()
        .up()
        .up();
    }
    taxTotal.up();

    // Header WithholdingTaxTotal (TEVKIFAT / TEVKIFATIADE)
    if (totalWithholding > 0) {
      const tevGroups = new Map();
      for (const l of computedLines) {
        if (l.lineWithholding <= 0) continue;
        const key = `${l.tevCode}|${l.tevPercent}`;
        const prev = tevGroups.get(key) || { code: l.tevCode, percent: l.tevPercent, taxableVat: 0, withheld: 0 };
        prev.taxableVat = round2(prev.taxableVat + l.lineVat);
        prev.withheld = round2(prev.withheld + l.lineWithholding);
        tevGroups.set(key, prev);
      }

      const whtTotal = doc.ele('cac:WithholdingTaxTotal')
        .ele('cbc:TaxAmount', { currencyID: currency }).txt(fmt2(totalWithholding)).up();
      for (const grp of tevGroups.values()) {
        whtTotal.ele('cac:TaxSubtotal')
          .ele('cbc:TaxableAmount', { currencyID: currency }).txt(fmt2(grp.taxableVat)).up()
          .ele('cbc:TaxAmount', { currencyID: currency }).txt(fmt2(grp.withheld)).up()
          .ele('cbc:Percent').txt(String(grp.percent)).up()
          .ele('cac:TaxCategory')
          .ele('cac:TaxScheme')
          .ele('cbc:Name').txt('KDV Tevkifat').up()
          .ele('cbc:TaxTypeCode').txt(grp.code || '616').up()
          .up()
          .up()
          .up();
      }
      whtTotal.up();
    }

    // LegalMonetaryTotal
    doc.ele('cac:LegalMonetaryTotal')
      .ele('cbc:LineExtensionAmount', { currencyID: currency }).txt(fmt2(lineExtensionTotal)).up()
      .ele('cbc:TaxExclusiveAmount', { currencyID: currency }).txt(fmt2(lineExtensionTotal)).up()
      .ele('cbc:TaxInclusiveAmount', { currencyID: currency }).txt(fmt2(taxInclusiveTotal)).up()
      .ele('cbc:AllowanceTotalAmount', { currencyID: currency }).txt(fmt2(totalAllowance)).up()
      .ele('cbc:PayableAmount', { currencyID: currency }).txt(fmt2(payableTotal)).up()
      .up();

    // InvoiceLines
    for (const l of computedLines) {
      const line = doc.ele('cac:InvoiceLine')
        .ele('cbc:ID').txt(String(l.index)).up()
        .ele('cbc:InvoicedQuantity', { unitCode: l.unitCode }).txt(String(l.qty)).up()
        .ele('cbc:LineExtensionAmount', { currencyID: currency }).txt(fmt2(l.lineNet)).up();

      if (l.discountAmount > 0) {
        line.ele('cac:AllowanceCharge')
          .ele('cbc:ChargeIndicator').txt('false').up()
          .ele('cbc:Amount', { currencyID: currency }).txt(fmt2(l.discountAmount)).up()
          .ele('cbc:BaseAmount', { currencyID: currency }).txt(fmt2(l.grossLine)).up()
          .up();
      }

      const lineTaxCat = line.ele('cac:TaxTotal')
        .ele('cbc:TaxAmount', { currencyID: currency }).txt(fmt2(l.lineVat)).up()
        .ele('cac:TaxSubtotal')
        .ele('cbc:TaxableAmount', { currencyID: currency }).txt(fmt2(l.lineNet)).up()
        .ele('cbc:TaxAmount', { currencyID: currency }).txt(fmt2(l.lineVat)).up()
        .ele('cbc:Percent').txt(String(l.vatRate)).up()
        .ele('cac:TaxCategory');
      if (l.exemptionCode) {
        lineTaxCat.ele('cbc:TaxExemptionReasonCode').txt(l.exemptionCode).up();
        if (l.exemptionReason) {
          lineTaxCat.ele('cbc:TaxExemptionReason').txt(l.exemptionReason).up();
        }
      }
      lineTaxCat.ele('cac:TaxScheme')
        .ele('cbc:Name').txt('KDV').up()
        .ele('cbc:TaxTypeCode').txt('0015').up()
        .up()
        .up()
        .up()
        .up();

      if (l.lineWithholding > 0) {
        line.ele('cac:WithholdingTaxTotal')
          .ele('cbc:TaxAmount', { currencyID: currency }).txt(fmt2(l.lineWithholding)).up()
          .ele('cac:TaxSubtotal')
          .ele('cbc:TaxableAmount', { currencyID: currency }).txt(fmt2(l.lineVat)).up()
          .ele('cbc:TaxAmount', { currencyID: currency }).txt(fmt2(l.lineWithholding)).up()
          .ele('cbc:Percent').txt(String(l.tevPercent)).up()
          .ele('cac:TaxCategory')
          .ele('cac:TaxScheme')
          .ele('cbc:Name').txt('KDV Tevkifat').up()
          .ele('cbc:TaxTypeCode').txt(l.tevCode || '616').up()
          .up()
          .up()
          .up()
          .up();
      }

      line.ele('cac:Item')
        .ele('cbc:Name').txt(l.name).up()
        .up()
        .ele('cac:Price')
        .ele('cbc:PriceAmount', { currencyID: currency }).txt(fmt2(l.unitPrice)).up()
        .up()
        .up();
    }

    return doc.end({ prettyPrint: true });
  }

  static addParty(partyNode, data = {}) {
    const vkn = String(data.vkn || '11111111111').trim();
    const isPerson = vkn.length === 11 && vkn !== '11111111111';

    partyNode.ele('cac:PartyIdentification')
      .ele('cbc:ID', { schemeID: vkn.length === 11 ? 'TCKN' : 'VKN' }).txt(vkn).up()
      .up();

    if (!isPerson) {
      partyNode.ele('cac:PartyName')
        .ele('cbc:Name').txt(data.firma_adi || `${data.ad || ''} ${data.soyad || ''}`.trim() || 'NİHAİ TÜKETİCİ').up()
        .up();
    }

    partyNode.ele('cac:PostalAddress')
      .ele('cbc:StreetName').txt(data.adres || '').up()
      .ele('cbc:CitySubdivisionName').txt(data.ilce || '').up()
      .ele('cbc:CityName').txt(data.il || '').up()
      .ele('cac:Country')
      .ele('cbc:Name').txt(data.ulke || 'Türkiye').up()
      .up()
      .up();

    partyNode.ele('cac:PartyTaxScheme')
      .ele('cac:TaxScheme')
      .ele('cbc:Name').txt(data.vergi_dairesi || '').up()
      .up()
      .up();

    if (isPerson) {
      let firstName = String(data.ad || '').trim();
      let familyName = String(data.soyad || '').trim();
      if (!firstName && !familyName && data.firma_adi) {
        const parts = String(data.firma_adi).trim().split(/\s+/);
        familyName = parts.length > 1 ? parts.pop() : '';
        firstName = parts.join(' ');
      }
      partyNode.ele('cac:Person')
        .ele('cbc:FirstName').txt(firstName).up()
        .ele('cbc:FamilyName').txt(familyName).up()
        .up();
    }
  }
}
