import { useEffect, useState } from 'react';
import * as XLSX from 'xlsx';
import { Clock, FileSpreadsheet, Loader2, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { apiFetch } from '@/lib/api';

interface Props {
  open: boolean;
  onClose: () => void;
}

const fmtTL = (v: number) =>
  new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY' }).format(Number(v) || 0);

export function CariYaslandirmaModal({ open, onClose }: Props) {
  const [tip, setTip] = useState<'all' | 'alacak' | 'borc'>('all');
  const [tarih, setTarih] = useState(() => new Date().toISOString().slice(0, 10));
  const [loading, setLoading] = useState(false);
  const [ozet, setOzet] = useState({ guncel: 0, gun0_30: 0, gun31_60: 0, gun61_90: 0, gun90Plus: 0, toplamAcik: 0, cariAdedi: 0 });
  const [rows, setRows] = useState<any[]>([]);

  const fetchAging = async () => {
    setLoading(true);
    try {
      const res = await apiFetch(`/api/cariler/yaslandirma?tip=${tip}&tarih=${tarih}`);
      if (res?.success) {
        setOzet(res.ozet);
        setRows(res.data || []);
      } else {
        toast.error(res?.message || 'Yaşlandırma raporu alınamadı.');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Yaşlandırma raporu hatası.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) fetchAging();
  }, [open, tip]);

  const exportExcel = () => {
    if (rows.length === 0) return toast.error('Dışa aktarılacak veri yok.');
    const sheetData = rows.map(r => ({
      'Cari Ünvan': r.unvan,
      'VKN/TCKN': r.vknTckn,
      'Tür': r.tur === 'alacak' ? 'Alacak (Satış)' : 'Borç (Alış)',
      'Vadesi Gelmemiş': r.guncel,
      '1-30 Gün': r.gun0_30,
      '31-60 Gün': r.gun31_60,
      '61-90 Gün': r.gun61_90,
      '90+ Gün': r.gun90Plus,
      'Toplam Açık': r.toplamAcik,
      'Açık Fatura Adedi': r.faturaAdedi,
      'En Eski Gecikme (Gün)': r.enEskiGecikme
    }));
    const ws = XLSX.utils.json_to_sheet(sheetData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Yaslandirma');
    XLSX.writeFile(wb, `cari_yaslandirma_${tarih}.xlsx`);
  };

  return (
    <Dialog open={open} onOpenChange={o => !o && onClose()}>
      <DialogContent className="max-w-5xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Clock className="w-5 h-5 text-indigo-600" />
            Cari Yaşlandırma Raporu (0-30 / 31-60 / 61-90 / 90+ Gün)
          </DialogTitle>
          <DialogDescription>
            Açık (ödenmemiş) satış ve alış faturalarının vade tarihine göre gecikme dağılımı.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <select
              className="h-9 rounded-md border px-2 text-sm bg-white"
              value={tip}
              onChange={e => setTip(e.target.value as any)}
            >
              <option value="all">Tümü (Alacak + Borç)</option>
              <option value="alacak">Sadece Alacak (Satış)</option>
              <option value="borc">Sadece Borç (Alış)</option>
            </select>
            <Input type="date" className="w-40 h-9" value={tarih} onChange={e => setTarih(e.target.value)} />
            <Button size="sm" variant="outline" onClick={fetchAging} disabled={loading} className="gap-1.5">
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
              Hesapla
            </Button>
          </div>
          <Button size="sm" variant="outline" onClick={exportExcel} className="gap-1.5 border-emerald-600/30 text-emerald-700 hover:bg-emerald-50">
            <FileSpreadsheet className="w-4 h-4" />
            Excel İndir
          </Button>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-6 gap-2 text-xs">
          <div className="p-2.5 rounded-lg bg-slate-50 border"><div className="text-slate-500">Vadesi Gelmemiş</div><div className="font-bold text-slate-800">{fmtTL(ozet.guncel)}</div></div>
          <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-100"><div className="text-emerald-700">1-30 Gün</div><div className="font-bold text-emerald-800">{fmtTL(ozet.gun0_30)}</div></div>
          <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-100"><div className="text-amber-700">31-60 Gün</div><div className="font-bold text-amber-800">{fmtTL(ozet.gun31_60)}</div></div>
          <div className="p-2.5 rounded-lg bg-orange-50 border border-orange-100"><div className="text-orange-700">61-90 Gün</div><div className="font-bold text-orange-800">{fmtTL(ozet.gun61_90)}</div></div>
          <div className="p-2.5 rounded-lg bg-red-50 border border-red-100"><div className="text-red-700">90+ Gün</div><div className="font-bold text-red-800">{fmtTL(ozet.gun90Plus)}</div></div>
          <div className="p-2.5 rounded-lg bg-indigo-50 border border-indigo-100"><div className="text-indigo-700">Toplam Açık</div><div className="font-bold text-indigo-800">{fmtTL(ozet.toplamAcik)}</div></div>
        </div>

        <div className="overflow-x-auto border rounded-lg">
          <Table>
            <TableHeader>
              <TableRow className="bg-slate-50">
                <TableHead>Cari</TableHead>
                <TableHead>Tür</TableHead>
                <TableHead className="text-right">Güncel</TableHead>
                <TableHead className="text-right">1-30</TableHead>
                <TableHead className="text-right">31-60</TableHead>
                <TableHead className="text-right">61-90</TableHead>
                <TableHead className="text-right">90+</TableHead>
                <TableHead className="text-right">Toplam</TableHead>
                <TableHead className="text-right">Max Gün</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 ? (
                <TableRow><TableCell colSpan={9} className="text-center text-slate-400 py-8">Açık fatura kaydı bulunamadı.</TableCell></TableRow>
              ) : rows.map(r => (
                <TableRow key={r.cariId}>
                  <TableCell>
                    <div className="font-medium text-xs">{r.unvan}</div>
                    <div className="text-[11px] text-slate-400 font-mono">{r.vknTckn || '-'} · {r.faturaAdedi} fatura</div>
                  </TableCell>
                  <TableCell>
                    <Badge variant={r.tur === 'alacak' ? 'default' : 'secondary'} className="text-[10px]">
                      {r.tur === 'alacak' ? 'Alacak' : 'Borç'}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right text-xs">{fmtTL(r.guncel)}</TableCell>
                  <TableCell className="text-right text-xs">{fmtTL(r.gun0_30)}</TableCell>
                  <TableCell className="text-right text-xs text-amber-700">{fmtTL(r.gun31_60)}</TableCell>
                  <TableCell className="text-right text-xs text-orange-700">{fmtTL(r.gun61_90)}</TableCell>
                  <TableCell className="text-right text-xs text-red-700 font-semibold">{fmtTL(r.gun90Plus)}</TableCell>
                  <TableCell className="text-right text-xs font-bold">{fmtTL(r.toplamAcik)}</TableCell>
                  <TableCell className="text-right text-xs">{r.enEskiGecikme > 0 ? `${r.enEskiGecikme} g` : '-'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </DialogContent>
    </Dialog>
  );
}
