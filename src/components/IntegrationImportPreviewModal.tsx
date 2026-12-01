import { useState, useEffect } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import { Button } from './ui/button';
import { Save, BrainCircuit, FileCheck } from 'lucide-react';
import { toast } from 'sonner';
import { useApp } from '../context/AppContext';

interface IntegrationImportPreviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  invoices: any[];
  importApiUrl: string;
  onSuccess: (importedCount: number) => void;
}

const CellDropdown = ({ value, options, onChange, placeholder }: { value: string; options: {value: string, label: string}[]; onChange: (v: string) => void, placeholder: string }) => {
  const [isEditing, setIsEditing] = useState(false);
  const [search, setSearch] = useState('');
  
  if (!isEditing) {
    const displayValue = options.find(o => o.value === value)?.label || value;
    return (
      <div 
        className={`text-sm p-2 border border-slate-200 hover:border-indigo-400 rounded-md cursor-pointer min-h-[36px] flex items-center bg-white ${!displayValue ? 'text-rose-500 font-medium bg-rose-50' : 'text-slate-700 line-clamp-1'}`}
        onClick={() => { setIsEditing(true); setSearch(value || ''); }}
        title={displayValue || placeholder}
      >
        {displayValue || placeholder}
      </div>
    );
  }

  const filtered = options.filter(o => o.label.toLowerCase().includes(search.toLowerCase()) || o.value.toLowerCase().includes(search.toLowerCase()));

  return (
    <div className="relative">
      <input 
        autoFocus
        className="flex h-9 w-full items-center justify-between rounded-md border border-indigo-500 bg-white px-3 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
        value={search}
        placeholder="Ara veya Kod Yaz..."
        onChange={e => setSearch(e.target.value)}
        onKeyDown={e => {
           if (e.key === 'Enter') {
             onChange(search);
             setIsEditing(false);
           }
        }}
        onBlur={() => setTimeout(() => {
           if (search !== value) onChange(search);
           setIsEditing(false);
        }, 150)}
      />
      <div className="absolute top-full left-0 w-full min-w-[250px] max-h-48 overflow-auto bg-white border border-slate-200 shadow-xl rounded-md z-50 mt-1 p-1">
        <div 
          className="text-sm p-2 hover:bg-slate-100 cursor-pointer text-slate-500 rounded"
          onClick={() => { onChange(''); setIsEditing(false); }}
        >
          {placeholder} (Temizle)
        </div>
        {filtered.length === 0 && search && (
           <div 
             className="text-sm p-2 hover:bg-indigo-50 cursor-pointer text-indigo-700 font-medium rounded truncate"
             onClick={() => { onChange(search); setIsEditing(false); }}
           >
             "{search}" olarak kullan (Yeni Kural)
           </div>
        )}
        {filtered.map(o => (
          <div 
            key={o.value} 
            className="text-sm p-2 hover:bg-indigo-50 cursor-pointer text-slate-700 rounded truncate"
            onClick={() => { onChange(o.value); setIsEditing(false); }}
            title={o.label}
          >
            {o.label}
          </div>
        ))}
      </div>
    </div>
  );
};

