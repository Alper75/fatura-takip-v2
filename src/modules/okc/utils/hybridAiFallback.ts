import { apiFetch } from '@/lib/api';
import type { OkcBelgeTipi, OkcOdemeYontemi, OkcRecord } from '../types';

const round2 = (v: any) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

function extractJsonBlock(raw: any): Record<string, any> | null {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    // Bazı sağlayıcılar { text: "..." } veya doğrudan alanlar döner
    if (typeof raw.text === 'string') return extractJsonBlock(raw.text);
    if (typeof raw.content === 'string') return extractJsonBlock(raw.content);
    if (typeof raw.rawText === 'string') return extractJsonBlock(raw.rawText);
    return raw;
  }
  const str = String(raw).trim();
  const fenced = str.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : str;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }
}

export async function analyzeReceiptWithHybridAi(
  imageDataUrl: string,
  belgeTipiHint: OkcBelgeTipi,
  hamOcrMetni?: string
): Promise<Partial<OkcRecord>> {
  const match = imageDataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    throw new Error('AI analizi için geçerli görsel verisi bulunamadı.');
  }
  const mimeType = match[1];
  const fileBase64 = match[2];

  const isZ = belgeTipiHint === 'z_raporu';
  const prompt = isZ
    ? `Bu görsel bir Türkiye Yazarkasa / ÖKC GÜNLÜK Z RAPORU belgesidir. Görseli dikkatle oku ve SADECE aşağıdaki geçerli JSON nesnesini döndür (başka metin yazma):
{
  "belgeTipi": "z_raporu",
  "tarih": "YYYY-MM-DD",
  "saat": "HH:MM",
  "zNo": "Z rapor numarası",
  "ekuNo": "EKÜ/cihaz numarası varsa",
  "vknTckn": "10 veya 11 haneli VKN/TCKN",
  "unvan": "İşyeri / Mükellef ünvanı",
  "toplamTutar": 0,
  "kdvTutari": 0,
  "matrah": 0,
  "kdv0Matrah": 0,
  "kdv1Matrah": 0,
  "kdv1Tutar": 0,
  "kdv10Matrah": 0,
  "kdv10Tutar": 0,
  "kdv20Matrah": 0,
  "kdv20Tutar": 0,
  "nakitTutar": 0,
  "krediKartiTutar": 0,
  "yemekKartiTutar": 0
}
Kurallar: Kümülatif toplamı DEĞİL, sadece GÜNLÜK toplamı al. Tüm sayılar noktalı decimal olsun (örn 1250.50). Nakit + Kredi Kartı + Yemek Kartı = toplamTutar olmalı.`
    : `Bu görsel bir Türkiye ÖKC / Yazar Kasa PERAKENDE SATIŞ (GİDER) FİŞİ veya Z Raporudur. Görseli dikkatle oku ve SADECE aşağıdaki geçerli JSON nesnesini döndür (başka metin yazma):
{
  "belgeTipi": "okc_fis veya z_raporu",
  "tarih": "YYYY-MM-DD",
  "saat": "HH:MM",
  "belgeNo": "Fiş No",
  "zNo": "Z Raporu ise Z No",
  "vknTckn": "10 veya 11 haneli satıcı VKN/TCKN",
  "unvan": "Satıcı / İşyeri adı",
  "toplamTutar": 0,
  "kdvTutari": 0,
  "matrah": 0,
  "kdv0Matrah": 0,
  "kdv1Matrah": 0,
  "kdv1Tutar": 0,
  "kdv10Matrah": 0,
  "kdv10Tutar": 0,
  "kdv20Matrah": 0,
  "kdv20Tutar": 0,
  "nakitTutar": 0,
  "krediKartiTutar": 0,
  "yemekKartiTutar": 0,
  "odemeYontemi": "NAKIT veya KREDI_KARTI veya KARMA"
}
Kurallar: Tüm sayılar noktalı decimal olsun (örn 245.90). KDV oranlarını (%0, %1, %10, %20) ayrı ayrı ver.${hamOcrMetni ? `\n\nReferans yerel OCR metni:\n${hamOcrMetni.slice(0, 600)}` : ''}`;

  const res = await apiFetch('/api/ai/analyze-invoice', {
    method: 'POST',
    body: JSON.stringify({
      fileBase64,
      mimeType,
      prompt,
    }),
  });

  if (!res?.success) {
    throw new Error(res?.message || 'AI analiz servisi yanıt vermedi.');
  }

  const parsed = extractJsonBlock(res.data ?? res.result ?? res.text ?? res);
  if (!parsed) {
    throw new Error('AI yanıtı geçerli JSON formatında ayrıştırılamadı.');
  }

  const belgeTipi: OkcBelgeTipi =
    parsed.belgeTipi === 'z_raporu' || (isZ && parsed.belgeTipi !== 'okc_fis')
      ? 'z_raporu'
      : 'okc_fis';

  const toplamTutar = round2(parsed.toplamTutar);
  const kdv1Tutar = round2(parsed.kdv1Tutar);
  const kdv10Tutar = round2(parsed.kdv10Tutar);
  const kdv20Tutar = round2(parsed.kdv20Tutar);
  const multiKdv = round2(kdv1Tutar + kdv10Tutar + kdv20Tutar);
  const kdvTutari = round2(parsed.kdvTutari) || multiKdv;
  const matrah = round2(parsed.matrah) || (toplamTutar > 0 ? round2(Math.max(0, toplamTutar - kdvTutari)) : 0);

  let nakitTutar = round2(parsed.nakitTutar);
  let krediKartiTutar = round2(parsed.krediKartiTutar);
  const yemekKartiTutar = round2(parsed.yemekKartiTutar);

  if (nakitTutar === 0 && krediKartiTutar === 0 && yemekKartiTutar === 0 && toplamTutar > 0) {
    if (parsed.odemeYontemi === 'KREDI_KARTI') krediKartiTutar = toplamTutar;
    else nakitTutar = toplamTutar;
  }

  const activeChannels = [nakitTutar > 0, krediKartiTutar > 0, yemekKartiTutar > 0].filter(Boolean).length;
  let odemeYontemi: OkcOdemeYontemi = 'NAKIT';
  if (activeChannels > 1) odemeYontemi = 'KARMA';
  else if (krediKartiTutar > 0) odemeYontemi = 'KREDI_KARTI';
  else if (yemekKartiTutar > 0) odemeYontemi = 'YEMEK_KARTI';

  return {
    belgeTipi,
    tarih: parsed.tarih || new Date().toISOString().split('T')[0],
    saat: parsed.saat || '',
    belgeNo: String(parsed.belgeNo || (parsed.zNo ? `Z-${parsed.zNo}` : '')),
    zNo: String(parsed.zNo || ''),
    ekuNo: String(parsed.ekuNo || ''),
    vknTckn: String(parsed.vknTckn || '').replace(/\D/g, '').slice(0, 11),
    unvan: String(parsed.unvan || '').trim(),
    isyeriAdi: belgeTipi === 'z_raporu' ? String(parsed.unvan || '').trim() : '',
    toplamTutar,
    kdvTutari,
    matrah,
    kdv0Matrah: round2(parsed.kdv0Matrah),
    kdv1Matrah: round2(parsed.kdv1Matrah),
    kdv1Tutar,
    kdv10Matrah: round2(parsed.kdv10Matrah),
    kdv10Tutar,
    kdv20Matrah: round2(parsed.kdv20Matrah),
    kdv20Tutar,
    nakitTutar,
    krediKartiTutar,
    yemekKartiTutar,
    odemeYontemi,
    okumaYontemi: 'hibrit_ai',
    ocrGuven: 95,
  };
}
