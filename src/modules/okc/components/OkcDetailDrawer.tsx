import { useState, useEffect, useMemo } from 'react';
import {
  X,
  RotateCw,
  RotateCcw,
  ZoomIn,
  ZoomOut,
  Sparkles,
  ScanText,
  Save,
  CheckCircle2,
  AlertTriangle,
  FileText,
  Loader2,
  Eye,
  Calculator,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { LucaAccountSelect } from '@/components/LucaAccountSelect';
import { toast } from 'sonner';
import type { OkcRecord, OkcBelgeTipi, OkcOdemeYontemi } from '../types';
import { preprocessReceiptImage } from '../utils/imagePreprocess';
import { runLocalOcr } from '../utils/localOcrEngine';
import { parseTurkishReceiptText } from '../utils/turkishReceiptParser';
import { analyzeReceiptWithHybridAi } from '../utils/hybridAiFallback';
import { buildSingleRecordYevmiye, DEFAULT_OKC_KDV_MAP } from '../utils/okcLucaExport';

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;

interface OkcDetailDrawerProps {
  record: OkcRecord | null;
  open: boolean;
  onClose: () => void;
  onSave: (updated: OkcRecord) => Promise<void>;
}

export function OkcDetailDrawer({ record, open, onClose, onSave }: OkcDetailDrawerProps) {
  const [form, setForm] = useState<OkcRecord | null>(null);
  const [rotation, setRotation] = useState<0 | 90 | 180 | 270>(0);
  const [zoom, setZoom] = useState(1);
  const [saving, setSaving] = useState(false);
  const [reOcrLoading, setReOcrLoading] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [showRawText, setShowRawText] = useState(false);

  useEffect(() => {
    if (record) {
      setForm({ ...record });
      setRotation(0);
      setZoom(1);
      setShowRawText(false);
    }
  }, [record]);

  const yevmiyeRows = useMemo(() => {
    if (!form) return [];
    return buildSingleRecordYevmiye(form, DEFAULT_OKC_KDV_MAP);
  }, [form]);

  const yevmiyeTotals = useMemo(() => {
    const borc = round2(yevmiyeRows.reduce((s, r) => s + r.borc, 0));
    const alacak = round2(yevmiyeRows.reduce((s, r) => s + r.alacak, 0));
    return { borc, alacak, balanced: Math.abs(borc - alacak) < 0.02 };
  }, [yevmiyeRows]);

  if (!open || !form) return null;

  const imageSrc = form.imageDataUrl || form.dosyaYolu || '';
  const isZ = form.belgeTipi === 'z_raporu';

  const updateField = <K extends keyof OkcRecord>(key: K, val: OkcRecord[K]) => {
    setForm((prev) => (prev ? { ...prev, [key]: val } : prev));
  };

  const recalcFromMultiKdv = (next: OkcRecord): OkcRecord => {
    const kdvSum = round2((next.kdv1Tutar || 0) + (next.kdv10Tutar || 0) + (next.kdv20Tutar || 0));
    const matSum = round2((next.kdv0Matrah || 0) + (next.kdv1Matrah || 0) + (next.kdv10Matrah || 0) + (next.kdv20Matrah || 0));
    if (matSum > 0 || kdvSum > 0) {
      const toplam = round2(matSum + kdvSum);
      return { ...next, matrah: matSum, kdvTutari: kdvSum, toplamTutar: toplam };
    }
    return next;
  };

  const handleMultiKdvChange = (
    rate: 0 | 1 | 10 | 20,
    field: 'matrah' | 'tutar',
    rawVal: string
  ) => {
    const val = round2(parseFloat(rawVal) || 0);
    setForm((prev) => {
      if (!prev) return prev;
      const next = { ...prev };
      if (rate === 0) {
        next.kdv0Matrah = val;
      } else if (rate === 1) {
        if (field === 'matrah') {
          next.kdv1Matrah = val;
          next.kdv1Tutar = round2(val * 0.01);
        } else {
          next.kdv1Tutar = val;
        }
      } else if (rate === 10) {
        if (field === 'matrah') {
          next.kdv10Matrah = val;
          next.kdv10Tutar = round2(val * 0.10);
        } else {
          next.kdv10Tutar = val;
        }
      } else if (rate === 20) {
        if (field === 'matrah') {
          next.kdv20Matrah = val;
          next.kdv20Tutar = round2(val * 0.20);
        } else {
          next.kdv20Tutar = val;
        }
      }
      return recalcFromMultiKdv(next);
    });
  };

  const getCurrentImageDataUrl = async (): Promise<string> => {
    if (!imageSrc) throw new Error('Bu kayıtta belge görseli bulunmuyor.');
    if (imageSrc.startsWith('data:')) return imageSrc;
    const res = await fetch(imageSrc);
    if (!res.ok) throw new Error('Belge görseli sunucudan alınamadı.');
    const blob = await res.blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Görsel okunamadı.'));
      reader.readAsDataURL(blob);
    });
  };

  const handleRerunLocalOcr = async () => {
    try {
      setReOcrLoading(true);
      const rawUrl = await getCurrentImageDataUrl();
      const pre = await preprocessReceiptImage(rawUrl, { rotation, enhanceContrast: true });
      const ocr = await runLocalOcr(pre.ocrDataUrl);
      const parsed = parseTurkishReceiptText(ocr.text, ocr.confidence, {
        forcedType: form.belgeTipi,
        fileName: form.dosyaAdi,
      });
      setForm((prev) =>
        prev
          ? {
              ...prev,
              ...parsed,
              id: prev.id,
              imageDataUrl: pre.displayDataUrl,
              okumaYontemi: 'yerel_ocr',
            }
          : prev
      );
      setRotation(0);
      toast.success(`Yerel OCR tamamlandı (Güven: %${parsed.ocrGuven})`);
    } catch (err: any) {
      toast.error('Yerel OCR hatası: ' + (err?.message || 'Bilinmeyen hata'));
    } finally {
      setReOcrLoading(false);
    }
  };

  const handleRunHybridAi = async () => {
    try {
      setAiLoading(true);
      const rawUrl = await getCurrentImageDataUrl();
      const pre = await preprocessReceiptImage(rawUrl, { rotation, enhanceContrast: false });
      const aiRes = await analyzeReceiptWithHybridAi(pre.displayDataUrl, form.belgeTipi, form.hamOcrMetni);
      setForm((prev) =>
        prev
          ? {
              ...prev,
              ...aiRes,
              id: prev.id,
              imageDataUrl: rotation !== 0 ? pre.displayDataUrl : prev.imageDataUrl,
              okumaYontemi: 'hibrit_ai',
            }
          : prev
      );
      setRotation(0);
      toast.success('Hibrit AI okuması tamamlandı ve alanlar güncellendi.');
    } catch (err: any) {
      toast.error('AI okuma hatası: ' + (err?.message || 'Bilinmeyen hata'));
    } finally {
      setAiLoading(false);
    }
  };

  const handleSaveClick = async () => {
    try {
      setSaving(true);
      await onSave(form);
      onClose();
    } catch (err: any) {
      toast.error('Kaydetme hatası: ' + (err?.message || 'Bilinmeyen hata'));
    } finally {
      setSaving(false);
    }
  };

  const paymentSum = round2((form.nakitTutar || 0) + (form.krediKartiTutar || 0) + (form.yemekKartiTutar || 0));
  const paymentDiff = round2((form.toplamTutar || 0) - paymentSum);

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl max-h-[94vh] flex flex-col overflow-hidden border border-slate-200">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
          <div className="flex items-center gap-3 min-w-0">
            <Badge className={isZ ? 'bg-purple-600 text-white' : 'bg-emerald-600 text-white'}>
              {isZ ? 'Z RAPORU' : 'ÖKC FİŞİ'}
            </Badge>
            <h2 className="font-semibold text-slate-800 truncate">
              {form.unvan || form.dosyaAdi || 'Belge Detayı'}
            </h2>
            <Badge
              variant="outline"
              className={
                form.okumaYontemi === 'hibrit_ai'
                  ? 'border-indigo-300 bg-indigo-50 text-indigo-700'
                  : form.ocrGuven >= 75
                  ? 'border-emerald-300 bg-emerald-50 text-emerald-700'
                  : 'border-amber-300 bg-amber-50 text-amber-700'
              }
            >
              {form.okumaYontemi === 'hibrit_ai'
                ? 'Hibrit AI'
                : form.okumaYontemi === 'manuel'
                ? 'Manuel'
                : `Yerel OCR %${Math.round(form.ocrGuven)}`}
            </Badge>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="icon" onClick={onClose}>
              <X className="w-5 h-5" />
            </Button>
          </div>
        </div>

        {/* Body: 2-Column Split */}
        <div className="flex-1 overflow-hidden grid grid-cols-1 lg:grid-cols-12">
          {/* Left: Image Viewer & OCR Controls */}
          <div className="lg:col-span-5 border-b lg:border-b-0 lg:border-r border-slate-200 bg-slate-100/70 flex flex-col max-h-[42vh] lg:max-h-none">
            <div className="p-2.5 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setRotation(((rotation + 270) % 360) as 0 | 90 | 180 | 270)}
                  title="Sola Döndür"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setRotation(((rotation + 90) % 360) as 0 | 90 | 180 | 270)}
                  title="Sağa Döndür"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setZoom((z) => Math.max(0.5, round2(z - 0.2)))}
                  title="Uzaklaştır"
                >
                  <ZoomOut className="w-3.5 h-3.5" />
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setZoom((z) => Math.min(2.5, round2(z + 0.2)))}
                  title="Yakınlaştır"
                >
                  <ZoomIn className="w-3.5 h-3.5" />
                </Button>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!imageSrc || reOcrLoading || aiLoading}
                  onClick={handleRerunLocalOcr}
                  className="text-xs border-emerald-300 text-emerald-700 hover:bg-emerald-50"
                >
                  {reOcrLoading ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <ScanText className="w-3.5 h-3.5 mr-1" />}
                  Yerel OCR
                </Button>
                <Button
                  size="sm"
                  disabled={!imageSrc || aiLoading || reOcrLoading}
                  onClick={handleRunHybridAi}
                  className="text-xs bg-indigo-600 hover:bg-indigo-700 text-white"
                >
                  {aiLoading ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <Sparkles className="w-3.5 h-3.5 mr-1" />}
                  AI ile Oku
                </Button>
              </div>
            </div>

            <div className="flex-1 overflow-auto p-4 flex items-center justify-center">
              {imageSrc ? (
                <img
                  src={imageSrc}
                  alt={form.dosyaAdi || 'Belge'}
                  className="max-w-full rounded-lg shadow-md border border-slate-300 transition-transform duration-200 bg-white"
                  style={{
                    transform: `rotate(${rotation}deg) scale(${zoom})`,
                    transformOrigin: 'center center',
                  }}
                />
              ) : (
                <div className="text-center text-slate-400 py-12">
                  <FileText className="w-12 h-12 mx-auto mb-2 opacity-40" />
                  <p className="text-sm">Görsel eklenmemiş (manuel kayıt)</p>
                </div>
              )}
            </div>

            {form.hamOcrMetni && (
              <div className="border-t border-slate-200 bg-white">
                <button
                  type="button"
                  onClick={() => setShowRawText((s) => !s)}
                  className="w-full px-3 py-2 text-xs font-medium text-slate-600 flex items-center justify-between hover:bg-slate-50"
                >
                  <span className="flex items-center gap-1.5">
                    <Eye className="w-3.5 h-3.5" />
                    Ham Yerel OCR Metnini {showRawText ? 'Gizle' : 'Göster'}
                  </span>
                  <span className="text-slate-400">{form.hamOcrMetni.length} karakter</span>
                </button>
                {showRawText && (
                  <pre className="p-3 text-[11px] bg-slate-900 text-slate-100 max-h-40 overflow-auto whitespace-pre-wrap font-mono">
                    {form.hamOcrMetni}
                  </pre>
                )}
              </div>
            )}
          </div>

          {/* Right: Editable Accounting Form + Live Yevmiye Preview */}
          <div className="lg:col-span-7 overflow-y-auto p-5 space-y-5">
            {/* Belge Türü Seçimi */}
            <div className="grid grid-cols-2 gap-2 p-1 bg-slate-100 rounded-xl">
              {(['okc_fis', 'z_raporu'] as OkcBelgeTipi[]).map((tip) => (
                <button
                  key={tip}
                  type="button"
                  onClick={() => {
                    updateField('belgeTipi', tip);
                    if (tip === 'z_raporu' && form.giderSatisHesapKodu?.startsWith('7')) {
                      updateField('giderSatisHesapKodu', '600.01');
                    } else if (tip === 'okc_fis' && form.giderSatisHesapKodu?.startsWith('6')) {
                      updateField('giderSatisHesapKodu', '770.01');
                    }
                  }}
                  className={`py-2 px-3 rounded-lg text-xs font-semibold transition-all ${
                    form.belgeTipi === tip
                      ? tip === 'z_raporu'
                        ? 'bg-purple-600 text-white shadow-sm'
                        : 'bg-emerald-600 text-white shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tip === 'okc_fis' ? 'ÖKC Gider Fişi (Alış / 770-191)' : 'Z Raporu (Satış / 600-391-100-108)'}
                </button>
              ))}
            </div>

            {/* Temel Bilgiler */}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div>
                <Label className="text-xs text-slate-600">Tarih</Label>
                <Input
                  type="date"
                  value={form.tarih || ''}
                  onChange={(e) => updateField('tarih', e.target.value)}
                  className="h-9 text-sm mt-1"
                />
              </div>
              <div>
                <Label className="text-xs text-slate-600">{isZ ? 'Z Rapor No' : 'Fiş / Belge No'}</Label>
                <Input
                  value={isZ ? form.zNo : form.belgeNo}
                  onChange={(e) =>
                    isZ ? updateField('zNo', e.target.value) : updateField('belgeNo', e.target.value)
                  }
                  placeholder={isZ ? 'Örn: 0145' : 'Örn: 0042'}
                  className="h-9 text-sm mt-1"
                />
              </div>
              <div>
                <Label className="text-xs text-slate-600">{isZ ? 'EKÜ / Cihaz No' : 'Satıcı VKN / TCKN'}</Label>
                <Input
                  value={isZ ? form.ekuNo : form.vknTckn}
                  onChange={(e) =>
                    isZ ? updateField('ekuNo', e.target.value) : updateField('vknTckn', e.target.value)
                  }
                  placeholder={isZ ? 'Opsiyonel' : '10-11 hane'}
                  className="h-9 text-sm mt-1"
                />
              </div>
              <div className="col-span-2">
                <Label className="text-xs text-slate-600">{isZ ? 'İşyeri / Şube Adı' : 'Satıcı Ünvanı'}</Label>
                <Input
                  value={form.unvan || ''}
                  onChange={(e) => updateField('unvan', e.target.value)}
                  placeholder="İşletme / Satıcı adı"
                  className="h-9 text-sm mt-1"
                />
              </div>
              <div>
                <Label className="text-xs text-slate-600">Saat</Label>
                <Input
                  value={form.saat || ''}
                  onChange={(e) => updateField('saat', e.target.value)}
                  placeholder="HH:MM"
                  className="h-9 text-sm mt-1"
                />
              </div>
            </div>

            {/* Ana Tutarlar */}
            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700 flex items-center gap-1.5">
                  <Calculator className="w-3.5 h-3.5 text-indigo-600" />
                  Tutar & Çoklu KDV Dağılımı
                </span>
                <div className="flex items-center gap-1">
                  <span className="text-[11px] text-slate-500 mr-1">Hızlı KDV Oranı:</span>
                  {([0, 1, 10, 20] as const).map((rate) => (
                    <button
                      key={rate}
                      type="button"
                      onClick={() => {
                        setForm((prev) => {
                          if (!prev) return prev;
                          const tot = round2(prev.toplamTutar || 0);
                          const mat = rate === 0 ? tot : round2(tot / (1 + rate / 100));
                          const kdv = round2(tot - mat);
                          return {
                            ...prev,
                            matrah: mat,
                            kdvTutari: kdv,
                            kdv0Matrah: rate === 0 ? mat : 0,
                            kdv1Matrah: rate === 1 ? mat : 0,
                            kdv1Tutar: rate === 1 ? kdv : 0,
                            kdv10Matrah: rate === 10 ? mat : 0,
                            kdv10Tutar: rate === 10 ? kdv : 0,
                            kdv20Matrah: rate === 20 ? mat : 0,
                            kdv20Tutar: rate === 20 ? kdv : 0,
                          };
                        });
                      }}
                      className="px-2 py-0.5 rounded-md text-[11px] font-semibold border border-slate-300 bg-white hover:bg-indigo-50 hover:border-indigo-400 hover:text-indigo-700 transition-colors"
                    >
                      %{rate}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <Label className="text-xs text-slate-600">Toplam Matrah</Label>
                  <Input
                    type="number"
                    step="0.01"
                    value={form.matrah}
                    onChange={(e) => {
                      const m = round2(parseFloat(e.target.value) || 0);
                      setForm((prev) => prev ? { ...prev, matrah: m, toplamTutar: round2(m + (prev.kdvTutari || 0)) } : prev);
                    }}
                    className="h-9 text-sm mt-1 font-medium"
                  />
                </div>
                <div>
                  <Label className="text-xs text-slate-600">Toplam KDV</Label>
                  <Input
                    type="number"
                    step="0.01"
                    value={form.kdvTutari}
                    onChange={(e) => {
                      const k = round2(parseFloat(e.target.value) || 0);
                      setForm((prev) => prev ? { ...prev, kdvTutari: k, matrah: round2(Math.max(0, (prev.toplamTutar || 0) - k)) } : prev);
                    }}
                    className="h-9 text-sm mt-1 font-medium"
                  />
                </div>
                <div>
                  <Label className="text-xs font-semibold text-slate-800">Genel Toplam (TL)</Label>
                  <Input
                    type="number"
                    step="0.01"
                    value={form.toplamTutar}
                    onChange={(e) => {
                      const t = round2(parseFloat(e.target.value) || 0);
                      setForm((prev) => prev ? { ...prev, toplamTutar: t, matrah: round2(Math.max(0, t - (prev.kdvTutari || 0))) } : prev);
                    }}
                    className="h-9 text-sm mt-1 font-bold text-indigo-700 border-indigo-300"
                  />
                </div>
              </div>

              {/* Çoklu KDV Oranları */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-slate-200">
                <div className="bg-white p-2 rounded-lg border border-slate-200">
                  <div className="text-[11px] font-semibold text-slate-600 mb-1">%0 Matrah</div>
                  <Input
                    type="number"
                    step="0.01"
                    value={form.kdv0Matrah}
                    onChange={(e) => handleMultiKdvChange(0, 'matrah', e.target.value)}
                    className="h-7 text-xs"
                  />
                </div>
                <div className="bg-white p-2 rounded-lg border border-slate-200 space-y-1">
                  <div className="text-[11px] font-semibold text-emerald-700">%1 Matrah / KDV</div>
                  <div className="grid grid-cols-2 gap-1">
                    <Input
                      type="number"
                      step="0.01"
                      placeholder="Matrah"
                      value={form.kdv1Matrah}
                      onChange={(e) => handleMultiKdvChange(1, 'matrah', e.target.value)}
                      className="h-7 text-xs px-1.5"
                    />
                    <Input
                      type="number"
                      step="0.01"
                      placeholder="KDV"
                      value={form.kdv1Tutar}
                      onChange={(e) => handleMultiKdvChange(1, 'tutar', e.target.value)}
                      className="h-7 text-xs px-1.5"
                    />
                  </div>
                </div>
                <div className="bg-white p-2 rounded-lg border border-slate-200 space-y-1">
                  <div className="text-[11px] font-semibold text-blue-700">%10 Matrah / KDV</div>
                  <div className="grid grid-cols-2 gap-1">
                    <Input
                      type="number"
                      step="0.01"
                      placeholder="Matrah"
                      value={form.kdv10Matrah}
                      onChange={(e) => handleMultiKdvChange(10, 'matrah', e.target.value)}
                      className="h-7 text-xs px-1.5"
                    />
                    <Input
                      type="number"
                      step="0.01"
                      placeholder="KDV"
                      value={form.kdv10Tutar}
                      onChange={(e) => handleMultiKdvChange(10, 'tutar', e.target.value)}
                      className="h-7 text-xs px-1.5"
                    />
                  </div>
                </div>
                <div className="bg-white p-2 rounded-lg border border-slate-200 space-y-1">
                  <div className="text-[11px] font-semibold text-purple-700">%20 Matrah / KDV</div>
                  <div className="grid grid-cols-2 gap-1">
                    <Input
                      type="number"
                      step="0.01"
                      placeholder="Matrah"
                      value={form.kdv20Matrah}
                      onChange={(e) => handleMultiKdvChange(20, 'matrah', e.target.value)}
                      className="h-7 text-xs px-1.5"
                    />
                    <Input
                      type="number"
                      step="0.01"
                      placeholder="KDV"
                      value={form.kdv20Tutar}
                      onChange={(e) => handleMultiKdvChange(20, 'tutar', e.target.value)}
                      className="h-7 text-xs px-1.5"
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Z Raporu Tahsilat Ayrımı (Kasa / POS / Yemek Kartı) veya ÖKC Ödeme Tipi */}
            {isZ ? (
              <div className="p-3.5 rounded-xl bg-purple-50/70 border border-purple-200 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-purple-900">
                    Z Raporu Tahsilat Ayrımı (Kasa / POS / Yemek Kartı)
                  </span>
                  {Math.abs(paymentDiff) <= 0.02 ? (
                    <Badge className="bg-emerald-100 text-emerald-800 border-emerald-300 text-[11px]">
                      <CheckCircle2 className="w-3 h-3 mr-1" /> Tahsilat Dengeli
                    </Badge>
                  ) : (
                    <Badge className="bg-amber-100 text-amber-800 border-amber-300 text-[11px]">
                      <AlertTriangle className="w-3 h-3 mr-1" /> Fark: {paymentDiff.toFixed(2)} TL
                    </Badge>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <Label className="text-xs text-purple-900">Nakit (Kasa 100)</Label>
                    <Input
                      type="number"
                      step="0.01"
                      value={form.nakitTutar}
                      onChange={(e) => updateField('nakitTutar', round2(parseFloat(e.target.value) || 0))}
                      className="h-9 text-sm mt-1 bg-white"
                    />
                  </div>
                  <div>
                    <Label className="text-xs text-purple-900">Kredi Kartı / POS (108)</Label>
                    <Input
                      type="number"
                      step="0.01"
                      value={form.krediKartiTutar}
                      onChange={(e) => updateField('krediKartiTutar', round2(parseFloat(e.target.value) || 0))}
                      className="h-9 text-sm mt-1 bg-white"
                    />
                  </div>
                  <div>
                    <Label className="text-xs text-purple-900">Yemek Kartı (108.02)</Label>
                    <Input
                      type="number"
                      step="0.01"
                      value={form.yemekKartiTutar}
                      onChange={(e) => updateField('yemekKartiTutar', round2(parseFloat(e.target.value) || 0))}
                      className="h-9 text-sm mt-1 bg-white"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-purple-200/80">
                  <div>
                    <Label className="text-[11px] text-purple-900">Satış Hesabı (600)</Label>
                    <LucaAccountSelect
                      value={form.giderSatisHesapKodu}
                      onChange={(val) => updateField('giderSatisHesapKodu', val)}
                      placeholder="600.01"
                    />
                  </div>
                  <div>
                    <Label className="text-[11px] text-purple-900">Kasa Hesabı (100)</Label>
                    <LucaAccountSelect
                      value={form.kasaHesapKodu}
                      onChange={(val) => updateField('kasaHesapKodu', val)}
                      placeholder="100.01"
                    />
                  </div>
                  <div>
                    <Label className="text-[11px] text-purple-900">POS / KK Hesabı (108)</Label>
                    <LucaAccountSelect
                      value={form.posHesapKodu}
                      onChange={(val) => updateField('posHesapKodu', val)}
                      placeholder="108.01"
                    />
                  </div>
                </div>
              </div>
            ) : (
              <div className="p-3.5 rounded-xl bg-emerald-50/60 border border-emerald-200 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <Label className="text-xs text-emerald-900">Ödeme Yöntemi</Label>
                    <select
                      value={form.odemeYontemi}
                      onChange={(e) => {
                        const m = e.target.value as OkcOdemeYontemi;
                        updateField('odemeYontemi', m);
                        if (m === 'KREDI_KARTI') updateField('karsiHesapKodu', '309.01');
                        else if (m === 'NAKIT') updateField('karsiHesapKodu', '100.01');
                      }}
                      className="w-full h-9 mt-1 rounded-md border border-slate-300 bg-white px-2.5 text-sm"
                    >
                      <option value="NAKIT">Nakit (Kasa)</option>
                      <option value="KREDI_KARTI">Kredi Kartı</option>
                      <option value="KARMA">Karma</option>
                    </select>
                  </div>
                  <div>
                    <Label className="text-xs text-emerald-900">Gider Hesabı (770/760)</Label>
                    <LucaAccountSelect
                      value={form.giderSatisHesapKodu}
                      onChange={(val) => updateField('giderSatisHesapKodu', val)}
                      placeholder="770.01"
                    />
                  </div>
                  <div>
                    <Label className="text-xs text-emerald-900">Karşı Hesap (100/309/331)</Label>
                    <LucaAccountSelect
                      value={form.karsiHesapKodu}
                      onChange={(val) => updateField('karsiHesapKodu', val)}
                      placeholder="100.01"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Açıklama */}
            <div>
              <Label className="text-xs text-slate-600">Fiş Açıklaması</Label>
              <Input
                value={form.aciklama || ''}
                onChange={(e) => updateField('aciklama', e.target.value)}
                className="h-9 text-sm mt-1"
              />
            </div>

            {/* Canlı Yevmiye / Mahsup Önizleme */}
            <div className="rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-3.5 py-2 bg-slate-800 text-white flex items-center justify-between text-xs">
                <span className="font-semibold">Canlı Yevmiye Fişi Önizleme (Luca)</span>
                <span className={yevmiyeTotals.balanced ? 'text-emerald-300 font-medium' : 'text-amber-300'}>
                  Borç: {yevmiyeTotals.borc.toFixed(2)} | Alacak: {yevmiyeTotals.alacak.toFixed(2)}
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="text-left px-3 py-1.5">Hesap Kodu</th>
                      <th className="text-left px-3 py-1.5">Açıklama</th>
                      <th className="text-right px-3 py-1.5">Borç</th>
                      <th className="text-right px-3 py-1.5">Alacak</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {yevmiyeRows.map((row, idx) => (
                      <tr key={idx} className="hover:bg-slate-50">
                        <td className="px-3 py-1.5 font-mono font-semibold text-slate-800">{row.hesapKodu}</td>
                        <td className="px-3 py-1.5 text-slate-600 truncate max-w-[220px]">{row.detayAciklama}</td>
                        <td className="px-3 py-1.5 text-right font-mono text-emerald-700">
                          {row.borc > 0 ? row.borc.toFixed(2) : '-'}
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono text-rose-700">
                          {row.alacak > 0 ? row.alacak.toFixed(2) : '-'}
                        </td>
                      </tr>
                    ))}
                    {yevmiyeRows.length === 0 && (
                      <tr>
                        <td colSpan={4} className="px-3 py-3 text-center text-slate-400">
                          Tutar girildiğinde yevmiye satırları otomatik oluşur.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <select
              value={form.durum}
              onChange={(e) => updateField('durum', e.target.value as any)}
              className="h-9 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium"
            >
              <option value="bekliyor">Durum: Bekliyor</option>
              <option value="onaylandi">Durum: Onaylandı</option>
              <option value="luca_aktarildi">Durum: Luca Aktarıldı</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={onClose}>
              İptal
            </Button>
            <Button onClick={handleSaveClick} disabled={saving} className="bg-indigo-600 hover:bg-indigo-700 text-white">
              {saving ? <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> : <Save className="w-4 h-4 mr-1.5" />}
              Değişiklikleri Kaydet
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
