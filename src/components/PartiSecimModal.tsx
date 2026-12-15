import { useState, useEffect, useMemo } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Loader2, RotateCcw, Layers, Edit3, AlertTriangle, CheckCircle2, Warehouse } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import type { IStokParti, IDepo } from '@/modules/stok/types/stok.types';

export interface ManualCostOverride {
  mode: 'PARTI' | 'MANUEL_MALIYET' | 'OTOMATIK_FIFO';
  allocations?: Array<{
    girisHareketId: string | null;
    miktar: number;
    birimMaliyet?: number;
    belgeNo?: string;
    tedarikciAdi?: string;
    depoAdi?: string;
  }>;
  manualUnitCost?: number;
  approveCrossWarehouseTransfer?: boolean;
  aciklama?: string;
  realizedUnitCost: number;
  totalCost: number;
}

interface PartiSecimModalProps {
  open: boolean;
  onClose: () => void;
  urunId: string;
  urunAdi: string;
  depoId: string;
  depolar: IDepo[];
  satisMiktari: number;
  cikisHareketId?: string | null;
  initialOverride?: ManualCostOverride | null;
  onApply: (override: ManualCostOverride) => Promise<void> | void;
}

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;
const round4 = (v: number) => Math.round((Number(v) || 0) * 10000) / 10000;
const formatTL = (v: number, digits = 2) =>
  new Intl.NumberFormat('tr-TR', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Number(v) || 0) + ' ₺';

