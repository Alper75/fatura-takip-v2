/**
 * Bağımsız Türk Vergi Usul Kanunu (VUK) Demirbaş Amortisman Hesaplama Motoru
 *
 * Saf fonksiyonlardan oluşur; veritabanına bağımlılığı yoktur ve tek başına test edilebilir.
 * Desteklenen yöntemler:
 *  - normal        (VUK m.315 - Normal / Eşit Paylar)
 *  - azalan        (VUK mük. m.315 - Azalan Bakiyeler, en fazla %50)
 *  - ozel_maliyet  (VUK m.327 - Özel Maliyet Bedelleri, kira/faydalı ömür süresince eşit)
 *
 * Özellikler:
 *  - Kıst amortisman (VUK m.320 - binek otomobil vb. için ilk yıl ay bazında, eksik kalan pay son yıla eklenir)
 *  - Geçmiş dönemden devralınan birikmiş amortismanın korunması (sıfırdan başlatmama)
 *  - İtfa tamamlanma kontrolü (net defter değeri <= 0 olduğunda durur)
 *  - Satış / hurda tarihi sonrası amortisman durdurma ve kâr/zarar hesabı
 *  - Yıllık ve aylık dönem desteği
 */

export const round2 = (v) => Math.round(((Number(v) || 0) + Number.EPSILON) * 100) / 100;

export const DEFAULT_ASSET_GROUPS = [
  {
    kod: 'BILGISAYAR',
    ad: 'Bilgisayar ve Donanım',
    faydali_omur: 4,
    amortisman_orani: 25,
    yontem: 'normal',
    yururluk_tarihi: '2004-01-01',
    kaynak_mevzuat: 'VUK GT 333 / Bölüm 4.1 (Bilgisayarlar ve çevre birimleri)',
    aktif_hesap_kodu: '255.01',
    gider_hesap_kodu: '770.05.01',
    birikmis_hesap_kodu: '257.01',
    satis_kar_hesap_kodu: '679.01',
    satis_zarar_hesap_kodu: '689.01',
    kist_varsayilan: 0,
    binek_otomobil: 0
  },
  {
    kod: 'MOBILYA',
    ad: 'Büro Mobilya ve Mefruşat',
    faydali_omur: 5,
    amortisman_orani: 20,
    yontem: 'normal',
    yururluk_tarihi: '2004-01-01',
    kaynak_mevzuat: 'VUK GT 333 / Bölüm 3.1 (Büro mobilyaları)',
    aktif_hesap_kodu: '255.02',
    gider_hesap_kodu: '770.05.02',
    birikmis_hesap_kodu: '257.02',
    satis_kar_hesap_kodu: '679.01',
    satis_zarar_hesap_kodu: '689.01',
    kist_varsayilan: 0,
    binek_otomobil: 0
  },
  {
    kod: 'MAKINE',
    ad: 'Tesis, Makine ve Cihazlar',
    faydali_omur: 10,
    amortisman_orani: 10,
    yontem: 'normal',
    yururluk_tarihi: '2004-01-01',
    kaynak_mevzuat: 'VUK GT 333 (Genel makine ve teçhizat)',
    aktif_hesap_kodu: '253',
    gider_hesap_kodu: '730.05',
    birikmis_hesap_kodu: '257.03',
    satis_kar_hesap_kodu: '679.01',
    satis_zarar_hesap_kodu: '689.01',
    kist_varsayilan: 0,
    binek_otomobil: 0
  },
  {
    kod: 'BINEK_OTO',
    ad: 'Binek Otomobil (Kıst Amortisman)',
    faydali_omur: 5,
    amortisman_orani: 20,
    yontem: 'normal',
    yururluk_tarihi: '2020-01-01',
    kaynak_mevzuat: 'VUK m.320 & GVK m.40/7 (Kıst amortisman + binek oto sınırı)',
    aktif_hesap_kodu: '254.01',
    gider_hesap_kodu: '770.05.03',
    birikmis_hesap_kodu: '257.04',
    satis_kar_hesap_kodu: '679.01',
    satis_zarar_hesap_kodu: '689.01',
    kist_varsayilan: 1,
    binek_otomobil: 1
  },
  {
    kod: 'TICARI_TASIT',
    ad: 'Ticari Taşıtlar',
    faydali_omur: 5,
    amortisman_orani: 20,
    yontem: 'normal',
    yururluk_tarihi: '2004-01-01',
    kaynak_mevzuat: 'VUK GT 333 / Bölüm 6.1 (Otomobiller / Kamyonetler)',
    aktif_hesap_kodu: '254.02',
    gider_hesap_kodu: '760.05',
    birikmis_hesap_kodu: '257.05',
    satis_kar_hesap_kodu: '679.01',
    satis_zarar_hesap_kodu: '689.01',
    kist_varsayilan: 0,
    binek_otomobil: 0
  },
  {
    kod: 'OZEL_MALIYET',
    ad: 'Özel Maliyetler',
    faydali_omur: 5,
    amortisman_orani: 20,
    yontem: 'ozel_maliyet',
    yururluk_tarihi: '2004-01-01',
    kaynak_mevzuat: 'VUK m.327 (Kira/faydalı ömür süresince eşit pay)',
    aktif_hesap_kodu: '264',
    gider_hesap_kodu: '770.05.04',
    birikmis_hesap_kodu: '268',
    satis_kar_hesap_kodu: '679.01',
    satis_zarar_hesap_kodu: '689.01',
    kist_varsayilan: 0,
    binek_otomobil: 0
  },
  {
    kod: 'YAZILIM',
    ad: 'Yazılım ve Haklar',
    faydali_omur: 3,
    amortisman_orani: 33.33,
    yontem: 'normal',
    yururluk_tarihi: '2004-01-01',
    kaynak_mevzuat: 'VUK GT 333 / Bölüm 4.2 (Bilgisayar yazılımları)',
    aktif_hesap_kodu: '260',
    gider_hesap_kodu: '770.05.05',
    birikmis_hesap_kodu: '268.01',
    satis_kar_hesap_kodu: '679.01',
    satis_zarar_hesap_kodu: '689.01',
    kist_varsayilan: 0,
    binek_otomobil: 0
  },
  {
    kod: 'DIGER_DEMIRBAS',
    ad: 'Diğer Demirbaşlar',
    faydali_omur: 5,
    amortisman_orani: 20,
    yontem: 'normal',
    yururluk_tarihi: '2004-01-01',
    kaynak_mevzuat: 'VUK GT 333 (Genel demirbaşlar)',
    aktif_hesap_kodu: '255.99',
    gider_hesap_kodu: '770.05.99',
    birikmis_hesap_kodu: '257.99',
    satis_kar_hesap_kodu: '679.01',
    satis_zarar_hesap_kodu: '689.01',
    kist_varsayilan: 0,
    binek_otomobil: 0
  }
];

