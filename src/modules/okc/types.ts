export type OkcBelgeTipi = 'okc_fis' | 'z_raporu';
export type OkcOdemeYontemi = 'NAKIT' | 'KREDI_KARTI' | 'KARMA' | 'YEMEK_KARTI';
export type OkcOkumaYontemi = 'yerel_ocr' | 'hibrit_ai' | 'manuel';
export type OkcDurum = 'bekliyor' | 'onaylandi' | 'luca_aktarildi';

export interface OkcRecord {
  id: string;
  companyId?: number;
  belgeTipi: OkcBelgeTipi;
  tarih: string; // YYYY-MM-DD
  saat: string;
  belgeNo: string;
  zNo: string;
  ekuNo: string;
  vknTckn: string;
  unvan: string;
  isyeriAdi: string;
  matrah: number;
  kdvTutari: number;
  toplamTutar: number;
  kdv0Matrah: number;
  kdv1Matrah: number;
  kdv1Tutar: number;
  kdv10Matrah: number;
  kdv10Tutar: number;
  kdv20Matrah: number;
  kdv20Tutar: number;
  nakitTutar: number;
  krediKartiTutar: number;
  yemekKartiTutar: number;
  odemeYontemi: OkcOdemeYontemi;
  giderSatisHesapKodu: string;
  kasaHesapKodu: string;
  posHesapKodu: string;
  karsiHesapKodu: string;
  aciklama: string;
  okumaYontemi: OkcOkumaYontemi;
  ocrGuven: number; // 0 - 100
  hamOcrMetni: string;
  dosyaAdi: string;
  dosyaYolu: string;
  durum: OkcDurum;
  createdAt?: string;
  updatedAt?: string;
  // Client-only preview (optional before disk save)
  imageDataUrl?: string;
}

export interface OkcYevmiyeSatiri {
  evrakTarihi: string;
  evrakNo: string;
  belgeTuru: string;
  hesapKodu: string;
  borc: number;
  alacak: number;
  detayAciklama: string;
  kdvOrani: string;
}

export interface OkcOcrProgress {
  fileName: string;
  stage: 'hazirlaniyor' | 'yerel_ocr' | 'ayristiriliyor' | 'ai_destek' | 'kaydediliyor' | 'tamamlandi' | 'hata';
  percent: number;
  message?: string;
}
