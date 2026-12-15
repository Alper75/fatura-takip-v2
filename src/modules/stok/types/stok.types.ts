/**
 * @file Interface definitions for the Stock (Inventory) module.
 */

export type UrunTipi = 'STOK' | 'HIZMET';
export type MaliyetDurumu = 'KESIN' | 'TAHMINI' | 'MANUEL' | 'BELIRSIZ';
export type TahsisTipi = 'OTOMATIK_FIFO' | 'MANUEL' | 'TAHMINI' | 'BELIRSIZ';

/**
 * Represents a Product in the inventory.
 */
export interface IUrun {
  id: string;
  stokKodu: string;
  barkod?: string;
  urunAdi: string;
  urunTipi?: UrunTipi;
  birimCarpani?: number;
  kategoriId?: string | null;
  anaBirim: string; // e.g., 'Adet', 'Kg', 'Metre'
  minimumStok: number;
  maksimumStok?: number;
  lotTakibi?: boolean;
  sonKullanmaTarihli?: boolean;
  aktif: boolean;
  birimFiyat: number; // Default/Latest base cost for valuation
  aciklama?: string;
}

/**
 * Represents a Warehouse (Depo).
 */
export interface IDepo {
  id: string;
  kod: string;
  ad: string;
  adres?: string;
  varsayilan: boolean;
  aktif: boolean;
}

/**
 * Represents a Stock Movement (Entry, Exit, or Transfer).
 */
export interface IStokHareket {
  id: string;
  urunId: string;
  depoId: string;
  tip: 'GIRIS' | 'CIKIS' | 'DEVIR' | 'TRANSFER_GIRIS' | 'TRANSFER_CIKIS' | 'SAYIM_GIRIS' | 'SAYIM_CIKIS';
  miktar: number;
  birimFiyat: number;
  birimMaliyet?: number | null;
  satisBirimFiyat?: number | null;
  maliyetDurumu?: MaliyetDurumu;
  kalemRef?: string | null;
  kaynakTipi?: 'FATURA' | 'FATURASIZ' | 'MANUEL' | 'TRANSFER' | 'SAYIM' | 'DEVIR';
  bagliFaturaId?: string | null;
  tutar: number;
  tarih: string; // ISO string
  aciklama?: string;
  referans?: string; // Fatura No / İrsaliye No
  cariId?: string; // Tedarikçi veya Müşteri
  lotNo?: string;
  sonKullanmaTarihi?: string;
  transferNo?: string; // Gruplanmış transfer ID
  iptal?: boolean; // Soft delete
}

export interface IStokParti {
  girisHareketId: string;
  urunId: string;
  depoId: string;
  depoAdi?: string;
  tip: string;
  kaynakTipi: string;
  tarih: string;
  belgeNo: string;
  tedarikciAdi: string;
  bagliFaturaId?: string | null;
  ilkMiktar: number;
  kullanilanMiktar: number;
  kalanMiktar: number;
  birimMaliyet: number;
  kalanDeger: number;
  toplamPartiDegeri: number;
  maliyetDurumu: MaliyetDurumu;
}

export interface IStokLotTahsisi {
  id: string;
  cikis_hareket_id: string;
  giris_hareket_id: string | null;
  urun_id: string;
  depo_id: string;
  miktar: number;
  birim_maliyet: number;
  tutar: number;
  tahsis_tipi: TahsisTipi;
  aciklama?: string | null;
  alis_fatura_no?: string | null;
  tedarikci_adi?: string | null;
  alis_tarihi?: string | null;
}

/**
 * Represents a Stock Taking Session (Sayım Seansı).
 */
export interface IStokSayim {
  id: string;
  depoId: string;
  tarih: string;
  durum: 'TASLAK' | 'ONAYLANDI';
  aciklama?: string;
  onaylayanKullanici?: string;
}

/**
 * Represents an item in a Stock Taking Session.
 */
export interface IStokSayimKalem {
  id: string;
  sayimId: string;
  urunId: string;
  sistemMiktari: number;
  sayimMiktari: number;
  fark: number;
}

export interface IStokMevcut {
  urunId: string;
  depoId: string;
  miktar: number;
}

/**
 * Represents a Stock Category.
 */
export interface IStokKategori {
  id: string;
  ad: string;
}