export function parseIsoDateParts(dateStr) {
  if (!dateStr) return null;
  const s = String(dateStr).trim().split('T')[0];
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) {
    return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  }
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) {
    return { year: Number(m[3]), month: Number(m[2]), day: Number(m[1]) };
  }
  return null;
}

export function normalizeRateAndLife(faydaliOmur, amortismanOrani) {
  let life = Number(faydaliOmur);
  let rate = Number(amortismanOrani);
  if ((!Number.isFinite(life) || life <= 0) && Number.isFinite(rate) && rate > 0) {
    life = Math.max(1, Math.round(100 / rate));
  }
  if (!Number.isFinite(life) || life <= 0) {
    life = 5;
  }
  if (!Number.isFinite(rate) || rate <= 0) {
    rate = round2(100 / life);
  }
  return { faydaliOmur: life, amortismanOrani: rate };
}

/**
 * Bir demirbaş için belirtilen dönem (yıl ve opsiyonel ay) amortismanını hesaplar.
 *
 * @param {object} asset
 * @param {number} periodYear
 * @param {number|null} periodMonth  1..12 veya yıllık için null
 * @param {number} currentAccumulated Önceki dönem devri + bugüne kadar sistemde ayrılan toplam amortisman
 * @param {object} [options]
 * @param {'vergi'|'finansal'} [options.raporlamaTipi='vergi']
 * @returns {object} { tutar, kkegTutari, oran, matrah, oncekiBirikmis, yeniBirikmis, kalanNetDeger, yontem, itfaTamamlandi, skippedReason, aciklama }
 */
