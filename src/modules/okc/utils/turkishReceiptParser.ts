import type { OkcBelgeTipi, OkcOdemeYontemi, OkcRecord } from '../types';

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * Türk Lirası formatındaki sayıları güvenli şekilde parse eder:
 * "*1.234,56", "1234,56 TL", "1,234.56", "45,00" vb.
 */
export function parseTrNumber(raw: string): number {
  if (!raw) return 0;
  let s = raw
    .replace(/[*₺TLtl\s]/g, '')
    .replace(/[Oo]/g, '0')
    .replace(/[^0-9.,-]/g, '');

  if (!s) return 0;

  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');

  if (lastComma > -1 && lastDot > -1) {
    if (lastComma > lastDot) {
      // 1.234,56 -> 1234.56
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      // 1,234.56 -> 1234.56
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

  const val = parseFloat(s);
  return Number.isFinite(val) ? round2(Math.abs(val)) : 0;
}

/**
 * Bir satırdaki en son tutarı çeker (örn: "EKMEK %01 *15,00" -> 15.00)
 */
function extractAmountFromLine(line: string): number {
  const matches = line.match(/\*?\d{1,3}(?:[.,]\d{3})*[.,]\d{2}|\*?\d+[.,]\d{2}/g);
  if (!matches || matches.length === 0) return 0;
  return parseTrNumber(matches[matches.length - 1]);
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
  if (/MARKET|MIGROS|BIM|A101|SOK\b|CARREFOUR|FILE\b|METRO|GROSS|BAKKAL|GIDA/.test(textUpper)) {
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
 * %01, %1, %10, %20, %0, %08, %18, 01%, 10%, 20%, #01, #10, #20, KDV 10, KDV20 vb.
 */
function extractKdvRateFromLine(upperLine: string): 0 | 1 | 10 | 20 | null {
  // 1) %01, %1, %10, %20, %00, %0, %08, %18 veya OCR'ın % yerine # okuduğu durumlar
  const m1 = upperLine.match(/[%#]\s*(0?1|10|20|00|0|0?8|18)(?!\d)/);
  if (m1) {
    const n = parseInt(m1[1], 10);
    if (n === 0) return 0;
    if (n === 1) return 1;
    if (n === 8 || n === 10) return 10;
    if (n === 18 || n === 20) return 20;
  }
  // 2) 01%, 10%, 20%, 0%
  const m2 = upperLine.match(/(?:^|\s)(0?1|10|20|00|0|0?8|18)\s*%/);
  if (m2) {
    const n = parseInt(m2[1], 10);
    if (n === 0) return 0;
    if (n === 1) return 1;
    if (n === 8 || n === 10) return 10;
    if (n === 18 || n === 20) return 20;
  }
  // 3) KDV 10, KDV20, KDV 01, KDV:20
  const m3 = upperLine.match(/KDV\s*[:.]?\s*(0?1|10|20|0?8|18)(?!\d|,|\.)/);
  if (m3) {
    const n = parseInt(m3[1], 10);
    if (n === 1) return 1;
    if (n === 8 || n === 10) return 10;
    if (n === 18 || n === 20) return 20;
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

  // 2) VKN / TCKN
  let vknTckn = '';
  const vknLine = lines.find((l) => /V\.?\s*K\.?\s*N|V\.?\s*D\.?|VERG[İI]\s*NO|TCKN|M[ÜU]KELLEF/i.test(l));
  if (vknLine) {
    const m = vknLine.match(/\b(\d{10,11})\b/);
    if (m) vknTckn = m[1];
  }
  if (!vknTckn) {
    const mAny = rawText.match(/\b(\d{10,11})\b/);
    if (mAny) vknTckn = mAny[1];
  }

  // 3) Fiş No / Z No / EKÜ No
  let belgeNo = '';
  let zNo = '';
  let ekuNo = '';

  const zMatch = rawText.match(/Z\s*[-]?\s*(?:NO|RAPOR\s*NO|SAYACI)\s*[:.#]?\s*([0-9A-Z-]{1,12})/i);
  if (zMatch) zNo = zMatch[1].trim();

  const ekuMatch = rawText.match(/EK[ÜU]\s*(?:NO)?\s*[:.#]?\s*([0-9A-Z-]{1,14})/i);
  if (ekuMatch) ekuNo = ekuMatch[1].trim();

  const fisMatch = rawText.match(/(?:F[İI][ŞS]\s*NO|BELGE\s*NO|SIRA\s*NO|FATURA\s*NO)\s*[:.#]?\s*([0-9A-Z-]{1,16})/i);
  if (fisMatch) belgeNo = fisMatch[1].trim();
  if (!belgeNo && zNo) belgeNo = `Z-${zNo}`;

  // 4) Ünvan / İşyeri Adı
  const junkRx = /^(T\.?C\.?|MAL[İI]\s*DE[ĞG]ER[İI]|TE[ŞS]EKK[ÜU]R|TAR[İI]H|SAAT|F[İI][ŞS]|Z\s*NO|EK[ÜU]|TEL|FAX|MERS[İI]S|WWW\.|HTTP)/i;
  const headerCandidates = lines
    .slice(0, 6)
    .filter((l) => l.length >= 3 && !junkRx.test(l) && !/^\d[\d\s./:-]+$/.test(l));
  const unvan = headerCandidates.slice(0, 2).join(' ').slice(0, 90) || '';

  // 5) Tutarlar, Çoklu KDV oranları ve Ödeme ayrımı
  let toplamTutar = 0;
  let kdvTutari = 0;
  let nakitTutar = 0;
  let krediKartiTutar = 0;
  let yemekKartiTutar = 0;

  let kdv0Matrah = 0;
  let kdv1Matrah = 0;
  let kdv1Tutar = 0;
  let kdv10Matrah = 0;
  let kdv10Tutar = 0;
  let kdv20Matrah = 0;
  let kdv20Tutar = 0;

  const detectedRates = new Set<0 | 1 | 10 | 20>();

  for (const line of lines) {
    const u = line.toLocaleUpperCase('tr-TR');

    // Toplam KDV (TOPKDV, T0PKDV, TOPKOV, T.KDV, KDV TOPLAM, KDV *12,50)
    const isTopKdv =
      /T[O0]P\.?\s*KD[VUY]|T[O0]PK[O0]V|T[O0]PLAM\s*KDV|KDV\s*T[O0]PLAM|G[ÜU]NL[ÜU]K\s*KDV|KDV\s*TUTAR|^KDV\s*[:*]/i.test(u) &&
      !/%/.test(u);
    if (isTopKdv) {
      const amt = extractAmountFromLine(line);
      if (amt > 0) kdvTutari = Math.max(kdvTutari, amt);
      continue;
    }

    // Genel Toplam / Günlük Toplam
    if (
      /^(?:GENEL\s*)?T[O0]PLAM|G[ÜU]NL[ÜU]K\s*T[O0]PLAM|T[O0]PLAM\s*SATI[ŞS]|[ÖO]DENECEK|TOPLAM\s*[:*]/.test(u) &&
      !/KDV|K[ÜU]M[ÜU]LAT[İI]F|BELGE|ADET/.test(u)
    ) {
      const amt = extractAmountFromLine(line);
      if (amt > 0) toplamTutar = Math.max(toplamTutar, amt);
      continue;
    }

    // Kredi Kartı / POS
    if (/K\.?\s*KART|KRED[İI]\s*KART|BANKA\s*KART|POS\s*T[O0]PLAM|VISA|MASTERCARD|TEMASSIZ|ORTAK\s*POS/.test(u)) {
      const amt = extractAmountFromLine(line);
      if (amt > 0) krediKartiTutar = Math.max(krediKartiTutar, amt);
      continue;
    }

    // Yemek Kartı
    if (/MULTINET|SODEXO|TICKET|METROPOL|SETCARD|YEMEK\s*KART|EDENRED|PLUXEE/.test(u)) {
      const amt = extractAmountFromLine(line);
      if (amt > 0) yemekKartiTutar = round2(yemekKartiTutar + amt);
      continue;
    }

    // Nakit
    if (/NAK[İI]T|PE[ŞS][İI]N/.test(u) && !/PARA\s*[ÜU]ST[ÜU]/.test(u)) {
      const amt = extractAmountFromLine(line);
      if (amt > 0) nakitTutar = Math.max(nakitTutar, amt);
      continue;
    }

    // Ürün veya KDV oranı satırları (Artık "EKMEK %01 *15,00" veya "MOTORIN %20 *1.200,00" gibi her satırı yakalar!)
    const rate = extractKdvRateFromLine(u);
    if (rate !== null && !/K[ÜU]M[ÜU]LAT[İI]F|ISKONTO|[İI]ND[İI]R[İI]M/.test(u)) {
      detectedRates.add(rate);
      const amounts = (line.match(/\*?\d{1,3}(?:[.,]\d{3})*[.,]\d{2}|\*?\d+[.,]\d{2}/g) || [])
        .map(parseTrNumber)
        .filter((v) => v > 0);

      if (amounts.length >= 2 && /KDV|MATRAH|SATI[ŞS]|TOPLAM/.test(u)) {
        // Z raporu özet satırı: genelde [Matrah/Brüt, KDV]
        const sorted = [...amounts].sort((a, b) => a - b);
        const kdvPart = sorted[0];
        const grossOrMatrah = sorted[sorted.length - 1];
        const matrahPart =
          Math.abs(grossOrMatrah - kdvPart) > 0.01 && grossOrMatrah > kdvPart * 3
            ? round2(grossOrMatrah - (u.includes('MATRAH') ? 0 : kdvPart))
            : grossOrMatrah;
        if (rate === 1) {
          kdv1Tutar = round2(kdv1Tutar + kdvPart);
          kdv1Matrah = round2(kdv1Matrah + matrahPart);
        } else if (rate === 10) {
          kdv10Tutar = round2(kdv10Tutar + kdvPart);
          kdv10Matrah = round2(kdv10Matrah + matrahPart);
        } else if (rate === 20) {
          kdv20Tutar = round2(kdv20Tutar + kdvPart);
          kdv20Matrah = round2(kdv20Matrah + matrahPart);
        } else if (rate === 0) {
          kdv0Matrah = round2(kdv0Matrah + grossOrMatrah);
        }
      } else if (amounts.length >= 1) {
        // Standart ÖKC ürün satırı: en sağdaki tutar KDV dahil satır tutarıdır
        const grossVal = amounts[amounts.length - 1];
        if (rate === 0) {
          kdv0Matrah = round2(kdv0Matrah + grossVal);
        } else {
          const mat = round2(grossVal / (1 + rate / 100));
          const kdv = round2(grossVal - mat);
          if (rate === 1) {
            kdv1Matrah = round2(kdv1Matrah + mat);
            kdv1Tutar = round2(kdv1Tutar + kdv);
          } else if (rate === 10) {
            kdv10Matrah = round2(kdv10Matrah + mat);
            kdv10Tutar = round2(kdv10Tutar + kdv);
          } else if (rate === 20) {
            kdv20Matrah = round2(kdv20Matrah + mat);
            kdv20Tutar = round2(kdv20Tutar + kdv);
          }
        }
      }
    }
  }

  // Fallback 1: TOPLAM okunamadıysa ödeme toplamından al
  const paidRawSum = round2(nakitTutar + krediKartiTutar + yemekKartiTutar);
  if (toplamTutar <= 0 && paidRawSum > 0) {
    toplamTutar = paidRawSum;
  }

  // Fallback 2: Hala yoksa ürün satırları toplamından veya en büyük makul tutardan al
  const bucketGrossSum = round2(kdv0Matrah + kdv1Matrah + kdv1Tutar + kdv10Matrah + kdv10Tutar + kdv20Matrah + kdv20Tutar);
  if (toplamTutar <= 0 && bucketGrossSum > 0) {
    toplamTutar = bucketGrossSum;
  }
  if (toplamTutar <= 0) {
    let maxCandidate = 0;
    for (const line of lines) {
      const u = line.toLocaleUpperCase('tr-TR');
      if (/K[ÜU]M[ÜU]LAT[İI]F|TOPLAM\s*BELGE|Z\s*NO|VKN|MERS[İI]S|TEL/.test(u)) continue;
      const amt = extractAmountFromLine(line);
      if (amt > maxCandidate && amt < 10_000_000) maxCandidate = amt;
    }
    toplamTutar = maxCandidate;
  }

  // Oran kovaları toplamı ile TOPKDV & TOPLAM tutarlılık dengelemesi
  let multiKdvSum = round2(kdv1Tutar + kdv10Tutar + kdv20Tutar);

  // Eğer kova toplamı genel toplamı belirgin şekilde aşıyorsa (ör: ara toplam satırı çift sayıldıysa)
  if (toplamTutar > 0 && bucketGrossSum > toplamTutar * 1.15) {
    // Kovaları sıfırla, alttaki efektif/tekil oran mantığına düş
    kdv0Matrah = 0;
    kdv1Matrah = 0; kdv1Tutar = 0;
    kdv10Matrah = 0; kdv10Tutar = 0;
    kdv20Matrah = 0; kdv20Tutar = 0;
    multiKdvSum = 0;
  }

  if (kdvTutari <= 0 && multiKdvSum > 0) {
    kdvTutari = multiKdvSum;
  }

  // Eğer TOPKDV hala 0 ama fişte tek bir KDV oranı tespit edildiyse (örn: %20 veya %10 veya %1) TOPLAM'dan hesapla!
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

  // Matrah hesapla
  const matrah = toplamTutar > 0 ? round2(Math.max(0, toplamTutar - kdvTutari)) : 0;

  // Eğer oran kovası boş ama toplam ve KDV varsa, efektif orandan en yakın yasal kovaya (%1 / %10 / %20) yerleştir
  if (multiKdvSum === 0 && kdv0Matrah === 0 && toplamTutar > 0 && kdvTutari > 0 && matrah > 0) {
    const effRate = (kdvTutari / matrah) * 100;
    if (effRate <= 3.5) {
      kdv1Matrah = matrah;
      kdv1Tutar = kdvTutari;
    } else if (effRate <= 14.5) {
      kdv10Matrah = matrah;
      kdv10Tutar = kdvTutari;
    } else {
      kdv20Matrah = matrah;
      kdv20Tutar = kdvTutari;
    }
  } else if (multiKdvSum === 0 && kdv0Matrah === 0 && toplamTutar > 0 && kdvTutari === 0) {
    kdv0Matrah = toplamTutar;
  }

  // Ödeme dağılımı
  let odemeYontemi: OkcOdemeYontemi = 'NAKIT';
  const paidSum = round2(nakitTutar + krediKartiTutar + yemekKartiTutar);

  if (paidSum === 0 && toplamTutar > 0) {
    if (/KRED[İI]\s*KART|POS|VISA|MASTERCARD|BANKA\s*KART/.test(upperFull)) {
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
  // Termal fişlerde logo/barkod yüzünden Tesseract genel ortalaması düşük çıksa bile
  // muhasebe alanları tam ve tutarlıysa yüksek güven ver.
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
