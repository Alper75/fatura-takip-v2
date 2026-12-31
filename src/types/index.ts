// Fatura tip tanımlamaları

// ==================== SATIŞ FATURASI ====================
export interface SatisFatura {
  id: string;
  faturaNo?: string;
  tcVkn: string;
  ad: string;
  soyad: string;
  adres: string;
  kdvOrani: number;
  alinanUcret: number; // KDV dahil toplam tutar
  matrah: number; // KDV hariç tutar
  kdvTutari: number;
  tevkifatOrani?: string;
  tevkifatTutari?: number;
  tevkifatKodu?: string;    // Luca tevkifat kodu (örn: 616)
  stopajOrani?: string;
  stopajTutari?: number;
  stopajKodu?: string;      // SMM stopaj kodu (örn: 022)
  muhasebeKodu?: string;    // Luca ana hesap kodu
  // PDF ve Tarih Bilgileri
  pdfDosya?: string | null;
  pdfDosyaAdi?: string;
  faturaTarihi: string; // Fatura düzenleme tarihi
  // Ödeme Bilgileri
  odemeTarihi?: string | null;
  odemeDurumu: OdemeDurumu;
  odenenTutar?: number;
  kalanTutar?: number;
  odemeDekontu?: string | null; // Ödeme dekontu PDF
  odemeDekontuAdi?: string;
  olusturmaTarihi: string;
  // Cari Kart Bağlantısı
  cariId?: string;
  // Vade Takibi
  vadeTarihi?: string | null;
  aciklama?: string;
  stokKalemleri?: any[];
  gibUuid?: string;
  lucaTransferredAt?: string | null;
  durum?: string;
  faturaTipi?: string;
  paraBirimi?: string;
  dovizTuru?: string;
  dovizKuru?: number;
  dovizTutar?: number;
  dovizTutari?: number;
  iadeEdilenFaturaId?: string | null;
  // FIFO Maliyet & Kârlılık Alanları
  netSatis?: number;
  smmMaliyeti?: number;
  hizmetMaliyeti?: number;
  ekMaliyetToplam?: number;
  toplamMaliyet?: number;
  brutKar?: number;
  karMarji?: number;
  maliyetDurumu?: 'KESIN' | 'MANUEL' | 'TAHMINI' | 'BELIRSIZ' | 'GIRILMEDI';
}

export interface SatisFaturaFormData {
  faturaNo?: string;
  tcVkn: string;
  ad: string;
  soyad: string;
  adres: string;
  kdvOrani: string;
  alinanUcret: string;
  faturaTarihi: string;
  tevkifatOrani?: string;
  tevkifatKodu?: string;    // Luca tevkifat kodu (örn: 616)
  stopajOrani?: string;
  stopajKodu?: string;      // SMM stopaj kodu (örn: 022)
  muhasebeKodu?: string;    // Luca ana hesap kodu
  dosyaBase64?: string;
  dosyaAdi?: string;
  cariId?: string;
  vadeTarihi?: string;
  aciklama?: string;
  // Stok Entegrasyonu
  urunId?: string;
  depoId?: string;
  faturaTipi?: string;
  paraBirimi?: string;
  dovizKuru?: number;
  dovizTutar?: number;
}

// ==================== CARİ KART ====================
export type CariTip = 'musteri' | 'tedarikci' | 'ikisi';

export interface Cari {
  id: string;
  tip: CariTip;
  unvan: string; // Ad/Soyad veya Şirket Ünvanı
  vknTckn: string;
  vergiDairesi?: string;
  adres?: string;
  telefon?: string;
  eposta?: string;
  muhasebeKodu?: string;
  iban?: string;
  olusturmaTarihi: string;
}

export interface CariFormData {
  tip: CariTip;
  unvan: string;
  vknTckn: string;
  vergiDairesi?: string;
  adres?: string;
  telefon?: string;
  eposta?: string;
  muhasebeKodu?: string;
  iban?: string;
}

