import { useState, useEffect } from 'react';
import { RotateCcw, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { apiFetch } from '@/lib/api';

interface Props {
  open: boolean;
  onClose: () => void;
  tip: 'satis' | 'alis';
  fatura: { id: string; faturaNo?: string; tutar: number; unvan?: string } | null;
  onSuccess: () => void;
}

const fmtTL = (v: number) =>
  new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY' }).format(Number(v) || 0);

export function FaturaIadeModal({ open, onClose, tip, fatura, onSuccess }: Props) {
  const [iadeTarihi, setIadeTarihi] = useState(() => new Date().toISOString().slice(0, 10));
  const [faturaNo, setFaturaNo] = useState('');
  const [kismiTutar, setKismiTutar] = useState('');
  const [aciklama, setAciklama] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open && fatura) {
      setIadeTarihi(new Date().toISOString().slice(0, 10));
      setFaturaNo(`IADE-${fatura.faturaNo || fatura.id.slice(0, 6)}`);
      setKismiTutar('');
      setAciklama('');
    }
  }, [open, fatura]);

  const handleSubmit = async () => {
    if (!fatura) return;
    setSaving(true);
    try {
      const endpoint = tip === 'satis'
        ? `/api/satis-faturalari/${fatura.id}/iade-olustur`
        : `/api/alis-faturalari/${fatura.id}/iade-olustur`;
      const res = await apiFetch(endpoint, {
        method: 'POST',
        body: JSON.stringify({
          iadeTarihi,
          faturaNo: faturaNo.trim() || undefined,
          kismiTutar: kismiTutar ? Number(kismiTutar) : undefined,
          aciklama: aciklama.trim() || undefined
        })
      });
      if (res?.success) {
        toast.success(res.message || 'İade faturası oluşturuldu.');
        onSuccess();
        onClose();
      } else {
        toast.error(res?.message || 'İade faturası oluşturulamadı.');
      }
    } catch (err: any) {
      toast.error(err?.message || 'İade işlemi başarısız.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={o => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RotateCcw className="w-5 h-5 text-amber-600" />
            {tip === 'satis' ? 'Satış Faturası İade Oluştur' : 'Alış Faturası İade Oluştur'}
          </DialogTitle>
          <DialogDescription>
            {fatura ? `${fatura.faturaNo || fatura.id} — ${fatura.unvan || ''} (${fmtTL(fatura.tutar)})` : ''}
            <br />
            Cari bakiye otomatik ters kayıtla düzeltilir ve bağlı stok hareketi varsa geri alınır.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-2">
          <div>
            <Label>İade Tarihi</Label>
            <Input type="date" value={iadeTarihi} onChange={e => setIadeTarihi(e.target.value)} />
          </div>
          <div>
            <Label>İade Fatura No</Label>
            <Input value={faturaNo} onChange={e => setFaturaNo(e.target.value)} />
          </div>
          <div>
            <Label>Kısmi İade Tutarı (Tam iade için boş bırakın)</Label>
            <Input
              type="number"
              step="0.01"
              value={kismiTutar}
              onChange={e => setKismiTutar(e.target.value)}
              placeholder={fatura ? `Tamamı: ${fatura.tutar.toFixed(2)}` : ''}
            />
          </div>
          <div>
            <Label>Açıklama</Label>
            <Input value={aciklama} onChange={e => setAciklama(e.target.value)} placeholder="İade nedeni (opsiyonel)" />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>Vazgeç</Button>
          <Button onClick={handleSubmit} disabled={saving} className="bg-amber-600 hover:bg-amber-700 gap-2">
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
            İade Faturasını Oluştur
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
