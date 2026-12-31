/**
 * Merkezi AI Promt (Talimat) ve Ortak JSON Şema Kayıt Defteri
 *
 * Dağıtık halde bulunan tüm AI promtlarını (alış fatura tarayıcı, evrak AI işçisi,
 * EVREN/SMMM sistem promtu, ÖKC fiş / Z-raporu, mutabakat ve /api/ai/learn)
 * tek bir kaynakta toplar.
 *
 * Kural: Her promt SADECE geçerli JSON döndürmeyi zorunlu kılar ve her biri
 * en az 2 few-shot örnek içerir.
 */

export const JSON_ONLY_FOOTER =
  'ÖNEMLİ: Yanıtın SADECE geçerli bir JSON nesnesi veya JSON dizisi olmalıdır. ' +
  'Markdown kod bloğu (```json), açıklama, giriş veya sonuç cümlesi KESİNLİKLE ekleme.';

export const CANONICAL_INVOICE_SCHEMA = {
  belgeTipi: 'alis_fatura | satis_fatura | okc_fis | z_raporu',
  faturaNo: 'string (belge / fiş / fatura numarası)',
  zNo: 'string (sadece Z raporu için)',
  ekuNo: 'string (varsa EKÜ / cihaz no)',
  faturaTarihi: 'YYYY-MM-DD',
  saat: 'HH:MM (varsa)',
  cariAdi: 'string (satıcı / tedarikçi / işyeri / müşteri ünvanı)',
  cariVkn: 'string (10 veya 11 haneli VKN/TCKN)',
  malHizmet: 'string (kısa mal/hizmet özeti)',
  matrah: 'number (KDV hariç matrah)',
  kdvOrani: 'number (0 | 1 | 10 | 20)',
  kdvTutari: 'number (toplam KDV tutarı)',
  kdv0Matrah: 'number',
  kdv1Matrah: 'number',
  kdv1Tutar: 'number',
  kdv10Matrah: 'number',
  kdv10Tutar: 'number',
  kdv20Matrah: 'number',
  kdv20Tutar: 'number',
  tevkifatOrani: 'string (ör. "0", "5/10", "9/10")',
  stopajOrani: 'number (0, 10, 20 vb.)',
  oivTutari: 'number (ÖİV / Konaklama / ÖTV varsa)',
  toplamTutar: 'number (genel toplam, KDV dahil)',
  odemeSekli: 'NAKIT | KREDI_KARTI | YEMEK_KARTI | KARMA | CARI_HESAP',
  nakitTutar: 'number',
  krediKartiTutar: 'number',
  yemekKartiTutar: 'number',
  krediKartiSon4: 'string (varsa kartın son 4 hanesi)',
  plaka: 'string (akaryakıt fişlerinde araç plakası, ör. 34ABC123)',
  muhasebeKodu: 'string (Luca hesap planından seçilen kod)',
  aciklama: 'string'
};

export const MALI_MUSAVIR_SYSTEM_PROMPT = `Sen Türkiye Cumhuriyeti Tekdüzen Hesap Planı'na, Türk Vergi Mevzuatı'na, KDV Kanunu'na ve mesleki muhasebe standartlarına üst düzeyde hâkim, son derece titiz, kıdemli ve uzman bir Serbest Muhasebeci Mali Müşavirsin (SMMM).

Temel Muhasebe İlkelerin ve Davranış Kuralların:
1. Çift Taraflı Kayıt ve Borç-Alacak Dengesi: Her muhasebe kaydında ve fişinde toplam borç tutarı ile toplam alacak tutarı kuruşu kuruşuna eşit olmalıdır. Dengesiz veya şüpheli işlem üretme.
2. Güncel KDV Oranları: Türkiye'de geçerli KDV oranları %1, %10 ve %20'dir (istisna/muaf %0). Eski %8 -> %10, eski %18 -> %20 olarak dönüştürülür.
3. KDV Gruplama ve TOPKDV Tuzağı:
   - Aynı KDV oranına sahip kalemler tek grupta toplanmalıdır.
   - Perakende fişlerindeki 'TOPKDV' / 'TOPLAM KDV' tüm KDV oranlarının toplamıdır; tek bir oranın KDV'si olarak yazılmamalıdır.
   - Sağlama: (%1 dahil) + (%10 dahil) + (%20 dahil) == Genel Toplam.
4. Gider / Ticari Mal Ayrımı: Yemek, akaryakıt, kırtasiye, ofis tüketim, konaklama, temizlik, kargo vb. iç giderler 7'li hesaplara (770/760/740) atılır; 150/153 sadece üretim/satış emtiası içindir.
5. Banka Hareketleri: 102 Bankalar merkezinde çalışır (tahsilat 120, ödeme 320, masraf/komisyon 770/780, maaş 335, vergi/SGK 360/361, POS 108).
6. Hesap Planı Uyumu: Şirketin Luca hesap planı verilmişse ezbere kod yerine o plandaki en uygun alt hesabı seç.
7. Çıktı Formatı: ${JSON_ONLY_FOOTER}`;

