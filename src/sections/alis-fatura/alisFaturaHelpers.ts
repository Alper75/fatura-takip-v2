import type { AlisFatura, AlisFaturaFormData } from '@/types';

export const KDV_ORANLARI = ['0', '1', '8', '10', '18', '20'];
export const TEVKIFAT_ORANLARI = ['0', '2/10', '3/10', '4/10', '5/10', '7/10', '9/10', '10/10'];

export const INITIAL_FORM: AlisFaturaFormData = {
  faturaNo: '',
  faturaTarihi: new Date().toISOString().split('T')[0],
  vadeTarihi: '',
  tedarikciAdi: '',
  tedarikciVkn: '',
  malHizmetAdi: '',
  toplamTutar: '',
  kdvOrani: '20',
  tevkifatOrani: '0',
  stopajOrani: '0',
  oivTutari: '0',
  aciklama: ''
};

export type FormEntry = {
  id: number;
  data: AlisFaturaFormData;
  tutarTuru: 'dahil' | 'haric';
  errors: Partial<Record<keyof AlisFaturaFormData, string>>;
  aiError?: string;
};

export type UploadedFile = {
  base64: string;
  mimeType: string;
  name: string;
  status?: 'pending' | 'scanning' | 'success' | 'error';
  errorMessage?: string;
};

export interface ScanProgress {
  current: number;
  total: number;
  remaining: number;
  percent: number;
  currentFileName?: string;
  currentFile?: string;
  isWaitingQuota?: boolean;
  quotaWaitSeconds?: number;
}

export interface SaveProgress {
  current: number;
  total: number;
  remaining: number;
  percent: number;
  currentInvoice: string;
}

export interface LucaAccountOption {
  kod: string;
  ad: string;
  tur?: string;
}

export interface DuplicateMatch {
  type: 'existing' | 'batch';
  reason: string;
  invoice: AlisFatura;
}

export const compressImageIfNeeded = async (file: File): Promise<{ base64: string; mimeType: string }> => {
  if (file.type === 'application/pdf') {
    const b64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => resolve(e.target?.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    return { base64: b64, mimeType: file.type };
  }

  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (event) => {
      const img = new Image();
      img.onload = () => {
        const maxDim = 1600;
        let width = img.width;
        let height = img.height;

        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, width, height);
          const compressedB64 = canvas.toDataURL('image/jpeg', 0.85);
          resolve({ base64: compressedB64, mimeType: 'image/jpeg' });
        } else {
          resolve({ base64: event.target?.result as string, mimeType: file.type });
        }
      };
      img.onerror = () => {
        resolve({ base64: event.target?.result as string, mimeType: file.type });
      };
      img.src = event.target?.result as string;
    };
    reader.readAsDataURL(file);
  });
};

export const formatCurrency = (value: number) =>
  new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY' }).format(value);