// ==================== ALIŞ FATURASI ====================
export interface AlisFatura {
  id: string;
  faturaNo: string;
  faturaTarihi: string;
  tedarikciAdi: string;
  tedarikciVkn: string;
  malHizmetAdi: string;
  toplamTutar: number; // KDV dahil toplam
  kdvOrani: number;
  kdvTutari: number;
  matrah: number; // toplamTutar - kdvTutari
  tevkifatOrani?: string;
  tevkifatTutari?: number;
  stopajOrani?: string;
  stopajTutari?: number;
  tevkifatKodu?: string;
  stopajKodu?: string;
  kdv1?: number;
  kdv10?: number;
  kdv20?: number;
  oivTutari?: number;
  /** oivTutari içindeki maliyete eklenen ÖTV / BTV / TRT payı vb. (KKEG değil) */
  otvTutari?: number;
  /** oivTutari içindeki Konaklama / Damga / BSMV gibi gider yazılabilen vergiler (KKEG değil) */
  konaklamaVergisi?: number;
  vergiDetayJson?: string | null;
  muhasebeKodu?: string;
  karsiHesapKodu?: string;
  kdvHesapKodu?: string;
  // PDF
  pdfDosya?: string | null;
  pdfDosyaAdi?: string;
  // Ödeme
  odemeTarihi?: string | null;
  odemeDurumu: OdemeDurumu;
  odenenTutar?: number;
  kalanTutar?: number;
  odemeDekontu?: string | null;
  odemeDekontuAdi?: string;
  olusturmaTarihi: string;
  cariId?: string;
  vadeTarihi?: string | null;
  aciklama?: string;
  // Stok Entegrasyonu
  urunId?: string;
  depoId?: string;
  vehiclePlate?: string;
  mahsupSatirlari?: any[];
  hasKkeg?: boolean;
  lucaTransferredAt?: string | null;
  durum?: string;
  faturaTipi?: string;
  paraBirimi?: string;
  dovizTuru?: string;
  dovizKuru?: number;
  dovizTutar?: number;
  dovizTutari?: number;
  telsizKullanimUcreti?: number;
}

export interface AlisFaturaFormData {
  faturaNo: string;
  faturaTarihi: string;
  tedarikciAdi: string;
  tedarikciVkn: string;
  malHizmetAdi: string;
  toplamTutar: string; // KDV dahil
  kdvOrani: string;
  matrah?: number;
  kdvTutari?: number;
  tevkifatTutari?: number;
  stopajTutari?: number;
  kdv1?: number;
  kdv10?: number;
  kdv20?: number;
  oivTutari?: string;
  tevkifatOrani?: string;
  stopajOrani?: string;
  muhasebeKodu?: string;
  karsiHesapKodu?: string;
  dosyaBase64?: string;
  dosyaAdi?: string;
  cariId?: string;
  vadeTarihi?: string;
  aciklama?: string;
  // Stok Entegrasyonu
  urunId?: string;
  depoId?: string;
  vehiclePlate?: string;
  kdvHesapKodu?: string;
  mahsupSatirlari?: any[];
  hasKkeg?: boolean;
  lucaTransferredAt?: string | null;
  durum?: string;
  faturaTipi?: string;
  vergiDetayJson?: string | null;
  paraBirimi?: string;
  dovizTuru?: string;
  dovizKuru?: number;
  dovizTutar?: number;
  dovizTutari?: number;
  telsizKullanimUcreti?: number;
}

// ==================== CARİ HAREKET (Bakiye / Ekstre İşlemleri) ====================
export type IslemTuru = 'satis_faturasi' | 'alis_faturasi' | 'satis_iade' | 'alis_iade' | 'tahsilat' | 'odeme' | 'cek_senet_alinan' | 'cek_senet_verilen' | 'vergi_kdv' | 'vergi_muhtasar' | 'vergi_gecici' | 'vergi_damga' | 'maas_odemesi' | 'kira_odemesi' | 'banka_masrafi' | 'ssk_odemesi' | 'genel_gider' | 'kredi_karti_odemesi' | 'transfer' | 'diger_gelir';