export function PartiSecimModal({
  open,
  onClose,
  urunId,
  urunAdi,
  depoId,
  depolar,
  satisMiktari,
  cikisHareketId,
  initialOverride,
  onApply,
}: PartiSecimModalProps) {
  const [lots, setLots] = useState<IStokParti[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tabMode, setTabMode] = useState<'PARTI' | 'MANUEL_MALIYET'>('PARTI');
  const [showAllWarehouses, setShowAllWarehouses] = useState(false);
  const [selectedQtys, setSelectedQtys] = useState<Record<string, number>>({});
  const [manualUnitCost, setManualUnitCost] = useState<string>('');
  const [approveCrossDepo, setApproveCrossDepo] = useState(false);
  const [aciklama, setAciklama] = useState('');

  useEffect(() => {
    if (!open || !urunId) return;
    setLoading(true);
    setApproveCrossDepo(Boolean(initialOverride?.approveCrossWarehouseTransfer));
    setAciklama(initialOverride?.aciklama || '');

    if (initialOverride?.mode === 'MANUEL_MALIYET') {
      setTabMode('MANUEL_MALIYET');
      setManualUnitCost(String(initialOverride.manualUnitCost ?? initialOverride.realizedUnitCost ?? 0));
    } else {
      setTabMode('PARTI');
    }

    Promise.all([
      apiFetch(`/api/stok/partiler/${urunId}`),
      cikisHareketId ? apiFetch(`/api/stok/tahsisler?cikisHareketId=${cikisHareketId}`) : Promise.resolve(null),
    ])
      .then(([lotRes, allocRes]) => {
        const fetchedLots: IStokParti[] = Array.isArray(lotRes?.data) ? lotRes.data : [];
        const currentAllocs: any[] = Array.isArray(allocRes?.data) ? allocRes.data : [];

        // Bu çıkışın kendi mevcut tüketimini partinin kullanılabilir miktarına geri ekle ki düzenlerken kısıtlamasın
        const ownUsedByLot: Record<string, number> = {};
        for (const a of currentAllocs) {
          if (a.giris_hareket_id) {
            ownUsedByLot[a.giris_hareket_id] = (ownUsedByLot[a.giris_hareket_id] || 0) + (Number(a.miktar) || 0);
          }
        }

        const adjustedLots = fetchedLots.map((l) => {
          const own = ownUsedByLot[l.girisHareketId] || 0;
          return {
            ...l,
            kalanMiktar: Math.min(l.ilkMiktar, round4(l.kalanMiktar + own)),
          };
        });
        setLots(adjustedLots);

        // Başlangıç seçimlerini doldur
        const initMap: Record<string, number> = {};
        if (initialOverride?.mode === 'PARTI' && initialOverride.allocations?.length) {
          for (const a of initialOverride.allocations) {
            if (a.girisHareketId) initMap[a.girisHareketId] = Number(a.miktar) || 0;
          }
        } else if (currentAllocs.length > 0) {
          for (const a of currentAllocs) {
            if (a.giris_hareket_id) initMap[a.giris_hareket_id] = Number(a.miktar) || 0;
          }
          if (currentAllocs.every((a) => !a.giris_hareket_id && a.tahsis_tipi === 'MANUEL')) {
            setTabMode('MANUEL_MALIYET');
            setManualUnitCost(String(currentAllocs[0].birim_maliyet || 0));
          }
        }
        setSelectedQtys(initMap);

        // Eğer seçili depoda hiç açık parti yoksa ama başka depoda varsa otomatik göster
        const sameDepoOpen = adjustedLots.filter((l) => (!depoId || l.depoId === depoId) && l.kalanMiktar > 0);
        if (sameDepoOpen.length === 0 && adjustedLots.some((l) => l.kalanMiktar > 0)) {
          setShowAllWarehouses(true);
        } else {
          setShowAllWarehouses(false);
        }
      })
      .finally(() => setLoading(false));
  }, [open, urunId, depoId, cikisHareketId]);

  const visibleLots = useMemo(() => {
    return lots.filter((l) => {
      const hasSel = (selectedQtys[l.girisHareketId] || 0) > 0;
      if (hasSel) return true;
      if (l.kalanMiktar <= 0) return false;
      if (!showAllWarehouses && depoId && l.depoId !== depoId) return false;
      return true;
    });
  }, [lots, showAllWarehouses, depoId, selectedQtys]);

  const otherDepoHasStock = useMemo(() => {
    if (!depoId) return false;
    return lots.some((l) => l.depoId !== depoId && l.kalanMiktar > 0);
  }, [lots, depoId]);

  const usesCrossWarehouse = useMemo(() => {
    if (!depoId) return false;
    return lots.some((l) => l.depoId !== depoId && (selectedQtys[l.girisHareketId] || 0) > 0);
  }, [lots, depoId, selectedQtys]);

  const summary = useMemo(() => {
    if (tabMode === 'MANUEL_MALIYET') {
      const u = round4(Math.max(0, parseFloat(manualUnitCost) || 0));
      return {
        selectedQty: satisMiktari,
        remainingNeed: 0,
        totalCost: round2(satisMiktari * u),
        unitCost: u,
      };
    }

    let selQty = 0;
    let totCost = 0;
    for (const l of lots) {
      const q = Number(selectedQtys[l.girisHareketId]) || 0;
      if (q > 0) {
        selQty = round4(selQty + q);
        totCost = round2(totCost + round2(q * l.birimMaliyet));
      }
    }
    return {
      selectedQty: selQty,
      remainingNeed: round4(satisMiktari - selQty),
      totalCost: totCost,
      unitCost: selQty > 0 ? round4(totCost / selQty) : 0,
    };
  }, [tabMode, manualUnitCost, satisMiktari, lots, selectedQtys]);

  const handleAutoFillFifo = () => {
    let need = satisMiktari;
    const next: Record<string, number> = {};
    for (const l of visibleLots) {
      if (need <= 0) break;
      if (l.kalanMiktar <= 0) continue;
      const take = round4(Math.min(l.kalanMiktar, need));
      next[l.girisHareketId] = take;
      need = round4(need - take);
    }
    setSelectedQtys(next);
  };

  const handleSave = async () => {
    if (tabMode === 'PARTI') {
      if (Math.abs(summary.remainingNeed) > 0.0001) {
        toast.error(`Seçilen toplam miktar (${summary.selectedQty}) satış miktarına (${satisMiktari}) eşit olmalıdır.`);
        return;
      }
      if (usesCrossWarehouse && !approveCrossDepo) {
        toast.error('Farklı depodaki partiyi kullanmak için otomatik transfer onay kutusunu işaretleyin.');
        return;
      }
    }

    const allocations =
      tabMode === 'PARTI'
        ? lots
            .filter((l) => (selectedQtys[l.girisHareketId] || 0) > 0)
            .map((l) => ({
              girisHareketId: l.girisHareketId,
              miktar: selectedQtys[l.girisHareketId],
              birimMaliyet: l.birimMaliyet,
              belgeNo: l.belgeNo,
              tedarikciAdi: l.tedarikciAdi,
              depoAdi: l.depoAdi,
            }))
        : [];

    const payload: ManualCostOverride = {
      mode: tabMode,
      allocations,
      manualUnitCost: tabMode === 'MANUEL_MALIYET' ? summary.unitCost : undefined,
      approveCrossWarehouseTransfer: usesCrossWarehouse && approveCrossDepo,
      aciklama: aciklama.trim() || undefined,
      realizedUnitCost: summary.unitCost,
      totalCost: summary.totalCost,
    };

    try {
      setSaving(true);
      await onApply(payload);
      onClose();
    } catch (err: any) {
      toast.error(err?.message || 'Parti tahsisi uygulanamadı.');
    } finally {
      setSaving(false);
    }
  };

  const handleRevertFifo = async () => {
    try {
      setSaving(true);
      await onApply({
        mode: 'OTOMATIK_FIFO',
        realizedUnitCost: 0,
        totalCost: 0,
        aciklama: 'Otomatik FIFO sistemine dönüldü',
      });
      onClose();
    } catch (err: any) {
      toast.error(err?.message || 'Otomatik FIFO\'ya dönülemedi.');
    } finally {
      setSaving(false);
    }
  };

  const currentDepoName = depolar.find((d) => d.id === depoId)?.ad || 'Varsayılan Depo';

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-4xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Layers className="w-5 h-5 text-indigo-600" />
            Stok Partisi & Maliyet Seçimi — <span className="text-indigo-700">{urunAdi}</span>
          </DialogTitle>
          <DialogDescription className="text-xs flex flex-wrap items-center gap-3">
            <span>Satış Miktarı: <strong className="text-slate-900">{satisMiktari}</strong></span>
            <span>•</span>
            <span className="flex items-center gap-1">
              <Warehouse className="w-3.5 h-3.5 text-slate-500" />
              Seçili Depo: <strong className="text-slate-900">{currentDepoName}</strong>
            </span>
          </DialogDescription>
        </DialogHeader>

        {/* Mod Seçimi */}
        <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-100 p-1.5 rounded-xl">
          <div className="flex gap-1">
            <button
              type="button"
              onClick={() => setTabMode('PARTI')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                tabMode === 'PARTI' ? 'bg-white text-indigo-700 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              📦 Açık Alış Partilerinden Seç (1 veya Çoklu Parti)
            </button>
            <button
              type="button"
              onClick={() => setTabMode('MANUEL_MALIYET')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                tabMode === 'MANUEL_MALIYET' ? 'bg-white text-amber-700 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Edit3 className="w-3 h-3 inline mr-1" />
              Manuel Birim Maliyet Gir
            </button>
          </div>

          {tabMode === 'PARTI' && (
            <div className="flex items-center gap-2">
              {otherDepoHasStock && (
                <label className="flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer bg-white px-2.5 py-1 rounded-md border">
                  <input
                    type="checkbox"
                    checked={showAllWarehouses}
                    onChange={(e) => setShowAllWarehouses(e.target.checked)}
                  />
                  Diğer Depoları Göster
                </label>
              )}
              <Button type="button" size="sm" variant="outline" className="h-7 text-xs bg-white" onClick={handleAutoFillFifo}>
                FIFO Sırasıyla Doldur
              </Button>
            </div>
          )}
        </div>

        {tabMode === 'PARTI' ? (
          <div className="space-y-3">
            {loading ? (
              <div className="py-10 text-center text-slate-400 text-xs">
                <Loader2 className="w-6 h-6 animate-spin mx-auto mb-2 text-indigo-600" />
                Alış partileri yükleniyor...
              </div>
            ) : visibleLots.length === 0 ? (
              <div className="p-6 text-center rounded-xl border border-dashed border-amber-300 bg-amber-50/50 text-xs text-amber-900 space-y-2">
                <AlertTriangle className="w-6 h-6 mx-auto text-amber-600" />
                <p className="font-semibold">Bu depoda kullanılabilir açık alış partisi bulunamadı.</p>
                <p className="text-amber-700">
                  {otherDepoHasStock
                    ? 'Üstteki "Diğer Depoları Göster" kutusunu işaretleyerek başka depodaki partileri görebilir veya "Manuel Birim Maliyet Gir" sekmesini kullanabilirsiniz.'
                    : '"Manuel Birim Maliyet Gir" sekmesinden birim maliyet girebilir veya otomatik tahmini/belirsiz maliyetle devam edebilirsiniz.'}
                </p>
              </div>
            ) : (
              <div className="border rounded-xl overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b text-slate-600">
                    <tr>
                      <th className="px-2.5 py-2 text-left">Alış Tarihi</th>
                      <th className="px-2.5 py-2 text-left">Belge / Kaynak</th>
                      <th className="px-2.5 py-2 text-left">Tedarikçi</th>
                      <th className="px-2.5 py-2 text-left">Depo</th>
                      <th className="px-2.5 py-2 text-right">İlk / Kalan</th>
                      <th className="px-2.5 py-2 text-right">Birim Maliyet</th>
                      <th className="px-2.5 py-2 text-right w-32">Kullanılacak</th>
                      <th className="px-2.5 py-2 text-right">Toplam Maliyet</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {visibleLots.map((lot) => {
                      const usedHere = selectedQtys[lot.girisHareketId] || 0;
                      const isOtherDepo = Boolean(depoId && lot.depoId !== depoId);
                      return (
                        <tr key={lot.girisHareketId} className={usedHere > 0 ? 'bg-indigo-50/50' : 'hover:bg-slate-50'}>
                          <td className="px-2.5 py-2 whitespace-nowrap font-medium">
                            {String(lot.tarih || '').slice(0, 10)}
                          </td>
                          <td className="px-2.5 py-2 whitespace-nowrap">
                            <div className="font-mono font-semibold text-slate-800">{lot.belgeNo || '-'}</div>
                            <Badge variant="outline" className="text-[9px] px-1 py-0">
                              {lot.kaynakTipi === 'FATURASIZ' ? 'Faturasız Alış' : lot.tip}
                            </Badge>
                          </td>
                          <td className="px-2.5 py-2 max-w-[160px] truncate" title={lot.tedarikciAdi}>
                            {lot.tedarikciAdi || '-'}
                          </td>
                          <td className="px-2.5 py-2 whitespace-nowrap">
                            <span className={isOtherDepo ? 'text-amber-700 font-semibold' : 'text-slate-700'}>
                              {lot.depoAdi || lot.depoId}
                            </span>
                          </td>
                          <td className="px-2.5 py-2 text-right font-mono whitespace-nowrap">
                            <span className="text-slate-400">{lot.ilkMiktar} / </span>
                            <strong className="text-emerald-700">{lot.kalanMiktar}</strong>
                          </td>
                          <td className="px-2.5 py-2 text-right font-mono font-semibold text-slate-800 whitespace-nowrap">
                            {formatTL(lot.birimMaliyet, 2)}
                          </td>
                          <td className="px-2.5 py-2 text-right">
                            <div className="flex items-center justify-end gap-1">
                              <Input
                                type="number"
                                min="0"
                                max={lot.kalanMiktar}
                                step="0.01"
                                value={usedHere || ''}
                                placeholder="0"
                                onChange={(e) => {
                                  const raw = Math.max(0, parseFloat(e.target.value) || 0);
                                  const clamped = Math.min(lot.kalanMiktar, raw);
                                  setSelectedQtys((prev) => ({ ...prev, [lot.girisHareketId]: clamped }));
                                }}
                                className="h-7 w-20 text-xs text-right font-mono"
                              />
                              <button
                                type="button"
                                title="Kalan ihtiyacı bu partiden tamamla"
                                onClick={() => {
                                  const otherSum = Object.entries(selectedQtys)
                                    .filter(([k]) => k !== lot.girisHareketId)
                                    .reduce((s, [, v]) => s + (Number(v) || 0), 0);
                                  const need = Math.max(0, round4(satisMiktari - otherSum));
                                  const take = Math.min(lot.kalanMiktar, need);
                                  setSelectedQtys((prev) => ({ ...prev, [lot.girisHareketId]: take }));
                                }}
                                className="px-1.5 py-1 rounded bg-slate-100 hover:bg-indigo-100 text-[10px] font-semibold text-indigo-700"
                              >
                                Seç
                              </button>
                            </div>
                          </td>
                          <td className="px-2.5 py-2 text-right font-mono font-semibold text-indigo-700 whitespace-nowrap">
                            {usedHere > 0 ? formatTL(round2(usedHere * lot.birimMaliyet)) : '-'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {usesCrossWarehouse && (
              <label className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 cursor-pointer">
                <input
                  type="checkbox"
                  checked={approveCrossDepo}
                  onChange={(e) => setApproveCrossDepo(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  <strong>Farklı Depodan Stok Kullanım Onayı:</strong> Seçtiğiniz partilerden en az biri başka bir depoda bulunuyor. Onayladığınızda kaynak depodan <strong>{currentDepoName}</strong> deposuna maliyet geçmişi korunarak otomatik transfer hareketi oluşturulacaktır.
                </span>
              </label>
            )}
          </div>
        ) : (
          <div className="p-4 rounded-xl bg-amber-50/50 border border-amber-200 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-amber-900">KDV Hariç Manuel Birim Maliyet (TL)</Label>
                <Input
                  type="number"
                  min="0"
                  step="0.0001"
                  value={manualUnitCost}
                  onChange={(e) => setManualUnitCost(e.target.value)}
                  placeholder="Örn: 125.50"
                  className="h-9 bg-white font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-amber-900">Hesaplanan Toplam Maliyet</Label>
                <div className="h-9 px-3 rounded-md border bg-white flex items-center font-mono font-bold text-slate-900 text-sm">
                  {formatTL(summary.totalCost)}
                </div>
              </div>
            </div>
            <p className="text-[11px] text-amber-800">
              Bu seçim <strong>MANUEL</strong> olarak kilitlenir; fatura tekrar kaydedildiğinde veya otomatik FIFO yeniden hesaplandığında değiştirilmez.
            </p>
          </div>
        )}

        <div className="space-y-1.5">
          <Label className="text-xs text-slate-600">Denetim Notu / Açıklama (Opsiyonel)</Label>
          <Input
            value={aciklama}
            onChange={(e) => setAciklama(e.target.value)}
            placeholder="Örn: Müşteri siparişi özel partiden karşılandı..."
            className="h-8 text-xs"
          />
        </div>

        {/* Alt Özet Bandı */}
        <div className="p-3 rounded-xl bg-slate-900 text-white flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-4">
            <span>
              Seçilen Miktar:{' '}
              <strong className={Math.abs(summary.remainingNeed) < 0.0001 ? 'text-emerald-400' : 'text-amber-400'}>
                {summary.selectedQty} / {satisMiktari}
              </strong>
            </span>
            {Math.abs(summary.remainingNeed) >= 0.0001 && tabMode === 'PARTI' && (
              <span className="text-amber-300">
                ({summary.remainingNeed > 0 ? `${summary.remainingNeed} eksik` : `${Math.abs(summary.remainingNeed)} fazla`})
              </span>
            )}
          </div>
          <div className="flex items-center gap-4 font-mono">
            <span>Birim Maliyet: <strong>{formatTL(summary.unitCost, 2)}</strong></span>
            <span>Toplam Maliyet: <strong className="text-emerald-400">{formatTL(summary.totalCost)}</strong></span>
          </div>
        </div>

        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 sm:justify-between">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleRevertFifo}
            disabled={saving}
            className="text-xs text-slate-600"
          >
            <RotateCcw className="w-3.5 h-3.5 mr-1.5" />
            Otomatik FIFO'ya Dön
          </Button>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={saving}>
              Vazgeç
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={handleSave}
              disabled={saving || (tabMode === 'PARTI' && Math.abs(summary.remainingNeed) >= 0.0001)}
              className="bg-indigo-600 hover:bg-indigo-700 text-white"
            >
              {saving ? <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> : <CheckCircle2 className="w-4 h-4 mr-1.5" />}
              Maliyet Seçimini Kilitle & Uygula
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
