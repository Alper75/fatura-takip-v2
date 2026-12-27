import type { OkcBelgeTipi, OkcOdemeYontemi, OkcRecord } from '../types';
import {
  extractAndValidateVknTckn,
  parseTurkishWrittenAmount,
  validateReceiptMath,
} from './turkishValidator';

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * Türk Lirası formatındaki sayıları güvenli şekilde parse eder:
 * "*3.508,60", "x*1.499,00", "W3,508,60", "1234,56 TL", "*-89, 99" vb.
 */
export function parseTrNumber(raw: string): number {
  if (!raw) return 0;
  let s = raw
    .replace(/[*xXwW₺TLtl\s]/g, '')
    .replace(/[Oo]/g, '0')
    .replace(/[^0-9.,-]/g, '');

  if (!s) return 0;

  // "3,508,60" gibi çift virgüllü OCR hatasını "3508.60" yap
  const commaParts = s.split(',');
  if (commaParts.length > 2) {
    const last = commaParts.pop()!;
    s = commaParts.join('') + '.' + last;
  } else {
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');

    if (lastComma > -1 && lastDot > -1) {
      if (lastComma > lastDot) {
        s = s.replace(/\./g, '').replace(',', '.');
      } else {
        s = s.replace(/,/g, '');
      }
    } else if (lastComma > -1) {
      const decimals = s.length - lastComma - 1;
      if (decimals === 1 || decimals === 2) {
        s = s.replace(',', '.');
      } else {
        s = s.replace(/,/g, '');
      }
    } else if (lastDot > -1) {
      const decimals = s.length - lastDot - 1;
      if (decimals > 2) {
        s = s.replace(/\./g, '');
      }
    }
  }

  const val = parseFloat(s);
  return Number.isFinite(val) ? round2(Math.abs(val)) : 0;
}

/**
 * Bir satırdaki tüm parasal tutarları çeker (örn: "*3.508,60", "*3.,508, 60", "*2.,999,00", "*-89, 99", "*285 00")
 */
function extractAmountsFromLine(line: string): number[] {
  const cleaned = line
    .replace(/[¥￥]/g, '*')
    // "%10.00", "%20", "%01" gibi KDV oranlarını parasal tutar sanma!
    .replace(/%\s*\d{1,2}(?:[.,]\d{1,2})?\b/g, ' ')
    .replace(/(\d)[.,]{2}(\d{3})\b/g, '$1.$2')
    .replace(/(\d)[.,]\s+(\d{2})\b/g, '$1,$2')
    .replace(/([*xX]\d{1,5})\s+(\d{2})(?!\d)/g, '$1,$2');
  const matches = cleaned.match(/[xX*W₺-]?\s*\d{1,3}(?:[.,]\d{3})+[.,]\d{2}|[xX*W₺-]?\s*\d+[.,]\d{2}/g);
  if (!matches) return [];
  return matches.map((m) => parseTrNumber(m)).filter((v) => v > 0);
}

function extractAmountFromLine(line: string): number {
  const amounts = extractAmountsFromLine(line);
  if (amounts.length === 0) return 0;
  return amounts[amounts.length - 1];
}

function normalizeDateToIso(text: string): string {
  const m1 = text.match(/\b(0?[1-9]|[12]\d|3[01])[./-](0?[1-9]|1[0-2])[./-](20\d{2}|\d{2})\b/);
  if (m1) {
    const d = m1[1].padStart(2, '0');
    const mo = m1[2].padStart(2, '0');
    let y = m1[3];
    if (y.length === 2) y = '20' + y;
    return `${y}-${mo}-${d}`;
  }
  const m2 = text.match(/\b(20\d{2})[./-](0?[1-9]|1[0-2])[./-](0?[1-9]|[12]\d|3[01])\b/);
  if (m2) {
    return `${m2[1]}-${m2[2].padStart(2, '0')}-${m2[3].padStart(2, '0')}`;
  }
  return '';
}

function detectExpenseAccount(textUpper: string): string {
  if (/AKARYAKIT|PETROL|OPET|SHELL|BP\b|TOTAL|AYTEMIZ|GO\b|MOTORIN|BENZIN|LPG|OTOGAZ/.test(textUpper)) {
    return '770.01';
  }
  if (/RESTORAN|LOKANTA|CAFE|KAFE|YEMEK|KEBAP|BURGER|PIZZA|KAHVE|STARBUCKS|PASTANE|FIRIN|BOREK|DONER/.test(textUpper)) {
    return '770.02';
  }
  if (/MARKET|YAPI\s*MARKET|KOCTAS|KOÇTAS|KOÇTAŞ|MIGROS|BIM|A101|SOK\b|CARREFOUR|FILE\b|METRO|GROSS|BAKKAL|GIDA|BAUHAUS|TEKZEN/.test(textUpper)) {
    return '770.03';
  }
  if (/OTOPARK|ISPARK|HGS|OGS|KOPRU|OTOYOL|TAKSI|UBER|BITAKSI|ULASIM/.test(textUpper)) {
    return '770.04';
  }
  if (/KIRTASIYE|OFIS|MATBAA|KOPYA|FOTOKOPI|KARGO|YURTICI|ARAS|MNG|PTT/.test(textUpper)) {
    return '770.05';
  }
  if (/ECZANE|SAGLIK|HASTANE|KLINIK/.test(textUpper)) {
    return '770.06';
  }
  return '770.01';
}

/**
 * Satırdan Türkiye KDV oranını yakalar:
 * - %01, %1, %10, %20, %0, %08, %18
 * - 01%, 10%, 20%
 * - #01, #10, #20
 * - Nokta vuruşlu termal fiş OCR hataları: "401", "410", "420", "K20", "X20" (satırda tutar da varsa!)
 */