export const getHesaplanan = (f: FormEntry) => {
  if (f.data.mahsupSatirlari && f.data.mahsupSatirlari.length > 0) {
    let tMatrah = 0;
    let tKdv = 0;
    let tOiv = parseFloat(f.data.oivTutari || '0') || 0;
    f.data.mahsupSatirlari.forEach(s => {
      tMatrah += s.matrah || 0;
      tKdv += s.kdvTutari || 0;
      if (s.oivTutari) tOiv += s.oivTutari;
    });
    const finalTotal = parseFloat(f.data.toplamTutar) || (tMatrah + tKdv + tOiv);
    return {
      matrah: tMatrah,
      kdvTutari: tKdv,
      oivTutari: tOiv,
      tevkifatTutari: 0,
      stopajTutari: 0,
      toplamNet: finalTotal
    };
  }
  const tutar = parseFloat(f.data.toplamTutar) || 0;
  const oivTutari = parseFloat(f.data.oivTutari || '0') || 0;
  const k1 = Number(f.data.kdv1) || 0;
  const k10 = Number(f.data.kdv10) || 0;
  const k20 = Number(f.data.kdv20) || 0;
  const multiBucketCount = [k1 > 0.009, k10 > 0.009, k20 > 0.009].filter(Boolean).length;

  const tevParts = (f.data.tevkifatOrani || '0').split('/');
  const tevRate = tevParts.length === 2 && Number(tevParts[1]) > 0 ? Number(tevParts[0]) / Number(tevParts[1]) : 0;
  const stopajRate = (parseFloat(f.data.stopajOrani || '0') || 0) / 100;

  let matrah: number;
  let kdvTutari: number;
  if (multiBucketCount > 1 && tutar > 0) {
    kdvTutari = Math.round((k1 + k10 + k20) * 100) / 100;
    matrah = f.tutarTuru === 'dahil'
      ? Math.max(0, Math.round((tutar - oivTutari - kdvTutari) * 100) / 100)
      : tutar;
  } else {
    const kdvOran = f.data.kdvOrani !== undefined && f.data.kdvOrani !== '' ? parseFloat(f.data.kdvOrani) : 20;
    const safeOran = Number.isFinite(kdvOran) ? kdvOran : 0;
    const kdvRate = safeOran / 100;
    const tutarForTax = Math.max(0, tutar - (f.tutarTuru === 'dahil' ? oivTutari : 0));
    if (f.tutarTuru === 'dahil') {
      // Net Ödenecek (KDV Dahil) ters çözüm: Net = Matrah * (1 + KDV - Stopaj - KDV * Tevkifat)
      const effectiveMultiplier = 1 + kdvRate - stopajRate - (kdvRate * tevRate);
      matrah = effectiveMultiplier > 0 ? tutarForTax / effectiveMultiplier : tutarForTax;
    } else {
      matrah = tutarForTax;
    }
    kdvTutari = matrah * kdvRate;
  }

  const tevkifatTutari = kdvTutari * tevRate;
  const stopajTutari = matrah * stopajRate;
  const toplamNet = f.tutarTuru === 'dahil'
    ? tutar
    : (matrah + kdvTutari + oivTutari - tevkifatTutari - stopajTutari);
  return { matrah, kdvTutari, oivTutari, tevkifatTutari, stopajTutari, toplamNet };
};

