import { useEffect, useState, useMemo } from 'react';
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
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Layers,
  Loader2,
  Plus,
  Trash2,
  TrendingUp,
  TrendingDown,
  Warehouse,
  Wrench,
  Edit3,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import { PartiSecimModal, type ManualCostOverride } from '@/components/PartiSecimModal';
import type { IDepo } from '@/modules/stok/types/stok.types';

export interface SatisMaliyetHedef {
  id: string;
  hedefTipi: 'SATIS_FATURA' | 'FATURASIZ_SATIS';
  belgeNo?: string;
  tarih?: string;
  musteriAdi?: string;
  netSatis: number; // KDV hariç net satış tutarı
  faturaTipi?: string; // 'SATIS' | 'IADE'
}

interface SatisMaliyetDetayModalProps {
  open: boolean;
  onClose: () => void;
  hedef: SatisMaliyetHedef | null;
  depolar: IDepo[];
  alisFaturalari?: Array<{ id: string; faturaNo: string; tedarikciAdi: string; matrah: number; toplamTutar: number }>;
  onChanged?: () => void;
}

const MALIYET_TURLERI: Record<string, string> = {
  HIZMET_MALIYETI: 'Hizmet Doğrudan Maliyeti',
  TASERON: 'Taşeron / Alt Yüklenici',
  NAKLIYE_KARGO: 'Nakliye / Kargo / Lojistik',
  MONTAJ_ISCILIK: 'Montaj / İşçilik',
  KOMISYON: 'Satış / Pazaryeri Komisyonu',
  AMBALAJ: 'Ambalaj / Paketleme',
  DIGER: 'Diğer Doğrudan Maliyet',
};

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;
const formatTL = (v: number, digits = 2) =>
  new Intl.NumberFormat('tr-TR', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Number(v) || 0) + ' ₺';

