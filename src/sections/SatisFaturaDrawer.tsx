import { useState, useRef, useEffect, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useApp } from '@/context/AppContext';
import { Plus, Trash2, FileText, CheckCircle2, Save, X, Banknote, Sparkles, Loader2, Layers, TrendingUp, Wrench, AlertTriangle } from 'lucide-react';
import { LucaAccountSelect } from '@/components/LucaAccountSelect';
import { PartiSecimModal, type ManualCostOverride } from '@/components/PartiSecimModal';
import type { SatisFaturaFormData } from '@/types';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useQueryClient } from '@tanstack/react-query';
import { useUrunler, useDepolar, STOK_KEYS } from '@/modules/stok/hooks/useStokQuery';
import type { IStokParti, MaliyetDurumu, UrunTipi } from '@/modules/stok/types/stok.types';

const KDV_ORANLARI = ['0', '1', '8', '10', '18', '20'];
const TEVKIFAT_ORANLARI = ['0', '2/10', '3/10', '4/10', '5/10', '7/10', '9/10', '10/10'];

const INITIAL_FORM: SatisFaturaFormData = {
  tcVkn: '',
  ad: '',
  soyad: '',
  adres: '',
  kdvOrani: '20',
  alinanUcret: '',
  faturaTarihi: new Date().toISOString().split('T')[0],
  vadeTarihi: '',
  tevkifatOrani: '0',
  tevkifatKodu: '',
  stopajOrani: '0',
  stopajKodu: '',
  aciklama: ''
};

type StokKalemi = {
  id: string;
  hareketId?: string;
  kalemRef: string;
  urunId: string;
  urunTipi?: UrunTipi;
  depoId?: string;
  birim?: string;
  miktar: number;
  birimFiyat: number;
  urunAdi?: string;
  birimMaliyet?: number | null;
  maliyetDurumu?: MaliyetDurumu;
  manualOverride?: ManualCostOverride | null;
};

type EkMaliyetTuru = 'HIZMET_MALIYETI' | 'TASERON' | 'NAKLIYE' | 'KOMISYON' | 'MONTAJ' | 'PAKETLEME' | 'KURULUM' | 'DIGER';

type EkMaliyetKalemi = {
  id: string;
  persistedId?: string;
  maliyetTuru: EkMaliyetTuru;
  tutar: number;
  aciklama: string;
  tarih: string;
  bagliAlisFaturaId?: string;
  belgeli: boolean;
};

const EK_MALIYET_LABELS: Record<EkMaliyetTuru, string> = {
  HIZMET_MALIYETI: 'Hizmet Maliyeti',
  TASERON: 'Taşeron Hizmeti',
  NAKLIYE: 'Nakliye / Kargo',
  KOMISYON: 'Satış Komisyonu',
  MONTAJ: 'Montaj',
  PAKETLEME: 'Paketleme',
  KURULUM: 'Kurulum',
  DIGER: 'Diğer Doğrudan Gider',
};

type FormEntry = {
  id: number;
  data: SatisFaturaFormData;
  faturaTipi?: 'SATIS' | 'IADE';
  iadeEdilenFaturaId?: string;
  tutarTuru: 'dahil' | 'haric';
  errors: Partial<Record<keyof SatisFaturaFormData, string>>;
  stokKalemleri: StokKalemi[];
  ekMaliyetler?: EkMaliyetKalemi[];
  removedEkMaliyetIds?: string[];
};

type UploadedFile = {
  base64: string;
  mimeType: string;
  name: string;
};