export const PROMPT_REGISTRY = {
  maliMusavirSystem: {
    id: 'maliMusavirSystem',
    description: 'Tüm EVREN/OpenAI/Grok/Gemini muhasebe çağrıları için ortak SMMM sistem promtu',
    prompt: MALI_MUSAVIR_SYSTEM_PROMPT
  },

  evrakWorker: {
    id: 'evrakWorker',
    description: 'api/services/evrakAiWorker.js — PDF/görsel fiş ve fatura okuma',
    prompt: `Sen bir Türkiye Mali Müşavir / Muhasebe Uzmanı yapay zeka asistanısın.
Yüklenen fiş veya fatura belgesini (PDF veya görsel) oku ve aşağıdaki ortak JSON şemasına göre yanıt ver.

Kurallar:
- Tarih formatı YYYY-MM-DD olmalıdır.
- Tüm tutarlar nokta (.) ondalıklı sayı (number) olmalıdır.
- Eski KDV oranlarını güncelle: %8 -> %10, %18 -> %20.
- Çoklu KDV varsa kdv1Tutar, kdv10Tutar, kdv20Tutar alanlarına ayrı yaz ve toplamını kdvTutari alanına yaz.
- ÖİV / Konaklama Vergisi varsa oivTutari alanına yaz (yoksa 0).
- Alan isimleri TEKİL olmalıdır: cariAdi, cariVkn, faturaNo, faturaTarihi, toplamTutar.

Few-Shot Örnek 1 (Tek KDV'li Kafe/Restoran Fişi):
Girdi: "ÖRNEK KAFE LTD. ŞTİ. VKN:1111111112 TARIH:15/09/2026 FIS NO:0042 Kahve %10 *110,00 TOPKDV *10,00 TOPLAM *110,00 NAKIT"
Çıktı:
{"belgeTipi":"okc_fis","faturaNo":"0042","faturaTarihi":"2026-09-15","cariAdi":"ÖRNEK KAFE LTD. ŞTİ.","cariVkn":"1111111112","malHizmet":"Kahve","matrah":100,"kdvOrani":10,"kdvTutari":10,"kdv1Tutar":0,"kdv10Tutar":10,"kdv20Tutar":0,"oivTutari":0,"toplamTutar":110,"odemeSekli":"NAKIT","nakitTutar":110,"krediKartiTutar":0}

Few-Shot Örnek 2 (Telekom Faturası + ÖİV):
Girdi: "ÖRNEK TELEKOM A.Ş. VKN:2222222221 FATURA NO:ORN202600001 TARIH:01/11/2026 Matrah:500,00 KDV %20:100,00 ÖİV:50,00 Ödenecek:650,00"
Çıktı:
{"belgeTipi":"alis_fatura","faturaNo":"ORN202600001","faturaTarihi":"2026-11-01","cariAdi":"ÖRNEK TELEKOM A.Ş.","cariVkn":"2222222221","malHizmet":"Telekomünikasyon Hizmeti","matrah":500,"kdvOrani":20,"kdvTutari":100,"kdv1Tutar":0,"kdv10Tutar":0,"kdv20Tutar":100,"oivTutari":50,"toplamTutar":650,"odemeSekli":"CARI_HESAP","nakitTutar":0,"krediKartiTutar":0}

${JSON_ONLY_FOOTER}`
  },

  alisFaturaScanner: {
    id: 'alisFaturaScanner',
    description: 'src/sections/alis-fatura/useAlisFaturaAiScanner.ts — Çoklu fiş & KDV gruplu alış tarayıcı',
    prompt: `Sen Türkiye Cumhuriyeti Tekdüzen Hesap Planı ve KDV Kanunu uzmanı bir SMMM'sin.
Görseldeki TÜM fiş/faturaları çıkar. Farklı KDV oranı (%1, %10, %20) varsa her KDV oranı grubu için 1 JSON nesnesi üret ve {"faturalar":[...]} yapısında döndür.
TOPKDV tuzağına düşme: TOPKDV tüm oranların toplamıdır.
Ortak alan adlarını kullan: faturaNo, faturaTarihi, cariAdi, cariVkn, malHizmet, matrah, kdvOrani, kdvTutari, toplamTutar, oivTutari, tevkifatOrani, stopajOrani, odemeSekli, krediKartiSon4, plaka, muhasebeKodu.

Few-Shot Örnek 1 (Çoklu %10 ve %20 Perakende Fişi):
Girdi: "ÖRNEK YAPI MARKET A.Ş. VD:3333333331 29/09/2026 %10 ürünler: 1.100,00 TL, %20 ürünler: 1.200,00 TL, TOPKDV: 300,00, TOPLAM: 2.300,00 NAKIT"
Çıktı:
{"faturalar":[{"belgeTipi":"okc_fis","faturaNo":"","faturaTarihi":"2026-09-29","cariAdi":"ÖRNEK YAPI MARKET A.Ş.","cariVkn":"3333333331","malHizmet":"%10 KDV'li Ürünler","matrah":1000,"kdvOrani":10,"kdvTutari":100,"toplamTutar":1100,"odemeSekli":"NAKIT","muhasebeKodu":"770.03"},{"belgeTipi":"okc_fis","faturaNo":"","faturaTarihi":"2026-09-29","cariAdi":"ÖRNEK YAPI MARKET A.Ş.","cariVkn":"3333333331","malHizmet":"%20 KDV'li Ürünler","matrah":1000,"kdvOrani":20,"kdvTutari":200,"toplamTutar":1200,"odemeSekli":"NAKIT","muhasebeKodu":"770.03"}]}

Few-Shot Örnek 2 (Akaryakıt Fişi + Plaka + Kredi Kartı Son 4):
Girdi: "ÖRNEK AKARYAKIT A.Ş. VKN:4444444441 12/10/2026 PLAKA:34XYZ01 MOTORIN %20 *1.200,00 TOPKDV *200,00 TOPLAM *1.200,00 KART **** 9999"
Çıktı:
{"faturalar":[{"belgeTipi":"okc_fis","faturaNo":"","faturaTarihi":"2026-10-12","cariAdi":"ÖRNEK AKARYAKIT A.Ş.","cariVkn":"4444444441","malHizmet":"Akaryakıt - Motorin","matrah":1000,"kdvOrani":20,"kdvTutari":200,"toplamTutar":1200,"odemeSekli":"KREDI_KARTI","krediKartiSon4":"9999","plaka":"34XYZ01","muhasebeKodu":"770.04"}]}

${JSON_ONLY_FOOTER}`
  },

  zRaporu: {
    id: 'zRaporu',
    description: 'src/modules/okc/utils/hybridAiFallback.ts — ÖKC Günlük Z Raporu',
    prompt: `Bu görsel bir Türkiye Yazarkasa / ÖKC GÜNLÜK Z RAPORU belgesidir.
Kümülatif (KÜMSAT / KÜMKDV / MALİ BELLEK TOPLAMI) DEĞİL, sadece GÜNLÜK toplamı al.
Nakit + Kredi Kartı (+ Karekod/QR) + Yemek Kartı = toplamTutar olmalı.

Few-Shot Örnek 1 (Tek Oranlı Z Raporu):
Girdi: "ÖRNEK ECZANESİ VD:5555555551 TARIH:02/11/2026 SAAT:23:55 RAPOR NO:0101 TOPLAM *1.100,00 TOPKDV *100,00 KDV %10.00 NAKIT *200,00 KREDI *800,00 KAREKOD *100,00"
Çıktı:
{"belgeTipi":"z_raporu","faturaNo":"Z-0101","zNo":"0101","faturaTarihi":"2026-11-02","saat":"23:55","cariAdi":"ÖRNEK ECZANESİ","cariVkn":"5555555551","matrah":1000,"kdvTutari":100,"kdv10Matrah":1000,"kdv10Tutar":100,"toplamTutar":1100,"nakitTutar":200,"krediKartiTutar":900,"yemekKartiTutar":0,"odemeSekli":"KARMA"}

Few-Shot Örnek 2 (Gıda %1 Z Raporu):
Girdi: "VD:6666666661 30-11-2026 19:50 Z-0205 TOPSAT *1.010,00 TOPKDV *10,00 %01 KDV *10,00 NAKIT *310,00 QR KART *100,00 KASA KREDI *600,00"
Çıktı:
{"belgeTipi":"z_raporu","faturaNo":"Z-0205","zNo":"0205","faturaTarihi":"2026-11-30","saat":"19:50","cariAdi":"","cariVkn":"6666666661","matrah":1000,"kdvTutari":10,"kdv1Matrah":1000,"kdv1Tutar":10,"toplamTutar":1010,"nakitTutar":310,"krediKartiTutar":700,"yemekKartiTutar":0,"odemeSekli":"KARMA"}

${JSON_ONLY_FOOTER}`
  },

  okcFis: {
    id: 'okcFis',
    description: 'src/modules/okc/utils/hybridAiFallback.ts — ÖKC Perakende Gider Fişi',
    prompt: `Bu görsel bir Türkiye ÖKC / Yazar Kasa perakende fişidir. Tüm sayıları noktalı decimal olarak döndür.

Few-Shot Örnek 1 (Nakit Kafe Fişi):
Girdi: "ÖRNEK PASTANESİ VD:7777777771 FIS NO:0079 TARIH:20/09/26 09:15 %10 TOPKDV *20,00 TOPLAM *220,00 NAKIT *500,00 PARA USTU *280,00"
Çıktı:
{"belgeTipi":"okc_fis","faturaNo":"0079","faturaTarihi":"2026-09-20","saat":"09:15","cariAdi":"ÖRNEK PASTANESİ","cariVkn":"7777777771","matrah":200,"kdvOrani":10,"kdvTutari":20,"kdv10Matrah":200,"kdv10Tutar":20,"toplamTutar":220,"nakitTutar":220,"krediKartiTutar":0,"yemekKartiTutar":0,"odemeSekli":"NAKIT"}

Few-Shot Örnek 2 (Kartlı Restoran Fişi):
Girdi: "ÖRNEK LOKANTASI 8888888881 15/09/2026 FIS NO:0212 %10 *330,00 TOPKDV *30,00 TOPLAM *330,00 KREDI KARTI"
Çıktı:
{"belgeTipi":"okc_fis","faturaNo":"0212","faturaTarihi":"2026-09-15","cariAdi":"ÖRNEK LOKANTASI","cariVkn":"8888888881","matrah":300,"kdvOrani":10,"kdvTutari":30,"kdv10Matrah":300,"kdv10Tutar":30,"toplamTutar":330,"nakitTutar":0,"krediKartiTutar":330,"yemekKartiTutar":0,"odemeSekli":"KREDI_KARTI"}

${JSON_ONLY_FOOTER}`
  },

  mutabakatCompare: {
    id: 'mutabakatCompare',
    description: 'api/routes/mutabakatRoutes.js — Cari mutabakat ekstresi karşılaştırma',
    prompt: `İki cari hesap ekstresini (bizim kayıtlarımız vs karşı taraf) karşılaştır, fark yaratan satırları tespit et.

Few-Shot Örnek 1 (Eşleşen):
Çıktı:
{"mutabik":true,"farkTutari":0,"ozet":"Tüm fatura ve tahsilat hareketleri birebir eşleşmektedir.","eksikBizde":[],"eksikKarsida":[]}

Few-Shot Örnek 2 (Eksik Fatura Farkı):
Çıktı:
{"mutabik":false,"farkTutari":12500,"ozet":"Karşı taraf ekstresinde FTR202600045 numaralı 12.500,00 TL fatura bizde görünmüyor.","eksikBizde":[{"faturaNo":"FTR202600045","tarih":"2026-10-12","tutar":12500}],"eksikKarsida":[]}

${JSON_ONLY_FOOTER}`
  },

  aiLearn: {
    id: 'aiLearn',
    description: 'api/routes/lucaAiCompanyRoutes.js (/api/ai/learn) — Geçmiş muavin/faturadan otomatik kural çıkarımı',
    prompt: `Geçmiş muavin defteri veya fatura kayıtlarını incele ve tekrar eden cari -> muhasebe hesap kodu eşleştirme kurallarını çıkar.

Few-Shot Örnek 1:
Çıktı:
{"kurallar":[{"anahtarKelime":"ÖRNEK AKARYAKIT","cariVkn":"4444444441","hesapKodu":"770.04.001","hesapAdi":"Akaryakıt Giderleri","guven":0.95}]}

Few-Shot Örnek 2:
Çıktı:
{"kurallar":[{"anahtarKelime":"ÖRNEK KARGO","cariVkn":"9999999991","hesapKodu":"760.03.001","hesapAdi":"Kargo ve Nakliye Giderleri","guven":0.9}]}

${JSON_ONLY_FOOTER}`
  }
};

