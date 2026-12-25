import React, { useEffect, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  ChevronDown,
  ChevronRight,
  FileSpreadsheet,
  Layers,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
  Unlock,
  Warehouse,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import { useUrunler, useDepolar } from '../hooks/useStokQuery';
import { SatisMaliyetDetayModal, type SatisMaliyetHedef } from '@/components/SatisMaliyetDetayModal';

const formatTL = (v: number, digits = 2) =>
  new Intl.NumberFormat('tr-TR', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Number(v) || 0) + ' ₺';

export const StokFifoKarlilikRaporlari: React.FC = () => {
  const { data: urunler = [] } = useUrunler();
  const { data: depolar = [] } = useDepolar();

  const [subTab, setSubTab] = useState<'karlilik' | 'partiler' | 'degerleme' | 'yonetim'>('karlilik');

  // 1. Kârlılık Raporu States
  const [kapsam, setKapsam] = useState<'FATURALI' | 'FATURASIZ' | 'BIRLIKTE'>('FATURALI');
  const [donemTipi, setDonemTipi] = useState<'GUNLUK' | 'HAFTALIK' | 'AYLIK' | 'YILLIK'>('AYLIK');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [filterDepoId, setFilterDepoId] = useState('ALL');
  const [filterUrunId, setFilterUrunId] = useState('ALL');
  const [kirilim, setKirilim] = useState<'DONEM' | 'URUN' | 'MUSTERI' | 'DEPO' | 'BELGE'>('DONEM');
  const [karlilikData, setKarlilikData] = useState<any | null>(null);
  const [loadingKarlilik, setLoadingKarlilik] = useState(false);
  const [detayHedef, setDetayHedef] = useState<SatisMaliyetHedef | null>(null);

  // 2. FIFO Parti İzlenebilirlik States
  const [lotUrunId, setLotUrunId] = useState('ALL');
  const [lotDepoId, setLotDepoId] = useState('ALL');
  const [lotDurum, setLotDurum] = useState<'TUMU' | 'ACIK' | 'KAPALI'>('TUMU');
  const [lotKaynak, setLotKaynak] = useState<'TUMU' | 'FATURALI' | 'FATURASIZ'>('TUMU');
  const [lotData, setLotData] = useState<any | null>(null);
  const [loadingLots, setLoadingLots] = useState(false);
  const [expandedLots, setExpandedLots] = useState<Record<string, boolean>>({});

  // 3. FIFO Değerleme States
  const [valDepoId, setValDepoId] = useState('ALL');
  const [valData, setValData] = useState<any | null>(null);
  const [loadingVal, setLoadingVal] = useState(false);

  // 4. Yönetim (Dönem Kilidi, Mükerrer Ürün, Dry-Run) States
  const [kilitler, setKilitler] = useState<any[]>([]);
  const [yeniKilitTarih, setYeniKilitTarih] = useState('');
  const [yeniKilitNot, setYeniKilitNot] = useState('');
  const [mukerrerler, setMukerrerler] = useState<any[]>([]);
  const [migrationReport, setMigrationReport] = useState<any | null>(null);
  const [runningMigration, setRunningMigration] = useState(false);

  const fetchKarlilik = async () => {
    setLoadingKarlilik(true);
    try {
      const qs = new URLSearchParams({
        kapsam,
        donemTipi,
      });
      if (startDate) qs.set('startDate', startDate);
      if (endDate) qs.set('endDate', endDate);
      if (filterDepoId !== 'ALL') qs.set('depoId', filterDepoId);
      if (filterUrunId !== 'ALL') qs.set('urunId', filterUrunId);
      const res = await apiFetch(`/api/stok/rapor/karlilik?${qs.toString()}`);
      if (res?.success) setKarlilikData(res.data);
    } catch (err: any) {
      toast.error(err?.message || 'Kârlılık raporu alınamadı.');
    } finally {
      setLoadingKarlilik(false);
    }
  };

  const fetchLots = async () => {
    setLoadingLots(true);
    try {
      const qs = new URLSearchParams({ durum: lotDurum, kaynak: lotKaynak });
      if (lotUrunId !== 'ALL') qs.set('urunId', lotUrunId);
      if (lotDepoId !== 'ALL') qs.set('depoId', lotDepoId);
      const res = await apiFetch(`/api/stok/rapor/fifo-partiler?${qs.toString()}`);
      if (res?.success) setLotData(res.data);
    } catch (err: any) {
      toast.error(err?.message || 'Parti izlenebilirlik verisi alınamadı.');
    } finally {
      setLoadingLots(false);
    }
  };

  const fetchValuation = async () => {
    setLoadingVal(true);
    try {
      const qs = new URLSearchParams();
      if (valDepoId !== 'ALL') qs.set('depoId', valDepoId);
      const res = await apiFetch(`/api/stok/rapor/fifo-degerleme?${qs.toString()}`);
      if (res?.success) setValData(res.data);
    } catch (err: any) {
      toast.error(err?.message || 'FIFO değerleme raporu alınamadı.');
    } finally {
      setLoadingVal(false);
    }
  };

  const fetchYonetim = async () => {
    try {
      const [lockRes, dupRes] = await Promise.all([
        apiFetch('/api/stok/donem-kilitleri'),
        apiFetch('/api/stok/mukerrer-urunler'),
      ]);
      if (lockRes?.success) setKilitler(Array.isArray(lockRes.data) ? lockRes.data : []);
      if (dupRes?.success) setMukerrerler(Array.isArray(dupRes.data) ? dupRes.data : []);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (subTab === 'karlilik') fetchKarlilik();
  }, [subTab, kapsam, donemTipi, startDate, endDate, filterDepoId, filterUrunId]);

  useEffect(() => {
    if (subTab === 'partiler') fetchLots();
  }, [subTab, lotUrunId, lotDepoId, lotDurum, lotKaynak]);

  useEffect(() => {
    if (subTab === 'degerleme') fetchValuation();
  }, [subTab, valDepoId]);

  useEffect(() => {
    if (subTab === 'yonetim') fetchYonetim();
  }, [subTab]);

  const exportKarlilikExcel = () => {
    if (!karlilikData) return;
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(karlilikData.byPeriod || []), 'Dönem Bazında');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(karlilikData.byProduct || []), 'Ürün Bazında');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(karlilikData.byCustomer || []), 'Müşteri Bazında');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(karlilikData.byDocument || []), 'Belgeler');
    XLSX.writeFile(wb, `FIFO_Karlilik_Raporu_${new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  const exportLotsExcel = () => {
    if (!lotData?.lots) return;
    const rows = lotData.lots.map((l: any) => ({
      'Giriş Tarihi': l.tarih,
      'Belge No': l.belgeNo,
      'Kaynak': l.kaynakTipi,
      'Tedarikçi': l.tedarikciAdi,
      'Stok Kodu': l.stokKodu,
      'Ürün Adı': l.urunAdi,
      'Depo': l.depoAdi,
      'İlk Miktar': l.ilkMiktar,
      'Kullanılan Miktar': l.kullanilanMiktar,
      'Kalan Miktar': l.kalanMiktar,
      'Birim Maliyet (TL)': l.birimMaliyet,
      'Kalan FIFO Değeri (TL)': l.kalanDeger,
    }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'FIFO Partiler');
    XLSX.writeFile(wb, `FIFO_Parti_Izlenebilirlik_${new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  const exportValuationExcel = () => {
    if (!valData?.byProduct) return;
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(valData.byProduct), 'Ürün FIFO Değerleme');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(valData.byWarehouse || []), 'Depo Özeti');
    XLSX.writeFile(wb, `FIFO_Stok_Degerleme_${new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  const handleAddPeriodLock = async () => {
    if (!yeniKilitTarih) {
      toast.error('Lütfen kilitlenecek dönem sonu tarihini seçin.');
      return;
    }
    const res = await apiFetch('/api/stok/donem-kilitleri', {
      method: 'POST',
      body: JSON.stringify({ bitisTarihi: yeniKilitTarih, aciklama: yeniKilitNot }),
    });
    if (res?.success) {
      toast.success(`${yeniKilitTarih} ve öncesi stok maliyet dönemi kilitlendi.`);
      setYeniKilitTarih('');
      setYeniKilitNot('');
      fetchYonetim();
    } else {
      toast.error(res?.message || 'Dönem kilitlenemedi.');
    }
  };

  const handleRemovePeriodLock = async (id: string) => {
    const res = await apiFetch(`/api/stok/donem-kilitleri/${id}`, { method: 'DELETE' });
    if (res?.success) {
      toast.success('Dönem kilidi kaldırıldı.');
      fetchYonetim();
    }
  };

  const handleMergeDuplicate = async (group: any) => {
    const items = group.products || [];
    if (items.length < 2) return;
    const target = items[0];
    const sources = items.slice(1).map((u: any) => u.id);
    if (!window.confirm(`"${target.urun_adi}" ana kart olarak korunacak ve diğer ${sources.length} mükerrer kartın tüm hareketleri bu karta aktarılıp FIFO yeniden hesaplanacak. Onaylıyor musunuz?`)) {
      return;
    }
    const res = await apiFetch('/api/stok/mukerrer-urunler/birlestir', {
      method: 'POST',
      body: JSON.stringify({ targetUrunId: target.id, sourceUrunIds: sources }),
    });
    if (res?.success) {
      toast.success('Mükerrer ürünler birleştirildi ve FIFO partileri güncellendi.');
      fetchYonetim();
    } else {
      toast.error(res?.message || 'Birleştirme başarısız.');
    }
  };

  const handleRunMigration = async (dryRun: boolean) => {
    if (!dryRun && !window.confirm('Tüm ürünlerin geçmiş alış ve satış hareketleri kronolojik FIFO kurallarına göre yeniden eşleştirilecek (manuel kilitli tahsisler korunur). Onaylıyor musunuz?')) {
      return;
    }
    setRunningMigration(true);
    try {
      const res = await apiFetch('/api/stok/fifo/gecmis-tasima', {
        method: 'POST',
        body: JSON.stringify({ dryRun, confirm: !dryRun }),
      });
      if (res?.success) {
        setMigrationReport(res.data);
        toast.success(dryRun ? 'Dry-Run doğrulama simülasyonu tamamlandı.' : 'Geçmiş veriler FIFO parti sistemine taşındı.');
      } else {
        toast.error(res?.message || 'İşlem başarısız.');
      }
    } finally {
      setRunningMigration(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Alt Sekme Seçici */}
      <div className="flex flex-wrap items-center gap-2 bg-white p-2 rounded-2xl border shadow-xs">
        {[
          { id: 'karlilik', label: '📈 Satış & Ürün Kârlılık Raporu' },
          { id: 'partiler', label: '📦 FIFO Parti İzlenebilirlik Raporu' },
          { id: 'degerleme', label: '💰 Gerçek FIFO Stok Değerleme' },
          { id: 'yonetim', label: '🔒 Dönem Kilidi & FIFO Veri Kontrolü' },
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setSubTab(t.id as any)}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition-all ${
              subTab === t.id
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* ==================== 1. KÂRLILIK RAPORU ==================== */}
      {subTab === 'karlilik' && (
        <div className="space-y-4">
          <Card className="border-0 shadow-sm">
            <CardContent className="p-4 flex flex-wrap items-end gap-3">
              <div>
                <div className="text-[11px] font-semibold text-slate-500 mb-1">Veri Kapsamı</div>
                <Select value={kapsam} onValueChange={(v: any) => setKapsam(v)}>
                  <SelectTrigger className="h-9 text-xs w-56">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="FATURALI">Yalnızca Resmî Faturalı Satışlar</SelectItem>
                    <SelectItem value="FATURASIZ">Yalnızca Operasyonel Faturasızlar</SelectItem>
                    <SelectItem value="BIRLIKTE">Faturalı + Faturasız Birlikte</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div>
                <div className="text-[11px] font-semibold text-slate-500 mb-1">Dönem Kırılımı</div>
                <Select value={donemTipi} onValueChange={(v: any) => setDonemTipi(v)}>
                  <SelectTrigger className="h-9 text-xs w-36">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="GUNLUK">Günlük</SelectItem>
                    <SelectItem value="HAFTALIK">Haftalık</SelectItem>
                    <SelectItem value="AYLIK">Aylık</SelectItem>
                    <SelectItem value="YILLIK">Yıllık</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div>
                <div className="text-[11px] font-semibold text-slate-500 mb-1">Başlangıç</div>
                <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="h-9 text-xs w-36" />
              </div>

              <div>
                <div className="text-[11px] font-semibold text-slate-500 mb-1">Bitiş</div>
                <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className="h-9 text-xs w-36" />
              </div>

              <div>
                <div className="text-[11px] font-semibold text-slate-500 mb-1">Depo</div>
                <Select value={filterDepoId} onValueChange={setFilterDepoId}>
                  <SelectTrigger className="h-9 text-xs w-40">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ALL">Tüm Depolar</SelectItem>
                    {depolar.map((d: any) => (
                      <SelectItem key={d.id} value={d.id}>{d.ad}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div>
                <div className="text-[11px] font-semibold text-slate-500 mb-1">Ürün / Hizmet</div>
                <Select value={filterUrunId} onValueChange={setFilterUrunId}>
                  <SelectTrigger className="h-9 text-xs w-48">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ALL">Tüm Ürünler</SelectItem>
                    {urunler.map((u: any) => (
                      <SelectItem key={u.id} value={u.id}>{u.urunAdi}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <Button variant="outline" size="sm" onClick={exportKarlilikExcel} className="h-9 gap-1.5 ml-auto text-emerald-700 border-emerald-200">
                <FileSpreadsheet className="w-4 h-4" />
                Excel İndir
              </Button>
            </CardContent>
          </Card>

          {loadingKarlilik ? (
            <div className="py-12 flex justify-center">
              <Loader2 className="w-7 h-7 animate-spin text-indigo-600" />
            </div>
          ) : karlilikData ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <Card className="border-0 shadow-sm bg-blue-50/60">
                  <CardContent className="p-4">
                    <div className="text-xs text-slate-500">Net Satış (KDV Hariç)</div>
                    <div className="text-xl font-black text-slate-900 mt-1">{formatTL(karlilikData.summary.netSatis)}</div>
                    <div className="text-[11px] text-slate-500 mt-1">{karlilikData.summary.islemSayisi} satış belgesi</div>
                  </CardContent>
                </Card>
                <Card className="border-0 shadow-sm bg-slate-100/80">
                  <CardContent className="p-4">
                    <div className="text-xs text-slate-500">Stok SMM (FIFO / Parti)</div>
                    <div className="text-xl font-black text-slate-800 mt-1">{formatTL(karlilikData.summary.smmMaliyeti)}</div>
                  </CardContent>
                </Card>
                <Card className="border-0 shadow-sm bg-amber-50/70">
                  <CardContent className="p-4">
                    <div className="text-xs text-slate-500">Hizmet + Ek Doğrudan Maliyet</div>
                    <div className="text-xl font-black text-amber-900 mt-1">
                      {formatTL((karlilikData.summary.hizmetMaliyeti || 0) + (karlilikData.summary.ekMaliyetToplam || 0))}
                    </div>
                  </CardContent>
                </Card>
                <Card className={`border-0 shadow-sm ${karlilikData.summary.brutKar >= 0 ? 'bg-emerald-50/80' : 'bg-red-50/80'}`}>
                  <CardContent className="p-4">
                    <div className="text-xs text-slate-600 flex items-center justify-between">
                      <span>Gerçekleşen Brüt Kâr</span>
                      <Badge className={karlilikData.summary.brutKar >= 0 ? 'bg-emerald-600' : 'bg-red-600'}>
                        %{karlilikData.summary.karMarji}
                      </Badge>
                    </div>
                    <div className={`text-xl font-black mt-1 ${karlilikData.summary.brutKar >= 0 ? 'text-emerald-800' : 'text-red-700'}`}>
                      {formatTL(karlilikData.summary.brutKar)}
                    </div>
                  </CardContent>
                </Card>
              </div>

              {/* Kırılım Seçici */}
              <div className="flex flex-wrap gap-1.5">
                {[
                  { id: 'DONEM', label: 'Dönem Bazında' },
                  { id: 'URUN', label: 'Ürün / Hizmet Bazında' },
                  { id: 'MUSTERI', label: 'Müşteri Bazında' },
                  { id: 'DEPO', label: 'Depo Bazında' },
                  { id: 'BELGE', label: 'Fatura / Belge Bazında' },
                ].map((k) => (
                  <button
                    key={k.id}
                    type="button"
                    onClick={() => setKirilim(k.id as any)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold border ${
                      kirilim === k.id
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    {k.label}
                  </button>
                ))}
              </div>

              <Card className="border-0 shadow-sm">
                <CardContent className="p-0 overflow-x-auto">
                  {kirilim === 'DONEM' && (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Dönem</TableHead>
                          <TableHead className="text-right">Belge Adedi</TableHead>
                          <TableHead className="text-right">Net Satış</TableHead>
                          <TableHead className="text-right">Stok SMM</TableHead>
                          <TableHead className="text-right">Hizmet + Ek Maliyet</TableHead>
                          <TableHead className="text-right">Brüt Kâr</TableHead>
                          <TableHead className="text-right">Kâr Marjı</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {(karlilikData.byPeriod || []).map((row: any) => (
                          <TableRow key={row.period}>
                            <TableCell className="font-bold">{row.period}</TableCell>
                            <TableCell className="text-right">{row.adet}</TableCell>
                            <TableCell className="text-right">{formatTL(row.netSatis)}</TableCell>
                            <TableCell className="text-right">{formatTL(row.smmMaliyeti)}</TableCell>
                            <TableCell className="text-right">{formatTL(row.hizmetVeEkMaliyet)}</TableCell>
                            <TableCell className={`text-right font-bold ${row.brutKar >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                              {formatTL(row.brutKar)}
                            </TableCell>
                            <TableCell className="text-right font-semibold">%{row.karMarji}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}

                  {kirilim === 'URUN' && (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Ürün / Hizmet</TableHead>
                          <TableHead className="text-right">Satılan Miktar</TableHead>
                          <TableHead className="text-right">Net Satış Payı</TableHead>
                          <TableHead className="text-right">FIFO SMM</TableHead>
                          <TableHead className="text-right">Brüt Kâr</TableHead>
                          <TableHead className="text-right">Marj %</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {(karlilikData.byProduct || []).map((row: any) => (
                          <TableRow key={row.urunId}>
                            <TableCell>
                              <div className="font-bold text-slate-900">{row.urunAdi}</div>
                              {row.stokKodu && <div className="text-[11px] font-mono text-slate-400">{row.stokKodu}</div>}
                            </TableCell>
                            <TableCell className="text-right font-medium">{row.miktar}</TableCell>
                            <TableCell className="text-right">{formatTL(row.netSatis)}</TableCell>
                            <TableCell className="text-right">{formatTL(row.smmMaliyeti)}</TableCell>
                            <TableCell className={`text-right font-bold ${row.brutKar >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                              {formatTL(row.brutKar)}
                            </TableCell>
                            <TableCell className="text-right font-semibold">%{row.karMarji}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}

                  {kirilim === 'MUSTERI' && (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Müşteri / Cari</TableHead>
                          <TableHead className="text-right">Belge Sayısı</TableHead>
                          <TableHead className="text-right">Net Satış</TableHead>
                          <TableHead className="text-right">Toplam Maliyet</TableHead>
                          <TableHead className="text-right">Brüt Kâr</TableHead>
                          <TableHead className="text-right">Marj %</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {(karlilikData.byCustomer || []).map((row: any, i: number) => (
                          <TableRow key={i}>
                            <TableCell>
                              <div className="font-bold text-slate-900">{row.musteriAdi}</div>
                              {row.tcVkn && <div className="text-[11px] text-slate-400">{row.tcVkn}</div>}
                            </TableCell>
                            <TableCell className="text-right">{row.faturaSayisi}</TableCell>
                            <TableCell className="text-right">{formatTL(row.netSatis)}</TableCell>
                            <TableCell className="text-right">{formatTL(row.toplamMaliyet)}</TableCell>
                            <TableCell className={`text-right font-bold ${row.brutKar >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                              {formatTL(row.brutKar)}
                            </TableCell>
                            <TableCell className="text-right font-semibold">%{row.karMarji}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}

                  {kirilim === 'DEPO' && (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Depo</TableHead>
                          <TableHead className="text-right">Çıkan Miktar</TableHead>
                          <TableHead className="text-right">Net Satış</TableHead>
                          <TableHead className="text-right">FIFO SMM</TableHead>
                          <TableHead className="text-right">Brüt Kâr</TableHead>
                          <TableHead className="text-right">Marj %</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {(karlilikData.byWarehouse || []).map((row: any, i: number) => (
                          <TableRow key={i}>
                            <TableCell className="font-bold">{row.depoAdi}</TableCell>
                            <TableCell className="text-right">{row.miktar}</TableCell>
                            <TableCell className="text-right">{formatTL(row.netSatis)}</TableCell>
                            <TableCell className="text-right">{formatTL(row.smmMaliyeti)}</TableCell>
                            <TableCell className={`text-right font-bold ${row.brutKar >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                              {formatTL(row.brutKar)}
                            </TableCell>
                            <TableCell className="text-right font-semibold">%{row.karMarji}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}

                  {kirilim === 'BELGE' && (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Belge No / Tarih</TableHead>
                          <TableHead>Kaynak</TableHead>
                          <TableHead>Müşteri</TableHead>
                          <TableHead className="text-right">Net Satış</TableHead>
                          <TableHead className="text-right">Toplam Maliyet</TableHead>
                          <TableHead className="text-right">Brüt Kâr / Marj</TableHead>
                          <TableHead className="text-center">Parti Detayı</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {(karlilikData.byDocument || []).map((doc: any) => (
                          <TableRow key={doc.id}>
                            <TableCell>
                              <div className="font-mono text-xs font-bold">{doc.belgeNo}</div>
                              <div className="text-[11px] text-slate-400">{doc.tarih}</div>
                            </TableCell>
                            <TableCell>
                              {doc.kaynakTipi === 'FATURASIZ' ? (
                                <Badge className="bg-amber-100 text-amber-900 text-[10px]">FATURASIZ</Badge>
                              ) : (
                                <Badge className="bg-blue-100 text-blue-800 text-[10px]">RESMÎ FATURA</Badge>
                              )}
                            </TableCell>
                            <TableCell className="text-xs font-medium">{doc.musteriAdi}</TableCell>
                            <TableCell className="text-right">{formatTL(doc.netSatis)}</TableCell>
                            <TableCell className="text-right">{formatTL(doc.toplamMaliyet)}</TableCell>
                            <TableCell className="text-right">
                              <div className={`text-xs font-bold flex items-center justify-end gap-1 ${doc.brutKar >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                                {doc.brutKar >= 0 ? <TrendingUp className="w-3 h-3" /> : <TrendingDown className="w-3 h-3" />}
                                {formatTL(doc.brutKar)} (%{doc.karMarji})
                              </div>
                            </TableCell>
                            <TableCell className="text-center">
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 text-xs gap-1"
                                onClick={() =>
                                  setDetayHedef({
                                    id: doc.id,
                                    hedefTipi: doc.kaynakTipi === 'FATURASIZ' ? 'FATURASIZ_SATIS' : 'SATIS_FATURA',
                                    belgeNo: doc.belgeNo,
                                    tarih: doc.tarih,
                                    musteriAdi: doc.musteriAdi,
                                    netSatis: Math.abs(Number(doc.netSatis) || 0),
                                    faturaTipi: doc.faturaTipi,
                                  })
                                }
                              >
                                <Layers className="w-3 h-3" />
                                İncele / Değiştir
                              </Button>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </CardContent>
              </Card>
            </>
          ) : null}
        </div>
      )}

      {/* ==================== 2. FIFO PARTİ İZLENEBİLİRLİK ==================== */}
      {subTab === 'partiler' && (
        <div className="space-y-4">
          <Card className="border-0 shadow-sm">
            <CardContent className="p-4 flex flex-wrap items-end gap-3">
              <div>
                <div className="text-[11px] font-semibold text-slate-500 mb-1">Ürün</div>
                <Select value={lotUrunId} onValueChange={setLotUrunId}>
                  <SelectTrigger className="h-9 text-xs w-52">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ALL">Tüm Ürünler</SelectItem>
                    {urunler.map((u: any) => (
                      <SelectItem key={u.id} value={u.id}>{u.urunAdi}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div>
                <div className="text-[11px] font-semibold text-slate-500 mb-1">Depo</div>
                <Select value={lotDepoId} onValueChange={setLotDepoId}>
                  <SelectTrigger className="h-9 text-xs w-44">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ALL">Tüm Depolar</SelectItem>
                    {depolar.map((d: any) => (
                      <SelectItem key={d.id} value={d.id}>{d.ad}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div>
                <div className="text-[11px] font-semibold text-slate-500 mb-1">Parti Durumu</div>
                <Select value={lotDurum} onValueChange={(v: any) => setLotDurum(v)}>
                  <SelectTrigger className="h-9 text-xs w-44">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="TUMU">Tüm Partiler</SelectItem>
                    <SelectItem value="ACIK">Açık (Stokta Kalanlar)</SelectItem>
                    <SelectItem value="KAPALI">Tamamen Tükenenler</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div>
                <div className="text-[11px] font-semibold text-slate-500 mb-1">Alış Kaynağı</div>
                <Select value={lotKaynak} onValueChange={(v: any) => setLotKaynak(v)}>
                  <SelectTrigger className="h-9 text-xs w-44">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="TUMU">Faturalı + Faturasız</SelectItem>
                    <SelectItem value="FATURALI">Yalnızca Faturalı Alış</SelectItem>
                    <SelectItem value="FATURASIZ">Yalnızca Faturasız Alış</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <Button variant="outline" size="sm" onClick={exportLotsExcel} className="h-9 gap-1.5 ml-auto text-emerald-700 border-emerald-200">
                <FileSpreadsheet className="w-4 h-4" />
                Excel İndir
              </Button>
            </CardContent>
          </Card>

          {loadingLots ? (
            <div className="py-12 flex justify-center">
              <Loader2 className="w-7 h-7 animate-spin text-indigo-600" />
            </div>
          ) : lotData ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <Card className="border-0 shadow-sm bg-white">
                  <CardContent className="p-4">
                    <div className="text-xs text-slate-500">Toplam / Açık Parti Sayısı</div>
                    <div className="text-xl font-black text-slate-900 mt-1">
                      {lotData.summary.toplamPartiSayisi} Parti <span className="text-sm font-semibold text-emerald-600">({lotData.summary.acikPartiSayisi} Açık)</span>
                    </div>
                  </CardContent>
                </Card>
                <Card className="border-0 shadow-sm bg-white">
                  <CardContent className="p-4">
                    <div className="text-xs text-slate-500">Açık Partilerde Kalan Miktar</div>
                    <div className="text-xl font-black text-indigo-700 mt-1">{lotData.summary.toplamKalanMiktar}</div>
                  </CardContent>
                </Card>
                <Card className="border-0 shadow-sm bg-emerald-50/70">
                  <CardContent className="p-4">
                    <div className="text-xs text-slate-600">Açık Partilerin FIFO Maliyet Değeri</div>
                    <div className="text-xl font-black text-emerald-800 mt-1">{formatTL(lotData.summary.toplamAcikStokDegeri)}</div>
                  </CardContent>
                </Card>
              </div>

              <Card className="border-0 shadow-sm">
                <CardContent className="p-0 overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-8"></TableHead>
                        <TableHead>Alış Belgesi / Tarih</TableHead>
                        <TableHead>Tedarikçi</TableHead>
                        <TableHead>Ürün / Depo</TableHead>
                        <TableHead className="text-right">İlk Miktar</TableHead>
                        <TableHead className="text-right">Tüketilen</TableHead>
                        <TableHead className="text-right">Kalan</TableHead>
                        <TableHead className="text-right">Birim Maliyet</TableHead>
                        <TableHead className="text-right">Kalan Değer</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(lotData.lots || []).map((lot: any) => {
                        const isOpen = Boolean(expandedLots[lot.girisHareketId]);
                        return (
                          <React.Fragment key={lot.girisHareketId}>
                            <TableRow
                              className="cursor-pointer hover:bg-slate-50"
                              onClick={() =>
                                setExpandedLots((prev) => ({
                                  ...prev,
                                  [lot.girisHareketId]: !prev[lot.girisHareketId],
                                }))
                              }
                            >
                              <TableCell>
                                {lot.tuketimler?.length > 0 ? (
                                  isOpen ? <ChevronDown className="w-4 h-4 text-slate-500" /> : <ChevronRight className="w-4 h-4 text-slate-500" />
                                ) : null}
                              </TableCell>
                              <TableCell>
                                <div className="font-mono text-xs font-bold flex items-center gap-1.5">
                                  {lot.belgeNo}
                                  {lot.kaynakTipi === 'FATURASIZ' && (
                                    <Badge className="bg-amber-100 text-amber-800 text-[9px]">FATURASIZ</Badge>
                                  )}
                                </div>
                                <div className="text-[11px] text-slate-400">{lot.tarih}</div>
                              </TableCell>
                              <TableCell className="text-xs">{lot.tedarikciAdi}</TableCell>
                              <TableCell>
                                <div className="text-xs font-bold text-slate-900">{lot.urunAdi}</div>
                                <div className="text-[11px] text-slate-400">{lot.depoAdi}</div>
                              </TableCell>
                              <TableCell className="text-right text-xs">{lot.ilkMiktar} {lot.birim}</TableCell>
                              <TableCell className="text-right text-xs text-slate-600">{lot.kullanilanMiktar}</TableCell>
                              <TableCell className="text-right font-bold text-xs">
                                <span className={lot.kalanMiktar > 0 ? 'text-emerald-700' : 'text-slate-400'}>
                                  {lot.kalanMiktar}
                                </span>
                              </TableCell>
                              <TableCell className="text-right text-xs font-medium">{formatTL(lot.birimMaliyet)}</TableCell>
                              <TableCell className="text-right text-xs font-bold text-slate-900">{formatTL(lot.kalanDeger)}</TableCell>
                            </TableRow>
                            {isOpen && lot.tuketimler?.length > 0 && (
                              <TableRow className="bg-indigo-50/40">
                                <TableCell colSpan={9} className="p-3">
                                  <div className="text-[11px] font-bold text-indigo-900 mb-1.5">
                                    Bu Partinin Tüketildiği Satışlar ({lot.tuketimler.length}):
                                  </div>
                                  <div className="space-y-1">
                                    {lot.tuketimler.map((t: any, idx: number) => (
                                      <div key={idx} className="flex flex-wrap items-center justify-between text-xs bg-white border rounded-lg px-2.5 py-1.5">
                                        <div className="flex items-center gap-2">
                                          <Badge variant="outline" className="font-mono text-[10px]">{t.belgeNo}</Badge>
                                          <span className="text-slate-700 font-medium">{t.musteriAdi}</span>
                                          <span className="text-slate-400">({t.satisTarihi})</span>
                                          <Badge className={t.tahsisTipi === 'MANUEL' ? 'bg-indigo-100 text-indigo-800 text-[9px]' : 'bg-emerald-100 text-emerald-800 text-[9px]'}>
                                            {t.tahsisTipi}
                                          </Badge>
                                        </div>
                                        <div className="font-semibold">
                                          {t.miktar} × {formatTL(t.birimMaliyet)} = <strong>{formatTL(t.toplamMaliyet)}</strong>
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </TableCell>
                              </TableRow>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </>
          ) : null}
        </div>
      )}

      {/* ==================== 3. GERÇEK FIFO STOK DEĞERLEME ==================== */}
      {subTab === 'degerleme' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Warehouse className="w-4 h-4 text-indigo-600" />
              <Select value={valDepoId} onValueChange={setValDepoId}>
                <SelectTrigger className="h-9 text-xs w-52 bg-white">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ALL">Tüm Depolar (Konsolide)</SelectItem>
                  {depolar.map((d: any) => (
                    <SelectItem key={d.id} value={d.id}>{d.ad}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <Button variant="outline" size="sm" onClick={exportValuationExcel} className="h-9 gap-1.5 text-emerald-700 border-emerald-200">
              <FileSpreadsheet className="w-4 h-4" />
              FIFO Değerleme Excel İndir
            </Button>
          </div>

          {loadingVal ? (
            <div className="py-12 flex justify-center">
              <Loader2 className="w-7 h-7 animate-spin text-indigo-600" />
            </div>
          ) : valData ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <Card className="border-0 shadow-sm bg-slate-900 text-white">
                  <CardContent className="p-4">
                    <div className="text-xs text-slate-400">Gerçek FIFO Envanter Değeri (KDV Hariç)</div>
                    <div className="text-2xl font-black mt-1">{formatTL(valData.summary.totalFifoValue)}</div>
                  </CardContent>
                </Card>
                <Card className="border-0 shadow-sm bg-white">
                  <CardContent className="p-4">
                    <div className="text-xs text-slate-500">Stokta Bulunan Ürün Çeşidi</div>
                    <div className="text-2xl font-black text-slate-900 mt-1">{valData.summary.productCount}</div>
                  </CardContent>
                </Card>
                <Card className="border-0 shadow-sm bg-white">
                  <CardContent className="p-4">
                    <div className="text-xs text-slate-500">Eksi Bakiye Uyarısı Olan Ürün</div>
                    <div className={`text-2xl font-black mt-1 ${valData.summary.negativeStockCount > 0 ? 'text-red-600' : 'text-emerald-600'}`}>
                      {valData.summary.negativeStockCount}
                    </div>
                  </CardContent>
                </Card>
              </div>

              <Card className="border-0 shadow-sm">
                <CardContent className="p-0 overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Stok Kodu / Ürün</TableHead>
                        <TableHead className="text-right">Fiziksel Stok</TableHead>
                        <TableHead className="text-right">Açık Parti Sayısı</TableHead>
                        <TableHead>En Eski Açık Parti</TableHead>
                        <TableHead className="text-right">Ağırlıklı FIFO Birim Maliyet</TableHead>
                        <TableHead className="text-right">Toplam FIFO Değeri</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(valData.byProduct || []).map((p: any) => (
                        <TableRow key={p.urunId}>
                          <TableCell>
                            <div className="font-bold text-slate-900">{p.urunAdi}</div>
                            {p.stokKodu && <div className="text-[11px] font-mono text-slate-400">{p.stokKodu}</div>}
                          </TableCell>
                          <TableCell className={`text-right font-bold ${p.mevcutFizikselStok < 0 ? 'text-red-600' : 'text-slate-800'}`}>
                            {p.mevcutFizikselStok} {p.birim}
                          </TableCell>
                          <TableCell className="text-right">{p.acikPartiSayisi}</TableCell>
                          <TableCell className="text-xs text-slate-500">{p.enEskiPartiTarihi || '-'}</TableCell>
                          <TableCell className="text-right">{formatTL(p.ortFifoBirimMaliyet)}</TableCell>
                          <TableCell className="text-right font-bold text-indigo-700">{formatTL(p.fifoToplamDeger)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </>
          ) : null}
        </div>
      )}

      {/* ==================== 4. DÖNEM KİLİDİ & VERİ KONTROLÜ ==================== */}
      {subTab === 'yonetim' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Dönem Kilidi */}
          <Card className="border-0 shadow-sm">
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <Lock className="w-4 h-4 text-indigo-600" />
                Kapanmış Dönem Maliyet Kilidi
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-xs text-slate-500">
                Muhasebesi kapanmış bir tarihe kilit koyduğunuzda, o tarih ve öncesine ait stok maliyetlerinin ve parti seçimlerinin geçmişe dönük bozulması otomatik engellenir.
              </p>
              <div className="flex flex-wrap gap-2">
                <Input
                  type="date"
                  value={yeniKilitTarih}
                  onChange={(e) => setYeniKilitTarih(e.target.value)}
                  className="h-9 text-xs w-40"
                />
                <Input
                  placeholder="Açıklama (Örn: 2026 Q3 Kapanışı)"
                  value={yeniKilitNot}
                  onChange={(e) => setYeniKilitNot(e.target.value)}
                  className="h-9 text-xs flex-1"
                />
                <Button size="sm" onClick={handleAddPeriodLock} className="h-9 bg-indigo-600 hover:bg-indigo-700">
                  Dönemi Kilitle
                </Button>
              </div>

              <div className="space-y-2">
                {kilitler.filter((k) => Number(k.aktif) === 1).length === 0 ? (
                  <div className="text-xs text-slate-400 italic">Aktif dönem kilidi bulunmuyor.</div>
                ) : (
                  kilitler
                    .filter((k) => Number(k.aktif) === 1)
                    .map((k) => (
                      <div key={k.id} className="flex items-center justify-between border rounded-xl px-3 py-2 bg-slate-50 text-xs">
                        <div>
                          <strong className="text-slate-900">{k.bitis_tarihi} ve öncesi kilitli</strong>
                          {k.aciklama && <span className="text-slate-500 ml-2">— {k.aciklama}</span>}
                        </div>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => handleRemovePeriodLock(k.id)}
                          className="h-7 text-xs text-red-600 hover:text-red-700 gap-1"
                        >
                          <Unlock className="w-3.5 h-3.5" />
                          Kilidi Aç
                        </Button>
                      </div>
                    ))
                )}
              </div>
            </CardContent>
          </Card>

          {/* Mükerrer Ürün & Geçmiş FIFO Doğrulama */}
          <Card className="border-0 shadow-sm">
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-600" />
                Mükerrer Stok Kartları & FIFO Bakiye Doğrulama
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <div className="text-xs font-bold text-slate-700">
                  Tespit Edilen Mükerrer Ürün Grupları ({mukerrerler.length})
                </div>
                {mukerrerler.length === 0 ? (
                  <div className="text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-xl p-2.5">
                    ✓ Mükerrer stok kartı tespit edilmedi.
                  </div>
                ) : (
                  mukerrerler.map((g, i) => (
                    <div key={i} className="border rounded-xl p-2.5 flex items-center justify-between text-xs">
                      <div>
                        <strong>{g.key}</strong> ({g.products?.length} kart)
                      </div>
                      <Button size="sm" variant="outline" onClick={() => handleMergeDuplicate(g)} className="h-7 text-xs">
                        Tek Kartta Birleştir
                      </Button>
                    </div>
                  ))
                )}
              </div>

              <div className="border-t pt-4 space-y-2.5">
                <div className="text-xs font-bold text-slate-700">Geçmiş Hareketler FIFO Simülasyon & Senkronizasyon</div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={runningMigration}
                    onClick={() => handleRunMigration(true)}
                    className="gap-1.5 text-xs"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${runningMigration ? 'animate-spin' : ''}`} />
                    Dry-Run Doğrulama Yap (Veri Değiştirmez)
                  </Button>
                  <Button
                    size="sm"
                    disabled={runningMigration}
                    onClick={() => handleRunMigration(false)}
                    className="gap-1.5 text-xs bg-emerald-600 hover:bg-emerald-700"
                  >
                    Tüm Ürünlerde FIFO Partilerini Yeniden Eşleştir
                  </Button>
                </div>

                {migrationReport && (
                  <div className="bg-slate-50 border rounded-xl p-3 text-xs space-y-1">
                    <div>
                      Mod: <strong>{migrationReport.dryRun ? 'Dry-Run (Salt Okunur Kontrol)' : 'Canlı Geçiş Uygulandı'}</strong>
                    </div>
                    <div>İncelenen Ürün: <strong>{migrationReport.totalProductsProcessed}</strong></div>
                    <div>
                      Fiziksel Bakiye Tutarlılığı:{' '}
                      <strong className={migrationReport.balanceVerified ? 'text-emerald-700' : 'text-red-600'}>
                        {migrationReport.balanceVerified ? '✓ %100 Doğrulandı' : 'Uyuşmazlık Var'}
                      </strong>
                    </div>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      <SatisMaliyetDetayModal
        open={Boolean(detayHedef)}
        onClose={() => setDetayHedef(null)}
        hedef={detayHedef}
        depolar={depolar}
        onChanged={fetchKarlilik}
      />
    </div>
  );
};
