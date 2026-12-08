// GİB UBL-TR vergi kodlarının muhasebe davranışına göre sınıflandırılması.
// Kaynak: GİB UBL-TR_Codelist (TaxTypeCode) + mlevent/fatura Tax.php (hasVat / isStoppage / isWithholding)
//
// Gruplar:
//  KDV     -> 0015 (191 İndirilecek KDV)
//  MALIYET -> KDV matrahına giren, mal/hizmet maliyetine eklenen vergiler (ÖTV, BTV, TRT payı, Enerji fonu, KKDF...)
//  GIDER   -> KDV matrahına girmeyen ama gider yazılabilen vergiler (Konaklama, Damga, BSMV, Borsa tescil...)
//  KKEG    -> Kanunen kabul edilmeyen gider olan vergiler (ÖİV, TK kullanım / ruhsat)
//
// NOT: Mevcut sistemde `oiv_tutari` KDV dışındaki TÜM ek vergilerin toplamıdır ve bu anlam KORUNUR.
// `otv_tutari` (MALIYET) ve `konaklama_vergisi` (GIDER) bu toplamın alt kırılımlarıdır;
// KKEG kısmı = oiv_tutari - otv_tutari - konaklama_vergisi.

const TAX_CODES = {
  '0015': { ad: 'KDV', grup: 'KDV' },
  // KDV matrahına giren / maliyete eklenen vergiler (hasVat = true)
  '0061': { ad: 'KKDF Kesintisi', grup: 'MALIYET' },
  '0071': { ad: 'ÖTV 1. Liste', grup: 'MALIYET' },
  '9077': { ad: 'ÖTV 2. Liste', grup: 'MALIYET' },
  '0073': { ad: 'ÖTV 3. Liste', grup: 'MALIYET' },
  '0074': { ad: 'ÖTV 3A Liste', grup: 'MALIYET' },
  '0075': { ad: 'ÖTV 3B Liste', grup: 'MALIYET' },
  '0076': { ad: 'ÖTV 3C Liste', grup: 'MALIYET' },
  '0077': { ad: 'ÖTV 4. Liste', grup: 'MALIYET' },
  '4171': { ad: 'ÖTV 1. Liste Tevkifat', grup: 'MALIYET' },
  '4071': { ad: 'Elektrik Havagazı Tüketim Vergisi', grup: 'MALIYET' },
  '8002': { ad: 'Enerji Fonu', grup: 'MALIYET' },
  '8004': { ad: 'TRT Payı', grup: 'MALIYET' },
  '8005': { ad: 'Elektrik Tüketim Vergisi', grup: 'MALIYET' },
  '9944': { ad: 'Hal Rüsumu', grup: 'MALIYET' },
  // KDV matrahına girmeyen ama gider yazılabilen vergiler
  '0059': { ad: 'Konaklama Vergisi', grup: 'GIDER' },
  '1047': { ad: 'Damga Vergisi', grup: 'GIDER' },
  '1048': { ad: 'Damga Vergisi (5035)', grup: 'GIDER' },
  '0021': { ad: 'BSMV', grup: 'GIDER' },
  '9021': { ad: 'BSMV (4961)', grup: 'GIDER' },
  '8001': { ad: 'Borsa Tescil Ücreti', grup: 'GIDER' },
  '8008': { ad: 'Çevre Temizlik Vergisi', grup: 'GIDER' },
  // KKEG
  '4080': { ad: 'Özel İletişim Vergisi', grup: 'KKEG' },
  '4081': { ad: 'Özel İletişim Vergisi (5035)', grup: 'KKEG' },
  '8006': { ad: 'TK Kullanım Ücreti', grup: 'KKEG' },
  '8007': { ad: 'TK Ruhsat Ücreti', grup: 'KKEG' },
};

function normalizeCode(code) {
  const c = String(code || '').trim();
  if (/^\d{1,4}$/.test(c)) return c.padStart(4, '0');
  return c;
}

