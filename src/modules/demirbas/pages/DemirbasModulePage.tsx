import { useState, useEffect, useMemo } from 'react';
import * as XLSX from 'xlsx';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
  Building2, Plus, FileInput, FileSpreadsheet, Calculator,
  BarChart3, Trash2, Settings2, Eye, Download, CheckCircle2,
  AlertTriangle, XCircle, Loader2, Layers, RefreshCw
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { demirbasApi } from '../api/demirbasApi';
import type { Demirbas, DemirbasGrup, DemirbasTab, FaturaSatiri, MuhasebeFisi } from '../types/demirbas';

const fmtTL = (v: number | undefined | null) =>
  new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY' }).format(Number(v) || 0);

const EXCEL_FIELDS: { key: string; label: string; required?: boolean }[] = [
  { key: 'demirbas_kodu', label: 'Demirbaş Kodu', required: true },
  { key: 'demirbas_adi', label: 'Demirbaş Adı', required: true },
  { key: 'grup_adi', label: 'Grup' },
  { key: 'alis_tarihi', label: 'Alış Tarihi', required: true },
  { key: 'aktife_giris_tarihi', label: 'Aktife Giriş Tarihi' },
  { key: 'fatura_no', label: 'Fatura Numarası' },
  { key: 'satici_adi', label: 'Satıcı' },
  { key: 'alis_bedeli', label: 'Alış Bedeli', required: true },
  { key: 'kdv_tutari', label: 'KDV' },
  { key: 'amortismana_tabi_deger', label: 'Amortismana Tabi Değer' },
  { key: 'amortisman_yontemi', label: 'Amortisman Yöntemi' },
  { key: 'faydali_omur', label: 'Faydalı Ömür (Yıl)' },
  { key: 'amortisman_orani', label: 'Amortisman Oranı (%)' },
  { key: 'onceki_birikmis_amortisman', label: 'Önceki Birikmiş Amortisman' },
  { key: 'son_amortisman_donemi', label: 'Son Amortisman Dönemi' },
  { key: 'aciklama', label: 'Açıklama' }
];

const TABS: { id: DemirbasTab; label: string; icon: any }[] = [
  { id: 'liste', label: 'Demirbaş Listesi', icon: Building2 },
  { id: 'yeni', label: 'Yeni Demirbaş', icon: Plus },
  { id: 'fatura-aktar', label: "Faturadan Aktar", icon: FileInput },
  { id: 'excel-aktar', label: "Excel'den Aktar", icon: FileSpreadsheet },
  { id: 'amortisman', label: 'Amortisman Hesaplama', icon: Calculator },
  { id: 'raporlar', label: 'Raporlar', icon: BarChart3 },
  { id: 'satis-hurda', label: 'Satış / Hurda', icon: Trash2 },
  { id: 'hesap-plani', label: 'Hesap Planı Eşleştirme', icon: Settings2 }
];

