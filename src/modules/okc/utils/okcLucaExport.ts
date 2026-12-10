import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import type { OkcRecord, OkcYevmiyeSatiri } from '../types';

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;

function formatTarihTr(iso: string): string {
  if (!iso) return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return iso;
}

export interface OkcKdvAccountMap {
  alis191_1: string;
  alis191_10: string;
  alis191_20: string;
  satis391_1: string;
  satis391_10: string;
  satis391_20: string;
  yemekKartiHesap: string;
}

export const DEFAULT_OKC_KDV_MAP: OkcKdvAccountMap = {
  alis191_1: '191.01',
  alis191_10: '191.10',
  alis191_20: '191.20',
  satis391_1: '391.01',
  satis391_10: '391.10',
  satis391_20: '391.20',
  yemekKartiHesap: '108.02',
};

/**
 * Tek bir ÖKC Gider Fişi veya Z Raporu kaydından dengeli (Borç === Alacak) yevmiye satırları üretir.
 */
export function buildSingleRecordYevmiye(
  rec: OkcRecord,
  kdvMap: OkcKdvAccountMap = DEFAULT_OKC_KDV_MAP
): OkcYevmiyeSatiri[] {
  const rows: OkcYevmiyeSatiri[] = [];
  const evrakTarihi = formatTarihTr(rec.tarih);
  const evrakNo = rec.belgeTipi === 'z_raporu'
    ? (rec.zNo ? `Z-${rec.zNo}` : rec.belgeNo || 'Z-RAPOR')
    : (rec.belgeNo || 'OKC-FIS');
  const belgeTuru = rec.belgeTipi === 'z_raporu' ? 'ZR' : 'PSF';
  const baseDesc = rec.aciklama || (rec.belgeTipi === 'z_raporu'
    ? `Z Raporu ${evrakNo} - ${rec.unvan || rec.isyeriAdi || ''}`.trim()
    : `ÖKC Fişi ${evrakNo} - ${rec.unvan || ''}`.trim());

  const toplam = round2(rec.toplamTutar);
  if (toplam <= 0) return rows;

  const kdv1 = round2(rec.kdv1Tutar);
  const kdv10 = round2(rec.kdv10Tutar);
  const kdv20 = round2(rec.kdv20Tutar);
  const multiKdvSum = round2(kdv1 + kdv10 + kdv20);
  const effectiveKdv = multiKdvSum > 0 ? multiKdvSum : round2(rec.kdvTutari);
  const effectiveMatrah = round2(Math.max(0, toplam - effectiveKdv));

  if (rec.belgeTipi === 'z_raporu') {
    // ========================================================
    // Z RAPORU SATIŞ / KASA / POS YEVMİYE FİŞİ
    // BORÇ: 100.xx Kasa (Nakit) + 108.xx POS/KK + 108.02 Yemek Kartı
    // ALACAK: 600.xx Satışlar (Matrah) + 391.xx Hesaplanan KDV
    // ========================================================
    let nakit = round2(rec.nakitTutar);
    let kk = round2(rec.krediKartiTutar);
    let yemek = round2(rec.yemekKartiTutar);
    const paymentSum = round2(nakit + kk + yemek);

    // Ödeme dağılımı toplam tutarla uyuşmuyorsa farkı kasaya dengele (Borç === Alacak garantisi)
    if (paymentSum === 0) {
      nakit = toplam;
    } else if (Math.abs(paymentSum - toplam) > 0.01) {
      const diff = round2(toplam - kk - yemek);
      if (diff >= 0) {
        nakit = diff;
      } else {
        // KK/Yemek toplamdan büyük girildiyse orantısal düzeltme yerine KK'yı toplama sabitle
        nakit = 0;
        kk = round2(Math.max(0, toplam - yemek));
      }
    }

    if (nakit > 0) {
      rows.push({
        evrakTarihi,
        evrakNo,
        belgeTuru,
        hesapKodu: rec.kasaHesapKodu || '100.01',
        borc: nakit,
        alacak: 0,
        detayAciklama: `${baseDesc} (Nakit Tahsilat)`,
        kdvOrani: '0',
      });
    }
    if (kk > 0) {
      rows.push({
        evrakTarihi,
        evrakNo,
        belgeTuru,
        hesapKodu: rec.posHesapKodu || '108.01',
        borc: kk,
        alacak: 0,
        detayAciklama: `${baseDesc} (Kredi Kartı / POS)`,
        kdvOrani: '0',
      });
    }
    if (yemek > 0) {
      rows.push({
        evrakTarihi,
        evrakNo,
        belgeTuru,
        hesapKodu: kdvMap.yemekKartiHesap || '108.02',
        borc: yemek,
        alacak: 0,
        detayAciklama: `${baseDesc} (Yemek Kartı)`,
        kdvOrani: '0',
      });
    }

    // Alacak: 600 Satış Matrahı
    const satisKod = rec.giderSatisHesapKodu || '600.01';
    if (effectiveMatrah > 0) {
      rows.push({
        evrakTarihi,
        evrakNo,
        belgeTuru,
        hesapKodu: satisKod,
        borc: 0,
        alacak: effectiveMatrah,
        detayAciklama: `${baseDesc} (Satış Matrahı)`,
        kdvOrani: '0',
      });
    }

    // Alacak: 391 Hesaplanan KDV (Oran bazlı)
    if (multiKdvSum > 0) {
      if (kdv1 > 0) {
        rows.push({
          evrakTarihi, evrakNo, belgeTuru,
          hesapKodu: kdvMap.satis391_1, borc: 0, alacak: kdv1,
          detayAciklama: `${baseDesc} (%1 Hesaplanan KDV)`, kdvOrani: '1',
        });
      }
      if (kdv10 > 0) {
        rows.push({
          evrakTarihi, evrakNo, belgeTuru,
          hesapKodu: kdvMap.satis391_10, borc: 0, alacak: kdv10,
          detayAciklama: `${baseDesc} (%10 Hesaplanan KDV)`, kdvOrani: '10',
        });
      }
      if (kdv20 > 0) {
        rows.push({
          evrakTarihi, evrakNo, belgeTuru,
          hesapKodu: kdvMap.satis391_20, borc: 0, alacak: kdv20,
          detayAciklama: `${baseDesc} (%20 Hesaplanan KDV)`, kdvOrani: '20',
        });
      }
    } else if (effectiveKdv > 0) {
      rows.push({
        evrakTarihi, evrakNo, belgeTuru,
        hesapKodu: kdvMap.satis391_20, borc: 0, alacak: effectiveKdv,
        detayAciklama: `${baseDesc} (Hesaplanan KDV)`, kdvOrani: '20',
      });
    }
  } else {
    // ========================================================
    // ÖKC PERAKENDE GİDER FİŞİ YEVMİYE FİŞİ
    // BORÇ: 770.xx Gider (Matrah) + 191.xx İndirilecek KDV
    // ALACAK: 100.01 Kasa / 309.01 KK / 331.01 Ortak
    // ========================================================
    const giderKod = rec.giderSatisHesapKodu || '770.01';
    if (effectiveMatrah > 0) {
      rows.push({
        evrakTarihi,
        evrakNo,
        belgeTuru,
        hesapKodu: giderKod,
        borc: effectiveMatrah,
        alacak: 0,
        detayAciklama: `${baseDesc} (Gider Matrahı)`,
        kdvOrani: '0',
      });
    }

    if (multiKdvSum > 0) {
      if (kdv1 > 0) {
        rows.push({
          evrakTarihi, evrakNo, belgeTuru,
          hesapKodu: kdvMap.alis191_1, borc: kdv1, alacak: 0,
          detayAciklama: `${baseDesc} (%1 İndirilecek KDV)`, kdvOrani: '1',
        });
      }
      if (kdv10 > 0) {
        rows.push({
          evrakTarihi, evrakNo, belgeTuru,
          hesapKodu: kdvMap.alis191_10, borc: kdv10, alacak: 0,
          detayAciklama: `${baseDesc} (%10 İndirilecek KDV)`, kdvOrani: '10',
        });
      }
      if (kdv20 > 0) {
        rows.push({
          evrakTarihi, evrakNo, belgeTuru,
          hesapKodu: kdvMap.alis191_20, borc: kdv20, alacak: 0,
          detayAciklama: `${baseDesc} (%20 İndirilecek KDV)`, kdvOrani: '20',
        });
      }
    } else if (effectiveKdv > 0) {
      rows.push({
        evrakTarihi, evrakNo, belgeTuru,
        hesapKodu: kdvMap.alis191_20, borc: effectiveKdv, alacak: 0,
        detayAciklama: `${baseDesc} (İndirilecek KDV)`, kdvOrani: '20',
      });
    }

    const karsiKod = rec.karsiHesapKodu || (rec.odemeYontemi === 'KREDI_KARTI' ? '309.01' : '100.01');
    rows.push({
      evrakTarihi,
      evrakNo,
      belgeTuru,
      hesapKodu: karsiKod,
      borc: 0,
      alacak: toplam,
      detayAciklama: baseDesc,
      kdvOrani: '0',
    });
  }

  return rows;
}

