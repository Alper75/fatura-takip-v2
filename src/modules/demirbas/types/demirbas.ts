export type DemirbasTab =
  | 'liste'
  | 'yeni'
  | 'fatura-aktar'
  | 'excel-aktar'
  | 'amortisman'
  | 'raporlar'
  | 'satis-hurda'
  | 'hesap-plani';

export interface DemirbasGrup {
  id: string;
  kod: string;
  ad: string;
  faydali_omur: number;
  amortisman_orani: number;
  yontem: 'normal' | 'azalan' | 'ozel_maliyet';
  yururluk_tarihi?: string | null;
  kaynak_mevzuat?: string | null;
  aktif_hesap_kodu: string;
  gider_hesap_kodu: string;
  birikmis_hesap_kodu: string;
  satis_kar_hesap_kodu: string;
  satis_zarar_hesap_kodu: string;
  kist_varsayilan: number;
  binek_otomobil: number;
}

export interface Demirbas {
  id: string;
  demirbas_kodu: string;
  demirbas_adi: string;
  grup_id?: string | null;
  grup_adi?: string | null;
  alis_tarihi: string;
  aktife_giris_tarihi: string;
  fatura_id?: string | null;
  fatura_no?: string | null;
  fatura_kalem_ref?: string | null;
  satici_adi?: string | null;
  satici_vkn?: string | null;
  alis_bedeli: number;
  kdv_tutari: number;
  amortismana_tabi_deger: number;
  amortisman_yontemi: 'normal' | 'azalan' | 'ozel_maliyet';
  faydali_omur: number;
  amortisman_orani: number;
  kist_uygulansin: number;
  binek_otomobil: number;
  binek_maliyet_siniri?: number | null;
  onceki_birikmis_amortisman: number;
  onceki_detay_var?: number;
  sistem_birikmis_amortisman?: number;
  toplam_birikmis_amortisman?: number;
  kalan_net_deger?: number;
  son_amortisman_donemi?: string | null;
  durum: 'aktif' | 'satildi' | 'hurda' | 'kullanim_disi';
  satis_tarihi?: string | null;
  satis_bedeli?: number | null;
  satis_kar_zarar?: number | null;
  kaynak_tipi: 'manuel' | 'fatura' | 'excel';
  aciklama?: string | null;
}

export interface AmortismanKaydi {
  id: string;
  demirbas_id: string;
  demirbas_kodu?: string;
  demirbas_adi?: string;
  grup_adi?: string;
  donem_yil: number;
  donem_ay?: number | null;
  kaynak: 'onceki_devir' | 'sistem_hesap';
  raporlama_tipi: 'vergi' | 'finansal';
  yontem: string;
  matrah: number;
  oran: number;
  tutar: number;
  onceki_birikmis: number;
  yeni_birikmis: number;
  kalan_net_deger: number;
  kkeg_tutari?: number;
  fis_id?: string | null;
  aciklama?: string | null;
}

export interface MuhasebeFisi {
  id: string;
  fis_no: string;
  fis_tarihi: string;
  donem_yil: number;
  donem_ay?: number | null;
  fis_tipi: 'amortisman' | 'satis' | 'hurda';
  toplam_borc: number;
  toplam_alacak: number;
  durum: 'taslak' | 'onaylandi' | 'iptal';
  satirlar: { hesapKodu: string; aciklama: string; borc: number; alacak: number }[];
  aciklama?: string | null;
}

export interface FaturaSatiri {
  kalemIndex: number;
  ad: string;
  miktar: number;
  birimFiyat: number;
  tutar: number;
  kdvOrani: number;
  kdvTutari: number;
  aktarildi: boolean;
  demirbasId?: string | null;
}