function extractKdvRateFromLine(upperLine: string, hasAmount: boolean): 0 | 1 | 10 | 20 | null {
  const m1 = upperLine.match(/[%#]\s*(0?1|10|20|00|0|0?8|18)(?!\d)/);
  if (m1) {
    const n = parseInt(m1[1], 10);
    if (n === 0) return 0;
    if (n === 1) return 1;
    if (n === 8 || n === 10) return 10;
    if (n === 18 || n === 20) return 20;
  }

  const m2 = upperLine.match(/(?:^|\s)(0?1|10|20|00|0|0?8|18)\s*%/);
  if (m2) {
    const n = parseInt(m2[1], 10);
    if (n === 0) return 0;
    if (n === 1) return 1;
    if (n === 8 || n === 10) return 10;
    if (n === 18 || n === 20) return 20;
  }

  const m3 = upperLine.match(/KDV\s*[:.]?\s*(0?1|10|20|0?8|18)(?!\d|,|\.)/);
  if (m3) {
    const n = parseInt(m3[1], 10);
    if (n === 1) return 1;
    if (n === 8 || n === 10) return 10;
    if (n === 18 || n === 20) return 20;
  }

  // Termal fişlerde Tesseract "%" karakterini sıklıkla "4", "K", "X", "B", "U", "*" olarak okur
  // Örn: "18383 420 *1.499,00", "Latte Orta Tw B10 *180,00", "ÇEK PAS u20 *129,90", "Xx20 *589,90", "Mini Cookies *10"
  if (hasAmount || /\*\s*(0?1|10|20)\b/.test(upperLine)) {
    const m4 = upperLine.match(/(?:^|\s)[4KXBSU*]{1,2}(01|10|20|08|18)(?=\s|$|[-—*xX>])/);
    if (m4) {
      const n = parseInt(m4[1], 10);
      if (n === 1) return 1;
      if (n === 8 || n === 10) return 10;
      if (n === 18 || n === 20) return 20;
    }
  }

  return null;
}

export function detectDocumentType(rawText: string, hint?: OkcBelgeTipi): OkcBelgeTipi {
  const upper = (rawText || '').toLocaleUpperCase('tr-TR');
  // Normal her ÖKC fişinin altında EKÜ NO ve Z NO yazar; FİŞ NO / BİLGİ FİŞİ / PARA ÜSTÜ varsa genelde ÖKC fişidir!
  const strongReceiptSignals = /B[İI]LG[İI]\s*F[İI][ŞS][İI]|PARA\s*[ÜU]ST[ÜU]|E-ARS[İI]V\s*FATURA/.test(upper);
  const strongZSignals = [
    /Z\s*[-:]?\s*RAPORU/,
    /[O0]T[O0]MAT[İI]K\s*Z\s*RPR/,
    /G[ÜU]N\s*SONU\s*RAPOR/,
    /G[ÜU]NL[ÜU]K\s*F[İI][ŞS]\s*D[ÖO]K[ÜU]M/,
    /MAL[İI]\s*BELLEK/,
    /MAL[İI]\s*RAPOR/,
    /G[ÜU]NL[ÜU]K\s*TOPLAM/,
    /K[ÜU]M[ÜU]LAT[İI]F|K[ÜU]MSAT|KUMSAT/,
    /SATI[ŞS]\s*TOPLAMI|TOPSAT/,
    /BELGE\s*T[İI]PLER[İI]/,
    /Z\s*SAYACI/,
  ];
  const zScore = strongZSignals.reduce((acc, rx) => acc + (rx.test(upper) ? 1 : 0), 0);
  if (zScore >= 2) return 'z_raporu';
  if (zScore === 1 && !strongReceiptSignals) return 'z_raporu';
  return hint || 'okc_fis';
}

export interface ParsedReceiptDraft extends Partial<OkcRecord> {
  belgeTipi: OkcBelgeTipi;
  ocrGuven: number;
  structuredScore: number;
  warnings: string[];
  isSuspect: boolean;
  suspectReasons: string[];
  vknValid: boolean;
}

const BANK_POS_RX = /K\.?\s*KART|KRED[İI]\s*KART|BANKA\s*KART|KASA\s*KRED[İI1]|QR\s*KAR[TI]|TR\s*KAREKOD|KAREKOD|POS\s*T[O0]PLAM|VISA|MASTERCARD|TEMASSIZ|ORTAK\s*POS|YAPI\s*KRED[İI]|GARANT[İI]|AKBANK|[İI][ŞS]\s*BANK|Z[İI]RAAT|HALKBANK|VAKIFBANK|QNB|F[İI]NANSBANK|DEN[İI]ZBANK|\bTEB\b|ENPARA|WORLD|BONUS|MAXIMUM|AXESS|PARAF/;

/**
 * Türkçe ÖKC Perakende Fişi ve Z Raporu yerel ayrıştırıcısı.
 */
export function parseTurkishReceiptText(
  rawText: string,
  tesseractConfidence: number,
  options?: { forcedType?: OkcBelgeTipi; fileName?: string }
): ParsedReceiptDraft {
  const lines = (rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const upperFull = (rawText || '').toLocaleUpperCase('tr-TR');
  const belgeTipi = options?.forcedType || detectDocumentType(rawText);

  // 1) Tarih & Saat
  let tarih = '';
  for (const line of lines) {
    if (/TAR[İI]H|\d{2}[./-]\d{2}[./-]\d{2,4}/i.test(line)) {
      const candidate = normalizeDateToIso(line);
      if (candidate) {
        tarih = candidate;
        break;
      }
    }
  }
  const hasRealDate = Boolean(tarih);
  if (!tarih) tarih = new Date().toISOString().split('T')[0];

  const saatMatch = rawText.match(/(?:SAAT\s*[:.]?\s*)?([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?/i);
  const saat = saatMatch ? `${saatMatch[1].padStart(2, '0')}:${saatMatch[2]}` : '';

  // 2) VKN / TCKN (Resmi Türkiye VKN/TCKN sağlama algoritması + tek hane OCR tamiri)
  const vknCheck = extractAndValidateVknTckn(rawText);
  const vknTckn = vknCheck.vknTckn;
  const writtenAmount = parseTurkishWrittenAmount(rawText);

  // 3) Fiş No / Z No / EKÜ No
  let belgeNo = '';
  let zNo = '';
  let ekuNo = '';

  const zMatch =
    rawText.match(/Z\s*[-]?\s*(?:NO|RAPOR\s*NO|SAYACI)\s*[:.#]?\s*([0-9A-Z-]{1,12})/i) ||
    rawText.match(/(?:^|\n)\s*Z\s*[-–—]{1,3}\s*(\d{1,12})\b/i) ||
    (belgeTipi === 'z_raporu' ? rawText.match(/RAPOR\s*NO\s*[:.#]?\s*(\d{1,12})\b/i) : null);
  if (zMatch) zNo = zMatch[1].trim();

  const ekuMatch = rawText.match(/EK[ÜU]\s*(?:NO)?\s*[:.#]?\s*([0-9A-Z-]{1,14})/i);
  if (ekuMatch) ekuNo = ekuMatch[1].trim();

  const fisMatch = rawText.match(/(?:F[İI][ŞS]\s*NO|BELGE\s*NO|SIRA\s*NO|FATURA\s*NO|PROV[İI]ZYON)\s*[:.#]?\s*([0-9A-Z-]{1,16})/i);
  if (fisMatch) belgeNo = fisMatch[1].trim();
  if (!belgeNo && zNo) belgeNo = `Z-${zNo}`;

  // 4) Ünvan / İşyeri Adı
  const junkRx = /^(T\.?C\.?|B[İI]LG[İI]\s*F[İI][ŞS][İI]|MAL[İI]\s*DE[ĞG]ER[İI]|TE[ŞS]EKK[ÜU]R|TAR[İI]H|SAAT|F[İI][ŞS]|Z\s*NO|EK[ÜU]|TEL|FAX|MERS[İI]S|WWW\.|HTTP)/i;
  const headerCandidates = lines
    .slice(0, 7)
    .filter((l) => l.length >= 4 && !junkRx.test(l) && !/^\d[\d\s./:-]+$/.test(l));
  const unvan = headerCandidates.slice(0, 2).join(' ').slice(0, 90) || '';

  // 5) Tutarlar, Çoklu KDV oranları ve Ödeme ayrımı
  let toplamTutar = 0;
  let araToplam = 0;
  let kdvTutari = 0;
  let nakitTutar = 0;
  let paraUstuTutar = 0;
  let krediKartiTutar = 0;
  let yemekKartiTutar = 0;
  let indirimToplam = 0;

  let kdv0Matrah = 0;
  let kdv1Matrah = 0;
  let kdv1Tutar = 0;
  let kdv10Matrah = 0;
  let kdv10Tutar = 0;
  let kdv20Matrah = 0;
  let kdv20Tutar = 0;

  // ÖKC fişlerinde her ürün satırı KDV DAHİL brüt tutardır.
  // Önce oran bazında KDV dahil brüt toplamları biriktir (indirimleri düş),
  // en sonda 1.01 / 1.10 / 1.20'ye tek seferde bölerek kuruş kaymasız Matrah & KDV ayır!
  let brut0 = 0;
  let brut1 = 0;
  let brut10 = 0;
  let brut20 = 0;
  let zSummaryHasBuckets = false;

  const detectedRates = new Set<0 | 1 | 10 | 20>();
  const bottomCandidates: number[] = [];

  let krediBankaTutar = 0;
  let qrKartTutar = 0;
  let skipNextCancelledAmount = false;
  let zPercentKdv1 = 0;
  let zPercentKdv10 = 0;
  let zPercentKdv20 = 0;

  let zSection: 'header' | 'daily' | 'kdv' | 'dept' | 'payment' | 'docTypes' | 'counters' = 'header';
  let topTotalsCandidates: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const u = line.toLocaleUpperCase('tr-TR');
    const lineAmount = extractAmountFromLine(line);
    const nextLineAmt = i + 1 < lines.length ? extractAmountFromLine(lines[i + 1]) : 0;
    const nextLineIsToplam = i + 1 < lines.length && /^\s*T[O0]P(LAM|LAN)\b/i.test(lines[i + 1]);

    // Kümülatif ve Mali Bellek satırlarını kesinlikle atla!
    if (/K[ÜU]M\s*SAT|K[ÜU]M\s*KDV|K[ÜU]M[ÜU]LAT[İI]F|MAL[İI]\s*BELLEK/.test(u)) {
      continue;
    }

    // Z Raporu bölüm başlıkları (Hugin / Beko / Ingenico / Profilo / PayGo)
    if (belgeTipi === 'z_raporu') {
      if (/G[ÜU]NL[ÜU]K\s*F[İI][ŞS]\s*D[ÖO]K/.test(u)) { zSection = 'daily'; continue; }
      if (/KDV\s*B[İI]LG[İI]LER/.test(u) && lineAmount === 0) { zSection = 'kdv'; continue; }
      if (/DEPAR[TY][MH]AN\s*B[İI]LG/.test(u)) { zSection = 'dept'; continue; }
      if (/[ÖO]DE[MH]E\s*B[İI]LG/.test(u)) { zSection = 'payment'; continue; }
      if (/BELGE\s*T[İI]PLER/.test(u)) { zSection = 'docTypes'; continue; }
      if (/SAYA[ÇC]LAR/.test(u)) { zSection = 'counters'; continue; }
    }

    // Sayaçlar bölümünü atla (ARTTIRIM, İNDİRİM, DÜZELTME = 0)
    if (zSection === 'counters') {
      continue;
    }

    // İptal edilen satış fişi satırı ve hemen altındaki tutar satırını atla!
    if (/[İI]PTAL\s*ED[İI]LEN|[İI]PTAL\s*F[İI][ŞS]/.test(u)) {
      if (lineAmount === 0) skipNextCancelledAmount = true;
      continue;
    }
    if (skipNextCancelledAmount) {
      skipNextCancelledAmount = false;
      if (lineAmount > 0 && !/[A-ZÇĞİÖŞÜ]{3}/.test(u)) continue;
    }

    const isNegativeDiscount = /\*-\s*\d|-\s*\d+[.,]\d{2}|[İI]ND[İI]R[İI]M|ISKONTO|KAZANCINIZ/.test(u);

    // İndirim satırı (örn: "RI TECH ÜÇLÜ ANH TOP%20 *-89,99") -> kendi KDV oranının brütünden düş!
    if (isNegativeDiscount && lineAmount > 0 && !/KAZANCINIZ/.test(u)) {
      const rate = extractKdvRateFromLine(u, true);
      if (rate !== null) {
        detectedRates.add(rate);
        if (rate === 0) brut0 = round2(Math.max(0, brut0 - lineAmount));
        else if (rate === 1) brut1 = round2(Math.max(0, brut1 - lineAmount));
        else if (rate === 10) brut10 = round2(Math.max(0, brut10 - lineAmount));
        else if (rate === 20) brut20 = round2(Math.max(0, brut20 - lineAmount));
      }
      indirimToplam = round2(indirimToplam + lineAmount);
      continue;
    }

    // Ara Toplam
    if (/ARA\s*T[O0]PLAM/.test(u)) {
      if (lineAmount > 0) araToplam = Math.max(araToplam, lineAmount);
      continue;
    }

    // Z Raporu "%01 KDV *129,74", "%10 KDV ...", "%20 KDV ..." satırlarını KDV olarak ayır (satış brütüne ekleme!)
    if (belgeTipi === 'z_raporu' && /KD[VUY]/.test(u) && /%/.test(u)) {
      const zKdvRate = extractKdvRateFromLine(u, lineAmount > 0);
      if (zKdvRate !== null && lineAmount > 0) {
        detectedRates.add(zKdvRate);
        if (zKdvRate === 1) zPercentKdv1 = Math.max(zPercentKdv1, lineAmount);
        else if (zKdvRate === 10) zPercentKdv10 = Math.max(zPercentKdv10, lineAmount);
        else if (zKdvRate === 20) zPercentKdv20 = Math.max(zPercentKdv20, lineAmount);
      }
      continue;
    }

    // Toplam KDV (TOPKDV, T0PKDV, TOPKOV, T.KDV, KDV TOPLAM, -KDV TOPLAMI, KDV *584,77)
    const isTopKdv =
      /(?:^|[-•]\s*)T[O0]P\.?\s*KD[VUY]|T[O0]PK[O0]V|T[O0]PLAM\s*KDV|KDV\s*T[O0]PLAM[Iİ]?|G[ÜU]NL[ÜU]K\s*KDV|KDV\s*TUTAR|^KDV\s*[:*]/i.test(u) &&
      !/%/.test(u);
    if (isTopKdv) {
      const val = lineAmount > 0 ? lineAmount : nextLineAmt;
      // RapidOCR satır kaymasında -KDV TOPLAMI yanına genel toplam (8.666,56) gelebilir -> mevcut KDV'yi ezme!
      const alreadyPlausibleKdv = kdvTutari > 0 && val > kdvTutari * 4;
      if (val > 0 && !alreadyPlausibleKdv) kdvTutari = Math.max(kdvTutari, val);
      continue;
    }

    // Genel Toplam / Günlük Toplam (TOPLAM, TOPLAN, TOPSAT, SATIŞ TOPLAMI, NET SATIŞ, BRÜT SATIŞ, KASA ... TOP)
    // ÖNEMLİ: Z raporunun DEPARTMAN / ÖDEME bölümlerindeki ara "TOPLAM" satırlarını genel toplam yapma!
    if (
      /(?:^|GENEL\s*|G[ÜU]NL[ÜU]K\s*)[TY][O0]P(?:LAM|LAN)|SATI[ŞS]\s*T[O0]PLAM[Iİ]?|T[O0]P\.?\s*SAT|T[O0]PLAM\s*SATI[ŞS]|NET\s*SATI[ŞS]|BR[ÜU]T\s*SATI[ŞS]|[ÖO]DENECEK|TA\s*LAM|^TOP\s+[*xX]?\d/.test(u) &&
      !/ARA\s*T[O0]PLAM|KDV|K[ÜU]M|BELGE|ADET|[İI]PTAL/.test(u)
    ) {
      const val = lineAmount > 0 ? lineAmount : nextLineAmt;
      if (val > 0 && zSection !== 'dept' && zSection !== 'payment') {
        toplamTutar = val;
        topTotalsCandidates.push(val);
      }
      continue;
    }

    // QR Kart / TR Karekod (ayrı topla, sonra Kredi Kartı POS ile birleştir)
    if (/QR\s*KAR[TI]|TR\s*KAREKOD|KAREKOD/.test(u)) {
      const nextIsOtherPay = i + 1 < lines.length && /NAK[İI]T|D[İI][ĞG]ER|GARANT[İI]|AKBANK|YAPI\s*KRED[İI]|KASA\s*KRED/i.test(lines[i + 1]);
      const val = lineAmount > 0 ? lineAmount : (nextLineIsToplam || !nextIsOtherPay ? nextLineAmt : 0);
      if (val > 0) qrKartTutar = Math.max(qrKartTutar, val);
      continue;
    }

    // Kredi Kartı / Banka POS (Yapı Kredi, Garanti, Akbank, KREDİ, KASA KREDİ / KASAKREDI vb.)
    if (BANK_POS_RX.test(u) || (zSection === 'payment' && /\bKRED[İI1]\b/.test(u)) || (zSection === 'docTypes' && /^-?\s*KRED[İI1]\b/.test(u))) {
      const nextIsOtherPay = i + 1 < lines.length && /NAK[İI]T|KAREKOD|D[İI][ĞG]ER|KASA\s*\(/i.test(lines[i + 1]);
      const val = lineAmount > 0 ? lineAmount : (nextLineIsToplam || !nextIsOtherPay ? nextLineAmt : 0);
      if (val > 0) {
        krediBankaTutar = Math.max(krediBankaTutar, val);
      }
      continue;
    }

    // Yemek Kartı
    if (/MULTINET|SODEXO|TICKET|METROPOL|SETCARD|YEMEK\s*KART|EDENRED|PLUXEE/.test(u)) {
      const val = lineAmount > 0 ? lineAmount : (nextLineIsToplam ? nextLineAmt : 0);
      if (val > 0) yemekKartiTutar = round2(yemekKartiTutar + val);
      continue;
    }

    // Para Üstü (Nakit verilen tutardan düşülerek net ödeme bulunur: 200 - 20 = 180, 1000 - 155 = 845)
    if (/PARA\s*[ÜU]ST[ÜU]/.test(u)) {
      if (lineAmount > 0) paraUstuTutar = Math.max(paraUstuTutar, lineAmount);
      continue;
    }

    // Nakit (NAKIT TAHSILAT / KASA NAKIT / ASA NAKIT / ÖDEME NAKİT -> tutar bir alt satırda olabilir!)
    if (/(?:NAK[İI]T|PE[ŞS][İI]N|ASA\s*NAK[İI]T)/.test(u) && !/KASA\s*\(NAK/.test(u)) {
      const nextIsOtherPay = i + 1 < lines.length && /KRED[İI1]|KAREKOD|D[İI][ĞG]ER|POS/i.test(lines[i + 1]);
      const val = lineAmount > 0 ? lineAmount : (nextLineIsToplam || !nextIsOtherPay ? nextLineAmt : 0);
      if (val > 0) nakitTutar = Math.max(nakitTutar, val);
      continue;
    }

    // Son 6 satırdaki çıplak yıldızlı tutarları kaydet
    if (i >= Math.max(0, lines.length - 6) && lineAmount > 0 && /^\s*[*xX]?\d/.test(line)) {
      bottomCandidates.push(lineAmount);
    }

    // Ürün veya KDV oranı satırları
    const rate = extractKdvRateFromLine(u, lineAmount > 0);
    if (rate !== null && !/K[ÜU]M[ÜU]LAT[İI]F|KAZANCINIZ/.test(u)) {
      detectedRates.add(rate);
      const amounts = extractAmountsFromLine(line);

      if (amounts.length >= 2 && /KDV|MATRAH|SATI[ŞS]|TOPLAM/.test(u)) {
        // Z raporu özet satırı (Matrah + KDV ayrı basılmış)
        zSummaryHasBuckets = true;
        const sorted = [...amounts].sort((a, b) => a - b);
        const kdvPart = sorted[0];
        const grossOrMatrah = sorted[sorted.length - 1];
        const matrahPart =
          Math.abs(grossOrMatrah - kdvPart) > 0.01 && grossOrMatrah > kdvPart * 3
            ? round2(grossOrMatrah - (u.includes('MATRAH') ? 0 : kdvPart))
            : grossOrMatrah;
        if (rate === 1) { kdv1Tutar = round2(kdv1Tutar + kdvPart); kdv1Matrah = round2(kdv1Matrah + matrahPart); }
        else if (rate === 10) { kdv10Tutar = round2(kdv10Tutar + kdvPart); kdv10Matrah = round2(kdv10Matrah + matrahPart); }
        else if (rate === 20) { kdv20Tutar = round2(kdv20Tutar + kdvPart); kdv20Matrah = round2(kdv20Matrah + matrahPart); }
        else if (rate === 0) { kdv0Matrah = round2(kdv0Matrah + grossOrMatrah); }
      } else if (amounts.length >= 1) {
        // ÖKC ürün satırı: KDV DAHİL brüt tutarı ilgili oran kovasına ekle
        const grossVal = amounts[amounts.length - 1];
        if (rate === 0) brut0 = round2(brut0 + grossVal);
        else if (rate === 1) brut1 = round2(brut1 + grossVal);
        else if (rate === 10) brut10 = round2(brut10 + grossVal);
        else if (rate === 20) brut20 = round2(brut20 + grossVal);
      }
    }
  }

  // Z raporunda birden fazla toplam satırı varsa (GÜNLÜK TOPLAM, KDV TOPLAM, SATIŞ TOPLAMI)
  // son satıra körü körüne güvenme; KDV oranıyla uyumlu en yüksek/sık tekrar eden tutarı seç!
  if (belgeTipi === 'z_raporu' && topTotalsCandidates.length > 0) {
    const freq = new Map<string, { val: number; count: number }>();
    for (const v of topTotalsCandidates) {
      const k = v.toFixed(2);
      const prev = freq.get(k) || { val: v, count: 0 };
      prev.count++;
      freq.set(k, prev);
    }
    const sortedZ = Array.from(freq.values()).sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return b.val - a.val;
    });
    const bestZ = sortedZ.find((c) => c.val >= Math.max(kdvTutari, 0) * 5.2) || sortedZ[0];
    if (bestZ) toplamTutar = bestZ.val;
  }

  // Banka Kredi Kartı + QR Kart / TR Karekod toplamı
  // (BELGE TİPLERİ altındaki -KREDI bazen QR'ı zaten içerir: 8.174,20 + 207,00 = 8.381,20!)
  krediKartiTutar =
    topTotalsCandidates.length > 0 &&
    krediBankaTutar > 0 &&
    qrKartTutar > 0 &&
    krediBankaTutar + qrKartTutar > Math.max(...topTotalsCandidates) + 0.5
      ? krediBankaTutar
      : round2(krediBankaTutar + qrKartTutar);

  // Z raporunda "%01 KDV" gibi açık KDV satırları okunduysa ve toplam KDV boşsa topla
  const zPercentKdvSum = round2(zPercentKdv1 + zPercentKdv10 + zPercentKdv20);
  if (kdvTutari <= 0 && zPercentKdvSum > 0) {
    kdvTutari = zPercentKdvSum;
  }

  // KDV dahil oran kovalarından (brut0 / brut1 / brut10 / brut20) 1.01, 1.10, 1.20'ye bölerek Matrah & KDV hesapla
  const calcBucketsFromGross = (b0: number, b1: number, b10: number, b20: number) => {
    kdv0Matrah = round2(b0);
    kdv1Matrah = b1 > 0 ? round2(b1 / 1.01) : 0;
    kdv1Tutar = b1 > 0 ? round2(b1 - kdv1Matrah) : 0;
    kdv10Matrah = b10 > 0 ? round2(b10 / 1.10) : 0;
    kdv10Tutar = b10 > 0 ? round2(b10 - kdv10Matrah) : 0;
    kdv20Matrah = b20 > 0 ? round2(b20 / 1.20) : 0;
    kdv20Tutar = b20 > 0 ? round2(b20 - kdv20Matrah) : 0;
  };

  const brutSum = round2(brut0 + brut1 + brut10 + brut20);
  if (!zSummaryHasBuckets && brutSum > 0) {
    calcBucketsFromGross(brut0, brut1, brut10, brut20);
  }

  // Nakit tutardan Para Üstü düşülerek net nakit ödeme hesaplanır (örn: 1000 - 155 = 845, 200 - 20 = 180)
  if (nakitTutar > 0 && paraUstuTutar > 0 && nakitTutar > paraUstuTutar) {
    nakitTutar = round2(nakitTutar - paraUstuTutar);
  }

  // TOPLAM tutarı 6 sinyalli konsensüs oylaması (softviser/fis-ocr deterministik yaklaşımı):
  // Sinyaller: [1] TOPLAM satırı, [2] Yazıyla Tutar ("ÜçBinBeşYüzSekiz TL..."),
  // [3] Net Ödeme (Nakit - Para Üstü / Kredi Kartı), [4] Ara Toplam - İndirim,
  // [5] KDV Oranlı Ürün Satırları Toplamı, [6] Alt satır yıldızlı tutar
  const bucketGrossSum = round2(
    kdv0Matrah + kdv1Matrah + kdv1Tutar + kdv10Matrah + kdv10Tutar + kdv20Matrah + kdv20Tutar
  );
  const paidRawSum = round2(nakitTutar + krediKartiTutar + yemekKartiTutar);
  const araNet = araToplam > 0 ? round2(Math.max(0, araToplam - indirimToplam)) : 0;

  // Baştaki "* -> 4" OCR hatasını düzeltmiş aday (örn: 46.465,54 -> 6.465,54, 4845,68 -> 845,68)
  const topStr = toplamTutar.toFixed(2);
  const strippedTop =
    topStr.startsWith('4') && toplamTutar >= 400 ? round2(parseFloat(topStr.slice(1))) : 0;

  const signalPool: Array<{ name: string; val: number; weight: number }> = [];
  if (writtenAmount > 0) signalPool.push({ name: 'yazı', val: writtenAmount, weight: 3 });
  if (toplamTutar > 0) signalPool.push({ name: 'toplam', val: toplamTutar, weight: 2.5 });
  if (strippedTop > 0) signalPool.push({ name: 'toplam_strip4', val: strippedTop, weight: 1.5 });
  if (paidRawSum > 0) signalPool.push({ name: 'odeme', val: paidRawSum, weight: 2.2 });
  if (araNet > 0) signalPool.push({ name: 'ara_net', val: araNet, weight: 2.0 });
  if (bucketGrossSum > 0) signalPool.push({ name: 'satir', val: bucketGrossSum, weight: 2.0 });
  if (bottomCandidates.length > 0) {
    signalPool.push({ name: 'alt', val: bottomCandidates[bottomCandidates.length - 1], weight: 1.0 });
  }

  // En az 2 bağımsız sinyal ±0.50 TL içinde uzlaşıyorsa en yüksek ağırlıklı uzlaşıyı seç!
  let consensusTotal = 0;
  let bestScore = 0;
  for (const s of signalPool) {
    let score = s.weight;
    let supporters = 1;
    for (const other of signalPool) {
      if (other.name === s.name) continue;
      // toplam ve toplam_strip4 aynı satırdan geldiği için birbirini desteklemesin
      if (
        (s.name === 'toplam' && other.name === 'toplam_strip4') ||
        (s.name === 'toplam_strip4' && other.name === 'toplam')
      ) {
        continue;
      }
      if (Math.abs(s.val - other.val) <= 0.55) {
        score += other.weight;
        supporters++;
      }
    }
    // KDV oranı mantıksal uyumu bonus (+1.5 puan)
    if (kdvTutari > 0 && s.val > 0) {
      const kdvRatio = kdvTutari / s.val;
      if (kdvRatio >= 0.008 && kdvRatio <= 0.175) {
        score += 1.5;
      }
    }
    if (supporters >= 2 && score > bestScore) {
      bestScore = score;
      consensusTotal = s.val;
    }
  }

  if (consensusTotal > 0) {
    toplamTutar = consensusTotal;
  } else {
    // Uzlaşı yoksa öncelik sırası + tekil çapraz doğrulama
    if (writtenAmount > 0 && (toplamTutar <= 0 || Math.abs(writtenAmount - toplamTutar) > toplamTutar * 0.3)) {
      toplamTutar = writtenAmount;
    }
    if (toplamTutar <= 0 && bucketGrossSum > 0) toplamTutar = bucketGrossSum;
    if (toplamTutar <= 0 && paidRawSum > 0) toplamTutar = paidRawSum;
    if (toplamTutar <= 0 && araNet > 0) toplamTutar = araNet;
    if (toplamTutar <= 0 && bottomCandidates.length > 0) {
      toplamTutar = bottomCandidates[bottomCandidates.length - 1];
    }

    if (strippedTop > 0 && toplamTutar === parseFloat(topStr)) {
      const matchesBucket = bucketGrossSum > 0 && Math.abs(strippedTop - bucketGrossSum) <= Math.max(50, strippedTop * 0.35);
      const matchesKdv =
        kdvTutari > 0 &&
        kdvTutari / toplamTutar < 0.04 &&
        kdvTutari / strippedTop >= 0.05 &&
        kdvTutari / strippedTop <= 0.18;
      const matchesPaid = paidRawSum > 0 && Math.abs(strippedTop - paidRawSum) <= Math.max(5, strippedTop * 0.05);
      if (matchesBucket || matchesKdv || matchesPaid) {
        toplamTutar = strippedTop;
      }
    }

    if (paidRawSum > 0 && toplamTutar > paidRawSum * 4) {
      toplamTutar = paidRawSum;
    } else if (bucketGrossSum > 0 && toplamTutar > bucketGrossSum * 4) {
      toplamTutar = bucketGrossSum;
    }
  }

  // Türkiye'de en yüksek KDV oranı %20'dir (KDV dahil tutarın en fazla 20/120 = %16.67'si).
  // OCR yıldız/gürültü yüzünden "*584,77" -> "4.684,77" gibi imkansız bir KDV okursa reddet!
  if (toplamTutar > 0 && kdvTutari > round2(toplamTutar * 0.18 + 0.5)) {
    kdvTutari = 0;
  }

  // ÖKC ürün satırlarından (1.01 / 1.10 / 1.20) hesaplanan kovalar TOPLAM ile uyumluysa
  // doğrudan onları esas al (Z raporunda basılı TOPKDV tek oranla tutarlıysa kuruşu kuruşuna basılı değeri koru!)
  let multiKdvSum = round2(kdv1Tutar + kdv10Tutar + kdv20Tutar);
  if (toplamTutar > 0 && bucketGrossSum > 0) {
    const diff = Math.abs(bucketGrossSum - toplamTutar);
    if (diff <= Math.max(1.0, toplamTutar * 0.03)) {
      const keepPrintedZTopKdv =
        belgeTipi === 'z_raporu' &&
        kdvTutari > 0 &&
        multiKdvSum > 0 &&
        Math.abs(kdvTutari - multiKdvSum) <= Math.max(0.5, kdvTutari * 0.02);
      if (keepPrintedZTopKdv) {
        if (kdv1Tutar > 0 && kdv10Tutar === 0 && kdv20Tutar === 0) {
          kdv1Tutar = kdvTutari;
          kdv1Matrah = round2(Math.max(0, toplamTutar - kdvTutari));
        } else if (kdv10Tutar > 0 && kdv1Tutar === 0 && kdv20Tutar === 0) {
          kdv10Tutar = kdvTutari;
          kdv10Matrah = round2(Math.max(0, toplamTutar - kdvTutari));
        } else if (kdv20Tutar > 0 && kdv1Tutar === 0 && kdv10Tutar === 0) {
          kdv20Tutar = kdvTutari;
          kdv20Matrah = round2(Math.max(0, toplamTutar - kdvTutari));
        }
      } else if (multiKdvSum > 0 && multiKdvSum <= round2(toplamTutar * 0.18 + 0.5)) {
        kdvTutari = multiKdvSum;
      }
    } else if (diff > Math.max(2, toplamTutar * 0.08)) {
      // Bazı ürün satırları kırışıklık yüzünden atlanmış:
      // Tek oranlı fişse net TOPLAM'ı o orana (1.01 / 1.10 / 1.20) bölerek hesapla!
      kdv0Matrah = 0;
      kdv1Matrah = 0; kdv1Tutar = 0;
      kdv10Matrah = 0; kdv10Tutar = 0;
      kdv20Matrah = 0; kdv20Tutar = 0;
      multiKdvSum = 0;
    }
  }

  if (kdvTutari <= 0 && multiKdvSum > 0 && (toplamTutar <= 0 || multiKdvSum <= round2(toplamTutar * 0.18 + 0.5))) {
    kdvTutari = multiKdvSum;
  }

  // Tek bir KDV oranı tespit edildiyse ve kova boşsa TOPLAM'ı 1.01 / 1.10 / 1.20'ye bölerek Matrah + KDV üret
  // (Z raporunda basılı TOPKDV tek oranla tutarlıysa kuruşu kuruşuna basılı değeri koru!)
  if (multiKdvSum === 0 && toplamTutar > 0 && detectedRates.size === 1) {
    const singleRate = Array.from(detectedRates)[0];
    if (singleRate === 0) calcBucketsFromGross(toplamTutar, 0, 0, 0);
    else if (singleRate === 1) calcBucketsFromGross(0, toplamTutar, 0, 0);
    else if (singleRate === 10) calcBucketsFromGross(0, 0, toplamTutar, 0);
    else if (singleRate === 20) calcBucketsFromGross(0, 0, 0, toplamTutar);
    multiKdvSum = round2(kdv1Tutar + kdv10Tutar + kdv20Tutar);
    const keepPrintedSingleZ =
      belgeTipi === 'z_raporu' &&
      kdvTutari > 0 &&
      multiKdvSum > 0 &&
      Math.abs(kdvTutari - multiKdvSum) <= Math.max(0.5, kdvTutari * 0.02);
    if (keepPrintedSingleZ) {
      if (singleRate === 1) { kdv1Tutar = kdvTutari; kdv1Matrah = round2(Math.max(0, toplamTutar - kdvTutari)); }
      else if (singleRate === 10) { kdv10Tutar = kdvTutari; kdv10Matrah = round2(Math.max(0, toplamTutar - kdvTutari)); }
      else if (singleRate === 20) { kdv20Tutar = kdvTutari; kdv20Matrah = round2(Math.max(0, toplamTutar - kdvTutari)); }
      multiKdvSum = kdvTutari;
    } else if (kdvTutari <= 0) {
      kdvTutari = multiKdvSum;
    }
  }

  const matrah = toplamTutar > 0 ? round2(Math.max(0, toplamTutar - kdvTutari)) : 0;

  // 2 oranlı KDV çözümü (Doğrusal Denklem Sistemi):
  // M1 + M2 = Matrah ve r1*M1 + r2*M2 = KDV  =>  M2 = (KDV - r1*Matrah) / (r2 - r1)
  // Örn: Koçtaş %10 + %20 fişinde Matrah=5544.69, KDV=920.85 -> %10: 1880.88 / 188.09, %20: 3663.81 / 732.76 (kuruşuna kadar tam!)
  const solveTwoRates = (rLow: 0 | 1 | 10, rHigh: 1 | 10 | 20): boolean => {
    const r1 = rLow / 100;
    const r2 = rHigh / 100;
    if (matrah <= 0 || kdvTutari <= 0) return false;
    const eff = kdvTutari / matrah;
    if (eff <= r1 + 0.002 || eff >= r2 - 0.002) return false;

    const mHigh = round2((kdvTutari - r1 * matrah) / (r2 - r1));
    const mLow = round2(matrah - mHigh);
    if (mHigh <= 0 || mLow <= 0) return false;

    const kHigh = round2(mHigh * r2);
    const kLow = round2(kdvTutari - kHigh);
    if (kHigh < 0 || kLow < 0) return false;

    kdv0Matrah = 0; kdv1Matrah = 0; kdv1Tutar = 0;
    kdv10Matrah = 0; kdv10Tutar = 0; kdv20Matrah = 0; kdv20Tutar = 0;

    if (rLow === 0) { kdv0Matrah = mLow; }
    else if (rLow === 1) { kdv1Matrah = mLow; kdv1Tutar = kLow; }
    else if (rLow === 10) { kdv10Matrah = mLow; kdv10Tutar = kLow; }

    if (rHigh === 1) { kdv1Matrah = mHigh; kdv1Tutar = kHigh; }
    else if (rHigh === 10) { kdv10Matrah = mHigh; kdv10Tutar = kHigh; }
    else if (rHigh === 20) { kdv20Matrah = mHigh; kdv20Tutar = kHigh; }

    multiKdvSum = round2(kdv1Tutar + kdv10Tutar + kdv20Tutar);
    return true;
  };

  // Oran kovaları boş ama TOPKDV & Matrah varsa:
  if (multiKdvSum === 0 && kdv0Matrah === 0 && toplamTutar > 0 && kdvTutari > 0 && matrah > 0) {
    let solved = false;
    // 1) Fişte tam 2 farklı oran tespit edildiyse doğrudan o 2 oranla kuruşu kuruşuna çöz
    if (detectedRates.size === 2) {
      const sortedRates = Array.from(detectedRates).sort((a, b) => a - b) as [0 | 1 | 10, 1 | 10 | 20];
      solved = solveTwoRates(sortedRates[0], sortedRates[1]);
    }
    // 2) Efektif oran %10 ile %20 arasındaysa (%11.5 - %18.5) -> %10 + %20 karışımıdır, çöz!
    const effRate = (kdvTutari / matrah) * 100;
    if (!solved && effRate > 11.2 && effRate < 18.8) {
      solved = solveTwoRates(10, 20);
    }
    // 3) Efektif oran %1 ile %10 arasındaysa (%2.2 - %8.8) -> %1 + %10 karışımıdır, çöz!
    if (!solved && effRate > 2.2 && effRate < 8.8) {
      solved = solveTwoRates(1, 10);
    }
    // 4) Tek oranlı standart durum (%1, %10 veya %20)
    if (!solved) {
      if (effRate <= 3.5) {
        kdv1Matrah = matrah; kdv1Tutar = kdvTutari;
      } else if (effRate <= 14.5) {
        kdv10Matrah = matrah; kdv10Tutar = kdvTutari;
      } else {
        kdv20Matrah = matrah; kdv20Tutar = kdvTutari;
      }
    }
  } else if (multiKdvSum === 0 && kdv0Matrah === 0 && toplamTutar > 0 && kdvTutari === 0) {
    kdv0Matrah = toplamTutar;
  }

  // Ödeme dağılımı
  let odemeYontemi: OkcOdemeYontemi = 'NAKIT';
  const paidSum = round2(nakitTutar + krediKartiTutar + yemekKartiTutar);

  if (paidSum === 0 && toplamTutar > 0) {
    if (BANK_POS_RX.test(upperFull)) {
      krediKartiTutar = toplamTutar;
      odemeYontemi = 'KREDI_KARTI';
    } else {
      nakitTutar = toplamTutar;
      odemeYontemi = 'NAKIT';
    }
  } else {
    if (belgeTipi === 'z_raporu' && toplamTutar > 0 && nakitTutar === 0 && krediKartiTutar > 0 && krediKartiTutar < toplamTutar) {
      nakitTutar = round2(Math.max(0, toplamTutar - krediKartiTutar - yemekKartiTutar));
    }
    // Ödeme kanalında "*" -> "1" yapışması nedeniyle toplamın çok üzerinde okunduysa düzelt
    if (toplamTutar > 0 && nakitTutar > toplamTutar * 1.15) {
      const ns = nakitTutar.toFixed(2);
      if (ns.startsWith('1') && parseFloat(ns.slice(1)) <= toplamTutar + 0.5) {
        nakitTutar = round2(parseFloat(ns.slice(1)));
      }
    }
    if (toplamTutar > 0 && krediKartiTutar > toplamTutar * 1.15) {
      const ks = krediKartiTutar.toFixed(2);
      if (ks.startsWith('1') && parseFloat(ks.slice(1)) <= toplamTutar + 0.5) {
        krediKartiTutar = round2(parseFloat(ks.slice(1)));
      }
    }
    const activeChannels = [nakitTutar > 0, krediKartiTutar > 0, yemekKartiTutar > 0].filter(Boolean).length;
    if (activeChannels > 1) odemeYontemi = 'KARMA';
    else if (krediKartiTutar > 0) odemeYontemi = 'KREDI_KARTI';
    else if (yemekKartiTutar > 0) odemeYontemi = 'YEMEK_KARTI';
    else odemeYontemi = 'NAKIT';
  }

  // Deterministik doğrulama raporu (softviser/fis-ocr _suspect yaklaşımı)
  const validation = validateReceiptMath(
    {
      belgeTipi,
      vknTckn,
      matrah,
      kdvTutari,
      toplamTutar,
      nakitTutar,
      krediKartiTutar,
      yemekKartiTutar,
    },
    {
      writtenAmount,
      paidAmount: paidRawSum > 0 ? paidRawSum : undefined,
      bucketSum: bucketGrossSum > 0 ? bucketGrossSum : undefined,
    }
  );

  // Yapısal Kalite & Güven Skoru
  const warnings: string[] = [...validation.suspectReasons];
  let structural = 0;
  if (hasRealDate) structural += 18; else warnings.push('Tarih bulunamadı');
  if (toplamTutar > 0) structural += 30;
  if (kdvTutari > 0 || detectedRates.size > 0) structural += 24; else warnings.push('KDV oranı/tutarı okunamadı');
  if (belgeNo || zNo) structural += 10;
  if (unvan) structural += 8;
  if (vknCheck.valid) structural += 10;
  if (consensusTotal > 0) structural = Math.min(100, structural + 6);
  if (validation.isSuspect) structural = Math.max(20, structural - 15);

  const combinedConfidence = Math.round(tesseractConfidence * 0.35 + structural * 0.65);

  const giderSatisHesapKodu = belgeTipi === 'z_raporu' ? '600.01' : detectExpenseAccount(upperFull);
  const karsiHesapKodu = odemeYontemi === 'KREDI_KARTI' ? '309.01' : '100.01';

  return {
    belgeTipi,
    tarih,
    saat,
    belgeNo,
    zNo,
    ekuNo,
    vknTckn,
    unvan,
    isyeriAdi: belgeTipi === 'z_raporu' ? unvan : '',
    matrah,
    kdvTutari,
    toplamTutar,
    kdv0Matrah,
    kdv1Matrah,
    kdv1Tutar,
    kdv10Matrah,
    kdv10Tutar,
    kdv20Matrah,
    kdv20Tutar,
    nakitTutar,
    krediKartiTutar,
    yemekKartiTutar,
    odemeYontemi,
    giderSatisHesapKodu,
    kasaHesapKodu: '100.01',
    posHesapKodu: '108.01',
    karsiHesapKodu,
    aciklama: belgeTipi === 'z_raporu'
      ? `Z Raporu ${zNo ? `No:${zNo}` : ''} ${tarih}`.trim()
      : `${unvan || 'ÖKC Fişi'} ${belgeNo ? `Fiş:${belgeNo}` : ''}`.trim(),
    okumaYontemi: 'yerel_ocr',
    ocrGuven: Math.max(0, Math.min(100, combinedConfidence)),
    structuredScore: structural,
    hamOcrMetni: rawText,
    dosyaAdi: options?.fileName || '',
    durum: 'bekliyor',
    warnings,
    isSuspect: validation.isSuspect,
    suspectReasons: validation.suspectReasons,
    vknValid: validation.vknValid,
  };
}