export interface CariHareket {
  id: string;
  cariId: string;
  tarih: string;
  islemTuru: IslemTuru;
  tutar: number;
  aciklama: string;
  bagliFaturaId?: string | null;
  olusturmaTarihi: string;
  dekontDosya?: string | null;
  bankaId?: string | null;
  kategoriId?: string | null;
  muhasebeKodu?: string;
  dovizTuru?: 'TRY' | 'USD' | 'EUR';
  dovizTutar?: number;
  dovizKuru?: number;
  islemHash?: string | null;
  lucaTransferredAt?: string | null;
}

export interface CariBakiyeOzet {
  toplamBorc: number;
  toplamAlacak: number;
  tahsilEdilen: number;
  odenen: number;
  guncelBakiye: number; // Mutlak değer
  bakiyeDurumu: 'borclu' | 'alacakli' | 'kapali';
}

export interface CekSenet {
  id: string;
  tip: 'cek' | 'senet';
  islemTipi: 'alinan' | 'verilen';
  cariId: string;
  belgeNo: string;
  tutar: number;
  vadeTarihi: string;
  verilisTarihi: string;
  durum: 'bekliyor' | 'odendi' | 'karsiliksiz';
  aciklama?: string;
}

export type CekSenetFormData = Omit<CekSenet, 'id'>;

// ==================== BANKA HESAPLARI ====================
export interface BankaHesabi {
  id: string;
  hesapAdi: string;
  bankaAdi: string;
  iban: string;
  hesapNo?: string;
  kartNo?: string;
  dovizTuru: 'TRY' | 'USD' | 'EUR';
  acilisBakiyesi?: number;
  guncelBakiye: number;
  muhasebeKodu?: string;
}

export type BankaHesabiFormData = Omit<BankaHesabi, 'id'>;

// ==================== KULLANICI & RBAC ====================
export type UserRole = 'super_admin' | 'admin' | 'muhasebe' | 'satis' | 'depo' | 'personnel' | 'custom';

export interface UserPermissions {
  satisFaturalari?: boolean;
  alisFaturalari?: boolean;
  teklifSiparis?: boolean;
  cariler?: boolean;
  bankaFinans?: boolean;
  nakitAkisi?: boolean;
  stokYonetimi?: boolean;
  muhasebeLuca?: boolean;
  entegrator?: boolean;
  personelIK?: boolean;
  kullaniciYonetimi?: boolean;
  sirketAyarlari?: boolean;
  [key: string]: boolean | undefined;
}

export interface User {
  id?: number;
  tc: string;
  name?: string;
  email?: string;
  password?: string;
  role: UserRole;
  permissions?: UserPermissions;
  token?: string;
  mustChangePassword?: boolean;
  companyId?: number;
  status?: 'active' | 'passive';
  createdAt?: string;
  position?: string;
  department?: string;
}

export interface Vehicle {
  id: number;
  plate: string;
  type: 'passenger' | 'commercial';
  brand_model?: string;
}

export interface Company {
  id: number;
  name: string;
  tax_no?: string;
  address?: string;
  email?: string;
  company_type?: string;
  status: 'active' | 'passive';
  vehicles?: Vehicle[];
}

export interface CompanyFolder {
  id: string;
  company_id: number;
  parent_id?: string | null;
  name: string;
  created_at: string;
}

export interface CompanyFile {
  id: string;
  company_id: number;
  folder_id?: string | null;
  name: string;
  size: number;
  type: string;
  created_at: string;
}

// ==================== PERSONEL MODÜLÜ ====================

export interface Personnel {
  id: number;
  user_id: number;
  tc?: string;
  must_change_password?: boolean;
  first_name: string;
  last_name: string;
  email?: string;
  phone?: string;
  address?: string;
  start_date?: string;
  end_date?: string;
  position?: string;
  department?: string;
  iban?: string;
  salary?: number;
  annual_leave_days: number;
  status?: 'Active' | 'Inactive';
  created_at?: string;
  puantaj_menu_active?: boolean;
}