export function SatisFaturaDrawer() {
  const {
    isSatisDrawerOpen,
    closeSatisDrawer,
    addSatisFatura,
    updateSatisFatura,
    cariler,
    satisInitialData,
    satisFaturalari,
    alisFaturalari,
    fetchSatisFaturalari,
    lucaAccounts,
    isIsletmeDefteri,
    apiFetch
  } = useApp();
  const queryClient = useQueryClient();
  const { data: urunler } = useUrunler();
  const { data: depolar = [] } = useDepolar();

  const defaultDepoId = depolar.find((d) => d.varsayilan)?.id || depolar[0]?.id || '';

  // Ürün bazlı açık alış partileri önbelleği (Canlı FIFO maliyet simülasyonu için)
  const [lotsCache, setLotsCache] = useState<Record<string, IStokParti[]>>({});
  const [partiModalTarget, setPartiModalTarget] = useState<{
    formId: number;
    kalem: StokKalemi;
  } | null>(null);

  const normalizeIsoDate = (raw?: string | null): string => {
    const s = String(raw || '').trim();
    if (!s) return new Date().toISOString().split('T')[0];
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    const trMatch = s.match(/^(\d{2})[./-](\d{2})[./-](\d{4})/);
    if (trMatch) return `${trMatch[3]}-${trMatch[2]}-${trMatch[1]}`;
    const parsed = new Date(s);
    if (!isNaN(parsed.getTime())) return parsed.toISOString().split('T')[0];
    return new Date().toISOString().split('T')[0];
  };

  const ensureLotsLoaded = useCallback(async (uId: string) => {
    if (!uId || uId === 'yok') return;
    try {
      const res = await apiFetch(`/api/stok/partiler/${uId}`);
      if (res?.success && Array.isArray(res.data)) {
        setLotsCache((prev) => ({ ...prev, [uId]: res.data }));
      } else {
        setLotsCache((prev) => (prev[uId] ? prev : { ...prev, [uId]: [] }));
      }
    } catch {
      setLotsCache((prev) => (prev[uId] ? prev : { ...prev, [uId]: [] }));
    }
  }, [apiFetch]);

  useEffect(() => {
    if (isSatisDrawerOpen && satisInitialData) {
      let mergedData = {
        ...INITIAL_FORM,
        ...satisInitialData,
        faturaTarihi: normalizeIsoDate((satisInitialData as any).faturaTarihi),
        adres: (satisInitialData as any).adres || '',
      };
      
      // cariId varsa ama VKN/Ad eksikse, cariler listesinden çek
      if (mergedData.cariId && cariler) {
        const cari = cariler.find(c => String(c.id) === String(mergedData.cariId));
        if (cari) {
          if (!mergedData.tcVkn) mergedData.tcVkn = cari.vknTckn || '';
          if (!mergedData.ad) mergedData.ad = cari.unvan || '';
          if (!mergedData.adres) mergedData.adres = cari.adres || '';
        }
      }
      
      // Stok kalemlerini hazırla (kalemRef ve hareketId korunur!)
      let initialStokKalemleri: StokKalemi[] = [];
      const initData = satisInitialData as any;
      if (initData.stokKalemleri && initData.stokKalemleri.length > 0) {
        initialStokKalemleri = initData.stokKalemleri.map((sk: any, idx: number) => {
          const uId = sk.urunId || sk.urun_id || '';
          const matchedUrun = urunler?.find((u) => u.id === uId);
          return {
            id: sk.id || ('sk' + Date.now() + Math.random().toString(36).slice(2)),
            hareketId: sk.hareketId || sk.id || undefined,
            kalemRef: sk.kalemRef || sk.kalem_ref || `${initData.id || 'draft'}:L${idx + 1}`,
            urunId: uId,
            urunTipi: sk.urunTipi || matchedUrun?.urunTipi || 'STOK',
            depoId: sk.depoId || sk.depo_id || initData.depoId || defaultDepoId,
            birim: matchedUrun?.anaBirim || 'Adet',
            miktar: Number(sk.miktar) || 1,
            birimFiyat: Number(sk.satisBirimFiyat ?? sk.birimFiyat ?? sk.birim_fiyat) || 0,
            urunAdi: sk.urunAdi || sk.urun_adi || matchedUrun?.urunAdi || '',
            birimMaliyet: sk.birimMaliyet !== undefined ? sk.birimMaliyet : null,
            maliyetDurumu: sk.maliyetDurumu || 'KESIN',
            manualOverride: null,
          };
        });
      } else if (mergedData.urunId && mergedData.urunId !== 'yok') {
        const urun = urunler?.find(u => u.id === mergedData.urunId);
        initialStokKalemleri = [{
          id: 'sk' + Date.now(),
          kalemRef: `${initData.id || 'draft'}:L1`,
          urunId: mergedData.urunId,
          urunTipi: urun?.urunTipi || 'STOK',
          depoId: (mergedData as any).depoId || defaultDepoId,
          birim: urun?.anaBirim || 'Adet',
          miktar: 1,
          birimFiyat: urun?.birimFiyat || 0,
          urunAdi: urun?.urunAdi || '',
        }];
      }

      initialStokKalemleri.forEach((sk) => {
        if (sk.urunId) void ensureLotsLoaded(sk.urunId);
      });

      const entryId = Date.now();
      setForms([{
        id: entryId,
        data: mergedData,
        faturaTipi: initData.faturaTipi === 'IADE' ? 'IADE' : 'SATIS',
        iadeEdilenFaturaId: initData.iadeEdilenFaturaId || '',
        tutarTuru: 'dahil',
        errors: {},
        stokKalemleri: initialStokKalemleri,
        ekMaliyetler: [],
        removedEkMaliyetIds: [],
      }]);

      // Kayıtlı faturaysa mevcut hizmet/ek maliyetlerini yükle
      if (initData.id) {
        apiFetch(`/api/stok/ek-maliyetler?faturaId=${initData.id}&hedefTipi=SATIS_FATURA`)
          .then((res: any) => {
            if (res?.success && Array.isArray(res.data)) {
              const loaded: EkMaliyetKalemi[] = res.data.map((m: any) => ({
                id: m.id,
                persistedId: m.id,
                maliyetTuru: (m.maliyet_turu || 'HIZMET_MALIYETI') as EkMaliyetTuru,
                tutar: Number(m.tutar) || 0,
                aciklama: m.aciklama || '',
                tarih: m.tarih || mergedData.faturaTarihi,
                bagliAlisFaturaId: m.bagli_alis_fatura_id || '',
                belgeli: m.belgeli !== 0 && m.belgeli !== false,
              }));
              setForms((prev) =>
                prev.map((fp) => (fp.id === entryId ? { ...fp, ekMaliyetler: loaded } : fp))
              );
            }
          })
          .catch(() => {});
      }
    }
  }, [isSatisDrawerOpen, satisInitialData, cariler]);

  const [forms, setForms] = useState<FormEntry[]>([
    { id: Date.now(), data: INITIAL_FORM, tutarTuru: 'dahil', errors: {}, stokKalemleri: [] }
  ]);

  // AI States
  const [isDragging, setIsDragging] = useState(false);
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFile[]>([]);
  const [scanProgress, setScanProgress] = useState<{ current: number, total: number } | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [aiAddedCount, setAiAddedCount] = useState(0);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const getHesaplanan = (f: FormEntry) => {
    const kdvOrani = parseFloat(f.data.kdvOrani) / 100;
    const stopajOrani = parseFloat(f.data.stopajOrani || '0') / 100;
    const girilenTutar = parseFloat(f.data.alinanUcret);

    let tevkifatCarpani = 0;
    if (f.data.tevkifatOrani && f.data.tevkifatOrani !== '0' && f.data.tevkifatOrani.includes('/')) {
      const [pay, payda] = f.data.tevkifatOrani.split('/').map(Number);
      tevkifatCarpani = payda > 0 ? (pay / payda) : 0;
    }

    if (!isNaN(kdvOrani) && !isNaN(girilenTutar) && girilenTutar > 0) {
      let matrah = 0;

      if (f.tutarTuru === 'dahil') {
        const carpan = 1 + kdvOrani - stopajOrani - (kdvOrani * tevkifatCarpani);
        matrah = carpan > 0 ? girilenTutar / carpan : 0;
      } else {
        matrah = girilenTutar;
      }

      const kdvTutari = matrah * kdvOrani;
      const stopajTutari = matrah * stopajOrani;
      const tevkifatTutari = kdvTutari * tevkifatCarpani;
      const netOdenecek = matrah + kdvTutari - stopajTutari - tevkifatTutari;

      return {
        matrah: Math.round(matrah * 100) / 100,
        kdvTutari: Math.round(kdvTutari * 100) / 100,
        stopajTutari: Math.round(stopajTutari * 100) / 100,
        tevkifatTutari: Math.round(tevkifatTutari * 100) / 100,
        toplamNet: Math.round(netOdenecek * 100) / 100,
      };
    }
    return { matrah: 0, kdvTutari: 0, stopajTutari: 0, tevkifatTutari: 0, toplamNet: 0 };
  };

  const updateForm = (id: number, field: keyof SatisFaturaFormData | 'tutarTuru', value: string) => {
    setForms(prev => prev.map(f => {
      if (f.id === id) {
        if (field === 'tutarTuru') return { ...f, tutarTuru: value as 'dahil' | 'haric' };

        const newErrors = { ...f.errors };
        delete newErrors[field as keyof SatisFaturaFormData];

        return { ...f, data: { ...f.data, [field]: value }, errors: newErrors };
      }
      return f;
    }));
  };

  const addNewForm = () => {
    setForms(prev => [...prev, { id: Date.now(), data: { ...INITIAL_FORM, faturaTarihi: prev[0]?.data.faturaTarihi || INITIAL_FORM.faturaTarihi }, tutarTuru: 'dahil', errors: {}, stokKalemleri: [] }]);
  };

  const removeForm = (id: number) => {
    setForms(prev => prev.filter(f => f.id !== id));
  };

  const validateAll = (): boolean => {
    let isValid = true;
    const missingLabels: string[] = [];
    const nextForms = forms.map(f => {
      const e: Partial<Record<keyof SatisFaturaFormData, string>> = {};
      const d = f.data;
      if (!String(d.ad || '').trim()) {
        e.ad = 'Zorunlu';
        if (!missingLabels.includes('Müşteri Ünvanı/Adı')) missingLabels.push('Müşteri Ünvanı/Adı');
      }
      if (!String(d.tcVkn || '').trim() && !(d as any).id) {
        e.tcVkn = 'Zorunlu';
        if (!missingLabels.includes('T.C./VKN')) missingLabels.push('T.C./VKN');
      }
      if (!d.faturaTarihi) {
        e.faturaTarihi = 'Zorunlu';
        if (!missingLabels.includes('Fatura Tarihi')) missingLabels.push('Fatura Tarihi');
      }
      const amountVal = parseFloat(d.alinanUcret);
      if (!d.alinanUcret || isNaN(amountVal) || amountVal <= 0) {
        e.alinanUcret = 'Geçersiz';
        if (!missingLabels.includes('Fatura Tutarı')) missingLabels.push('Fatura Tutarı');
      }

      if (Object.keys(e).length > 0) isValid = false;
      return { ...f, errors: e };
    });
    setForms(nextForms);
    if (!isValid && missingLabels.length > 0) {
      toast.error(`Eksik veya geçersiz alanlar: ${missingLabels.join(', ')}`);
    }
    return isValid;
  };

  const handleClose = () => {
    setForms([{ id: Date.now(), data: INITIAL_FORM, tutarTuru: 'dahil', errors: {}, stokKalemleri: [] }]);
    setUploadedFiles([]);
    setScanProgress(null);
    setAiAddedCount(0);
    setIsScanning(false);
    closeSatisDrawer();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (forms.length === 0) {
      toast.error('Lütfen en az bir belge ekleyin.');
      return;
    }

    if (validateAll()) {
      try {
        for (const f of forms) {
          const hes = getHesaplanan(f);
          const existingId = (f.data as any).id;
          const targetFaturaId = existingId || ('s' + Date.now().toString() + Math.random().toString(36).slice(2, 7));
          const validKalemler = f.stokKalemleri
            .filter(sk => sk.urunId && sk.urunId !== 'yok')
            .map((sk, idx) => ({
              ...sk,
              kalemRef: sk.kalemRef || `${targetFaturaId}:L${idx + 1}`,
              depoId: sk.depoId || defaultDepoId || undefined,
            }));

          const dataToSave: any = {
            ...f.data,
            id: targetFaturaId,
            faturaTipi: f.faturaTipi || 'SATIS',
            iadeEdilenFaturaId: f.faturaTipi === 'IADE' ? (f.iadeEdilenFaturaId || null) : null,
            depoId: validKalemler[0]?.depoId || (f.data as any).depoId || defaultDepoId || undefined,
            alinanUcret: f.data.alinanUcret,
            alinanUcretNet: hes.toplamNet,
            tutarTuru: f.tutarTuru,
            matrah: hes.matrah,
            kdvTutari: hes.kdvTutari,
            tevkifatTutari: hes.tevkifatTutari,
            stopajTutari: hes.stopajTutari,
            dosyaBase64: (f.data as any).dosyaBase64 || '',
            dosyaAdi: (f.data as any).dosyaAdi || '',
            stokKalemleri: validKalemler,
          };

          if (existingId) {
            await updateSatisFatura(existingId, dataToSave);
          } else {
            await addSatisFatura(dataToSave);
          }

          // 1) Silinen ek/hizmet maliyetlerini kaldır
          for (const remId of f.removedEkMaliyetIds || []) {
            await apiFetch(`/api/stok/ek-maliyetler/${remId}`, { method: 'DELETE' });
          }

          // 2) Yeni eklenen ek/hizmet maliyetlerini kaydet
          for (const em of f.ekMaliyetler || []) {
            if (!em.persistedId && em.tutar > 0) {
              await apiFetch('/api/stok/ek-maliyetler', {
                method: 'POST',
                body: JSON.stringify({
                  hedefTipi: 'SATIS_FATURA',
                  faturaId: targetFaturaId,
                  maliyetTuru: em.maliyetTuru,
                  tutar: em.tutar,
                  aciklama: em.aciklama,
                  tarih: em.tarih || f.data.faturaTarihi,
                  bagliAlisFaturaId: em.bagliAlisFaturaId || null,
                  belgeli: em.belgeli,
                }),
              });
            }
          }

          // 3) Yeni faturada (veya yeni satırda) bekleyen manuel parti/maliyet seçimi varsa stok hareketine uygula
          const pendingManualLines = validKalemler.filter((sk) => sk.manualOverride && sk.urunTipi !== 'HIZMET');
          if (pendingManualLines.length > 0) {
            const movRes = await apiFetch(`/api/stok/fatura-hareketleri/${targetFaturaId}`);
            const savedMovs: any[] = Array.isArray(movRes?.data) ? movRes.data : [];
            for (const sk of pendingManualLines) {
              const matchedMov =
                savedMovs.find((m) => m.kalemRef === sk.kalemRef) ||
                savedMovs.find((m) => m.urunId === sk.urunId);
              if (matchedMov && sk.manualOverride) {
                await apiFetch('/api/stok/tahsisler/manuel', {
                  method: 'POST',
                  body: JSON.stringify({
                    cikisHareketId: matchedMov.id,
                    mode: sk.manualOverride.mode,
                    allocations: sk.manualOverride.allocations,
                    manualUnitCost: sk.manualOverride.manualUnitCost,
                    targetDepoId: sk.depoId,
                    approveCrossWarehouseTransfer: sk.manualOverride.approveCrossWarehouseTransfer,
                    aciklama: sk.manualOverride.aciklama,
                  }),
                });
              }
            }
          }
        }

        await fetchSatisFaturalari?.();
        queryClient.invalidateQueries({ queryKey: STOK_KEYS.all });

        toast.success(`${forms.length} adet satış faturası ${forms.some(f => (f.data as any).id) ? 'güncellendi' : 'kaydedildi'}`);
        handleClose();
      } catch (error: any) {
        toast.error('Kayıt sırasında bir hata oluştu: ' + error.message);
      }
    } else {
      toast.error('Lütfen formdaki eksik alanları doldurun.');
    }
  };

  // --- IMAGES & AI ---
  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      await processFiles(Array.from(e.target.files));
    }
  };

  const processFiles = async (files: File[]) => {
    setIsScanning(true);
    try {
      const newFiles: UploadedFile[] = [];
      for (const file of files) {
        const b64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = (e) => resolve(e.target?.result as string);
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        newFiles.push({ base64: b64, mimeType: file.type, name: file.name });
      }
      setUploadedFiles(prev => [...prev, ...newFiles]);
      setAiAddedCount(0);
    } catch (err) {
      toast.error('Dosya işlenirken hata oluştu.');
    } finally {
      setIsScanning(false);
    }
  };

  const scanImage = async () => {
    if (uploadedFiles.length === 0) return;

    setIsScanning(true);
    let totalAdded = 0;
    
    let apiKey = import.meta.env.VITE_GEMINI_API_KEY || '';
    let aiModel = 'gemini-2.5-flash';
    
    try {
      const keyRes = await apiFetch('/api/settings/gemini_api_key');
      if (keyRes && keyRes.value) {
        apiKey = keyRes.value;
      }
      const modelRes = await apiFetch('/api/settings/gemini_model');
      if (modelRes && modelRes.value) {
        aiModel = modelRes.value;
      }
    } catch (keyErr) {
      console.warn('Ayarlardan Gemini API anahtarı alınamadı, yerel değişken kullanılacak:', keyErr);
    }

    const safeModelName = aiModel ? aiModel.trim() : 'gemini-2.5-flash';

    const prompt = `Sen Türkiye Cumhuriyeti Tekdüzen Hesap Planı'na, KDV Kanunu'na ve Türk Vergi Mevzuatı'na tam hâkim uzman bir Mali Müşavirsin (SMMM).
Görevin: Satış faturası ve satış belgelerini bir mali müşavir titizliğiyle analiz etmek ve muhasebe kayıtlarını hazırlamaktır.

Bu dosyada BİRDEN FAZLA ayrı SATIŞ faturası veya fişi olabilir. Lütfen bulduğun TÜM belgeleri çıkar.
Eğer AYNI belgenin içinde KDV oranları parçalanmışsa faturayı kendi içinde farklı oranlara göre böl.
Satış faturası üzerindeki Stopaj (Gelir Vergisi Tevkifatı) veya KDV Tevkifatı varsa bu oranları da tespit et.
Satışlar genel olarak 600 Yurtiçi Satışlar veya 601 Yurtdışı Satışlar, hesaplanan KDV 391, alıcı ise 120 Alıcılar hesabı ile ilişkilendirilir.

ÖNEMLİ: Aşağıdaki LUCA HESAP PLANI listesinden bu faturanın açıklamasına/türüne en uygun "kod"u seçerek "muhasebe_kodu" alanına yaz:
${lucaAccounts.map(a => `${a.kod}: ${a.ad}`).join('\n')}

SADECE geçerli bir JSON döndür:
{
  "faturalar": [
    {
      "ad": "Müşteri adı veya Firma Ünvanının ilk kısmı",
      "soyad": "Firma ise '-' bırakılabilir, şahıs ise soyadı",
      "tcVkn": "bulunabilirse VKN veya T.C. (yoksa boş bırak)",
      "adres": "müşteri adresi",
      "faturaTarihi": "YYYY-MM-DD formatında tarih",
      "tutar": "toplam rakam (noktalı/virgüllü olmadan genel sayı formatı, örn: 120.50)",
      "tutar_tur": "dahil",
      "kdv_orani": "kdv yüzdesi (0, 1, 8, 10, 18, 20 gibi değerler. Bulamazsan 20)",
      "tevkifat_orani": "kdv tevkifat oranı (varsa '2/10', '9/10' gibi kesirli format, yoksa '0')",
      "stopaj_orani": "stopaj kesinti yüzdesi (varsa 20, 10 gibi sadece sayı, yoksa '0')",
      "aciklama": "varsa fatura üzerindeki not veya açıklama",
      "muhasebe_kodu": "Yukarıdaki listeden seçilen en uygun hesap kodu"
    }
  ]
}
Eğer hiçbir belge okunamıyorsa şunu döndür: {"hata": "Belge okunamadı"}`;

    for (let i = 0; i < uploadedFiles.length; i++) {
      const file = uploadedFiles[i];
      setScanProgress({ current: i + 1, total: uploadedFiles.length });
      
      try {
        const rawBase64 = file.base64.split(',')[1];
        let parsed: any = null;

        // 1. Öncelik: Backend Çoklu Sağlayıcı Proxy (/api/ai/analyze-invoice)
        try {
          const proxyRes = await apiFetch('/api/ai/analyze-invoice', {
            method: 'POST',
            body: JSON.stringify({
              prompt,
              mimeType: file.mimeType,
              base64Data: rawBase64
            })
          });
          if (proxyRes && proxyRes.success && proxyRes.data) {
            parsed = proxyRes.data;
          }
        } catch (proxyErr) {
          console.warn('Backend AI proxy yedekleniyor:', proxyErr);
        }

        // 2. Yedek: Doğrudan Gemini API çağrısı
        if (!parsed) {
          if (!apiKey) {
            throw new Error('Yapay zeka anahtarı bulunamadı. Lütfen Ayarlar sekmesinden API anahtarınızı tanımlayın.');
          }
          const aiResponse = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${safeModelName}:generateContent?key=${apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{
                parts: [
                  { text: prompt },
                  { inline_data: { mime_type: file.mimeType, data: rawBase64 } }
                ]
              }],
              generationConfig: { responseMimeType: "application/json" }
            })
          });

          const data = await aiResponse.json();
          if (data.error) throw new Error(data.error.message || 'API Hatası');

          const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
          const clean = text.replace(/```json|```/g, '').trim();
          parsed = JSON.parse(clean);
        }

        if (parsed.hata) {
          toast.error(`${file.name} okunamadı: ${parsed.hata}`);
        } else {
          const fList = parsed.faturalar ? parsed.faturalar : (Array.isArray(parsed) ? parsed : [parsed]);
          
          const newForms: FormEntry[] = fList.map((f: any, idx: number) => {
            const fAd = f.ad || f.ad_soyad || f.adSoyad || f.isim || f.unvan || f.tedarikciAdi || f.tedarikci_adi || f.vendor || f.customer || '';
            const fSoyad = f.soyad || f.soyisim || '-';
            const fTcVkn = f.tcVkn || f.tc_vkn || f.tcVkn || f.tc || f.vkn || f.tckn || f.tedarikciVkn || f.tedarikci_vkn || '';
            const fAdres = f.adres || f.address || 'Adres Bulunamadı';
            const fFaturaTarihi = f.faturaTarihi || f.fatura_tarihi || f.tarih || f.date || INITIAL_FORM.faturaTarihi;
            const fTutar = f.tutar || f.toplam_tutar || f.toplamTutar || f.amount || f.total || '';
            const fTutarTur = f.tutar_tur || f.tutarTuru || f.tutar_type || 'dahil';
            const fKdvOrani = f.kdv_orani || f.kdvOrani || f.kdv || '20';
            const fTevkifatOrani = f.tevkifat_orani || f.tevkifatOrani || f.tevkifat || '0';
            const fStopajOrani = f.stopaj_orani || f.stopajOrani || f.stopaj || '0';
            const fAciklama = f.aciklama || f.note || f.not || '';
            const fMuhasebeKodu = f.muhasebe_kodu || f.muhasebeKodu || f.account_code || f.accountCode || '';

            let matchedCari = (cariler || []).find(c => c && c.vknTckn === fTcVkn && c.vknTckn && c.vknTckn.length > 5);
            if (!matchedCari && fAd) {
              const searchName = fAd.toLowerCase();
              matchedCari = cariler.find(c => c.unvan && c.unvan.toLowerCase().includes(searchName));
            }

            return {
              id: Date.now() + idx + Math.random(),
              tutarTuru: fTutarTur || 'dahil',
              errors: {},
              stokKalemleri: [],
              data: {
                ad: matchedCari ? (matchedCari.unvan || '') : fAd,
                soyad: matchedCari ? '-' : fSoyad,
                tcVkn: matchedCari ? (matchedCari.vknTckn || '') : fTcVkn,
                adres: matchedCari ? (matchedCari.adres || 'Adres Bulunamadı') : fAdres,
                faturaTarihi: fFaturaTarihi,
                vadeTarihi: '',
                alinanUcret: fTutar?.toString() || '',
                kdvOrani: fKdvOrani ? fKdvOrani.toString() : '20',
                tevkifatOrani: fTevkifatOrani?.toString() || '0',
                stopajOrani: fStopajOrani?.toString() || '0',
                aciklama: fAciklama,
                cariId: matchedCari ? matchedCari.id : undefined,
                muhasebeKodu: fMuhasebeKodu,
                dosyaBase64: file.base64,
                dosyaAdi: file.name
              }
            };
          });

          setForms(prev => {
            const hasEmptyInitial = prev.length === 1 && !prev[0].data.tcVkn && !prev[0].data.ad;
            const currentForms = hasEmptyInitial ? [] : [...prev];
            return [...currentForms, ...newForms];
          });
          
          totalAdded += newForms.length;
          setAiAddedCount(prev => prev + newForms.length);
        }
      } catch (err: any) {
        console.error('File index', i, 'error:', err);
        toast.error(`${file.name} okunamadı: ${err.message || 'Bilinmeyen Hata'}`);
      }
    }

    setScanProgress(null);
    setIsScanning(false);
    if (totalAdded > 0) toast.success(`AI tarafından toplam ${totalAdded} adet sonuç PDF/Resimlerden çıkarıldı!`);
  };

  const formatCurrency = (val: number) => {
    const safeVal = isNaN(val) || val === null || val === undefined ? 0 : val;
    return new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY' }).format(safeVal);
  };

  const handleVknChange = (formId: number, val: string) => {
    // Normal update
    updateForm(formId, 'tcVkn', val);
    
    // Check match if length >= 10
    if (val.length >= 10) {
      const matched = cariler.find(c => c.vknTckn === val && c.tip !== 'tedarikci');
      if (matched) {
        setForms(prev => prev.map(f => {
          if (f.id === formId) {
            return {
              ...f,
              data: {
                ...f.data,
                cariId: matched.id,
                ad: matched.unvan || '',
                soyad: '-',
                adres: matched.adres || f.data.adres || ''
              },
              errors: {}
            };
          }
          return f;
        }));
        toast.success(`${matched.unvan} otomatik eşleşti!`, { id: `match-${formId}` });
      }
    }
  };

  const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;
  const round4 = (v: number) => Math.round((Number(v) || 0) * 10000) / 10000;

  const resolveLineCost = (sk: StokKalemi, faturaTarihi: string) => {
    const matchedUrun = urunler?.find((u) => u.id === sk.urunId);
    const tip: UrunTipi = (sk.urunTipi || matchedUrun?.urunTipi || 'STOK') === 'HIZMET' ? 'HIZMET' : 'STOK';
    const qty = Math.max(0, Number(sk.miktar) || 0);

    if (tip === 'HIZMET' || !sk.urunId) {
      return {
        isService: tip === 'HIZMET',
        unitCost: 0,
        totalCost: 0,
        status: 'KESIN' as MaliyetDurumu,
        sourceLabel: tip === 'HIZMET' ? 'Hizmet Kalemi (Stok Düşmez)' : '-',
        otherDepoHasStock: false,
      };
    }

    // 1) Taslakta bekleyen manuel seçim varsa
    if (sk.manualOverride && sk.manualOverride.mode !== 'OTOMATIK_FIFO') {
      const u = round4(sk.manualOverride.realizedUnitCost || 0);
      return {
        isService: false,
        unitCost: u,
        totalCost: round2(qty * u),
        status: 'MANUEL' as MaliyetDurumu,
        sourceLabel:
          sk.manualOverride.mode === 'MANUEL_MALIYET'
            ? 'Manuel Birim Maliyet (Kilitli)'
            : `Manuel Parti (${sk.manualOverride.allocations?.length || 1} parti)`,
        otherDepoHasStock: false,
      };
    }

    // 2) Veritabanında zaten MANUEL kilitli kayıtlı hareket varsa
    if (
      !sk.manualOverride &&
      sk.hareketId &&
      sk.maliyetDurumu === 'MANUEL' &&
      sk.birimMaliyet !== null &&
      sk.birimMaliyet !== undefined
    ) {
      const u = round4(Number(sk.birimMaliyet) || 0);
      return {
        isService: false,
        unitCost: u,
        totalCost: round2(qty * u),
        status: 'MANUEL' as MaliyetDurumu,
        sourceLabel: 'Manuel Kilitli Tahsis',
        otherDepoHasStock: false,
      };
    }

    // 3) Canlı FIFO simülasyonu (lotsCache üzerinden depo bazlı)
    const allLots = lotsCache[sk.urunId];
    if (!allLots) {
      // Partiler henüz yükleniyorsa mevcut kayıtlı maliyeti göster
      if (sk.birimMaliyet !== null && sk.birimMaliyet !== undefined) {
        const u = round4(Number(sk.birimMaliyet) || 0);
        return {
          isService: false,
          unitCost: u,
          totalCost: round2(qty * u),
          status: (sk.maliyetDurumu || 'KESIN') as MaliyetDurumu,
          sourceLabel: 'Otomatik FIFO',
          otherDepoHasStock: false,
        };
      }
      return {
        isService: false,
        unitCost: 0,
        totalCost: 0,
        status: 'BELIRSIZ' as MaliyetDurumu,
        sourceLabel: 'Partiler kontrol ediliyor...',
        otherDepoHasStock: false,
      };
    }

    const effDepo = sk.depoId || defaultDepoId;
    const dateKey = faturaTarihi ? normalizeIsoDate(faturaTarihi) : '9999-12-31';

    // Kayıtlı bir satırsa ve henüz değiştirilmediyse backend'in hesapladığı kesin FIFO değerini koru
    if (
      sk.hareketId &&
      !sk.manualOverride &&
      sk.birimMaliyet !== null &&
      sk.birimMaliyet !== undefined &&
      sk.maliyetDurumu
    ) {
      const u = round4(Number(sk.birimMaliyet) || 0);
      const otherHas = allLots.some((l) => effDepo && l.depoId !== effDepo && l.kalanMiktar > 0);
      return {
        isService: false,
        unitCost: u,
        totalCost: round2(qty * u),
        status: sk.maliyetDurumu,
        sourceLabel:
          sk.maliyetDurumu === 'KESIN'
            ? 'Otomatik FIFO'
            : sk.maliyetDurumu === 'TAHMINI'
            ? 'Tahmini Maliyet (Yetersiz Stok)'
            : 'Maliyet Belirsiz (Alış Yok)',
        otherDepoHasStock: sk.maliyetDurumu !== 'KESIN' && otherHas,
      };
    }

    const depoLots = allLots.filter(
      (l) => (!effDepo || l.depoId === effDepo) && l.kalanMiktar > 0 && String(l.tarih || '').slice(0, 10) <= dateKey
    );
    const otherDepoHasStock = allLots.some((l) => effDepo && l.depoId !== effDepo && l.kalanMiktar > 0);

    let need = qty;
    let totalCost = 0;
    const usedLabels: string[] = [];
    let hasTahmini = false;
    let hasBelirsiz = false;

    for (const lot of depoLots) {
      if (need <= 0.0001) break;
      const take = Math.min(lot.kalanMiktar, need);
      totalCost = round2(totalCost + round2(take * lot.birimMaliyet));
      need = round4(need - take);
      usedLabels.push(lot.belgeNo || lot.tip);
      if (lot.maliyetDurumu === 'TAHMINI') hasTahmini = true;
      if (lot.maliyetDurumu === 'BELIRSIZ') hasBelirsiz = true;
    }

    if (need > 0.0001) {
      // Son bilinen alış maliyetinden tahmini hesapla
      const knownLots = [...allLots].filter((l) => l.birimMaliyet > 0);
      const lastKnown = knownLots.length > 0 ? knownLots[knownLots.length - 1].birimMaliyet : 0;
      if (lastKnown > 0) {
        totalCost = round2(totalCost + round2(need * lastKnown));
        hasTahmini = true;
      } else {
        hasBelirsiz = true;
      }
    }

    const unitCost = qty > 0 ? round4(totalCost / qty) : 0;
    const status: MaliyetDurumu = hasBelirsiz ? 'BELIRSIZ' : hasTahmini ? 'TAHMINI' : 'KESIN';
    const sourceLabel =
      status === 'KESIN'
        ? `Otomatik FIFO (${usedLabels.length > 1 ? `${usedLabels.length} parti` : usedLabels[0] || 'Parti'})`
        : status === 'TAHMINI'
        ? `Tahmini (${need > 0.0001 ? 'Eksi Stok' : 'Tahmini Parti'})`
        : 'Maliyet Belirsiz (Alış Yok)';

    return {
      isService: false,
      unitCost,
      totalCost,
      status,
      sourceLabel,
      otherDepoHasStock: status !== 'KESIN' && otherDepoHasStock,
    };
  };

  const handleApplyPartiOverride = async (override: ManualCostOverride) => {
    if (!partiModalTarget) return;
    const { formId, kalem } = partiModalTarget;

    // Kayıtlı hareket varsa ve miktar değişmediyse doğrudan sunucuya da uygula, aksi halde fatura kaydında uygulanmak üzere satırda tut
    if (kalem.hareketId) {
      try {
        const res = await apiFetch('/api/stok/tahsisler/manuel', {
          method: 'POST',
          body: JSON.stringify({
            cikisHareketId: kalem.hareketId,
            mode: override.mode,
            allocations: override.allocations,
            manualUnitCost: override.manualUnitCost,
            targetDepoId: kalem.depoId || defaultDepoId,
            approveCrossWarehouseTransfer: override.approveCrossWarehouseTransfer,
            aciklama: override.aciklama,
          }),
        });
        if (res?.success) {
          await ensureLotsLoaded(kalem.urunId);
          setForms((prev) =>
            prev.map((fp) =>
              fp.id === formId
                ? {
                    ...fp,
                    stokKalemleri: fp.stokKalemleri.map((s) =>
                      s.id === kalem.id
                        ? {
                            ...s,
                            manualOverride: override.mode === 'OTOMATIK_FIFO' ? null : override,
                            maliyetDurumu: override.mode === 'OTOMATIK_FIFO' ? 'KESIN' : 'MANUEL',
                            birimMaliyet:
                              override.mode === 'OTOMATIK_FIFO' ? null : override.realizedUnitCost,
                          }
                        : s
                    ),
                  }
                : fp
            )
          );
          toast.success(
            override.mode === 'OTOMATIK_FIFO'
              ? 'Otomatik FIFO maliyetine dönüldü.'
              : 'Manuel parti/maliyet seçimi kilitlendi.'
          );
          return;
        }
      } catch {
        // Miktar değişmişse aşağıda taslak override olarak saklanır ve Kaydet'te uygulanır
      }
    }

    setForms((prev) =>
      prev.map((fp) =>
        fp.id === formId
          ? {
              ...fp,
              stokKalemleri: fp.stokKalemleri.map((s) =>
                s.id === kalem.id
                  ? {
                      ...s,
                      manualOverride: override,
                      maliyetDurumu: override.mode === 'OTOMATIK_FIFO' ? 'KESIN' : 'MANUEL',
                      birimMaliyet: override.mode === 'OTOMATIK_FIFO' ? null : override.realizedUnitCost,
                    }
                  : s
              ),
            }
          : fp
      )
    );
    toast.info('Maliyet seçimi satıra eklendi; faturayı kaydettiğinizde kalıcı olarak kilitlenecektir.');
  };

  return (
    <Sheet open={isSatisDrawerOpen} onOpenChange={handleClose}>
      <SheetContent className="w-full sm:max-w-2xl overflow-y-auto" side="right">
        <SheetHeader className="pb-4 border-b">
          <SheetTitle className="flex items-center gap-2 text-xl">
            <Banknote className="w-5 h-5 text-primary" />
            Yeni Satış Faturası Girişi
          </SheetTitle>
          <SheetDescription>
            Satış faturalarınızı (PDF/Resim) toplu yükleyebilir, manuel satır ekleyebilir ve Tevkifat/Stopaj oranlarını belirleyebilirsiniz.
          </SheetDescription>
        </SheetHeader>

        <div className="py-6 space-y-6">
          {/* AI UPLOAD ZONE */}
          <div className="space-y-3">
            {uploadedFiles.length === 0 ? (
              <div
                className={cn(
                  "border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-colors relative",
                  isDragging ? "border-indigo-500 bg-indigo-50/50" : "border-slate-200 hover:border-indigo-400 hover:bg-slate-50"
                )}
                onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  if (e.dataTransfer.files?.length > 0) processFiles(Array.from(e.dataTransfer.files));
                }}
                onClick={() => fileInputRef.current?.click()}
              >
                <input type="file" ref={fileInputRef} className="hidden" accept="image/*,application/pdf" multiple onChange={handleFileChange} />
                <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mx-auto mb-3">
                  <FileText className="w-6 h-6 text-slate-500" />
                </div>
                <h4 className="font-semibold text-slate-900">PDF veya Resim (Fatura/Fiş) Yükleyin</h4>
                <p className="text-sm text-slate-500 mt-1">Gelişmiş AI modeli birden fazla PDF ve resmi anında okur!</p>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                  {uploadedFiles.map((file, idx) => (
                    <div key={idx} className="relative border rounded-lg overflow-hidden bg-slate-50 group aspect-square flex items-center justify-center">
                      {file.mimeType === 'application/pdf' ? (
                        <div className="flex flex-col items-center justify-center p-2 text-center">
                          <FileText className="w-8 h-8 text-red-400 mb-1" />
                          <p className="text-xs font-medium text-slate-600 truncate w-full px-2">{file.name}</p>
                        </div>
                      ) : (
                        <img src={file.base64} alt={file.name} className="w-full h-full object-cover" />
                      )}
                      
                      <div className="absolute top-1 right-1 opacity-0 group-hover:opacity-100 transition-opacity">
                        <Button type="button" size="icon" variant="destructive" className="h-6 w-6 rounded-full shadow-sm" onClick={(e) => {
                          e.stopPropagation();
                          setUploadedFiles(prev => prev.filter((_, i) => i !== idx));
                        }}>
                          <X className="w-3 h-3" />
                        </Button>
                      </div>
                    </div>
                  ))}
                  
                  {/* Add more button */}
                  <div 
                    onClick={() => fileInputRef.current?.click()}
                    className="border-2 border-dashed border-slate-200 rounded-lg flex flex-col items-center justify-center cursor-pointer hover:border-indigo-400 hover:bg-slate-50 transition-colors aspect-square"
                  >
                    <Plus className="w-6 h-6 text-slate-400 mb-1" />
                    <span className="text-xs text-slate-500 font-medium">Dosya Ekle</span>
                    <input type="file" ref={fileInputRef} className="hidden" accept="image/*,application/pdf" multiple onChange={handleFileChange} />
                  </div>
                </div>

                {aiAddedCount === 0 && (
                  <div className="flex justify-center">
                    <Button
                      type="button"
                      onClick={scanImage}
                      disabled={isScanning}
                      className="bg-indigo-600 hover:bg-indigo-700 text-white shadow-lg font-semibold rounded-full px-8 py-6 text-lg"
                    >
                      {isScanning ? (
                        <>
                          <Loader2 className="w-5 h-5 mr-3 animate-spin" />
                          {scanProgress ? `Diziliyor (${scanProgress.current}/${scanProgress.total})...` : 'Analiz Ediliyor...'}
                        </>
                      ) : (
                        <>
                          <Sparkles className="w-5 h-5 mr-3" />
                          Tümünü Analiz Et ({uploadedFiles.length} Dosya)
                        </>
                      )}
                    </Button>
                  </div>
                )}
              </div>
            )}

            {aiAddedCount > 0 && (
              <div className="bg-emerald-50 border border-emerald-100 rounded-lg p-4 flex items-start gap-3">
                <CheckCircle2 className="w-6 h-6 text-emerald-600 shrink-0" />
                <div className="text-sm text-emerald-900">
                  <span className="font-semibold text-base block mb-1">Tarama tamamlandı!</span> 
                  Yüklediğiniz dosyalardan toplam <b>{aiAddedCount} adet</b> satış faturası çıkarıldı.
                </div>
              </div>
            )}
          </div>

          <form onSubmit={handleSubmit} className="space-y-6">
            <div className="space-y-8">
              {forms.map((form, index) => {
                const hes = getHesaplanan(form);
                const isMultiple = forms.length > 1;

                return (
                  <div key={form.id} className="bg-white border rounded-xl p-4 shadow-sm relative group">
                    {isMultiple && (
                      <div className="absolute top-2 right-2">
                        <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-red-400 hover:text-red-600 hover:bg-red-50" onClick={() => removeForm(form.id)}>
                          <Trash2 className="w-4 h-4" />
                        </Button>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 mb-4 pb-2 border-b">
                      <h3 className="text-sm font-bold text-slate-400 uppercase">
                        Satış Belgesi #{index + 1}
                      </h3>
                      <div className="flex items-center gap-1 bg-slate-100 p-0.5 rounded-lg">
                        {(['SATIS', 'IADE'] as const).map((ft) => (
                          <button
                            key={ft}
                            type="button"
                            onClick={() =>
                              setForms((prev) =>
                                prev.map((fp) => (fp.id === form.id ? { ...fp, faturaTipi: ft } : fp))
                              )
                            }
                            className={cn(
                              'px-2.5 py-1 rounded-md text-[11px] font-semibold transition-all',
                              (form.faturaTipi || 'SATIS') === ft
                                ? ft === 'IADE'
                                  ? 'bg-rose-600 text-white shadow-xs'
                                  : 'bg-white text-slate-900 shadow-xs'
                                : 'text-slate-500 hover:text-slate-800'
                            )}
                          >
                            {ft === 'SATIS' ? 'Normal Satış' : 'Satış İadesi'}
                          </button>
                        ))}
                      </div>
                    </div>

                    {form.faturaTipi === 'IADE' && (
                      <div className="mb-4 p-2.5 rounded-lg bg-rose-50/70 border border-rose-200 space-y-1.5">
                        <Label className="text-xs font-semibold text-rose-800">
                          ↩️ İade Edilen Orijinal Satış Faturası (Maliyet Bağlantısı)
                        </Label>
                        <select
                          value={form.iadeEdilenFaturaId || ''}
                          onChange={(e) =>
                            setForms((prev) =>
                              prev.map((fp) =>
                                fp.id === form.id ? { ...fp, iadeEdilenFaturaId: e.target.value } : fp
                              )
                            )
                          }
                          className="w-full h-8 rounded-md border border-rose-200 bg-white px-2 text-xs"
                        >
                          <option value="">-- Bağlantısız (Son Çıkış Maliyetiyle Tahmini Geri Al) --</option>
                          {(satisFaturalari || [])
                            .filter((sf) => sf.id !== (form.data as any).id && (sf as any).faturaTipi !== 'IADE')
                            .slice(0, 100)
                            .map((sf) => (
                              <option key={sf.id} value={sf.id}>
                                {sf.faturaTarihi} • {sf.faturaNo || 'No Yok'} • {sf.ad} ({formatCurrency(sf.matrah || sf.alinanUcret)})
                              </option>
                            ))}
                        </select>
                        <p className="text-[10px] text-rose-700">
                          Orijinal satış seçildiğinde iade edilen ürünler satış fiyatıyla değil, orijinal satışın gerçek FIFO maliyetiyle stoğa geri girer.
                        </p>
                      </div>
                    )}

                    <div className="mb-4">
                      <Label className="text-xs font-medium text-indigo-600 mb-1 block">Kayıtlı Cari Seç (Otomatik Doldur)</Label>
                        <Select
                          value={String(form.data.cariId ?? 'yok')}
                          onValueChange={(val) => {
                            if (val === 'yok') {
                              setForms(prev => prev.map(fp => fp.id === form.id ? { ...fp, data: { ...fp.data, cariId: undefined } } : fp));
                              return;
                            }
                            const c = (cariler || []).find(x => String(x.id ?? '') === val);
                            if (c) {
                              setForms(prev => prev.map(fp => {
                              if (fp.id === form.id) {
                                return {
                                  ...fp,
                                  data: {
                                    ...fp.data,
                                    cariId: c.id,
                                    ad: c.unvan,
                                    soyad: '-',
                                    tcVkn: c.vknTckn,
                                    adres: c.adres || fp.data.adres
                                  },
                                  errors: {}
                                };
                              }
                              return fp;
                            }));
                          }
                        }}
                      >
                        <SelectTrigger className="w-full h-9 bg-indigo-50/30 border-indigo-100">
                          <SelectValue placeholder="Müşterilerinizden seçin..." />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="yok" className="text-slate-500 font-medium">-- Serbest Devam Et --</SelectItem>
                          {(cariler || []).filter(c => c && c.tip !== 'tedarikci').map((c, idx) => (
                             <SelectItem key={c.id !== undefined && c.id !== null ? String(c.id) : `cari-${idx}`} value={String(c.id ?? '')}>
                               {String(c.unvan ?? 'Bilinmiyor')} ({String(c.vknTckn ?? '')})
                             </SelectItem>
                           ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="grid grid-cols-2 gap-4 mb-4">
                      <div className="space-y-2">
                        <Label className="text-xs font-medium text-slate-500">Müşteri Adı / Ünvan İlk Kısım<span className="text-red-500">*</span></Label>
                        <Input value={form.data.ad} onChange={(e) => updateForm(form.id, 'ad', e.target.value)} className={form.errors.ad ? 'border-red-500 h-9' : 'h-9'} />
                      </div>
                      <div className="space-y-2">
                        <Label className="text-xs font-medium text-slate-500">Soyadı (Firma ise - bırakın)</Label>
                        <Input value={form.data.soyad} onChange={(e) => updateForm(form.id, 'soyad', e.target.value)} className={form.errors.soyad ? 'border-red-500 h-9' : 'h-9'} />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
                      <div className="space-y-2">
                        <Label className="text-xs font-medium text-slate-500">VKN / T.C. <span className="text-red-500">*</span></Label>
                        <Input value={form.data.tcVkn} onChange={(e) => handleVknChange(form.id, e.target.value)} className={form.errors.tcVkn ? 'border-red-500 h-9' : 'h-9'} />
                      </div>
                      <div className="space-y-2">
                        <Label className="text-xs font-medium text-slate-500">Belge / Fatura No <span className="text-slate-400 text-[10px]">(Opsiyonel)</span></Label>
                        <Input value={form.data.faturaNo || ''} onChange={(e) => updateForm(form.id, 'faturaNo', e.target.value)} className="h-9" placeholder="Örn: ABC20230001" />
                      </div>
                      <div className="space-y-2">
                        <Label className="text-xs font-medium text-slate-500">Fatura Tarihi <span className="text-red-500">*</span></Label>
                        <Input type="date" value={form.data.faturaTarihi} onChange={(e) => updateForm(form.id, 'faturaTarihi', e.target.value)} className={form.errors.faturaTarihi ? 'border-red-500 h-9' : 'h-9'} />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-4 mb-4">
                      <div className="space-y-2">
                        <Label className="text-xs font-medium text-slate-500">Adres <span className="text-red-500">*</span></Label>
                        <Textarea value={form.data.adres} onChange={(e) => updateForm(form.id, 'adres', e.target.value)} className={cn("min-h-[50px] resize-none", form.errors.adres && 'border-red-500')} />
                      </div>
                      <div className="space-y-2">
                        <Label className="text-xs font-medium text-slate-500">Vade Tarihi (Opsiyonel)</Label>
                        <Input type="date" value={form.data.vadeTarihi || ''} onChange={(e) => updateForm(form.id, 'vadeTarihi', e.target.value)} className="h-9" />
                      </div>
                    </div>

                    <div className="space-y-2 mb-4">
                      <Label className="text-xs font-medium text-slate-500">Fatura Açıklaması / Not</Label>
                      <Input value={form.data.aciklama} onChange={(e) => updateForm(form.id, 'aciklama', e.target.value)} placeholder="Örn: 2024 Mart ayı hakediş bedeli" className="h-9" />
                    </div>

                    {/* Luca Muhasebe Kodu Seçimi (Sadece Bilanço Esası için) */}
                    {!isIsletmeDefteri && (
                      <div className="space-y-2 mb-4">
                        <Label className="text-xs font-semibold text-indigo-700">🔍 Luca Muhasebe Kodu</Label>
                        <LucaAccountSelect 
                          value={form.data.muhasebeKodu || ''} 
                          onChange={(val) => updateForm(form.id, 'muhasebeKodu', val)}
                          placeholder="Ana hesap kodu seçin (örn: 600.01.001)..."
                        />
                      </div>
                    )}

                    {/* Stok & Hizmet Kalemleri - Depo, FIFO Maliyet Kaynağı, Manuel Parti Seçimi ve Satır Kârı */}
                    <div className="mb-4 p-3 bg-emerald-50/50 border border-emerald-100 rounded-lg space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Label className="text-xs font-semibold text-emerald-800">📦 Stok & Hizmet Kalemleri (FIFO Maliyet & Kâr)</Label>
                        <div className="flex items-center gap-1.5">
                          {form.stokKalemleri.some((s) => s.miktar > 0 && s.birimFiyat > 0) && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 text-[11px] text-indigo-700 hover:bg-indigo-50"
                              onClick={() => {
                                const sumNet = round2(
                                  form.stokKalemleri.reduce((acc, s) => acc + (Number(s.miktar) || 0) * (Number(s.birimFiyat) || 0), 0)
                                );
                                if (sumNet > 0) {
                                  setForms((prev) =>
                                    prev.map((fp) =>
                                      fp.id === form.id
                                        ? { ...fp, tutarTuru: 'haric', data: { ...fp.data, alinanUcret: String(sumNet) } }
                                        : fp
                                    )
                                  );
                                  toast.info(`Kalemlerin KDV hariç toplamı (${formatCurrency(sumNet)}) Brüt Matrah olarak aktarıldı.`);
                                }
                              }}
                            >
                              Toplamı Matraha Aktar
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs gap-1 border-emerald-200 text-emerald-700 hover:bg-emerald-100"
                            onClick={() => {
                              const newRef = `L_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                              setForms(prev => prev.map(fp => fp.id === form.id ? {
                                ...fp,
                                stokKalemleri: [
                                  ...fp.stokKalemleri,
                                  {
                                    id: 'sk' + Date.now(),
                                    kalemRef: newRef,
                                    urunId: '',
                                    urunTipi: 'STOK',
                                    depoId: defaultDepoId,
                                    birim: 'Adet',
                                    miktar: 1,
                                    birimFiyat: 0,
                                  }
                                ]
                              } : fp));
                            }}
                          >
                            <Plus className="w-3 h-3" /> Kalem Ekle
                          </Button>
                        </div>
                      </div>

                      {form.stokKalemleri.length === 0 ? (
                        <p className="text-[10px] text-slate-400 italic">Henüz ürün/hizmet kalemi eklenmedi. FIFO stok düşümü ve kâr hesabı için yukarıdan kalem ekleyebilirsiniz.</p>
                      ) : (
                        <div className="space-y-2.5">
                          {form.stokKalemleri.map((sk) => {
                            const costInfo = resolveLineCost(sk, form.data.faturaTarihi);
                            const lineNetSales = round2((Number(sk.miktar) || 0) * (Number(sk.birimFiyat) || 0));
                            const lineGrossProfit = round2(lineNetSales - costInfo.totalCost);

                            return (
                              <div key={sk.id} className="bg-white rounded-lg border border-emerald-200/80 p-2.5 space-y-2 shadow-2xs">
                                <div className="flex flex-wrap items-center gap-2">
                                  {/* Ürün / Hizmet Seçimi */}
                                  <div className="flex-1 min-w-[180px]">
                                    <Select
                                      value={sk.urunId || 'yok'}
                                      onValueChange={(val) => {
                                        const selectedUrun = urunler?.find(u => u.id === val);
                                        if (val && val !== 'yok') void ensureLotsLoaded(val);
                                        setForms(prev => prev.map(fp => fp.id === form.id ? {
                                          ...fp,
                                          stokKalemleri: fp.stokKalemleri.map(s => s.id === sk.id ? {
                                            ...s,
                                            urunId: val === 'yok' ? '' : val,
                                            urunTipi: selectedUrun?.urunTipi || 'STOK',
                                            birim: selectedUrun?.anaBirim || 'Adet',
                                            depoId: s.depoId || defaultDepoId,
                                            birimFiyat: selectedUrun?.birimFiyat || s.birimFiyat,
                                            urunAdi: selectedUrun?.urunAdi || '',
                                            birimMaliyet: null,
                                            maliyetDurumu: 'KESIN',
                                            manualOverride: null,
                                          } : s)
                                        } : fp));
                                      }}
                                    >
                                      <SelectTrigger className="h-8 text-xs bg-white">
                                        <SelectValue placeholder="Ürün veya hizmet seçin..." />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value="yok">-- Seçin --</SelectItem>
                                        {urunler?.map(u => (
                                          <SelectItem key={u.id} value={u.id}>
                                            {u.urunTipi === 'HIZMET' ? '🛠️ ' : '📦 '}
                                            {u.urunAdi || 'İsimsiz'} ({u.stokKodu})
                                          </SelectItem>
                                        ))}
                                      </SelectContent>
                                    </Select>
                                  </div>

                                  {/* Tür Rozeti */}
                                  {sk.urunId && (
                                    <Badge
                                      variant="outline"
                                      className={cn(
                                        'text-[10px] px-1.5 py-0 h-6',
                                        costInfo.isService
                                          ? 'border-indigo-300 bg-indigo-50 text-indigo-700'
                                          : 'border-emerald-300 bg-emerald-50 text-emerald-700'
                                      )}
                                    >
                                      {costInfo.isService ? 'HİZMET' : 'STOK'}
                                    </Badge>
                                  )}

                                  {/* Depo Seçimi (Yalnızca STOK satırları için) */}
                                  {!costInfo.isService && depolar.length > 0 && (
                                    <select
                                      value={sk.depoId || defaultDepoId}
                                      onChange={(e) => {
                                        const nextDepo = e.target.value;
                                        setForms(prev => prev.map(fp => fp.id === form.id ? {
                                          ...fp,
                                          stokKalemleri: fp.stokKalemleri.map(s => s.id === sk.id ? {
                                            ...s,
                                            depoId: nextDepo,
                                            birimMaliyet: null,
                                            manualOverride: null,
                                          } : s)
                                        } : fp));
                                      }}
                                      className="h-8 rounded-md border border-slate-200 bg-slate-50 px-2 text-xs text-slate-700 max-w-[130px]"
                                      title="Çıkış yapılacak depo"
                                    >
                                      {depolar.map((d) => (
                                        <option key={d.id} value={d.id}>{d.ad}</option>
                                      ))}
                                    </select>
                                  )}

                                  {/* Miktar + Birim */}
                                  <div className="w-24 flex items-center gap-1">
                                    <Input
                                      type="number"
                                      min="0.01"
                                      step="0.01"
                                      value={sk.miktar}
                                      onChange={(e) => {
                                        const nextQty = parseFloat(e.target.value) || 0;
                                        setForms(prev => prev.map(fp => fp.id === form.id ? {
                                          ...fp,
                                          stokKalemleri: fp.stokKalemleri.map(s => s.id === sk.id ? {
                                            ...s,
                                            miktar: nextQty,
                                            birimMaliyet: null,
                                            manualOverride: null,
                                          } : s)
                                        } : fp));
                                      }}
                                      className="h-8 text-xs px-2"
                                      placeholder="Miktar"
                                      title="Miktar"
                                    />
                                    <span className="text-[10px] text-slate-400 shrink-0">{sk.birim || 'Ad'}</span>
                                  </div>

                                  {/* Satış Birim Fiyatı (KDV Hariç) */}
                                  <div className="w-28">
                                    <Input
                                      type="number"
                                      min="0"
                                      step="0.01"
                                      value={sk.birimFiyat || ''}
                                      onChange={(e) => {
                                        setForms(prev => prev.map(fp => fp.id === form.id ? {
                                          ...fp,
                                          stokKalemleri: fp.stokKalemleri.map(s => s.id === sk.id ? { ...s, birimFiyat: parseFloat(e.target.value) || 0 } : s)
                                        } : fp));
                                      }}
                                      className="h-8 text-xs px-2"
                                      placeholder="Satış B.Fiyat"
                                      title="KDV Hariç Satış Birim Fiyatı"
                                    />
                                  </div>

                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    className="h-8 w-8 text-red-400 hover:text-red-600 hover:bg-red-50 shrink-0"
                                    onClick={() => {
                                      setForms(prev => prev.map(fp => fp.id === form.id ? {
                                        ...fp,
                                        stokKalemleri: fp.stokKalemleri.filter(s => s.id !== sk.id)
                                      } : fp));
                                    }}
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </Button>
                                </div>

                                {/* Maliyet Kaynağı, Birim/Toplam Maliyet, Satır Kârı ve Parti Değiştir Butonu */}
                                {sk.urunId && (
                                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-slate-100 text-[11px]">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      {!costInfo.isService ? (
                                        <>
                                          <Badge
                                            variant="outline"
                                            className={cn(
                                              'text-[10px] px-1.5 py-0 font-semibold',
                                              costInfo.status === 'KESIN'
                                                ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                                                : costInfo.status === 'MANUEL'
                                                ? 'border-indigo-300 bg-indigo-50 text-indigo-800'
                                                : costInfo.status === 'TAHMINI'
                                                ? 'border-amber-300 bg-amber-50 text-amber-800'
                                                : 'border-rose-300 bg-rose-50 text-rose-800'
                                            )}
                                          >
                                            {costInfo.status} • {costInfo.sourceLabel}
                                          </Badge>
                                          {costInfo.otherDepoHasStock && (
                                            <span className="text-[10px] text-amber-700 flex items-center gap-0.5">
                                              <AlertTriangle className="w-3 h-3" /> Diğer depoda stok var
                                            </span>
                                          )}
                                        </>
                                      ) : (
                                        <span className="text-indigo-600 text-[10px]">
                                          🛠️ Hizmet maliyeti varsa aşağıdaki "Hizmet & Ek Maliyetler" bölümünden girebilirsiniz.
                                        </span>
                                      )}
                                    </div>

                                    {!costInfo.isService && (
                                      <div className="flex flex-wrap items-center gap-2.5 ml-auto font-mono">
                                        <span className="text-slate-500">
                                          B.Maliyet: <strong className="text-slate-800">{formatCurrency(costInfo.unitCost)}</strong>
                                        </span>
                                        <span className="text-slate-500">
                                          Top.Maliyet: <strong className="text-slate-900">{formatCurrency(costInfo.totalCost)}</strong>
                                        </span>
                                        {lineNetSales > 0 && (
                                          <span className={lineGrossProfit >= 0 ? 'text-emerald-700 font-semibold' : 'text-rose-600 font-semibold'}>
                                            Kâr: {formatCurrency(lineGrossProfit)}
                                          </span>
                                        )}
                                        {form.faturaTipi !== 'IADE' && (
                                          <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            onClick={() => setPartiModalTarget({ formId: form.id, kalem: sk })}
                                            className="h-6 px-2 text-[10px] border-indigo-200 text-indigo-700 hover:bg-indigo-50 font-sans"
                                          >
                                            <Layers className="w-3 h-3 mr-1" />
                                            Değiştir
                                          </Button>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* Hizmet Maliyetleri & Ek Doğrudan Maliyetler (Nakliye, Komisyon, Taşeron, Montaj vb.) */}
                    <div className="mb-4 p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2.5">
                      <div className="flex items-center justify-between">
                        <Label className="text-xs font-semibold text-slate-700 flex items-center gap-1.5">
                          <Wrench className="w-3.5 h-3.5 text-indigo-600" />
                          Hizmet & Ek Doğrudan Maliyetler (Kârlılık Hesabı İçin Opsiyonel)
                        </Label>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs gap-1 bg-white"
                          onClick={() => {
                            const newEm: EkMaliyetKalemi = {
                              id: 'em_' + Date.now() + Math.random().toString(36).slice(2, 5),
                              maliyetTuru: form.stokKalemleri.some((s) => s.urunTipi === 'HIZMET') ? 'HIZMET_MALIYETI' : 'NAKLIYE',
                              tutar: 0,
                              aciklama: '',
                              tarih: form.data.faturaTarihi,
                              bagliAlisFaturaId: '',
                              belgeli: true,
                            };
                            setForms((prev) =>
                              prev.map((fp) =>
                                fp.id === form.id ? { ...fp, ekMaliyetler: [...(fp.ekMaliyetler || []), newEm] } : fp
                              )
                            );
                          }}
                        >
                          <Plus className="w-3 h-3" /> Hizmet / Ek Maliyet Ekle
                        </Button>
                      </div>

                      {(form.ekMaliyetler || []).length > 0 && (
                        <div className="space-y-2">
                          {(form.ekMaliyetler || []).map((em) => (
                            <div key={em.id} className="bg-white p-2 rounded-md border border-slate-200 space-y-2">
                              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                                <div className="sm:col-span-3">
                                  <select
                                    value={em.maliyetTuru}
                                    disabled={Boolean(em.persistedId)}
                                    onChange={(e) => {
                                      const val = e.target.value as EkMaliyetTuru;
                                      setForms((prev) =>
                                        prev.map((fp) =>
                                          fp.id === form.id
                                            ? {
                                                ...fp,
                                                ekMaliyetler: (fp.ekMaliyetler || []).map((x) =>
                                                  x.id === em.id ? { ...x, maliyetTuru: val } : x
                                                ),
                                              }
                                            : fp
                                        )
                                      );
                                    }}
                                    className="w-full h-8 rounded-md border border-slate-200 px-2 text-xs bg-white"
                                  >
                                    {Object.entries(EK_MALIYET_LABELS).map(([k, lbl]) => (
                                      <option key={k} value={k}>{lbl}</option>
                                    ))}
                                  </select>
                                </div>
                                <div className="sm:col-span-3">
                                  <Input
                                    type="number"
                                    min="0"
                                    step="0.01"
                                    disabled={Boolean(em.persistedId)}
                                    value={em.tutar || ''}
                                    placeholder="KDV Hariç Tutar"
                                    onChange={(e) => {
                                      const val = parseFloat(e.target.value) || 0;
                                      setForms((prev) =>
                                        prev.map((fp) =>
                                          fp.id === form.id
                                            ? {
                                                ...fp,
                                                ekMaliyetler: (fp.ekMaliyetler || []).map((x) =>
                                                  x.id === em.id ? { ...x, tutar: val } : x
                                                ),
                                              }
                                            : fp
                                        )
                                      );
                                    }}
                                    className="h-8 text-xs font-mono"
                                  />
                                </div>
                                <div className="sm:col-span-5">
                                  <Input
                                    value={em.aciklama}
                                    disabled={Boolean(em.persistedId)}
                                    placeholder="Açıklama (ör: Taşeron kurulum / Kargo bedeli)"
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      setForms((prev) =>
                                        prev.map((fp) =>
                                          fp.id === form.id
                                            ? {
                                                ...fp,
                                                ekMaliyetler: (fp.ekMaliyetler || []).map((x) =>
                                                  x.id === em.id ? { ...x, aciklama: val } : x
                                                ),
                                              }
                                            : fp
                                        )
                                      );
                                    }}
                                    className="h-8 text-xs"
                                  />
                                </div>
                                <div className="sm:col-span-1 flex justify-end">
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    className="h-7 w-7 text-red-400 hover:text-red-600"
                                    onClick={() => {
                                      setForms((prev) =>
                                        prev.map((fp) =>
                                          fp.id === form.id
                                            ? {
                                                ...fp,
                                                ekMaliyetler: (fp.ekMaliyetler || []).filter((x) => x.id !== em.id),
                                                removedEkMaliyetIds: em.persistedId
                                                  ? [...(fp.removedEkMaliyetIds || []), em.persistedId]
                                                  : fp.removedEkMaliyetIds,
                                              }
                                            : fp
                                        )
                                      );
                                    }}
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </Button>
                                </div>
                              </div>

                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                <select
                                  value={em.bagliAlisFaturaId || ''}
                                  disabled={Boolean(em.persistedId)}
                                  onChange={(e) => {
                                    const afId = e.target.value;
                                    const af = (alisFaturalari || []).find((a) => a.id === afId);
                                    setForms((prev) =>
                                      prev.map((fp) =>
                                        fp.id === form.id
                                          ? {
                                              ...fp,
                                              ekMaliyetler: (fp.ekMaliyetler || []).map((x) =>
                                                x.id === em.id
                                                  ? {
                                                      ...x,
                                                      bagliAlisFaturaId: afId,
                                                      belgeli: afId ? true : x.belgeli,
                                                      tutar: af ? Number(af.matrah || af.toplamTutar) || x.tutar : x.tutar,
                                                      aciklama:
                                                        af && !x.aciklama
                                                          ? `${af.tedarikciAdi} (${af.faturaNo || ''})`
                                                          : x.aciklama,
                                                    }
                                                  : x
                                              ),
                                            }
                                          : fp
                                      )
                                    );
                                  }}
                                  className="h-7 rounded border border-slate-200 bg-slate-50 px-2 text-[11px] max-w-[320px]"
                                >
                                  <option value="">🔗 Alış / Taşeron Faturasına Bağla (Opsiyonel)</option>
                                  {(alisFaturalari || []).slice(0, 80).map((af) => (
                                    <option key={af.id} value={af.id}>
                                      {af.faturaTarihi} • {af.tedarikciAdi} ({formatCurrency(af.matrah || af.toplamTutar)})
                                    </option>
                                  ))}
                                </select>

                                <label className="flex items-center gap-1.5 cursor-pointer text-slate-600">
                                  <input
                                    type="checkbox"
                                    checked={em.belgeli}
                                    disabled={Boolean(em.persistedId)}
                                    onChange={(e) => {
                                      const checked = e.target.checked;
                                      setForms((prev) =>
                                        prev.map((fp) =>
                                          fp.id === form.id
                                            ? {
                                                ...fp,
                                                ekMaliyetler: (fp.ekMaliyetler || []).map((x) =>
                                                  x.id === em.id ? { ...x, belgeli: checked } : x
                                                ),
                                              }
                                            : fp
                                        )
                                      );
                                    }}
                                  />
                                  <span>{em.belgeli ? 'Faturalı / Belgeli Gider' : 'Faturasız Operasyonel Gider'}</span>
                                </label>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="grid grid-cols-2 gap-4 mb-4">
                      <div className="space-y-2">
                        <Label className="text-xs font-medium text-slate-500">Tutar Değeri <span className="text-red-500">*</span></Label>
                        <Input type="number" min="0" step="0.01" value={form.data.alinanUcret} onChange={(e) => updateForm(form.id, 'alinanUcret', e.target.value)} className={form.errors.alinanUcret ? 'border-red-500 h-9' : 'h-9'} />
                      </div>
                      <div className="space-y-2">
                        <Label className="text-xs font-medium text-slate-500">Tutar Türü</Label>
                        <div className="flex bg-slate-100 p-1 rounded-md">
                          <button type="button" onClick={() => updateForm(form.id, 'tutarTuru', 'dahil')} className={cn("flex-1 text-xs font-medium py-1.5 rounded transition-all", form.tutarTuru === 'dahil' ? 'bg-white shadow-sm text-slate-900' : 'text-slate-500 hover:text-slate-700')}>Net (KDV Dahil)</button>
                          <button type="button" onClick={() => updateForm(form.id, 'tutarTuru', 'haric')} className={cn("flex-1 text-xs font-medium py-1.5 rounded transition-all", form.tutarTuru === 'haric' ? 'bg-white shadow-sm text-slate-900' : 'text-slate-500 hover:text-slate-700')}>Brüt Matrah</button>
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
                      <div className="space-y-2 border-r pr-2">
                        <Label className="text-xs font-medium text-slate-500">KDV Oranı</Label>
                        <div className="flex flex-wrap gap-1">
                          {KDV_ORANLARI.map((oran) => (
                            <button key={oran} type="button" onClick={() => updateForm(form.id, 'kdvOrani', oran)} className={cn("px-2 py-1 rounded text-xs transition-all border", form.data.kdvOrani === oran ? "bg-primary border-primary text-white" : "bg-white border-slate-200 text-slate-600 hover:border-slate-300")}>
                              %{oran}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="space-y-2 border-r px-2">
                        <Label className="text-xs font-medium text-slate-500">KDV Tevkifatı (Kesinti)</Label>
                        <div className="flex flex-wrap gap-1">
                          {TEVKIFAT_ORANLARI.map((oran) => (
                            <button key={oran} type="button" onClick={() => updateForm(form.id, 'tevkifatOrani', oran)} className={cn("px-1.5 py-1 rounded text-[10px] transition-all border", form.data.tevkifatOrani === oran ? "bg-amber-500 border-amber-600 text-white" : "bg-white border-slate-200 text-slate-600 hover:border-slate-300")}>
                              {oran === '0' ? 'Yok' : oran}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="space-y-2 pl-2">
                        <Label className="text-xs font-medium text-slate-500">Stopaj Oranı</Label>
                        <div className="flex items-center gap-2 mt-1">
                          <Input type="number" min="0" max="100" value={form.data.stopajOrani} onChange={(e) => updateForm(form.id, 'stopajOrani', e.target.value)} className="h-8 w-16" />
                          <span className="text-xs text-slate-400">%</span>
                        </div>
                      </div>
                    </div>

                    {/* Tevkifat Kodu ve Stopaj Kodu — Luca aktarımı için */}
                    {((form.data.tevkifatOrani && form.data.tevkifatOrani !== '0') || (form.data.stopajOrani && form.data.stopajOrani !== '0')) && (
                      <div className="grid grid-cols-2 gap-4 mb-4 p-3 bg-amber-50/60 border border-amber-100 rounded-lg">
                        <p className="col-span-2 text-[10px] font-bold text-amber-700 uppercase tracking-wider">🔗 Luca Aktarım Kodları</p>
                        {form.data.tevkifatOrani && form.data.tevkifatOrani !== '0' && (
                          <div className="space-y-1">
                            <Label className="text-xs font-medium text-slate-600">Tevkifat Kodu <span className="text-slate-400 font-normal">(XML'den — örn: 616)</span></Label>
                            <Input
                              value={form.data.tevkifatKodu || ''}
                              onChange={(e) => updateForm(form.id, 'tevkifatKodu', e.target.value)}
                              placeholder="Örn: 616"
                              className="h-8 font-mono"
                            />
                          </div>
                        )}
                        {form.data.stopajOrani && form.data.stopajOrani !== '0' && (
                          <div className="space-y-1">
                            <Label className="text-xs font-medium text-slate-600">Stopaj Kodu <span className="text-slate-400 font-normal">(SMM için: 022)</span></Label>
                            <LucaAccountSelect
                              value={form.data.stopajKodu || ''}
                              onChange={(val) => updateForm(form.id, 'stopajKodu', val)}
                              placeholder="Kodu seçin..."
                            />
                          </div>
                        )}
                      </div>
                    )}
                    {(hes.matrah > 0 || hes.kdvTutari > 0) && (
                      <div className="space-y-2.5">
                        <div className="bg-slate-50 rounded p-3 text-xs flex flex-wrap gap-4 border items-center">
                          <div className="text-slate-500">Brüt Matrah: <strong className="text-slate-900">{formatCurrency(hes.matrah)}</strong></div>
                          <div className="text-slate-500">Top. KDV: <strong className="text-slate-900">{formatCurrency(hes.kdvTutari)}</strong></div>
                          {hes.tevkifatTutari > 0 && <div className="text-amber-600">Karşı Tevkifat: <strong>-{formatCurrency(hes.tevkifatTutari)}</strong></div>}
                          {hes.stopajTutari > 0 && <div className="text-red-500">Karşı Stopaj: <strong>-{formatCurrency(hes.stopajTutari)}</strong></div>}

                          <div className="ml-auto text-emerald-700 font-semibold bg-emerald-50 px-2 py-1 rounded">
                            Net Alınacak: {formatCurrency(hes.toplamNet)}
                          </div>
                        </div>

                        {/* Canlı Brüt Kârlılık Kartı (KDV, Tevkifat ve Stopajdan bağımsız net matrah üzerinden!) */}
                        {(form.stokKalemleri.some((s) => s.urunId) || (form.ekMaliyetler || []).some((m) => m.tutar > 0)) && (() => {
                          const lineCosts = form.stokKalemleri
                            .filter((s) => s.urunId)
                            .map((s) => resolveLineCost(s, form.data.faturaTarihi));
                          const smmToplam = round2(
                            lineCosts.filter((c) => !c.isService).reduce((acc, c) => acc + c.totalCost, 0)
                          );
                          const hizmetMaliyeti = round2(
                            (form.ekMaliyetler || [])
                              .filter((m) => m.maliyetTuru === 'HIZMET_MALIYETI' || m.maliyetTuru === 'TASERON')
                              .reduce((acc, m) => acc + (Number(m.tutar) || 0), 0)
                          );
                          const digerEkMaliyet = round2(
                            (form.ekMaliyetler || [])
                              .filter((m) => m.maliyetTuru !== 'HIZMET_MALIYETI' && m.maliyetTuru !== 'TASERON')
                              .reduce((acc, m) => acc + (Number(m.tutar) || 0), 0)
                          );
                          const toplamMaliyet = round2(smmToplam + hizmetMaliyeti + digerEkMaliyet);
                          const isIade = form.faturaTipi === 'IADE';
                          const brutKar = isIade
                            ? round2(toplamMaliyet - hes.matrah)
                            : round2(hes.matrah - toplamMaliyet);
                          const marjPct = hes.matrah > 0 ? round2((brutKar / hes.matrah) * 100) : 0;
                          const hasUncertain = lineCosts.some((c) => !c.isService && (c.status === 'TAHMINI' || c.status === 'BELIRSIZ'));

                          return (
                            <div
                              className={cn(
                                'rounded-xl p-3.5 border text-xs space-y-2',
                                brutKar >= 0
                                  ? 'bg-gradient-to-r from-emerald-50/80 to-teal-50/60 border-emerald-200'
                                  : 'bg-rose-50/80 border-rose-200'
                              )}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-bold text-slate-800 flex items-center gap-1.5">
                                  <TrendingUp className={cn('w-4 h-4', brutKar >= 0 ? 'text-emerald-600' : 'text-rose-600')} />
                                  Canlı Brüt Kârlılık Özeti {isIade ? '(İade Etkisi)' : '(KDV Hariç Net Satış)'}
                                </span>
                                <div className="flex items-center gap-1.5">
                                  {hasUncertain && (
                                    <Badge variant="outline" className="text-[10px] border-amber-300 bg-amber-50 text-amber-800">
                                      Tahmini/Belirsiz Maliyet İçeriyor
                                    </Badge>
                                  )}
                                  <Badge className={brutKar >= 0 ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'}>
                                    Marj: %{marjPct.toFixed(2)}
                                  </Badge>
                                </div>
                              </div>

                              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-1 font-mono text-[11px]">
                                <div className="bg-white/80 rounded-lg p-2 border border-slate-200/70">
                                  <div className="text-[10px] text-slate-500 font-sans">Net Satış (KDV Hariç)</div>
                                  <div className="font-bold text-slate-900">{formatCurrency(hes.matrah)}</div>
                                </div>
                                <div className="bg-white/80 rounded-lg p-2 border border-slate-200/70">
                                  <div className="text-[10px] text-slate-500 font-sans">Satılan Mal Maliyeti</div>
                                  <div className="font-semibold text-slate-800">-{formatCurrency(smmToplam)}</div>
                                </div>
                                <div className="bg-white/80 rounded-lg p-2 border border-slate-200/70">
                                  <div className="text-[10px] text-slate-500 font-sans">Hizmet Maliyeti</div>
                                  <div className="font-semibold text-slate-800">-{formatCurrency(hizmetMaliyeti)}</div>
                                </div>
                                <div className="bg-white/80 rounded-lg p-2 border border-slate-200/70">
                                  <div className="text-[10px] text-slate-500 font-sans">Ek Maliyetler</div>
                                  <div className="font-semibold text-slate-800">-{formatCurrency(digerEkMaliyet)}</div>
                                </div>
                                <div className={cn(
                                  'rounded-lg p-2 border',
                                  brutKar >= 0 ? 'bg-emerald-100/70 border-emerald-300' : 'bg-rose-100/70 border-rose-300'
                                )}>
                                  <div className="text-[10px] text-slate-600 font-sans font-semibold">Gerçek Brüt Kâr</div>
                                  <div className={cn('font-bold text-sm', brutKar >= 0 ? 'text-emerald-800' : 'text-rose-800')}>
                                    {formatCurrency(brutKar)}
                                  </div>
                                </div>
                              </div>
                            </div>
                          );
                        })()}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <Button type="button" variant="outline" onClick={addNewForm} className="border-dashed border-2 w-full h-12 text-slate-500 border-slate-300 bg-slate-50 hover:bg-slate-100 hover:text-primary transition-all">
              <Plus className="w-4 h-4 mr-2" /> Yeni Satır / Belge Ekle
            </Button>

            <div className="flex gap-3 pt-4 border-t sticky bottom-0 bg-white pb-6 mt-6 z-10">
              <Button type="button" variant="outline" className="flex-1 h-12" onClick={handleClose}>İptal</Button>
              <Button type="submit" className={cn("flex-1 h-12", aiAddedCount > 0 && "bg-indigo-600 hover:bg-indigo-700 text-white")}>
                <Save className="w-5 h-5 mr-2" /> {forms.length === 1 && (forms[0].data as any).id ? 'Değişiklikleri Kaydet' : `Kaydet ve Ekle (${forms.length})`}
              </Button>
            </div>
          </form>
        </div>
        {partiModalTarget && (
          <PartiSecimModal
            open={Boolean(partiModalTarget)}
            onClose={() => setPartiModalTarget(null)}
            urunId={partiModalTarget.kalem.urunId}
            urunAdi={
              partiModalTarget.kalem.urunAdi ||
              urunler?.find((u) => u.id === partiModalTarget.kalem.urunId)?.urunAdi ||
              'Ürün'
            }
            depoId={partiModalTarget.kalem.depoId || defaultDepoId}
            depolar={depolar}
            satisMiktari={partiModalTarget.kalem.miktar}
            cikisHareketId={partiModalTarget.kalem.hareketId}
            initialOverride={partiModalTarget.kalem.manualOverride}
            onApply={handleApplyPartiOverride}
          />
        )}
      </SheetContent>
    </Sheet>
  );
}