export function IntegrationImportPreviewModal({ isOpen, onClose, invoices, importApiUrl, onSuccess }: IntegrationImportPreviewModalProps) {
  const { cariler, lucaAccounts, alisFaturalari, satisFaturalari } = useApp();
  const [items, setItems] = useState<any[]>([]);
  const [saving, setSaving] = useState(false);
  const [kurallar, setKurallar] = useState<any[]>([]);
  const [rulesApplied, setRulesApplied] = useState(false);
  const [initialized, setInitialized] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      setInitialized(false);
      setRulesApplied(false);
      return;
    }
    
    if (isOpen && !initialized) {
      // Auto-match cariler by VKN or Unvan
      const mappedInvoices = invoices.map(item => {
        const vkn = String(item.senderVkn || item.aliciVkn || item.vknTckn || item.tcVkn || '').trim();
        const unvan = String(item.senderName || item.aliciUnvan || item.ad || '').toLowerCase().trim();
        let cariId = item.cariId || null;
        if (!cariId && cariler) {
          const matched = cariler.find(c => {
            if (vkn && c.vknTckn) {
               const cVkn = String(c.vknTckn).trim();
               if (cVkn === vkn) return true;
               if (cVkn.endsWith(vkn) || vkn.endsWith(cVkn)) {
                 if (cVkn.length >= 10 && vkn.length >= 10) return true;
               }
            }
            if (unvan && c.unvan) {
              const cariUnvan = String(c.unvan).toLowerCase().trim();
              if (cariUnvan === unvan) return true;
              if (cariUnvan.length > 5 && unvan.length > 5) {
                return cariUnvan.includes(unvan) || unvan.includes(cariUnvan);
              }
            }
            return false;
          });
          if (matched) cariId = matched.id;
        }

        // Smart Learning: Check past invoices for the same VKN
        let pastMuhasebeKodu = item.muhasebeKodu || null;
        if (!pastMuhasebeKodu && vkn) {
          const pastAlis = (alisFaturalari || []).find((f: any) => f.tedarikciVkn === vkn && f.muhasebeKodu);
          if (pastAlis) {
             pastMuhasebeKodu = pastAlis.muhasebeKodu;
          } else {
             const pastSatis = (satisFaturalari || []).find((f: any) => f.tcVkn === vkn && f.muhasebeKodu);
             if (pastSatis) pastMuhasebeKodu = pastSatis.muhasebeKodu;
          }
        }

        // Geçmişte bu VKN yoksa, firmanın kendi Luca Hesap Planı'ndaki alt hesaplardan anlamsal öneri üret
        if (!pastMuhasebeKodu && Array.isArray(lucaAccounts) && lucaAccounts.length > 0) {
          const expAccounts = lucaAccounts.filter((a: any) => a?.kod && /^(770|760|740)/.test(String(a.kod)));
          const leafExp = expAccounts.filter(
            (a: any) => !expAccounts.some((o: any) => o.kod !== a.kod && String(o.kod).startsWith(`${a.kod}.`))
          );
          const pool = leafExp.length > 0 ? leafExp : expAccounts;
          const invText = `${item.senderName || ''} ${item.faturaAciklama || ''}`.toLocaleUpperCase('tr-TR');
          const semanticMap: Array<{ inv: RegExp; acc: RegExp }> = [
            { inv: /OTEL|KONAKLAMA|HOTEL|ACCOMMODATION|ACCOMODATION|TURZ\.VE KON/, acc: /KONAKLAMA|OTEL|SEYAHAT/ },
            { inv: /YEMEK|LOKANTA|RESTORAN|RESTAURANT|CAFE|YİYECEK|İÇECEK|FOOD/, acc: /GIDA|YİYECEK|YEMEK|TEMSİL|AĞIRLAMA/ },
            { inv: /TELEKOM|TURKCELL|VODAFONE|TTNET|SUPERONLINE|TÜRKNET|NETGSM|HABERLEŞME|İLETİŞİM/, acc: /HABERLEŞME|İNTERNET|TELEFON|İLETİŞİM/ },
            { inv: /ELEKTRİK|AKTİF ENERJİ|ENERJİ PERAKENDE|ENERJİSA|BOĞAZİÇİ ELEKTRİK|AYEDAŞ|BEDAŞ/, acc: /ELEKTRİK|ENERJİ/ },
            { inv: /\bİSKİ\b|\bASKİ\b|\bİZSU\b|SU BEDELİ/, acc: /\bSU GİDER|\bSU\b/ },
            { inv: /DOĞALGAZ|DOGALGAZ|İGDAŞ|GAZ DAĞITIM/, acc: /DOĞALGAZ|GAZ GİDER|ISINMA/ },
            { inv: /AKARYAKIT|MOTORİN|BENZİN|OPET|SHELL|PETROL OFİSİ/, acc: /AKARYAKIT|YAKIT/ },
            { inv: /KARGO|NAKLİYE|LOJİSTİK|YURTİÇİ KARGO|ARAS KARGO|MNG KARGO/, acc: /KARGO|NAKLİYE/ },
            { inv: /KIRTASİYE/, acc: /KIRTASİYE/ },
            { inv: /NOTER/, acc: /NOTER/ },
            { inv: /OTOPARK|İSPARK/, acc: /OTOPARK/ },
          ];
          for (const rule of semanticMap) {
            if (rule.inv.test(invText)) {
              const hit =
                pool.find((a: any) => String(a.kod).startsWith('770') && rule.acc.test(String(a.ad || '').toLocaleUpperCase('tr-TR'))) ||
                pool.find((a: any) => rule.acc.test(String(a.ad || '').toLocaleUpperCase('tr-TR')));
              if (hit) pastMuhasebeKodu = hit.kod;
              break;
            }
          }
        }

        return { ...item, cariId, muhasebeKodu: pastMuhasebeKodu };
      });
      setItems(mappedInvoices);
      setRulesApplied(false);
      setInitialized(true);
      
      // Fetch AI rules when opened
      const token = localStorage.getItem('token');
      fetch('/api/yapay-zeka-kurallari', { headers: { Authorization: `Bearer ${token}` } })
        .then(res => res.json())
        .then(data => {
          if (data.success) {
            setKurallar(data.kurallar.filter((k: any) => k.kural_tipi === 'fatura'));
          }
        })
        .catch(console.error);
    }
  }, [isOpen, invoices, cariler, initialized]);

  // Apply AI rules once rules are fetched and items exist
  useEffect(() => {
    if (kurallar.length > 0 && items.length > 0 && !rulesApplied) {
      let appliedCount = 0;
      setItems(prev => prev.map(item => {
        if (!item.muhasebeKodu) {
          const text = `${item.senderName || item.aliciUnvan || ''} ${item.faturaAciklama || ''}`.toLowerCase();
          for (const rule of kurallar) {
            if (text.includes(rule.anahtar_kelime.toLowerCase())) {
              appliedCount++;
              return { ...item, muhasebeKodu: rule.muhasebe_kodu };
            }
          }
        }
        return item;
      }));
      setRulesApplied(true);
      if (appliedCount > 0) {
        toast.success(`${appliedCount} faturaya yapay zeka kuralı uygulandı!`);
      }
    }
  }, [kurallar, items.length, rulesApplied]);

  const handleUpdateCode = (idx: number, val: string) => {
    const newItems = [...items];
    newItems[idx].muhasebeKodu = val;
    setItems(newItems);
  };

  const handleUpdateCari = (idx: number, val: string) => {
    const newItems = [...items];
    newItems[idx].cariId = val;
    setItems(newItems);
  };

  const handleSaveAll = async () => {
    // Sadece Cari ve Muhasebe kodu dolu olanları filtrele
    const validItems = items.filter(item => item.cariId && item.muhasebeKodu);
    const skippedCount = items.length - validItems.length;

    if (validItems.length === 0) {
      toast.error('Aktarılacak geçerli fatura bulunamadı. Lütfen en az bir fatura için Cari ve Hesap seçiniz.');
      return;
    }

    setSaving(true);
    let successCount = 0;
    let errorMessages: string[] = [];
    try {
      const token = localStorage.getItem('token');
      
      // Auto-create rules for manually assigned codes (only for valid items)
      for (const item of validItems) {
        if (item.muhasebeKodu) {
          const senderName = (item.senderName || item.aliciUnvan || item.ad || '').trim();
          if (senderName) {
            const exactRuleExists = kurallar.some(k => k.anahtar_kelime.toLowerCase() === senderName.toLowerCase());
            
            if (!exactRuleExists) {
               try {
                 const ruleRes = await fetch('/api/yapay-zeka-kurallari', {
                   method: 'POST',
                   headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                   body: JSON.stringify({ kural_tipi: 'fatura', kural_adi: 'Otomatik Kural: ' + senderName, anahtar_kelime: senderName, muhasebe_kodu: item.muhasebeKodu })
                 });
                 if (ruleRes.ok) {
                    const ruleData = await ruleRes.json();
                    if (ruleData.success) {
                       setKurallar(prev => [...prev, { id: ruleData.id || Date.now().toString(), kural_tipi: 'fatura', anahtar_kelime: senderName, muhasebe_kodu: item.muhasebeKodu }]);
                    }
                 }
               } catch (e) { console.error('Kural ekleme hatası', e); }
            }
          }
        }
      }

      for (const item of validItems) {
        const payload = { ...item };
        const res = await fetch(importApiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (data.success) {
          successCount++;
        } else {
          errorMessages.push(data.message || 'Bilinmeyen Hata');
        }
      }
      
      let msg = `${successCount} fatura başarıyla aktarıldı.`;
      if (skippedCount > 0) {
        msg += ` ${skippedCount} fatura Cari/Hesap bilgisi eksik olduğu için atlandı.`;
      }
      
      if (successCount > 0) {
        toast.success(msg);
        onSuccess(successCount);
        onClose();
      } else {
        // If no successes, show error
        if (errorMessages.length > 0) {
          toast.error(`Aktarım başarısız: ${errorMessages[0]}`);
        } else {
          toast.info(msg);
        }
      }
    } catch (err: any) {
      toast.error('Toplu aktarım hatası: ' + err.message);
    } finally {
      setSaving(false);
    }
  };

  const formatCurrency = (val: any) => {
    if (!val) return '0,00 ₺';
    return Number(val).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₺';
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-[98vw] xl:max-w-[1550px] w-full max-h-[92vh] flex flex-col p-6">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-xl font-bold text-slate-900">
            <FileCheck className="w-6 h-6 text-indigo-600" />
            Toplu İçe Aktarma ve Yapay Zeka Önizlemesi
          </DialogTitle>
          <DialogDescription className="text-sm text-slate-600">
            Seçtiğiniz {items.length} faturayı içeri aktarmadan önce cari ve muhasebe kodlarını kontrol edebilir, düzenleyebilirsiniz.
            <span className="flex items-center gap-1.5 mt-2 text-indigo-600 font-semibold bg-indigo-50/80 px-3 py-1.5 rounded-lg border border-indigo-100 w-fit">
              <BrainCircuit className="w-4 h-4 text-indigo-600" /> Yapay zeka kurallarınız ({kurallar.length} kural) tespit edilip otomatik uygulandı.
            </span>
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-auto py-3 max-h-[62vh] border rounded-lg mt-2 bg-slate-50/50">
          <Table>
            <TableHeader className="bg-slate-100 sticky top-0 z-10">
              <TableRow>
                <TableHead className="w-[140px] font-semibold text-slate-700">Fatura No</TableHead>
                <TableHead className="w-[100px] font-semibold text-slate-700">Tarih</TableHead>
                <TableHead className="min-w-[180px] max-w-[240px] font-semibold text-slate-700">Firma / Ünvan</TableHead>
                <TableHead className="min-w-[160px] max-w-[220px] font-semibold text-slate-700">Fatura Açıklaması</TableHead>
                <TableHead className="text-right w-[120px] font-semibold text-slate-700">Tutar</TableHead>
                <TableHead className="min-w-[220px] font-semibold text-slate-700">Cari Seçimi</TableHead>
                <TableHead className="min-w-[260px] font-semibold text-slate-700">Muhasebe Kodu</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="bg-white divide-y">
              {items.map((item, idx) => {
                const aciklamaText = item.faturaAciklama || item.aciklama || item.malHizmetAdi || item.note || '-';
                return (
                  <TableRow key={idx} className="hover:bg-slate-50/80 transition-colors">
                    <TableCell className="font-mono text-xs font-semibold text-slate-800">{item.faturaNo || item.belgeNumarasi}</TableCell>
                    <TableCell className="text-xs text-slate-600 whitespace-nowrap">{item.issueDate?.split('T')[0] || item.tarih}</TableCell>
                    <TableCell className="max-w-[240px] text-xs font-medium text-slate-900 truncate" title={item.senderName || item.aliciUnvan}>
                      {item.senderName || item.aliciUnvan}
                    </TableCell>
                    <TableCell className="max-w-[220px] text-xs text-slate-600 truncate" title={aciklamaText}>
                      {aciklamaText}
                    </TableCell>
                    <TableCell className="text-right font-bold text-emerald-600 text-sm whitespace-nowrap">
                      <div>{formatCurrency(item.payableAmount || item.toplamTutar)}</div>
                      {(Number(item.kdvTutari) > 0 || Number(item.oivTutari) > 0) && (
                        <div className="text-[10px] font-normal text-slate-500 mt-0.5">
                          KDV: {formatCurrency(item.kdvTutari || 0)}
                          {Number(item.oivTutari) > 0 && (
                            <span className="ml-1 text-amber-700 font-semibold">
                              · ÖİV/ÖTV: {formatCurrency(item.oivTutari)}
                            </span>
                          )}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="align-middle">
                      <select 
                        className="w-full text-xs p-2 border rounded-md border-slate-200 bg-white hover:border-slate-300 focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                        value={item.cariId || ''}
                        onChange={(e) => handleUpdateCari(idx, e.target.value)}
                      >
                        <option value="">Cari Seçiniz...</option>
                        {cariler.map(c => (
                          <option key={c.id} value={c.id}>{c.unvan}</option>
                        ))}
                      </select>
                    </TableCell>
                    <TableCell className="align-middle">
                      <CellDropdown 
                        value={item.muhasebeKodu || ''}
                        placeholder="Hesap Seçin veya Kod Yazın..."
                        options={(lucaAccounts || []).map((a: any) => ({ value: a.kod, label: `${a.kod} - ${a.ad}` }))}
                        onChange={(val) => handleUpdateCode(idx, val)}
                      />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>

        <div className="flex justify-between items-center gap-3 mt-4 pt-3 border-t">
          <div className="text-xs text-slate-500 font-medium">
            Toplam <span className="font-bold text-slate-800">{items.length}</span> fatura listeleniyor.
          </div>
          <div className="flex gap-3">
            <Button variant="outline" onClick={onClose} disabled={saving}>İptal</Button>
            <Button onClick={handleSaveAll} disabled={saving} className="bg-indigo-600 hover:bg-indigo-700 text-white font-medium shadow-sm">
              <Save className="w-4 h-4 mr-2" />
              {saving ? 'Aktarılıyor...' : 'Tümünü Onayla ve İçe Aktar'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