/**
 * Seçilen kayıtları 'ayri_fis' (Her belge ayrı satırlar) veya 'tek_fis' (Hesap kodu bazında icmal tek fiş) olarak üretir.
 */
export function buildBatchOkcYevmiye(
  records: OkcRecord[],
  mode: 'ayri_fis' | 'tek_fis' = 'ayri_fis',
  kdvMap: OkcKdvAccountMap = DEFAULT_OKC_KDV_MAP
): OkcYevmiyeSatiri[] {
  const allRows = records.flatMap((r) => buildSingleRecordYevmiye(r, kdvMap));
  if (mode === 'ayri_fis') return allRows;

  // Tek Fiş İcmal: Aynı hesap kodunu Borç ve Alacak yönünde topla
  const grouped = new Map<string, OkcYevmiyeSatiri>();
  const lastDate = records[0]?.tarih ? formatTarihTr(records[0].tarih) : formatTarihTr(new Date().toISOString().split('T')[0]);
  const isAllZ = records.every((r) => r.belgeTipi === 'z_raporu');

  for (const row of allRows) {
    const side = row.borc > 0 ? 'B' : 'A';
    const key = `${row.hesapKodu}__${side}__${row.kdvOrani}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.borc = round2(existing.borc + row.borc);
      existing.alacak = round2(existing.alacak + row.alacak);
    } else {
      grouped.set(key, {
        evrakTarihi: lastDate,
        evrakNo: isAllZ ? 'Z-ICMAL' : 'OKC-ICMAL',
        belgeTuru: isAllZ ? 'ZR' : 'PSF',
        hesapKodu: row.hesapKodu,
        borc: row.borc,
        alacak: row.alacak,
        detayAciklama: `${records.length} Adet ${isAllZ ? 'Z Raporu' : 'ÖKC Belgesi'} İcmali (${row.hesapKodu})`,
        kdvOrani: row.kdvOrani,
      });
    }
  }

  return Array.from(grouped.values());
}

/**
 * Luca Mahsup Excel (.xlsx) indirir.
 */
export function exportOkcToLucaExcel(
  records: OkcRecord[],
  mode: 'ayri_fis' | 'tek_fis' = 'ayri_fis',
  kdvMap: OkcKdvAccountMap = DEFAULT_OKC_KDV_MAP
): { rowCount: number; totalBorc: number; totalAlacak: number } {
  const rows = buildBatchOkcYevmiye(records, mode, kdvMap);
  const sheetData = rows.map((r) => ({
    'Evrak Tarihi': r.evrakTarihi,
    'Evrak No': r.evrakNo,
    'Belge Türü': r.belgeTuru,
    'Hesap Kodu': r.hesapKodu,
    'Borç': r.borc,
    'Alacak': r.alacak,
    'Detay Açıklama': r.detayAciklama,
    'KDV Oranı': r.kdvOrani,
  }));

  const ws = XLSX.utils.json_to_sheet(sheetData);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'OKC_Z_Luca_Mahsup');
  const today = new Date().toISOString().split('T')[0];
  const suffix = mode === 'tek_fis' ? 'TekFis_Icmal' : 'AyriFis';
  XLSX.writeFile(wb, `OKC_Z_Raporu_Luca_${suffix}_${today}.xlsx`);

  const totalBorc = round2(rows.reduce((s, r) => s + r.borc, 0));
  const totalAlacak = round2(rows.reduce((s, r) => s + r.alacak, 0));
  return { rowCount: rows.length, totalBorc, totalAlacak };
}

async function fetchImageAsDataUrl(url: string): Promise<string | null> {
  if (!url) return null;
  if (url.startsWith('data:')) return url;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

/**
 * Seçilen tüm fiş/Z raporlarını özet icmal tablosu + görselleriyle Tek PDF arşiv olarak indirir.
 */
export async function exportOkcToSinglePdf(records: OkcRecord[]): Promise<void> {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const trSafe = (s: string) =>
    String(s || '')
      .replace(/ğ/g, 'g').replace(/Ğ/g, 'G')
      .replace(/ü/g, 'u').replace(/Ü/g, 'U')
      .replace(/ş/g, 's').replace(/Ş/g, 'S')
      .replace(/ı/g, 'i').replace(/İ/g, 'I')
      .replace(/ö/g, 'o').replace(/Ö/g, 'O')
      .replace(/ç/g, 'c').replace(/Ç/g, 'C');

  // Kapak / İcmal Tablosu
  doc.setFontSize(15);
  doc.text(trSafe('OKC Fis & Z Raporu Donem Arsivi'), 14, 18);
  doc.setFontSize(9);
  doc.text(
    trSafe(`Olusturma Tarihi: ${new Date().toLocaleDateString('tr-TR')} | Toplam Belge: ${records.length}`),
    14,
    24
  );

  const totalMatrah = round2(records.reduce((s, r) => s + (r.matrah || 0), 0));
  const totalKdv = round2(records.reduce((s, r) => s + (r.kdvTutari || 0), 0));
  const totalGenel = round2(records.reduce((s, r) => s + (r.toplamTutar || 0), 0));

  autoTable(doc, {
    startY: 29,
    head: [['Tarih', 'Tur', 'Belge/Z No', 'Isyeri / Unvan', 'Matrah', 'KDV', 'Toplam']],
    body: [
      ...records.map((r) => [
        formatTarihTr(r.tarih),
        r.belgeTipi === 'z_raporu' ? 'Z Raporu' : 'OKC Fis',
        trSafe(r.belgeTipi === 'z_raporu' ? (r.zNo || r.belgeNo || '-') : (r.belgeNo || '-')),
        trSafe((r.unvan || r.isyeriAdi || '-').slice(0, 28)),
        r.matrah.toFixed(2),
        r.kdvTutari.toFixed(2),
        r.toplamTutar.toFixed(2),
      ]),
      ['', '', '', 'GENEL TOPLAM', totalMatrah.toFixed(2), totalKdv.toFixed(2), totalGenel.toFixed(2)],
    ],
    styles: { fontSize: 8 },
    headStyles: { fillColor: [51, 65, 85] },
  });

  // Her belgenin görselini 2'li grid halinde sayfalara ekle
  let slot = 0;
  for (const r of records) {
    const src = r.imageDataUrl || r.dosyaYolu;
    const dataUrl = await fetchImageAsDataUrl(src);
    if (!dataUrl || !dataUrl.startsWith('data:image/')) continue;

    if (slot % 2 === 0) {
      doc.addPage();
    }
    const isLeft = slot % 2 === 0;
    const x = isLeft ? 10 : 108;
    const y = 24;

    doc.setFontSize(9);
    doc.text(
      trSafe(`${formatTarihTr(r.tarih)} | ${r.belgeTipi === 'z_raporu' ? 'Z:' + (r.zNo || '-') : 'Fis:' + (r.belgeNo || '-')} | ${r.toplamTutar.toFixed(2)} TL`),
      x,
      16
    );
    doc.setFontSize(8);
    doc.text(trSafe((r.unvan || r.dosyaAdi || '').slice(0, 38)), x, 21);

    try {
      const fmt = dataUrl.includes('image/png') ? 'PNG' : 'JPEG';
      doc.addImage(dataUrl, fmt, x, y, 90, 240, undefined, 'FAST');
    } catch {
      // Görsel formatı desteklenmiyorsa atla
    }
    slot++;
  }

  const today = new Date().toISOString().split('T')[0];
  doc.save(`OKC_Z_Raporu_Arsiv_${today}.pdf`);
}
