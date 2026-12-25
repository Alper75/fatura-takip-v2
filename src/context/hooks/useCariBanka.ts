import { useState, useCallback } from 'react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import type {
  Cari,
  CariFormData,
  CariHareket,
  CariBakiyeOzet,
  CekSenet,
  CekSenetFormData,
  BankaHesabi,
  BankaHesabiFormData,
  MasrafKurali,
  KesilecekFatura,
  GiderKategorisi,
  IslemTuru,
} from '@/types';

export function useCariBanka({ isAuthenticated }: { isAuthenticated: boolean }) {
  const [cariler, setCariler] = useState<Cari[]>([]);
  const [cariHareketler, setCariHareketler] = useState<CariHareket[]>([]);
  const [cekSenetler, setCekSenetler] = useState<CekSenet[]>([]);
  const [bankaHesaplari, setBankaHesaplari] = useState<BankaHesabi[]>([]);
  const [masrafKurallari, setMasrafKurallari] = useState<MasrafKurali[]>([]);
  const [kesilecekFaturalar, setKesilecekFaturalar] = useState<KesilecekFatura[]>([]);
  const [giderKategorileri, setGiderKategorileri] = useState<GiderKategorisi[]>([]);

  // ==================== CARİ CRUD ====================
  const addCari = useCallback(async (data: CariFormData) => {
    const yeniCari: Cari = { ...data, id: 'c' + Date.now().toString() + Math.random().toString(36).substr(2, 5), olusturmaTarihi: new Date().toISOString().split('T')[0] };
    setCariler(prev => [yeniCari, ...prev]);
    try { 
      const res = await apiFetch('/api/cariler', { method: 'POST', body: JSON.stringify(yeniCari) }); 
      if (!res.success) toast.error("Cari sunucuya kaydedilemedi: " + res.message);
    }
    catch (e) { console.error('Cari eklenemedi:', e); }
  }, []);

  const updateCari = useCallback(async (id: string, data: Partial<CariFormData>) => {
    setCariler(prev => prev.map(c => c.id === id ? { ...c, ...data } : c));
    try { 
      const res = await apiFetch(`/api/cariler/${id}`, { method: 'PUT', body: JSON.stringify(data) }); 
      if (!res.success) toast.error("Güncelleme sunucuya kaydedilemedi.");
    }
    catch (e) { console.error('Cari güncellenemedi:', e); }
  }, []);

  const deleteCari = useCallback(async (id: string) => {
    setCariler(prev => prev.filter(c => c.id !== id));
    setCariHareketler(prev => prev.filter(h => h.cariId !== id));
    try { await apiFetch(`/api/cariler/${id}`, { method: 'DELETE' }); }
    catch (e) { console.error('Cari silinemedi:', e); }
  }, []);

  // ==================== CARİ HAREKET CRUD ====================
  const calcBankMovementDelta = (
    item: Pick<CariHareket, 'islemTuru' | 'tutar' | 'dovizTuru' | 'dovizTutar' | 'aciklama'>,
    bankCurrency?: string
  ) => {
    const artisTurleri: IslemTuru[] = ['tahsilat', 'satis_faturasi', 'alis_iade', 'cek_senet_alinan', 'diger_gelir'];
    const azalisTurleri: IslemTuru[] = [
      'odeme', 'alis_faturasi', 'satis_iade', 'vergi_kdv', 'vergi_muhtasar', 'vergi_gecici',
      'vergi_damga', 'maas_odemesi', 'kira_odemesi', 'banka_masrafi', 'ssk_odemesi',
      'genel_gider', 'kredi_karti_odemesi', 'cek_senet_verilen'
    ];
    const effectiveCurr = bankCurrency || item.dovizTuru || 'TRY';
    const isForeign = effectiveCurr !== 'TRY' && Number(item.dovizTutar) > 0;
    const amount = Math.abs(Number(isForeign ? item.dovizTutar : item.tutar) || 0);
    if (amount <= 0) return 0;
    if (artisTurleri.includes(item.islemTuru)) return amount;
    if (azalisTurleri.includes(item.islemTuru)) return -amount;
    if (item.islemTuru === 'transfer') {
      return item.aciklama && item.aciklama.toUpperCase().includes('GELEN') ? amount : -amount;
    }
    return 0;
  };

  const fetchBankaHesaplari = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const res = await apiFetch('/api/banka-hesaplari');
      if (res?.success) setBankaHesaplari(res.data || []);
    } catch (e) {
      console.error('fetchBankaHesaplari error:', e);
    }
  }, [isAuthenticated]);

  const addCariHareket = useCallback(async (data: Omit<CariHareket, 'id' | 'olusturmaTarihi'>) => {
    const cleanBankaId = data.bankaId && data.bankaId !== 'nakit' ? data.bankaId : null;
    const yeniHareket: CariHareket = {
      ...data,
      bankaId: cleanBankaId,
      id: 'ch' + Date.now().toString() + Math.random().toString(36).substr(2, 5),
      olusturmaTarihi: new Date().toISOString().split('T')[0]
    };
    setCariHareketler(prev => [yeniHareket, ...prev]);
    try { await apiFetch('/api/cari-hareketler', { method: 'POST', body: JSON.stringify(yeniHareket) }); }
    catch (e) { console.error('Cari hareket eklenemedi:', e); }

    if (cleanBankaId) {
      setBankaHesaplari(prev => prev.map(b => {
        if (b.id === cleanBankaId) {
          const degisim = calcBankMovementDelta(yeniHareket, b.dovizTuru);
          if (degisim !== 0) {
            return { ...b, guncelBakiye: Number(((Number(b.guncelBakiye) || 0) + degisim).toFixed(2)) };
          }
        }
        return b;
      }));
    }
  }, []);

  const addCariHareketBulk = useCallback(async (
    items: Array<Omit<CariHareket, 'id' | 'olusturmaTarihi'> & { id?: string; islemHash?: string | null }>,
    options?: { deduplicate?: boolean }
  ): Promise<{ success: boolean; insertedCount: number; skippedCount: number }> => {
    if (!items || items.length === 0) {
      return { success: true, insertedCount: 0, skippedCount: 0 };
    }
    const res = await apiFetch('/api/cari-hareketler/bulk', {
      method: 'POST',
      body: JSON.stringify({ items, deduplicate: options?.deduplicate ?? true })
    });
    if (!res?.success) {
      throw new Error(res?.message || 'Toplu banka hareketi kaydı başarısız oldu.');
    }
    if (Array.isArray(res.inserted) && res.inserted.length > 0) {
      setCariHareketler(prev => [...res.inserted, ...prev]);
      await fetchBankaHesaplari();
    }
    return {
      success: true,
      insertedCount: Number(res.insertedCount) || 0,
      skippedCount: Number(res.skippedCount) || 0
    };
  }, [fetchBankaHesaplari]);

  const updateCariHareket = useCallback(async (id: string, data: Partial<CariHareket>) => {
    const eski = cariHareketler.find(h => h.id === id);
    setCariHareketler(prev => prev.map(h => h.id === id ? { ...h, ...data } : h));

    if (eski) {
      const merged: CariHareket = {
        ...eski,
        ...data,
        bankaId: data.bankaId !== undefined ? data.bankaId : (eski.bankaId || null)
      };
      if (eski.bankaId || merged.bankaId) {
        setBankaHesaplari(bankalar => bankalar.map(b => {
          let bakiye = Number(b.guncelBakiye) || 0;
          if (b.id === eski.bankaId) {
            bakiye -= calcBankMovementDelta(eski, b.dovizTuru);
          }
          if (b.id === merged.bankaId) {
            bakiye += calcBankMovementDelta(merged, b.dovizTuru);
          }
          return { ...b, guncelBakiye: Number(bakiye.toFixed(2)) };
        }));
      }
    }

    try { await apiFetch(`/api/cari-hareketler/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
    catch (e) { console.error('Cari hareket güncellenemedi:', e); }
  }, [cariHareketler]);

  const deleteCariHareket = useCallback(async (id: string) => {
    const silinecek = cariHareketler.find(h => h.id === id);
    const trfGroup = silinecek?.bagliFaturaId && String(silinecek.bagliFaturaId).startsWith('trf_')
      ? String(silinecek.bagliFaturaId)
      : null;
    const toRemove = cariHareketler.filter(h => h.id === id || (trfGroup && h.bagliFaturaId === trfGroup));
    const removeSet = new Set(toRemove.map(h => h.id));

    if (toRemove.some(h => h.bankaId)) {
      setBankaHesaplari(prev => prev.map(b => {
        let bakiye = Number(b.guncelBakiye) || 0;
        for (const h of toRemove) {
          if (h.bankaId === b.id) {
            bakiye -= calcBankMovementDelta(h, b.dovizTuru);
          }
        }
        return { ...b, guncelBakiye: Number(bakiye.toFixed(2)) };
      }));
    }
    setCariHareketler(prev => prev.filter(h => !removeSet.has(h.id)));
    try { await apiFetch(`/api/cari-hareketler/${id}`, { method: 'DELETE' }); }
    catch (e) { console.error('Cari hareket silinemedi:', e); }
  }, [cariHareketler]);

  const deleteCariHareketBulk = useCallback(async (ids: string[]) => {
    if (!ids || ids.length === 0) return;
    const idSet = new Set(ids);
    const trfGroups = new Set<string>();
    for (const h of cariHareketler) {
      if (idSet.has(h.id) && h.bagliFaturaId && String(h.bagliFaturaId).startsWith('trf_')) {
        trfGroups.add(String(h.bagliFaturaId));
      }
    }
    const allToRemove = cariHareketler.filter(
      h => idSet.has(h.id) || (h.bagliFaturaId && trfGroups.has(String(h.bagliFaturaId)))
    );
    const removeSet = new Set(allToRemove.map(h => h.id));
    setCariHareketler(prev => prev.filter(h => !removeSet.has(h.id)));

    try {
      await apiFetch('/api/cari-hareketler/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ ids })
      });
      await fetchBankaHesaplari();
    } catch (e) {
      console.error('Toplu cari hareket silinemedi:', e);
    }
  }, [cariHareketler, fetchBankaHesaplari]);

  const hesaplaCariBakiye = useCallback((cariId: string): CariBakiyeOzet => {
    const hareketler = cariHareketler.filter(h => h.cariId === cariId);
    let toplamBorc = 0;
    let toplamAlacak = 0;
    let tahsilEdilen = 0;
    let odenen = 0;

    hareketler.forEach(h => {
      const val = Math.abs(Number(h.tutar) || 0);
      if (h.islemTuru === 'satis_faturasi' || h.islemTuru === 'alis_iade') {
        toplamBorc += val;
      } else if (h.islemTuru === 'alis_faturasi' || h.islemTuru === 'satis_iade') {
        toplamAlacak += val;
      } else if (['tahsilat', 'cek_senet_alinan', 'diger_gelir'].includes(h.islemTuru)) {
        tahsilEdilen += val;
      } else if (['odeme', 'cek_senet_verilen', 'genel_gider', 'banka_masrafi', 'vergi_kdv', 'vergi_muhtasar', 'vergi_gecici', 'vergi_damga', 'maas_odemesi', 'kira_odemesi', 'ssk_odemesi', 'kredi_karti_odemesi'].includes(h.islemTuru)) {
        odenen += val;
      } else if (h.islemTuru === 'transfer') {
        if (h.aciklama && h.aciklama.toUpperCase().includes('GELEN')) {
          tahsilEdilen += val;
        } else {
          odenen += val;
        }
      }
    });

    const guncelBakiye = (toplamBorc - tahsilEdilen) - (toplamAlacak - odenen);
    let bakiyeDurumu: 'borclu' | 'alacakli' | 'kapali' = 'kapali';
    
    if (guncelBakiye > 0) bakiyeDurumu = 'borclu'; // Müşteri borçlu (Biz alacaklıyız)
    else if (guncelBakiye < 0) bakiyeDurumu = 'alacakli'; // Biz borçluyuz (Tedarikçi alacaklı)

    return { 
      toplamBorc, 
      toplamAlacak, 
      tahsilEdilen, 
      odenen, 
      guncelBakiye: Math.abs(guncelBakiye), 
      bakiyeDurumu 
    };
  }, [cariHareketler]);



  const addCekSenet = useCallback(async (data: CekSenetFormData) => {
    const yeni: CekSenet = { ...data, id: 'cs' + Date.now().toString() + Math.random().toString(36).substr(2, 5) };
    setCekSenetler(prev => [yeni, ...prev]);
    try { await apiFetch('/api/cek-senetler', { method: 'POST', body: JSON.stringify(yeni) }); }
    catch (e) { console.error('Cek-senet eklenemedi:', e); }
  }, []);

  const updateCekSenet = useCallback(async (id: string, data: CekSenetFormData) => {
    setCekSenetler(prev => prev.map(c => c.id === id ? { ...c, ...data } : c));
    try { await apiFetch(`/api/cek-senetler/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
    catch (e) { console.error('Cek-senet güncellenemedi:', e); }
  }, []);

  const deleteCekSenet = useCallback(async (id: string) => {
    setCekSenetler(prev => prev.filter(c => c.id !== id));
    try { await apiFetch(`/api/cek-senetler/${id}`, { method: 'DELETE' }); }
    catch (e) { console.error('Cek-senet silinemedi:', e); }
  }, []);

  const updateCekSenetDurum = useCallback(async (id: string, durum: 'bekliyor' | 'odendi' | 'karsiliksiz', bankaId?: string) => {
    const target = cekSenetler.find(c => c.id === id);
    if (!target) return;

    setCekSenetler(prev => prev.map(c => c.id === id ? { ...c, durum } : c));
    try {
      const cleanBankaId = bankaId && bankaId !== 'nakit' ? bankaId : null;
      const res = await apiFetch(`/api/cek-senetler/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ ...target, durum, bankaId: cleanBankaId })
      });
      if (durum === 'odendi' && target.durum !== 'odendi' && res?.cariHareketId) {
        const hTuru: IslemTuru = target.islemTipi === 'alinan' ? 'tahsilat' : 'odeme';
        const today = new Date().toISOString().split('T')[0];
        const yeniHareket: CariHareket = {
          id: res.cariHareketId,
          cariId: target.cariId,
          tarih: today,
          islemTuru: hTuru,
          tutar: Number(target.tutar) || 0,
          aciklama: `${target.tip.toUpperCase()} Ödemesi (${target.belgeNo})`,
          bagliFaturaId: target.id,
          bankaId: cleanBankaId,
          olusturmaTarihi: today
        };
        setCariHareketler(prev => [yeniHareket, ...prev]);
      } else if (target.durum === 'odendi' && durum !== 'odendi') {
        setCariHareketler(prev =>
          prev.filter(
            h => !(h.bagliFaturaId === id && ['tahsilat', 'odeme', 'cek_senet_alinan', 'cek_senet_verilen'].includes(h.islemTuru))
          )
        );
      }
    } catch (e) {
      console.error('Çek/senet durumu güncellenemedi:', e);
    }
  }, [cekSenetler]);

  // ==================== BANKA CRUD ====================

  const addBankaHesabi = useCallback(async (data: BankaHesabiFormData) => {
    const acilis = Number(data.acilisBakiyesi) || 0;
    const yeni: BankaHesabi = { ...data, guncelBakiye: acilis, acilisBakiyesi: acilis, id: 'b' + Date.now().toString() + Math.random().toString(36).substr(2, 5) };
    setBankaHesaplari(prev => [yeni, ...prev]);
    try { await apiFetch('/api/banka-hesaplari', { method: 'POST', body: JSON.stringify(yeni) }); }
    catch (e) { console.error('Banka hesabı eklenemedi:', e); }
  }, []);

  const updateBankaHesabi = useCallback(async (id: string, data: BankaHesabiFormData) => {
    const mevcut = bankaHesaplari.find(b => b.id === id);
    const acilisFarki = (Number(data.acilisBakiyesi) || 0) - (Number(mevcut?.acilisBakiyesi) || 0);
    const yeniGuncel = Number(((Number(mevcut?.guncelBakiye) || 0) + acilisFarki).toFixed(2));
    const finalDataToAPI = { ...data, guncelBakiye: yeniGuncel };

    setBankaHesaplari(prev => prev.map(b => b.id === id ? { ...b, ...data, guncelBakiye: yeniGuncel } : b));
    try { await apiFetch(`/api/banka-hesaplari/${id}`, { method: 'PUT', body: JSON.stringify(finalDataToAPI) }); }
    catch (e) { console.error('Banka hesabı güncellenemedi:', e); }
  }, [bankaHesaplari]);

  const deleteBankaHesabi = useCallback(async (id: string) => {
    setBankaHesaplari(prev => prev.filter(b => b.id !== id));
    try { await apiFetch(`/api/banka-hesaplari/${id}`, { method: 'DELETE' }); }
    catch (e) { console.error('Banka hesabı silinemedi:', e); }
  }, []);

  // ==================== MASRAF KURALLARI CRUD ====================
  const addMasrafKurali = useCallback(async (data: Omit<MasrafKurali, 'id'>) => {
    const yeni: MasrafKurali = {
      ...data,
      id: 'k' + Date.now().toString()
    };
    setMasrafKurallari(prev => [...prev, yeni]);
    try { await apiFetch('/api/masraf-kurallari', { method: 'POST', body: JSON.stringify(yeni) }); }
    catch (e) { console.error('Masraf kuralı eklenemedi:', e); }
  }, []);

  const deleteMasrafKurali = useCallback(async (id: string) => {
    setMasrafKurallari(prev => prev.filter(k => k.id !== id));
    try { await apiFetch(`/api/masraf-kurallari/${id}`, { method: 'DELETE' }); }
    catch (e) { console.error('Masraf kuralı silinemedi:', e); }
  }, []);

  // ==================== KESİLECEK FATURALAR CRUD ====================
  const addKesilecekFatura = useCallback(async (data: Omit<KesilecekFatura, 'id' | 'olusturmaTarihi' | 'durum'>) => {
    const yeni: KesilecekFatura = { ...data, id: 'kf' + Date.now().toString() + Math.random().toString(36).substr(2, 5), olusturmaTarihi: new Date().toISOString().split('T')[0], durum: 'bekliyor' };
    setKesilecekFaturalar(prev => [yeni, ...prev]);
    try { await apiFetch('/api/kesilecek-faturalar', { method: 'POST', body: JSON.stringify(yeni) }); }
    catch (e) { console.error('Kesilecek fatura eklenemedi:', e); }
  }, []);

  const updateKesilecekFatura = useCallback(async (id: string, data: Partial<KesilecekFatura>) => {
    const existingFatura = kesilecekFaturalar.find(f => f.id === id);
    if (!existingFatura) return;
    const fullData = { ...existingFatura, ...data };

    setKesilecekFaturalar(prev => prev.map(f => f.id === id ? fullData : f));
    try {
      // Gerçek SatisFatura oluştuğunda addSatisFatura zaten tekil CariHareket oluşturduğu için
      // burada mükerrer ikinci bir CariHareket kaydı açılmaz.
      await apiFetch(`/api/kesilecek-faturalar/${id}`, { method: 'PUT', body: JSON.stringify(fullData) });
    }
    catch (e) { console.error('Kesilecek fatura güncellenemedi:', e); }
  }, [kesilecekFaturalar]);

  const deleteKesilecekFatura = useCallback(async (id: string) => {
    setKesilecekFaturalar(prev => prev.filter(f => f.id !== id));
    try { await apiFetch(`/api/kesilecek-faturalar/${id}`, { method: 'DELETE' }); }
    catch (e) { console.error('Kesilecek fatura silinemedi:', e); }
  }, []);


  const addGiderKategorisi = useCallback(async (ad: string, muhasebeKodu?: string, id?: string, tip?: 'GIDER' | 'GELIR') => {
    const yeni: GiderKategorisi = { id: id || ('cat' + Date.now().toString()), ad, muhasebeKodu, tip: tip || 'GIDER' };
    setGiderKategorileri(prev => [...prev, yeni]);
    try { await apiFetch('/api/gider-kategorileri', { method: 'POST', body: JSON.stringify(yeni) }); }
    catch (e) { console.error('Kategori eklenemedi:', e); }
  }, []);

  const updateGiderKategorisi = useCallback(async (id: string, data: Partial<GiderKategorisi>) => {
    setGiderKategorileri(prev => prev.map(c => c.id === id ? { ...c, ...data } : c));
    try { await apiFetch(`/api/gider-kategorileri/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
    catch (e) { console.error('Kategori güncellenemedi:', e); }
  }, []);

  const deleteGiderKategorisi = useCallback(async (id: string) => {
    setGiderKategorileri(prev => prev.filter(c => c.id !== id));
    try { await apiFetch(`/api/gider-kategorileri/${id}`, { method: 'DELETE' }); }
    catch (e) { console.error('Kategori silinemedi:', e); }
  }, []);

  const fetchCariler = useCallback(async () => {
    try {
      const res = await apiFetch('/api/cariler');
      if (res.success) {
        setCariler(Array.isArray(res.data) ? res.data : []);
      }
    } catch (e) {
      console.error("fetchCariler error:", e);
    }
  }, []);

  const fetchCariHareketler = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const res = await apiFetch('/api/cari-hareketler');
      if (res?.success) setCariHareketler(res.data || []);
    } catch (e) { console.error("fetchCariHareketler error:", e); }
  }, [isAuthenticated]);


  return {
    cariler,
    setCariler,
    cariHareketler,
    setCariHareketler,
    cekSenetler,
    setCekSenetler,
    bankaHesaplari,
    setBankaHesaplari,
    masrafKurallari,
    setMasrafKurallari,
    kesilecekFaturalar,
    setKesilecekFaturalar,
    giderKategorileri,
    setGiderKategorileri,
    fetchCariler,
    fetchCariHareketler,
    fetchBankaHesaplari,
    addCari,
    updateCari,
    deleteCari,
    addCariHareket,
    addCariHareketBulk,
    updateCariHareket,
    deleteCariHareket,
    deleteCariHareketBulk,
    hesaplaCariBakiye,
    addCekSenet,
    updateCekSenet,
    deleteCekSenet,
    updateCekSenetDurum,
    addBankaHesabi,
    updateBankaHesabi,
    deleteBankaHesabi,
    addMasrafKurali,
    deleteMasrafKurali,
    addKesilecekFatura,
    updateKesilecekFatura,
    deleteKesilecekFatura,
    addGiderKategorisi,
    updateGiderKategorisi,
    deleteGiderKategorisi,
  };
}