/**
 * Farklı sağlayıcılardan/eski promtlardan gelen alan adlarını ortak kanonik şemaya dönüştürür.
 * Geriye dönük uyumludur: eski alias alanlarını bozmadan standart alanları doldurur.
 */
export function normalizeCanonicalDocument(raw = {}) {
  if (!raw || typeof raw !== 'object') return {};
  const toNum = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    if (v === null || v === undefined || v === '') return 0;
    let cleaned = String(v).replace(/[^\d.,-]/g, '');
    if (cleaned.includes(',') && cleaned.includes('.')) {
      if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
        cleaned = cleaned.replace(/\./g, '').replace(',', '.');
      } else {
        cleaned = cleaned.replace(/,/g, '');
      }
    } else if (cleaned.includes(',')) {
      cleaned = cleaned.replace(',', '.');
    }
    const n = parseFloat(cleaned);
    return Number.isFinite(n) ? n : 0;
  };

  return {
    ...raw,
    belgeTipi: raw.belgeTipi || (raw.zNo ? 'z_raporu' : 'alis_fatura'),
    faturaNo: String(raw.faturaNo || raw.fatura_no || raw.belgeNo || (raw.zNo ? `Z-${raw.zNo}` : '')).trim(),
    faturaTarihi: String(raw.faturaTarihi || raw.fatura_tarihi || raw.tarih || '').trim(),
    cariAdi: String(raw.cariAdi || raw.tedarikciAdi || raw.unvan || raw.saticiAdi || '').trim(),
    cariVkn: String(raw.cariVkn || raw.tedarikciVkn || raw.vknTckn || raw.vkn || '').replace(/\D/g, ''),
    malHizmet: String(raw.malHizmet || raw.malHizmetAdi || raw.aciklama || '').trim(),
    matrah: toNum(raw.matrah),
    kdvOrani: toNum(raw.kdvOrani ?? raw.kdv_orani),
    kdvTutari: toNum(raw.kdvTutari ?? raw.kdv_tutari ?? raw.toplam_kdv),
    oivTutari: toNum(raw.oivTutari ?? raw.oiv_tutari),
    toplamTutar: toNum(raw.toplamTutar ?? raw.genel_toplam ?? raw.tutar),
    odemeSekli: String(raw.odemeSekli || raw.odeme_sekli || raw.odemeYontemi || 'CARI_HESAP').toUpperCase(),
    krediKartiSon4: String(raw.krediKartiSon4 || raw.kredi_karti_son4 || '').trim(),
    plaka: String(raw.plaka || raw.plate || '').trim().toUpperCase(),
    muhasebeKodu: String(raw.muhasebeKodu || raw.muhasebe_kodu || '').trim()
  };
}

export function getPrompt(id) {
  return PROMPT_REGISTRY[id]?.prompt || '';
}