export const consolidateInvoicesByKdv = (items: any[]): any[] => {
  if (!Array.isArray(items) || items.length === 0) return [];

  const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
  const groups: { [key: string]: any } = {};

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    if (!item) continue;
    let rawKdv = String(item.kdv_orani ?? item.kdvOrani ?? item.kdv ?? '20').replace(/[^0-9]/g, '');
    if (rawKdv === '') rawKdv = '20';
    if (rawKdv === '8') rawKdv = '10';
    if (rawKdv === '18') rawKdv = '20';
    if (!['1', '10', '20', '0'].includes(rawKdv)) {
      rawKdv = '20';
    }
    const faturaNo = String(item.faturaNo || item.fatura_no || item.belgeNo || item.belge_no || '').trim().toLowerCase();
    const vendor = String(item.tedarikciVkn || item.tedarikci_vkn || item.tedarikciAdi || item.tedarikci_adi || '').trim().toLowerCase();
    const date = String(item.faturaTarihi || item.fatura_tarihi || item.tarih || '').trim();

    const receiptKey = faturaNo
      ? `no:${faturaNo}`
      : (vendor || date ? `v:${vendor}_d:${date}` : `idx:${idx}`);
    const groupKey = `${receiptKey}_kdv:${rawKdv}`;

    const numTutar = parseFloat(String(item.tutar || item.toplam_tutar || item.toplamTutar || item.amount || item.total || '0').replace(',', '.')) || 0;
    const itemName = String(item.malHizmetAdi || item.mal_hizmet_adi || item.urun_adi || item.urunAdi || item.aciklama || item.description || '').trim();

    if (!groups[groupKey]) {
      groups[groupKey] = {
        ...item,
        _receiptKey: receiptKey,
        kdv_orani: rawKdv,
        kdvOrani: rawKdv,
        _numericTotal: numTutar,
        _itemNames: itemName ? [itemName] : []
      };
    } else {
      groups[groupKey]._numericTotal += numTutar;
      if (itemName && !groups[groupKey]._itemNames.includes(itemName)) {
        groups[groupKey]._itemNames.push(itemName);
      }
      if (!groups[groupKey].plate && (item.plate || item.plaka || item.vehicle_plate)) {
        groups[groupKey].plate = item.plate || item.plaka || item.vehicle_plate;
      }
      if (!groups[groupKey].kredi_karti_son4 && item.kredi_karti_son4) {
        groups[groupKey].kredi_karti_son4 = item.kredi_karti_son4;
      }
      if (!groups[groupKey].muhasebe_kodu && (item.muhasebe_kodu || item.muhasebeKodu)) {
        groups[groupKey].muhasebe_kodu = item.muhasebe_kodu || item.muhasebeKodu;
      }
    }
  }

  // ==================== ÇOKLU KDV VE TOPKDV OTOMATİK DÜZELTME + TEK KAYIT BİRLEŞTİRME ====================
  const receiptGroups: { [key: string]: any[] } = {};
  for (const g of Object.values(groups)) {
    const rKey = g._receiptKey || 'default';
    if (!receiptGroups[rKey]) receiptGroups[rKey] = [];
    receiptGroups[rKey].push(g);
  }

  const consolidatedReceipts: any[] = [];

  for (const rKey of Object.keys(receiptGroups)) {
    const subItems = receiptGroups[rKey];

    if (subItems.length > 1) {
      let genelToplam = 0;
      let topKdv = 0;
      for (const it of subItems) {
        const gt = parseFloat(String(it.genel_toplam || it.genelToplam || it.grandTotal || it.toplamTutarGenel || '0').replace(',', '.')) || 0;
        if (gt > genelToplam) genelToplam = gt;

        const tk = parseFloat(String(it.toplam_kdv || it.topkdv || it.toplamKdv || it.kdv_toplam || '0').replace(',', '.')) || 0;
        if (tk > topKdv) topKdv = tk;
      }

      const item20 = subItems.find(x => x.kdv_orani === '20');
      const otherItems = subItems.filter(x => x.kdv_orani !== '20');
      const sumOtherTutars = otherItems.reduce((acc, x) => acc + (x._numericTotal || 0), 0);

      if (item20 && otherItems.length > 0) {
        const currentTutar20 = item20._numericTotal || 0;
        const totalOfAllSubgroups = sumOtherTutars + currentTutar20;
        const isAssignedTopKdvDirectly = topKdv > 0 && Math.abs(currentTutar20 - topKdv) <= 0.5;
        const isSumMismatch = genelToplam > 0 && Math.abs(totalOfAllSubgroups - genelToplam) > 0.5 && totalOfAllSubgroups < genelToplam;

        if (genelToplam > 0 && (isAssignedTopKdvDirectly || isSumMismatch)) {
          const correctedTutar20 = Math.max(0, genelToplam - sumOtherTutars);
          if (correctedTutar20 > 0) {
            console.log(`[Multi-KDV AutoFix] %20 grubuna TOPKDV atanması düzeltildi: ${currentTutar20} TL -> ${correctedTutar20.toFixed(2)} TL (Genel Toplam: ${genelToplam} TL)`);
            item20._numericTotal = round2(correctedTutar20);
          }
        } else if (topKdv > 0 && isAssignedTopKdvDirectly) {
          let otherKdvSum = 0;
          for (const oi of otherItems) {
            const parsedRate = parseFloat(oi.kdv_orani);
            const rate = Number.isFinite(parsedRate) ? parsedRate : 10;
            const mat = oi._numericTotal / (1 + rate / 100);
            otherKdvSum += (oi._numericTotal - mat);
          }
          const realKdv20 = Math.max(0, topKdv - otherKdvSum);
          const realTutar20 = round2(realKdv20 * 6);
          if (realTutar20 > 0) {
            console.log(`[Multi-KDV AutoFix] TOPKDV üzerinden %20 tutarı türetildi: ${currentTutar20} TL -> ${realTutar20.toFixed(2)} TL (Gerçek %20 KDV: ${realKdv20.toFixed(2)} TL)`);
            item20._numericTotal = realTutar20;
          }
        }
      }
    }

    // Tek Fiş / Fatura = Tek Kayıt (kdv1, kdv10, kdv20 alanlarında ayrı tutulur)
    const base = { ...subItems[0] };
    let totalGross = 0;
    let kdv1 = 0;
    let kdv10 = 0;
    let kdv20 = 0;
    let maxSubGross = -1;
    let dominantRate = base.kdv_orani || '20';
    const allNames: string[] = [];
    const activeRates: string[] = [];
    const kdvBreakdown: Array<{ oran: number; matrah: number; kdv: number; toplam: number }> = [];

    for (const sub of subItems) {
      const rateNum = parseFloat(sub.kdv_orani);
      const rate = Number.isFinite(rateNum) ? rateNum : 20;
      const tutarTur = String(sub.tutar_tur || sub.tutarTuru || 'dahil').toLowerCase();
      const rawVal = round2(sub._numericTotal || 0);
      const subMatrah = tutarTur === 'haric' ? rawVal : round2(rawVal / (1 + rate / 100));
      const subKdv = tutarTur === 'haric' ? round2(subMatrah * (rate / 100)) : round2(rawVal - subMatrah);
      const subGross = tutarTur === 'haric' ? round2(subMatrah + subKdv) : rawVal;

      totalGross = round2(totalGross + subGross);
      if (rate === 1) kdv1 = round2(kdv1 + subKdv);
      else if (rate === 10) kdv10 = round2(kdv10 + subKdv);
      else if (rate === 20) kdv20 = round2(kdv20 + subKdv);

      if (subGross > maxSubGross) {
        maxSubGross = subGross;
        dominantRate = String(rate);
      }
      if (!activeRates.includes(`%${rate}`)) activeRates.push(`%${rate}`);
      kdvBreakdown.push({ oran: rate, matrah: subMatrah, kdv: subKdv, toplam: subGross });

      for (const nm of (sub._itemNames || [])) {
        if (nm && !allNames.includes(nm)) allNames.push(nm);
      }
      if (!base.plate && (sub.plate || sub.plaka || sub.vehicle_plate)) {
        base.plate = sub.plate || sub.plaka || sub.vehicle_plate;
      }
      if (!base.kredi_karti_son4 && sub.kredi_karti_son4) {
        base.kredi_karti_son4 = sub.kredi_karti_son4;
      }
      if (!base.muhasebe_kodu && (sub.muhasebe_kodu || itemFallbackMuhasebe(sub))) {
        base.muhasebe_kodu = sub.muhasebe_kodu || sub.muhasebeKodu;
      }
    }

    const oivVal = round2(parseFloat(String(base.oiv_tutari || base.oivTutari || base.ozel_iletisim_vergisi || '0').replace(',', '.')) || 0);
    const totalKdv = round2(kdv1 + kdv10 + kdv20);
    const totalMatrah = Math.max(0, round2(totalGross - oivVal - totalKdv));

    base.tutar = totalGross.toFixed(2);
    base.toplamTutar = base.tutar;
    base.toplam_tutar = base.tutar;
    base.tutar_tur = 'dahil';
    base.tutarTuru = 'dahil';
    base.kdv_orani = dominantRate;
    base.kdvOrani = dominantRate;
    base.matrah = totalMatrah;
    base.kdvTutari = totalKdv;
    base.kdv1 = kdv1;
    base.kdv10 = kdv10;
    base.kdv20 = kdv20;
    base.vergi_detay_json = subItems.length > 1 ? JSON.stringify({ multiKdv: kdvBreakdown }) : null;

    if (allNames.length === 1) {
      base.malHizmetAdi = subItems.length > 1 ? `${allNames[0]} (${activeRates.join('+')} KDV)` : allNames[0];
    } else if (allNames.length > 1) {
      const joined = allNames.slice(0, 3).join(', ');
      base.malHizmetAdi = `${joined}${allNames.length > 3 ? ' vb.' : ''}${subItems.length > 1 ? ` (${activeRates.join('+')} KDV)` : ''}`;
    }
    if (base.malHizmetAdi) {
      base.urun_adi = base.malHizmetAdi;
      base.urunAdi = base.malHizmetAdi;
    }

    delete base._receiptKey;
    delete base._numericTotal;
    delete base._itemNames;
    consolidatedReceipts.push(base);
  }

  return consolidatedReceipts;
};

const itemFallbackMuhasebe = (sub: any) => sub?.muhasebeKodu;