export interface Pointage {
  id: number;
  personnel_id: number;
  date: string;
  status: string;
  overtime_hours: number;
  is_locked?: boolean;
}

export interface Leave {
  id: number;
  personnel_id: number;
  first_name?: string;
  last_name?: string;
  type: 'Annual' | 'Unpaid' | 'Maternity' | 'Sickness';
  start_date: string;
  end_date: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  description?: string;
  created_at: string;
}

export interface Document {
  id: number;
  personnel_id: number;
  type: string;
  file_name: string;
  file_path: string;
  upload_date: string;
}

export interface Asset {
  id: number;
  personnel_id: number;
  name: string;
  serial_number?: string;
  given_date?: string;
  return_date?: string;
}

export interface Training {
  id: number;
  personnel_id: number;
  name: string;
  date?: string;
  expiry_date?: string;
  certificate_path?: string;
}

export interface Payroll {
  id: number;
  personnel_id: number;
  month: number;
  year: number;
  base_salary: number;
  bonuses: number;
  deductions: number;
  net_salary: number;
}

export interface PersonnelRequest {
  id: number;
  personnel_id: number;
  first_name?: string;
  last_name?: string;
  type: 'Advance' | 'Expense';
  amount: number;
  date: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  description?: string;
  receipt_path?: string;
}

export interface Announcement {
  id: number;
  title: string;
  content: string;
  created_at: string;
}

// ==================== VERGI HESAPLAMA ====================
export interface KdvOranDagilimi {
  oran: number;
  satisMatrah: number;
  satisKdv: number;
  alisMatrah: number;
  alisKdv: number;
}

export interface VergiRaporu {
  ay: number;
  ayAdi: string;
  yil: number;
  // KDV
  hesaplananKDV: number; // Satışlardan hesaplanan brüt KDV
  netHesaplananKDV: number; // Tevkifat düşülmüş beyan edilecek net KDV (hesaplananKDV - toplamSatisTevkifat)
  indirilecekKDV: number; // Alışlardan indirilecek KDV
  odenecekKDV: number; // netHesaplananKDV - indirilecekKDV
  toplamSatisTevkifat: number;
  toplamAlisTevkifat: number;
  toplamSatisStopaj: number;
  toplamAlisStopaj: number;
  toplamOivTutari?: number;
  aylikSatisMatrah?: number;
  aylikAlisMatrah?: number;
  kdvDagilimi?: KdvOranDagilimi[];
  // Gelir Vergisi (Kümülatif)
  toplamMatrah: number;
  gelirVergisiOrani: number;
  hesaplananGelirVergisi: number;
  // Detaylar
  satisAdet: number;
  alisAdet: number;
}

// ==================== MASRAF KURALLARI ====================
export interface MasrafKurali {
  id: string;
  anahtarKelime: string;
  islemTuru: IslemTuru;
  aciklama?: string;
  kategoriId?: string | null;
  muhasebeKodu?: string;
}

// ==================== GİDER KATEGORİSİ ====================
export interface GiderKategorisi {
  id: string;
  ad: string;
  muhasebeKodu?: string;
  tip?: 'GIDER' | 'GELIR';
}

// ==================== KESİLECEK FATURALAR ====================
export interface FaturaKalemi {
  id: string;
  urunId?: string;
  ad: string;
  miktar: number;
  birim: string;          // GİB kodu: 'C62'=Adet, 'HUR'=Saat, 'KGM'=kg vb.
  birimFiyat: number;
  kdvOrani: number;
  tevkifatOrani: number;  // % olarak: 30 = %30 = 3/10 (sayı)
  tevkifatKodu?: string;  // GİB kodu: '616', '802' vb.
}