export function calculatePeriodDepreciation(asset, periodYear, periodMonth = null, currentAccumulated = 0, options = {}) {
  const raporlamaTipi = options.raporlamaTipi || 'vergi';
  const year = Number(periodYear);
  const month = periodMonth !== null && periodMonth !== undefined && periodMonth !== '' ? Number(periodMonth) : null;

  const base = round2(
    asset.amortismana_tabi_deger > 0 ? asset.amortismana_tabi_deger : asset.alis_bedeli
  );
  const accumulated = round2(Math.max(0, Number(currentAccumulated) || 0));
  const remaining = round2(Math.max(0, base - accumulated));

  const startParts = parseIsoDateParts(asset.aktife_giris_tarihi || asset.alis_tarihi);
  const startYear = startParts ? startParts.year : year;
  const startMonth = startParts ? Math.min(12, Math.max(1, startParts.month)) : 1;

  const methodRaw = String(asset.amortisman_yontemi || 'normal').toLowerCase();
  const yontem = methodRaw === 'azalan' ? 'azalan' : (methodRaw === 'ozel_maliyet' ? 'ozel_maliyet' : 'normal');
  const { faydaliOmur, amortismanOrani } = normalizeRateAndLife(asset.faydali_omur, asset.amortisman_orani);
  const isKist = Boolean(Number(asset.kist_uygulansin) || Number(asset.binek_otomobil));

  const mkSkip = (skippedReason, itfaTamamlandi = false) => ({
    tutar: 0,
    kkegTutari: 0,
    oran: yontem === 'azalan' ? Math.min(50, round2(amortismanOrani * 2)) : amortismanOrani,
    matrah: yontem === 'azalan' ? remaining : base,
    oncekiBirikmis: accumulated,
    yeniBirikmis: accumulated,
    kalanNetDeger: remaining,
    yontem,
    itfaTamamlandi,
    skippedReason,
    aciklama: skippedReason
  });

  if (base <= 0) return mkSkip('Amortismana tabi değer 0 TL.');
  if (remaining <= 0.005) return mkSkip('Demirbaş tamamen itfa edilmiş (kalan net değer 0 TL).', true);
  if (year < startYear) return mkSkip(`Aktife giriş yılı (${startYear}) henüz başlamamış.`);

  // Satış / hurda / kullanım dışı kontrolü
  if (asset.durum && asset.durum !== 'aktif') {
    const dispParts = parseIsoDateParts(asset.satis_tarihi);
    if (!dispParts || year > dispParts.year || (year === dispParts.year && month && month > dispParts.month)) {
      return mkSkip(`Demirbaş durumu "${asset.durum}" olduğu için amortisman durduruldu.`);
    }
  }

  const endYear = startYear + faydaliOmur - 1;
  const elapsedYearIndex = year - startYear + 1; // 1..faydaliOmur

  // Süre kontrolü (kıst dışı ve son yıl geçmişse ve kalan varsa son yıl düzeltmesi hariç dur)
  if (year > endYear && !isKist) {
    return mkSkip(`Faydalı ömür süresi (${faydaliOmur} yıl, ${startYear}-${endYear}) dolmuş.`, true);
  }
  if (year > endYear && isKist && remaining <= 0.005) {
    return mkSkip(`Faydalı ömür süresi (${faydaliOmur} yıl) ve kıst itfası tamamlanmış.`, true);
  }

  const normalAnnual = round2(base * (amortismanOrani / 100));
  let annualAmount = 0;
  let effectiveRate = amortismanOrani;
  let effectiveBase = base;
  let note = '';

  const isFirstYear = year === startYear;
  const isFinalYear = year >= endYear;

  if (yontem === 'azalan') {
    // VUK mük. m.315: Normal oranın 2 katı, en fazla %50
    effectiveRate = Math.min(50, round2(amortismanOrani * 2));
    effectiveBase = remaining;
    if (isFinalYear) {
      // Son yılda kalan net değerin tamamı gider yazılır
      annualAmount = remaining;
      note = `Azalan bakiyeler son yıl (kalan net değerin tamamı itfa edildi)`;
    } else {
      annualAmount = round2(remaining * (effectiveRate / 100));
      if (isFirstYear && isKist) {
        const activeMonths = 13 - startMonth;
        annualAmount = round2(annualAmount * (activeMonths / 12));
        note = `Azalan bakiyeler + kıst amortisman (${activeMonths}/12 ay)`;
      } else {
        note = `Azalan bakiyeler (%${effectiveRate} × ${remaining.toFixed(2)} TL)`;
      }
    }
  } else if (yontem === 'ozel_maliyet') {
    effectiveRate = round2(100 / faydaliOmur);
    if (isFinalYear) {
      annualAmount = remaining;
      note = `Özel maliyet son yıl itfası`;
    } else {
      annualAmount = round2(base / faydaliOmur);
      note = `Özel maliyet eşit pay (${faydaliOmur} yıl)`;
    }
  } else {
    // Normal amortisman
    if (isFirstYear && isKist) {
      const activeMonths = 13 - startMonth; // giriş ayı dahil yıl sonuna kadar
      annualAmount = round2(normalAnnual * (activeMonths / 12));
      note = `Normal + kıst amortisman (ilk yıl ${activeMonths}/12 ay, kalan son yıla eklenecek)`;
    } else if (isFinalYear) {
      // Son yılda kıst'tan devreden kalan dahil tamamı itfa edilir
      annualAmount = remaining;
      note = isKist && startMonth > 1
        ? `Normal + kıst son yıl tamamlama (eksik kalan ilk yıl payı dahil)`
        : `Normal amortisman son yıl itfası`;
    } else {
      annualAmount = normalAnnual;
      note = `Normal amortisman (%${amortismanOrani} × ${base.toFixed(2)} TL)`;
    }
  }

  // Kalan net değeri asla aşma
  annualAmount = round2(Math.min(Math.max(0, annualAmount), remaining));

  // Aylık hesap isteniyorsa ay oranına böl
  let periodAmount = annualAmount;
  if (month !== null && month >= 1 && month <= 12) {
    if (isFirstYear && isKist) {
      if (month < startMonth) {
        return mkSkip(`Aktife giriş ayı (${startMonth}) öncesi ay için kıst amortisman ayrılmaz.`);
      }
      const activeMonths = 13 - startMonth;
      periodAmount = round2(annualAmount / activeMonths);
      note += ` · ${month}. ay payı (1/${activeMonths})`;
    } else {
      periodAmount = round2(annualAmount / 12);
      note += ` · ${month}. ay payı (1/12)`;
    }
    periodAmount = round2(Math.min(periodAmount, remaining));
  }

  // Binek otomobil amortisman gider sınırı (sadece vergi raporlamasında KKEG hesapla; sınır kullanıcı/ayar tarafından girilir)
  let kkegTutari = 0;
  const binekLimit = Number(asset.binek_maliyet_siniri) || 0;
  if (raporlamaTipi === 'vergi' && Number(asset.binek_otomobil) === 1 && binekLimit > 0 && base > binekLimit) {
    const allowedRatio = binekLimit / base;
    const allowedAmount = round2(periodAmount * allowedRatio);
    kkegTutari = round2(Math.max(0, periodAmount - allowedAmount));
    note += ` · Binek oto vergi sınırı (${binekLimit.toFixed(2)} TL) → KKEG: ${kkegTutari.toFixed(2)} TL`;
  }

  const yeniBirikmis = round2(accumulated + periodAmount);
  const kalanNetDeger = round2(Math.max(0, base - yeniBirikmis));

  return {
    tutar: periodAmount,
    kkegTutari,
    oran: effectiveRate,
    matrah: effectiveBase,
    oncekiBirikmis: accumulated,
    yeniBirikmis,
    kalanNetDeger,
    yontem,
    itfaTamamlandi: kalanNetDeger <= 0.005,
    skippedReason: null,
    aciklama: note
  };
}

/**
 * Satış veya hurdaya ayırma için net defter değeri ve kâr/zarar hesabı.
 */
export function calculateDisposal(asset, currentAccumulated, salePrice = 0, type = 'satis') {
  const base = round2(
    asset.amortismana_tabi_deger > 0 ? asset.amortismana_tabi_deger : asset.alis_bedeli
  );
  const accumulated = round2(Math.min(base, Math.max(0, Number(currentAccumulated) || 0)));
  const netBookValue = round2(Math.max(0, base - accumulated));
  const effectiveSalePrice = type === 'hurda' ? 0 : round2(Math.max(0, Number(salePrice) || 0));
  const gainLoss = round2(effectiveSalePrice - netBookValue);
  return {
    alisBedeli: base,
    birikmisAmortisman: accumulated,
    netDefterDegeri: netBookValue,
    satisBedeli: effectiveSalePrice,
    karZarar: gainLoss,
    isProfit: gainLoss > 0.005,
    isLoss: gainLoss < -0.005
  };
}
