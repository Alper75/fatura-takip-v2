import { useEffect, useMemo, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Edit,
  Layers,
  Loader2,
  Plus,
  Search,
  Trash2,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { useApp } from '@/context/AppContext';
import { useUrunler, useDepolar } from '@/modules/stok/hooks/useStokQuery';
import { SatisMaliyetDetayModal, type SatisMaliyetHedef } from '@/components/SatisMaliyetDetayModal';

interface FaturasizKalemForm {
  kalemRef: string;
  urunId: string;
  urunAdi: string;
  urunTipi: 'STOK' | 'HIZMET';
  depoId: string;
  miktar: string;
  birim: string;
  birimFiyat: string;
}

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;
const formatTL = (v: number) =>
  new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY', minimumFractionDigits: 2 }).format(Number(v) || 0);

export function FaturasizIslemler() {
  const { cariler, alisFaturalari } = useApp();
  const { data: urunler = [] } = useUrunler();
  const { data: depolar = [] } = useDepolar();
  const queryClient = useQueryClient();

  const [records, setRecords] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [tipFilter, setTipFilter] = useState<'ALL' | 'SATIS' | 'ALIS'>('ALL');
  const [search, setSearch] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  // Form Modal State
  const [dialogOpen, setDialogOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [islemTipi, setIslemTipi] = useState<'SATIS' | 'ALIS'>('SATIS');
  const [islemNo, setIslemNo] = useState('');
  const [tarih, setTarih] = useState(() => new Date().toISOString().slice(0, 10));
  const [cariId, setCariId] = useState('NONE');
  const [tarafAdi, setTarafAdi] = useState('');
  const [defaultDepoId, setDefaultDepoId] = useState('');
  const [belgeDurumu, setBelgeDurumu] = useState('BELGESIZ');
  const [aciklama, setAciklama] = useState('');
  const [kalemler, setKalemler] = useState<FaturasizKalemForm[]>([]);

  // Parti / Maliyet Detay Modalı
  const [maliyetHedef, setMaliyetHedef] = useState<SatisMaliyetHedef | null>(null);

  const defaultWarehouseId = useMemo(() => {
    const def = depolar.find((d: any) => d.varsayilan) || depolar[0];
    return def?.id || '';
  }, [depolar]);

  const loadRecords = async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/faturasiz-islemler');
      if (res?.success) {
        setRecords(Array.isArray(res.data) ? res.data : []);
      }
    } catch (err: any) {
      toast.error(err?.message || 'Faturasız işlemler yüklenemedi.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadRecords();
  }, []);

  const openNewModal = (tip: 'SATIS' | 'ALIS') => {
    const dep = defaultWarehouseId;
    setEditingId(null);
    setIslemTipi(tip);
    setIslemNo(`${tip === 'ALIS' ? 'FTA' : 'FTS'}-${Date.now().toString().slice(-6)}`);
    setTarih(new Date().toISOString().slice(0, 10));
    setCariId('NONE');
    setTarafAdi('');
    setDefaultDepoId(dep);
    setBelgeDurumu('BELGESIZ');
    setAciklama('');
    setKalemler([
      {
        kalemRef: `K-${Date.now()}-1`,
        urunId: '',
        urunAdi: '',
        urunTipi: 'STOK',
        depoId: dep,
        miktar: '1',
        birim: 'Adet',
        birimFiyat: '',
      },
    ]);
    setDialogOpen(true);
  };

  const openEditModal = (rec: any) => {
    const dep = rec.depo_id || defaultWarehouseId;
    setEditingId(rec.id);
    setIslemTipi(rec.islem_tipi === 'ALIS' ? 'ALIS' : 'SATIS');
    setIslemNo(rec.islem_no || '');
    setTarih(rec.tarih || new Date().toISOString().slice(0, 10));
    setCariId(rec.cari_id || 'NONE');
    setTarafAdi(rec.taraf_adi || '');
    setDefaultDepoId(dep);
    setBelgeDurumu(rec.belge_durumu || 'BELGESIZ');
    setAciklama(rec.aciklama || '');
    const mappedLines: FaturasizKalemForm[] = (rec.kalemler || []).map((k: any, idx: number) => ({
      kalemRef: k.kalem_ref || `${rec.id}:L${idx + 1}`,
      urunId: k.urun_id || '',
      urunAdi: k.urun_adi || '',
      urunTipi: k.urun_tipi === 'HIZMET' ? 'HIZMET' : 'STOK',
      depoId: k.depo_id || dep,
      miktar: String(k.miktar ?? 1),
      birim: k.birim || 'Adet',
      birimFiyat: String(k.birim_fiyat ?? 0),
    }));
    setKalemler(
      mappedLines.length > 0
        ? mappedLines
        : [
            {
              kalemRef: `K-${Date.now()}-1`,
              urunId: '',
              urunAdi: '',
              urunTipi: 'STOK',
              depoId: dep,
              miktar: '1',
              birim: 'Adet',
              birimFiyat: '',
            },
          ]
    );
    setDialogOpen(true);
  };

  const addKalemRow = () => {
    setKalemler((prev) => [
      ...prev,
      {
        kalemRef: `K-${Date.now()}-${prev.length + 1}`,
        urunId: '',
        urunAdi: '',
        urunTipi: 'STOK',
        depoId: defaultDepoId || defaultWarehouseId,
        miktar: '1',
        birim: 'Adet',
        birimFiyat: '',
      },
    ]);
  };

  const updateKalem = (idx: number, patch: Partial<FaturasizKalemForm>) => {
    setKalemler((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const removeKalem = (idx: number) => {
    setKalemler((prev) => (prev.length <= 1 ? prev : prev.filter((_, i) => i !== idx)));
  };

  const formToplam = useMemo(
    () =>
      round2(
        kalemler.reduce((s, k) => s + (parseFloat(k.miktar) || 0) * (parseFloat(k.birimFiyat) || 0), 0)
      ),
    [kalemler]
  );

  const handleSave = async () => {
    const validLines = kalemler.filter(
      (k) => (k.urunId || k.urunAdi.trim()) && (parseFloat(k.miktar) || 0) > 0
    );
    if (validLines.length === 0) {
      toast.error('Lütfen en az bir geçerli ürün/hizmet kalemi ve miktar girin.');
      return;
    }

    const payload = {
      islemTipi,
      islemNo: islemNo.trim() || undefined,
      tarih,
      cariId: cariId !== 'NONE' ? cariId : null,
      tarafAdi: tarafAdi.trim() || null,
      depoId: defaultDepoId || defaultWarehouseId || null,
      belgeDurumu,
      aciklama: aciklama.trim() || null,
      kalemler: validLines.map((k) => ({
        kalemRef: k.kalemRef,
        urunId: k.urunId || null,
        urunAdi: k.urunAdi,
        urunTipi: k.urunTipi,
        depoId: k.depoId || defaultDepoId || defaultWarehouseId || null,
        miktar: parseFloat(k.miktar) || 1,
        birim: k.birim || 'Adet',
        birimFiyat: parseFloat(k.birimFiyat) || 0,
      })),
    };

    try {
      setSaving(true);
      const url = editingId ? `/api/faturasiz-islemler/${editingId}` : '/api/faturasiz-islemler';
      const method = editingId ? 'PUT' : 'POST';
      const res = await apiFetch(url, { method, body: JSON.stringify(payload) });
      if (!res?.success) {
        toast.error(res?.message || 'Kayıt başarısız oldu.');
        return;
      }
      toast.success(
        editingId
          ? 'Faturasız işlem güncellendi ve FIFO maliyetleri yenilendi.'
          : islemTipi === 'ALIS'
          ? 'Faturasız alış kaydedildi ve yeni FIFO stok partisi oluşturuldu.'
          : 'Faturasız satış kaydedildi ve stoktan FIFO maliyetle düşüldü.'
      );
      setDialogOpen(false);
      await loadRecords();
      queryClient.invalidateQueries({ queryKey: ['stok'] });
    } catch (err: any) {
      toast.error(err?.message || 'Kayıt sırasında hata oluştu.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!window.confirm('Bu faturasız işlemi iptal etmek istediğinize emin misiniz? İlgili stok hareketi ve FIFO tahsisleri geri alınacaktır.')) {
      return;
    }
    try {
      const res = await apiFetch(`/api/faturasiz-islemler/${id}`, { method: 'DELETE' });
      if (res?.success) {
        toast.success('İşlem iptal edildi ve FIFO stok bakiyesi güncellendi.');
        await loadRecords();
        queryClient.invalidateQueries({ queryKey: ['stok'] });
      } else {
        toast.error(res?.message || 'Silinemedi.');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Silinemedi.');
    }
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return records.filter((r) => {
      if (tipFilter !== 'ALL' && r.islem_tipi !== tipFilter) return false;
      if (startDate && r.tarih < startDate) return false;
      if (endDate && r.tarih > endDate) return false;
      if (q) {
        const hay = `${r.islem_no || ''} ${r.taraf_adi || ''} ${r.aciklama || ''} ${(r.kalemler || [])
          .map((k: any) => k.urun_adi)
          .join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [records, tipFilter, startDate, endDate, search]);

  const stats = useMemo(() => {
    let satisToplam = 0;
    let alisToplam = 0;
    let satisMaliyet = 0;
    let brutKar = 0;
    for (const r of filtered) {
      const tutar = Number(r.toplam_tutar) || 0;
      if (r.islem_tipi === 'ALIS') {
        alisToplam += tutar;
      } else {
        satisToplam += tutar;
        satisMaliyet += Number(r.toplamMaliyet) || 0;
        brutKar += Number(r.brutKar) || 0;
      }
    }
    const marj = satisToplam > 0 ? round2((brutKar / satisToplam) * 100) : 0;
    return {
      satisToplam: round2(satisToplam),
      alisToplam: round2(alisToplam),
      satisMaliyet: round2(satisMaliyet),
      brutKar: round2(brutKar),
      marj,
    };
  }, [filtered]);

  return (
    <div className="space-y-4">
      {/* Yasal / Muhasebe İzolasyon Bilgilendirme Bandı */}
      <div className="bg-amber-50 border border-amber-200 rounded-xl p-3.5 flex items-start gap-3">
        <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
        <div className="text-xs text-amber-900 space-y-0.5">
          <div className="font-bold">Operasyonel İç Yönetim Kayıtları (Resmî Muhasebeden İzole)</div>
          <p className="text-amber-800">
            Bu ekrandaki faturasız alış ve satışlar <strong>Vergi/KDV Raporuna, Luca Fiş Aktarımına ve GİB e-Fatura akışlarına kesinlikle dahil edilmez</strong>.
            Yalnızca gerçek depo stok miktarını, FIFO parti maliyetlerini ve operasyonel brüt kârlılık analizini doğru takip etmeniz için kullanılır.
          </p>
        </div>
      </div>

      {/* Üst Başlık ve Hızlı Aksiyonlar */}
      <Card className="border-0 shadow-sm">
        <CardHeader className="pb-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <CardTitle className="text-xl font-bold flex items-center gap-2 text-slate-900">
                <Layers className="w-5 h-5 text-indigo-600" />
                Faturasız İşlemler (Alış & Satış / FIFO Stok)
              </CardTitle>
              <p className="text-xs text-slate-500 mt-1">
                Faturasız mal alışlarını FIFO partisi olarak stoğa ekleyin; faturasız satışları otomatik FIFO veya seçili partiden düşerek kârını izleyin.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button
                onClick={() => openNewModal('ALIS')}
                variant="outline"
                className="gap-1.5 border-emerald-200 text-emerald-700 hover:bg-emerald-50 font-semibold"
              >
                <ArrowDownLeft className="w-4 h-4" />
                Faturasız Alış (Stok Girişi)
              </Button>
              <Button
                onClick={() => openNewModal('SATIS')}
                className="gap-1.5 bg-indigo-600 hover:bg-indigo-700 font-semibold"
              >
                <ArrowUpRight className="w-4 h-4" />
                Faturasız Satış (Stok Çıkışı)
              </Button>
            </div>
          </div>
        </CardHeader>
      </Card>

      {/* Özet Kartları */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card className="border-0 shadow-sm bg-indigo-50/60">
          <CardContent className="p-4">
            <p className="text-xs text-slate-500 mb-1">Operasyonel Satış Toplamı</p>
            <p className="text-lg font-bold text-slate-900">{formatTL(stats.satisToplam)}</p>
          </CardContent>
        </Card>
        <Card className="border-0 shadow-sm bg-slate-100/80">
          <CardContent className="p-4">
            <p className="text-xs text-slate-500 mb-1">Satışların FIFO + Ek Maliyeti</p>
            <p className="text-lg font-bold text-slate-800">{formatTL(stats.satisMaliyet)}</p>
          </CardContent>
        </Card>
        <Card className={`border-0 shadow-sm ${stats.brutKar >= 0 ? 'bg-emerald-50/70' : 'bg-red-50/70'}`}>
          <CardContent className="p-4">
            <p className="text-xs text-slate-500 mb-1">Operasyonel Brüt Kâr (%{stats.marj})</p>
            <p className={`text-lg font-bold ${stats.brutKar >= 0 ? 'text-emerald-800' : 'text-red-700'}`}>
              {formatTL(stats.brutKar)}
            </p>
          </CardContent>
        </Card>
        <Card className="border-0 shadow-sm bg-amber-50/60">
          <CardContent className="p-4">
            <p className="text-xs text-slate-500 mb-1">Operasyonel Alış (FIFO Giriş)</p>
            <p className="text-lg font-bold text-amber-900">{formatTL(stats.alisToplam)}</p>
          </CardContent>
        </Card>
      </div>

      {/* Filtre Çubuğu */}
      <Card className="border-0 shadow-sm">
        <CardContent className="p-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5">
            {[
              { key: 'ALL', label: 'Tümü' },
              { key: 'SATIS', label: 'Faturasız Satışlar' },
              { key: 'ALIS', label: 'Faturasız Alışlar' },
            ].map((t) => (
              <button
                key={t.key}
                type="button"
                onClick={() => setTipFilter(t.key as any)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                  tipFilter === t.key
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
              <Input
                placeholder="No, taraf veya ürün ara..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-8 h-8 text-xs w-52"
              />
            </div>
            <Input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="h-8 text-xs w-36"
            />
            <Input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="h-8 text-xs w-36"
            />
          </div>
        </CardContent>
      </Card>

      {/* Liste Tablosu */}
      <Card className="border-0 shadow-sm">
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-slate-50/70">
                  <TableHead>İşlem No / Tarih</TableHead>
                  <TableHead>Tür</TableHead>
                  <TableHead>Cari / Taraf</TableHead>
                  <TableHead>Kalemler</TableHead>
                  <TableHead className="text-right">İşlem Tutarı</TableHead>
                  <TableHead className="text-right">FIFO Maliyet</TableHead>
                  <TableHead className="text-right">Brüt Kâr / Marj</TableHead>
                  <TableHead className="text-center">Maliyet Durumu</TableHead>
                  <TableHead className="text-right">İşlemler</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {loading ? (
                  <TableRow>
                    <TableCell colSpan={9} className="h-28 text-center">
                      <Loader2 className="w-6 h-6 animate-spin text-indigo-600 mx-auto" />
                    </TableCell>
                  </TableRow>
                ) : filtered.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={9} className="h-28 text-center text-sm text-slate-400">
                      Henüz kayıtlı operasyonel faturasız işlem bulunmuyor.
                    </TableCell>
                  </TableRow>
                ) : (
                  filtered.map((rec) => {
                    const isSatis = rec.islem_tipi === 'SATIS';
                    return (
                      <TableRow key={rec.id}>
                        <TableCell>
                          <div className="font-mono text-xs font-bold text-slate-900">{rec.islem_no}</div>
                          <div className="text-[11px] text-slate-500">{rec.tarih}</div>
                        </TableCell>
                        <TableCell>
                          {isSatis ? (
                            <Badge className="bg-indigo-100 text-indigo-800 text-[10px]">FATURASIZ SATIŞ</Badge>
                          ) : (
                            <Badge className="bg-emerald-100 text-emerald-800 text-[10px]">FATURASIZ ALIŞ</Badge>
                          )}
                          <div className="text-[10px] text-slate-400 mt-0.5">{rec.depo_adi || 'Varsayılan Depo'}</div>
                        </TableCell>
                        <TableCell>
                          <div className="text-xs font-medium text-slate-800">{rec.taraf_adi || '-'}</div>
                          {rec.aciklama && (
                            <div className="text-[10px] text-slate-400 truncate max-w-[160px]">{rec.aciklama}</div>
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-1 max-w-[220px]">
                            {(rec.kalemler || []).map((k: any, i: number) => (
                              <div
                                key={i}
                                className="text-xs flex items-center justify-between bg-slate-50 border rounded px-1.5 py-0.5"
                              >
                                <span className="truncate max-w-[140px]">{k.urun_adi || 'Ürün'}</span>
                                <span className="font-semibold text-slate-700 ml-2">
                                  {k.miktar} {k.birim || 'Adet'}
                                </span>
                              </div>
                            ))}
                          </div>
                        </TableCell>
                        <TableCell className="text-right font-semibold text-slate-900">
                          {formatTL(rec.toplam_tutar)}
                        </TableCell>
                        <TableCell className="text-right">
                          {isSatis ? (
                            <button
                              type="button"
                              onClick={() =>
                                setMaliyetHedef({
                                  id: rec.id,
                                  hedefTipi: 'FATURASIZ_SATIS',
                                  belgeNo: rec.islem_no,
                                  tarih: rec.tarih,
                                  musteriAdi: rec.taraf_adi || '',
                                  netSatis: Number(rec.toplam_tutar) || 0,
                                })
                              }
                              className="font-medium text-slate-700 hover:underline"
                            >
                              {formatTL(rec.toplamMaliyet || 0)}
                            </button>
                          ) : (
                            <span className="text-xs text-emerald-700 font-medium">FIFO Giriş Partisi</span>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          {isSatis ? (
                            <button
                              type="button"
                              onClick={() =>
                                setMaliyetHedef({
                                  id: rec.id,
                                  hedefTipi: 'FATURASIZ_SATIS',
                                  belgeNo: rec.islem_no,
                                  tarih: rec.tarih,
                                  musteriAdi: rec.taraf_adi || '',
                                  netSatis: Number(rec.toplam_tutar) || 0,
                                })
                              }
                              className="text-right"
                            >
                              <div
                                className={`text-xs font-bold flex items-center justify-end gap-1 ${
                                  (rec.brutKar || 0) >= 0 ? 'text-emerald-700' : 'text-red-600'
                                }`}
                              >
                                {(rec.brutKar || 0) >= 0 ? (
                                  <TrendingUp className="w-3 h-3" />
                                ) : (
                                  <TrendingDown className="w-3 h-3" />
                                )}
                                {formatTL(rec.brutKar || 0)}
                              </div>
                              <div className="text-[10px] text-slate-500">Marj: %{rec.karMarji || 0}</div>
                            </button>
                          ) : (
                            <span className="text-xs text-slate-400">-</span>
                          )}
                        </TableCell>
                        <TableCell className="text-center">
                          {isSatis ? (
                            <button
                              type="button"
                              onClick={() =>
                                setMaliyetHedef({
                                  id: rec.id,
                                  hedefTipi: 'FATURASIZ_SATIS',
                                  belgeNo: rec.islem_no,
                                  tarih: rec.tarih,
                                  musteriAdi: rec.taraf_adi || '',
                                  netSatis: Number(rec.toplam_tutar) || 0,
                                })
                              }
                            >
                              <Badge
                                className={
                                  rec.maliyetDurumu === 'MANUEL'
                                    ? 'bg-indigo-100 text-indigo-800 text-[10px]'
                                    : rec.maliyetDurumu === 'TAHMINI'
                                    ? 'bg-amber-100 text-amber-800 text-[10px]'
                                    : rec.maliyetDurumu === 'BELIRSIZ'
                                    ? 'bg-red-100 text-red-800 text-[10px]'
                                    : 'bg-emerald-100 text-emerald-800 text-[10px]'
                                }
                              >
                                {rec.maliyetDurumu === 'MANUEL'
                                  ? 'MANUEL PARTİ'
                                  : rec.maliyetDurumu === 'TAHMINI'
                                  ? 'TAHMİNİ'
                                  : rec.maliyetDurumu === 'BELIRSIZ'
                                  ? 'BELİRSİZ'
                                  : 'FIFO KESİN'}
                              </Badge>
                            </button>
                          ) : (
                            <Badge variant="outline" className="text-[10px] text-emerald-700 border-emerald-200">
                              PARTİ AKTİF
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-1">
                            {isSatis && (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() =>
                                  setMaliyetHedef({
                                    id: rec.id,
                                    hedefTipi: 'FATURASIZ_SATIS',
                                    belgeNo: rec.islem_no,
                                    tarih: rec.tarih,
                                    musteriAdi: rec.taraf_adi || '',
                                    netSatis: Number(rec.toplam_tutar) || 0,
                                  })
                                }
                                className="text-slate-400 hover:text-indigo-600"
                                title="Tüketilen Alış Partisini Seç / Maliyet Detayı"
                              >
                                <Layers className="w-4 h-4" />
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => openEditModal(rec)}
                              className="text-slate-400 hover:text-indigo-600"
                              title="Düzenle"
                            >
                              <Edit className="w-4 h-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleDelete(rec.id)}
                              className="text-slate-400 hover:text-red-600"
                              title="İptal Et / Sil"
                            >
                              <Trash2 className="w-4 h-4" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      {/* Yeni / Düzenle Faturasız İşlem Modalı */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-4xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {islemTipi === 'ALIS' ? (
                <ArrowDownLeft className="w-5 h-5 text-emerald-600" />
              ) : (
                <ArrowUpRight className="w-5 h-5 text-indigo-600" />
              )}
              {editingId ? 'Faturasız İşlemi Düzenle' : islemTipi === 'ALIS' ? 'Yeni Faturasız Alış (FIFO Parti Girişi)' : 'Yeni Faturasız Satış (FIFO Stok Çıkışı)'}
            </DialogTitle>
            <DialogDescription className="text-xs">
              {islemTipi === 'ALIS'
                ? 'Faturasız alınan ürünler seçilen depoya yeni bir FIFO alış partisi olarak girer; sonraki faturalı veya faturasız satışlarda maliyetiyle kullanılır.'
                : 'Faturasız satılan ürünler ilk giren ilk çıkar (FIFO) kuralına göre stoktan düşer; kaydettikten sonra dilediğiniz alış partisini manuel de seçebilirsiniz.'}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="space-y-1">
                <Label className="text-xs">İşlem Türü</Label>
                <Select value={islemTipi} onValueChange={(v: any) => setIslemTipi(v)} disabled={Boolean(editingId)}>
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="SATIS">Faturasız Satış (Çıkış)</SelectItem>
                    <SelectItem value="ALIS">Faturasız Alış (Giriş)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">İşlem / Referans No</Label>
                <Input value={islemNo} onChange={(e) => setIslemNo(e.target.value)} className="h-9 text-xs" />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Tarih</Label>
                <Input type="date" value={tarih} onChange={(e) => setTarih(e.target.value)} className="h-9 text-xs" />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Varsayılan Depo</Label>
                <Select value={defaultDepoId} onValueChange={setDefaultDepoId}>
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue placeholder="Depo seçin" />
                  </SelectTrigger>
                  <SelectContent>
                    {depolar.map((d: any) => (
                      <SelectItem key={d.id} value={d.id}>
                        {d.ad}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1">
                <Label className="text-xs">Kayıtlı Cari Seç (Opsiyonel)</Label>
                <Select
                  value={cariId}
                  onValueChange={(val) => {
                    setCariId(val);
                    if (val !== 'NONE') {
                      const found = cariler.find((c) => c.id === val);
                      if (found) setTarafAdi(found.unvan);
                    }
                  }}
                >
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue placeholder="Cari seçin" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="NONE">Serbest Giriş / Cari Yok</SelectItem>
                    {cariler.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.unvan}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">{islemTipi === 'ALIS' ? 'Tedarikçi / Taraf Adı' : 'Müşteri / Taraf Adı'}</Label>
                <Input
                  placeholder="Ünvan veya kişi adı..."
                  value={tarafAdi}
                  onChange={(e) => setTarafAdi(e.target.value)}
                  className="h-9 text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Belge Durumu</Label>
                <Select value={belgeDurumu} onValueChange={setBelgeDurumu}>
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="BELGESIZ">Tamamen Belgesiz (Operasyonel)</SelectItem>
                    <SelectItem value="FIS_MAKBUZ">Bilgi Fişi / Tahsilat Makbuzu</SelectItem>
                    <SelectItem value="FATURASI_SONRA_GELECEK">Faturası Sonradan Kesilecek/Gelecek</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* Kalemler */}
            <div className="space-y-2 border rounded-xl p-3 bg-slate-50/70">
              <div className="flex items-center justify-between">
                <Label className="text-xs font-bold text-slate-700">Ürün / Hizmet Kalemleri</Label>
                <Button type="button" variant="outline" size="sm" onClick={addKalemRow} className="h-7 text-xs gap-1">
                  <Plus className="w-3.5 h-3.5" />
                  Satır Ekle
                </Button>
              </div>

              <div className="space-y-2">
                {kalemler.map((row, idx) => (
                  <div key={row.kalemRef} className="grid grid-cols-1 sm:grid-cols-12 gap-2 bg-white p-2 rounded-lg border items-center">
                    <div className="sm:col-span-4">
                      <Select
                        value={row.urunId || 'MANUAL'}
                        onValueChange={(val) => {
                          if (val === 'MANUAL') {
                            updateKalem(idx, { urunId: '' });
                            return;
                          }
                          const u = urunler.find((x: any) => x.id === val);
                          if (u) {
                            updateKalem(idx, {
                              urunId: u.id,
                              urunAdi: u.urunAdi,
                              urunTipi: u.urunTipi === 'HIZMET' ? 'HIZMET' : 'STOK',
                              birim: u.birim || 'Adet',
                              birimFiyat:
                                row.birimFiyat ||
                                String(islemTipi === 'ALIS' ? u.sonAlisFiyati || '' : u.satisFiyati || u.sonAlisFiyati || ''),
                            });
                          }
                        }}
                      >
                        <SelectTrigger className="h-8 text-xs">
                          <SelectValue placeholder="Stok Kartı Seçin" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="MANUAL">-- Serbest Ürün/Hizmet Adı --</SelectItem>
                          {urunler.map((u: any) => (
                            <SelectItem key={u.id} value={u.id}>
                              [{u.urunTipi === 'HIZMET' ? 'HİZMET' : 'STOK'}] {u.urunAdi}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {!row.urunId && (
                        <Input
                          placeholder="Ürün veya hizmet adı yazın..."
                          value={row.urunAdi}
                          onChange={(e) => updateKalem(idx, { urunAdi: e.target.value })}
                          className="h-7 text-xs mt-1"
                        />
                      )}
                    </div>

                    <div className="sm:col-span-2">
                      <Select value={row.depoId || defaultDepoId} onValueChange={(v) => updateKalem(idx, { depoId: v })}>
                        <SelectTrigger className="h-8 text-xs">
                          <SelectValue placeholder="Depo" />
                        </SelectTrigger>
                        <SelectContent>
                          {depolar.map((d: any) => (
                            <SelectItem key={d.id} value={d.id}>
                              {d.ad}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="sm:col-span-2">
                      <Input
                        type="number"
                        step="0.01"
                        placeholder="Miktar"
                        value={row.miktar}
                        onChange={(e) => updateKalem(idx, { miktar: e.target.value })}
                        className="h-8 text-xs"
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <Input
                        type="number"
                        step="0.01"
                        placeholder={islemTipi === 'ALIS' ? 'Birim Maliyet ₺' : 'Satış Fiyatı ₺'}
                        value={row.birimFiyat}
                        onChange={(e) => updateKalem(idx, { birimFiyat: e.target.value })}
                        className="h-8 text-xs"
                      />
                    </div>

                    <div className="sm:col-span-2 flex items-center justify-between pl-1">
                      <span className="text-xs font-bold text-slate-800">
                        {formatTL((parseFloat(row.miktar) || 0) * (parseFloat(row.birimFiyat) || 0))}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => removeKalem(idx)}
                        disabled={kalemler.length <= 1}
                        className="h-7 w-7 p-0 text-slate-400 hover:text-red-600"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-between pt-2 border-t text-sm">
                <span className="text-xs text-slate-500">
                  {islemTipi === 'ALIS'
                    ? 'Toplam FIFO Parti Giriş Maliyeti:'
                    : 'Toplam Operasyonel Net Satış Tutarı:'}
                </span>
                <strong className="text-base text-slate-900">{formatTL(formToplam)}</strong>
              </div>
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Açıklama / Not</Label>
              <Input
                placeholder="İsteğe bağlı operasyonel açıklama..."
                value={aciklama}
                onChange={(e) => setAciklama(e.target.value)}
                className="h-9 text-xs"
              />
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>
              İptal
            </Button>
            <Button
              disabled={saving}
              onClick={handleSave}
              className={islemTipi === 'ALIS' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-indigo-600 hover:bg-indigo-700'}
            >
              {saving ? 'Kaydediliyor...' : editingId ? 'Güncelle' : 'Kaydet'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <SatisMaliyetDetayModal
        open={Boolean(maliyetHedef)}
        onClose={() => setMaliyetHedef(null)}
        hedef={maliyetHedef}
        depolar={depolar}
        alisFaturalari={(alisFaturalari || []).map((a) => ({
          id: a.id,
          faturaNo: a.faturaNo,
          tedarikciAdi: a.tedarikciAdi,
          matrah: Number(a.matrah) || 0,
          toplamTutar: Number(a.toplamTutar) || 0,
        }))}
        onChanged={loadRecords}
      />
    </div>
  );
}
