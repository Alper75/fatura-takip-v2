import type { OkcRecord } from '../types';

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * Resmi Türkiye 10 haneli VKN (Vergi Kimlik Numarası) sağlama algoritması.
 */
export function validateVkn(raw: string): boolean {
  const s = String(raw || '').replace(/\D/g, '');
  if (s.length !== 10) return false;
  if (/^(\d)\1{9}$/.test(s)) return false; // 0000000000, 1111111111 vb. geçersiz

  const digits = s.split('').map(Number);
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    const tmp = (digits[i] + (9 - i)) % 10;
    const val = (tmp * Math.pow(2, 9 - i)) % 9;
    sum += tmp !== 0 && val === 0 ? 9 : val;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === digits[9];
}

/**
 * Resmi Türkiye 11 haneli TCKN sağlama algoritması.
 */
export function validateTckn(raw: string): boolean {
  const s = String(raw || '').replace(/\D/g, '');
  if (s.length !== 11 || s[0] === '0') return false;
  if (/^(\d)\1{10}$/.test(s)) return false;

  const d = s.split('').map(Number);
  const oddSum = d[0] + d[2] + d[4] + d[6] + d[8];
  const evenSum = d[1] + d[3] + d[5] + d[7];
  const d10 = ((oddSum * 7 - evenSum) % 10 + 10) % 10;
  if (d10 !== d[9]) return false;
  const d11 = (d.slice(0, 10).reduce((a, b) => a + b, 0)) % 10;
  return d11 === d[10];
}

export function isValidVknOrTckn(raw: string): boolean {
  const s = String(raw || '').replace(/\D/g, '');
  if (s.length === 10) return validateVkn(s);
  if (s.length === 11) return validateTckn(s);
  return false;
}

/**
 * OCR'ın tek hanede yaptığı klasik rakam kaymalarını (8<->6, 5<->6, 0<->8, 1<->7, 3<->8)
 * resmi VKN sağlama algoritmasıyla test ederek kurtarmaya çalışır.
 */
function tryRepairVkn(candidate: string): string | null {
  const s = candidate.replace(/\D/g, '');
  if (s.length === 10 && validateVkn(s)) return s;

  // 11 hane okunmuşsa (örn: 57401328265 -> bir fazladan gürültü hanesi varsa) 1 hane eksiltip dene
  if (s.length === 11 && !validateTckn(s)) {
    for (let i = 0; i < 11; i++) {
      const sub = s.slice(0, i) + s.slice(i + 1);
      if (validateVkn(sub)) return sub;
    }
  }

  if (s.length === 10) {
    const confusionMap: Record<string, string[]> = {
      '0': ['8', '6', '9'],
      '1': ['7', '4'],
      '2': ['7', '3'],
      '3': ['8', '5'],
      '4': ['1', '9'],
      '5': ['6', '8', '3'],
      '6': ['8', '5', '0'],
      '7': ['1', '2'],
      '8': ['6', '0', '5', '3', '9'],
      '9': ['8', '0', '4'],
    };
    const matches: string[] = [];
    for (let i = 0; i < 10; i++) {
      const alts = confusionMap[s[i]] || [];
      for (const alt of alts) {
        const test = s.slice(0, i) + alt + s.slice(i + 1);
        if (validateVkn(test)) matches.push(test);
      }
    }
    // Yalnızca benzersiz/tek bir olası düzeltme varsa güvenle uygula
    if (matches.length === 1) return matches[0];
  }
  return null;
}

/**
 * Ham OCR metninden satıcı VKN/TCKN'sini çıkarır ve resmi sağlama algoritmasıyla doğrular.
 */