/** Kod yoksa / tanınmıyorsa vergi adından grup tahmini yapar. Tanınmazsa KKEG (mevcut davranış). */
export function classifyTaxCode(code, name = '') {
  const norm = normalizeCode(code);
  if (TAX_CODES[norm]) return { kod: norm, ...TAX_CODES[norm] };

  const n = String(name || '').toLocaleUpperCase('tr-TR');
  if (/KONAKLAMA/.test(n)) return { kod: norm || '0059', ad: 'Konaklama Vergisi', grup: 'GIDER' };
  if (/DAMGA/.test(n)) return { kod: norm || '1047', ad: 'Damga Vergisi', grup: 'GIDER' };
  if (/BSMV|BANKA VE SİGORTA/.test(n)) return { kod: norm || '0021', ad: 'BSMV', grup: 'GIDER' };
  if (/ÖTV|OTV|ÖZEL TÜKETİM|OZEL TUKETIM/.test(n)) return { kod: norm || '0071', ad: 'ÖTV', grup: 'MALIYET' };
  if (/BTV|TÜKETİM VERGİSİ|TUKETIM VERGISI|TRT|ENERJİ FONU|ENERJI FONU/.test(n))
    return { kod: norm, ad: name || 'Tüketim Vergisi', grup: 'MALIYET' };
  if (/ÖİV|OIV|İLETİŞİM|ILETISIM|TELSİZ|TELSIZ/.test(n))
    return { kod: norm || '4080', ad: name || 'Özel İletişim Vergisi', grup: 'KKEG' };
  return { kod: norm, ad: name || (norm ? `Vergi ${norm}` : 'Diğer Vergi'), grup: 'KKEG' };
}

/** UBL TaxCategory düğümünden kod + isim çıkarır. */
export function readUblTaxCategory(taxCat, getText) {
  const schemeObj = taxCat?.['TaxScheme'] || {};
  const rawCode =
    schemeObj?.['TaxTypeCode']?.['#text'] ??
    schemeObj?.['TaxTypeCode'] ??
    schemeObj?.['ID']?.['#text'] ??
    schemeObj?.['ID'];
  const code = String(getText(rawCode) || '').trim();
  const name = `${getText(schemeObj?.['Name']) || ''} ${getText(taxCat?.['Name']) || ''}`.trim();
  return { code, name };
}

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * KDV dışı vergi kalemlerini toplar.
 * Kullanım: const acc = createSpecialTaxAccumulator(); acc.add(taxCat, sub, getText); ... acc.result(oivTutari)
 */
export function createSpecialTaxAccumulator() {
  const items = [];
  return {
    add(taxCat, sub, getText) {
      try {
        const { code, name } = readUblTaxCategory(taxCat, getText);
        const cls = classifyTaxCode(code, name);
        items.push({
          kod: cls.kod,
          ad: cls.ad,
          grup: cls.grup,
          oran: parseFloat(getText(sub?.['Percent'])) || parseFloat(getText(taxCat?.['Percent'])) || 0,
          matrah: r2(parseFloat(getText(sub?.['TaxableAmount'])) || 0),
          tutar: r2(parseFloat(getText(sub?.['TaxAmount'])) || 0),
        });
      } catch {
        /* sınıflandırma hatası ana akışı bozmasın */
      }
    },
    /**
     * @param {number} oivTutari  Parser'ın hesapladığı nihai oiv_tutari (fark düzeltmesi dahil)
     */
    result(oivTutari) {
      const total = r2(oivTutari);
      let otv = 0;
      let gider = 0;
      for (const it of items) {
        if (it.grup === 'MALIYET') otv += it.tutar;
        else if (it.grup === 'GIDER') gider += it.tutar;
      }
      otv = r2(otv);
      gider = r2(gider);
      // Alt kırılımlar hiçbir zaman toplam oiv_tutari'nı aşamaz (mahsup dengesi korunur)
      if (otv > total) otv = total;
      if (otv + gider > total) gider = r2(Math.max(0, total - otv));
      const kkegFromItems = items.filter((i) => i.grup === 'KKEG').reduce((s, i) => s + i.tutar, 0);
      const fark = r2(total - otv - gider - kkegFromItems);
      const detay = [...items];
      if (fark > 0.02) {
        detay.push({ kod: '', ad: 'Ayrıştırılamayan Ek Vergi / Telsiz Farkı', grup: 'KKEG', oran: 0, matrah: 0, tutar: fark });
      }
      return {
        otvTutari: otv,
        konaklamaVergisi: gider,
        vergiDetayJson: detay.length > 0 ? JSON.stringify(detay) : null,
      };
    },
  };
}