export interface KesilecekFatura {
  id: string;
  ad: string;
  soyad?: string;
  vknTckn: string;
  vergiDairesi?: string;
  adres: string;
  il?: string;
  ilce?: string;
  tutar: number;
  matrah?: number;
  kdvTutari?: number;
  kdvDahil: boolean;
  kdvOrani?: number;
  faturaTarihi?: string;
  aciklama?: string;
  kalemler?: FaturaKalemi[];
  faturaTipi?: string;    // GİB portal değeri: SATIS, TEVKIFAT, IADE vb.
  tevkifatOrani?: string | number;
  tevkifatKodu?: string;
  stopajTipi?: string;    // 'V0011' (KV) | 'V0003' (GV)
  stopajOrani?: string;   // % Stopaj oranı
  olusturmaTarihi: string;
  durum: 'bekliyor' | 'kesildi';
  cariId?: string;
  gibUuid?: string;
  faturaNo?: string;
}

// ==================== TEKLİFLER ====================
export interface TeklifKalemi {
  id?: string;
  teklif_id?: string;
  urun_id?: string;
  urun_adi: string;
  miktar: number;
  birim: string;
  birim_fiyat: number;
  kdv_orani: number;
  toplam_tutar: number;
}

export interface Teklif {
  id: string;
  teklif_no: string;
  tarih: string;
  vade_tarihi?: string | null;
  cari_id?: string | null;
  musteri_adi?: string | null;
  musteri_vkn?: string | null;
  musteri_vergi_dairesi?: string | null;
  musteri_adres?: string | null;
  musteri_eposta?: string | null;
  musteri_telefon?: string | null;
  toplam_tutar: number;
  durum: string;
  notlar?: string | null;
  onay_token: string;
  company_id: number;
  created_at: string;
  kalemler?: TeklifKalemi[];
}

// ==================== SİPARİŞLER ====================
export interface SiparisKalemi {
  id?: string;
  siparis_id?: string;
  urun_id?: string;
  urun_adi: string;
  miktar: number;
  birim: string;
  birim_fiyat: number;
  kdv_orani: number;
  toplam_tutar: number;
}

export interface Siparis {
  id: string;
  siparis_no: string;
  teklif_id?: string | null;
  tarih: string;
  cari_id?: string | null;
  musteri_adi?: string | null;
  toplam_tutar: number;
  durum: string;
  company_id: number;
  created_at: string;
  kalemler?: SiparisKalemi[];
}

// ==================== VIEW TYPES ====================
export type ViewType =
  | 'dashboard'
  | 'cari-liste'
  | 'satis-liste'
  | 'alis-liste'
  | 'cek-senet-liste'
  | 'banka-liste'
  | 'vergi-raporu'
  | 'ayarlar'
  | 'banka-ekstre-liste'
  | 'kesilecek-fatura-liste'
  | 'fatura-aktarim'
  | 'personel-liste'
  | 'personel-dashboard'
  | 'izin-yonetimi'
  | 'talep-yonetimi'
  | 'puantaj-cetveli'
  | 'personel-izinlerim'
  | 'personel-masraflarim'
  | 'kisisel-puantaj'
  | 'stok-yonetimi'
  | 'demirbas-yonetimi'
  | 'super-admin'
  | 'luca-ayarlari'
  | 'entegrasyon-ayarlari'
  | 'gelen-efaturalar' | 'giden-elogo-faturalar'
  | 'gelen-uyumsoft-faturalar'
  | 'giden-uyumsoft-faturalar'
  | 'giden-uyumsoft-esmm'
  | 'teklif-liste'
  | 'siparis-liste'
  | 'mutabakat-yonetimi'
  | 'sirket-dosyalari'
  | 'akilli-ogrenme'
  | 'muhasebe-fis-inceleme'
  | 'nakit-akisi'
  | 'finans-raporlari'
  | 'evrak-havuzu'
  | 'okc-z-raporu'
  | 'faturasiz-islemler'
  | 'kullanici-yonetimi'
  | 'dijital-vergi-dairesi';

// ==================== FATURA DURUMU ====================
export type OdemeDurumu = 'odenmedi' | 'odendi' | 'bekliyor' | 'kismi_odendi';

export const ODEME_DURUMU_LABELS: Record<OdemeDurumu, string> = {
  'odenmedi': 'Ödenmedi',
  'odendi': 'Ödendi',
  'bekliyor': 'Bekliyor',
  'kismi_odendi': 'Kısmi Ödendi'
};

