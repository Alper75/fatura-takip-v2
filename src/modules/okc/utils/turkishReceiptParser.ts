import type { OkcBelgeTipi, OkcOdemeYontemi, OkcRecord } from '../types';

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
 * Bir satırdaki tüm parasal tutarları çeker (örn: "*3.508,60", "x*1.499,00", "*-89, 99")
 */
function extractAmountsFromLine(line: string): number[] {
  // Virgülden sonra bazen OCR boşluk bırakır ("89, 99") -> normalize et
  const cleaned = line.replace(/(\d),\s+(\d{2})\b/g, '$1,$2');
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

  // Termal fişlerde Tesseract "%" karakterini sıklıkla "4", "K", "X" olarak okur (örn: "18383 420 *1.499,00")
  if (hasAmount) {
    const m4 = upperLine.match(/(?:^|\s)[4KX](01|10|20|08|18)(?=\s|$|[-—*xX])/);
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
  const zSignals = [
    /Z\s*[-:]?\s*RAPORU/,
    /G[ÜU]N\s*SONU\s*RAPOR/,
    /MAL[İI]\s*RAPOR/,
    /Z\s*[-:]?\s*NO\s*[:.]?\s*\d+/,
    /G[ÜU]NL[ÜU]K\s*TOPLAM/,
    /K[ÜU]M[ÜU]LAT[İI]F/,
    /Z\s*SAYACI/,
    /EK[ÜU]\s*NO/,
  ];
  const score = zSignals.reduce((acc, rx) => acc + (rx.test(upper) ? 1 : 0), 0);
  if (score >= 2) return 'z_raporu';
  if (score === 1 && hint === 'z_raporu') return 'z_raporu';
  return hint || 'okc_fis';
}

export interface ParsedReceiptDraft extends Partial<OkcRecord> {
  belgeTipi: OkcBelgeTipi;
  ocrGuven: number;
  structuredScore: number;
  warnings: string[];
}

const BANK_POS_RX = /K\.?\s*KART|KRED[İI]\s*KART|BANKA\s*KART|POS\s*T[O0]PLAM|VISA|MASTERCARD|TEMASSIZ|ORTAK\s*POS|YAPI\s*KRED[İI]|GARANT[İI]|AKBANK|[İI][ŞS]\s*BANK|Z[İI]RAAT|HALKBANK|VAKIFBANK|QNB|F[İI]NANSBANK|DEN[İI]ZBANK|\bTEB\b|ENPARA|WORLD|BONUS|MAXIMUM|AXESS|PARAF/;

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

  // 2) VKN / TCKN (11111111111 gibi müşteri genel TCKN'sini atla!)
  let vknTckn = '';
  const vknLine = lines.find((l) => /V\.?\s*K\.?\s*N|V\.?\s*D\.?|VERG[İI]\s*NO|M[ÜU]KELLEF/i.test(l) && !/M[ÜU][ŞS]TER[İI]/i.test(l));
  if (vknLine) {
    const m = vknLine.match(/\b(\d{10,11})\b/);
    if (m && !/^1{10,11}$/.test(m[1])) vknTckn = m[1];
  }
  if (!vknTckn) {
    const allDigits = rawText.match(/\b(\d{10,11})\b/g) || [];
    const valid = allDigits.find((d) => !/^1{10,11}$/.test(d) && !/^0{10,11}$/.test(d));
    if (valid) vknTckn = valid;
  }

  // 3) Fiş No / Z No / EKÜ No
  let belgeNo = '';
  let zNo = '';
  let ekuNo = '';

  const zMatch = rawText.match(/Z\s*[-]?\s*(?:NO|RAPOR\s*NO|SAYACI)\s*[:.#]?\s*([0-9A-Z-]{1,12})/i);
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

  const detectedRates = new Set<0 | 1 | 10 | 20>();
  const bottomCandidates: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const u = line.toLocaleUpperCase('tr-TR');
    const lineAmount = extractAmountFromLine(line);
    const isNegativeDiscount = /\*-\s*\d|[İI]ND[İI]R[İI]M|ISKONTO|KAZANCINIZ/.test(u);

    // İndirim satırı (örn: "RI TECH ÜÇLÜ ANH TOP%20 *-89,99")
    if (isNegativeDiscount && lineAmount > 0 && !/KAZANCINIZ/.test(u)) {
      const rate = extractKdvRateFromLine(u, true);
      if (rate !== null) detectedRates.add(rate);
      indirimToplam = round2(indirimToplam + lineAmount);
      continue;
    }

    // Ara Toplam
    if (/ARA\s*T[O0]PLAM/.test(u)) {
      if (lineAmount > 0) araToplam = Math.max(araToplam, lineAmount);
      continue;
    }

    // Toplam KDV (TOPKDV, T0PKDV, TOPKOV, T.KDV, KDV TOPLAM, KDV *584,77)
    const isTopKdv =
      /T[O0]P\.?\s*KD[VUY]|T[O0]PK[O0]V|T[O0]PLAM\s*KDV|KDV\s*T[O0]PLAM|G[ÜU]NL[ÜU]K\s*KDV|KDV\s*TUTAR|^KDV\s*[:*]/i.test(u) &&
      !/%/.test(u);
    if (isTopKdv) {
      if (lineAmount > 0) kdvTutari = Math.max(kdvTutari, lineAmount);
      continue;
    }

    // Genel Toplam / Günlük Toplam
    if (
      /(?:^|GENEL\s*|G[ÜU]NL[ÜU]K\s*)T[O0]PLAM|T[O0]PLAM\s*SATI[ŞS]|[ÖO]DENECEK|TA\s*LAM/.test(u) &&
      !/ARA\s*T[O0]PLAM|KDV|K[ÜU]M[ÜU]LAT[İI]F|BELGE|ADET/.test(u)
    ) {
      if (lineAmount > 0) toplamTutar = lineAmount;
      continue;
    }

    // Kredi Kartı / Banka POS (Yapı Kredi, Garanti, Akbank, KREDİ KARTI vb.)
    if (BANK_POS_RX.test(u)) {
      if (lineAmount > 0) {
        krediKartiTutar = Math.max(krediKartiTutar, lineAmount);
      } else if (i + 1 < lines.length) {
        // "KREDİ KARTI" bir satırda, "Yapı Kredi *3.508,60" bir sonraki satırda olabilir
        const nextAmt = extractAmountFromLine(lines[i + 1]);
        if (nextAmt > 0) krediKartiTutar = Math.max(krediKartiTutar, nextAmt);
      }
      continue;
    }

    // Yemek Kartı
    if (/MULTINET|SODEXO|TICKET|METROPOL|SETCARD|YEMEK\s*KART|EDENRED|PLUXEE/.test(u)) {
      if (lineAmount > 0) yemekKartiTutar = round2(yemekKartiTutar + lineAmount);
      continue;
    }

    // Nakit
    if (/NAK[İI]T|PE[ŞS][İI]N/.test(u) && !/PARA\s*[ÜU]ST[ÜU]/.test(u)) {
      if (lineAmount > 0) nakitTutar = Math.max(nakitTutar, lineAmount);
      continue;
    }

    // Son 6 satırdaki çıplak yıldızlı tutarları kaydet (örn: "*3.508,60" gibi etiketi kopmuş TOPLAM satırları)
    if (i >= Math.max(0, lines.length - 6) && lineAmount > 0 && /^\s*[*xX]?\d/.test(line)) {
      bottomCandidates.push(lineAmount);
    }

    // Ürün veya KDV oranı satırları
    const rate = extractKdvRateFromLine(u, lineAmount > 0);
    if (rate !== null && !/K[ÜU]M[ÜU]LAT[İI]F|KAZANCINIZ/.test(u)) {
      detectedRates.add(rate);
      const amounts = extractAmountsFromLine(line);

      if (amounts.length >= 2 && /KDV|MATRAH|SATI[ŞS]|TOPLAM/.test(u)) {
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
        const grossVal = amounts[amounts.length - 1];
        if (rate === 0) {
          kdv0Matrah = round2(kdv0Matrah + grossVal);
        } else {
          const mat = round2(grossVal / (1 + rate / 100));
          const kdv = round2(grossVal - mat);
          if (rate === 1) { kdv1Matrah = round2(kdv1Matrah + mat); kdv1Tutar = round2(kdv1Tutar + kdv); }
          else if (rate === 10) { kdv10Matrah = round2(kdv10Matrah + mat); kdv10Tutar = round2(kdv10Tutar + kdv); }
          else if (rate === 20) { kdv20Matrah = round2(kdv20Matrah + mat); kdv20Tutar = round2(kdv20Tutar + kdv); }
        }
      }
    }
  }

  // TOPLAM tutarı akıllı seçim ve çapraz doğrulama:
  // 1) Ödeme tutarı (Kredi Kartı + Nakit + Yemek Kartı) okunduysa ve TOPLAM yoksa onu kullan
  const paidRawSum = round2(nakitTutar + krediKartiTutar + yemekKartiTutar);
  if (toplamTutar <= 0 && paidRawSum > 0) {
    toplamTutar = paidRawSum;
  }
  // 2) Ara Toplam - İndirim varsa kullan
  if (toplamTutar <= 0 && araToplam > 0) {
    toplamTutar = round2(Math.max(0, araToplam - indirimToplam));
  }
  // 3) Son satırlardaki çıplak "*3.508,60" gibi tutar varsa kullan
  if (toplamTutar <= 0 && bottomCandidates.length > 0) {
    toplamTutar = bottomCandidates[bottomCandidates.length - 1];
  }
  // 4) Ürün satırları toplamı - indirim
  const bucketGrossSum = round2(
    kdv0Matrah + kdv1Matrah + kdv1Tutar + kdv10Matrah + kdv10Tutar + kdv20Matrah + kdv20Tutar
  );
  if (toplamTutar <= 0 && bucketGrossSum > 0) {
    toplamTutar = round2(Math.max(0, bucketGrossSum - indirimToplam));
  }
  // 5) Çapraz doğrulama: Eğer TOPLAM okundu ama ödeme tutarının 5 katından büyükse (OCR yıldızı rakam sandıysa, örn *3.508 -> 34.598), ödeme tutarını tercih et!
  if (paidRawSum > 0 && toplamTutar > paidRawSum * 4) {
    toplamTutar = paidRawSum;
  }

  // Oran kovalarını TOPLAM ve TOPKDV ile tutarlı hale getir
  let multiKdvSum = round2(kdv1Tutar + kdv10Tutar + kdv20Tutar);

  // Türkiye'de en yüksek KDV oranı %20'dir (KDV dahil tutarın en fazla 20/120 = %16.67'si).
  // OCR yıldız/gürültü yüzünden "*584,77" -> "4.684,77" gibi imkansız bir KDV okursa reddet!
  if (toplamTutar > 0 && kdvTutari > round2(toplamTutar * 0.18 + 0.5)) {
    kdvTutari = 0;
  }

  // Eğer kova toplamı genel toplamdan çok farklıysa (indirim düşüldüyse veya eksik ürün satırı varsa) kovaları sıfırlayıp net toplamdan yeniden dağıt
  if (toplamTutar > 0 && bucketGrossSum > 0 && Math.abs(bucketGrossSum - toplamTutar) > Math.max(2, toplamTutar * 0.08)) {
    kdv0Matrah = 0;
    kdv1Matrah = 0; kdv1Tutar = 0;
    kdv10Matrah = 0; kdv10Tutar = 0;
    kdv20Matrah = 0; kdv20Tutar = 0;
    multiKdvSum = 0;
  }

  if (kdvTutari <= 0 && multiKdvSum > 0 && (toplamTutar <= 0 || multiKdvSum <= round2(toplamTutar * 0.18 + 0.5))) {
    kdvTutari = multiKdvSum;
  }

  // Eğer TOPKDV hala 0 ama fişte tek bir KDV oranı tespit edildiyse (örn: tüm satırlar %20), net TOPLAM'dan Matrah + KDV hesapla!
  if (kdvTutari <= 0 && toplamTutar > 0 && detectedRates.size === 1) {
    const singleRate = Array.from(detectedRates)[0];
    if (singleRate > 0) {
      const mat = round2(toplamTutar / (1 + singleRate / 100));
      const kdv = round2(toplamTutar - mat);
      kdvTutari = kdv;
      if (singleRate === 1) { kdv1Matrah = mat; kdv1Tutar = kdv; }
      else if (singleRate === 10) { kdv10Matrah = mat; kdv10Tutar = kdv; }
      else if (singleRate === 20) { kdv20Matrah = mat; kdv20Tutar = kdv; }
      multiKdvSum = kdv;
    }
  }

  const matrah = toplamTutar > 0 ? round2(Math.max(0, toplamTutar - kdvTutari)) : 0;

  // Oran kovaları boş ama TOPKDV & Matrah varsa efektif orandan kovaya yerleştir
  if (multiKdvSum === 0 && kdv0Matrah === 0 && toplamTutar > 0 && kdvTutari > 0 && matrah > 0) {
    const effRate = (kdvTutari / matrah) * 100;
    if (effRate <= 3.5) {
      kdv1Matrah = matrah; kdv1Tutar = kdvTutari;
    } else if (effRate <= 14.5) {
      kdv10Matrah = matrah; kdv10Tutar = kdvTutari;
    } else {
      kdv20Matrah = matrah; kdv20Tutar = kdvTutari;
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
    const activeChannels = [nakitTutar > 0, krediKartiTutar > 0, yemekKartiTutar > 0].filter(Boolean).length;
    if (activeChannels > 1) odemeYontemi = 'KARMA';
    else if (krediKartiTutar > 0) odemeYontemi = 'KREDI_KARTI';
    else if (yemekKartiTutar > 0) odemeYontemi = 'YEMEK_KARTI';
    else odemeYontemi = 'NAKIT';
  }

  // Yapısal Kalite & Güven Skoru
  const warnings: string[] = [];
  let structural = 0;
  if (hasRealDate) structural += 20; else warnings.push('Tarih bulunamadı');
  if (toplamTutar > 0) structural += 30; else warnings.push('Toplam tutar okunamadı');
  if (kdvTutari > 0 || detectedRates.size > 0) structural += 25; else warnings.push('KDV oranı/tutarı okunamadı');
  if (belgeNo || zNo) structural += 12; else warnings.push('Fiş/Z No okunamadı');
  if (unvan || vknTckn) structural += 13; else warnings.push('İşyeri/VKN okunamadı');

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
  };
}
