import { useState, useCallback } from 'react';
import { apiFetch } from '@/lib/api';
import type {
  SatisFatura,
  SatisFaturaFormData,
  AlisFatura,
  AlisFaturaFormData,
  CariHareket,
  OdemeDurumu,
  VergiRaporu,
} from '@/types';
import { AYLAR, getGelirVergisiDilimleri } from '@/types';

interface UseFaturalarDeps {
  isAuthenticated: boolean;
  setCariHareketler: React.Dispatch<React.SetStateAction<CariHareket[]>>;
}

export function useFaturalar({
  isAuthenticated,
  setCariHareketler,
}: UseFaturalarDeps) {
  const [satisFaturalari, setSatisFaturalari] = useState<SatisFatura[]>([]);
  const [alisFaturalari, setAlisFaturalari] = useState<AlisFatura[]>([]);

  // ==================== HESAPLAMA YARDIMCILARI ====================
  const parseTevkifat = (oran?: string) => {
    if (!oran || oran === '0' || !oran.includes('/')) return 0;
    const [pay, payda] = oran.split('/').map(Number);
    return payda > 0 ? (pay / payda) : 0;
  };

  const calculateFaturaHesaplamalari = (tutar: number, kdvStr: string, tevStr?: string, stopajStr?: string, tutarTuru: 'dahil' | 'haric' = 'dahil', oivTutari: number = 0) => {
    const parsedKdv = parseFloat(kdvStr);
    const kdvOrani = Number.isFinite(parsedKdv) ? parsedKdv / 100 : 0;
    const parsedStopaj = parseFloat(stopajStr || '0');
    const stopajOrani = Number.isFinite(parsedStopaj) ? parsedStopaj / 100 : 0;
    const tevkifatCarpani = parseTevkifat(tevStr);
    const safeOiv = Number.isFinite(oivTutari) ? oivTutari : 0;
    const safeTutar = Number.isFinite(tutar) ? tutar : 0;
    const tutarForTax = tutarTuru === 'dahil' ? Math.max(0, safeTutar - safeOiv) : safeTutar;

    let matrah = 0;
    if (tutarTuru === 'haric') {
      // Tutar zaten matrah (KDV hariç)
      matrah = tutarForTax;
    } else {
      // Tutar KDV dahil net ödenecek tutar
      // Formül: Net = Matrah + (Matrah * KDV) + OIV - (Matrah * Stopaj) - (Matrah * KDV * Tevkifat)
      // Matrah = (Net - OIV) / (1 + KDV - Stopaj - (KDV * Tevkifat))
      const carpan = 1 + kdvOrani - stopajOrani - (kdvOrani * tevkifatCarpani);
      matrah = carpan > 0 ? tutarForTax / carpan : 0;
    }

    const kdvTutari = matrah * kdvOrani || 0;
    const stopajTutari = matrah * stopajOrani || 0;
    const tevkifatTutari = kdvTutari * tevkifatCarpani || 0;
    const toplamNet = matrah + kdvTutari + safeOiv - stopajTutari - tevkifatTutari;

    return {
      matrah: Math.round(matrah * 100) / 100,
      kdvTutari: Math.round(kdvTutari * 100) / 100,
      stopajTutari: Math.round(stopajTutari * 100) / 100,
      tevkifatTutari: Math.round(tevkifatTutari * 100) / 100,
      toplamNet: Math.round(toplamNet * 100) / 100
    };
  };

  // ==================== SATIŞ FATURA HESAPLAMA ====================
  const calculateSatisFatura = (formData: SatisFaturaFormData) => {
    const tutar = parseFloat(formData.alinanUcret) || 0;
    const tutarTuru = (formData as any).tutarTuru || 'dahil';
    return calculateFaturaHesaplamalari(tutar, formData.kdvOrani, formData.tevkifatOrani, formData.stopajOrani, tutarTuru);
  };

  // ==================== SATIŞ FATURA CRUD ====================
  const addSatisFatura = useCallback(async (formData: SatisFaturaFormData) => {
    // Drawer'dan gelen pre-calculated değerleri öncelikle kullan
    const pre = formData as any;
    const hesaplanan = (pre.matrah !== undefined && pre.matrah !== null && pre.matrah > 0)
      ? { matrah: pre.matrah, kdvTutari: pre.kdvTutari, tevkifatTutari: pre.tevkifatTutari, stopajTutari: pre.stopajTutari }
      : calculateSatisFatura(formData);

    // alinanUcret = net ödenecek tutar (toplamNet)
    const alinanUcretFinal = pre.alinanUcretNet > 0 ? pre.alinanUcretNet : hesaplanan.matrah + hesaplanan.kdvTutari - (hesaplanan.stopajTutari || 0) - (hesaplanan.tevkifatTutari || 0);

    const yeniFatura: SatisFatura = {
      id: pre.id || ('s' + Date.now().toString() + Math.random().toString(36).substr(2, 5)),
      faturaNo: formData.faturaNo,
      tcVkn: formData.tcVkn, ad: formData.ad, soyad: formData.soyad, adres: formData.adres,
      kdvOrani: parseFloat(formData.kdvOrani) || 0,
      alinanUcret: Math.round(alinanUcretFinal * 100) / 100,
      matrah: hesaplanan.matrah || 0, kdvTutari: hesaplanan.kdvTutari || 0,
      tevkifatOrani: formData.tevkifatOrani || '0', tevkifatTutari: hesaplanan.tevkifatTutari || 0,
      tevkifatKodu: formData.tevkifatKodu || '',
      stopajOrani: formData.stopajOrani || '0', stopajTutari: hesaplanan.stopajTutari || 0,
      stopajKodu: formData.stopajKodu || '',
      muhasebeKodu: formData.muhasebeKodu || pre.muhasebeKodu || '',
      pdfDosya: formData.dosyaBase64 || null, pdfDosyaAdi: formData.dosyaAdi || undefined,
      faturaTarihi: formData.faturaTarihi, cariId: formData.cariId,
      vadeTarihi: formData.vadeTarihi || null, odemeTarihi: null,
      odemeDurumu: 'odenmedi', odemeDekontu: null,
      olusturmaTarihi: new Date().toISOString().split('T')[0],
      aciklama: formData.aciklama || '',
      stokKalemleri: pre.stokKalemleri || [],
      gibUuid: pre.gibUuid || undefined
    };
    setSatisFaturalari(prev => [yeniFatura, ...prev]);

    // Fatura ve varsa PDF dosyasını tek seferde POST ile kaydet (backend diske yazıp URL'yi DB'ye koyar)
    try {
      const bodyToSend = {
        ...yeniFatura,
        faturaTipi: pre.faturaTipi || 'SATIS',
        iadeEdilenFaturaId: pre.iadeEdilenFaturaId || null,
        paraBirimi: pre.paraBirimi || 'TRY',
        dovizKuru: Number(pre.dovizKuru) || 1,
        stokKalemleri: pre.stokKalemleri || [],
        urunId: formData.urunId,
        depoId: formData.depoId
      };
      const res = await apiFetch('/api/satis-faturalari', { method: 'POST', body: JSON.stringify(bodyToSend) });
      if (!res || res.success === false) {
        throw new Error(res?.message || 'Satış faturası kaydedilemedi');
      }
      if (formData.cariId) {
        const yeniHareket: CariHareket = {
          id: res.cariHareketId || ('ch' + Date.now().toString() + Math.random().toString(36).substr(2, 5)),
          cariId: formData.cariId, tarih: formData.faturaTarihi, islemTuru: 'satis_faturasi',
          tutar: yeniFatura.alinanUcret,
          aciklama: `Satış Faturası (${formData.ad || ''} ${formData.soyad || ''})`.trim(),
          bagliFaturaId: yeniFatura.id, olusturmaTarihi: new Date().toISOString().split('T')[0], dekontDosya: null
        };
        setCariHareketler(prev => [yeniHareket, ...prev]);
      }
    } catch (e) {
      console.error('Satış fatura eklenemedi:', e);
      setSatisFaturalari(prev => prev.filter(f => f.id !== yeniFatura.id));
      throw e;
    }

    return yeniFatura.id;
  }, []);

  const updateSatisFatura = useCallback(async (id: string, formData: SatisFaturaFormData) => {
    const pre = formData as any;
    const hesaplanan = (pre.matrah !== undefined && pre.matrah !== null && pre.matrah > 0)
      ? {
        matrah: pre.matrah,
        kdvTutari: pre.kdvTutari,
        tevkifatTutari: pre.tevkifatTutari || 0,
        stopajTutari: pre.stopajTutari || 0,
        toplamNet: pre.alinanUcretNet > 0
          ? pre.alinanUcretNet
          : (pre.matrah + (pre.kdvTutari || 0) - (pre.tevkifatTutari || 0) - (pre.stopajTutari || 0))
      }
      : calculateSatisFatura(formData);
    const finalAlinanUcret = pre.alinanUcretNet > 0
      ? pre.alinanUcretNet
      : (hesaplanan.toplamNet > 0 ? hesaplanan.toplamNet : (parseFloat(formData.alinanUcret) || 0));
    const roundedAlinan = Math.round(finalAlinanUcret * 100) / 100;

    setSatisFaturalari(prev => prev.map(f => f.id === id ? {
      ...f,
      faturaNo: formData.faturaNo,
      tcVkn: formData.tcVkn, ad: formData.ad, soyad: formData.soyad, adres: formData.adres,
      kdvOrani: formData.kdvOrani !== undefined && formData.kdvOrani !== '' ? parseFloat(formData.kdvOrani) : 0,
      alinanUcret: roundedAlinan,
      matrah: hesaplanan.matrah || 0, kdvTutari: hesaplanan.kdvTutari || 0,
      tevkifatOrani: formData.tevkifatOrani || '0', tevkifatTutari: hesaplanan.tevkifatTutari || 0,
      tevkifatKodu: formData.tevkifatKodu || '',
      stopajOrani: formData.stopajOrani || '0', stopajTutari: hesaplanan.stopajTutari || 0,
      stopajKodu: formData.stopajKodu || '',
      muhasebeKodu: formData.muhasebeKodu || '',
      faturaTarihi: formData.faturaTarihi, cariId: formData.cariId,
      vadeTarihi: formData.vadeTarihi || null,
      aciklama: formData.aciklama,
      stokKalemleri: pre.stokKalemleri || f.stokKalemleri
    } : f));

    // Ön yüz cari hareket listesini de anlık senkronize et (sunucu da cari_hareketler tablosunu güncelliyor)
    setCariHareketler(prev => prev.map(h =>
      (h.bagliFaturaId === id && (h.islemTuru === 'satis_faturasi' || h.islemTuru === 'satis_iade'))
        ? { ...h, cariId: formData.cariId || h.cariId, tarih: formData.faturaTarihi || h.tarih, tutar: roundedAlinan }
        : h
    ));

    try {
      const res = await apiFetch(`/api/satis-faturalari/${id}`, {
        method: 'PUT',
        body: JSON.stringify({
          faturaNo: formData.faturaNo,
          tcVkn: formData.tcVkn, ad: formData.ad, soyad: formData.soyad, adres: formData.adres,
          kdvOrani: formData.kdvOrani !== undefined && formData.kdvOrani !== '' ? parseFloat(formData.kdvOrani) : 0,
          alinanUcret: roundedAlinan,
          matrah: hesaplanan.matrah, kdvTutari: hesaplanan.kdvTutari,
          tevkifatOrani: formData.tevkifatOrani, tevkifatTutari: hesaplanan.tevkifatTutari,
          tevkifatKodu: formData.tevkifatKodu,
          stopajOrani: formData.stopajOrani, stopajTutari: hesaplanan.stopajTutari,
          stopajKodu: formData.stopajKodu,
          muhasebeKodu: formData.muhasebeKodu,
          faturaTarihi: formData.faturaTarihi, cariId: formData.cariId || null,
          vadeTarihi: formData.vadeTarihi, aciklama: formData.aciklama,
          faturaTipi: pre.faturaTipi || undefined,
          iadeEdilenFaturaId: pre.iadeEdilenFaturaId !== undefined ? pre.iadeEdilenFaturaId : undefined,
          paraBirimi: pre.paraBirimi || undefined,
          dovizKuru: pre.dovizKuru || undefined,
          stokKalemleri: pre.stokKalemleri || [],
          urunId: formData.urunId,
          depoId: formData.depoId
        })
      });
      if (!res || res.success === false) {
        throw new Error(res?.message || 'Satış faturası güncellenemedi');
      }
    } catch (e) {
      console.error('Satış fatura güncellenemedi:', e);
      throw e;
    }
  }, []);

  const updateSatisFaturaOdeme = useCallback(async (id: string, odemeTarihi: string, odemeDurumu: OdemeDurumu, bankaId?: string) => {
    setSatisFaturalari(prev => prev.map(f => f.id === id ? { ...f, odemeTarihi, odemeDurumu } : f));
    try { await apiFetch(`/api/satis-faturalari/${id}`, { method: 'PUT', body: JSON.stringify({ odemeTarihi, odemeDurumu, bankaId }) }); }
    catch (e) { console.error('Satış ödeme güncellenemedi:', e); }
  }, []);

  const deleteSatisFatura = useCallback(async (id: string) => {
    setSatisFaturalari(prev => prev.filter(f => f.id !== id));
    setCariHareketler(prev => prev.filter(h => h.bagliFaturaId !== id));
    try { await apiFetch(`/api/satis-faturalari/${id}`, { method: 'DELETE' }); }
    catch (e) { console.error('Satış fatura silinemedi:', e); }
  }, []);

  const calculateAlisFatura = (formData: AlisFaturaFormData) => {
    const tutar = parseFloat(formData.toplamTutar) || 0;
    const tutarTuru = (formData as any).tutarTuru || 'dahil';
    return calculateFaturaHesaplamalari(tutar, formData.kdvOrani, formData.tevkifatOrani, formData.stopajOrani, tutarTuru);
  };

  // ==================== ALIŞ FATURA CRUD ====================
  const addAlisFatura = useCallback(async (formData: AlisFaturaFormData) => {
    const pre = formData as any;
    const hesaplanan = (pre.matrah !== undefined && pre.matrah !== null && pre.matrah > 0)
      ? { matrah: pre.matrah, kdvTutari: pre.kdvTutari, tevkifatTutari: pre.tevkifatTutari, stopajTutari: pre.stopajTutari }
      : calculateAlisFatura(formData);

    const oivVal = parseFloat(String(pre.oivTutari || '0')) || 0;
    const toplamTutarFinal = pre.toplamTutarNet > 0
      ? pre.toplamTutarNet
      : (hesaplanan.matrah + hesaplanan.kdvTutari + oivVal - (hesaplanan.stopajTutari || 0) - (hesaplanan.tevkifatTutari || 0));

    const yeniFatura: AlisFatura = {
      id: 'a' + Date.now().toString() + Math.random().toString(36).substr(2, 5),
      faturaNo: formData.faturaNo, faturaTarihi: formData.faturaTarihi,
      tedarikciAdi: formData.tedarikciAdi, tedarikciVkn: formData.tedarikciVkn,
      malHizmetAdi: formData.malHizmetAdi,
      toplamTutar: Math.round(toplamTutarFinal * 100) / 100,
      kdvOrani: formData.kdvOrani !== undefined && formData.kdvOrani !== '' ? parseFloat(formData.kdvOrani) : 0,
      kdvTutari: hesaplanan.kdvTutari || 0, matrah: hesaplanan.matrah || 0,
      kdv1: pre.kdv1 || 0, kdv10: pre.kdv10 || 0, kdv20: pre.kdv20 || 0,
      oivTutari: oivVal,
      vergiDetayJson: pre.vergiDetayJson || null,
      faturaTipi: pre.faturaTipi || 'SATIS',
      tevkifatOrani: formData.tevkifatOrani || '0', tevkifatTutari: hesaplanan.tevkifatTutari || 0,
      stopajOrani: formData.stopajOrani || '0', stopajTutari: hesaplanan.stopajTutari || 0,
      muhasebeKodu: pre.muhasebeKodu || '',
      karsiHesapKodu: pre.karsiHesapKodu || '',
      aciklama: pre.aciklama || '',
      vehiclePlate: pre.vehiclePlate || null,
      pdfDosya: formData.dosyaBase64 || null, pdfDosyaAdi: formData.dosyaAdi || undefined,
      cariId: formData.cariId, vadeTarihi: formData.vadeTarihi || null,
      odemeTarihi: null, odemeDurumu: 'odenmedi',
      olusturmaTarihi: new Date().toISOString().split('T')[0]
    };
    setAlisFaturalari(prev => [yeniFatura, ...prev]);

    // Fatura ve varsa PDF görselini tek seferde POST ile kaydet (backend diske yazıp URL'yi DB'ye koyar)
    try {
      const res = await apiFetch('/api/alis-faturalari', {
        method: 'POST',
        body: JSON.stringify({
          ...yeniFatura,
          muhasebeKodu: pre.muhasebeKodu || '',
          karsiHesapKodu: pre.karsiHesapKodu || '',
          vehiclePlate: pre.vehiclePlate,
          aciklama: pre.aciklama,
          urunId: formData.urunId,
          depoId: formData.depoId
        })
      });
      if (!res || res.success === false) {
        throw new Error(res?.message || 'Alış faturası kaydedilemedi');
      }
      if (formData.cariId) {
        const yeniHareket: CariHareket = {
          id: res.cariHareketId || ('ch' + Date.now().toString() + Math.random().toString(36).substr(2, 5)),
          cariId: formData.cariId, tarih: formData.faturaTarihi, islemTuru: 'alis_faturasi',
          tutar: yeniFatura.toplamTutar,
          aciklama: `Alış Faturası (${formData.tedarikciAdi})`,
          bagliFaturaId: yeniFatura.id, olusturmaTarihi: new Date().toISOString().split('T')[0], dekontDosya: null
        };
        setCariHareketler(prev => [yeniHareket, ...prev]);
      }
    } catch (e) {
      console.error('Alış fatura eklenemedi:', e);
      setAlisFaturalari(prev => prev.filter(f => f.id !== yeniFatura.id));
      throw e;
    }

    return yeniFatura.id;
  }, []);

  const updateAlisFatura = useCallback(async (id: string, formData: AlisFaturaFormData) => {
    const pre = formData as any;
    const existing = alisFaturalari.find(f => f.id === id);

    const hesaplanan = (pre.matrah !== undefined && pre.matrah !== null && pre.matrah > 0)
      ? { matrah: pre.matrah, kdvTutari: pre.kdvTutari, tevkifatTutari: pre.tevkifatTutari, stopajTutari: pre.stopajTutari }
      : (formData.toplamTutar !== undefined ? calculateAlisFatura(formData) : {
        matrah: existing?.matrah || 0,
        kdvTutari: existing?.kdvTutari || 0,
        tevkifatTutari: existing?.tevkifatTutari || 0,
        stopajTutari: existing?.stopajTutari || 0
      });

    const toplamTutarFinal = pre.toplamTutarNet > 0
      ? pre.toplamTutarNet
      : (formData.toplamTutar !== undefined ? (parseFloat(formData.toplamTutar) || 0) : (existing?.toplamTutar || 0));

    const mergedFatura = {
      faturaNo: formData.faturaNo !== undefined ? formData.faturaNo : (existing?.faturaNo || ''),
      faturaTarihi: formData.faturaTarihi !== undefined ? formData.faturaTarihi : (existing?.faturaTarihi || ''),
      tedarikciAdi: formData.tedarikciAdi !== undefined ? formData.tedarikciAdi : (existing?.tedarikciAdi || ''),
      tedarikciVkn: formData.tedarikciVkn !== undefined ? formData.tedarikciVkn : (existing?.tedarikciVkn || ''),
      malHizmetAdi: formData.malHizmetAdi !== undefined ? formData.malHizmetAdi : (existing?.malHizmetAdi || ''),
      toplamTutar: Math.round(toplamTutarFinal * 100) / 100,
      kdvOrani: formData.kdvOrani !== undefined ? (parseFloat(formData.kdvOrani) || 0) : (existing?.kdvOrani || 0),
      kdvTutari: hesaplanan.kdvTutari || 0,
      matrah: hesaplanan.matrah || 0,
      tevkifatOrani: formData.tevkifatOrani !== undefined ? formData.tevkifatOrani : (existing?.tevkifatOrani || '0'),
      tevkifatTutari: hesaplanan.tevkifatTutari || 0,
      stopajOrani: formData.stopajOrani !== undefined ? formData.stopajOrani : (existing?.stopajOrani || '0'),
      stopajTutari: hesaplanan.stopajTutari || 0,
      oivTutari: pre.oivTutari !== undefined ? (parseFloat(String(pre.oivTutari)) || 0) : (existing?.oivTutari || 0),
      kdv1: pre.kdv1 !== undefined ? (Number(pre.kdv1) || 0) : (existing?.kdv1 || 0),
      kdv10: pre.kdv10 !== undefined ? (Number(pre.kdv10) || 0) : (existing?.kdv10 || 0),
      kdv20: pre.kdv20 !== undefined ? (Number(pre.kdv20) || 0) : (existing?.kdv20 || 0),
      muhasebeKodu: pre.muhasebeKodu !== undefined ? pre.muhasebeKodu : ((existing as any)?.muhasebeKodu || ''),
      karsiHesapKodu: pre.karsiHesapKodu !== undefined ? pre.karsiHesapKodu : ((existing as any)?.karsiHesapKodu || ''),
      kdvHesapKodu: pre.kdvHesapKodu !== undefined ? pre.kdvHesapKodu : ((existing as any)?.kdvHesapKodu || ''),
      mahsupSatirlari: pre.mahsupSatirlari !== undefined ? pre.mahsupSatirlari : ((existing as any)?.mahsupSatirlari || null),
      hasKkeg: pre.hasKkeg !== undefined ? pre.hasKkeg : ((existing as any)?.hasKkeg || false),
      aciklama: pre.aciklama !== undefined ? pre.aciklama : ((existing as any)?.aciklama || ''),
      cariId: formData.cariId !== undefined ? formData.cariId : existing?.cariId,
      vadeTarihi: formData.vadeTarihi !== undefined ? formData.vadeTarihi : (existing?.vadeTarihi || null),
      vehiclePlate: pre.vehiclePlate !== undefined ? pre.vehiclePlate : ((existing as any)?.vehiclePlate || null),
      pdfDosya: pre.pdfDosya !== undefined ? pre.pdfDosya : existing?.pdfDosya,
      pdfDosyaAdi: pre.pdfDosyaAdi !== undefined ? pre.pdfDosyaAdi : existing?.pdfDosyaAdi,
      stokKalemleri: (formData as any).stokKalemleri || (existing as any)?.stokKalemleri || []
    };

    setAlisFaturalari(prev => prev.map(f => f.id === id ? { ...f, ...mergedFatura } : f));
    setCariHareketler(prev => prev.map(h =>
      (h.bagliFaturaId === id && (h.islemTuru === 'alis_faturasi' || h.islemTuru === 'alis_iade'))
        ? { ...h, cariId: mergedFatura.cariId || h.cariId, tarih: mergedFatura.faturaTarihi || h.tarih, tutar: mergedFatura.toplamTutar }
        : h
    ));

    try {
      const res = await apiFetch(`/api/alis-faturalari/${id}`, {
        method: 'PUT',
        body: JSON.stringify({
          ...mergedFatura,
          mahsupSatirlari: mergedFatura.mahsupSatirlari,
          hasKkeg: mergedFatura.hasKkeg,
          kdvHesapKodu: mergedFatura.kdvHesapKodu,
          urunId: formData.urunId,
          depoId: formData.depoId
        })
      });
      if (res && res.success === false) {
        throw new Error(res.message || 'Fatura güncellenirken sunucu hatası oluştu');
      }
    } catch (e) {
      console.error('Alış fatura güncellenemedi:', e);
      throw e;
    }
  }, [alisFaturalari]);

  const updateAlisFaturaOdeme = useCallback(async (id: string, odemeTarihi: string, odemeDurumu: OdemeDurumu) => {
    setAlisFaturalari(prev => prev.map(f => f.id === id ? { ...f, odemeTarihi, odemeDurumu } : f));
    try { await apiFetch(`/api/alis-faturalari/${id}`, { method: 'PUT', body: JSON.stringify({ odemeTarihi, odemeDurumu }) }); }
    catch (e) { console.error('Alış odeme güncellenemedi:', e); }
  }, []);

  const deleteAlisFatura = useCallback(async (id: string) => {
    setAlisFaturalari(prev => prev.filter(f => f.id !== id));
    setCariHareketler(prev => prev.filter(h => h.bagliFaturaId !== id));
    try { await apiFetch(`/api/alis-faturalari/${id}`, { method: 'DELETE' }); }
    catch (e) { console.error('Alış fatura silinemedi:', e); }
  }, []);

  const parseInvoiceXml = useCallback(async (file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    try {
      const data = await apiFetch('/api/invoices/parse-xml', {
        method: 'POST',
        body: formData
      });
      return data;
    } catch (error: any) {
      return { success: false, message: error.message };
    }
  }, []);



  // ==================== PDF/DEKONT UPLOAD/DOWNLOAD ====================
  const uploadFile = (
    setter: React.Dispatch<React.SetStateAction<any[]>>,
    faturaId: string,
    file: File,
    field: string,
    apiEndpoint: string,
    fieldNameInApi: string
  ) => {
    const reader = new FileReader();
    reader.onload = async (e) => {
      const base64 = e.target?.result as string;
      setter(prev =>
        prev.map(f =>
          f.id === faturaId
            ? { ...f, [field]: base64, [`${field}Adi`]: file.name }
            : f
        )
      );
      // Backend'e kaydet
      try {
        await apiFetch(`${apiEndpoint}/${faturaId}`, {
          method: 'PUT',
          body: JSON.stringify({
            [fieldNameInApi]: base64,
            [`${fieldNameInApi}Adi`]: file.name,
          }),
        });
      } catch (e) {
        console.error('Dosya backend\'e kaydedilemedi:', e);
      }
    };
    reader.readAsDataURL(file);
  };

  const uploadSatisPdf = useCallback((faturaId: string, file: File) => {
    uploadFile(setSatisFaturalari, faturaId, file, 'pdfDosya', '/api/satis-faturalari', 'pdfDosya');
  }, []);

  const uploadSatisDekont = useCallback((faturaId: string, file: File) => {
    uploadFile(setSatisFaturalari, faturaId, file, 'odemeDekontu', '/api/satis-faturalari', 'odemeDekontu');
  }, []);

  const uploadAlisPdf = useCallback((faturaId: string, file: File) => {
    uploadFile(setAlisFaturalari, faturaId, file, 'pdfDosya', '/api/alis-faturalari', 'pdfDosya');
  }, []);

  const uploadAlisDekont = useCallback((faturaId: string, file: File) => {
    uploadFile(setAlisFaturalari, faturaId, file, 'odemeDekontu', '/api/alis-faturalari', 'odemeDekontu');
  }, []);

  const downloadFile = (faturalar: any[], faturaId: string, field: string, defaultName: string) => {
    const fatura = faturalar.find(f => f.id === faturaId);
    if (fatura?.[field]) {
      const fileUrl = fatura[field];
      const link = document.createElement('a');
      link.href = fileUrl;
      link.download = fatura[`${field}Adi`] || defaultName;
      if (fileUrl.startsWith('http') || fileUrl.startsWith('/uploads/')) {
        link.target = '_blank';
      }
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
  };

  const downloadSatisPdf = useCallback((faturaId: string) => {
    downloadFile(satisFaturalari, faturaId, 'pdfDosya', `satis_fatura_${faturaId}.pdf`);
  }, [satisFaturalari]);

  const downloadSatisDekont = useCallback((faturaId: string) => {
    downloadFile(satisFaturalari, faturaId, 'odemeDekontu', `dekont_${faturaId}.pdf`);
  }, [satisFaturalari]);

  const downloadAlisPdf = useCallback((faturaId: string) => {
    downloadFile(alisFaturalari, faturaId, 'pdfDosya', `alis_fatura_${faturaId}.pdf`);
  }, [alisFaturalari]);

  const downloadAlisDekont = useCallback((faturaId: string) => {
    downloadFile(alisFaturalari, faturaId, 'odemeDekontu', `dekont_${faturaId}.pdf`);
  }, [alisFaturalari]);

  // ==================== VERGI HESAPLAMA ====================
  const hesaplaGelirVergisi = (toplamMatrah: number, yil?: number): { oran: number; vergi: number } => {
    if (toplamMatrah <= 0) return { oran: 15, vergi: 0 };
    let kalanMatrah = toplamMatrah;
    let toplamVergi = 0;
    let uygulananOran = 15;
    let prevLimit = 0;

    for (const dilim of getGelirVergisiDilimleri(yil)) {
      if (kalanMatrah <= 0) break;

      const dilimGenisligi = dilim.limit === Infinity ? kalanMatrah : Math.max(0, dilim.limit - prevLimit);
      const dilimMatrah = Math.min(kalanMatrah, dilimGenisligi);
      toplamVergi += dilimMatrah * (dilim.oran / 100);
      uygulananOran = dilim.oran;

      kalanMatrah -= dilimMatrah;
      prevLimit = dilim.limit;
    }

    return {
      oran: uygulananOran,
      vergi: Math.round(toplamVergi * 100) / 100
    };
  };

  const getVergiRaporu = useCallback((yil: number, ay: number): VergiRaporu => {
    const ayAdi = AYLAR.find(a => a.value === ay)?.label || '';
    const isIadeDoc = (f: any) => String(f.faturaTipi || '').toUpperCase() === 'IADE';

    // İlgili ay ve yıldaki satış faturaları
    const aylikSatislar = satisFaturalari.filter(f => {
      if (!f.faturaTarihi) return false;
      const parts = f.faturaTarihi.split('-');
      if (parts.length < 2) return false;
      return parseInt(parts[0], 10) === yil && parseInt(parts[1], 10) === ay;
    });

    // İlgili ay ve yıldaki alış faturaları
    const aylikAlislar = alisFaturalari.filter(f => {
      if (!f.faturaTarihi) return false;
      const parts = f.faturaTarihi.split('-');
      if (parts.length < 2) return false;
      return parseInt(parts[0], 10) === yil && parseInt(parts[1], 10) === ay;
    });

    const normalSatislar = aylikSatislar.filter(f => !isIadeDoc(f));
    const iadeSatislar = aylikSatislar.filter(f => isIadeDoc(f));
    const normalAlislar = aylikAlislar.filter(f => !isIadeDoc(f));
    const iadeAlislar = aylikAlislar.filter(f => isIadeDoc(f));

    const toplamSatisTevkifat = normalSatislar.reduce((acc, f) => acc + Math.abs(Number(f.tevkifatTutari) || 0), 0)
      - iadeSatislar.reduce((acc, f) => acc + Math.abs(Number(f.tevkifatTutari) || 0), 0);
    const toplamAlisTevkifat = normalAlislar.reduce((acc, f) => acc + Math.abs(Number(f.tevkifatTutari) || 0), 0)
      - iadeAlislar.reduce((acc, f) => acc + Math.abs(Number(f.tevkifatTutari) || 0), 0);
    const toplamSatisStopaj = normalSatislar.reduce((acc, f) => acc + Math.abs(Number(f.stopajTutari) || 0), 0)
      - iadeSatislar.reduce((acc, f) => acc + Math.abs(Number(f.stopajTutari) || 0), 0);
    const toplamAlisStopaj = normalAlislar.reduce((acc, f) => acc + Math.abs(Number(f.stopajTutari) || 0), 0)
      - iadeAlislar.reduce((acc, f) => acc + Math.abs(Number(f.stopajTutari) || 0), 0);

    // Yalnızca KKEG olan ek vergiler (ÖİV / Telsiz); ÖTV/BTV ve Konaklama/Damga gider kısmı hariç
    const toplamOivTutari = normalAlislar.reduce((acc, f) => {
      const oiv = Math.abs(Number(f.oivTutari) || 0);
      const gidereEk = Math.min(oiv, Math.max(0, Number(f.otvTutari) || 0) + Math.max(0, Number(f.konaklamaVergisi) || 0));
      return acc + Math.max(0, oiv - gidereEk);
    }, 0);

    const aylikSatisMatrah = normalSatislar.reduce((acc, f) => acc + Math.abs(Number(f.matrah) || 0), 0)
      - iadeSatislar.reduce((acc, f) => acc + Math.abs(Number(f.matrah) || 0), 0);
    const aylikAlisMatrah = normalAlislar.reduce((acc, f) => acc + Math.abs(Number(f.matrah) || 0), 0)
      - iadeAlislar.reduce((acc, f) => acc + Math.abs(Number(f.matrah) || 0), 0);

    // Oran Bazlı (%0, %1, %10, %20) KDV-1 Beyanname Mutabakat Dağılımı
    const buckets: Record<number, { satisMatrah: number; satisKdv: number; alisMatrah: number; alisKdv: number }> = {
      0: { satisMatrah: 0, satisKdv: 0, alisMatrah: 0, alisKdv: 0 },
      1: { satisMatrah: 0, satisKdv: 0, alisMatrah: 0, alisKdv: 0 },
      10: { satisMatrah: 0, satisKdv: 0, alisMatrah: 0, alisKdv: 0 },
      20: { satisMatrah: 0, satisKdv: 0, alisMatrah: 0, alisKdv: 0 }
    };
    const parseBucketRate = (raw: any): 0 | 1 | 10 | 20 => {
      const n = raw !== undefined && raw !== null && raw !== '' ? Number(raw) : 20;
      if (!Number.isFinite(n)) return 20;
      if (n === 0) return 0;
      if (n === 1) return 1;
      if (n === 8 || n === 10) return 10;
      return 20;
    };

    aylikSatislar.forEach(f => {
      const key = parseBucketRate(f.kdvOrani);
      const m = Math.abs(Number(f.matrah) || 0);
      const k = Math.abs(Number(f.kdvTutari) || 0);
      if (isIadeDoc(f)) {
        // Satıştan iade KDV-1 beyannamesinde İndirilecek KDV tarafına geçer
        buckets[key].alisMatrah += m;
        buckets[key].alisKdv += k;
      } else {
        buckets[key].satisMatrah += m;
        buckets[key].satisKdv += k;
      }
    });

    aylikAlislar.forEach(f => {
      const k1 = Math.abs(Number(f.kdv1) || 0);
      const k10 = Math.abs(Number(f.kdv10) || 0);
      const k20 = Math.abs(Number(f.kdv20) || 0);
      const nonZeroCount = [k1 > 0.009, k10 > 0.009, k20 > 0.009].filter(Boolean).length;
      const iade = isIadeDoc(f);
      const kdvIndirimCarpani = (!iade && f.hasKkeg) ? 0.70 : 1;

      const addAlisOrIade = (rk: 0 | 1 | 10 | 20, m: number, k: number) => {
        if (iade) {
          // Alıştan iade KDV-1 beyannamesinde Hesaplanan KDV (İlave Edilecek KDV) tarafına geçer
          buckets[rk].satisMatrah += m;
          buckets[rk].satisKdv += k;
        } else {
          buckets[rk].alisMatrah += m;
          buckets[rk].alisKdv += k * kdvIndirimCarpani;
        }
      };

      // Çoklu KDV alışlarında vergiDetayJson.multiKdv[].matrah mevcutsa doğrudan onu kullan (k1/0.01 yuvarlama patlamasını önle)
      let usedMultiJson = false;
      if (f.vergiDetayJson) {
        try {
          const parsed = typeof f.vergiDetayJson === 'string' ? JSON.parse(f.vergiDetayJson) : f.vergiDetayJson;
          if (Array.isArray(parsed?.multiKdv) && parsed.multiKdv.length > 0) {
            parsed.multiKdv.forEach((b: any) => {
              const rk = parseBucketRate(b.oran);
              const bm = Math.abs(Number(b.matrah) || 0);
              const bk = Math.abs(Number(b.kdv) || 0);
              if (bm > 0 || bk > 0) {
                addAlisOrIade(rk, bm, bk);
              }
            });
            usedMultiJson = true;
          }
        } catch {
          // fall back to kdv1/kdv10/kdv20
        }
      }

      if (!usedMultiJson) {
        if (nonZeroCount > 1) {
          if (k1 > 0) addAlisOrIade(1, k1 / 0.01, k1);
          if (k10 > 0) addAlisOrIade(10, k10 / 0.10, k10);
          if (k20 > 0) addAlisOrIade(20, k20 / 0.20, k20);
        } else {
          const key = parseBucketRate(f.kdvOrani);
          addAlisOrIade(key, Math.abs(Number(f.matrah) || 0), Math.abs(Number(f.kdvTutari) || 0));
        }
      }
    });

    const kdvDagilimi = [0, 1, 10, 20].map(oran => ({
      oran,
      satisMatrah: Math.round(buckets[oran].satisMatrah * 100) / 100,
      satisKdv: Math.round(buckets[oran].satisKdv * 100) / 100,
      alisMatrah: Math.round(buckets[oran].alisMatrah * 100) / 100,
      alisKdv: Math.round(buckets[oran].alisKdv * 100) / 100,
    }));

    // KDV Hesaplamaları (Satış İadeleri İndirilecek KDV'ye, Alış İadeleri İlave/Hesaplanan KDV'ye eklenir)
    // Binek araç %70/%30 KKEG (GVK m.40/1-5, KDVK m.30/d): hasKkeg işaretli alışlarda indirilecek KDV'ye %70 eklenir
    const hesaplananKDV = normalSatislar.reduce((acc, f) => acc + Math.abs(Number(f.kdvTutari) || 0), 0)
      + iadeAlislar.reduce((acc, f) => acc + Math.abs(Number(f.kdvTutari) || 0), 0);
    const netHesaplananKDV = Math.max(0, hesaplananKDV - Math.max(0, toplamSatisTevkifat));
    const indirilecekKDV = normalAlislar.reduce((acc, f) => {
      const kdvVal = Math.abs(Number(f.kdvTutari) || 0);
      return acc + (f.hasKkeg ? kdvVal * 0.70 : kdvVal);
    }, 0) + iadeSatislar.reduce((acc, f) => acc + Math.abs(Number(f.kdvTutari) || 0), 0);
    const odenecekKDV = Math.max(0, netHesaplananKDV - indirilecekKDV);

    // Gelir Vergisi Hesaplaması (Kümülatif yılbaşından itibaren NET KÂR + KKEG üzerinden)
    const yilBasiSatislar = satisFaturalari.filter(f => {
      if (!f.faturaTarihi) return false;
      const parts = f.faturaTarihi.split('-');
      if (parts.length < 2) return false;
      return parseInt(parts[0], 10) === yil && parseInt(parts[1], 10) <= ay;
    });
    const yilBasiAlislar = alisFaturalari.filter(f => {
      if (!f.faturaTarihi) return false;
      const parts = f.faturaTarihi.split('-');
      if (parts.length < 2) return false;
      return parseInt(parts[0], 10) === yil && parseInt(parts[1], 10) <= ay;
    });

    const kumSatisMatrah = yilBasiSatislar.reduce((acc, f) => acc + (isIadeDoc(f) ? -1 : 1) * Math.abs(Number(f.matrah) || 0), 0);
    const kumAlisMatrah = yilBasiAlislar.reduce((acc, f) => acc + (isIadeDoc(f) ? -1 : 1) * Math.abs(Number(f.matrah) || 0), 0);
    const kumKkegIlavesi = yilBasiAlislar.reduce((acc, f) => {
      if (isIadeDoc(f)) return acc;
      let ilave = 0;
      // 1) ÖİV / Telsiz KKEG
      const oiv = Math.abs(Number(f.oivTutari) || 0);
      const gidereEk = Math.min(oiv, Math.max(0, Number(f.otvTutari) || 0) + Math.max(0, Number(f.konaklamaVergisi) || 0));
      ilave += Math.max(0, oiv - gidereEk);
      // 2) Binek araç %30 matrah + %30 KDV KKEG (GVK m.40/1-5, KDVK m.30/d)
      if (f.hasKkeg) {
        const mVal = Math.abs(Number(f.matrah) || 0);
        const kVal = Math.abs(Number(f.kdvTutari) || 0);
        ilave += Math.round(mVal * 0.30 * 100) / 100;
        ilave += Math.round(kVal * 0.30 * 100) / 100;
      }
      return acc + ilave;
    }, 0);
    const toplamMatrah = Math.max(0, kumSatisMatrah - kumAlisMatrah + kumKkegIlavesi);
    const gelirVergisiHesabi = hesaplaGelirVergisi(toplamMatrah, yil);

    return {
      ay,
      ayAdi,
      yil,
      hesaplananKDV: Math.round(hesaplananKDV * 100) / 100,
      netHesaplananKDV: Math.round(netHesaplananKDV * 100) / 100,
      indirilecekKDV: Math.round(indirilecekKDV * 100) / 100,
      odenecekKDV: Math.round(odenecekKDV * 100) / 100,
      toplamSatisTevkifat: Math.round(toplamSatisTevkifat * 100) / 100,
      toplamAlisTevkifat: Math.round(toplamAlisTevkifat * 100) / 100,
      toplamSatisStopaj: Math.round(toplamSatisStopaj * 100) / 100,
      toplamAlisStopaj: Math.round(toplamAlisStopaj * 100) / 100,
      toplamOivTutari: Math.round(toplamOivTutari * 100) / 100,
      aylikSatisMatrah: Math.round(aylikSatisMatrah * 100) / 100,
      aylikAlisMatrah: Math.round(aylikAlisMatrah * 100) / 100,
      kdvDagilimi,
      toplamMatrah: Math.round(toplamMatrah * 100) / 100,
      gelirVergisiOrani: gelirVergisiHesabi.oran,
      hesaplananGelirVergisi: gelirVergisiHesabi.vergi,
      satisAdet: aylikSatislar.length,
      alisAdet: aylikAlislar.length
    };
  }, [satisFaturalari, alisFaturalari]);

  const fetchAlisFaturalari = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const res = await apiFetch('/api/alis-faturalari');
      if (res?.success) setAlisFaturalari(res.data || []);
    } catch (e) { console.error("fetchAlisFaturalari error:", e); }
  }, [isAuthenticated]);

  const fetchSatisFaturalari = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const res = await apiFetch('/api/satis-faturalari');
      if (res?.success) setSatisFaturalari(res.data || []);
    } catch (e) { console.error("fetchSatisFaturalari error:", e); }
  }, [isAuthenticated]);


  return {
    satisFaturalari,
    setSatisFaturalari,
    alisFaturalari,
    setAlisFaturalari,
    fetchSatisFaturalari,
    fetchAlisFaturalari,
    parseInvoiceXml,
    calculateFaturaHesaplamalari,
    calculateSatisFatura,
    calculateAlisFatura,
    addSatisFatura,
    updateSatisFatura,
    updateSatisFaturaOdeme,
    deleteSatisFatura,
    addAlisFatura,
    updateAlisFatura,
    updateAlisFaturaOdeme,
    deleteAlisFatura,
    uploadSatisPdf,
    uploadSatisDekont,
    uploadAlisPdf,
    uploadAlisDekont,
    downloadSatisPdf,
    downloadSatisDekont,
    downloadAlisPdf,
    downloadAlisDekont,
    getVergiRaporu,
  };
}
