import { useState, useMemo } from 'react';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { useApp } from '@/context/AppContext';
import { Plus, Trash2, Edit, Users, MapPin, Phone, Mail, FileText, Clock } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { CariExcelAktarDrawer } from './CariExcelAktarDrawer';
import { CariYaslandirmaModal } from '@/components/CariYaslandirmaModal';
import { FilterBar } from '@/components/FilterBar';
import type { FilterValues } from '@/components/FilterBar';
import type { CariBakiyeOzet } from '@/types';

const ZERO_BAKIYE: CariBakiyeOzet = {
  toplamBorc: 0,
  toplamAlacak: 0,
  tahsilEdilen: 0,
  odenen: 0,
  guncelBakiye: 0,
  bakiyeDurumu: 'kapali',
};

export function CariListe() {
  const { cariler, cariHareketler, deleteCari, openCariDrawer, openCariEkstreDrawer, fetchCariler } = useApp();
  const [cariToDelete, setCariToDelete] = useState<string | null>(null);
  const [isExcelDrawerOpen, setIsExcelDrawerOpen] = useState(false);
  const [isAgingOpen, setIsAgingOpen] = useState(false);
  const [filterValues, setFilterValues] = useState<FilterValues>({
    search: '',
    startDate: '',
    endDate: '',
    minAmount: '',
    maxAmount: '',
    status: 'all',
  });

  // Tek geçişte O(H) tüm cari bakiyelerini hesapla (O(C * H) tablo yavaşlığını ortadan kaldırır)
  const bakiyeByCariId = useMemo(() => {
    const acc = new Map<string, { borc: number; alacak: number; tahsil: number; odenen: number }>();
    for (const h of cariHareketler) {
      if (!h.cariId) continue;
      let rec = acc.get(h.cariId);
      if (!rec) {
        rec = { borc: 0, alacak: 0, tahsil: 0, odenen: 0 };
        acc.set(h.cariId, rec);
      }
      const val = Math.abs(Number(h.tutar) || 0);
      if (h.islemTuru === 'satis_faturasi' || h.islemTuru === 'alis_iade') {
        rec.borc += val;
      } else if (h.islemTuru === 'alis_faturasi' || h.islemTuru === 'satis_iade') {
        rec.alacak += val;
      } else if (['tahsilat', 'cek_senet_alinan', 'diger_gelir'].includes(h.islemTuru)) {
        rec.tahsil += val;
      } else if ([
        'odeme', 'cek_senet_verilen', 'genel_gider', 'banka_masrafi', 'vergi_kdv',
        'vergi_muhtasar', 'vergi_gecici', 'vergi_damga', 'maas_odemesi', 'kira_odemesi',
        'ssk_odemesi', 'kredi_karti_odemesi'
      ].includes(h.islemTuru)) {
        rec.odenen += val;
      } else if (h.islemTuru === 'transfer') {
        if (h.aciklama && h.aciklama.toUpperCase().includes('GELEN')) rec.tahsil += val;
        else rec.odenen += val;
      }
    }

    const out = new Map<string, CariBakiyeOzet>();
    for (const [cId, r] of acc.entries()) {
      const net = (r.borc - r.tahsil) - (r.alacak - r.odenen);
      const bakiyeDurumu: 'borclu' | 'alacakli' | 'kapali' = net > 0.004 ? 'borclu' : net < -0.004 ? 'alacakli' : 'kapali';
      out.set(cId, {
        toplamBorc: r.borc,
        toplamAlacak: r.alacak,
        tahsilEdilen: r.tahsil,
        odenen: r.odenen,
        guncelBakiye: bakiyeDurumu === 'kapali' ? 0 : Math.abs(net),
        bakiyeDurumu,
      });
    }
    return out;
  }, [cariHareketler]);

  const filteredCariler = useMemo(() => {
    const searchLower = filterValues.search.toLowerCase();
    const minVal = filterValues.minAmount ? parseFloat(filterValues.minAmount) : null;
    const maxVal = filterValues.maxAmount ? parseFloat(filterValues.maxAmount) : null;

    return cariler.filter((cari) => {
      const matchesSearch =
        String(cari.unvan || '').toLowerCase().includes(searchLower) ||
        String(cari.vknTckn || '').toLowerCase().includes(searchLower) ||
        String(cari.adres || '').toLowerCase().includes(searchLower);

      const matchesType = filterValues.status === 'all' || cari.tip === filterValues.status;

      const matchesDate = (!filterValues.startDate || (cari.olusturmaTarihi && cari.olusturmaTarihi >= filterValues.startDate)) &&
        (!filterValues.endDate || (cari.olusturmaTarihi && cari.olusturmaTarihi <= filterValues.endDate));

      const bakiye = bakiyeByCariId.get(cari.id)?.guncelBakiye || 0;
      const matchesMin = minVal === null || isNaN(minVal) || bakiye >= minVal;
      const matchesMax = maxVal === null || isNaN(maxVal) || bakiye <= maxVal;

      return matchesSearch && matchesType && matchesDate && matchesMin && matchesMax;
    });
  }, [cariler, filterValues, bakiyeByCariId]);

  const handleDelete = (id: string) => {
    deleteCari(id);
    setCariToDelete(null);
    toast.success('Cari kart silindi');
  };

  const getTipBadgeColor = (tip: string) => {
    if (tip === 'musteri') return 'bg-blue-100 text-blue-700';
    if (tip === 'tedarikci') return 'bg-orange-100 text-orange-700';
    return 'bg-purple-100 text-purple-700';
  };

  const getTipLabel = (tip: string) => {
    if (tip === 'musteri') return 'Müşteri';
    if (tip === 'tedarikci') return 'Tedarikçi';
    return 'Müşteri & Tedarikçi';
  };

  return (
    <div className="space-y-4">
      {/* Üst Kart / Başlık */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-2">
          <div className="space-y-1">
            <CardTitle className="text-xl font-bold flex items-center gap-2">
              <Users className="w-5 h-5 text-primary" />
              Cari Hesap Yönetimi
            </CardTitle>
            <p className="text-sm text-slate-500">
              Müşteri ve tedarikçilerinizi tek bir yerden yönetin, bakiye ve fatura geçmişlerini takip edin.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              onClick={() => setIsAgingOpen(true)}
              className="border-indigo-600/30 text-indigo-700 hover:bg-indigo-50 gap-1.5"
            >
              <Clock className="w-4 h-4" />
              Yaşlandırma Raporu
            </Button>
            <Button
              variant="outline"
              onClick={() => setIsExcelDrawerOpen(true)}
              className="border-emerald-600/30 text-emerald-700 hover:bg-emerald-50"
            >
              Excel'den İçe Aktar
            </Button>
            <Button onClick={() => openCariDrawer()} className="bg-primary hover:bg-primary/90">
              <Plus className="w-4 h-4 mr-2" />
              Yeni Cari Ekle
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          <FilterBar
            onFilterChange={setFilterValues}
            showStatus={true}
            statusOptions={[
              { value: 'all', label: 'Tüm Tipler' },
              { value: 'musteri', label: 'Sadece Müşteriler' },
              { value: 'tedarikci', label: 'Sadece Tedarikçiler' },
              { value: 'ikisi', label: 'Müşteri & Tedarikçi' },
            ]}
            searchPlaceholder="Ünvan, Vergi No veya Adres ile ara..."
          />
        </CardContent>
      </Card>

      {/* Cari Tablosu */}
      <Card>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-slate-50/50">
                  <TableHead className="font-semibold">Ünvan / Ad Soyad</TableHead>
                  <TableHead className="font-semibold">VKN / TCKN</TableHead>
                  <TableHead className="font-semibold">Tip</TableHead>
                  <TableHead className="font-semibold">İletişim</TableHead>
                  <TableHead className="font-semibold">Bakiye</TableHead>
                  <TableHead className="text-right font-semibold">İşlemler</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredCariler.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center py-8 text-slate-500">
                      {filterValues.search || filterValues.status !== 'all'
                        ? 'Arama kriterlerine uygun cari kart bulunamadı.'
                        : 'Henüz kayıtlı cari kart bulunmuyor. Yeni Cari Ekle butonunu kullanarak başlayabilirsiniz.'}
                    </TableCell>
                  </TableRow>
                ) : (
                  filteredCariler.map((cari) => (
                    <TableRow key={cari.id} className="hover:bg-slate-50/50 transition-colors">
                      <TableCell className="font-medium text-slate-900">
                        <div className="flex flex-col">
                          <span className="font-semibold">{cari.unvan}</span>
                          {cari.adres && (
                            <span className="text-xs text-slate-400 flex items-center gap-1 mt-0.5 max-w-xs truncate">
                              <MapPin className="w-3 h-3" />
                              {cari.adres}
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-slate-600 font-mono text-sm">
                        {cari.vknTckn}
                        {cari.vergiDairesi && (
                          <div className="text-[11px] text-slate-400 font-sans">
                            {cari.vergiDairesi} V.D.
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary" className={cn("font-medium", getTipBadgeColor(cari.tip))}>
                          {getTipLabel(cari.tip)}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <div className="space-y-1">
                          {cari.telefon && (
                            <div className="flex items-center gap-1.5 text-xs text-slate-600">
                              <Phone className="w-3.5 h-3.5 text-slate-400" />
                              {cari.telefon}
                            </div>
                          )}
                          {cari.eposta && (
                            <div className="flex items-center gap-1.5 text-xs text-slate-600">
                              <Mail className="w-3.5 h-3.5 text-slate-400" />
                              {cari.eposta}
                            </div>
                          )}
                          {!cari.telefon && !cari.eposta && (
                            <span className="text-xs text-slate-400">-</span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-slate-500 text-sm font-medium">
                        {(() => {
                          const bakiyeOzeti = bakiyeByCariId.get(cari.id) || ZERO_BAKIYE;
                          const { bakiyeDurumu, guncelBakiye } = bakiyeOzeti;
                          if (guncelBakiye === 0) return <span className="text-slate-400 font-semibold tracking-wide">0,00 ₺</span>;
                          return (
                            <div className={cn("font-bold tracking-wide", bakiyeDurumu === 'borclu' ? 'text-indigo-600' : 'text-orange-600')}>
                              {bakiyeDurumu === 'borclu' ? '+ ' : '- '}
                              {(() => {
                                const safeVal = isNaN(guncelBakiye) || guncelBakiye === null || guncelBakiye === undefined ? 0 : guncelBakiye;
                                return new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY' }).format(safeVal);
                              })()}
                            </div>
                          );
                        })()}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => openCariEkstreDrawer(cari.id)}
                            className="bg-indigo-50/50 text-indigo-700 hover:text-indigo-800 hover:bg-indigo-100 font-semibold mr-2"
                            title="Hesap Ekstresi"
                          >
                            <FileText className="w-4 h-4 mr-2" />
                            Ekstre
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => openCariDrawer(cari.id)}
                            className="text-slate-400 hover:text-blue-600 hover:bg-blue-50"
                            title="Düzenle"
                          >
                            <Edit className="w-4 h-4" />
                          </Button>

                          <AlertDialog open={cariToDelete === cari.id} onOpenChange={(open) => !open && setCariToDelete(null)}>
                            <AlertDialogTrigger asChild>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setCariToDelete(cari.id)}
                                className="text-slate-400 hover:text-red-600 hover:bg-red-50"
                              >
                                <Trash2 className="w-4 h-4" />
                              </Button>
                            </AlertDialogTrigger>
                            <AlertDialogContent>
                              <AlertDialogHeader>
                                <AlertDialogTitle>Cari Kartı Sil</AlertDialogTitle>
                                <AlertDialogDescription>
                                  <strong className="text-slate-900">{cari.unvan}</strong> adlı cariyi silmek istediğinize emin misiniz? Bu işlem geri alınamaz.
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogCancel>İptal</AlertDialogCancel>
                                <AlertDialogAction
                                  onClick={() => handleDelete(cari.id)}
                                  className="bg-red-600 hover:bg-red-700"
                                >
                                  Sil
                                </AlertDialogAction>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <CariExcelAktarDrawer
        isOpen={isExcelDrawerOpen}
        onClose={() => setIsExcelDrawerOpen(false)}
        onSuccess={() => fetchCariler()}
      />

      <CariYaslandirmaModal
        open={isAgingOpen}
        onClose={() => setIsAgingOpen(false)}
      />
    </div>
  );
}