export const ODEME_DURUMU_COLORS: Record<OdemeDurumu, string> = {
  'odenmedi': 'bg-red-100 text-red-700',
  'odendi': 'bg-green-100 text-green-700',
  'bekliyor': 'bg-yellow-100 text-yellow-700',
  'kismi_odendi': 'bg-amber-100 text-amber-800 border-amber-300'
};

export interface FaturaOdemeKaydi {
  id: string;
  fatura_id: string;
  fatura_tipi: 'satis' | 'alis';
  tarih: string;
  tutar: number;
  banka_id?: string;
  aciklama?: string;
  dekont_dosya?: string | null;
  dekont_dosya_adi?: string;
  created_at?: string;
}

// ==================== AY LISTESI ====================
export const AYLAR = [
  { value: 1, label: 'Ocak' },
  { value: 2, label: 'Şubat' },
  { value: 3, label: 'Mart' },
  { value: 4, label: 'Nisan' },
  { value: 5, label: 'Mayıs' },
  { value: 6, label: 'Haziran' },
  { value: 7, label: 'Temmuz' },
  { value: 8, label: 'Ağustos' },
  { value: 9, label: 'Eylül' },
  { value: 10, label: 'Ekim' },
  { value: 11, label: 'Kasım' },
  { value: 12, label: 'Aralık' },
];

// Gelir Vergisi Dilimleri (GVK m.103 — Yıl Bazlı)
export interface GelirVergisiDilimi {
  limit: number;
  oran: number;
}

export const GELIR_VERGISI_DILIMLERI_BY_YEAR: Record<number, GelirVergisiDilimi[]> = {
  2024: [
    { limit: 110000, oran: 15 },
    { limit: 230000, oran: 20 },
    { limit: 580000, oran: 27 },
    { limit: 3000000, oran: 35 },
    { limit: Infinity, oran: 40 },
  ],
  2025: [
    { limit: 158000, oran: 15 },
    { limit: 330000, oran: 20 },
    { limit: 800000, oran: 27 },
    { limit: 4300000, oran: 35 },
    { limit: Infinity, oran: 40 },
  ],
  2026: [
    { limit: 190000, oran: 15 },
    { limit: 400000, oran: 20 },
    { limit: 1000000, oran: 27 },
    { limit: 5300000, oran: 35 },
    { limit: Infinity, oran: 40 },
  ],
};

export function getGelirVergisiDilimleri(yil?: number): GelirVergisiDilimi[] {
  const targetYear = yil ?? new Date().getFullYear();
  if (GELIR_VERGISI_DILIMLERI_BY_YEAR[targetYear]) {
    return GELIR_VERGISI_DILIMLERI_BY_YEAR[targetYear];
  }
  const years = Object.keys(GELIR_VERGISI_DILIMLERI_BY_YEAR).map(Number).sort((a, b) => a - b);
  if (targetYear > years[years.length - 1]) {
    return GELIR_VERGISI_DILIMLERI_BY_YEAR[years[years.length - 1]];
  }
  return GELIR_VERGISI_DILIMLERI_BY_YEAR[years[0]];
}

// Geriye dönük uyumluluk: aktif yıl dilimleri
export const GELIR_VERGISI_DILIMLERI: GelirVergisiDilimi[] = getGelirVergisiDilimleri();

// ==================== MUTABAKAT ====================
export type MutabakatDurum = 'Bekliyor' | 'Mutabık' | 'Onaysız';

export interface Mutabakat {
  id: string;
  cariId?: string;
  donem: string;
  tip: 'CARI';
  borc: number;
  alacak: number;
  bakiye: number;
  durum: MutabakatDurum;
  token: string;
  gonderimTarihi: string;
  yanitTarihi?: string;
  aciklama?: string;
  kullaniciMuavinPath?: string;
  karsiMuavinPath?: string;
  aiAnalizSonucu?: string;
  olusturmaTarihi: string;

  // Joins (UI representation)
  cariUnvan?: string;
  cariVkn?: string;
  cariEposta?: string;
}