export function DemirbasModulePage() {
  const [activeTab, setActiveTab] = useState<DemirbasTab>('liste');
  const [loading, setLoading] = useState(false);
  const [gruplar, setGruplar] = useState<DemirbasGrup[]>([]);
  const [demirbaslar, setDemirbaslar] = useState<Demirbas[]>([]);
  const [fisler, setFisler] = useState<MuhasebeFisi[]>([]);
  const [search, setSearch] = useState('');

  // Detail modal state
  const [detailAsset, setDetailAsset] = useState<any | null>(null);
  const [newDokumYear, setNewDokumYear] = useState(String(new Date().getFullYear() - 1));
  const [newDokumAmount, setNewDokumAmount] = useState('');

  // New Asset Form
  const [form, setForm] = useState({
    demirbas_kodu: '',
    demirbas_adi: '',
    grup_id: '',
    alis_tarihi: new Date().toISOString().slice(0, 10),
    aktife_giris_tarihi: new Date().toISOString().slice(0, 10),
    satici_adi: '',
    satici_vkn: '',
    alis_bedeli: '',
    kdv_tutari: '',
    amortismana_tabi_deger: '',
    amortisman_yontemi: 'normal',
    faydali_omur: '5',
    amortisman_orani: '20',
    kist_uygulansin: false,
    binek_otomobil: false,
    binek_maliyet_siniri: '',
    onceki_birikmis_amortisman: '0',
    son_amortisman_donemi: '',
    aciklama: ''
  });

  // Invoice Import State
  const [alisFaturalar, setAlisFaturalar] = useState<any[]>([]);
  const [selectedFaturaId, setSelectedFaturaId] = useState('');
  const [faturaSatirlari, setFaturaSatirlari] = useState<FaturaSatiri[]>([]);
  const [selectedLineIds, setSelectedLineIds] = useState<number[]>([]);
  const [birlestir, setBirlestir] = useState(false);
  const [invGroupId, setInvGroupId] = useState('');
  const [invMergedName, setInvMergedName] = useState('');

  // Excel Import State
  const [excelHeaders, setExcelHeaders] = useState<string[]>([]);
  const [excelRawRows, setExcelRawRows] = useState<any[]>([]);
  const [excelMapping, setExcelMapping] = useState<Record<string, string>>({});
  const [excelPreview, setExcelPreview] = useState<any | null>(null);
  const [excelResult, setExcelResult] = useState<any | null>(null);

  // Depreciation State
  const [calcYear, setCalcYear] = useState(String(new Date().getFullYear()));
  const [calcMonth, setCalcMonth] = useState('');
  const [calcType, setCalcType] = useState<'vergi' | 'finansal'>('vergi');
  const [calcPreview, setCalcPreview] = useState<any | null>(null);
  const [voucherPreview, setVoucherPreview] = useState<any | null>(null);

  // Reports State
  const [reportType, setReportType] = useState('liste');
  const [reportYear, setReportYear] = useState(String(new Date().getFullYear()));
  const [reportData, setReportData] = useState<any[]>([]);

  // Disposal State
  const [dispAssetId, setDispAssetId] = useState('');
  const [dispType, setDispType] = useState<'satis' | 'hurda' | 'kullanim_disi'>('satis');
  const [dispDate, setDispDate] = useState(new Date().toISOString().slice(0, 10));
  const [dispPrice, setDispPrice] = useState('0');
  const [dispNote, setDispNote] = useState('');

  const loadAll = async () => {
    setLoading(true);
    try {
      const [gRes, lRes, fRes] = await Promise.all([
        demirbasApi.getGruplar(),
        demirbasApi.getListe(),
        demirbasApi.getFisler()
      ]);
      setGruplar(gRes.data || []);
      setDemirbaslar(lRes.data || []);
      setFisler(fRes.data || []);
      if ((gRes.data || []).length > 0 && !form.grup_id) {
        const first = gRes.data[0];
        setInvGroupId(first.id);
      }
    } catch (err: any) {
      toast.error(err.message || 'Demirbaş verileri yüklenemedi.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
    const pendingFaturaId = sessionStorage.getItem('demirbas_pending_fatura_id');
    if (pendingFaturaId) {
      sessionStorage.removeItem('demirbas_pending_fatura_id');
      setActiveTab('fatura-aktar');
      setSelectedFaturaId(pendingFaturaId);
      loadFaturaLines(pendingFaturaId);
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'fatura-aktar' && alisFaturalar.length === 0) {
      demirbasApi.getAlisFaturalari().then(res => setAlisFaturalar(res.data || res || [])).catch(() => {});
    }
    if (activeTab === 'raporlar') {
      loadReport(reportType, Number(reportYear) || undefined);
    }
  }, [activeTab]);

  const loadFaturaLines = async (faturaId: string) => {
    if (!faturaId) return;
    try {
      const res = await demirbasApi.getFaturaSatirlari(faturaId);
      setFaturaSatirlari(res.satirlar || []);
      setSelectedLineIds([]);
    } catch (err: any) {
      toast.error(err.message || 'Fatura satırları alınamadı.');
    }
  };

  const loadReport = async (tip: string, yil?: number) => {
    try {
      const res = await demirbasApi.getRapor(tip, yil);
      setReportData(res.data || []);
    } catch (err: any) {
      toast.error(err.message || 'Rapor yüklenemedi.');
    }
  };

  const filteredAssets = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return demirbaslar;
    return demirbaslar.filter(a =>
      a.demirbas_kodu.toLowerCase().includes(q) ||
      a.demirbas_adi.toLowerCase().includes(q) ||
      (a.grup_adi || '').toLowerCase().includes(q) ||
      (a.fatura_no || '').toLowerCase().includes(q)
    );
  }, [demirbaslar, search]);

  const summary = useMemo(() => {
    const aktif = demirbaslar.filter(a => a.durum === 'aktif');
    return {
      adet: demirbaslar.length,
      aktifAdet: aktif.length,
      toplamBedel: demirbaslar.reduce((s, a) => s + (Number(a.amortismana_tabi_deger) || Number(a.alis_bedeli) || 0), 0),
      toplamBirikmis: demirbaslar.reduce((s, a) => s + (Number(a.toplam_birikmis_amortisman) || 0), 0),
      kalanNet: demirbaslar.reduce((s, a) => s + (Number(a.kalan_net_deger) || 0), 0)
    };
  }, [demirbaslar]);

  const handleGroupChange = (grupId: string) => {
    const g = gruplar.find(x => x.id === grupId);
    if (!g) return setForm(f => ({ ...f, grup_id: '' }));
    setForm(f => ({
      ...f,
      grup_id: g.id,
      faydali_omur: String(g.faydali_omur),
      amortisman_orani: String(g.amortisman_orani),
      amortisman_yontemi: g.yontem,
      kist_uygulansin: Boolean(g.kist_varsayilan),
      binek_otomobil: Boolean(g.binek_otomobil)
    }));
  };

  const handleCreateAsset = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const g = gruplar.find(x => x.id === form.grup_id);
      await demirbasApi.create({
        ...form,
        grup_adi: g?.ad || 'Diğer Demirbaşlar',
        alis_bedeli: Number(form.alis_bedeli) || 0,
        kdv_tutari: Number(form.kdv_tutari) || 0,
        amortismana_tabi_deger: Number(form.amortismana_tabi_deger || form.alis_bedeli) || 0,
        faydali_omur: Number(form.faydali_omur) || 5,
        amortisman_orani: Number(form.amortisman_orani) || 20,
        onceki_birikmis_amortisman: Number(form.onceki_birikmis_amortisman) || 0,
        binek_maliyet_siniri: form.binek_maliyet_siniri ? Number(form.binek_maliyet_siniri) : null
      });
      toast.success('Demirbaş kaydedildi.');
      setForm(f => ({ ...f, demirbas_kodu: '', demirbas_adi: '', alis_bedeli: '', kdv_tutari: '', amortismana_tabi_deger: '', onceki_birikmis_amortisman: '0', aciklama: '' }));
      await loadAll();
      setActiveTab('liste');
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const openDetail = async (id: string) => {
    try {
      const res = await demirbasApi.getDetay(id);
      setDetailAsset(res.data);
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const handleAddPriorYear = async () => {
    if (!detailAsset || !newDokumAmount) return;
    try {
      const existing = (detailAsset.amortismanGecmisi || [])
        .filter((k: any) => k.kaynak === 'onceki_devir' && !String(k.aciklama || '').includes('detaylı yıllık döküm bulunmuyor'))
        .map((k: any) => ({ yil: k.donem_yil, tutar: k.tutar, aciklama: k.aciklama }));
      existing.push({ yil: Number(newDokumYear), tutar: Number(newDokumAmount), aciklama: `${newDokumYear} geçmiş dönem dökümü` });
      await demirbasApi.saveGecmisDokum(detailAsset.id, existing);
      toast.success('Geçmiş dönem yıllık döküm eklendi.');
      setNewDokumAmount('');
      await openDetail(detailAsset.id);
      await loadAll();
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const handleTransferFromInvoice = async () => {
    if (!selectedFaturaId || selectedLineIds.length === 0) {
      return toast.error('Fatura ve en az bir satır seçin.');
    }
    const g = gruplar.find(x => x.id === invGroupId);
    const chosen = faturaSatirlari.filter(s => selectedLineIds.includes(s.kalemIndex));
    try {
      const res = await demirbasApi.faturadanAktar({
        faturaId: selectedFaturaId,
        birlestir,
        seciliSatirlar: chosen,
        ortakBilgi: {
          demirbas_adi: birlestir ? invMergedName || undefined : undefined,
          grup_id: g?.id,
          grup_adi: g?.ad,
          faydali_omur: g?.faydali_omur,
          amortisman_orani: g?.amortisman_orani,
          amortisman_yontemi: g?.yontem,
          kist_uygulansin: g?.kist_varsayilan,
          binek_otomobil: g?.binek_otomobil
        }
      });
      toast.success(res.message);
      setInvMergedName('');
      await loadFaturaLines(selectedFaturaId);
      await loadAll();
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const handleExcelFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setExcelPreview(null);
    setExcelResult(null);
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' }) as any[];
    if (rows.length === 0) return toast.error('Excel dosyası boş.');
    const headers = Object.keys(rows[0]);
    setExcelHeaders(headers);
    setExcelRawRows(rows);
    // Otomatik sütun eşleştirme
    const autoMap: Record<string, string> = {};
    for (const f of EXCEL_FIELDS) {
      const match = headers.find(h =>
        h.toLowerCase().replace(/[^a-zçğıöşü0-9]/g, '').includes(f.label.toLowerCase().replace(/[^a-zçğıöşü0-9]/g, '').slice(0, 6)) ||
        h.toLowerCase() === f.key.toLowerCase()
      );
      if (match) autoMap[f.key] = match;
    }
    setExcelMapping(autoMap);
    toast.success(`${rows.length} satır okundu. Sütun eşleştirmesini kontrol edip önizleyin.`);
  };

  const buildMappedExcelRows = () =>
    excelRawRows.map(r => {
      const obj: any = {};
      for (const f of EXCEL_FIELDS) {
        const col = excelMapping[f.key];
        obj[f.key] = col ? r[col] : '';
      }
      return obj;
    });

  const handleExcelPreview = async () => {
    try {
      const res = await demirbasApi.excelOnizle(buildMappedExcelRows());
      setExcelPreview(res);
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const handleExcelImport = async () => {
    try {
      const res = await demirbasApi.excelAktar(buildMappedExcelRows());
      setExcelResult(res.rapor);
      toast.success(res.message);
      await loadAll();
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const downloadSampleTemplate = () => {
    const sample = [
      {
        'Demirbaş Kodu': 'DMB-2023-001',
        'Demirbaş Adı': 'Dell Latitude Dizüstü Bilgisayar',
        'Grup': 'Bilgisayar ve Donanım',
        'Alış Tarihi': '2023-03-15',
        'Aktife Giriş Tarihi': '2023-03-15',
        'Fatura Numarası': 'FTR2023000123',
        'Satıcı': 'Örnek Teknoloji A.Ş.',
        'Alış Bedeli': 100000,
        'KDV': 20000,
        'Amortismana Tabi Değer': 100000,
        'Amortisman Yöntemi': 'normal',
        'Faydalı Ömür (Yıl)': 5,
        'Amortisman Oranı (%)': 20,
        'Önceki Birikmiş Amortisman': 40000,
        'Son Amortisman Dönemi': '2024',
        'Açıklama': 'Önceki programdan devir'
      }
    ];
    const ws = XLSX.utils.json_to_sheet(sample);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Demirbaslar');
    XLSX.writeFile(wb, 'demirbas_aktarim_sablonu.xlsx');
  };

  const handleCalcPreview = async (kaydet = false) => {
    try {
      const res = await demirbasApi.hesaplaAmortisman({
        yil: Number(calcYear),
        ay: calcMonth ? Number(calcMonth) : null,
        raporlamaTipi: calcType,
        kaydet
      });
      setCalcPreview(res);
      toast.success(kaydet ? `${res.hesaplananAdet} demirbaş için amortisman kaydedildi.` : 'Önizleme hazır.');
      if (kaydet) await loadAll();
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const handleVoucherPreview = async () => {
    try {
      const res = await demirbasApi.fisOnizle({
        yil: Number(calcYear),
        ay: calcMonth ? Number(calcMonth) : null,
        raporlamaTipi: calcType
      });
      setVoucherPreview(res);
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const handleVoucherCreate = async () => {
    try {
      const res = await demirbasApi.fisOlustur({
        yil: Number(calcYear),
        ay: calcMonth ? Number(calcMonth) : null,
        raporlamaTipi: calcType
      });
      toast.success(res.message);
      setVoucherPreview(null);
      await loadAll();
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const handleDisposal = async () => {
    if (!dispAssetId) return toast.error('Demirbaş seçiniz.');
    try {
      const res = await demirbasApi.eldenCikar(dispAssetId, {
        islemTipi: dispType,
        tarih: dispDate,
        satisBedeli: Number(dispPrice) || 0,
        aciklama: dispNote
      });
      toast.success(`${res.message} Kâr/Zarar: ${fmtTL(res.karZarar)}`);
      setDispAssetId('');
      setDispPrice('0');
      setDispNote('');
      await loadAll();
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const exportReportExcel = () => {
    if (reportData.length === 0) return toast.error('Dışa aktarılacak veri yok.');
    const ws = XLSX.utils.json_to_sheet(reportData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Rapor');
    XLSX.writeFile(wb, `demirbas_rapor_${reportType}_${reportYear}.xlsx`);
  };

  const exportReportPdf = () => {
    if (reportData.length === 0) return toast.error('Dışa aktarılacak veri yok.');
    const doc = new jsPDF({ orientation: 'landscape' });
    doc.text(`Demirbas ve Amortisman Raporu (${reportType.toUpperCase()} - ${reportYear})`, 14, 15);
    const cols = Object.keys(reportData[0]).slice(0, 8);
    autoTable(doc, {
      startY: 22,
      head: [cols],
      body: reportData.map(r => cols.map(c => String(r[c] ?? '')))
    });
    doc.save(`demirbas_rapor_${reportType}_${reportYear}.pdf`);
  };

  const selectedDispAsset = demirbaslar.find(a => a.id === dispAssetId);
  const dispNet = selectedDispAsset ? Number(selectedDispAsset.kalan_net_deger || 0) : 0;
  const dispGainLoss = dispType === 'hurda' ? -dispNet : (Number(dispPrice) || 0) - dispNet;

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
            <Building2 className="w-6 h-6 text-indigo-600" />
            Demirbaş ve Amortisman Yönetimi
          </h1>
          <p className="text-sm text-slate-500">
            VUK uyumlu amortisman, faturadan aktarım, Excel geçmiş devri, muhasebe fişi ve raporlama
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={loadAll} disabled={loading} className="gap-2">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          Yenile
        </Button>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card><CardContent className="p-4"><div className="text-xs text-slate-500">Toplam / Aktif Demirbaş</div><div className="text-xl font-bold">{summary.adet} <span className="text-sm font-normal text-emerald-600">({summary.aktifAdet} aktif)</span></div></CardContent></Card>
        <Card><CardContent className="p-4"><div className="text-xs text-slate-500">Toplam Amortismana Tabi Değer</div><div className="text-xl font-bold text-slate-900">{fmtTL(summary.toplamBedel)}</div></CardContent></Card>
        <Card><CardContent className="p-4"><div className="text-xs text-slate-500">Toplam Birikmiş Amortisman</div><div className="text-xl font-bold text-amber-600">{fmtTL(summary.toplamBirikmis)}</div></CardContent></Card>
        <Card><CardContent className="p-4"><div className="text-xs text-slate-500">Kalan Net Defter Değeri</div><div className="text-xl font-bold text-indigo-600">{fmtTL(summary.kalanNet)}</div></CardContent></Card>
      </div>

      {/* 8 Sub-Menu Navigation */}
      <div className="flex flex-wrap gap-1.5 bg-slate-100 p-1.5 rounded-lg">
        {TABS.map(t => {
          const Icon = t.icon;
          const active = activeTab === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setActiveTab(t.id)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                active ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600 hover:bg-slate-200/70'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {t.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: DEMİRBAŞ LİSTESİ */}
      {activeTab === 'liste' && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-3 space-y-0">
            <CardTitle className="text-base">Kayıtlı Demirbaşlar</CardTitle>
            <Input value={search} onChange={e => setSearch(e.target.value)} placeholder="Kod, ad, grup veya fatura no ara..." className="max-w-xs h-8 text-xs" />
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Kod</TableHead>
                    <TableHead>Demirbaş Adı</TableHead>
                    <TableHead>Grup</TableHead>
                    <TableHead>Aktife Giriş</TableHead>
                    <TableHead>Yöntem / Ömür</TableHead>
                    <TableHead className="text-right">Bedel</TableHead>
                    <TableHead className="text-right">Birikmiş</TableHead>
                    <TableHead className="text-right">Net Değer</TableHead>
                    <TableHead>Durum</TableHead>
                    <TableHead className="text-right">İşlem</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredAssets.length === 0 ? (
                    <TableRow><TableCell colSpan={10} className="text-center text-slate-400 py-8">Henüz demirbaş kaydı yok.</TableCell></TableRow>
                  ) : filteredAssets.map(a => (
                    <TableRow key={a.id}>
                      <TableCell className="font-mono text-xs">{a.demirbas_kodu}</TableCell>
                      <TableCell>
                        <div className="font-medium text-sm">{a.demirbas_adi}</div>
                        {a.fatura_no && <div className="text-[11px] text-slate-400">Fatura: {a.fatura_no}</div>}
                      </TableCell>
                      <TableCell className="text-xs">{a.grup_adi || '-'}</TableCell>
                      <TableCell className="text-xs">{a.aktife_giris_tarihi}</TableCell>
                      <TableCell className="text-xs">{a.amortisman_yontemi} · {a.faydali_omur}y (%{a.amortisman_orani})</TableCell>
                      <TableCell className="text-right text-xs">{fmtTL(a.amortismana_tabi_deger || a.alis_bedeli)}</TableCell>
                      <TableCell className="text-right text-xs text-amber-700">{fmtTL(a.toplam_birikmis_amortisman)}</TableCell>
                      <TableCell className="text-right text-xs font-semibold text-indigo-700">{fmtTL(a.kalan_net_deger)}</TableCell>
                      <TableCell>
                        <Badge variant={a.durum === 'aktif' ? 'default' : 'secondary'} className="text-[10px]">
                          {a.durum.toUpperCase()}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button size="sm" variant="ghost" onClick={() => openDetail(a.id)} title="Demirbaş Kartı">
                          <Eye className="w-4 h-4" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      )}

      {/* TAB 2: YENİ DEMİRBAŞ */}
      {activeTab === 'yeni' && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Yeni Demirbaş Kartı Oluştur</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleCreateAsset} className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div><Label>Demirbaş Kodu (boşsa otomatik)</Label><Input value={form.demirbas_kodu} onChange={e => setForm({ ...form, demirbas_kodu: e.target.value })} placeholder="DMB-2026-001" /></div>
              <div className="md:col-span-2"><Label>Demirbaş Adı *</Label><Input required value={form.demirbas_adi} onChange={e => setForm({ ...form, demirbas_adi: e.target.value })} placeholder="Örn: MacBook Pro 16 inç" /></div>
              <div>
                <Label>Demirbaş Grubu</Label>
                <select className="w-full h-9 rounded-md border px-2 text-sm" value={form.grup_id} onChange={e => handleGroupChange(e.target.value)}>
                  <option value="">Seçiniz...</option>
                  {gruplar.map(g => <option key={g.id} value={g.id}>{g.ad} ({g.faydali_omur}y / %{g.amortisman_orani})</option>)}
                </select>
              </div>
              <div><Label>Alış Tarihi *</Label><Input type="date" required value={form.alis_tarihi} onChange={e => setForm({ ...form, alis_tarihi: e.target.value })} /></div>
              <div><Label>Aktife Giriş Tarihi *</Label><Input type="date" required value={form.aktife_giris_tarihi} onChange={e => setForm({ ...form, aktife_giris_tarihi: e.target.value })} /></div>
              <div><Label>Alış Bedeli (TL) *</Label><Input type="number" step="0.01" required value={form.alis_bedeli} onChange={e => setForm({ ...form, alis_bedeli: e.target.value })} /></div>
              <div><Label>KDV Tutarı (TL)</Label><Input type="number" step="0.01" value={form.kdv_tutari} onChange={e => setForm({ ...form, kdv_tutari: e.target.value })} /></div>
              <div><Label>Amortismana Tabi Değer</Label><Input type="number" step="0.01" value={form.amortismana_tabi_deger} onChange={e => setForm({ ...form, amortismana_tabi_deger: e.target.value })} placeholder="Boşsa alış bedeli" /></div>
              <div>
                <Label>Yöntem</Label>
                <select className="w-full h-9 rounded-md border px-2 text-sm" value={form.amortisman_yontemi} onChange={e => setForm({ ...form, amortisman_yontemi: e.target.value })}>
                  <option value="normal">Normal Amortisman</option>
                  <option value="azalan">Azalan Bakiyeler</option>
                  <option value="ozel_maliyet">Özel Maliyet</option>
                </select>
              </div>
              <div><Label>Faydalı Ömür (Yıl)</Label><Input type="number" value={form.faydali_omur} onChange={e => setForm({ ...form, faydali_omur: e.target.value, amortisman_orani: e.target.value ? String(Math.round((100 / Number(e.target.value)) * 100) / 100) : '' })} /></div>
              <div><Label>Amortisman Oranı (%)</Label><Input type="number" step="0.01" value={form.amortisman_orani} onChange={e => setForm({ ...form, amortisman_orani: e.target.value })} /></div>
              <div><Label>Önceki Dönem Birikmiş Amortisman</Label><Input type="number" step="0.01" value={form.onceki_birikmis_amortisman} onChange={e => setForm({ ...form, onceki_birikmis_amortisman: e.target.value })} /></div>
              <div><Label>Satıcı</Label><Input value={form.satici_adi} onChange={e => setForm({ ...form, satici_adi: e.target.value })} /></div>
              <div><Label>Binek Oto Maliyet Sınırı (opsiyonel)</Label><Input type="number" step="0.01" value={form.binek_maliyet_siniri} onChange={e => setForm({ ...form, binek_maliyet_siniri: e.target.value })} /></div>
              <div className="md:col-span-3 flex items-center gap-6">
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.kist_uygulansin} onChange={e => setForm({ ...form, kist_uygulansin: e.target.checked })} /> Kıst amortisman uygula</label>
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.binek_otomobil} onChange={e => setForm({ ...form, binek_otomobil: e.target.checked })} /> Binek otomobil</label>
              </div>
              <div className="md:col-span-3"><Label>Açıklama</Label><Input value={form.aciklama} onChange={e => setForm({ ...form, aciklama: e.target.value })} /></div>
              <div className="md:col-span-3 flex justify-end"><Button type="submit" className="gap-2"><Plus className="w-4 h-4" /> Demirbaşı Kaydet</Button></div>
            </form>
          </CardContent>
        </Card>
      )}

      {/* TAB 3: FATURADAN DEMİRBAŞ AKTAR */}
      {activeTab === 'fatura-aktar' && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Alış Faturasından Doğrudan Demirbaş Oluştur</CardTitle>
            <CardDescription>Satırları ayrı ayrı aktarabilir veya birden fazla satırı tek demirbaşta birleştirebilirsiniz.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <Label>Alış Faturası Seç</Label>
                <select className="w-full h-9 rounded-md border px-2 text-sm" value={selectedFaturaId} onChange={e => { setSelectedFaturaId(e.target.value); loadFaturaLines(e.target.value); }}>
                  <option value="">Fatura seçiniz...</option>
                  {alisFaturalar.map(f => (
                    <option key={f.id} value={f.id}>{f.faturaNo || f.fatura_no || f.id} — {f.tedarikciAdi || f.tedarikci_adi || '-'} ({fmtTL(f.toplamTutar ?? f.toplam_tutar)})</option>
                  ))}
                </select>
              </div>
              <div>
                <Label>Hedef Demirbaş Grubu</Label>
                <select className="w-full h-9 rounded-md border px-2 text-sm" value={invGroupId} onChange={e => setInvGroupId(e.target.value)}>
                  {gruplar.map(g => <option key={g.id} value={g.id}>{g.ad} ({g.faydali_omur}y / %{g.amortisman_orani})</option>)}
                </select>
              </div>
            </div>

            {faturaSatirlari.length > 0 && (
              <>
                <div className="flex flex-wrap items-center gap-4">
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={birlestir} onChange={e => setBirlestir(e.target.checked)} />
                    <Layers className="w-4 h-4 text-indigo-600" />
                    Seçili satırları tek demirbaş olarak birleştir
                  </label>
                  {birlestir && (
                    <Input value={invMergedName} onChange={e => setInvMergedName(e.target.value)} placeholder="Birleştirilmiş demirbaş adı..." className="max-w-xs h-8 text-xs" />
                  )}
                </div>

                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10">Seç</TableHead>
                      <TableHead>Satır Açıklaması</TableHead>
                      <TableHead className="text-right">Miktar</TableHead>
                      <TableHead className="text-right">Matrah</TableHead>
                      <TableHead className="text-right">KDV</TableHead>
                      <TableHead>Durum</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {faturaSatirlari.map(s => (
                      <TableRow key={s.kalemIndex} className={s.aktarildi ? 'opacity-50' : ''}>
                        <TableCell>
                          <input
                            type="checkbox"
                            disabled={s.aktarildi}
                            checked={selectedLineIds.includes(s.kalemIndex)}
                            onChange={e => setSelectedLineIds(prev => e.target.checked ? [...prev, s.kalemIndex] : prev.filter(x => x !== s.kalemIndex))}
                          />
                        </TableCell>
                        <TableCell className="text-sm">{s.ad}</TableCell>
                        <TableCell className="text-right text-xs">{s.miktar}</TableCell>
                        <TableCell className="text-right text-xs">{fmtTL(s.tutar)}</TableCell>
                        <TableCell className="text-right text-xs">{fmtTL(s.kdvTutari)}</TableCell>
                        <TableCell>{s.aktarildi ? <Badge variant="secondary">Aktarıldı</Badge> : <Badge>Hazır</Badge>}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>

                <div className="flex justify-end">
                  <Button onClick={handleTransferFromInvoice} disabled={selectedLineIds.length === 0} className="gap-2">
                    <FileInput className="w-4 h-4" />
                    Seçili {selectedLineIds.length} Satırı Demirbaş Olarak Aktar
                  </Button>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}

      {/* TAB 4: EXCEL'DEN DEMİRBAŞ AKTAR */}
      {activeTab === 'excel-aktar' && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0">
            <div>
              <CardTitle className="text-base">Excel'den Geçmiş Dönem Demirbaş Aktarımı</CardTitle>
              <CardDescription>Önceki dönem birikmiş amortisman tutarları korunarak devralınır.</CardDescription>
            </div>
            <Button variant="outline" size="sm" onClick={downloadSampleTemplate} className="gap-2">
              <Download className="w-4 h-4" /> Örnek Şablon
            </Button>
          </CardHeader>
          <CardContent className="space-y-4">
            <Input type="file" accept=".xlsx,.xls,.csv" onChange={handleExcelFile} />

            {excelHeaders.length > 0 && (
              <>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-2 bg-slate-50 p-3 rounded-lg">
                  {EXCEL_FIELDS.map(f => (
                    <div key={f.key}>
                      <Label className="text-[11px]">{f.label} {f.required ? '*' : ''}</Label>
                      <select
                        className="w-full h-8 rounded border px-1.5 text-xs bg-white"
                        value={excelMapping[f.key] || ''}
                        onChange={e => setExcelMapping(m => ({ ...m, [f.key]: e.target.value }))}
                      >
                        <option value="">— Eşleştirilmedi —</option>
                        {excelHeaders.map(h => <option key={h} value={h}>{h}</option>)}
                      </select>
                    </div>
                  ))}
                </div>
                <div className="flex gap-2">
                  <Button variant="outline" onClick={handleExcelPreview}>Önizleme & Doğrula</Button>
                  <Button onClick={handleExcelImport} disabled={!excelPreview || excelPreview.totals.gecerli === 0}>
                    Geçerli {excelPreview?.totals?.gecerli || 0} Kaydı İçeri Aktar
                  </Button>
                </div>
              </>
            )}

            {excelPreview && (
              <div className="space-y-3">
                <div className="grid grid-cols-2 md:grid-cols-5 gap-2 text-xs">
                  <div className="p-2 rounded bg-emerald-50 text-emerald-700 font-semibold">Geçerli: {excelPreview.totals.gecerli}</div>
                  <div className="p-2 rounded bg-red-50 text-red-700 font-semibold">Hatalı: {excelPreview.totals.hatali}</div>
                  <div className="p-2 rounded bg-amber-50 text-amber-700 font-semibold">Atlanan (Mükerrer): {excelPreview.totals.atlanan}</div>
                  <div className="p-2 rounded bg-slate-100">Toplam Bedel: {fmtTL(excelPreview.totals.toplamBedel)}</div>
                  <div className="p-2 rounded bg-indigo-50 text-indigo-700">Birikmiş Devir: {fmtTL(excelPreview.totals.toplamOncekiAmortisman)}</div>
                </div>
                <div className="max-h-64 overflow-auto border rounded">
                  <Table>
                    <TableHeader><TableRow><TableHead>#</TableHead><TableHead>Kod</TableHead><TableHead>Ad</TableHead><TableHead className="text-right">Bedel</TableHead><TableHead className="text-right">Devir Amortisman</TableHead><TableHead>Durum</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {excelPreview.preview.map((p: any) => (
                        <TableRow key={p.rowIndex}>
                          <TableCell className="text-xs">{p.rowIndex}</TableCell>
                          <TableCell className="text-xs font-mono">{p.normalized.demirbas_kodu}</TableCell>
                          <TableCell className="text-xs">{p.normalized.demirbas_adi}</TableCell>
                          <TableCell className="text-right text-xs">{fmtTL(p.normalized.amortismana_tabi_deger)}</TableCell>
                          <TableCell className="text-right text-xs">{fmtTL(p.normalized.onceki_birikmis_amortisman)}</TableCell>
                          <TableCell className="text-xs">
                            {p.errors.length > 0 ? <span className="text-red-600 flex items-center gap-1"><XCircle className="w-3 h-3" /> {p.errors.join(', ')}</span>
                              : p.skipped ? <span className="text-amber-600 flex items-center gap-1"><AlertTriangle className="w-3 h-3" /> Mükerrer</span>
                              : <span className="text-emerald-600 flex items-center gap-1"><CheckCircle2 className="w-3 h-3" /> Geçerli</span>}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            )}

            {excelResult && (
              <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-sm">
                <strong>Aktarım Raporu:</strong> {excelResult.basariliSayisi} başarılı, {excelResult.atlananSayisi} atlandı, {excelResult.hataliSayisi} hatalı.
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* TAB 5: AMORTİSMAN HESAPLAMA & MUHASEBE FİŞİ */}
      {activeTab === 'amortisman' && (
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Dönem Amortisman Hesaplama Motoru</CardTitle>
              <CardDescription>Önce önizleyin, kontrol ettikten sonra kaydedin ve muhasebe fişi oluşturun.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-end gap-3">
                <div><Label>Dönem Yılı</Label><Input type="number" className="w-28" value={calcYear} onChange={e => setCalcYear(e.target.value)} /></div>
                <div>
                  <Label>Ay (Yıllık için boş)</Label>
                  <select className="h-9 rounded-md border px-2 text-sm" value={calcMonth} onChange={e => setCalcMonth(e.target.value)}>
                    <option value="">Yıllık</option>
                    {Array.from({ length: 12 }, (_, i) => <option key={i + 1} value={String(i + 1)}>{i + 1}. Ay</option>)}
                  </select>
                </div>
                <div>
                  <Label>Raporlama</Label>
                  <select className="h-9 rounded-md border px-2 text-sm" value={calcType} onChange={e => setCalcType(e.target.value as any)}>
                    <option value="vergi">Vergisel (VUK)</option>
                    <option value="finansal">Finansal Raporlama</option>
                  </select>
                </div>
                <Button variant="outline" onClick={() => handleCalcPreview(false)}>Önizle</Button>
                <Button onClick={() => handleCalcPreview(true)}>Hesapla ve Kaydet</Button>
                <Button variant="secondary" onClick={handleVoucherPreview}>Muhasebe Fişi Önizle</Button>
              </div>

              {calcPreview && (
                <div className="space-y-2">
                  <div className="text-sm font-medium">
                    Toplam Amortisman: <span className="text-indigo-700">{fmtTL(calcPreview.toplamAmortisman)}</span> ·
                    KKEG: <span className="text-amber-700">{fmtTL(calcPreview.toplamKkeg)}</span> ·
                    Hesaplanan: {calcPreview.hesaplananAdet} · Atlanan: {calcPreview.atlananAdet}
                  </div>
                  <div className="max-h-72 overflow-auto border rounded">
                    <Table>
                      <TableHeader><TableRow><TableHead>Kod</TableHead><TableHead>Ad</TableHead><TableHead>Yöntem</TableHead><TableHead className="text-right">Tutar</TableHead><TableHead className="text-right">Yeni Birikmiş</TableHead><TableHead className="text-right">Net Değer</TableHead><TableHead>Not</TableHead></TableRow></TableHeader>
                      <TableBody>
                        {calcPreview.data.map((r: any) => (
                          <TableRow key={r.demirbas_id} className={r.atlandi ? 'opacity-60' : ''}>
                            <TableCell className="text-xs font-mono">{r.demirbas_kodu}</TableCell>
                            <TableCell className="text-xs">{r.demirbas_adi}</TableCell>
                            <TableCell className="text-xs">{r.yontem}</TableCell>
                            <TableCell className="text-right text-xs font-semibold">{fmtTL(r.tutar)}</TableCell>
                            <TableCell className="text-right text-xs">{fmtTL(r.yeniBirikmis)}</TableCell>
                            <TableCell className="text-right text-xs">{fmtTL(r.kalanNetDeger)}</TableCell>
                            <TableCell className="text-[11px] text-slate-500">{r.skippedReason || r.aciklama}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}

              {voucherPreview && (
                <div className="p-3 rounded-lg border bg-indigo-50/40 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-sm">Muhasebe Fişi Önizlemesi ({calcYear}) — Borç: {fmtTL(voucherPreview.toplamBorc)} / Alacak: {fmtTL(voucherPreview.toplamAlacak)}</span>
                    <Button size="sm" disabled={!voucherPreview.dengeli || voucherPreview.satirlar.length === 0} onClick={handleVoucherCreate}>Taslak Fiş Oluştur</Button>
                  </div>
                  <Table>
                    <TableHeader><TableRow><TableHead>Hesap Kodu</TableHead><TableHead>Açıklama</TableHead><TableHead className="text-right">Borç</TableHead><TableHead className="text-right">Alacak</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {voucherPreview.satirlar.map((s: any, i: number) => (
                        <TableRow key={i}>
                          <TableCell className="font-mono text-xs">{s.hesapKodu}</TableCell>
                          <TableCell className="text-xs">{s.aciklama}</TableCell>
                          <TableCell className="text-right text-xs">{fmtTL(s.borc)}</TableCell>
                          <TableCell className="text-right text-xs">{fmtTL(s.alacak)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="text-base">Oluşturulan Muhasebe Fişleri</CardTitle></CardHeader>
            <CardContent>
              <Table>
                <TableHeader><TableRow><TableHead>Fiş No</TableHead><TableHead>Tarih</TableHead><TableHead>Tip</TableHead><TableHead className="text-right">Borç</TableHead><TableHead className="text-right">Alacak</TableHead><TableHead>Durum</TableHead><TableHead className="text-right">İşlem</TableHead></TableRow></TableHeader>
                <TableBody>
                  {fisler.length === 0 ? <TableRow><TableCell colSpan={7} className="text-center text-slate-400 py-6">Henüz fiş yok.</TableCell></TableRow>
                    : fisler.map(f => (
                      <TableRow key={f.id}>
                        <TableCell className="font-mono text-xs">{f.fis_no}</TableCell>
                        <TableCell className="text-xs">{f.fis_tarihi}</TableCell>
                        <TableCell className="text-xs">{f.fis_tipi}</TableCell>
                        <TableCell className="text-right text-xs">{fmtTL(f.toplam_borc)}</TableCell>
                        <TableCell className="text-right text-xs">{fmtTL(f.toplam_alacak)}</TableCell>
                        <TableCell><Badge variant={f.durum === 'onaylandi' ? 'default' : f.durum === 'iptal' ? 'destructive' : 'secondary'}>{f.durum}</Badge></TableCell>
                        <TableCell className="text-right space-x-1">
                          {f.durum === 'taslak' && <Button size="sm" variant="outline" onClick={async () => { await demirbasApi.fisOnayla(f.id); toast.success('Fiş onaylandı'); loadAll(); }}>Onayla</Button>}
                          {f.durum !== 'iptal' && <Button size="sm" variant="ghost" className="text-red-600" onClick={async () => { await demirbasApi.fisIptal(f.id); toast.success('Fiş iptal edildi'); loadAll(); }}>İptal</Button>}
                        </TableCell>
                      </TableRow>
                    ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </div>
      )}

      {/* TAB 6: RAPORLAR */}
      {activeTab === 'raporlar' && (
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
            <div className="flex flex-wrap items-center gap-2">
              <select className="h-9 rounded-md border px-2 text-sm" value={reportType} onChange={e => { setReportType(e.target.value); loadReport(e.target.value, Number(reportYear) || undefined); }}>
                <option value="liste">Demirbaş Listesi</option>
                <option value="demirbas-amortisman">Demirbaş Bazında Amortisman</option>
                <option value="yillik">Yıllık Amortisman Listesi</option>
                <option value="aylik">Aylık Amortisman Listesi</option>
                <option value="birikmis">Birikmiş Amortisman Raporu</option>
                <option value="net-deger">Kalan Net Defter Değeri</option>
                <option value="grup">Demirbaş Grupları Bazında</option>
                <option value="devir">Geçmiş Dönem Devir Raporu</option>
                <option value="elden-cikarilan">Satılan ve Hurdaya Ayrılanlar</option>
              </select>
              <Input type="number" className="w-24 h-9" value={reportYear} onChange={e => setReportYear(e.target.value)} />
              <Button size="sm" variant="outline" onClick={() => loadReport(reportType, Number(reportYear) || undefined)}>Getir</Button>
            </div>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={exportReportExcel} className="gap-1.5"><FileSpreadsheet className="w-4 h-4" /> Excel</Button>
              <Button size="sm" variant="outline" onClick={exportReportPdf} className="gap-1.5"><Download className="w-4 h-4" /> PDF</Button>
            </div>
          </CardHeader>
          <CardContent>
            {reportData.length === 0 ? <div className="text-center text-slate-400 py-8">Bu rapor için kayıt bulunamadı.</div> : (
              <div className="overflow-x-auto max-h-96 border rounded">
                <Table>
                  <TableHeader>
                    <TableRow>{Object.keys(reportData[0]).slice(0, 9).map(k => <TableHead key={k} className="text-xs">{k}</TableHead>)}</TableRow>
                  </TableHeader>
                  <TableBody>
                    {reportData.map((r, i) => (
                      <TableRow key={i}>{Object.keys(reportData[0]).slice(0, 9).map(k => <TableCell key={k} className="text-xs">{String(r[k] ?? '')}</TableCell>)}</TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* TAB 7: SATIŞ / HURDAYA AYIRMA */}
      {activeTab === 'satis-hurda' && (
        <Card>
          <CardHeader><CardTitle className="text-base">Demirbaş Satışı veya Hurdaya Ayırma</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div className="md:col-span-2">
                <Label>Aktif Demirbaş</Label>
                <select className="w-full h-9 rounded-md border px-2 text-sm" value={dispAssetId} onChange={e => setDispAssetId(e.target.value)}>
                  <option value="">Seçiniz...</option>
                  {demirbaslar.filter(a => a.durum === 'aktif').map(a => (
                    <option key={a.id} value={a.id}>{a.demirbas_kodu} — {a.demirbas_adi} (Net: {fmtTL(a.kalan_net_deger)})</option>
                  ))}
                </select>
              </div>
              <div>
                <Label>İşlem Tipi</Label>
                <select className="w-full h-9 rounded-md border px-2 text-sm" value={dispType} onChange={e => setDispType(e.target.value as any)}>
                  <option value="satis">Satış</option>
                  <option value="hurda">Hurdaya Ayırma</option>
                  <option value="kullanim_disi">Kullanım Dışı</option>
                </select>
              </div>
              <div><Label>Tarih</Label><Input type="date" value={dispDate} onChange={e => setDispDate(e.target.value)} /></div>
              {dispType === 'satis' && (
                <div><Label>Satış Bedeli (TL)</Label><Input type="number" step="0.01" value={dispPrice} onChange={e => setDispPrice(e.target.value)} /></div>
              )}
              <div className="md:col-span-3"><Label>Açıklama</Label><Input value={dispNote} onChange={e => setDispNote(e.target.value)} /></div>
            </div>
            {selectedDispAsset && (
              <div className="p-3 rounded-lg bg-slate-50 border text-sm flex flex-wrap gap-6">
                <span>Alış/Tabi Değer: <strong>{fmtTL(selectedDispAsset.amortismana_tabi_deger)}</strong></span>
                <span>Birikmiş: <strong>{fmtTL(selectedDispAsset.toplam_birikmis_amortisman)}</strong></span>
                <span>Net Defter Değeri: <strong>{fmtTL(dispNet)}</strong></span>
                <span className={dispGainLoss >= 0 ? 'text-emerald-700' : 'text-red-700'}>
                  Tahmini {dispGainLoss >= 0 ? 'Kâr' : 'Zarar'}: <strong>{fmtTL(dispGainLoss)}</strong>
                </span>
              </div>
            )}
            <Button onClick={handleDisposal} disabled={!dispAssetId} className="gap-2">
              <Trash2 className="w-4 h-4" /> İşlemi Kaydet ve Taslak Fiş Hazırla
            </Button>
          </CardContent>
        </Card>
      )}

      {/* TAB 8: HESAP PLANI EŞLEŞTİRME */}
      {activeTab === 'hesap-plani' && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Demirbaş Grupları ve Muhasebe Hesap Planı Eşleştirmesi</CardTitle>
            <CardDescription>Faydalı ömür, oran ve yürürlük tarihi grup bazında yönetilir (sabit kodlanmaz).</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Grup</TableHead>
                    <TableHead>Ömür / Oran</TableHead>
                    <TableHead>Aktif (25x)</TableHead>
                    <TableHead>Gider (7xx)</TableHead>
                    <TableHead>Birikmiş (257/268)</TableHead>
                    <TableHead>Kâr / Zarar</TableHead>
                    <TableHead>Mevzuat Kaynağı</TableHead>
                    <TableHead className="text-right">Kaydet</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {gruplar.map((g, idx) => (
                    <TableRow key={g.id}>
                      <TableCell className="text-xs font-medium">{g.ad}</TableCell>
                      <TableCell className="text-xs">{g.faydali_omur}y / %{g.amortisman_orani}</TableCell>
                      <TableCell><Input className="h-7 w-24 text-xs font-mono" value={g.aktif_hesap_kodu} onChange={e => { const copy = [...gruplar]; copy[idx] = { ...g, aktif_hesap_kodu: e.target.value }; setGruplar(copy); }} /></TableCell>
                      <TableCell><Input className="h-7 w-24 text-xs font-mono" value={g.gider_hesap_kodu} onChange={e => { const copy = [...gruplar]; copy[idx] = { ...g, gider_hesap_kodu: e.target.value }; setGruplar(copy); }} /></TableCell>
                      <TableCell><Input className="h-7 w-24 text-xs font-mono" value={g.birikmis_hesap_kodu} onChange={e => { const copy = [...gruplar]; copy[idx] = { ...g, birikmis_hesap_kodu: e.target.value }; setGruplar(copy); }} /></TableCell>
                      <TableCell className="text-xs font-mono">{g.satis_kar_hesap_kodu} / {g.satis_zarar_hesap_kodu}</TableCell>
                      <TableCell className="text-[10px] text-slate-500 max-w-[180px] truncate" title={g.kaynak_mevzuat || ''}>{g.kaynak_mevzuat || '-'}</TableCell>
                      <TableCell className="text-right">
                        <Button size="sm" variant="outline" onClick={async () => { await demirbasApi.updateGrup(g.id, g); toast.success('Hesap eşleştirmesi güncellendi.'); }}>
                          Kaydet
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      )}

      {/* DEMİRBAŞ KARTI DETAY MODALI */}
      <Dialog open={Boolean(detailAsset)} onOpenChange={open => !open && setDetailAsset(null)}>
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{detailAsset?.demirbas_kodu} — {detailAsset?.demirbas_adi}</DialogTitle>
            <DialogDescription>Grup: {detailAsset?.grup_adi || '-'} · Durum: {detailAsset?.durum}</DialogDescription>
          </DialogHeader>
          {detailAsset && (
            <div className="space-y-4 text-sm">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2 bg-slate-50 p-3 rounded-lg text-xs">
                <div><span className="text-slate-500">Alış Tarihi</span><div className="font-semibold">{detailAsset.alis_tarihi}</div></div>
                <div><span className="text-slate-500">Aktife Giriş</span><div className="font-semibold">{detailAsset.aktife_giris_tarihi}</div></div>
                <div><span className="text-slate-500">Amortismana Tabi</span><div className="font-semibold">{fmtTL(detailAsset.amortismana_tabi_deger)}</div></div>
                <div><span className="text-slate-500">Net Defter Değeri</span><div className="font-semibold text-indigo-700">{fmtTL(detailAsset.kalan_net_deger)}</div></div>
                <div><span className="text-slate-500">Önceki Devir</span><div className="font-semibold">{fmtTL(detailAsset.onceki_birikmis_amortisman)}</div></div>
                <div><span className="text-slate-500">Sistem Amortisman</span><div className="font-semibold">{fmtTL(detailAsset.sistem_birikmis_amortisman)}</div></div>
                <div><span className="text-slate-500">Toplam Birikmiş</span><div className="font-semibold text-amber-700">{fmtTL(detailAsset.toplam_birikmis_amortisman)}</div></div>
                <div><span className="text-slate-500">Kaynak Fatura</span><div className="font-semibold">{detailAsset.fatura_no || detailAsset.kaynak_tipi}</div></div>
              </div>

              <div>
                <h4 className="font-semibold text-xs uppercase text-slate-500 mb-1">Amortisman Geçmişi</h4>
                <Table>
                  <TableHeader><TableRow><TableHead>Yıl</TableHead><TableHead>Kaynak</TableHead><TableHead className="text-right">Tutar</TableHead><TableHead className="text-right">Birikmiş</TableHead><TableHead className="text-right">Net</TableHead><TableHead>Açıklama</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {(detailAsset.amortismanGecmisi || []).length === 0 ? (
                      <TableRow><TableCell colSpan={6} className="text-center text-slate-400 text-xs py-4">Kayıt yok.</TableCell></TableRow>
                    ) : detailAsset.amortismanGecmisi.map((k: any) => (
                      <TableRow key={k.id}>
                        <TableCell className="text-xs">{k.donem_yil}{k.donem_ay ? `-${String(k.donem_ay).padStart(2, '0')}` : ''}</TableCell>
                        <TableCell className="text-xs"><Badge variant={k.kaynak === 'onceki_devir' ? 'outline' : 'secondary'}>{k.kaynak === 'onceki_devir' ? 'Devir' : 'Sistem'}</Badge></TableCell>
                        <TableCell className="text-right text-xs font-semibold">{fmtTL(k.tutar)}</TableCell>
                        <TableCell className="text-right text-xs">{fmtTL(k.yeni_birikmis)}</TableCell>
                        <TableCell className="text-right text-xs">{fmtTL(k.kalan_net_deger)}</TableCell>
                        <TableCell className="text-[11px] text-slate-500">{k.aciklama}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              <div className="border-t pt-3 flex flex-wrap items-end gap-2">
                <div><Label className="text-xs">Geçmiş Yıl</Label><Input type="number" className="w-24 h-8 text-xs" value={newDokumYear} onChange={e => setNewDokumYear(e.target.value)} /></div>
                <div><Label className="text-xs">Tutar (TL)</Label><Input type="number" step="0.01" className="w-32 h-8 text-xs" value={newDokumAmount} onChange={e => setNewDokumAmount(e.target.value)} /></div>
                <Button size="sm" variant="outline" onClick={handleAddPriorYear}>Geçmiş Dönem Döküm Ekle</Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {loading && <div className="fixed bottom-4 right-4 bg-white shadow border rounded-full px-3 py-1.5 flex items-center gap-2 text-xs"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Yükleniyor...</div>}
    </div>
  );
}
