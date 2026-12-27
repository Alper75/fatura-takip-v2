import { useState, useEffect, useMemo, useRef } from 'react';
import {
  ScanText,
  Upload,
  Camera,
  Sparkles,
  FileSpreadsheet,
  FileDown,
  Trash2,
  CheckCircle2,
  Plus,
  Search,
  Loader2,
  Edit3,
  Receipt,
  CreditCard,
  Banknote,
  ShieldCheck,
  AlertTriangle,
  SlidersHorizontal,
  Eye,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import type { OkcBelgeTipi, OkcOcrProgress, OkcRecord } from '../types';
import { fileToDataUrl, preprocessReceiptImage, splitMultiReceipts } from '../utils/imagePreprocess';
import { runLocalOcr } from '../utils/localOcrEngine';
import { parseTurkishReceiptText } from '../utils/turkishReceiptParser';
import { isValidVknOrTckn, validateReceiptMath } from '../utils/turkishValidator';
import { analyzeReceiptWithHybridAi } from '../utils/hybridAiFallback';
import {
  buildBatchOkcYevmiye,
  DEFAULT_OKC_KDV_MAP,
  exportOkcToLucaExcel,
  exportOkcToSinglePdf,
} from '../utils/okcLucaExport';
import { OkcDetailDrawer } from '../components/OkcDetailDrawer';
import { ReceiptCameraScannerModal } from '../components/ReceiptCameraScannerModal';

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;
const formatTL = (v: number) =>
  new Intl.NumberFormat('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(v) || 0) + ' ₺';

const VKN_MEMORY_KEY = 'okc_vkn_account_memory_v1';
interface VknAccountMemory {
  giderSatisHesapKodu?: string;
  karsiHesapKodu?: string;
  kasaHesapKodu?: string;
  posHesapKodu?: string;
  unvan?: string;
}

function loadVknMemory(): Record<string, VknAccountMemory> {
  try {
    return JSON.parse(localStorage.getItem(VKN_MEMORY_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

function saveVknMemory(rec: OkcRecord) {
  const vkn = String(rec.vknTckn || '').replace(/\D/g, '');
  if (!vkn || vkn.length < 10) return;
  try {
    const map = loadVknMemory();
    map[vkn] = {
      giderSatisHesapKodu: rec.giderSatisHesapKodu,
      karsiHesapKodu: rec.karsiHesapKodu,
      kasaHesapKodu: rec.kasaHesapKodu,
      posHesapKodu: rec.posHesapKodu,
      unvan: rec.unvan,
    };
    localStorage.setItem(VKN_MEMORY_KEY, JSON.stringify(map));
  } catch {}
}

export function OkcZModulePage() {
  const [records, setRecords] = useState<OkcRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<'okc_fis' | 'z_raporu' | 'tumu'>('okc_fis');

  // Upload & Hybrid OCR settings
  const [uploadHint, setUploadHint] = useState<'auto' | OkcBelgeTipi>('auto');
  const [autoAiFallback, setAutoAiFallback] = useState<boolean>(false);
  const [aiThreshold, setAiThreshold] = useState<number>(70);
  const [enhanceContrast, setEnhanceContrast] = useState<boolean>(true);
  const [autoSplitMulti, setAutoSplitMulti] = useState<boolean>(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState<OkcOcrProgress | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isCameraOpen, setIsCameraOpen] = useState(false);

  // Filters & Selection
  const [search, setSearch] = useState('');
  const [durumFilter, setDurumFilter] = useState<'all' | 'bekliyor' | 'onaylandi' | 'luca_aktarildi'>('all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lucaMode, setLucaMode] = useState<'ayri_fis' | 'tek_fis'>('ayri_fis');

  // Modals / Drawers
  const [editingRecord, setEditingRecord] = useState<OkcRecord | null>(null);
  const [aiBusyId, setAiBusyId] = useState<string | null>(null);
  const [yevmiyePreviewOpen, setYevmiyePreviewOpen] = useState(false);
  const [pdfExporting, setPdfExporting] = useState(false);

  const fetchRecords = async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/okc-records');
      if (res?.success) {
        setRecords(Array.isArray(res.data) ? res.data : []);
      } else {
        toast.error(res?.message || 'Kayıtlar yüklenemedi.');
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchRecords();
  }, []);

  // Ctrl + V ile panodan doğrudan fiş fotoğrafı yapıştırma (softviser/fis-ocr UX)
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (editingRecord || isProcessing) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      const pastedFiles: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.kind === 'file' && it.type.startsWith('image/')) {
          const f = it.getAsFile();
          if (f) {
            const named = new File([f], `pano-fis-${Date.now()}-${i + 1}.png`, { type: f.type });
            pastedFiles.push(named);
          }
        }
      }
      if (pastedFiles.length > 0) {
        e.preventDefault();
        toast.info(`Panodan ${pastedFiles.length} görsel algılandı, yerel OCR başlatılıyor...`);
        processFiles(pastedFiles);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [editingRecord, isProcessing, autoAiFallback, aiThreshold, enhanceContrast, autoSplitMulti, uploadHint, activeTab]);

  // Filtered list
  const filteredRecords = useMemo(() => {
    const q = search.trim().toLocaleLowerCase('tr-TR');
    return records.filter((r) => {
      if (activeTab !== 'tumu' && r.belgeTipi !== activeTab) return false;
      if (durumFilter !== 'all' && r.durum !== durumFilter) return false;
      if (q) {
        const hay = `${r.unvan} ${r.isyeriAdi} ${r.belgeNo} ${r.zNo} ${r.vknTckn} ${r.tarih} ${r.aciklama}`.toLocaleLowerCase('tr-TR');
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [records, activeTab, durumFilter, search]);

  // KPI stats
  const stats = useMemo(() => {
    const okcList = records.filter((r) => r.belgeTipi === 'okc_fis');
    const zList = records.filter((r) => r.belgeTipi === 'z_raporu');
    const okcToplam = round2(okcList.reduce((s, r) => s + r.toplamTutar, 0));
    const okcKdv = round2(okcList.reduce((s, r) => s + r.kdvTutari, 0));
    const zToplam = round2(zList.reduce((s, r) => s + r.toplamTutar, 0));
    const zNakit = round2(zList.reduce((s, r) => s + r.nakitTutar, 0));
    const zPos = round2(zList.reduce((s, r) => s + r.krediKartiTutar, 0));
    const localCount = records.filter((r) => r.okumaYontemi === 'yerel_ocr').length;
    return {
      okcCount: okcList.length,
      zCount: zList.length,
      okcToplam,
      okcKdv,
      zToplam,
      zNakit,
      zPos,
      localRatio: records.length > 0 ? Math.round((localCount / records.length) * 100) : 100,
    };
  }, [records]);

  const selectedRecords = useMemo(() => {
    if (selectedIds.size === 0) return filteredRecords;
    return records.filter((r) => selectedIds.has(r.id));
  }, [records, filteredRecords, selectedIds]);

  const previewYevmiyeRows = useMemo(() => {
    if (!yevmiyePreviewOpen) return [];
    return buildBatchOkcYevmiye(selectedRecords, lucaMode, DEFAULT_OKC_KDV_MAP);
  }, [yevmiyePreviewOpen, selectedRecords, lucaMode]);

  // Batch Hybrid OCR Pipeline (Local OCR -> Optional AI Fallback on low confidence -> Save)
  const processFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList).filter((f) =>
      f.type.startsWith('image/') || f.type === 'application/pdf' || /\.(jpg|jpeg|png|webp|pdf)$/i.test(f.name)
    );
    if (files.length === 0) {
      toast.error('Lütfen JPG, PNG, WEBP veya PDF dosyası seçin.');
      return;
    }

    setIsProcessing(true);
    let successCount = 0;
    let aiUsedCount = 0;
    let duplicateCount = 0;
    const vknMemory = loadVknMemory();

    // Mevcut kayıtların parmak izleri (mükerrer fiş kontrolü için)
    const existingFingerprints = new Set(
      records
        .filter((r) => r.toplamTutar > 0 && r.tarih)
        .map((r) => `${r.tarih}|${r.vknTckn || ''}|${r.belgeNo || r.zNo || ''}|${r.toplamTutar.toFixed(2)}`)
    );

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      try {
        setProgress({
          fileName: `${file.name} (${i + 1}/${files.length})`,
          stage: 'hazirlaniyor',
          percent: 8,
          message: 'Görsel yükleniyor ve çoklu fiş kontrolü yapılıyor...',
        });

        const rawDataUrl = await fileToDataUrl(file);
        const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
        const subImages = autoSplitMulti && !isPdf ? await splitMultiReceipts(rawDataUrl) : [rawDataUrl];

        if (subImages.length > 1) {
          toast.info(`${file.name}: Tek fotoğrafta ${subImages.length} ayrı fiş tespit edildi, ayrı ayrı okunuyor!`);
        }

        for (let sIdx = 0; sIdx < subImages.length; sIdx++) {
          const subLabel =
            subImages.length > 1
              ? `${file.name} [Fiş ${sIdx + 1}/${subImages.length}]`
              : `${file.name} (${i + 1}/${files.length})`;

          // 1. Geçiş: Otomatik kağıt kırpma + yumuşak aydınlatma normalizasyonu
          const pre = await preprocessReceiptImage(subImages[sIdx], {
            rotation: 0,
            enhanceContrast,
            mode: 'adaptive',
            maxDimension: 2000,
          });

          setProgress({
            fileName: subLabel,
            stage: 'yerel_ocr',
            percent: 22,
            message: 'Sunucu PaddleOCR (PP-OCRv4, 0 maliyet) çalışıyor...',
          });

          const forcedType: OkcBelgeTipi | undefined =
            uploadHint !== 'auto'
              ? uploadHint
              : activeTab === 'z_raporu'
              ? 'z_raporu'
              : undefined;

          // 1. Öncelik: Sunucu içi ücretsiz RapidOCR (PaddleOCR PP-OCRv4) — ham renkli görüntü ile!
          let serverOcrUsed = false;
          let draft: ReturnType<typeof parseTurkishReceiptText>;
          let ocr1: { text: string; confidence: number } = { text: '', confidence: 0 };

          try {
            const srvRes = await apiFetch('/api/okc/local-ocr', {
              method: 'POST',
              body: JSON.stringify({ imageDataUrl: subImages[sIdx] }),
            });
            if (srvRes?.success && typeof srvRes.text === 'string' && srvRes.text.trim().length > 0) {
              serverOcrUsed = true;
              ocr1 = {
                text: srvRes.text,
                confidence: Math.round(Number(srvRes.confidence) || 85),
              };
            }
          } catch {
            // Sunucu OCR kapalıysa sessizce tarayıcı Tesseract.js'e düş
          }

          if (!serverOcrUsed) {
            setProgress({
              fileName: subLabel,
              stage: 'yerel_ocr',
              percent: 26,
              message: 'Tarayıcı içi yerel Türkçe OCR çalışıyor (0 maliyet)...',
            });
            ocr1 = await runLocalOcr(pre.ocrDataUrl, (pct, statusText) => {
              setProgress({
                fileName: subLabel,
                stage: 'yerel_ocr',
                percent: Math.max(26, Math.min(72, 26 + Math.round(pct * 0.46))),
                message: statusText,
              });
            });
          }

          draft = parseTurkishReceiptText(ocr1.text, ocr1.confidence, {
            forcedType,
            fileName: subImages.length > 1 ? `${file.name} #${sIdx + 1}` : file.name,
          });

          // 2. Geçiş (Sıfır Maliyetli Kurtarma): Yalnızca Tesseract kullanıldıysa ve tutar okunamadıysa/şüpheliyse
          if (!serverOcrUsed && enhanceContrast && (draft.toplamTutar === 0 || draft.isSuspect || draft.ocrGuven < 65)) {
            setProgress({
              fileName: subLabel,
              stage: 'yerel_ocr',
              percent: 76,
              message: 'Soluk fiş kurtarma (2. yerel OCR geçişi)...',
            });
            try {
              const preSoft = await preprocessReceiptImage(subImages[sIdx], {
                rotation: 0,
                enhanceContrast: true,
                mode: 'softGray',
                maxDimension: 2000,
              });
              const ocr2 = await runLocalOcr(preSoft.ocrDataUrl);
              const draft2 = parseTurkishReceiptText(ocr2.text, ocr2.confidence, {
                forcedType,
                fileName: subImages.length > 1 ? `${file.name} #${sIdx + 1}` : file.name,
              });
              const score1 = (draft.toplamTutar || 0) > 0 ? draft.ocrGuven + (draft.isSuspect ? 0 : 15) : 0;
              const score2 = (draft2.toplamTutar || 0) > 0 ? draft2.ocrGuven + (draft2.isSuspect ? 0 : 15) : 0;
              if (score2 > score1) {
                draft = draft2;
              }
            } catch {}
          }

          // Düşük güvende veya _suspect (şüpheli aritmetik) durumunda otomatik Hibrit AI desteği
          if (autoAiFallback && (draft.ocrGuven < aiThreshold || draft.isSuspect)) {
            setProgress({
              fileName: subLabel,
              stage: 'ai_destek',
              percent: 88,
              message: `${draft.isSuspect ? 'Tutar/VKN şüpheli' : `Yerel güven (%${draft.ocrGuven}) düşük`}, Hibrit AI devreye alınıyor...`,
            });
            try {
              const aiParsed = await analyzeReceiptWithHybridAi(
                pre.displayDataUrl,
                draft.belgeTipi,
                draft.hamOcrMetni
              );
              draft = {
                ...draft,
                ...aiParsed,
                okumaYontemi: 'hibrit_ai',
              };
              aiUsedCount++;
            } catch (aiErr: any) {
              toast.warning(`${subLabel}: AI yedeği başarısız (${aiErr?.message}), yerel OCR sonucu kaydediliyor.`);
            }
          }

          // Accountie VKN -> Muhasebe Hesap Hafızası (satıcı VKN daha önce kaydedildiyse aynı hesabı otomatik uygula)
          const cleanVkn = String(draft.vknTckn || '').replace(/\D/g, '');
          if (cleanVkn && vknMemory[cleanVkn]) {
            const mem = vknMemory[cleanVkn];
            if (draft.belgeTipi === 'okc_fis') {
              if (mem.giderSatisHesapKodu) draft.giderSatisHesapKodu = mem.giderSatisHesapKodu;
              if (mem.karsiHesapKodu) draft.karsiHesapKodu = mem.karsiHesapKodu;
            } else {
              if (mem.kasaHesapKodu) draft.kasaHesapKodu = mem.kasaHesapKodu;
              if (mem.posHesapKodu) draft.posHesapKodu = mem.posHesapKodu;
            }
          }

          // Mükerrer Fiş Koruması (Tarih + VKN + Belge No + Toplam)
          const fp = `${draft.tarih || ''}|${cleanVkn}|${draft.belgeNo || draft.zNo || ''}|${Number(draft.toplamTutar || 0).toFixed(2)}`;
          if ((draft.toplamTutar || 0) > 0 && draft.tarih && existingFingerprints.has(fp)) {
            duplicateCount++;
            toast.warning(`${subLabel}: Mükerrer fiş tespit edildi (${draft.tarih} • ${formatTL(draft.toplamTutar || 0)}), yine de kontrol için kaydedildi.`);
          } else if ((draft.toplamTutar || 0) > 0 && draft.tarih) {
            existingFingerprints.add(fp);
          }

          setProgress({
            fileName: subLabel,
            stage: 'kaydediliyor',
            percent: 95,
            message: 'Veritabanına kaydediliyor...',
          });

          const res = await apiFetch('/api/okc-records', {
            method: 'POST',
            body: JSON.stringify({
              ...draft,
              dosyaAdi: subImages.length > 1 ? `${file.name} #${sIdx + 1}` : file.name,
              imageDataUrl: pre.displayDataUrl,
            }),
          });

          if (res?.success && res.data) {
            setRecords((prev) => [res.data, ...prev]);
            successCount++;
          } else {
            toast.error(`${subLabel} kaydedilemedi: ${res?.message || 'Hata'}`);
          }
        }
      } catch (err: any) {
        console.error('[OKC] Process error:', err);
        toast.error(`${file.name} işlenemedi: ${err?.message || 'Bilinmeyen hata'}`);
      }
    }

    setIsProcessing(false);
    setProgress(null);
    if (fileInputRef.current) fileInputRef.current.value = '';

    if (successCount > 0) {
      toast.success(
        `${successCount} belge okundu${aiUsedCount > 0 ? ` (${aiUsedCount} adet Hibrit AI destekli)` : ' (100% Yerel OCR - 0 API maliyeti)'}${duplicateCount > 0 ? ` • ${duplicateCount} mükerrer uyarı` : ''}.`
      );
    }
  };

  // Tekil satırda 1 tıkla AI ile tekrar oku
  const handleRowAiReRead = async (rec: OkcRecord) => {
    const src = rec.imageDataUrl || rec.dosyaYolu;
    if (!src) {
      toast.error('Bu kayıtta görsel bulunmuyor.');
      return;
    }
    try {
      setAiBusyId(rec.id);
      let dataUrl = src;
      if (!src.startsWith('data:')) {
        const resp = await fetch(src);
        if (!resp.ok) throw new Error('Görsel yüklenemedi.');
        const blob = await resp.blob();
        dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('Görsel okunamadı.'));
          reader.readAsDataURL(blob);
        });
      }
      const aiRes = await analyzeReceiptWithHybridAi(dataUrl, rec.belgeTipi, rec.hamOcrMetni);
      const saveRes = await apiFetch(`/api/okc-records/${rec.id}`, {
        method: 'PUT',
        body: JSON.stringify({ ...rec, ...aiRes, okumaYontemi: 'hibrit_ai' }),
      });
      if (saveRes?.success && saveRes.data) {
        setRecords((prev) => prev.map((r) => (r.id === rec.id ? saveRes.data : r)));
        toast.success('AI ile tekrar okundu ve güncellendi.');
      } else {
        throw new Error(saveRes?.message || 'Güncelleme başarısız');
      }
    } catch (err: any) {
      toast.error('AI okuma hatası: ' + (err?.message || 'Bilinmeyen hata'));
    } finally {
      setAiBusyId(null);
    }
  };

  const handleSaveRecord = async (updated: OkcRecord) => {
    const isNew = !records.some((r) => r.id === updated.id);
    const res = isNew
      ? await apiFetch('/api/okc-records', { method: 'POST', body: JSON.stringify(updated) })
      : await apiFetch(`/api/okc-records/${updated.id}`, { method: 'PUT', body: JSON.stringify(updated) });

    if (!res?.success || !res.data) {
      throw new Error(res?.message || 'Kayıt kaydedilemedi.');
    }

    if (isNew) {
      setRecords((prev) => [res.data, ...prev]);
    } else {
      setRecords((prev) => prev.map((r) => (r.id === updated.id ? res.data : r)));
    }
    saveVknMemory(res.data);
    toast.success('Kayıt güncellendi (satıcı hesap hafızası kaydedildi).');
  };

  const handleCreateManual = () => {
    const tip: OkcBelgeTipi = activeTab === 'z_raporu' ? 'z_raporu' : 'okc_fis';
    const draft: OkcRecord = {
      id: `okc_manual_${Date.now()}`,
      belgeTipi: tip,
      tarih: new Date().toISOString().split('T')[0],
      saat: '',
      belgeNo: '',
      zNo: '',
      ekuNo: '',
      vknTckn: '',
      unvan: '',
      isyeriAdi: '',
      matrah: 0,
      kdvTutari: 0,
      toplamTutar: 0,
      kdv0Matrah: 0,
      kdv1Matrah: 0,
      kdv1Tutar: 0,
      kdv10Matrah: 0,
      kdv10Tutar: 0,
      kdv20Matrah: 0,
      kdv20Tutar: 0,
      nakitTutar: 0,
      krediKartiTutar: 0,
      yemekKartiTutar: 0,
      odemeYontemi: 'NAKIT',
      giderSatisHesapKodu: tip === 'z_raporu' ? '600.01' : '770.01',
      kasaHesapKodu: '100.01',
      posHesapKodu: '108.01',
      karsiHesapKodu: '100.01',
      aciklama: '',
      okumaYontemi: 'manuel',
      ocrGuven: 100,
      hamOcrMetni: '',
      dosyaAdi: '',
      dosyaYolu: '',
      durum: 'bekliyor',
    };
    setEditingRecord(draft);
  };

  const handleDeleteOne = async (id: string) => {
    if (!confirm('Bu kaydı silmek istediğinize emin misiniz?')) return;
    const res = await apiFetch(`/api/okc-records/${id}`, { method: 'DELETE' });
    if (res?.success) {
      setRecords((prev) => prev.filter((r) => r.id !== id));
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      toast.success('Kayıt silindi.');
    }
  };

  const handleBulkDelete = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    if (!confirm(`Seçili ${ids.length} kaydı silmek istediğinize emin misiniz?`)) return;
    const res = await apiFetch('/api/okc-records/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
    if (res?.success) {
      setRecords((prev) => prev.filter((r) => !selectedIds.has(r.id)));
      setSelectedIds(new Set());
      toast.success(`${ids.length} kayıt silindi.`);
    }
  };

  const handleBulkStatus = async (durum: 'onaylandi' | 'luca_aktarildi') => {
    const ids = selectedIds.size > 0 ? Array.from(selectedIds) : filteredRecords.map((r) => r.id);
    if (ids.length === 0) return;
    const res = await apiFetch('/api/okc-records/bulk-status', {
      method: 'POST',
      body: JSON.stringify({ ids, durum }),
    });
    if (res?.success) {
      const idSet = new Set(ids);
      setRecords((prev) => prev.map((r) => (idSet.has(r.id) ? { ...r, durum } : r)));
      toast.success(`${ids.length} kayıt güncellendi.`);
    }
  };

  const handleExportLuca = () => {
    if (selectedRecords.length === 0) {
      toast.error('Aktarılacak kayıt bulunamadı.');
      return;
    }
    const result = exportOkcToLucaExcel(selectedRecords, lucaMode, DEFAULT_OKC_KDV_MAP);
    toast.success(
      `Luca Excel indirildi (${result.rowCount} satır | Borç: ${formatTL(result.totalBorc)} | Alacak: ${formatTL(result.totalAlacak)})`
    );
  };

  const handleExportSinglePdf = async () => {
    if (selectedRecords.length === 0) {
      toast.error('PDF arşivi için kayıt bulunamadı.');
      return;
    }
    try {
      setPdfExporting(true);
      await exportOkcToSinglePdf(selectedRecords);
      toast.success(`${selectedRecords.length} belge Tek PDF arşivi olarak indirildi.`);
    } catch (err: any) {
      toast.error('PDF oluşturma hatası: ' + (err?.message || 'Bilinmeyen hata'));
    } finally {
      setPdfExporting(false);
    }
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === filteredRecords.length && filteredRecords.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredRecords.map((r) => r.id)));
    }
  };

  const toggleSelectOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="space-y-5 pb-10">
      {/* Üst Başlık */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-emerald-600 to-teal-700 text-white flex items-center justify-center shadow-sm">
              <ScanText className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-slate-900">ÖKC Fiş & Z Raporu (Hibrit OCR)</h1>
              <p className="text-xs text-slate-500">
                Sıfır maliyetli tarayıcı içi yerel Türkçe OCR + düşük güvende isteğe bağlı AI desteği • Z Raporu Satış/Kasa/POS ayrımı
              </p>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={handleCreateManual}>
            <Plus className="w-4 h-4 mr-1.5" />
            Manuel Kayıt
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setIsCameraOpen(true)}
            disabled={isProcessing}
            className="border-emerald-300 text-emerald-700 hover:bg-emerald-50"
          >
            <Camera className="w-4 h-4 mr-1.5" />
            Kamerayla Tara
          </Button>
          <Button
            size="sm"
            onClick={() => fileInputRef.current?.click()}
            disabled={isProcessing}
            className="bg-emerald-600 hover:bg-emerald-700 text-white"
          >
            {isProcessing ? <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> : <Upload className="w-4 h-4 mr-1.5" />}
            Fiş / Z Raporu Yükle
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/*,application/pdf"
            className="hidden"
            onChange={(e) => e.target.files && processFiles(e.target.files)}
          />
        </div>
      </div>

      {/* KPI Kartları */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <Card className="p-4 border-slate-200">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>ÖKC Gider Fişleri ({stats.okcCount})</span>
            <Receipt className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="text-lg font-bold text-slate-900 mt-1">{formatTL(stats.okcToplam)}</div>
          <div className="text-[11px] text-emerald-700 mt-0.5">İndirilecek KDV: {formatTL(stats.okcKdv)}</div>
        </Card>

        <Card className="p-4 border-slate-200">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Z Raporu Satışları ({stats.zCount})</span>
            <FileSpreadsheet className="w-4 h-4 text-purple-600" />
          </div>
          <div className="text-lg font-bold text-slate-900 mt-1">{formatTL(stats.zToplam)}</div>
          <div className="text-[11px] text-purple-700 mt-0.5">600 Satış + 391 Hesaplanan KDV</div>
        </Card>

        <Card className="p-4 border-slate-200">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Z Raporu Tahsilat Ayrımı</span>
            <CreditCard className="w-4 h-4 text-blue-600" />
          </div>
          <div className="flex items-center gap-3 mt-1.5 text-xs">
            <span className="flex items-center gap-1 text-emerald-700 font-semibold">
              <Banknote className="w-3.5 h-3.5" /> {formatTL(stats.zNakit)}
            </span>
            <span className="text-slate-300">|</span>
            <span className="flex items-center gap-1 text-blue-700 font-semibold">
              <CreditCard className="w-3.5 h-3.5" /> {formatTL(stats.zPos)}
            </span>
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">100 Kasa vs 108 POS / Kredi Kartı</div>
        </Card>

        <Card className="p-4 border-slate-200">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Yerel OCR Tasarruf Oranı</span>
            <ShieldCheck className="w-4 h-4 text-teal-600" />
          </div>
          <div className="text-lg font-bold text-teal-700 mt-1">%{stats.localRatio} Sıfır Maliyet</div>
          <div className="text-[11px] text-slate-500 mt-0.5">Tarayıcı içi WASM OCR (Veriler yerel)</div>
        </Card>
      </div>

      {/* Sürükle-Bırak Yükleme ve Hibrit OCR Ayar Bandı */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragActive(false);
          if (e.dataTransfer.files?.length) processFiles(e.dataTransfer.files);
        }}
        className={`rounded-2xl border-2 border-dashed p-4 transition-all ${
          dragActive
            ? 'border-emerald-500 bg-emerald-50/70'
            : 'border-slate-300 bg-slate-50/60 hover:border-slate-400'
        }`}
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-white border border-slate-200 flex items-center justify-center text-emerald-600 shrink-0">
              <Upload className="w-5 h-5" />
            </div>
            <div>
              <div className="text-sm font-semibold text-slate-800">
                Fiş / Z Raporu fotoğraflarını sürükleyin veya <kbd className="px-1.5 py-0.5 text-[11px] bg-white border border-slate-300 rounded">Ctrl+V</kbd> ile yapıştırın
              </div>
              <div className="text-xs text-slate-500">
                Önce tarayıcınızda <b>ücretsiz 2 geçişli Yerel OCR + VKN/Matematik doğrulama</b> çalışır. Tek fotoğraftaki çoklu fişler otomatik bölünür.
              </div>
            </div>
          </div>

          {/* Hibrit Ayarlar */}
          <div className="flex flex-wrap items-center gap-3 bg-white px-3.5 py-2 rounded-xl border border-slate-200 text-xs">
            <div className="flex items-center gap-1.5">
              <SlidersHorizontal className="w-3.5 h-3.5 text-slate-400" />
              <span className="text-slate-600 font-medium">Tür:</span>
              <select
                value={uploadHint}
                onChange={(e) => setUploadHint(e.target.value as any)}
                className="h-7 rounded border border-slate-200 px-2 text-xs bg-slate-50"
              >
                <option value="auto">Otomatik Algıla</option>
                <option value="okc_fis">ÖKC Gider Fişi</option>
                <option value="z_raporu">Z Raporu</option>
              </select>
            </div>

            <label className="flex items-center gap-1.5 cursor-pointer select-none" title="Tek fotoğrafta yan yana 2-4 fiş varsa otomatik ayrı kırpar">
              <input
                type="checkbox"
                checked={autoSplitMulti}
                onChange={(e) => setAutoSplitMulti(e.target.checked)}
                className="rounded border-slate-300 text-emerald-600"
              />
              <span className="text-slate-700">Çoklu Fiş Böl</span>
            </label>

            <label className="flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={enhanceContrast}
                onChange={(e) => setEnhanceContrast(e.target.checked)}
                className="rounded border-slate-300 text-emerald-600"
              />
              <span className="text-slate-700">Termal Kontrast</span>
            </label>

            <label className="flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={autoAiFallback}
                onChange={(e) => setAutoAiFallback(e.target.checked)}
                className="rounded border-slate-300 text-indigo-600"
              />
              <span className="text-indigo-700 font-medium flex items-center gap-1">
                <Sparkles className="w-3 h-3" /> Düşük Güvende Oto-AI
              </span>
            </label>

            {autoAiFallback && (
              <select
                value={aiThreshold}
                onChange={(e) => setAiThreshold(Number(e.target.value))}
                className="h-7 rounded border border-indigo-200 px-1.5 text-xs bg-indigo-50 text-indigo-700"
                title="Yerel OCR güveni bu değerin altındaysa AI devreye girer"
              >
                <option value={60}>&lt; %60 ise AI</option>
                <option value={70}>&lt; %70 ise AI</option>
                <option value={80}>&lt; %80 ise AI</option>
              </select>
            )}
          </div>
        </div>

        {/* Aktif İşlem İlerleme Çubuğu */}
        {progress && (
          <div className="mt-3 pt-3 border-t border-slate-200">
            <div className="flex items-center justify-between text-xs mb-1.5">
              <span className="font-medium text-slate-700 flex items-center gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600" />
                {progress.fileName} — {progress.message}
              </span>
              <span className="font-mono font-semibold text-emerald-700">%{progress.percent}</span>
            </div>
            <div className="w-full h-2 rounded-full bg-slate-200 overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-emerald-500 to-teal-600 transition-all duration-300"
                style={{ width: `${progress.percent}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Sekmeler + Filtreler + Toplu Aktarım Barı */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="p-3.5 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          {/* Sekmeler */}
          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl w-fit">
            <button
              type="button"
              onClick={() => {
                setActiveTab('okc_fis');
                setSelectedIds(new Set());
              }}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                activeTab === 'okc_fis' ? 'bg-white text-emerald-700 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              ÖKC Gider Fişleri ({stats.okcCount})
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('z_raporu');
                setSelectedIds(new Set());
              }}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                activeTab === 'z_raporu' ? 'bg-white text-purple-700 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Z Raporları ({stats.zCount})
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('tumu');
                setSelectedIds(new Set());
              }}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                activeTab === 'tumu' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Tümü ({records.length})
            </button>
          </div>

          {/* Arama + Durum + Luca/PDF Export */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Ünvan, Fiş/Z No, VKN..."
                className="h-8 pl-8 text-xs w-48"
              />
            </div>

            <select
              value={durumFilter}
              onChange={(e) => setDurumFilter(e.target.value as any)}
              className="h-8 rounded-md border border-slate-200 px-2 text-xs bg-white"
            >
              <option value="all">Tüm Durumlar</option>
              <option value="bekliyor">Bekliyor</option>
              <option value="onaylandi">Onaylandı</option>
              <option value="luca_aktarildi">Luca Aktarıldı</option>
            </select>

            <div className="h-5 w-px bg-slate-200 hidden sm:block" />

            <select
              value={lucaMode}
              onChange={(e) => setLucaMode(e.target.value as any)}
              className="h-8 rounded-md border border-indigo-200 bg-indigo-50 text-indigo-800 px-2 text-xs font-medium"
              title="Luca Mahsup Fişi Birleştirme Modu"
            >
              <option value="ayri_fis">Her Belge Ayrı Fiş</option>
              <option value="tek_fis">Seçilenler Tek Fiş (İcmal)</option>
            </select>

            <Button
              size="sm"
              variant="outline"
              onClick={() => setYevmiyePreviewOpen(true)}
              disabled={selectedRecords.length === 0}
              className="h-8 text-xs"
            >
              <Eye className="w-3.5 h-3.5 mr-1" />
              Yevmiye ({selectedRecords.length})
            </Button>

            <Button
              size="sm"
              onClick={handleExportLuca}
              disabled={selectedRecords.length === 0}
              className="h-8 text-xs bg-indigo-600 hover:bg-indigo-700 text-white"
            >
              <FileSpreadsheet className="w-3.5 h-3.5 mr-1" />
              Luca Excel
            </Button>

            <Button
              size="sm"
              variant="outline"
              onClick={handleExportSinglePdf}
              disabled={selectedRecords.length === 0 || pdfExporting}
              className="h-8 text-xs"
            >
              {pdfExporting ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <FileDown className="w-3.5 h-3.5 mr-1" />}
              Tek PDF
            </Button>
          </div>
        </div>

        {/* Seçili Kayıt Toplu İşlem Şeridi */}
        {selectedIds.size > 0 && (
          <div className="px-4 py-2 bg-indigo-50 border-b border-indigo-100 flex items-center justify-between text-xs">
            <span className="font-semibold text-indigo-900">{selectedIds.size} belge seçildi</span>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" className="h-7 text-xs bg-white" onClick={() => handleBulkStatus('onaylandi')}>
                <CheckCircle2 className="w-3.5 h-3.5 mr-1 text-emerald-600" />
                Onayla
              </Button>
              <Button size="sm" variant="outline" className="h-7 text-xs bg-white" onClick={() => handleBulkStatus('luca_aktarildi')}>
                Luca Aktarıldı İşaretle
              </Button>
              <Button size="sm" variant="destructive" className="h-7 text-xs" onClick={handleBulkDelete}>
                <Trash2 className="w-3.5 h-3.5 mr-1" />
                Seçilenleri Sil
              </Button>
            </div>
          </div>
        )}

        {/* Tablo */}
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-3 py-2.5 text-left w-8">
                  <input
                    type="checkbox"
                    checked={filteredRecords.length > 0 && selectedIds.size === filteredRecords.length}
                    onChange={toggleSelectAll}
                  />
                </th>
                <th className="px-3 py-2.5 text-left">Tarih</th>
                <th className="px-3 py-2.5 text-left">Tür / No</th>
                <th className="px-3 py-2.5 text-left">İşyeri / Satıcı</th>
                <th className="px-3 py-2.5 text-right">Matrah</th>
                <th className="px-3 py-2.5 text-right">KDV (Oranlar)</th>
                <th className="px-3 py-2.5 text-right">Toplam</th>
                <th className="px-3 py-2.5 text-left">Tahsilat / Hesaplar</th>
                <th className="px-3 py-2.5 text-center">Okuma / Güven</th>
                <th className="px-3 py-2.5 text-center">Durum</th>
                <th className="px-3 py-2.5 text-right">İşlem</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={11} className="py-12 text-center text-slate-400">
                    <Loader2 className="w-6 h-6 animate-spin mx-auto mb-2 text-emerald-600" />
                    Kayıtlar yükleniyor...
                  </td>
                </tr>
              ) : filteredRecords.length === 0 ? (
                <tr>
                  <td colSpan={11} className="py-12 text-center text-slate-400">
                    <ScanText className="w-10 h-10 mx-auto mb-2 opacity-30" />
                    Henüz kayıt yok. Yukarıdan fiş veya Z raporu fotoğrafı yükleyebilirsiniz.
                  </td>
                </tr>
              ) : (
                filteredRecords.map((r) => {
                  const isZ = r.belgeTipi === 'z_raporu';
                  const lowConf = r.okumaYontemi === 'yerel_ocr' && r.ocrGuven < aiThreshold;
                  const mathCheck = validateReceiptMath(r);
                  const vknOk = r.vknTckn ? isValidVknOrTckn(r.vknTckn) : false;
                  return (
                    <tr key={r.id} className={`hover:bg-slate-50/80 transition-colors ${mathCheck.isSuspect ? 'bg-amber-50/30' : ''}`}>
                      <td className="px-3 py-2.5">
                        <input
                          type="checkbox"
                          checked={selectedIds.has(r.id)}
                          onChange={() => toggleSelectOne(r.id)}
                        />
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="font-medium text-slate-800">{r.tarih || '-'}</div>
                        {r.saat && <div className="text-[10px] text-slate-400">{r.saat}</div>}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <Badge className={isZ ? 'bg-purple-100 text-purple-800 hover:bg-purple-100' : 'bg-emerald-100 text-emerald-800 hover:bg-emerald-100'}>
                          {isZ ? `Z:${r.zNo || '-'}` : `FİŞ:${r.belgeNo || '-'}`}
                        </Badge>
                      </td>
                      <td className="px-3 py-2.5 max-w-[200px]">
                        <div className="font-medium text-slate-800 truncate" title={r.unvan || r.dosyaAdi}>
                          {r.unvan || r.dosyaAdi || 'İsimsiz Belge'}
                        </div>
                        {r.vknTckn && (
                          <div className="text-[10px] font-mono flex items-center gap-1">
                            <span className={vknOk ? 'text-emerald-700' : 'text-amber-700'}>
                              VKN: {r.vknTckn} {vknOk ? '✓' : '⚠'}
                            </span>
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-slate-700 whitespace-nowrap">
                        {formatTL(r.matrah)}
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
                        <div className="font-mono text-slate-800">{formatTL(r.kdvTutari)}</div>
                        <div className="flex justify-end gap-1 mt-0.5">
                          {r.kdv0Matrah > 0 && <span className="text-[10px] px-1 rounded bg-slate-100 text-slate-600">%0</span>}
                          {r.kdv1Tutar > 0 && <span className="text-[10px] px-1 rounded bg-emerald-50 text-emerald-700">%1</span>}
                          {r.kdv10Tutar > 0 && <span className="text-[10px] px-1 rounded bg-blue-50 text-blue-700">%10</span>}
                          {r.kdv20Tutar > 0 && <span className="text-[10px] px-1 rounded bg-purple-50 text-purple-700">%20</span>}
                          {r.kdv0Matrah === 0 && r.kdv1Tutar === 0 && r.kdv10Tutar === 0 && r.kdv20Tutar === 0 && r.kdvTutari > 0 && r.matrah > 0 && (
                            <span className="text-[10px] px-1 rounded bg-amber-50 text-amber-700">
                              ~%{Math.round((r.kdvTutari / r.matrah) * 100)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono font-bold text-slate-900 whitespace-nowrap">
                        {formatTL(r.toplamTutar)}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        {isZ ? (
                          <div className="space-y-0.5 text-[11px]">
                            <div className="flex items-center gap-1.5">
                              <span className="text-emerald-700 font-mono">Nakit: {r.nakitTutar.toFixed(2)}</span>
                              <span className="text-slate-300">|</span>
                              <span className="text-blue-700 font-mono">POS: {r.krediKartiTutar.toFixed(2)}</span>
                            </div>
                            <div className="text-[10px] text-slate-400 font-mono">
                              {r.giderSatisHesapKodu} / {r.kasaHesapKodu} / {r.posHesapKodu}
                            </div>
                          </div>
                        ) : (
                          <div className="text-[11px] font-mono text-slate-600">
                            <div>{r.giderSatisHesapKodu} → {r.karsiHesapKodu}</div>
                            <div className="text-[10px] text-slate-400">{r.odemeYontemi}</div>
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-center whitespace-nowrap">
                        <div className="flex flex-col items-center gap-1">
                          {r.okumaYontemi === 'hibrit_ai' ? (
                            <Badge variant="outline" className="border-indigo-300 bg-indigo-50 text-indigo-700 text-[10px]">
                              <Sparkles className="w-3 h-3 mr-0.5" /> Hibrit AI
                            </Badge>
                          ) : r.okumaYontemi === 'manuel' ? (
                            <Badge variant="outline" className="text-[10px]">Manuel</Badge>
                          ) : (
                            <Badge
                              variant="outline"
                              className={
                                lowConf
                                  ? 'border-amber-300 bg-amber-50 text-amber-800 text-[10px]'
                                  : 'border-emerald-300 bg-emerald-50 text-emerald-700 text-[10px]'
                              }
                            >
                              {lowConf && <AlertTriangle className="w-3 h-3 mr-0.5" />}
                              Yerel %{Math.round(r.ocrGuven)}
                            </Badge>
                          )}
                          {mathCheck.isSuspect && (
                            <span
                              title={mathCheck.suspectReasons.join(' • ')}
                              className="text-[10px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 font-medium cursor-help"
                            >
                              Şüpheli
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-center whitespace-nowrap">
                        <Badge
                          variant="outline"
                          className={
                            r.durum === 'luca_aktarildi'
                              ? 'bg-indigo-50 text-indigo-700 border-indigo-200 text-[10px]'
                              : r.durum === 'onaylandi'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200 text-[10px]'
                              : 'bg-slate-50 text-slate-600 border-slate-200 text-[10px]'
                          }
                        >
                          {r.durum === 'luca_aktarildi'
                            ? 'Luca Aktarıldı'
                            : r.durum === 'onaylandi'
                            ? 'Onaylandı'
                            : 'Bekliyor'}
                        </Badge>
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1">
                          {(r.dosyaYolu || r.imageDataUrl) && (
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-7 w-7 text-indigo-600 hover:bg-indigo-50"
                              title="AI ile Tekrar Oku (Hibrit Destek)"
                              disabled={aiBusyId === r.id}
                              onClick={() => handleRowAiReRead(r)}
                            >
                              {aiBusyId === r.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Sparkles className="w-3.5 h-3.5" />
                              )}
                            </Button>
                          )}
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-7 w-7 text-slate-600 hover:bg-slate-100"
                            title="İncele ve Düzenle"
                            onClick={() => setEditingRecord(r)}
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-7 w-7 text-rose-600 hover:bg-rose-50"
                            title="Sil"
                            onClick={() => handleDeleteOne(r.id)}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Detay & Yan Yana Görsel + Yevmiye Çekmecesi */}
      <OkcDetailDrawer
        record={editingRecord}
        open={Boolean(editingRecord)}
        onClose={() => setEditingRecord(null)}
        onSave={handleSaveRecord}
      />

      {/* Toplu Yevmiye Önizleme Modalı */}
      {yevmiyePreviewOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl max-h-[85vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <div>
                <h3 className="font-semibold text-slate-900 text-sm">
                  Luca Yevmiye / Mahsup Önizleme ({lucaMode === 'tek_fis' ? 'Tek Fiş İcmal' : 'Her Belge Ayrı Fiş'})
                </h3>
                <p className="text-xs text-slate-500">
                  {selectedRecords.length} belge → {previewYevmiyeRows.length} muhasebe satırı
                </p>
              </div>
              <Button variant="ghost" size="icon" onClick={() => setYevmiyePreviewOpen(false)}>
                <X className="w-4 h-4" />
              </Button>
            </div>
            <div className="flex-1 overflow-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-100 sticky top-0 text-slate-700">
                  <tr>
                    <th className="px-3 py-2 text-left">Tarih</th>
                    <th className="px-3 py-2 text-left">Evrak No</th>
                    <th className="px-3 py-2 text-left">Hesap Kodu</th>
                    <th className="px-3 py-2 text-left">Açıklama</th>
                    <th className="px-3 py-2 text-right">Borç</th>
                    <th className="px-3 py-2 text-right">Alacak</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {previewYevmiyeRows.map((row, idx) => (
                    <tr key={idx}>
                      <td className="px-3 py-1.5 whitespace-nowrap">{row.evrakTarihi}</td>
                      <td className="px-3 py-1.5 font-mono">{row.evrakNo}</td>
                      <td className="px-3 py-1.5 font-mono font-semibold">{row.hesapKodu}</td>
                      <td className="px-3 py-1.5 text-slate-600">{row.detayAciklama}</td>
                      <td className="px-3 py-1.5 text-right font-mono text-emerald-700">
                        {row.borc > 0 ? row.borc.toFixed(2) : '-'}
                      </td>
                      <td className="px-3 py-1.5 text-right font-mono text-rose-700">
                        {row.alacak > 0 ? row.alacak.toFixed(2) : '-'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between">
              <div className="text-xs font-mono font-semibold text-slate-800">
                Toplam Borç: {formatTL(previewYevmiyeRows.reduce((s, r) => s + r.borc, 0))} | Toplam Alacak:{' '}
                {formatTL(previewYevmiyeRows.reduce((s, r) => s + r.alacak, 0))}
              </div>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => setYevmiyePreviewOpen(false)}>
                  Kapat
                </Button>
                <Button size="sm" onClick={handleExportLuca} className="bg-indigo-600 hover:bg-indigo-700 text-white">
                  <FileSpreadsheet className="w-4 h-4 mr-1.5" />
                  Luca Excel İndir
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
      <ReceiptCameraScannerModal
        open={isCameraOpen}
        onClose={() => setIsCameraOpen(false)}
        onCapture={(file) => void processFiles([file])}
      />
    </div>
  );
}