export function extractAndValidateVknTckn(rawText: string): {
  vknTckn: string;
  valid: boolean;
  repaired: boolean;
} {
  const lines = (rawText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  // Önce VKN / VD / MÜKELLEF satırlarına bak (MÜŞTERİ VKN/TCKN satırlarını hariç tut)
  const prioritizedLines = lines.filter(
    (l) => /V\.?\s*K\.?\s*N|V\.?\s*D\.?|VERG[İI]\s*N[O0]|M[ÜU]KELLEF|KURUMLAR/i.test(l) && !/M[ÜU][ŞS]TER[İI]/i.test(l)
  );

  const extractFromPool = (pool: string[]) => {
    const rawCandidates: string[] = [];
    for (const line of pool) {
      const matches = line.match(/\b\d{10,11}\b/g) || [];
      for (const m of matches) {
        if (/^1{10,11}$/.test(m) || /^0{10,11}$/.test(m)) continue;
        rawCandidates.push(m);
      }
    }
    return rawCandidates;
  };

  const primary = extractFromPool(prioritizedLines);
  for (const c of primary) {
    if (isValidVknOrTckn(c)) return { vknTckn: c, valid: true, repaired: false };
  }
  for (const c of primary) {
    const fixed = tryRepairVkn(c);
    if (fixed) return { vknTckn: fixed, valid: true, repaired: true };
  }

  // Tüm metinde geçerli VKN/TCKN ara (barkodları ve müşteri satırlarını atla)
  const nonCustomerLines = lines.filter((l) => !/M[ÜU][ŞS]TER[İI]|MERS[İI]S|KART\s*N[O0]/i.test(l));
  const secondary = extractFromPool(nonCustomerLines);
  for (const c of secondary) {
    if (isValidVknOrTckn(c)) return { vknTckn: c, valid: true, repaired: false };
  }
  for (const c of secondary) {
    const fixed = tryRepairVkn(c);
    if (fixed) return { vknTckn: fixed, valid: true, repaired: true };
  }

  // Geçerli bulunamadıysa en iyi ham adayı döndür (valid: false olarak işaretlenecek)
  const fallback = primary[0] || secondary[0] || '';
  return { vknTckn: fallback, valid: false, repaired: false };
}

/**
 * Fiş ve faturalardaki Türkçe yazıyla tutarı sayıya çevirir:
 * Örn: "ÜçBinBeşYüzSekiz TL Altmış Kr" -> 3508.60
 * Örn: "AltıBinDörtYüzAltmışBeş TL ElliDört Kr" -> 6465.54
 * Örn: "Yalnız SekizYüzKırkBeş TL" -> 845.00
 */
export function parseTurkishWrittenAmount(rawText: string): number {
  const lines = (rawText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const candidateLine = lines.find((l) => /\bTL\b/i.test(l) && /(B[İI]N|Y[ÜU]Z|ON|Y[İI]RM[İI]|OTUZ|KIRK|ELL[İI]|ALTMI[ŞS]|YETM[İI][ŞS]|SEKSEN|DOKSAN|B[İI]R|[İI]K[İI]|[ÜU][ÇC]|D[ÖO]RT|BE[ŞS]|ALTI|YED[İI]|SEK[İI]Z|DOKUZ)/i.test(l));
  if (!candidateLine) return 0;

  const normalize = (s: string) =>
    s
      .toLocaleLowerCase('tr-TR')
      .replace(/ı/g, 'i').replace(/İ/g, 'i')
      .replace(/ğ/g, 'g').replace(/ü/g, 'u')
      .replace(/ş/g, 's').replace(/ö/g, 'o')
      .replace(/ç/g, 'c')
      .replace(/[^a-z\s]/g, ' ');

  const norm = normalize(candidateLine);
  const tlIdx = norm.search(/\btl\b/);
  if (tlIdx === -1) return 0;

  const liraPart = norm.slice(0, tlIdx).replace(/\byalniz\b/g, '').replace(/\s+/g, '');
  const krPart = norm.slice(tlIdx + 2).replace(/\b(kr|kurus|krs)\b/g, '').replace(/\s+/g, '');

  const parseSegment = (seg: string): number => {
    if (!seg) return 0;
    const tokens: Array<[string, number]> = [
      ['milyon', 1_000_000],
      ['bin', 1000],
      ['yuz', 100],
      ['doksan', 90],
      ['seksen', 80],
      ['yetmis', 70],
      ['altmis', 60],
      ['elli', 50],
      ['kirk', 40],
      ['otuz', 30],
      ['yirmi', 20],
      ['on', 10],
      ['dokuz', 9],
      ['sekiz', 8],
      ['yedi', 7],
      ['alti', 6],
      ['bes', 5],
      ['dort', 4],
      ['uc', 3],
      ['iki', 2],
      ['bir', 1],
    ];

    let pos = 0;
    let total = 0;
    let current = 0;
    let matchedAny = false;

    while (pos < seg.length) {
      let found = false;
      for (const [word, val] of tokens) {
        if (seg.startsWith(word, pos)) {
          matchedAny = true;
          if (val === 1_000_000 || val === 1000) {
            total += (current === 0 ? 1 : current) * val;
            current = 0;
          } else if (val === 100) {
            current = (current === 0 ? 1 : current) * 100;
          } else {
            current += val;
          }
          pos += word.length;
          found = true;
          break;
        }
      }
      if (!found) pos++;
    }

    return matchedAny ? total + current : 0;
  };

  const lira = parseSegment(liraPart);
  if (lira <= 0) return 0;
  const kr = parseSegment(krPart);
  return round2(lira + (kr > 0 && kr < 100 ? kr / 100 : 0));
}

export interface ReceiptValidationReport {
  isSuspect: boolean;
  suspectReasons: string[];
  vknValid: boolean;
}

/**
 * softviser/fis-ocr deterministik doğrulama katmanı:
 * - Matrah + KDV === Toplam kontrolü
 * - Türkiye yasal KDV tavan kontrolü (<= %20)
 * - VKN / TCKN resmi sağlama kontrolü
 * - Çoklu sinyal (Yazıyla Tutar / Ödeme / Satır Toplamı) tutarlılık denetimi
 */
export function validateReceiptMath(
  record: Partial<OkcRecord>,
  signals?: { writtenAmount?: number; paidAmount?: number; bucketSum?: number }
): ReceiptValidationReport {
  const reasons: string[] = [];
  const toplam = round2(record.toplamTutar || 0);
  const matrah = round2(record.matrah || 0);
  const kdv = round2(record.kdvTutari || 0);
  const vkn = String(record.vknTckn || '').replace(/\D/g, '');
  const vknValid = vkn.length > 0 ? isValidVknOrTckn(vkn) : false;

  if (toplam <= 0) {
    reasons.push('Toplam tutar okunamadı');
  } else {
    if (Math.abs(round2(matrah + kdv) - toplam) > 0.06) {
      reasons.push('Matrah + KDV toplamla uyuşmuyor');
    }
    if (kdv > round2(toplam * 0.18 + 0.5)) {
      reasons.push('KDV tutarı yasal %20 sınırını aşıyor');
    }
  }

  if (vkn.length > 0 && !vknValid) {
    reasons.push('VKN/TCKN sağlama algoritması başarısız');
  }

  if (signals?.writtenAmount && signals.writtenAmount > 0 && toplam > 0) {
    if (Math.abs(signals.writtenAmount - toplam) > 0.05) {
      reasons.push(`Yazıyla tutar (${signals.writtenAmount.toFixed(2)}) ile toplam uyuşmuyor`);
    }
  }

  if (signals?.paidAmount && signals.paidAmount > 0 && toplam > 0) {
    if (Math.abs(signals.paidAmount - toplam) > Math.max(1.0, toplam * 0.03)) {
      reasons.push(`Ödeme tutarı (${signals.paidAmount.toFixed(2)}) ile toplam farklı`);
    }
  }

  if (record.belgeTipi === 'z_raporu' && toplam > 0) {
    const zPaySum = round2((record.nakitTutar || 0) + (record.krediKartiTutar || 0) + (record.yemekKartiTutar || 0));
    if (zPaySum > 0 && Math.abs(zPaySum - toplam) > 0.5) {
      reasons.push('Z Raporu Nakit+POS toplamı genel toplamla uyuşmuyor');
    }
  }

  return {
    isSuspect: reasons.length > 0,
    suspectReasons: reasons,
    vknValid,
  };
}