export function SatisMaliyetDetayModal({
  open,
  onClose,
  hedef,
  depolar,
  alisFaturalari = [],
  onChanged,
}: SatisMaliyetDetayModalProps) {
  const [loading, setLoading] = useState(false);
  const [hareketler, setHareketler] = useState<any[]>([]);
  const [tahsisler, setTahsisler] = useState<any[]>([]);
  const [ekMaliyetler, setEkMaliyetler] = useState<any[]>([]);

  // Yeni hizmet/ek maliyet formu
  const [maliyetTuru, setMaliyetTuru] = useState('HIZMET_MALIYETI');
  const [tutar, setTutar] = useState('');
  const [aciklama, setAciklama] = useState('');
  const [bagliAlisId, setBagliAlisId] = useState('NONE');
  const [belgeli, setBelgeli] = useState(true);
  const [addingCost, setAddingCost] = useState(false);

  // Parti Seçim Modalı
  const [partiTarget, setPartiTarget] = useState<any | null>(null);

  const loadData = async () => {
    if (!hedef?.id) return;
    setLoading(true);
    try {
      const [movRes, allocRes, costRes] = await Promise.all([
        apiFetch(`/api/stok/fatura-hareketleri/${hedef.id}`),
        apiFetch(`/api/stok/tahsisler?faturaId=${hedef.id}`),
        apiFetch(`/api/stok/ek-maliyetler?faturaId=${hedef.id}&hedefTipi=${hedef.hedefTipi}`),
      ]);
      setHareketler(Array.isArray(movRes?.data) ? movRes.data : []);
      setTahsisler(Array.isArray(allocRes?.data) ? allocRes.data : []);
      setEkMaliyetler(Array.isArray(costRes?.data) ? costRes.data : []);
    } catch (err: any) {
      toast.error(err?.message || 'Maliyet detayları yüklenemedi.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open && hedef?.id) {
      loadData();
    }
  }, [open, hedef?.id]);

  const allocsByHareket = useMemo(() => {
    const map: Record<string, any[]> = {};
    for (const t of tahsisler) {
      const key = String(t.cikis_hareket_id || '');
      if (!map[key]) map[key] = [];
      map[key].push(t);
    }
    return map;
  }, [tahsisler]);

  const summary = useMemo(() => {
    const netSatis = round2(hedef?.netSatis || 0);
    const smm = round2(
      hareketler.reduce((s, h) => s + (Number(h.miktar) || 0) * (Number(h.birimMaliyet) || 0), 0)
    );
    let hizmet = 0;
    let ek = 0;
    for (const c of ekMaliyetler) {
      const amt = Number(c.tutar) || 0;
      if (c.maliyet_turu === 'HIZMET_MALIYETI' || c.maliyet_turu === 'TASERON') {
        hizmet += amt;
      } else {
        ek += amt;
      }
    }
    hizmet = round2(hizmet);
    ek = round2(ek);
    const toplamMaliyet = round2(smm + hizmet + ek);
    const isIade = hedef?.faturaTipi === 'IADE';
    const brutKar = isIade ? round2(toplamMaliyet - netSatis) : round2(netSatis - toplamMaliyet);
    const karMarji = netSatis > 0 ? round2((brutKar / netSatis) * 100) : 0;
    return { netSatis, smm, hizmet, ek, toplamMaliyet, brutKar, karMarji };
  }, [hedef, hareketler, ekMaliyetler]);

  const handleApplyParti = async (override: ManualCostOverride) => {
    if (!partiTarget) return;
    const res = await apiFetch('/api/stok/tahsisler/manuel', {
      method: 'POST',
      body: JSON.stringify({
        cikisHareketId: partiTarget.id,
        mode: override.mode,
        allocations: override.allocations,
        manualUnitCost: override.manualUnitCost,
        targetDepoId: partiTarget.depoId,
        approveCrossWarehouseTransfer: override.approveCrossWarehouseTransfer,
        aciklama: override.aciklama,
      }),
    });
    if (!res?.success) {
      throw new Error(res?.message || 'Parti tahsisi güncellenemedi.');
    }
    toast.success(
      override.mode === 'OTOMATIK_FIFO'
        ? 'Kalem otomatik FIFO sistemine döndürüldü.'
        : 'Seçilen alış partisi / maliyet kaleme uygulandı.'
    );
    await loadData();
    onChanged?.();
  };

  const handleAddExtraCost = async () => {
    if (!hedef) return;
    const parsedTutar = round2(parseFloat(tutar) || 0);
    if (parsedTutar <= 0) {
      toast.error('Lütfen 0\'dan büyük bir maliyet tutarı (KDV hariç) girin.');
      return;
    }
    try {
      setAddingCost(true);
      const res = await apiFetch('/api/stok/ek-maliyetler', {
        method: 'POST',
        body: JSON.stringify({
          hedefTipi: hedef.hedefTipi,
          faturaId: hedef.id,
          maliyetTuru,
          tutar: parsedTutar,
          tarih: hedef.tarih || new Date().toISOString().slice(0, 10),
          aciklama: aciklama.trim() || null,
          bagliAlisFaturaId: bagliAlisId !== 'NONE' ? bagliAlisId : null,
          belgeli: bagliAlisId !== 'NONE' ? true : belgeli,
        }),
      });
      if (!res?.success) {
        toast.error(res?.message || 'Maliyet eklenemedi.');
        return;
      }
      toast.success('Hizmet / ek maliyet eklendi.');
      setTutar('');
      setAciklama('');
      setBagliAlisId('NONE');
      await loadData();
      onChanged?.();
    } catch (err: any) {
      toast.error(err?.message || 'Maliyet eklenemedi.');
    } finally {
      setAddingCost(false);
    }
  };

  const handleDeleteExtraCost = async (costId: string) => {
    try {
      const res = await apiFetch(`/api/stok/ek-maliyetler/${costId}`, { method: 'DELETE' });
      if (res?.success) {
        toast.success('Ek maliyet silindi.');
        await loadData();
        onChanged?.();
      } else {
        toast.error(res?.message || 'Silinemedi.');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Silinemedi.');
    }
  };

  const renderDurumBadge = (durum?: string) => {
    switch (durum) {
      case 'MANUEL':
        return <Badge className="bg-indigo-100 text-indigo-800 border-indigo-200 text-[10px]">MANUEL SEÇİM</Badge>;
      case 'TAHMINI':
        return <Badge className="bg-amber-100 text-amber-800 border-amber-200 text-[10px]">TAHMİNİ (EKSİ STOK)</Badge>;
      case 'BELIRSIZ':
        return <Badge className="bg-red-100 text-red-800 border-red-200 text-[10px]">BELİRSİZ MALİYET</Badge>;
      default:
        return <Badge className="bg-emerald-100 text-emerald-800 border-emerald-200 text-[10px]">OTOMATİK FIFO</Badge>;
    }
  };

  if (!hedef) return null;

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
        <DialogContent className="sm:max-w-4xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Layers className="w-5 h-5 text-indigo-600" />
              FIFO Parti İzlenebilirlik & Brüt Kârlılık Analizi
            </DialogTitle>
            <DialogDescription className="text-xs flex flex-wrap items-center gap-2">
              <span>Belge: <strong className="text-slate-900">{hedef.belgeNo || '-'}</strong></span>
              {hedef.musteriAdi && (
                <>
                  <span>•</span>
                  <span>Müşteri: <strong className="text-slate-900">{hedef.musteriAdi}</strong></span>
                </>
              )}
              {hedef.tarih && (
                <>
                  <span>•</span>
                  <span>Tarih: <strong className="text-slate-900">{hedef.tarih}</strong></span>
                </>
              )}
              {hedef.hedefTipi === 'FATURASIZ_SATIS' && (
                <Badge className="bg-amber-100 text-amber-900 border-amber-300 text-[10px]">
                  OPERASYONEL FATURASIZ SATIŞ
                </Badge>
              )}
            </DialogDescription>
          </DialogHeader>

          {/* Kârlılık Özet Kartları */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 border border-slate-200 rounded-xl p-3">
            <div>
              <div className="text-[11px] text-slate-500 font-medium">Net Satış (KDV Hariç)</div>
              <div className="text-sm font-bold text-slate-900 mt-0.5">{formatTL(summary.netSatis)}</div>
            </div>
            <div>
              <div className="text-[11px] text-slate-500 font-medium">Stok SMM (FIFO / Parti)</div>
              <div className="text-sm font-bold text-slate-800 mt-0.5">{formatTL(summary.smm)}</div>
            </div>
            <div>
              <div className="text-[11px] text-slate-500 font-medium">Hizmet + Ek Maliyet</div>
              <div className="text-sm font-bold text-slate-800 mt-0.5">{formatTL(summary.hizmet + summary.ek)}</div>
            </div>
            <div className={`rounded-lg px-2.5 py-1.5 ${summary.brutKar >= 0 ? 'bg-emerald-50 border border-emerald-200' : 'bg-red-50 border border-red-200'}`}>
              <div className="text-[11px] font-semibold flex items-center justify-between">
                <span className={summary.brutKar >= 0 ? 'text-emerald-700' : 'text-red-700'}>Brüt Kâr / Marj</span>
                <span className={`text-[11px] font-bold ${summary.brutKar >= 0 ? 'text-emerald-700' : 'text-red-700'}`}>
                  %{summary.karMarji}
                </span>
              </div>
              <div className={`text-sm font-extrabold mt-0.5 flex items-center gap-1 ${summary.brutKar >= 0 ? 'text-emerald-800' : 'text-red-800'}`}>
                {summary.brutKar >= 0 ? <TrendingUp className="w-3.5 h-3.5" /> : <TrendingDown className="w-3.5 h-3.5" />}
                {formatTL(summary.brutKar)}
              </div>
            </div>
          </div>

          {loading ? (
            <div className="py-10 flex flex-col items-center justify-center text-slate-500 gap-2">
              <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />
              <span className="text-xs">Parti tahsisleri ve maliyet kalemleri yükleniyor...</span>
            </div>
          ) : (
            <div className="space-y-5">
              {/* 1. Stok Hareketleri ve Tüketilen Alış Partileri */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                    <Warehouse className="w-4 h-4 text-indigo-600" />
                    Stok Çıkış Kalemleri & Tüketilen Alış Partileri ({hareketler.length})
                  </h4>
                </div>

                {hareketler.length === 0 ? (
                  <div className="text-xs text-slate-500 bg-slate-50 border border-dashed rounded-xl p-4 text-center">
                    Bu satışa bağlı fiziksel stok hareketi bulunmuyor. Hizmet satışı ise aşağıdan doğrudan <strong>Hizmet / Taşeron / Ek Maliyet</strong> ekleyebilirsiniz.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {hareketler.map((mov) => {
                      const allocs = allocsByHareket[mov.id] || [];
                      const depoAdi = depolar.find((d) => d.id === mov.depoId)?.ad || 'Varsayılan Depo';
                      const lineTotalCost = round2((Number(mov.miktar) || 0) * (Number(mov.birimMaliyet) || 0));

                      return (
                        <div key={mov.id} className="border border-slate-200 rounded-xl overflow-hidden bg-white">
                          <div className="bg-slate-50 px-3 py-2 flex flex-wrap items-center justify-between gap-2 border-b">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-bold text-xs text-slate-900">{mov.urunAdi || 'Ürün'}</span>
                              {mov.stokKodu && (
                                <span className="text-[10px] font-mono bg-white border px-1.5 py-0.5 rounded text-slate-600">
                                  {mov.stokKodu}
                                </span>
                              )}
                              <span className="text-[11px] text-slate-600">
                                Miktar: <strong>{mov.miktar}</strong> • Depo: <strong>{depoAdi}</strong>
                              </span>
                              {renderDurumBadge(mov.maliyetDurumu)}
                            </div>

                            <div className="flex items-center gap-2">
                              <div className="text-right text-xs">
                                <span className="text-slate-500">Birim SMM: </span>
                                <strong className="text-slate-900">{formatTL(mov.birimMaliyet || 0)}</strong>
                                <span className="mx-1.5 text-slate-300">|</span>
                                <span className="text-slate-500">Toplam: </span>
                                <strong className="text-indigo-700">{formatTL(lineTotalCost)}</strong>
                              </div>

                              {mov.tip === 'CIKIS' && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  onClick={() => setPartiTarget(mov)}
                                  className="h-7 text-xs gap-1 border-indigo-200 text-indigo-700 hover:bg-indigo-50"
                                >
                                  <Edit3 className="w-3 h-3" />
                                  Partiyi Değiştir
                                </Button>
                              )}
                            </div>
                          </div>

                          {/* Tüketilen Partiler Alt Tablosu */}
                          {allocs.length > 0 ? (
                            <div className="divide-y divide-slate-100">
                              {allocs.map((a: any) => {
                                const kaynakBelge =
                                  a.alis_fatura_no ||
                                  a.faturasiz_no ||
                                  a.giris_ref_no ||
                                  (a.giris_hareket_id ? 'Devir / Manuel Giriş' : 'Açık Parti Yok (Manuel/Tahmini)');
                                const tedarikci = a.tedarikci_adi || a.faturasiz_taraf || '-';
                                return (
                                  <div
                                    key={a.id}
                                    className="px-3 py-1.5 text-xs flex flex-wrap items-center justify-between gap-2 hover:bg-slate-50/70"
                                  >
                                    <div className="flex items-center gap-2 flex-wrap text-slate-600">
                                      <Badge variant="outline" className="text-[10px] font-mono">
                                        {kaynakBelge}
                                      </Badge>
                                      {a.giris_kaynak === 'FATURASIZ' && (
                                        <Badge className="bg-amber-100 text-amber-800 text-[9px]">Faturasız Alış</Badge>
                                      )}
                                      <span>Tedarikçi: <strong className="text-slate-800">{tedarikci}</strong></span>
                                      {a.alis_tarihi && <span>• Alış Tarihi: {a.alis_tarihi}</span>}
                                      {a.depo_adi && <span>• Depo: {a.depo_adi}</span>}
                                    </div>
                                    <div className="font-medium text-slate-800">
                                      {a.miktar} × {formatTL(a.birim_maliyet)} ={' '}
                                      <strong className="text-slate-900">{formatTL(a.toplam_maliyet ?? a.tutar)}</strong>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <div className="px-3 py-2 text-[11px] text-slate-400 italic">
                              {mov.tip === 'GIRIS'
                                ? 'Satış iadesi stoğa geri giriş hareketi'
                                : 'Parti tahsis kaydı bulunmuyor.'}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 2. Hizmet Maliyetleri & Ek Doğrudan Maliyetler */}
              <div className="space-y-2.5 border-t pt-4">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                  <Wrench className="w-4 h-4 text-amber-600" />
                  Hizmet Maliyeti & Satışa Özel Ek Maliyetler ({ekMaliyetler.length})
                </h4>

                {ekMaliyetler.length > 0 && (
                  <div className="divide-y border rounded-xl bg-white">
                    {ekMaliyetler.map((c) => (
                      <div key={c.id} className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2 flex-wrap">
                          <Badge variant="outline" className="text-[10px] bg-amber-50 text-amber-900 border-amber-200">
                            {MALIYET_TURLERI[c.maliyet_turu] || c.maliyet_turu}
                          </Badge>
                          <Badge
                            variant="outline"
                            className={`text-[10px] ${
                              c.belgeli ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-slate-100 text-slate-600'
                            }`}
                          >
                            {c.belgeli ? 'Belgeli' : 'Operasyonel / Belgesiz'}
                          </Badge>
                          {c.aciklama && <span className="text-slate-600">{c.aciklama}</span>}
                        </div>
                        <div className="flex items-center gap-2">
                          <strong className="text-slate-900">{formatTL(c.tutar)}</strong>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => handleDeleteExtraCost(c.id)}
                            className="h-6 w-6 p-0 text-slate-400 hover:text-red-600"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Hızlı Hizmet/Ek Maliyet Ekleme Satırı */}
                <div className="bg-amber-50/50 border border-amber-200/80 rounded-xl p-3 space-y-2.5">
                  <div className="text-[11px] font-semibold text-amber-900">
                    + Bu Satışa Hizmet Maliyeti, Taşeron, Nakliye veya Komisyon Ekle (KDV Hariç)
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                    <div className="sm:col-span-4">
                      <Select value={maliyetTuru} onValueChange={setMaliyetTuru}>
                        <SelectTrigger className="h-8 text-xs bg-white">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {Object.entries(MALIYET_TURLERI).map(([k, label]) => (
                            <SelectItem key={k} value={k} className="text-xs">
                              {label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="sm:col-span-3">
                      <Input
                        type="number"
                        step="0.01"
                        placeholder="Tutar (KDV Hariç ₺)"
                        value={tutar}
                        onChange={(e) => setTutar(e.target.value)}
                        className="h-8 text-xs bg-white"
                      />
                    </div>
                    <div className="sm:col-span-3">
                      <Input
                        placeholder="Açıklama (opsiyonel)"
                        value={aciklama}
                        onChange={(e) => setAciklama(e.target.value)}
                        className="h-8 text-xs bg-white"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={addingCost}
                        onClick={handleAddExtraCost}
                        className="h-8 w-full text-xs gap-1 bg-amber-600 hover:bg-amber-700 text-white"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Ekle
                      </Button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    {alisFaturalari.length > 0 && (
                      <div className="flex items-center gap-2 flex-1 min-w-[240px]">
                        <span className="text-[11px] text-slate-600 shrink-0">Alış/Taşeron Faturası Bağla:</span>
                        <Select
                          value={bagliAlisId}
                          onValueChange={(val) => {
                            setBagliAlisId(val);
                            if (val !== 'NONE') {
                              const found = alisFaturalari.find((a) => a.id === val);
                              if (found && !tutar) {
                                setTutar(String(found.matrah || found.toplamTutar || ''));
                              }
                              setBelgeli(true);
                            }
                          }}
                        >
                          <SelectTrigger className="h-7 text-[11px] bg-white">
                            <SelectValue placeholder="Opsiyonel alış faturası seçin" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="NONE" className="text-xs">Bağlı Fatura Yok</SelectItem>
                            {alisFaturalari.slice(0, 60).map((af) => (
                              <SelectItem key={af.id} value={af.id} className="text-xs">
                                {af.faturaNo} — {af.tedarikciAdi} ({formatTL(af.matrah)})
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    )}

                    {bagliAlisId === 'NONE' && (
                      <label className="flex items-center gap-1.5 text-[11px] text-slate-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={belgeli}
                          onChange={(e) => setBelgeli(e.target.checked)}
                        />
                        Resmî Belgeli Gider
                      </label>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Kapat
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {partiTarget && (
        <PartiSecimModal
          open={Boolean(partiTarget)}
          onClose={() => setPartiTarget(null)}
          urunId={partiTarget.urunId}
          urunAdi={partiTarget.urunAdi || 'Ürün'}
          depoId={partiTarget.depoId || depolar[0]?.id || ''}
          depolar={depolar}
          satisMiktari={Number(partiTarget.miktar) || 1}
          cikisHareketId={partiTarget.id}
          onApply={handleApplyParti}
        />
      )}
    </>
  );
}
