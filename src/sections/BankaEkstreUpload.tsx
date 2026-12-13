import { useState, useRef, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
// Select bileşenleri performans için native ama shadcn stiliyle giydirilmiştir.
import { useApp } from '@/context/AppContext';
import { Upload, FileSpreadsheet, FileText, CheckCircle2, AlertCircle, Search, Landmark, Sparkles, Loader2, ExternalLink, RotateCcw, Download } from 'lucide-react';
import * as XLSX from 'xlsx';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import type { IslemTuru } from '@/types';
import { LucaAccountSelect } from '@/components/LucaAccountSelect';

interface BankaEkstreUploadProps {
  bankaId: string;
  isOpen: boolean;
  onClose: () => void;
}

interface EkstreSatiri {
  tarih: string;
  aciklama: string;
  tutar: number;
  tip: 'borc' | 'alacak'; // Borç (Bizden çıkan), Alacak (Bize gelen)
  eslesenCariId: string | null;
  önerilenTur: IslemTuru;
  durum: 'success' | 'warning' | 'pending';
  transferBankaId?: string | null;
  muhasebeKodu?: string;
  kategoriId?: string | null;
  dovizTuru?: string;
  dovizTutar?: number;
  dovizKuru?: number;
}

const SYSTEM_CATEGORIES = [
  { id: 'genel_gider', ad: 'Genel Gider' },
  { id: 'kira_odemesi', ad: 'Kira Ödemesi' },
  { id: 'maas_odemesi', ad: 'Maaş Ödemesi' },
  { id: 'ssk_odemesi', ad: 'SSK/Bağkur Ödemesi' },
  { id: 'vergi_kdv', ad: 'KDV Ödemesi' },
  { id: 'banka_masrafi', ad: 'Banka Masrafı' }
];

const CLASSIFICATION_KEYWORDS: Record<string, IslemTuru> = {
  'KDV': 'vergi_kdv',
  'MUHTASAR': 'vergi_muhtasar',
  'GECICI': 'vergi_gecici',
  'DAMGA': 'vergi_damga',
  'VERGI': 'vergi_kdv',
  'BSMV': 'banka_masrafi',
  'KOMISYON': 'banka_masrafi',
  'MASRAF': 'banka_masrafi',
  'UCRET': 'banka_masrafi',
  'FON': 'banka_masrafi',
  'MAAS': 'maas_odemesi',
  'PERSONEL': 'maas_odemesi',
  'HAKEDIS': 'maas_odemesi',
  'SGK': 'ssk_odemesi',
  'SSK': 'ssk_odemesi',
  'BAGKUR': 'ssk_odemesi',
  'KIRA': 'kira_odemesi',
  'STOPAJ': 'kira_odemesi',
  'ELEKTRIK': 'genel_gider',
  ' SU ': 'genel_gider',
  'DOGALGAZ': 'genel_gider',
  'TELEKOM': 'genel_gider',
  'INTERNET': 'genel_gider',
  'KREDI KARTI': 'kredi_karti_odemesi',
  'KK ODEME': 'kredi_karti_odemesi',
};

export function BankaEkstreUpload({ bankaId, isOpen, onClose }: BankaEkstreUploadProps) {
  const { apiFetch, cariler, cariHareketler, bankaHesaplari, addCariHareketBulk, masrafKurallari, lucaAccounts, giderKategorileri } = useApp();
  const [satirlar, setSatirlar] = useState<EkstreSatiri[]>([]);
  const [aiBankaKurallari, setAiBankaKurallari] = useState<Array<{ anahtar_kelime: string; muhasebe_kodu: string; kategori?: string }>>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingMessage, setProcessingMessage] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [isAiAnalyzing, setIsAiAnalyzing] = useState(false);
  const [visibleCount, setVisibleCount] = useState(50);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const banka = bankaHesaplari.find(b => b.id === bankaId);

  // Akıllı Öğrenme sayfasından tanımlanan Banka Ekstre Kurallarını (kural_tipi === 'banka') yükle
  useEffect(() => {
    if (!isOpen) return;
    apiFetch('/api/yapay-zeka-kurallari')
      .then((res: any) => {
        if (res?.success && Array.isArray(res.kurallar)) {
          setAiBankaKurallari(res.kurallar.filter((k: any) => k.kural_tipi === 'banka' && k.anahtar_kelime && k.muhasebe_kodu));
        }
      })
      .catch(() => { });
  }, [isOpen, apiFetch]);

  const normalizeString = (str: any) => {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/i/g, 'I')
      .replace(/ı/g, 'I')
      .replace(/ğ/g, 'G')
      .replace(/ü/g, 'U')
      .replace(/ş/g, 'S')
      .replace(/ö/g, 'O')
      .replace(/ç/g, 'C')
      .toUpperCase()
      .replace(/İ/g, 'I')
      .replace(/Ğ/g, 'G')
      .replace(/Ü/g, 'U')
      .replace(/Ş/g, 'S')
      .replace(/Ö/g, 'O')
      .replace(/Ç/g, 'C')
      .trim();
  };

  const classifyTransaction = (aciklama: string, tip: 'borc' | 'alacak'): { tur: IslemTuru; cariId: string | null; kategoriId?: string | null; transferBankaId?: string | null; muhasebeKodu?: string } => {
    const cleanDesc = normalizeString(aciklama);
    const trUpperDesc = aciklama.toLocaleUpperCase('tr-TR');

    // 0. Akıllı Kurallar (Masraf Kuralları + Akıllı Öğrenme Banka Kuralları) Kontrolü (En Yüksek Öncelik)
    for (const kural of masrafKurallari) {
      const keyword = (kural.anahtarKelime || '').toLocaleUpperCase('tr-TR');
      if (keyword && trUpperDesc.includes(keyword)) {
        let muhKodu = kural.muhasebeKodu;
        let tur = kural.islemTuru;
        if (!muhKodu && kural.kategoriId) {
          const cat = giderKategorileri.find(k => k.id === kural.kategoriId);
          if (cat?.muhasebeKodu) muhKodu = cat.muhasebeKodu;
          if (cat?.tip === 'GELIR' && tur === 'genel_gider') {
            tur = 'diger_gelir';
          }
        }
        return {
          tur: tur,
          cariId: null,
          kategoriId: kural.kategoriId,
          muhasebeKodu: muhKodu
        };
      }
    }

    for (const aiRule of aiBankaKurallari) {
      const kw = String(aiRule.anahtar_kelime || '').toLocaleUpperCase('tr-TR').trim();
      if (kw && trUpperDesc.includes(kw)) {
        const code = String(aiRule.muhasebe_kodu || '').trim();
        let tur: IslemTuru = tip === 'alacak' ? 'tahsilat' : 'odeme';
        if (code.startsWith('770') || code.startsWith('760')) tur = 'genel_gider';
        else if (code.startsWith('780')) tur = 'banka_masrafi';
        else if (code.startsWith('335')) tur = 'maas_odemesi';
        else if (code.startsWith('360')) tur = 'vergi_kdv';
        else if (code.startsWith('361')) tur = 'ssk_odemesi';
        else if (code.startsWith('300') || code.startsWith('309')) tur = 'kredi_karti_odemesi';
        else if (code.startsWith('102')) {
          const matchedBank = bankaHesaplari.find(b => b.id !== bankaId && b.muhasebeKodu && b.muhasebeKodu.trim() === code);
          if (matchedBank) {
            return { tur: 'transfer', cariId: null, transferBankaId: matchedBank.id, muhasebeKodu: code };
          }
        }
        const matchedCariByCode = cariler.find(c => c.muhasebeKodu && c.muhasebeKodu.trim() === code);
        return {
          tur,
          cariId: matchedCariByCode?.id || null,
          muhasebeKodu: code
        };
      }
    }

    const noSpaceDesc = cleanDesc.replace(/\s/g, '');

    // 1. Kendi Bankalarımız Arası Transfer Kontrolü (Virman) - Öncelikli Olarak IBAN Kontrolü
    for (const otherBanka of bankaHesaplari) {
      if (otherBanka.id === bankaId) continue;

      const hasIban = otherBanka.iban && noSpaceDesc.includes(normalizeString(otherBanka.iban).replace(/\s/g, ''));
      if (hasIban) {
        return { tur: 'transfer', cariId: null, transferBankaId: otherBanka.id, muhasebeKodu: otherBanka.muhasebeKodu };
      }
    }

    // 1.1 IBAN Eşleşmediyse Hesap No ve Kart No Kontrolü
    for (const otherBanka of bankaHesaplari) {
      if (otherBanka.id === bankaId) continue;

      const cHesapNo = otherBanka.hesapNo ? otherBanka.hesapNo.replace(/\s/g, '') : '';
      const cKartNo = otherBanka.kartNo ? otherBanka.kartNo.replace(/\s/g, '') : '';
      const hasHesapNo = cHesapNo.length > 4 && noSpaceDesc.includes(cHesapNo);
      const hasKartNo = cKartNo.length > 4 && noSpaceDesc.includes(cKartNo);

      if (hasHesapNo || hasKartNo) {
        return { tur: 'transfer', cariId: null, transferBankaId: otherBanka.id, muhasebeKodu: otherBanka.muhasebeKodu };
      }
    }

    // 2. Kredi Kartı Ödemesi Anahtar Kelime + Kart No Eşleşmesi
    if (cleanDesc.includes('KREDI KARTI') || cleanDesc.includes('KK ODEME')) {
      for (const b of bankaHesaplari) {
        if (b.kartNo && cleanDesc.includes(b.kartNo)) {
          return { tur: 'kredi_karti_odemesi', cariId: null, transferBankaId: b.id };
        }
      }
    }

    // 3. Cari Eşleştirme (Gelişmiş)
    for (const cari of cariler) {
      const v = String(cari.vknTckn || '').trim();
      if (v && v.length > 5 && cleanDesc.includes(v)) {
        return {
          tur: tip === 'alacak' ? 'tahsilat' : 'odeme',
          cariId: cari.id,
          muhasebeKodu: cari.muhasebeKodu
        };
      }
    }

    for (const b of bankaHesaplari) {
      if (b.id === bankaId) continue;

      const bAdi = normalizeString(b.bankaAdi);
      const hAdi = normalizeString(b.hesapAdi);

      const hasBankWord = (bAdi && bAdi.length > 3 && cleanDesc.includes(bAdi));
      const hasAccountWord = (hAdi && hAdi.length > 3 && cleanDesc.includes(hAdi));

      if (hasBankWord || hasAccountWord) {
        return { tur: 'transfer', cariId: null, transferBankaId: b.id, muhasebeKodu: b.muhasebeKodu };
      }
    }

    // 2. IBAN Eşleştirmesi (Cari Listesinden)
    const ibanInDesc = cleanDesc.replace(/[^A-Z0-9]/g, '').match(/TR[0-9]{24}/);
    if (ibanInDesc) {
      const foundCari = cariler.find(c => (c.iban || '').replace(/\s/g, '') === ibanInDesc[0]);
      if (foundCari) {
        return {
          tur: tip === 'alacak' ? 'tahsilat' : 'odeme',
          cariId: foundCari.id,
          muhasebeKodu: foundCari.muhasebeKodu
        };
      }
    }

    // 3. Cari Ünvan Eşleştirmesi (Fuzzy)
    for (const cari of cariler) {
      if (!cari.unvan) continue;
      const cleanedU = normalizeString(cari.unvan)
        .replace(/\s+A\.?S\.?(\s|$)/g, ' ')
        .replace(/\s+ANONIM SIRKETI(\s|$)/g, ' ')
        .replace(/\s+LTD\.?\s*STI\.?(\s|$)/g, ' ')
        .replace(/\s+LIMITED SIRKETI(\s|$)/g, ' ')
        .replace(/\s+SAN\.?\s*VE\s*TIC\.?(\s|$)/g, ' ')
        .replace(/\s+SANAYI VE TICARET(\s|$)/g, ' ')
        .replace(/\s+SAN\.?\s*TIC\.?(\s|$)/g, ' ')
        .replace(/\s+SANAYI(\s|$)/g, ' ')
        .replace(/\s+TICARET(\s|$)/g, ' ')
        .replace(/\s+SAN\.?(\s|$)/g, ' ')
        .replace(/\s+TIC\.?(\s|$)/g, ' ')
        .replace(/\s+STI\.?(\s|$)/g, ' ')
        .trim();

      if (cleanedU.length >= 4 && cleanDesc.includes(cleanedU)) {
        return {
          tur: tip === 'alacak' ? 'tahsilat' : 'odeme',
          cariId: cari.id,
          muhasebeKodu: cari.muhasebeKodu
        };
      }

      // 3.3 Kelime bazlı arama
      const words = cleanedU.split(' ');
      if (words.length >= 2) {
        const firstTwoWords = words[0] + ' ' + words[1];
        if (firstTwoWords.length >= 5 && cleanDesc.includes(firstTwoWords)) {
          return {
            tur: tip === 'alacak' ? 'tahsilat' : 'odeme',
            cariId: cari.id,
            muhasebeKodu: cari.muhasebeKodu
          };
        }
      }

      if (words.length >= 1) {
        const firstWord = words[0];
        if (firstWord.length >= 5 && cleanDesc.includes(firstWord)) {
          return {
            tur: tip === 'alacak' ? 'tahsilat' : 'odeme',
            cariId: cari.id,
            muhasebeKodu: cari.muhasebeKodu
          };
        }
      }
    }

    // 4. Anahtar Kelime Eşleştirme (Vergi, Maaş vb.)
    for (const [key, tur] of Object.entries(CLASSIFICATION_KEYWORDS)) {
      if (cleanDesc.includes(key)) {
        const sysCat = giderKategorileri.find(cat => cat.id === tur || normalizeString(cat.ad).includes(key));
        return { tur, cariId: null, kategoriId: sysCat?.id, muhasebeKodu: sysCat?.muhasebeKodu };
      }
    }

    // 5. Luca Hesap Planı Eşleştirme (Eğer Cari ve diğerleri bulunamadıysa)
    for (const hesap of lucaAccounts) {
      if (!hesap.ad) continue;
      const hesapAdUpper = hesap.ad.toLocaleUpperCase('tr-TR');
      if (hesapAdUpper.length > 3 && trUpperDesc.includes(hesapAdUpper)) {
        return {
          tur: tip === 'alacak' ? 'tahsilat' : 'odeme',
          cariId: null,
          muhasebeKodu: hesap.kod
        };
      }
    }

    return {
      tur: tip === 'alacak' ? 'tahsilat' : 'odeme',
      cariId: null
    };
  };

  const parseTurkishNumber = (val: any): number => {
    if (typeof val === 'number') return val;
    let s = String(val || '0').trim();
    if (!s) return 0;
    s = s.replace(/[^0-9,.-]/g, '');
    if (s.includes('.') && s.includes(',')) {
      return parseFloat(s.replace(/\./g, '').replace(',', '.'));
    }
    if (s.includes(',')) {
      return parseFloat(s.replace(',', '.'));
    }
    return parseFloat(s);
  };

  const buildEkstreSatirlari = (
    rawItems: Array<{ tarih: string; aciklama: string; tutar: number; tip: 'borc' | 'alacak' }>
  ): EkstreSatiri[] => {
    const isForeign = banka?.dovizTuru !== 'TRY';
    return rawItems.map((item) => {
      const match = classifyTransaction(item.aciklama, item.tip);
      return {
        tarih: item.tarih,
        aciklama: item.aciklama,
        tutar: isForeign ? 0 : item.tutar,
        tip: item.tip,
        eslesenCariId: match.cariId,
        önerilenTur: match.tur,
        kategoriId: match.kategoriId,
        transferBankaId: match.transferBankaId,
        muhasebeKodu: match.muhasebeKodu,
        durum:
          match.cariId || match.transferBankaId || match.kategoriId || match.muhasebeKodu
            ? 'success'
            : 'pending',
        dovizTuru: banka?.dovizTuru || 'TRY',
        dovizTutar: isForeign ? item.tutar : undefined,
        dovizKuru: undefined,
      };
    });
  };

  const parsePdfDirectlyInBrowser = async (file: File) => {
    setIsProcessing(true);
    setProcessingMessage('PDF ekstre doğrudan okunuyor...');

    try {
      const { parsePdfBankStatementInBrowser } = await import('@/lib/pdfBankStatementParser');
      const rawRows = await parsePdfBankStatementInBrowser(file);

      if (rawRows.length === 0) {
        toast.error('PDF içinde işlenebilir banka hareketi bulunamadı.');
        return;
      }

      const mapped = buildEkstreSatirlari(rawRows);
      setSatirlar(mapped);
      toast.success(`${mapped.length} adet hareket PDF ekstreden doğrudan yüklendi.`);
    } catch (err: any) {
      console.error('PDF ekstre okuma hatası:', err);
      toast.error(err?.message || 'PDF ekstre dosyası okunurken hata oluştu.');
    } finally {
      setIsProcessing(false);
      setProcessingMessage('');
    }
  };

  const parseSheetMatrixRows = (
    data: any[][]
  ): Array<{ tarih: string; aciklama: string; tutar: number; tip: 'borc' | 'alacak' }> | null => {
    let headerRowIdx = -1;
    let dateIdx = -1;
    let descIdx = -1;
    let amountIdx = -1;
    let debitIdx = -1;
    let creditIdx = -1;
    let dirIdx = -1;
    let balanceIdx = -1;

    for (let i = 0; i < Math.min(data.length, 45); i++) {
      const row = (data[i] || []).map((cell) => normalizeString(String(cell || '')));
      const hasDate = row.some((c) => c.includes('TARIH') || c === 'VALOR' || c === 'DATE');
      const hasDescOrAmt = row.some(
        (c) =>
          c.includes('ACIKLAMA') ||
          c.includes('DETAY') ||
          c.includes('ISLEM ADI') ||
          c.includes('IZAHAT') ||
          c.includes('TUTAR') ||
          c === 'BORC' ||
          c === 'ALACAK'
      );
      if (hasDate && hasDescOrAmt) {
        headerRowIdx = i;
        dateIdx = row.findIndex((c) => c.includes('ISLEM TARIHI') || c.includes('HAREKET TARIHI') || c.includes('TARIH') || c === 'VALOR');
        descIdx = row.findIndex(
          (c) =>
            c.includes('ACIKLAMA') ||
            c.includes('DETAY') ||
            c.includes('ISLEM ADI') ||
            c.includes('IZAHAT') ||
            (c.includes('HAREKET') && !c.includes('TARIH') && !c.includes('TUTAR'))
        );
        amountIdx = row.findIndex(
          (c) =>
            c.includes('ISLEM TUTARI') ||
            c.includes('HAREKET TUTARI') ||
            c === 'TUTAR' ||
            c === 'MIKTAR' ||
            c === 'NET TUTAR'
        );
        debitIdx = row.findIndex(
          (c) => (c === 'BORC' || c.includes('BORC TUTAR') || c === 'CIKIS' || c === 'GIDEN') && !c.includes('ALACAK')
        );
        creditIdx = row.findIndex((c) => c === 'ALACAK' || c.includes('ALACAK TUTAR') || c === 'GIRIS' || c === 'GELEN');
        dirIdx = row.findIndex(
          (c) => c === 'B/A' || c === 'BORC/ALACAK' || c.includes('ISLEM YONU') || c === 'YON' || c === 'BORC / ALACAK'
        );
        balanceIdx = row.findIndex((c) => c.includes('BAKIYE'));
        break;
      }
    }

    if (headerRowIdx === -1 || dateIdx === -1) return null;

    const rawItems: Array<{
      tarih: string;
      aciklama: string;
      tutar: number;
      tip: 'borc' | 'alacak' | null;
      balance: number | null;
    }> = [];

    for (let i = headerRowIdx + 1; i < data.length; i++) {
      try {
        const row = data[i];
        if (!row || row[dateIdx] === undefined || row[dateIdx] === null || String(row[dateIdx]).trim() === '') continue;

        let tarih = '';
        const rawDateCell = row[dateIdx];
        if (rawDateCell instanceof Date && !isNaN(rawDateCell.getTime())) {
          tarih = rawDateCell.toISOString().split('T')[0];
        } else {
          const sDate = String(rawDateCell).trim().split(/\s+/)[0];
          if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(sDate)) {
            const [y, m, d] = sDate.split(/[-/.]/);
            tarih = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
          } else if (/^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(sDate)) {
            let [d, m, y] = sDate.split(/[./-]/);
            if (y.length === 2) y = `20${y}`;
            tarih = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
          }
        }
        if (!tarih) continue;

        const desc = descIdx !== -1 ? String(row[descIdx] || '').trim() : 'Banka Hareketi';
        const upperDesc = normalizeString(desc);
        if (upperDesc.includes('DEVREDEN BAKIYE') || upperDesc.includes('TOPLAM BORC') || upperDesc.includes('DONEM SONU')) {
          continue;
        }

        let amount = 0;
        let tip: 'borc' | 'alacak' | null = null;

        if (debitIdx !== -1 && creditIdx !== -1) {
          const borc = Math.abs(parseTurkishNumber(row[debitIdx]));
          const alacak = Math.abs(parseTurkishNumber(row[creditIdx]));
          amount = borc > 0 ? borc : alacak;
          tip = borc > 0 ? 'borc' : 'alacak';
        } else if (amountIdx !== -1) {
          const rawAmtStr = String(row[amountIdx] ?? '').trim();
          const val = parseTurkishNumber(row[amountIdx]);
          amount = Math.abs(val);

          if (val < 0 || rawAmtStr.startsWith('-') || /\(B\)|\bBORC\b/i.test(normalizeString(rawAmtStr))) {
            tip = 'borc';
          } else if (rawAmtStr.startsWith('+') || /\(A\)|\bALACAK\b/i.test(normalizeString(rawAmtStr))) {
            tip = 'alacak';
          } else if (dirIdx !== -1 && row[dirIdx] != null) {
            const dVal = normalizeString(String(row[dirIdx]));
            if (dVal === 'B' || dVal.includes('BORC') || dVal.includes('CIKIS') || dVal === '-') tip = 'borc';
            else if (dVal === 'A' || dVal.includes('ALACAK') || dVal.includes('GIRIS') || dVal === '+') tip = 'alacak';
          } else {
            // Standart pozitif/negatif tek sütunlu ekstrelerde pozitif giriş, negatif çıkıştır; bakiye varsa aşağıda doğrulanır
            tip = balanceIdx !== -1 ? null : 'alacak';
          }
        }

        if (!amount || isNaN(amount)) continue;

        const balVal =
          balanceIdx !== -1 && row[balanceIdx] !== undefined && row[balanceIdx] !== ''
            ? parseTurkishNumber(row[balanceIdx])
            : null;

        rawItems.push({
          tarih,
          aciklama: desc,
          tutar: amount,
          tip,
          balance: balVal !== null && !isNaN(balVal) ? balVal : null,
        });
      } catch (rowErr) {
        console.error('Satır işleme hatası:', rowErr);
      }
    }

    // İşaretsiz tek Tutar sütunu + Bakiye olan Excel/CSV'lerde bakiye farkından yönü doğrula
    for (let i = 0; i < rawItems.length; i++) {
      if (rawItems[i].tip !== null) continue;
      const curr = rawItems[i];
      const prev = i > 0 ? rawItems[i - 1] : null;
      const next = i + 1 < rawItems.length ? rawItems[i + 1] : null;

      if (prev && prev.balance !== null && curr.balance !== null) {
        if (Math.abs(prev.balance - curr.tutar - curr.balance) < 0.05) curr.tip = 'borc';
        else if (Math.abs(prev.balance + curr.tutar - curr.balance) < 0.05) curr.tip = 'alacak';
      }
      if (curr.tip === null && next && next.balance !== null && curr.balance !== null) {
        if (Math.abs(next.balance - curr.tutar - curr.balance) < 0.05) curr.tip = 'borc';
        else if (Math.abs(next.balance + curr.tutar - curr.balance) < 0.05) curr.tip = 'alacak';
      }
      if (curr.tip === null) curr.tip = 'alacak';
    }

    return rawItems.length > 0
      ? rawItems.map((r) => ({
        tarih: r.tarih,
        aciklama: r.aciklama,
        tutar: r.tutar,
        tip: r.tip || 'alacak',
      }))
      : null;
  };

  // ESKİ (önceki sürümdeki) Excel okuma mantığı: başlıkta TARİH + AÇIKLAMA bulunan satırı alır,
  // tarihi tanınamasa bile satırı atmaz, ISLEM TUTARI/TUTAR veya BORÇ/ALACAK sütunlarından tutarı okur.
  const parseSheetLegacyRows = (
    data: any[][]
  ): Array<{ tarih: string; aciklama: string; tutar: number; tip: 'borc' | 'alacak' }> | null => {
    let headerRowIdx = -1;
    let dateIdx = -1;
    let descIdx = -1;
    let amountIdx = -1;
    let debitIdx = -1;
    let creditIdx = -1;

    for (let i = 0; i < Math.min(data.length, 30); i++) {
      const row = (data[i] || []).map((cell) => normalizeString(String(cell || '')));
      if (row.some((c) => c.includes('TARIH')) && row.some((c) => c.includes('ACIKLAMA'))) {
        headerRowIdx = i;
        dateIdx = row.findIndex((c) => c.includes('TARIH'));
        descIdx = row.findIndex((c) => c.includes('ACIKLAMA'));
        amountIdx = row.findIndex((c) => c.includes('ISLEM TUTARI') || c === 'TUTAR');
        debitIdx = row.findIndex((c) => c === 'BORC');
        creditIdx = row.findIndex((c) => c === 'ALACAK');
        break;
      }
    }

    if (headerRowIdx === -1) return null;

    const items: Array<{ tarih: string; aciklama: string; tutar: number; tip: 'borc' | 'alacak' }> = [];
    for (let i = headerRowIdx + 1; i < data.length; i++) {
      try {
        const row = data[i];
        if (!row || !row[dateIdx]) continue;

        const rawDate = row[dateIdx];
        let tarih = String(rawDate);
        if (rawDate instanceof Date) {
          tarih = rawDate.toISOString().split('T')[0];
        } else if (typeof rawDate === 'number' && rawDate > 20000 && rawDate < 80000) {
          // Biçimlendirilmemiş Excel seri tarih numarası
          tarih = new Date(Math.round((rawDate - 25569) * 86400000)).toISOString().split('T')[0];
        } else {
          const datePart = tarih.trim().split(/\s+/)[0];
          if (datePart.includes('/')) {
            const parts = datePart.split('/');
            if (parts.length === 3) {
              const [day, month, year] = parts;
              tarih = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
            }
          } else if (datePart.includes('.')) {
            const parts = datePart.split('.');
            if (parts.length === 3) {
              const [day, month, year] = parts;
              tarih = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
            }
          }
        }

        const desc = String(row[descIdx] || '');
        let amount = 0;
        let tip: 'borc' | 'alacak' = 'alacak';

        if (amountIdx !== -1) {
          const val = parseTurkishNumber(row[amountIdx]);
          amount = Math.abs(val);
          tip = val < 0 ? 'borc' : 'alacak';
        } else if (debitIdx !== -1 && creditIdx !== -1) {
          const borc = parseTurkishNumber(row[debitIdx]);
          const alacak = parseTurkishNumber(row[creditIdx]);
          amount = borc > 0 ? borc : alacak;
          tip = borc > 0 ? 'borc' : 'alacak';
        }

        if (!amount || isNaN(amount)) continue;
        items.push({ tarih, aciklama: desc, tutar: amount, tip });
      } catch (rowErr) {
        console.error('Satır işleme hatası:', rowErr);
      }
    }
    return items.length > 0 ? items : null;
  };

  const tryLocalExcelOrCsvParse = async (
    file: File,
    isCsvOrTxt: boolean
  ): Promise<Array<{ tarih: string; aciklama: string; tutar: number; tip: 'borc' | 'alacak' }> | null> => {
    const arrayBuffer = await file.arrayBuffer();

    if (isCsvOrTxt) {
      let text = '';
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(arrayBuffer);
      } catch {
        text = new TextDecoder('windows-1254').decode(arrayBuffer);
      }
      const wb = XLSX.read(text, { type: 'string', cellDates: true });
      const ws = wb.Sheets[wb.SheetNames[0]];
      if (!ws) return null;
      const data = XLSX.utils.sheet_to_json(ws, { header: 1 }) as any[][];
      return parseSheetLegacyRows(data) || parseSheetMatrixRows(data);
    }

    const wb = XLSX.read(arrayBuffer, { type: 'array', cellDates: true });

    // 1) Önce eski (çalışan) yöntem: ilk sayfa, TARİH + AÇIKLAMA başlıklı standart okuma
    const firstWs = wb.Sheets[wb.SheetNames[0]];
    if (firstWs) {
      const firstData = XLSX.utils.sheet_to_json(firstWs, { header: 1 }) as any[][];
      const legacyRows = parseSheetLegacyRows(firstData);
      if (legacyRows && legacyRows.length > 0) return legacyRows;
    }

    // 2) Eski yöntem bulamazsa genişletilmiş başlık tanıma ile tüm sayfaları dene
    const allParsed: Array<{ tarih: string; aciklama: string; tutar: number; tip: 'borc' | 'alacak' }> = [];
    for (const sheetName of wb.SheetNames) {
      const ws = wb.Sheets[sheetName];
      if (!ws) continue;
      const data = XLSX.utils.sheet_to_json(ws, { header: 1 }) as any[][];
      const sheetRows = parseSheetMatrixRows(data);
      if (sheetRows && sheetRows.length > 0) {
        allParsed.push(...sheetRows);
      }
    }
    return allParsed.length > 0 ? allParsed : null;
  };

  const processSelectedFile = async (file: File) => {
    if (file.size > 35 * 1024 * 1024) {
      toast.error('Dosya boyutu 35 MB sınırını aşıyor.');
      return;
    }

    const lowerName = file.name.toLowerCase();
    const lowerType = (file.type || '').toLowerCase();
    const isPdf = lowerType === 'application/pdf' || lowerName.endsWith('.pdf');
    const isExcel =
      lowerName.endsWith('.xlsx') ||
      lowerName.endsWith('.xls') ||
      lowerType.includes('spreadsheet') ||
      lowerType.includes('excel');
    const isCsvOrTxt =
      lowerName.endsWith('.csv') ||
      lowerName.endsWith('.txt') ||
      lowerType.includes('csv') ||
      lowerType === 'text/plain';

    if (!isPdf && !isExcel && !isCsvOrTxt) {
      toast.error('Desteklenmeyen dosya formatı. Lütfen PDF, Excel (.xlsx/.xls) veya CSV yükleyin.');
      return;
    }

    if (isPdf) {
      await parsePdfDirectlyInBrowser(file);
      return;
    }

    // Excel ve CSV dosyaları tamamen doğrudan (yapay zekasız) okunur
    setIsProcessing(true);
    setProcessingMessage('Ekstre dosyası okunuyor...');
    try {
      const localRows = await tryLocalExcelOrCsvParse(file, isCsvOrTxt);
      if (localRows && localRows.length > 0) {
        const mapped = buildEkstreSatirlari(localRows);
        setSatirlar(mapped);
        toast.success(`${mapped.length} adet hareket yüklendi.`);
      } else {
        toast.error('Dosya içinde standart banka ekstresi sütunları (Tarih / Açıklama / Tutar) bulunamadı.');
      }
    } catch (err) {
      console.error('Excel/CSV okuma hatası:', err);
      toast.error('Dosya okunurken hata oluştu.');
    } finally {
      setIsProcessing(false);
      setProcessingMessage('');
    }
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    void processSelectedFile(file);
  };

  const formatDateForLuca = (dateStr: string) => {
    if (!dateStr) return '';
    if (dateStr.includes('.')) {
      const [datePart] = dateStr.split(' ');
      const [day, month, year] = datePart.split('.');
      return `${day.padStart(2, '0')}/${month.padStart(2, '0')}/${year}`;
    }
    if (dateStr.includes('-')) {
      const [year, month, day] = dateStr.split('-');
      return `${day.padStart(2, '0')}/${month.padStart(2, '0')}/${year}`;
    }
    return dateStr;
  };

  const ensureForeignRatesLoaded = async (rows: EkstreSatiri[]): Promise<EkstreSatiri[]> => {
    if (!banka || banka.dovizTuru === 'TRY') return rows;
    const missingDates = Array.from(
      new Set(rows.filter(r => (Number(r.dovizTutar) || 0) > 0 && (!r.tutar || r.tutar <= 0)).map(r => r.tarih))
    );
    if (missingDates.length === 0) return rows;

    const ratesByDate: Record<string, number> = {};
    for (const d of missingDates) {
      try {
        const data = await apiFetch(`/api/kur?date=${d}`);
        const rateObj = data?.rates?.[banka.dovizTuru];
        const kurVal = Number(rateObj?.ForexBuying || rateObj?.ForexSelling || 0);
        if (kurVal > 0) ratesByDate[d] = kurVal;
      } catch { }
    }

    return rows.map(r => {
      if ((Number(r.dovizTutar) || 0) > 0 && (!r.tutar || r.tutar <= 0)) {
        const kur = ratesByDate[r.tarih] || r.dovizKuru || 0;
        if (kur > 0) {
          return {
            ...r,
            dovizKuru: kur,
            tutar: parseFloat((Number(r.dovizTutar) * kur).toFixed(2))
          };
        }
      }
      return r;
    });
  };

  const handleConfirm = async (sendToLuca = false) => {
    if (satirlar.length === 0 || isProcessing) return;
    setIsProcessing(true);
    setProcessingMessage('Ekstre hareketleri kaydediliyor...');

    try {
      const effectiveRows = await ensureForeignRatesLoaded(satirlar);
      const payloadRows: any[] = [];
      const bulkItems: any[] = [];

      effectiveRows.forEach((s) => {
        const targetBank = bankaHesaplari.find(b =>
          b.id !== bankaId && (
            b.id === s.transferBankaId ||
            (s.muhasebeKodu && b.muhasebeKodu && b.muhasebeKodu.trim() === s.muhasebeKodu.trim())
          )
        );

        const isTransfer = s.önerilenTur === 'transfer' || !!targetBank;
        const isSourceGiris = s.tip === 'alacak' || s.önerilenTur === 'tahsilat';
        const sourceDirection = isSourceGiris ? 'GELEN' : 'GİDEN';
        const cleanDesc = (s.aciklama || '').replace(/\[.*?TRANSFER\]/gi, '').trim();

        const finalAciklama = isTransfer
          ? `${cleanDesc} [${sourceDirection} TRANSFER]`
          : s.aciklama;

        const transferGroupId = isTransfer ? 'trf_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6) : null;

        // 1. Kaynak Banka Hareketi
        bulkItems.push({
          cariId: s.eslesenCariId || (s.önerilenTur === 'tahsilat' || s.önerilenTur === 'odeme' ? 'genel-cari' : 'sistem'),
          tarih: s.tarih,
          islemTuru: isTransfer ? 'transfer' : s.önerilenTur,
          tutar: s.tutar,
          aciklama: finalAciklama,
          bankaId: bankaId,
          muhasebeKodu: s.muhasebeKodu || targetBank?.muhasebeKodu,
          kategoriId: s.kategoriId,
          bagliFaturaId: transferGroupId,
          dovizTuru: (s.dovizTuru || banka?.dovizTuru || 'TRY') as any,
          dovizTutar: s.dovizTutar,
          dovizKuru: s.dovizKuru
        });

        // 2. Hedef Banka Karşı Bacak Hareketi (Virman)
        // ÖNEMLİ: Eğer hedef bankanın kendi ekstresi daha önce yüklenmiş ve aynı gün ters yönlü karşılık hareketi zaten varsa
        // sentetik 2. bir karşı bacak üretme (4 bacaklı çift virman hatasını önler).
        if (isTransfer && targetBank) {
          const counterpartGiris = !isSourceGiris;
          const counterpartDirection = counterpartGiris ? 'GELEN' : 'GİDEN';
          const targetCurr = targetBank.dovizTuru || 'TRY';
          const sourceCurr = s.dovizTuru || banka?.dovizTuru || 'TRY';

          const alreadyExistsOnTarget = cariHareketler.some(existing => {
            if (existing.bankaId !== targetBank.id || existing.tarih !== s.tarih) return false;
            const exIsGiris = existing.islemTuru === 'transfer'
              ? String(existing.aciklama || '').toUpperCase().includes('GELEN')
              : ['tahsilat', 'diger_gelir', 'satis_faturasi'].includes(existing.islemTuru);
            if (exIsGiris !== counterpartGiris) return false;

            if (targetCurr === sourceCurr && targetCurr !== 'TRY' && s.dovizTutar && existing.dovizTutar) {
              return Math.abs(Number(existing.dovizTutar) - Number(s.dovizTutar)) <= 0.50;
            }
            return s.tutar > 0 && Math.abs((Number(existing.tutar) || 0) - s.tutar) <= 1.0;
          });

          if (!alreadyExistsOnTarget) {
            const counterpartDesc = `${banka?.hesapAdi || 'Banka'} Transferi: ${cleanDesc} [${counterpartDirection} TRANSFER]`;
            // Farklı döviz cinsi (ör. USD -> TRY) transferlerde hedef TRY bankasına USD dovizTutar kopyalanmaz!
            const counterDovizTutar = targetCurr === 'TRY'
              ? undefined
              : (targetCurr === sourceCurr ? s.dovizTutar : undefined);
            const counterDovizKuru = targetCurr === 'TRY'
              ? undefined
              : (targetCurr === sourceCurr ? s.dovizKuru : undefined);

            bulkItems.push({
              cariId: 'sistem',
              tarih: s.tarih,
              islemTuru: 'transfer',
              tutar: s.tutar,
              aciklama: counterpartDesc,
              bankaId: targetBank.id,
              muhasebeKodu: banka?.muhasebeKodu || '',
              kategoriId: s.kategoriId,
              bagliFaturaId: transferGroupId,
              dovizTuru: targetCurr as any,
              dovizTutar: counterDovizTutar,
              dovizKuru: counterDovizKuru
            });
          }
        }

        if (sendToLuca) {
          const cari = cariler.find(c => c.id === s.eslesenCariId);
          const formattedTarih = formatDateForLuca(s.tarih);
          const cleanLucaAciklama = (finalAciklama || '')
            .replace(/[\r\n\t]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .substring(0, 50);

          payloadRows.push(
            {
              tarih: formattedTarih,
              evrakNo: '',
              aciklama: cleanLucaAciklama,
              tutar: s.tutar,
              tur: isSourceGiris ? 'alacak' : 'borc',
              islemTuru: isTransfer ? 'transfer' : s.önerilenTur,
              banka: banka?.hesapAdi || '',
              cari: cari?.unvan || (targetBank ? targetBank.hesapAdi : ''),
              cariUnvan: cari?.unvan || '',
              vknTckn: cari?.vknTckn || '',
              vergiDairesi: (cari as any)?.vergiDairesi || '',
              muhasebeKodu: s.muhasebeKodu || targetBank?.muhasebeKodu || '',
              dovizTuru: s.dovizTuru,
              dovizTutar: s.dovizTutar,
              dovizKuru: s.dovizKuru
            },
            {
              tarih: formattedTarih,
              evrakNo: '',
              aciklama: cleanLucaAciklama,
              tutar: s.tutar,
              tur: isSourceGiris ? 'borc' : 'alacak',
              islemTuru: isTransfer ? 'transfer' : s.önerilenTur,
              banka: banka?.hesapAdi || '',
              cari: cari?.unvan || (targetBank ? targetBank.hesapAdi : ''),
              muhasebeKodu: banka?.muhasebeKodu || '',
              dovizTuru: s.dovizTuru,
              dovizTutar: s.dovizTutar,
              dovizKuru: s.dovizKuru
            }
          );
        }
      });

      const bulkRes = await addCariHareketBulk(bulkItems, { deduplicate: true });
      const skipNote = bulkRes.skippedCount > 0 ? ` (${bulkRes.skippedCount} mükerrer satır atlandı)` : '';

      if (sendToLuca && payloadRows.length > 0) {
        const transferPayload = {
          isIsletme: false,
          bankTransactions: payloadRows,
          mahsupRows: payloadRows,
          count: effectiveRows.length
        };

        try {
          localStorage.setItem('fatura_app_luca_banka', JSON.stringify(payloadRows));
          localStorage.setItem('fatura_app_luca_mahsup', JSON.stringify(payloadRows));
          localStorage.setItem('fatura_app_luca_data', JSON.stringify(transferPayload));
          localStorage.setItem('transferData', JSON.stringify(transferPayload));
        } catch (e) {
          console.error('LocalStorage transfer error:', e);
        }

        window.dispatchEvent(new CustomEvent('FATURA_APP_LUCA_SEND_BANKA_HAREKETLERI', { detail: transferPayload }));
        document.dispatchEvent(new CustomEvent('FATURA_APP_LUCA_SEND_BANKA_HAREKETLERI', { detail: transferPayload }));
        window.dispatchEvent(new CustomEvent('FATURA_APP_LUCA_DATA', { detail: transferPayload }));
        window.postMessage({ type: 'FATURA_APP_LUCA_SEND_BANKA_HAREKETLERI', detail: transferPayload, data: transferPayload }, '*');
        window.postMessage({ type: 'FATURA_APP_LUCA_DATA', detail: transferPayload, data: transferPayload }, '*');

        toast.success(`${bulkRes.insertedCount} hareket kaydedildi ve Luca eklentisine gönderildi!${skipNote}`, {
          description: 'Luca eklentisi açık ise Banka / Mahsup kuyruğundan aktarabilirsiniz.'
        });
      } else {
        toast.success(`${bulkRes.insertedCount} banka hareketi başarıyla kaydedildi.${skipNote}`);
      }

      onClose();
      setSatirlar([]);
      setVisibleCount(50);
    } catch (err: any) {
      console.error('Ekstre toplu kayıt hatası:', err);
      toast.error(err?.message || 'Ekstre hareketleri kaydedilirken hata oluştu.');
    } finally {
      setIsProcessing(false);
      setProcessingMessage('');
    }
  };

  const fetchKurlar = async () => {
    if (!banka || banka.dovizTuru === 'TRY') return;
    setIsProcessing(true);
    const updatedSatirlar = [...satirlar];
    const uniqueDates = [...new Set(updatedSatirlar.map(s => s.tarih))];
    const ratesByDate: Record<string, number> = {};

    for (const d of uniqueDates) {
      try {
        const res = await fetch(`/api/kur?date=${d}`);
        const data = await res.json();
        if (data.success && data.rates && data.rates[banka.dovizTuru]) {
          ratesByDate[d] = data.rates[banka.dovizTuru].ForexBuying;
        }
      } catch (e) {
        console.error(e);
      }
    }

    let calculatedCount = 0;
    for (let i = 0; i < updatedSatirlar.length; i++) {
      const kur = ratesByDate[updatedSatirlar[i].tarih];
      if (kur) {
        updatedSatirlar[i].dovizKuru = kur;
        if (updatedSatirlar[i].dovizTutar) {
          updatedSatirlar[i].tutar = parseFloat((updatedSatirlar[i].dovizTutar! * kur).toFixed(2));
          calculatedCount++;
        }
      }
    }
    setSatirlar(updatedSatirlar);
    setIsProcessing(false);
    toast.success(`${calculatedCount} hareketin döviz kurları çekildi ve TL tutarları hesaplandı.`);
  };

  const getAiConfig = async () => {
    let activeProvider = '';
    let apiKey = import.meta.env.VITE_GEMINI_API_KEY || '';
    let aiModel = 'gemini-2.5-flash';
    let nvidiaApiKey = '';
    let nvidiaModelName = 'stepfun-ai/step-5-preview';
    let openaiApiKey = '';
    let openaiModelName = 'gpt-4o-mini';

    let xaiApiKey = '';
    let xaiModelName = 'grok-2-vision-1212';
    let evrenApiKey = '';
    let evrenModelName = 'dots-ocr';

    try {
      const [provRes, keyRes, modelRes, nKeyRes, nModelRes, oKeyRes, oModelRes, xKeyRes, xModelRes, eKeyRes, eModelRes] = await Promise.all([
        apiFetch('/api/settings/ai_provider').catch(() => null),
        apiFetch('/api/settings/gemini_api_key').catch(() => null),
        apiFetch('/api/settings/gemini_model').catch(() => null),
        apiFetch('/api/settings/nvidia_api_key').catch(() => null),
        apiFetch('/api/settings/nvidia_model').catch(() => null),
        apiFetch('/api/settings/openai_api_key').catch(() => null),
        apiFetch('/api/settings/openai_model').catch(() => null),
        apiFetch('/api/settings/xai_api_key').catch(() => null),
        apiFetch('/api/settings/xai_model').catch(() => null),
        apiFetch('/api/settings/evren_api_key').catch(() => null),
        apiFetch('/api/settings/evren_model').catch(() => null),
      ]);

      if (provRes?.success && provRes.value) activeProvider = provRes.value;
      if (keyRes?.success && keyRes.value) apiKey = keyRes.value;
      if (modelRes?.success && modelRes.value) aiModel = modelRes.value;
      if (nKeyRes?.success && nKeyRes.value) nvidiaApiKey = nKeyRes.value;
      if (nModelRes?.success && nModelRes.value) nvidiaModelName = nModelRes.value;
      if (oKeyRes?.success && oKeyRes.value) openaiApiKey = oKeyRes.value;
      if (oModelRes?.success && oModelRes.value) openaiModelName = oModelRes.value;
      if (xKeyRes?.success && xKeyRes.value) xaiApiKey = xKeyRes.value;
      if (xModelRes?.success && xModelRes.value) xaiModelName = xModelRes.value;
      if (eKeyRes?.success && eKeyRes.value) evrenApiKey = eKeyRes.value;
      if (eModelRes?.success && eModelRes.value) evrenModelName = eModelRes.value;
    } catch (err) {
      console.warn('AI ayarları alınamadı:', err);
    }

    if (!activeProvider) {
      if (apiKey) activeProvider = 'gemini';
      else if (openaiApiKey) activeProvider = 'openai';
      else if (nvidiaApiKey) activeProvider = 'nvidia';
      else if (xaiApiKey) activeProvider = 'grok';
      else if (evrenApiKey) activeProvider = 'evren';
      else activeProvider = 'gemini';
    }

    // Google tarafından engellenmiş sızdırılmış anahtar tespiti
    if (apiKey.includes('AIzaSyDOAnAKwOlBR4uWpEn8IYvZcHGx3XCI1UY')) {
      apiKey = '';
    }

    // Mutabakattaki gibi aktif sağlayıcıyı kontrol et ve anahtar yoksa akıllıca fallback yap
    if (activeProvider === 'evren' && !evrenApiKey) {
      if (openaiApiKey) activeProvider = 'openai';
      else if (xaiApiKey) activeProvider = 'grok';
      else if (apiKey) activeProvider = 'gemini';
      else if (nvidiaApiKey) activeProvider = 'nvidia';
    } else if ((activeProvider === 'grok' || activeProvider === 'xai') && !xaiApiKey) {
      if (openaiApiKey) activeProvider = 'openai';
      else if (evrenApiKey) activeProvider = 'evren';
      else if (apiKey) activeProvider = 'gemini';
      else if (nvidiaApiKey) activeProvider = 'nvidia';
    } else if (activeProvider === 'openai' && !openaiApiKey) {
      if (evrenApiKey) activeProvider = 'evren';
      else if (xaiApiKey) activeProvider = 'grok';
      else if (apiKey) activeProvider = 'gemini';
      else if (nvidiaApiKey) activeProvider = 'nvidia';
    } else if (activeProvider === 'nvidia' && !nvidiaApiKey) {
      if (evrenApiKey) activeProvider = 'evren';
      else if (xaiApiKey) activeProvider = 'grok';
      else if (openaiApiKey) activeProvider = 'openai';
      else if (apiKey) activeProvider = 'gemini';
    } else if (activeProvider === 'gemini' && !apiKey) {
      if (evrenApiKey) activeProvider = 'evren';
      else if (xaiApiKey) activeProvider = 'grok';
      else if (openaiApiKey) activeProvider = 'openai';
      else if (nvidiaApiKey) activeProvider = 'nvidia';
    }

    return {
      activeProvider,
      apiKey: (apiKey || '').trim(),
      aiModel: (aiModel || 'gemini-2.5-flash').trim(),
      nvidiaApiKey: (nvidiaApiKey || '').trim(),
      nvidiaModelName: (nvidiaModelName || 'stepfun-ai/step-5-preview').trim(),
      openaiApiKey: (openaiApiKey || '').trim(),
      openaiModelName: (openaiModelName || 'gpt-4o-mini').trim(),
      xaiApiKey: (xaiApiKey || '').trim(),
      xaiModelName: (xaiModelName || 'grok-2-vision-1212').trim(),
      evrenApiKey: (evrenApiKey || '').trim(),
      evrenModelName: (evrenModelName || 'dots-ocr').trim(),
    };
  };

  const executeAiAnalysis = async (prompt: string) => {
    const config = await getAiConfig();
    const hasKey = config.activeProvider === 'evren'
      ? !!config.evrenApiKey
      : (config.activeProvider === 'grok' || config.activeProvider === 'xai')
        ? !!config.xaiApiKey
        : (config.activeProvider === 'openai'
          ? !!config.openaiApiKey
          : (config.activeProvider === 'nvidia' ? !!config.nvidiaApiKey : !!config.apiKey));

    if (!hasKey) {
      throw new Error(
        'Yapay zeka anahtarı bulunamadı. Lütfen Mutabakat Yönetimi -> Ayarlar sayfasından API anahtarınızı tanımlayın.'
      );
    }

    // 1. Mutabakat ve Fatura taramada kullanılan güvenilir sunucu proxy'sini çağır
    const proxyRes = await apiFetch('/api/ai/analyze-invoice', {
      method: 'POST',
      body: JSON.stringify({
        prompt,
        provider: config.activeProvider,
        evrenApiKey: config.evrenApiKey,
        evrenModel: config.evrenModelName,
        openaiApiKey: config.openaiApiKey,
        openaiModel: config.openaiModelName,
        xaiApiKey: config.xaiApiKey,
        xaiModel: config.xaiModelName,
        nvidiaApiKey: config.nvidiaApiKey,
        nvidiaModel: config.nvidiaModelName,
        geminiApiKey: config.apiKey,
        geminiModel: config.aiModel
      })
    });

    if (proxyRes?.success && proxyRes.data) {
      if (proxyRes.data.hata) throw new Error(proxyRes.data.hata);
      return proxyRes.data;
    }

    if (proxyRes?.message?.includes('leaked')) {
      throw new Error('Google Gemini API anahtarınız Google tarafından sızdırıldığı (leaked) gerekçesiyle engellenmiş. Lütfen Ayarlar sayfasından NVIDIA sağlayıcısını seçin veya yeni bir Gemini anahtarı tanımlayın.');
    }

    // 2. Eğer backend proxy bir hata verdiyse ve Gemini anahtarı varsa doğrudan tarayıcıdan Google API çağrısı yap
    if (config.apiKey && !config.apiKey.includes('AIzaSyDOAnAKwOlBR4uWpEn8IYvZcHGx3XCI1UY')) {
      let safeModel = config.aiModel;
      if (safeModel === 'gemini-3.8-flash' || safeModel === 'gemini-3.6-flash') {
        safeModel = 'gemini-2.5-flash';
      }
      const candidateModels = Array.from(new Set([
        safeModel,
        'gemini-2.5-flash',
        'gemini-2.0-flash',
        'gemini-1.5-flash'
      ].filter(Boolean)));

      for (const model of candidateModels) {
        try {
          const directRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${config.apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { responseMimeType: "application/json" }
            })
          });
          const dData = await directRes.json();
          if (dData.error) {
            if (dData.error.message?.includes('leaked')) {
              throw new Error('Google Gemini anahtarınız Google tarafından güvenlik nedeniyle bloke edilmiştir. Lütfen Ayarlar sayfasından yeni bir anahtar girin.');
            }
            continue;
          }
          const raw = dData.candidates?.[0]?.content?.parts?.[0]?.text || '';
          const clean = raw.replace(/```json|```/g, '').trim();
          return JSON.parse(clean);
        } catch (e: any) {
          if (e.message?.includes('bloke') || e.message?.includes('leaked')) throw e;
          // Bir sonraki modeli dene
        }
      }
    }

    throw new Error(proxyRes?.message || 'Yapay zeka analiz sonucu alınamadı.');
  };

  // Prompt boyutunu küçültüp EVREN/LLM zaman aşımını (timeout) önlemek için
  // yalnızca banka hareketleriyle ilgili en alakalı hesapları (maks 120) ve carileri (maks 60) seçer.
  const buildCompactAiContext = (rows: EkstreSatiri[]) => {
    const descText = normalizeString(rows.map(r => r.aciklama || '').join(' '));
    const descWords = new Set(
      descText
        .split(/[^A-Z0-9]+/)
        .filter(w => w.length >= 4)
    );

    const bankRelevantPrefixes = [
      '100', '102', '108', '120', '159', '195', '196',
      '300', '309', '320', '329', '331', '335', '340',
      '360', '361', '740', '760', '770', '780'
    ];
    const relevantAccs = lucaAccounts.filter(a => {
      const k = String(a.kod || '').trim();
      return bankRelevantPrefixes.some(p => k.startsWith(p));
    });
    const accPool = relevantAccs.length > 0 ? relevantAccs : lucaAccounts;

    const scoredAccs = accPool.map(a => {
      const nameNorm = normalizeString(a.ad || '');
      let score = 0;
      for (const w of nameNorm.split(/[^A-Z0-9]+/)) {
        if (w.length >= 4 && descWords.has(w)) score += 10;
      }
      const k = String(a.kod || '').trim();
      if (/^(770|780|360|361|335|309|300|102|108)/.test(k)) score += 2;
      return { acc: a, score };
    });
    scoredAccs.sort((a, b) => b.score - a.score);
    const sampleAccounts = scoredAccs
      .slice(0, 120)
      .map(x => `${x.acc.kod}: ${x.acc.ad}`)
      .join('\n');

    const scoredCariler = cariler.map(c => {
      const nameNorm = normalizeString(c.unvan || '');
      let score = 0;
      for (const w of nameNorm.split(/[^A-Z0-9]+/)) {
        if (w.length >= 4 && descWords.has(w)) score += 10;
      }
      return { cari: c, score };
    });
    scoredCariler.sort((a, b) => b.score - a.score);
    const sampleCariler = scoredCariler
      .slice(0, 60)
      .map(x => `${x.cari.unvan}${x.cari.muhasebeKodu ? ` [${x.cari.muhasebeKodu}]` : ''}`)
      .join('\n');

    return { sampleAccounts, sampleCariler };
  };

  const analyzeBatchWithAI = async () => {
    if (satirlar.length === 0) return;
    setIsAiAnalyzing(true);

    try {
      const pendingRows = satirlar.map((s, i) => ({ originalIndex: i, row: s })).filter(s => s.row.durum !== 'success');

      if (pendingRows.length === 0) {
        toast.info('Tüm satırlar zaten eşleştirildi. Analiz edilecek kayıt yok.');
        setIsAiAnalyzing(false);
        return;
      }

      const CHUNK_SIZE = 15;
      let totalMatched = 0;
      const totalChunks = Math.ceil(pendingRows.length / CHUNK_SIZE);

      for (let cIdx = 0; cIdx < totalChunks; cIdx++) {
        const chunk = pendingRows.slice(cIdx * CHUNK_SIZE, (cIdx + 1) * CHUNK_SIZE);
        const { sampleAccounts, sampleCariler } = buildCompactAiContext(chunk.map(x => x.row));
        const transactionsToAnalyze = chunk.map(s => ({
          id: s.originalIndex,
          aciklama: String(s.row.aciklama || '').slice(0, 140),
          tip: s.row.tip,
          tutar: s.row.tutar
        }));

        const prompt = `Sen Türkiye Tekdüzen Hesap Planı'na hâkim uzman bir Mali Müşavirsin (SMMM).
Aşağıdaki banka hareketlerini analiz et, her biri için en uygun Luca Muhasebe Kodunu ve İşlem Türünü belirle.

KURALLAR:
- Para Girişi (alacak): Müşteri tahsilatı (120) -> "tahsilat"
- Para Çıkışı (borc): Satıcı ödemesi (320) -> "odeme", Banka masrafı/komisyon/BSMV (770/780) -> "banka_masrafi", Maaş (335) -> "maas_odemesi", Vergi/SGK (360/361) -> "vergi_kdv" veya "ssk_odemesi", Kredi kartı (300/309) -> "kredi_karti_odemesi", Diğer gider (770) -> "genel_gider"

LUCA HESAP PLANI (İlgili Alt Hesaplar):
${sampleAccounts}

KAYITLI CARİLER:
${sampleCariler}

ANALİZ EDİLECEK HAREKETLER (${cIdx + 1}/${totalChunks}):
${JSON.stringify(transactionsToAnalyze)}

SADECE geçerli JSON döndür:
{"sonuclar":[{"id":0,"muhasebeKodu":"120.01.001","islemTuru":"tahsilat","cariUnvan":null}]}`;

        const parsed = await executeAiAnalysis(prompt);
        const sonuclar = parsed.sonuclar || (Array.isArray(parsed) ? parsed : null);

        if (Array.isArray(sonuclar) && sonuclar.length > 0) {
          totalMatched += sonuclar.length;
          setSatirlar(prev => {
            const newState = [...prev];
            sonuclar.forEach((res: any) => {
              const idx = Number(res.id);
              if (newState[idx]) {
                let cariId = newState[idx].eslesenCariId;
                if (!cariId && res.cariUnvan) {
                  const found = cariler.find(c => c.unvan && c.unvan.toLowerCase().includes(String(res.cariUnvan).toLowerCase()));
                  if (found) cariId = found.id;
                }

                newState[idx] = {
                  ...newState[idx],
                  muhasebeKodu: res.muhasebeKodu,
                  önerilenTur: res.islemTuru,
                  eslesenCariId: cariId,
                  durum: 'success'
                };
              }
            });
            return newState;
          });
        }
      }

      if (totalMatched > 0) {
        toast.success(`Toplu AI analizi tamamlandı (${totalMatched} satır eşleştirildi).`);
      } else {
        toast.warning('Yapay zekadan uygun formatta sonuç alınamadı.');
      }
    } catch (err: any) {
      console.error('Banka ekstre AI analiz hatası:', err);
      toast.error(`AI analizi hatası: ${err.message || 'Bilinmeyen hata'}`);
    } finally {
      setIsAiAnalyzing(false);
    }
  };

  const analyzeRowWithAI = async (index: number) => {
    const satir = satirlar[index];
    if (!satir) return;

    updateSatir(index, { durum: 'pending' });

    try {
      const { sampleAccounts, sampleCariler } = buildCompactAiContext([satir]);

      const prompt = `Sen Türkiye Tekdüzen Hesap Planı'na hâkim uzman bir Mali Müşavirsin (SMMM).
Aşağıdaki banka hareketini analiz et: "${satir.aciklama}" (Tutar: ${satir.tutar}, Tip: ${satir.tip}).

KURALLAR:
- Para Girişi (alacak): Müşteri tahsilatı (120) veya POS tahsilatı.
- Para Çıkışı (borc): Satıcı ödemesi (320), vergi/sgk (360/361), maaş (335), kredi kartı (300/309) veya banka masrafı (770/780).

LUCA HESAP PLANI:
${sampleAccounts}

KAYITLI CARİLER:
${sampleCariler}

SADECE JSON döndür:
{"muhasebeKodu":"770.01.001","islemTuru":"tahsilat | odeme | vergi_kdv | ssk_odemesi | maas_odemesi | banka_masrafi | kredi_karti_odemesi | genel_gider","cariUnvan":null}`;

      const res = await executeAiAnalysis(prompt);

      let cariId = satir.eslesenCariId;
      if (!cariId && res.cariUnvan) {
        const found = cariler.find(c => c.unvan && c.unvan.toLowerCase().includes(res.cariUnvan.toLowerCase()));
        if (found) cariId = found.id;
      }

      updateSatir(index, {
        muhasebeKodu: res.muhasebeKodu,
        önerilenTur: res.islemTuru,
        eslesenCariId: cariId,
        durum: 'success'
      });
      toast.success('Satır analizi tamamlandı.');
    } catch (err: any) {
      console.error('Satır AI analiz hatası:', err);
      toast.error(`Satır analiz hatası: ${err.message || 'Bilinmeyen hata'}`);
      updateSatir(index, { durum: 'warning' });
    }
  };

  const updateSatir = (index: number, updates: Partial<EkstreSatiri>) => {
    setSatirlar(prev => {
      const copy = [...prev];
      copy[index] = { ...copy[index], ...updates };
      if (updates.eslesenCariId || updates.transferBankaId) copy[index].durum = 'success';
      return copy;
    });
  };

  const handleDownloadExcel = () => {
    if (satirlar.length === 0) {
      toast.error('İndirilecek ekstre hareketi bulunamadı.');
      return;
    }

    const isFx = Boolean(banka?.dovizTuru && banka.dovizTuru !== 'TRY');
    const formatTrDate = (d: string) => {
      const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
      return m ? `${m[3]}.${m[2]}.${m[1]}` : d;
    };

    const rows = satirlar.map((s, idx) => {
      const cariAdi = s.eslesenCariId
        ? (cariler.find(c => c.id === s.eslesenCariId)?.unvan || '')
        : s.transferBankaId
          ? `Virman: ${bankaHesaplari.find(b => b.id === s.transferBankaId)?.hesapAdi || ''}`
          : '';

      const tutar = Math.round((Number(s.tutar) || 0) * 100) / 100;
      const base: Record<string, any> = {
        'Sıra': idx + 1,
        'Tarih': formatTrDate(s.tarih),
        'Açıklama': s.aciklama || '',
        'Borç (Çıkan)': s.tip === 'borc' ? tutar : 0,
        'Alacak (Giren)': s.tip === 'alacak' ? tutar : 0,
        'İşlem Tutarı': s.tip === 'borc' ? -tutar : tutar,
        'Yön': s.tip === 'borc' ? 'Borç (Çıkış)' : 'Alacak (Giriş)',
        'Para Birimi': s.dovizTuru || banka?.dovizTuru || 'TRY',
      };

      if (isFx) {
        base['Döviz Tutarı'] = Math.round((Number(s.dovizTutar) || 0) * 100) / 100;
        base['Kur'] = Number(s.dovizKuru) || 0;
      }

      base['Eşleşen Cari / Hesap'] = cariAdi;
      base['İşlem Türü'] = s.önerilenTur || '';
      base['Muhasebe Kodu'] = s.muhasebeKodu || '';
      return base;
    });

    const ws = XLSX.utils.json_to_sheet(rows);
    ws['!cols'] = [
      { wch: 6 },
      { wch: 12 },
      { wch: 52 },
      { wch: 15 },
      { wch: 15 },
      { wch: 15 },
      { wch: 14 },
      { wch: 11 },
      ...(isFx ? [{ wch: 14 }, { wch: 10 }] : []),
      { wch: 28 },
      { wch: 18 },
      { wch: 16 },
    ];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Banka_Ekstresi');

    const safeBank = String(banka?.hesapAdi || banka?.bankaAdi || 'Banka')
      .replace(/[^a-zA-Z0-9ğüşıöçĞÜŞİÖÇ_-]/g, '_')
      .replace(/_+/g, '_');
    const today = new Date().toISOString().split('T')[0];
    XLSX.writeFile(wb, `${safeBank}_Ekstre_${today}.xlsx`);
    toast.success(`${satirlar.length} hareket Excel (.xlsx) olarak indirildi.`);
  };

  return (
    <Sheet open={isOpen} onOpenChange={onClose}>
      <SheetContent className="w-full sm:max-w-4xl overflow-y-auto" side="right">
        <SheetHeader className="pb-4 border-b">
          <SheetTitle className="flex items-center gap-2">
            <FileSpreadsheet className="w-5 h-5 text-indigo-600" />
            Akıllı Ekstre Yükle - {banka?.hesapAdi}
          </SheetTitle>
          <SheetDescription>
            Sistem transferleri, kredi kartı ödemelerini ve carileri otomatik eşleştirir.
          </SheetDescription>
        </SheetHeader>

        <div className="py-6 space-y-6">
          {satirlar.length === 0 ? (
            <div
              className={cn(
                "border-2 border-dashed rounded-2xl p-12 text-center transition-colors",
                isProcessing
                  ? "bg-indigo-50/40 border-indigo-200 cursor-wait"
                  : isDragging
                    ? "bg-indigo-50 border-indigo-400 cursor-copy"
                    : "hover:bg-slate-50 cursor-pointer"
              )}
              onClick={() => {
                if (!isProcessing) fileInputRef.current?.click();
              }}
              onDragOver={(e) => {
                e.preventDefault();
                if (!isProcessing) setIsDragging(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setIsDragging(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                if (isProcessing) return;
                const droppedFile = e.dataTransfer.files?.[0];
                if (droppedFile) void processSelectedFile(droppedFile);
              }}
            >
              {isProcessing ? (
                <div className="space-y-3 py-2">
                  <Loader2 className="w-12 h-12 mx-auto text-indigo-600 animate-spin" />
                  <p className="text-base font-semibold text-indigo-900">
                    {processingMessage || 'Ekstre dosyası işleniyor...'}
                  </p>
                  <p className="text-xs text-slate-500">
                    Lütfen bekleyin; hareketler okunup cari, virman ve masraf kurallarıyla eşleştiriliyor.
                  </p>
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-center gap-3 mb-4">
                    <FileText className="w-11 h-11 text-rose-400" />
                    <Upload className="w-10 h-10 text-slate-300" />
                    <FileSpreadsheet className="w-11 h-11 text-emerald-500" />
                  </div>
                  <p className="text-lg font-medium text-slate-700">
                    PDF, Excel veya CSV Ekstresini Seçin ya da Sürükleyin
                  </p>
                  <p className="text-sm text-slate-400 mt-2">
                    Tüm bankaların PDF hesap özetleri, Excel (.xlsx / .xls) ve CSV formatları desteklenir.
                  </p>
                </>
              )}
              <input
                type="file"
                ref={fileInputRef}
                onChange={handleFileUpload}
                className="hidden"
                accept=".pdf, .xlsx, .xls, .csv, .txt, application/pdf"
              />
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 bg-indigo-50 p-4 rounded-xl border border-indigo-100">
                <div className="flex items-center gap-3">
                  <Landmark className="w-5 h-5 text-indigo-600" />
                  <div>
                    <p className="text-sm font-bold text-indigo-900">{satirlar.length} Hareket Bekliyor</p>
                    <p className="text-xs text-indigo-700 font-medium">Virmanlar ve kredi kartları otomatik tespit edildi.</p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setSatirlar([]);
                      setVisibleCount(50);
                    }}
                    disabled={isAiAnalyzing || isProcessing}
                    className="text-slate-600 hover:bg-white"
                    title="Farklı bir dosya yükle"
                  >
                    <RotateCcw className="w-4 h-4 mr-1.5" /> Farklı Dosya
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={handleDownloadExcel}
                    disabled={isProcessing}
                    className="bg-emerald-50 hover:bg-emerald-100 border-emerald-300 text-emerald-800"
                    title="Okunan banka ekstresini Excel (.xlsx) olarak indir"
                  >
                    <Download className="w-4 h-4 mr-1.5" /> Excel İndir
                  </Button>
                  <Button size="sm" variant="secondary" onClick={analyzeBatchWithAI} disabled={isAiAnalyzing || isProcessing} className="bg-amber-100 text-amber-900 border-amber-200 hover:bg-amber-200">
                    {isAiAnalyzing ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Sparkles className="w-4 h-4 mr-2" />}
                    AI ile Tümünü Analiz Et
                  </Button>
                  {banka?.dovizTuru !== 'TRY' && (
                    <Button size="sm" onClick={fetchKurlar} disabled={isProcessing} className="bg-emerald-600 hover:bg-emerald-700 border-0 text-white">
                      {isProcessing ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Landmark className="w-4 h-4 mr-2" />}
                      TCMB Kurları Çek
                    </Button>
                  )}
                  <Button size="sm" variant="outline" onClick={() => handleConfirm(false)} className="bg-white hover:bg-slate-50 border-slate-300 text-slate-700" disabled={isProcessing || isAiAnalyzing}>
                    <CheckCircle2 className="w-4 h-4 mr-2 text-slate-500" /> Sadece Kaydet
                  </Button>
                  <Button size="sm" onClick={() => handleConfirm(true)} className="bg-indigo-600 hover:bg-indigo-700 border-0 text-white shadow-sm" disabled={isProcessing || isAiAnalyzing}>
                    <ExternalLink className="w-4 h-4 mr-2" /> Kaydet ve Luca'ya Gönder
                  </Button>
                </div>
              </div>

              <div className="border rounded-xl overflow-hidden">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-slate-50">
                      <TableHead className="w-24">Tarih</TableHead>
                      <TableHead>Açıklama</TableHead>
                      <TableHead className="text-right">Tutar</TableHead>
                      <TableHead className="w-48">Cari / Hesap</TableHead>
                      <TableHead className="w-40">Muhasebe Kodu</TableHead>
                      <TableHead className="w-10"></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {satirlar.slice(0, visibleCount).map((s, idx) => (
                      <TableRow key={idx} className={cn(
                        s.durum === 'success' ? 'bg-blue-50/30' :
                          s.durum === 'warning' ? 'bg-amber-50/30' : ''
                      )}>
                        <TableCell className="text-[11px] font-medium">{s.tarih?.split('-').reverse().join('.')}</TableCell>
                        <TableCell>
                          <p className="text-xs font-semibold truncate max-w-[200px]" title={s.aciklama}>{s.aciklama}</p>
                          <span className={cn(
                            "text-[9px] uppercase font-bold px-1.5 py-0.5 rounded",
                            s.tip === 'borc' ? 'bg-red-50 text-red-600' : 'bg-green-50 text-green-600'
                          )}>
                            {s.tip === 'borc' ? 'ÇIKIŞ' : 'GİRİŞ'}
                          </span>
                        </TableCell>
                        <TableCell className={cn("text-right font-bold text-sm", s.tip === 'borc' ? 'text-slate-900' : 'text-green-700')}>
                          {s.dovizTutar && (
                            <div className="text-xs text-slate-500 font-normal mb-1 whitespace-nowrap">
                              {new Intl.NumberFormat('tr-TR', { style: 'currency', currency: s.dovizTuru || 'USD' }).format(s.dovizTutar)}
                              {s.dovizKuru && <span className="block text-[10px] mt-0.5">Kur: {s.dovizKuru}</span>}
                            </div>
                          )}
                          <div className="whitespace-nowrap">
                            {new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY' }).format(s.tutar)}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="space-y-1.5 min-w-[140px]">
                            {/* Cari / Banka Seçimi - Styled Native Select */}
                            <div className="relative group">
                              <select
                                className="w-full h-8 text-[11px] bg-white border border-slate-200 rounded-md px-2 pr-6 outline-none focus:border-indigo-500 cursor-pointer hover:bg-slate-50 shadow-sm appearance-none transition-all"
                                value={s.transferBankaId ? 'transfer-' + s.transferBankaId : s.eslesenCariId ? s.eslesenCariId : s.kategoriId ? 'cat-' + s.kategoriId : 'sistem'}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  if (v.startsWith('transfer-')) {
                                    const tId = v.replace('transfer-', '');
                                    const tBank = bankaHesaplari.find(b => b.id === tId);
                                    updateSatir(idx, {
                                      eslesenCariId: null,
                                      kategoriId: null,
                                      transferBankaId: tId,
                                      önerilenTur: 'transfer',
                                      muhasebeKodu: tBank?.muhasebeKodu || s.muhasebeKodu,
                                      durum: 'success'
                                    });
                                  } else if (v.startsWith('cat-')) {
                                    const catId = v.replace('cat-', '');
                                    const cat = giderKategorileri.find(k => k.id === catId);
                                    updateSatir(idx, {
                                      eslesenCariId: null,
                                      kategoriId: catId,
                                      transferBankaId: null,
                                      önerilenTur: 'genel_gider',
                                      muhasebeKodu: cat?.muhasebeKodu || s.muhasebeKodu
                                    });
                                  } else {
                                    const foundCari = cariler.find(c => c.id === v);
                                    updateSatir(idx, {
                                      eslesenCariId: v === 'sistem' ? null : v,
                                      kategoriId: null,
                                      transferBankaId: null,
                                      muhasebeKodu: foundCari?.muhasebeKodu || s.muhasebeKodu
                                    });
                                  }
                                }}
                              >
                                <option value="sistem">Eşleşme Yok (Seçin)</option>
                                <optgroup label="SİSTEM KATEGORİLERİ">
                                  {SYSTEM_CATEGORIES.map(cat => (
                                    <option key={'cat-' + cat.id} value={'cat-' + cat.id}>{cat.ad}</option>
                                  ))}
                                </optgroup>
                                {giderKategorileri.filter(k => !SYSTEM_CATEGORIES.some(s => s.id === k.id)).length > 0 && (
                                  <optgroup label="ÖZEL GİDER KATEGORİLERİ">
                                    {giderKategorileri.filter(k => !SYSTEM_CATEGORIES.some(s => s.id === k.id)).map(k => (
                                      <option key={'cat-' + k.id} value={'cat-' + k.id}>{k.ad}</option>
                                    ))}
                                  </optgroup>
                                )}
                                <optgroup label="BANKALAR (TRANSFER)">
                                  {bankaHesaplari.filter(b => b.id !== bankaId).map(b => (
                                    <option key={'transfer-' + b.id} value={'transfer-' + b.id}>{b.hesapAdi}</option>
                                  ))}
                                </optgroup>
                                <optgroup label="CARİLER (MÜŞTERİ/TEDARİKÇİ)">
                                  {cariler.map(c => (
                                    <option key={c.id} value={c.id}>{c.unvan}</option>
                                  ))}
                                </optgroup>
                                <optgroup label="CARİLER">
                                  {(cariler || []).filter(c => c && c.id !== undefined && c.id !== null && String(c.id).trim() !== '').map((c, idx) => (
                                    <option key={c.id !== undefined && c.id !== null ? String(c.id) : `cari-${idx}`} value={String(c.id ?? '')}>
                                      {String(c.unvan ?? 'Bilinmiyor')} ({String(c.vknTckn ?? '')})
                                    </option>
                                  ))}
                                </optgroup>
                              </select>
                              <div className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none opacity-40 group-hover:opacity-60 transition-opacity">
                                <svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg>
                              </div>
                            </div>

                            {/* İşlem Türü Seçimi - Styled Native Select */}
                            <div className="relative group">
                              <select
                                className="w-full h-8 text-[11px] bg-indigo-50/50 border border-slate-200 border-dashed rounded-md px-2 pr-6 outline-none focus:border-indigo-500 cursor-pointer hover:bg-white transition-all appearance-none"
                                value={s.önerilenTur}
                                onChange={(e) => updateSatir(idx, { önerilenTur: e.target.value as any })}
                              >
                                <option value="tahsilat">Müşteri Tahsilatı</option>
                                <option value="odeme">Tedarikçi Ödemesi</option>
                                <option value="transfer">Hesaplar Arası Transfer</option>
                                <option value="vergi_kdv">KDV Ödemesi</option>
                                <option value="maas_odemesi">Maaş Ödemesi</option>
                                <option value="banka_masrafi">Banka Masrafı</option>
                                <option value="kredi_karti_odemesi">Kredi Kartı Ödemesi</option>
                                <option value="genel_gider">Genel Gider</option>
                              </select>
                              <div className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none opacity-40 group-hover:opacity-60 transition-opacity">
                                <svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg>
                              </div>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-2 min-w-[170px]">
                            <LucaAccountSelect
                              value={s.muhasebeKodu || ''}
                              onChange={(code: string) => {
                                const cleanCode = (code || '').trim();
                                const otherBank = bankaHesaplari.find(b => b.id !== bankaId && b.muhasebeKodu && b.muhasebeKodu.trim() === cleanCode);
                                if (otherBank) {
                                  updateSatir(idx, {
                                    muhasebeKodu: code,
                                    transferBankaId: otherBank.id,
                                    önerilenTur: 'transfer',
                                    eslesenCariId: null,
                                    kategoriId: null,
                                    durum: 'success'
                                  });
                                } else {
                                  updateSatir(idx, { muhasebeKodu: code });
                                }
                              }}
                              placeholder="Koda eşle..."
                              className="h-8 text-[11px]"
                            />
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 hover:bg-indigo-50 text-indigo-400 shrink-0"
                              onClick={() => analyzeRowWithAI(idx)}
                              disabled={isAiAnalyzing}
                              title="Yapay Zeka ile Analiz Et"
                            >
                              <Sparkles className="w-3.5 h-3.5" />
                            </Button>
                          </div>
                        </TableCell>
                        <TableCell>
                          {s.durum === 'success' ? (
                            <CheckCircle2 className="w-4 h-4 text-green-500" />
                          ) : s.durum === 'warning' ? (
                            <AlertCircle className="w-4 h-4 text-amber-500" />
                          ) : (
                            <Search className="w-4 h-4 text-slate-300" />
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {satirlar.length > visibleCount && (
                <div className="flex justify-center pt-2">
                  <Button
                    variant="outline"
                    className="w-full py-6 text-slate-500 border-dashed hover:bg-slate-50"
                    onClick={() => setVisibleCount(prev => prev + 100)}
                  >
                    Daha Fazla Hareket Göster ({satirlar.length - visibleCount} kaldı)
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
