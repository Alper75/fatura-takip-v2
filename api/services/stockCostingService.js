import { v4 as uuidv4 } from 'uuid';
import { client } from '../db.js';

export const INBOUND_TYPES = new Set(['GIRIS', 'DEVIR', 'TRANSFER_GIRIS', 'SAYIM_GIRIS']);
export const OUTBOUND_TYPES = new Set(['CIKIS', 'TRANSFER_CIKIS', 'SAYIM_CIKIS']);

export const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
export const round4 = (v) => Math.round((Number(v) || 0) * 10000) / 10000;
export const round6 = (v) => Math.round((Number(v) || 0) * 1000000) / 1000000;

const EPS = 0.000001;

function toDateKey(d) {
  if (!d) return '1970-01-01';
  const s = String(d).trim();
  // DD.MM.YYYY -> YYYY-MM-DD
  const tr = s.match(/^(\d{2})[./-](\d{2})[./-](\d{4})/);
  if (tr) return `${tr[3]}-${tr[2]}-${tr[1]}`;
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return '1970-01-01';
}

function normalizeProductName(name) {
  return String(name || '')
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

class StockCostingService {
  constructor() {
    // Ürün bazlı sıralı işlem kilidi: Turso'da read-compute-write yarışlarını engeller
    this._productLocks = new Map();
  }

  async withProductLock(companyId, urunId, fn) {
    const key = `${companyId}:${urunId}`;
    const prev = this._productLocks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this._productLocks.set(key, chained);

    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this._productLocks.get(key) === chained) {
        this._productLocks.delete(key);
      }
    }
  }

  /**
   * Şirket için aktif kapanmış dönem bitiş tarihini döndürür (YYYY-MM-DD veya null)
   */
  async getClosedPeriodDate(companyId) {
    const rs = await client.execute({
      sql: `SELECT MAX(bitis_tarihi) as max_kilit
            FROM stok_donem_kilitleri
            WHERE company_id = ? AND (aktif = 1 OR aktif IS NULL)`,
      args: [companyId]
    });
    const val = rs.rows[0]?.max_kilit;
    return val ? toDateKey(val) : null;
  }

  async assertPeriodOpen(companyId, dateStr, forceClosedPeriod = false) {
    if (forceClosedPeriod) return;
    const closedDate = await this.getClosedPeriodDate(companyId);
    if (closedDate && toDateKey(dateStr) <= closedDate) {
      throw new Error(`Kapanmış dönem kilidi aktif (${closedDate}). Bu tarihteki stok/maliyet kaydı izinsiz değiştirilemez.`);
    }
  }

  /**
   * Alış partilerine bağlanmış doğrudan alış ek maliyetlerini (nakliye, gümrük vb.) getirir
   */
  async _loadInboundLandedCostMap(companyId, inboundMovements) {
    const extraByMovementId = new Map();
    if (inboundMovements.length === 0) return extraByMovementId;

    const rs = await client.execute({
      sql: `SELECT fatura_id, kalem_ref, urun_id, dagitim_yontemi, tutar
            FROM satis_maliyet_kalemleri
            WHERE company_id = ? AND hedef_tipi = 'ALIS_PARTI'`,
      args: [companyId]
    });
    if (rs.rows.length === 0) return extraByMovementId;

    const movById = new Map(inboundMovements.map((m) => [m.id, m]));
    const movsByFatura = new Map();
    for (const m of inboundMovements) {
      if (m.bagli_fatura_id) {
        const arr = movsByFatura.get(m.bagli_fatura_id) || [];
        arr.push(m);
        movsByFatura.set(m.bagli_fatura_id, arr);
      }
    }

    for (const cost of rs.rows) {
      const amount = Number(cost.tutar) || 0;
      if (amount <= 0) continue;

      // 1) Doğrudan hareket ID'sine bağlıysa
      if (movById.has(cost.fatura_id)) {
        extraByMovementId.set(cost.fatura_id, (extraByMovementId.get(cost.fatura_id) || 0) + amount);
        continue;
      }

      // 2) Alış faturasına bağlıysa faturadaki giriş satırlarına dağıt
      const fatMovs = movsByFatura.get(cost.fatura_id) || [];
      const matching = cost.urun_id
        ? fatMovs.filter((m) => m.urun_id === cost.urun_id)
        : (cost.kalem_ref ? fatMovs.filter((m) => m.kalem_ref === cost.kalem_ref) : fatMovs);

      if (matching.length === 0) continue;

      const method = cost.dagitim_yontemi || 'TUTAR_ORANLI';
      if (method === 'MIKTAR_ORANLI') {
        const totalQty = matching.reduce((s, m) => s + (Number(m.miktar) || 0), 0);
        for (const m of matching) {
          const share = totalQty > 0 ? amount * ((Number(m.miktar) || 0) / totalQty) : amount / matching.length;
          extraByMovementId.set(m.id, (extraByMovementId.get(m.id) || 0) + share);
        }
      } else if (method === 'ESIT') {
        const share = amount / matching.length;
        for (const m of matching) {
          extraByMovementId.set(m.id, (extraByMovementId.get(m.id) || 0) + share);
        }
      } else {
        // TUTAR_ORANLI veya DOGRUDAN
        const totalVal = matching.reduce((s, m) => s + ((Number(m.miktar) || 0) * (Number(m.birim_maliyet ?? m.birim_fiyat) || 0)), 0);
        for (const m of matching) {
          const baseVal = (Number(m.miktar) || 0) * (Number(m.birim_maliyet ?? m.birim_fiyat) || 0);
          const share = totalVal > 0 ? amount * (baseVal / totalVal) : amount / matching.length;
          extraByMovementId.set(m.id, (extraByMovementId.get(m.id) || 0) + share);
        }
      }
    }

    return extraByMovementId;
  }

  /**
   * Tek bir ürünün tüm depo/parti/tahsis zincirini kronolojik sırayla hesaplar.
   * - Kapanmış dönemdeki (tarih <= closedDate) çıkışlara dokunmaz (forceClosedPeriod=false ise).
   * - MANUEL tahsislere kesinlikle dokunmaz.
   * - Depolar arası TRANSFER_CIKIS -> TRANSFER_GIRIS maliyetini korur.
   * - Satış iadesi ve alış iadesi bağlantılarını çözer.
   * - dryRun=true ise veritabanına yazmadan tüm hesaplama özetini döndürür.
   */
  async recalculateProductFifo(companyId, urunId, options = {}) {
    const {
      fromDate = null,
      forceClosedPeriod = false,
      dryRun = false,
    } = options;

    return this.withProductLock(companyId, urunId, async () => {
      // 1) Ürün kartını kontrol et (HIZMET ise stok/FIFO tahsisi yapılmaz)
      const pRs = await client.execute({
        sql: 'SELECT id, urun_adi, urun_tipi, birim_fiyat FROM stok_urunler WHERE id = ? AND company_id = ? LIMIT 1',
        args: [urunId, companyId]
      });
      if (pRs.rows.length === 0) {
        return { skipped: true, reason: 'PRODUCT_NOT_FOUND' };
      }
      const product = pRs.rows[0];
      if (String(product.urun_tipi || 'STOK').toUpperCase() === 'HIZMET') {
        return { skipped: true, reason: 'SERVICE_ITEM' };
      }

      const closedDate = forceClosedPeriod ? null : await this.getClosedPeriodDate(companyId);
      const effectiveFromDate = (() => {
        const fd = fromDate ? toDateKey(fromDate) : null;
        if (closedDate && fd) return fd > closedDate ? fd : closedDate;
        return fd;
      })();

      // 2) Ürünün tüm aktif hareketlerini, bağlı fatura tiplerini ve mevcut tahsislerini çek
      const [movRs, allocRs] = await Promise.all([
        client.execute({
          sql: `SELECT sh.*,
                       sf.fatura_tipi as sf_tipi, sf.iade_edilen_fatura_id as sf_iade_ref,
                       af.fatura_tipi as af_tipi, af.iade_edilen_fatura_id as af_iade_ref,
                       af.doviz_kuru as af_kur, af.para_birimi as af_pb
                FROM stok_hareketler sh
                LEFT JOIN satis_faturalari sf ON sf.id = sh.bagli_fatura_id AND sf.company_id = sh.company_id
                LEFT JOIN alis_faturalari af ON af.id = sh.bagli_fatura_id AND af.company_id = sh.company_id
                WHERE sh.company_id = ? AND sh.urun_id = ? AND (sh.iptal IS NULL OR sh.iptal = 0)`,
          args: [companyId, urunId]
        }),
        client.execute({
          sql: `SELECT * FROM stok_lot_tahsisleri
                WHERE company_id = ? AND urun_id = ? AND (iptal IS NULL OR iptal = 0)`,
          args: [companyId, urunId]
        })
      ]);

      const movements = movRs.rows.map((r) => ({
        ...r,
        dateKey: toDateKey(r.tarih),
        miktarNum: round6(Math.abs(Number(r.miktar) || 0)),
      }));

      // Kronolojik sıralama: aynı günde GIRIS/DEVIR hareketleri CIKIS'tan önce işlenir
      const typeOrder = (m) => {
        if (m.tip === 'DEVIR') return 0;
        if (m.tip === 'GIRIS') return 1;
        if (m.tip === 'SAYIM_GIRIS') return 2;
        if (m.tip === 'TRANSFER_CIKIS') return 3;
        if (m.tip === 'TRANSFER_GIRIS') return 4;
        if (m.tip === 'CIKIS') return 5;
        if (m.tip === 'SAYIM_CIKIS') return 6;
        return 7;
      };

      movements.sort((a, b) => {
        if (a.dateKey !== b.dateKey) return a.dateKey.localeCompare(b.dateKey);
        const toA = typeOrder(a);
        const toB = typeOrder(b);
        if (toA !== toB) return toA - toB;
        const ca = String(a.created_at || '');
        const cb = String(b.created_at || '');
        if (ca !== cb) return ca.localeCompare(cb);
        return String(a.id).localeCompare(String(b.id));
      });

      const inbounds = movements.filter((m) => INBOUND_TYPES.has(m.tip));
      const outbounds = movements.filter((m) => OUTBOUND_TYPES.has(m.tip));
      const extraLandedMap = await this._loadInboundLandedCostMap(companyId, inbounds);

      // Mevcut tahsisleri cikis_hareket_id bazında grupla
      const existingAllocsByOut = new Map();
      for (const a of allocRs.rows) {
        const arr = existingAllocsByOut.get(a.cikis_hareket_id) || [];
        arr.push(a);
        existingAllocsByOut.set(a.cikis_hareket_id, arr);
      }

      // Korunacak çıkışları belirle:
      // 1) MANUEL tahsisi olanlar
      // 2) Kapanmış dönemde olanlar (dateKey <= closedDate)
      // 3) fromDate'den kesin olarak eski olup zaten tahsisi bulunanlar
      const isProtectedOutbound = (out) => {
        const ex = existingAllocsByOut.get(out.id) || [];
        if (ex.some((a) => a.tahsis_tipi === 'MANUEL')) return true;
        if (closedDate && out.dateKey <= closedDate && ex.length > 0) return true;
        if (effectiveFromDate && out.dateKey < effectiveFromDate && ex.length > 0) return true;
        return false;
      };

      // Parti havuzu hazırlığı (depo bazlı açık partiler)
      const lotsById = new Map();
      const lotsByDepo = new Map();
      let lastKnownPurchaseCost = 0;

      // İlk tarama: kesin alış birim maliyetlerini belirle
      // ÖNEMLİ İDEMPOTENCY KURALI: Normal alış (GIRIS) satırlarında baz maliyet `birim_fiyat` kolonundadır (stockSyncService TL'ye çevirerek yazar).
      // Doğrudan alış ek maliyeti (ALIS_PARTI nakliye vb.) her zaman `birim_fiyat` bazının üzerine eklenir;
      // böylece recalculateProductFifo 100 kez çalışsa bile ek maliyet ASLA iki kez toplanmaz!
      for (const m of inbounds) {
        const isSalesReturn = Boolean(m.sf_tipi === 'IADE');
        const baseFromPrice = Number(m.birim_fiyat) || 0;
        const landedExtra = extraLandedMap.get(m.id) || 0;
        const rawUnit = isSalesReturn
          ? 0
          : (baseFromPrice > 0
              ? baseFromPrice
              : (landedExtra > 0
                  ? 0
                  : (m.birim_maliyet !== null && m.birim_maliyet !== undefined ? Number(m.birim_maliyet) : 0)));
        const extraPerUnit = m.miktarNum > 0 ? landedExtra / m.miktarNum : 0;

        let unitCost = round4(Math.max(0, rawUnit + extraPerUnit));
        let lotStatus = m.maliyet_durumu || 'KESIN';

        if (!isSalesReturn && m.tip === 'GIRIS' && unitCost > 0) {
          lastKnownPurchaseCost = unitCost;
          lotStatus = 'KESIN';
        } else if ((m.tip === 'DEVIR' || m.tip === 'SAYIM_GIRIS') && unitCost <= 0) {
          if (lastKnownPurchaseCost > 0) {
            unitCost = lastKnownPurchaseCost;
            lotStatus = 'TAHMINI';
          } else {
            unitCost = 0;
            lotStatus = 'BELIRSIZ';
          }
        }

        const lot = {
          id: m.id,
          depoId: m.depo_id,
          dateKey: m.dateKey,
          bagliFaturaId: m.bagli_fatura_id,
          referansNo: m.referans_no,
          bagliHareketId: m.bagli_hareket_id,
          tip: m.tip,
          isSalesReturn,
          salesReturnRefFaturaId: m.sf_iade_ref || null,
          initialQty: m.miktarNum,
          remainingQty: m.miktarNum,
          unitCost,
          lotStatus,
          originalUnitCost: m.birim_maliyet,
          originalStatus: m.maliyet_durumu,
        };

        lotsById.set(lot.id, lot);
        const dList = lotsByDepo.get(lot.depoId) || [];
        dList.push(lot);
        lotsByDepo.set(lot.depoId, dList);
      }

      // Önce korunan (MANUEL / kapanmış dönem / fromDate öncesi) tahsislerin parti tüketimlerini düş
      for (const out of outbounds) {
        if (!isProtectedOutbound(out)) continue;
        const ex = existingAllocsByOut.get(out.id) || [];
        for (const a of ex) {
          if (a.giris_hareket_id && lotsById.has(a.giris_hareket_id)) {
            const lot = lotsById.get(a.giris_hareket_id);
            lot.remainingQty = round6(Math.max(0, lot.remainingQty - (Number(a.miktar) || 0)));
          }
        }
      }

      // Kronolojik akış: Transfer girişleri ve Satış iadeleri kendilerinden önceki çıkış maliyetlerinden beslenir!
      const newAllocationsByOut = new Map();
      const outboundSummaryById = new Map();
      const outboundSummaryByFatura = new Map();
      const recordOutboundSummaryByFatura = (faturaId, uId, qty, cost, status) => {
        if (!faturaId) return;
        const key = `${faturaId}::${uId}`;
        const prev = outboundSummaryByFatura.get(key) || { totalQty: 0, totalCost: 0, unitCost: 0, status: 'KESIN' };
        const totalQty = round6(prev.totalQty + qty);
        const totalCost = round2(prev.totalCost + cost);
        const unitCost = totalQty > 0 ? round4(totalCost / totalQty) : 0;
        let mergedStatus = prev.status;
        if (prev.totalQty <= EPS) {
          mergedStatus = status;
        } else if (status === 'BELIRSIZ' || prev.status === 'BELIRSIZ') {
          mergedStatus = 'BELIRSIZ';
        } else if (status === 'TAHMINI' || prev.status === 'TAHMINI') {
          mergedStatus = 'TAHMINI';
        } else if (status === 'MANUEL' || prev.status === 'MANUEL') {
          mergedStatus = 'MANUEL';
        }
        outboundSummaryByFatura.set(key, { totalQty, totalCost, unitCost, status: mergedStatus });
      };
      const inboundCostUpdates = [];
      const outboundCostUpdates = [];
      const deleteOutIds = [];
      const insertAllocStmts = [];
      const shortfallWarnings = [];

      let runningPurchaseCost = 0;
      let runningExitCost = 0;

      for (const mov of movements) {
        if (INBOUND_TYPES.has(mov.tip)) {
          const lot = lotsById.get(mov.id);
          if (!lot) continue;

          // A) Depolar arası TRANSFER_GIRIS: eşleşen TRANSFER_CIKIS'ın gerçekleşen maliyetini devral!
          if (mov.tip === 'TRANSFER_GIRIS') {
            let pairedOut = null;
            if (mov.bagli_hareket_id) {
              pairedOut = outbounds.find((o) => o.tip === 'TRANSFER_CIKIS' && o.id === mov.bagli_hareket_id) || null;
            }
            if (!pairedOut && mov.referans_no) {
              pairedOut = outbounds.find((o) =>
                o.tip === 'TRANSFER_CIKIS' &&
                o.referans_no === mov.referans_no &&
                o.dateKey === mov.dateKey &&
                Math.abs(o.miktarNum - mov.miktarNum) <= EPS &&
                o.depo_id !== mov.depo_id
              ) || null;
            }
            if (pairedOut && outboundSummaryById.has(pairedOut.id)) {
              const pSum = outboundSummaryById.get(pairedOut.id);
              lot.unitCost = pSum.unitCost;
              lot.lotStatus = pSum.status === 'MANUEL' ? 'KESIN' : pSum.status;
            } else if (lot.unitCost <= 0 && runningPurchaseCost > 0) {
              lot.unitCost = runningPurchaseCost;
              lot.lotStatus = 'TAHMINI';
            }
          }

          // B) Satış İadesi (GIRIS + sf_tipi === 'IADE'): orijinal satışın maliyetiyle geri al (ASLA satış fiyatıyla değil!)
          if (lot.isSalesReturn) {
            let resolved = false;
            const retKey = lot.salesReturnRefFaturaId ? `${lot.salesReturnRefFaturaId}::${urunId}` : null;
            if (retKey && outboundSummaryByFatura.has(retKey)) {
              const orig = outboundSummaryByFatura.get(retKey);
              lot.unitCost = orig.unitCost;
              lot.lotStatus = orig.status === 'BELIRSIZ' ? 'BELIRSIZ' : 'KESIN';
              resolved = true;
            }
            if (!resolved && lot.originalUnitCost !== null && lot.originalUnitCost !== undefined && Number(lot.originalUnitCost) > 0 && lot.originalStatus === 'MANUEL') {
              lot.unitCost = round4(Number(lot.originalUnitCost));
              lot.lotStatus = 'MANUEL';
              resolved = true;
            }
            if (!resolved) {
              if (runningExitCost > 0) {
                lot.unitCost = runningExitCost;
                lot.lotStatus = 'TAHMINI';
              } else if (runningPurchaseCost > 0) {
                lot.unitCost = runningPurchaseCost;
                lot.lotStatus = 'TAHMINI';
              } else {
                lot.unitCost = 0;
                lot.lotStatus = 'BELIRSIZ';
              }
            }
          }

          if (!lot.isSalesReturn && mov.tip === 'GIRIS' && lot.unitCost > 0) {
            runningPurchaseCost = lot.unitCost;
          }

          if (
            lot.originalUnitCost === null ||
            lot.originalUnitCost === undefined ||
            Math.abs(Number(lot.originalUnitCost) - lot.unitCost) > 0.00005 ||
            lot.originalStatus !== lot.lotStatus
          ) {
            inboundCostUpdates.push({
              id: lot.id,
              unitCost: lot.unitCost,
              status: lot.lotStatus,
            });
          }
          continue;
        }

        if (!OUTBOUND_TYPES.has(mov.tip)) continue;

        // Korunan (MANUEL veya kilitli dönem) çıkışların özetini mevcut tahsislerinden kaydet
        if (isProtectedOutbound(mov)) {
          const ex = existingAllocsByOut.get(mov.id) || [];
          const totalCost = round2(ex.reduce((s, a) => s + (Number(a.tutar) || 0), 0));
          const uCost = mov.miktarNum > 0 ? round4(totalCost / mov.miktarNum) : 0;
          const status = ex.some((a) => a.tahsis_tipi === 'MANUEL')
            ? 'MANUEL'
            : (mov.maliyet_durumu || 'KESIN');
          const summary = { unitCost: uCost, totalCost, status };
          outboundSummaryById.set(mov.id, summary);
          recordOutboundSummaryByFatura(mov.bagli_fatura_id, urunId, mov.miktarNum, totalCost, status);
          if (uCost > 0) runningExitCost = uCost;
          continue;
        }

        // Otomatik FIFO Tahsisi (Depo Bazlı)
        deleteOutIds.push(mov.id);
        let remainingNeed = mov.miktarNum;
        const allocs = [];
        const depoLots = lotsByDepo.get(mov.depo_id) || [];

        // Alış İadesi ise ve orijinal alış faturası biliniyorsa önce o alış partisinden düş!
        const isPurchaseReturn = Boolean(mov.af_tipi === 'IADE');
        if (isPurchaseReturn && mov.af_iade_ref) {
          const targetLots = depoLots.filter(
            (l) => l.bagliFaturaId === mov.af_iade_ref && l.remainingQty > EPS && l.dateKey <= mov.dateKey
          );
          for (const lot of targetLots) {
            if (remainingNeed <= EPS) break;
            const take = round6(Math.min(lot.remainingQty, remainingNeed));
            lot.remainingQty = round6(lot.remainingQty - take);
            remainingNeed = round6(remainingNeed - take);
            allocs.push({
              girisHareketId: lot.id,
              miktar: take,
              birimMaliyet: lot.unitCost,
              tutar: round2(take * lot.unitCost),
              tahsisTipi: lot.lotStatus === 'BELIRSIZ' ? 'BELIRSIZ' : (lot.lotStatus === 'TAHMINI' ? 'TAHMINI' : 'OTOMATIK_FIFO'),
              lotStatus: lot.lotStatus,
            });
          }
        }

        // Normal FIFO: Seçili depoda, çıkış tarihine kadar (dateKey <= mov.dateKey) girmiş en eski açık partilerden tüket
        for (const lot of depoLots) {
          if (remainingNeed <= EPS) break;
          if (lot.remainingQty <= EPS) continue;
          if (lot.dateKey > mov.dateKey) continue;

          const take = round6(Math.min(lot.remainingQty, remainingNeed));
          lot.remainingQty = round6(lot.remainingQty - take);
          remainingNeed = round6(remainingNeed - take);
          allocs.push({
            girisHareketId: lot.id,
            miktar: take,
            birimMaliyet: lot.unitCost,
            tutar: round2(take * lot.unitCost),
            tahsisTipi: lot.lotStatus === 'BELIRSIZ' ? 'BELIRSIZ' : (lot.lotStatus === 'TAHMINI' ? 'TAHMINI' : 'OTOMATIK_FIFO'),
            lotStatus: lot.lotStatus,
          });
        }

        // Yetersiz Stok (Eksi Stok): Başka depodan izinsiz düşme! Tahmini veya Belirsiz maliyet yaz ve diğer depo bilgisini raporla
        if (remainingNeed > EPS) {
          const fallbackCost = runningPurchaseCost > 0 ? runningPurchaseCost : lastKnownPurchaseCost;
          const fallbackType = fallbackCost > 0 ? 'TAHMINI' : 'BELIRSIZ';

          // Diğer depolarda uygun stok var mı kontrol et (sadece bilgi/öneri amaçlı)
          const otherWarehouses = [];
          for (const [dId, dLots] of lotsByDepo.entries()) {
            if (dId === mov.depo_id) continue;
            const avail = round6(
              dLots
                .filter((l) => l.remainingQty > EPS && l.dateKey <= mov.dateKey)
                .reduce((s, l) => s + l.remainingQty, 0)
            );
            if (avail > EPS) {
              otherWarehouses.push({ depoId: dId, availableQty: avail });
            }
          }

          allocs.push({
            girisHareketId: null,
            miktar: remainingNeed,
            birimMaliyet: fallbackCost,
            tutar: round2(remainingNeed * fallbackCost),
            tahsisTipi: fallbackType,
            lotStatus: fallbackType,
            aciklama: otherWarehouses.length > 0
              ? `Seçili depoda yetersiz stok (Diğer depolarda mevcut: ${otherWarehouses.map(w => w.availableQty).join('+')} birim)`
              : 'Yetersiz stok - eksi bakiye tahmini/belirsiz maliyet',
          });

          shortfallWarnings.push({
            cikisHareketId: mov.id,
            faturaId: mov.bagli_fatura_id,
            depoId: mov.depo_id,
            missingQty: remainingNeed,
            fallbackType,
            fallbackUnitCost: fallbackCost,
            otherWarehouses,
          });
        }

        // Kuruş yuvarlama kapaması ve çıkış özeti
        const totalCost = round2(allocs.reduce((s, a) => s + a.tutar, 0));
        const unitCost = mov.miktarNum > 0 ? round4(totalCost / mov.miktarNum) : 0;

        let outStatus = 'KESIN';
        if (allocs.some((a) => a.tahsisTipi === 'BELIRSIZ' || a.lotStatus === 'BELIRSIZ')) {
          outStatus = 'BELIRSIZ';
        } else if (allocs.some((a) => a.tahsisTipi === 'TAHMINI' || a.lotStatus === 'TAHMINI')) {
          outStatus = 'TAHMINI';
        }

        newAllocationsByOut.set(mov.id, allocs);
        const summary = { unitCost, totalCost, status: outStatus };
        outboundSummaryById.set(mov.id, summary);
        recordOutboundSummaryByFatura(mov.bagli_fatura_id, urunId, mov.miktarNum, totalCost, outStatus);
        if (unitCost > 0) runningExitCost = unitCost;

        // Eski kayıtlarda satis_birim_fiyat boşsa mevcut birim_fiyat'ı satış fiyatı olarak koru!
        const preservedSalesPrice =
          mov.satis_birim_fiyat !== null && mov.satis_birim_fiyat !== undefined
            ? Number(mov.satis_birim_fiyat)
            : (mov.tip === 'CIKIS' ? Number(mov.birim_fiyat) || 0 : null);

        outboundCostUpdates.push({
          id: mov.id,
          unitCost,
          totalCost,
          status: outStatus,
          satisBirimFiyat: preservedSalesPrice,
        });

        for (const a of allocs) {
          insertAllocStmts.push({
            sql: `INSERT INTO stok_lot_tahsisleri (
                    id, company_id, cikis_hareket_id, giris_hareket_id, urun_id, depo_id,
                    miktar, birim_maliyet, tutar, tahsis_tipi, iptal, aciklama
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
            args: [
              uuidv4(),
              companyId,
              mov.id,
              a.girisHareketId,
              urunId,
              mov.depo_id,
              a.miktar,
              a.birimMaliyet,
              a.tutar,
              a.tahsisTipi,
              a.aciklama || null,
            ]
          });
        }
      }

      if (!dryRun) {
        const batchStmts = [];

        if (deleteOutIds.length > 0) {
          // SQLite parametre limiti güvenliği için 100'lü gruplar halinde sil
          for (let i = 0; i < deleteOutIds.length; i += 100) {
            const chunk = deleteOutIds.slice(i, i + 100);
            const ph = chunk.map(() => '?').join(',');
            batchStmts.push({
              sql: `DELETE FROM stok_lot_tahsisleri WHERE company_id = ? AND cikis_hareket_id IN (${ph})`,
              args: [companyId, ...chunk]
            });
          }
        }

        for (const up of inboundCostUpdates) {
          batchStmts.push({
            sql: `UPDATE stok_hareketler SET birim_maliyet = ?, maliyet_durumu = ? WHERE id = ? AND company_id = ?`,
            args: [up.unitCost, up.status, up.id, companyId]
          });
        }

        for (const outUp of outboundCostUpdates) {
          batchStmts.push({
            sql: `UPDATE stok_hareketler
                  SET birim_maliyet = ?, maliyet_durumu = ?, satis_birim_fiyat = COALESCE(satis_birim_fiyat, ?)
                  WHERE id = ? AND company_id = ?`,
            args: [outUp.unitCost, outUp.status, outUp.satisBirimFiyat, outUp.id, companyId]
          });
        }

        batchStmts.push(...insertAllocStmts);

        if (batchStmts.length > 0) {
          await client.batch(batchStmts, 'write');
        }
      }

      return {
        urunId,
        urunAdi: product.urun_adi,
        dryRun,
        recalculatedOutbounds: outboundCostUpdates.length,
        updatedInbounds: inboundCostUpdates.length,
        allocationsCreated: insertAllocStmts.length,
        shortfallWarnings,
        outboundSummaries: Object.fromEntries(outboundSummaryById),
      };
    });
  }

  /**
   * Bir ürünün açık (veya tüm) alış partilerini kalan miktarlarıyla birlikte listeler (Parti Seçim Penceresi & Raporlar için)
   */
  async getProductLots(companyId, urunId, { depoId = null, onlyOpen = false } = {}) {
    let sql = `
      SELECT sh.id, sh.urun_id, sh.depo_id, sh.tip, sh.miktar, sh.birim_fiyat,
             sh.birim_maliyet, sh.maliyet_durumu, sh.tarih, sh.referans_no, sh.bagli_fatura_id, sh.kaynak_tipi,
             d.ad as depo_adi,
             af.fatura_no as alis_fatura_no, af.tedarikci_adi,
             fi.islem_no as faturasiz_no, fi.taraf_adi as faturasiz_taraf,
             COALESCE((
               SELECT SUM(t.miktar) FROM stok_lot_tahsisleri t
               WHERE t.company_id = sh.company_id AND t.giris_hareket_id = sh.id AND (t.iptal IS NULL OR t.iptal = 0)
             ), 0) as kullanilan_miktar
      FROM stok_hareketler sh
      LEFT JOIN stok_depolar d ON d.id = sh.depo_id AND d.company_id = sh.company_id
      LEFT JOIN alis_faturalari af ON af.id = sh.bagli_fatura_id AND af.company_id = sh.company_id
      LEFT JOIN faturasiz_islemler fi ON fi.id = sh.bagli_fatura_id AND fi.company_id = sh.company_id
      WHERE sh.company_id = ? AND sh.urun_id = ?
        AND sh.tip IN ('GIRIS', 'DEVIR', 'TRANSFER_GIRIS', 'SAYIM_GIRIS')
        AND (sh.iptal IS NULL OR sh.iptal = 0)
    `;
    const args = [companyId, urunId];
    if (depoId) {
      sql += ' AND sh.depo_id = ?';
      args.push(depoId);
    }
    sql += ' ORDER BY sh.tarih ASC, sh.rowid ASC';

    const rs = await client.execute({ sql, args });
    const mapped = rs.rows.map((r) => {
      const ilkMiktar = round6(Number(r.miktar) || 0);
      const kullanilan = round6(Number(r.kullanilan_miktar) || 0);
      const kalan = round6(Math.max(0, ilkMiktar - kullanilan));
      const birimMaliyet = round4(
        r.birim_maliyet !== null && r.birim_maliyet !== undefined
          ? Number(r.birim_maliyet)
          : (Number(r.birim_fiyat) || 0)
      );
      return {
        girisHareketId: r.id,
        urunId: r.urun_id,
        depoId: r.depo_id,
        depoAdi: r.depo_adi || '',
        tip: r.tip,
        kaynakTipi: r.kaynak_tipi || 'FATURA',
        tarih: r.tarih,
        belgeNo: r.alis_fatura_no || r.faturasiz_no || r.referans_no || '',
        tedarikciAdi: r.tedarikci_adi || r.faturasiz_taraf || (r.tip === 'DEVIR' ? 'Açılış / Devir' : ''),
        bagliFaturaId: r.bagli_fatura_id,
        ilkMiktar,
        kullanilanMiktar: kullanilan,
        kalanMiktar: kalan,
        birimMaliyet,
        kalanDeger: round2(kalan * birimMaliyet),
        toplamPartiDegeri: round2(ilkMiktar * birimMaliyet),
        maliyetDurumu: r.maliyet_durumu || 'KESIN',
      };
    });

    return onlyOpen ? mapped.filter((l) => l.kalanMiktar > EPS) : mapped;
  }

  /**
   * Manuel parti/maliyet seçimi veya tekrar Otomatik FIFO'ya dönüş (MANUEL kilit + Denetim kaydı)
   * mode: 'PARTI' | 'MANUEL_MALIYET' | 'OTOMATIK_FIFO'
   */
  async setManualAllocation(companyId, {
    cikisHareketId,
    mode,
    allocations = [],
    manualUnitCost = null,
    targetDepoId = null,
    approveCrossWarehouseTransfer = false,
    aciklama = '',
    user = null,
    forceClosedPeriod = false,
  }) {
    const movRs = await client.execute({
      sql: 'SELECT * FROM stok_hareketler WHERE id = ? AND company_id = ? AND (iptal IS NULL OR iptal = 0) LIMIT 1',
      args: [cikisHareketId, companyId]
    });
    const outMov = movRs.rows[0];
    if (!outMov) throw new Error('Çıkış stok hareketi bulunamadı.');
    if (!OUTBOUND_TYPES.has(outMov.tip)) throw new Error('Sadece çıkış hareketlerine maliyet tahsisi yapılabilir.');

    await this.assertPeriodOpen(companyId, outMov.tarih, forceClosedPeriod);

    return this.withProductLock(companyId, outMov.urun_id, async () => {
      const oldAllocRs = await client.execute({
        sql: 'SELECT * FROM stok_lot_tahsisleri WHERE company_id = ? AND cikis_hareket_id = ? AND (iptal IS NULL OR iptal = 0)',
        args: [companyId, cikisHareketId]
      });
      const oldSnapshot = {
        depoId: outMov.depo_id,
        birimMaliyet: outMov.birim_maliyet,
        maliyetDurumu: outMov.maliyet_durumu,
        allocations: oldAllocRs.rows,
      };

      const needQty = round6(Math.abs(Number(outMov.miktar) || 0));
      const effectiveDepoId = targetDepoId || outMov.depo_id;
      const stmts = [];

      // 1) OTOMATIK_FIFO'ya geri dönüş
      if (mode === 'OTOMATIK_FIFO') {
        stmts.push({
          sql: 'DELETE FROM stok_lot_tahsisleri WHERE company_id = ? AND cikis_hareket_id = ?',
          args: [companyId, cikisHareketId]
        });
        if (targetDepoId && targetDepoId !== outMov.depo_id) {
          stmts.push({
            sql: 'UPDATE stok_hareketler SET depo_id = ? WHERE id = ? AND company_id = ?',
            args: [targetDepoId, cikisHareketId, companyId]
          });
        }
        stmts.push({
          sql: `INSERT INTO stok_maliyet_denetim (
                  id, company_id, islem_tipi, urun_id, depo_id, cikis_hareket_id, fatura_id,
                  eski_deger_json, yeni_deger_json, kullanici_id, kullanici_adi, aciklama
                ) VALUES (?, ?, 'OTOMATIK_FIFO_DONUS', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            uuidv4(), companyId, outMov.urun_id, effectiveDepoId, cikisHareketId, outMov.bagli_fatura_id,
            JSON.stringify(oldSnapshot), JSON.stringify({ mode: 'OTOMATIK_FIFO', depoId: effectiveDepoId }),
            user?.id || null, user?.name || user?.tc || 'Sistem', aciklama || 'Otomatik FIFO sistemine dönüldü'
          ]
        });
        await client.batch(stmts, 'write');
      } else if (mode === 'MANUEL_MALIYET') {
        const uCost = round4(Math.max(0, Number(manualUnitCost) || 0));
        const tCost = round2(needQty * uCost);

        stmts.push(
          {
            sql: 'DELETE FROM stok_lot_tahsisleri WHERE company_id = ? AND cikis_hareket_id = ?',
            args: [companyId, cikisHareketId]
          },
          {
            sql: `INSERT INTO stok_lot_tahsisleri (
                    id, company_id, cikis_hareket_id, giris_hareket_id, urun_id, depo_id,
                    miktar, birim_maliyet, tutar, tahsis_tipi, iptal, aciklama
                  ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, 'MANUEL', 0, ?)`,
            args: [uuidv4(), companyId, cikisHareketId, outMov.urun_id, effectiveDepoId, needQty, uCost, tCost, aciklama || 'Manuel birim maliyet']
          },
          {
            sql: `UPDATE stok_hareketler
                  SET depo_id = ?, birim_maliyet = ?, maliyet_durumu = 'MANUEL',
                      satis_birim_fiyat = COALESCE(satis_birim_fiyat, birim_fiyat)
                  WHERE id = ? AND company_id = ?`,
            args: [effectiveDepoId, uCost, cikisHareketId, companyId]
          },
          {
            sql: `INSERT INTO stok_maliyet_denetim (
                    id, company_id, islem_tipi, urun_id, depo_id, cikis_hareket_id, fatura_id,
                    eski_deger_json, yeni_deger_json, kullanici_id, kullanici_adi, aciklama
                  ) VALUES (?, ?, 'MANUEL_MALIYET_ATAMA', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [
              uuidv4(), companyId, outMov.urun_id, effectiveDepoId, cikisHareketId, outMov.bagli_fatura_id,
              JSON.stringify(oldSnapshot), JSON.stringify({ mode, manualUnitCost: uCost, totalCost: tCost }),
              user?.id || null, user?.name || user?.tc || 'Sistem', aciklama || 'Manuel birim maliyet girildi'
            ]
          }
        );
        await client.batch(stmts, 'write');
      } else if (mode === 'PARTI') {
        if (!Array.isArray(allocations) || allocations.length === 0) {
          throw new Error('En az bir alış partisi seçilmelidir.');
        }

        const sumSelected = round6(allocations.reduce((s, a) => s + (Number(a.miktar) || 0), 0));
        if (Math.abs(sumSelected - needQty) > 0.0001) {
          throw new Error(`Seçilen parti miktarları toplamı (${sumSelected}) satış miktarına (${needQty}) eşit olmalıdır.`);
        }

        // Seçilen her partinin gerçek kalan miktarını kontrol et (bu çıkışın kendi eski tüketimini hariç tutarak!)
        const closedDate = forceClosedPeriod ? null : await this.getClosedPeriodDate(companyId);
        const outDateKey = toDateKey(outMov.tarih);
        const newAllocRows = [];
        let totalCost = 0;

        for (const sel of allocations) {
          const qty = round6(Number(sel.miktar) || 0);
          if (qty <= 0) continue;

          if (!sel.girisHareketId) {
            // Kısmi manuel maliyet satırı (partisiz)
            const uCost = round4(Math.max(0, Number(sel.birimMaliyet) || 0));
            const rowCost = round2(qty * uCost);
            totalCost = round2(totalCost + rowCost);
            newAllocRows.push({
              girisHareketId: null,
              depoId: effectiveDepoId,
              miktar: qty,
              birimMaliyet: uCost,
              tutar: rowCost,
            });
            continue;
          }

          const lotRs = await client.execute({
            sql: `SELECT sh.*
                  FROM stok_hareketler sh
                  WHERE sh.id = ? AND sh.company_id = ? AND sh.urun_id = ?
                    AND sh.tip IN ('GIRIS', 'DEVIR', 'TRANSFER_GIRIS', 'SAYIM_GIRIS')
                    AND (sh.iptal IS NULL OR sh.iptal = 0)
                  LIMIT 1`,
            args: [sel.girisHareketId, companyId, outMov.urun_id]
          });
          const lot = lotRs.rows[0];
          if (!lot) throw new Error(`Seçilen alış partisi (${sel.girisHareketId}) bulunamadı veya bu ürüne ait değil.`);

          const lotDateKey = toDateKey(lot.tarih);
          if (lotDateKey > outDateKey) {
            const err = new Error(`Gelecek tarihli alış partisi (${lotDateKey}) daha eski bir çıkış hareketine (${outDateKey}) tahsis edilemez.`);
            err.statusCode = 400;
            throw err;
          }

          // Başka çıkışların MANUEL tahsisleri ve kapalı dönemdeki OTOMATİK tahsisleri kilitli kabul edilir
          const otherAllocRs = await client.execute({
            sql: `SELECT t.miktar, t.tahsis_tipi, sh_out.tarih as cikis_tarih
                  FROM stok_lot_tahsisleri t
                  LEFT JOIN stok_hareketler sh_out ON sh_out.id = t.cikis_hareket_id AND sh_out.company_id = t.company_id
                  WHERE t.company_id = ? AND t.giris_hareket_id = ?
                    AND t.cikis_hareket_id != ? AND (t.iptal IS NULL OR t.iptal = 0)`,
            args: [companyId, sel.girisHareketId, cikisHareketId]
          });
          const lockedUsedQty = round6(
            otherAllocRs.rows
              .filter((a) => a.tahsis_tipi === 'MANUEL' || (closedDate && a.cikis_tarih && toDateKey(a.cikis_tarih) <= closedDate))
              .reduce((s, a) => s + (Number(a.miktar) || 0), 0)
          );

          const maxAvailAfterLocked = round6((Number(lot.miktar) || 0) - lockedUsedQty);
          if (qty > maxAvailAfterLocked + 0.0001) {
            throw new Error(`Seçilen partide yeterli miktar yok (Maksimum kullanılabilir: ${maxAvailAfterLocked}).`);
          }

          // Farklı depodaki bir parti seçildiyse: kullanıcı onayı olmadan başka depodan tüketme!
          let allocDepoId = effectiveDepoId;
          if (lot.depo_id !== effectiveDepoId) {
            if (!approveCrossWarehouseTransfer) {
              throw new Error('Seçilen parti farklı bir depoda. Başka depodan kullanım için onay (otomatik transfer) gereklidir.');
            }
            // Onaylıysa kaynak depodan hedef depoya otomatik maliyet-korumalı transfer hareketi oluştur!
            const trfOutId = uuidv4();
            const trfInId = uuidv4();
            const refNo = `TRA-OTO-${Date.now().toString().slice(-6)}`;
            const lotUnitCost = round4(
              lot.birim_maliyet !== null && lot.birim_maliyet !== undefined
                ? Number(lot.birim_maliyet)
                : (Number(lot.birim_fiyat) || 0)
            );
            const trfTotal = round2(qty * lotUnitCost);

            stmts.push(
              {
                sql: `INSERT INTO stok_hareketler (
                        id, urun_id, depo_id, tip, miktar, birim_fiyat, birim_maliyet, tutar, tarih,
                        aciklama, referans_no, bagli_hareket_id, maliyet_durumu, kaynak_tipi, company_id
                      ) VALUES (?, ?, ?, 'TRANSFER_CIKIS', ?, ?, ?, ?, ?, ?, ?, ?, 'MANUEL', 'TRANSFER', ?)`,
                args: [trfOutId, outMov.urun_id, lot.depo_id, qty, lotUnitCost, lotUnitCost, trfTotal, outMov.tarih, 'Onaylı Depolar Arası Parti Transferi (Çıkış)', refNo, trfInId, companyId]
              },
              {
                sql: `INSERT INTO stok_lot_tahsisleri (
                        id, company_id, cikis_hareket_id, giris_hareket_id, urun_id, depo_id,
                        miktar, birim_maliyet, tutar, tahsis_tipi, iptal, aciklama
                      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'MANUEL', 0, ?)`,
                args: [uuidv4(), companyId, trfOutId, lot.id, outMov.urun_id, lot.depo_id, qty, lotUnitCost, trfTotal, 'Onaylı diğer depo parti transferi']
              },
              {
                sql: `INSERT INTO stok_hareketler (
                        id, urun_id, depo_id, tip, miktar, birim_fiyat, birim_maliyet, tutar, tarih,
                        aciklama, referans_no, bagli_hareket_id, maliyet_durumu, kaynak_tipi, company_id
                      ) VALUES (?, ?, ?, 'TRANSFER_GIRIS', ?, ?, ?, ?, ?, ?, ?, ?, 'KESIN', 'TRANSFER', ?)`,
                args: [trfInId, outMov.urun_id, effectiveDepoId, qty, lotUnitCost, lotUnitCost, trfTotal, outMov.tarih, 'Onaylı Depolar Arası Parti Transferi (Giriş)', refNo, trfOutId, companyId]
              }
            );

            totalCost = round2(totalCost + trfTotal);
            newAllocRows.push({
              girisHareketId: trfInId,
              depoId: effectiveDepoId,
              miktar: qty,
              birimMaliyet: lotUnitCost,
              tutar: trfTotal,
            });
            continue;
          }

          const uCost = sel.birimMaliyet !== undefined && sel.birimMaliyet !== null
            ? round4(Number(sel.birimMaliyet))
            : round4(lot.birim_maliyet !== null && lot.birim_maliyet !== undefined ? Number(lot.birim_maliyet) : (Number(lot.birim_fiyat) || 0));
          const rowCost = round2(qty * uCost);
          totalCost = round2(totalCost + rowCost);

          newAllocRows.push({
            girisHareketId: lot.id,
            depoId: allocDepoId,
            miktar: qty,
            birimMaliyet: uCost,
            tutar: rowCost,
          });
        }

        const realizedUnitCost = needQty > 0 ? round4(totalCost / needQty) : 0;

        stmts.push({
          sql: 'DELETE FROM stok_lot_tahsisleri WHERE company_id = ? AND cikis_hareket_id = ?',
          args: [companyId, cikisHareketId]
        });

        for (const r of newAllocRows) {
          stmts.push({
            sql: `INSERT INTO stok_lot_tahsisleri (
                    id, company_id, cikis_hareket_id, giris_hareket_id, urun_id, depo_id,
                    miktar, birim_maliyet, tutar, tahsis_tipi, iptal, aciklama
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'MANUEL', 0, ?)`,
            args: [uuidv4(), companyId, cikisHareketId, r.girisHareketId, outMov.urun_id, r.depoId, r.miktar, r.birimMaliyet, r.tutar, aciklama || 'Manuel parti seçimi']
          });
        }

        stmts.push(
          {
            sql: `UPDATE stok_hareketler
                  SET depo_id = ?, birim_maliyet = ?, maliyet_durumu = 'MANUEL',
                      satis_birim_fiyat = COALESCE(satis_birim_fiyat, birim_fiyat)
                  WHERE id = ? AND company_id = ?`,
            args: [effectiveDepoId, realizedUnitCost, cikisHareketId, companyId]
          },
          {
            sql: `INSERT INTO stok_maliyet_denetim (
                    id, company_id, islem_tipi, urun_id, depo_id, cikis_hareket_id, fatura_id,
                    eski_deger_json, yeni_deger_json, kullanici_id, kullanici_adi, aciklama
                  ) VALUES (?, ?, 'MANUEL_PARTI_ATAMA', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [
              uuidv4(), companyId, outMov.urun_id, effectiveDepoId, cikisHareketId, outMov.bagli_fatura_id,
              JSON.stringify(oldSnapshot), JSON.stringify({ mode: 'PARTI', depoId: effectiveDepoId, realizedUnitCost, totalCost, allocations: newAllocRows }),
              user?.id || null, user?.name || user?.tc || 'Sistem', aciklama || 'Manuel parti tahsisi yapıldı'
            ]
          }
        );

        await client.batch(stmts, 'write');
      } else {
        throw new Error(`Geçersiz tahsis modu: ${mode}`);
      }
    });

    // Manuel değişiklik sonrası aynı ürünün diğer OTOMATIK_FIFO çıkışlarını yeniden dengele
    const recalcResult = await this.recalculateProductFifo(companyId, outMov.urun_id, {
      forceClosedPeriod,
    });
    return { success: true, recalcResult };
  }

  /**
   * Şirketteki mükerrer/benzer ürün kartlarını tespit eder (Aynı barkod veya normalize edilmiş aynı isim)
   */
  async findDuplicateProducts(companyId) {
    const rs = await client.execute({
      sql: `SELECT u.id, u.stok_kodu, u.barkod, u.urun_adi, u.urun_tipi, u.ana_birim, u.aktif,
                   (SELECT COUNT(*) FROM stok_hareketler h WHERE h.company_id = u.company_id AND h.urun_id = u.id AND (h.iptal IS NULL OR h.iptal = 0)) as hareket_sayisi
            FROM stok_urunler u
            WHERE u.company_id = ?`,
      args: [companyId]
    });

    const byName = new Map();
    const byBarcode = new Map();

    for (const p of rs.rows) {
      const norm = normalizeProductName(p.urun_adi);
      if (norm.length >= 2) {
        const arr = byName.get(norm) || [];
        arr.push(p);
        byName.set(norm, arr);
      }
      const bc = String(p.barkod || '').trim();
      if (bc) {
        const arr = byBarcode.get(bc) || [];
        arr.push(p);
        byBarcode.set(bc, arr);
      }
    }

    const groups = [];
    const seenKeys = new Set();

    for (const [norm, items] of byName.entries()) {
      if (items.length > 1) {
        const key = items.map((i) => i.id).sort().join('|');
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          groups.push({ reason: 'BENZER_ISIM', key: norm, products: items });
        }
      }
    }
    for (const [bc, items] of byBarcode.entries()) {
      if (items.length > 1) {
        const key = items.map((i) => i.id).sort().join('|');
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          groups.push({ reason: 'AYNI_BARKOD', key: bc, products: items });
        }
      }
    }

    return groups;
  }

  /**
   * Mükerrer ürün kartlarını ana üründe (targetUrunId) güvenle birleştirir ve FIFO'yu yeniden hesaplar
   */
  async mergeDuplicateProducts(companyId, { targetUrunId, sourceUrunIds = [], user = null }) {
    const cleanSources = sourceUrunIds.filter((id) => id && id !== targetUrunId);
    if (!targetUrunId || cleanSources.length === 0) {
      throw new Error('Birleştirilecek hedef ve kaynak ürünler seçilmelidir.');
    }

    const checkRs = await client.execute({
      sql: `SELECT id FROM stok_urunler WHERE company_id = ? AND id IN (${[targetUrunId, ...cleanSources].map(() => '?').join(',')})`,
      args: [companyId, targetUrunId, ...cleanSources]
    });
    if (checkRs.rows.length !== cleanSources.length + 1) {
      throw new Error('Ürünlerden bazıları bulunamadı veya şirket yetkiniz dışında.');
    }

    const ph = cleanSources.map(() => '?').join(',');
    const stmts = [
      { sql: `UPDATE stok_hareketler SET urun_id = ? WHERE company_id = ? AND urun_id IN (${ph})`, args: [targetUrunId, companyId, ...cleanSources] },
      { sql: `UPDATE stok_lot_tahsisleri SET urun_id = ? WHERE company_id = ? AND urun_id IN (${ph})`, args: [targetUrunId, companyId, ...cleanSources] },
      { sql: `UPDATE alis_faturalari SET urun_id = ? WHERE company_id = ? AND urun_id IN (${ph})`, args: [targetUrunId, companyId, ...cleanSources] },
      { sql: `UPDATE satis_faturalari SET urun_id = ? WHERE company_id = ? AND urun_id IN (${ph})`, args: [targetUrunId, companyId, ...cleanSources] },
      { sql: `UPDATE stok_sayim_kalemler SET urun_id = ? WHERE company_id = ? AND urun_id IN (${ph})`, args: [targetUrunId, companyId, ...cleanSources] },
      { sql: `UPDATE satis_maliyet_kalemleri SET urun_id = ? WHERE company_id = ? AND urun_id IN (${ph})`, args: [targetUrunId, companyId, ...cleanSources] },
      { sql: `UPDATE faturasiz_islem_kalemleri SET urun_id = ? WHERE company_id = ? AND urun_id IN (${ph})`, args: [targetUrunId, companyId, ...cleanSources] },
      { sql: `UPDATE stok_urunler SET aktif = 0 WHERE company_id = ? AND id IN (${ph})`, args: [companyId, ...cleanSources] },
      {
        sql: `INSERT INTO stok_maliyet_denetim (
                id, company_id, islem_tipi, urun_id, eski_deger_json, yeni_deger_json, kullanici_id, kullanici_adi, aciklama
              ) VALUES (?, ?, 'URUN_BIRLESTIRME', ?, ?, ?, ?, ?, ?)`,
        args: [
          uuidv4(), companyId, targetUrunId,
          JSON.stringify({ sourceUrunIds: cleanSources }),
          JSON.stringify({ targetUrunId }),
          user?.id || null, user?.name || user?.tc || 'Sistem',
          `${cleanSources.length} mükerrer ürün kartı birleştirildi`
        ]
      }
    ];

    await client.batch(stmts, 'write');
    const recalc = await this.recalculateProductFifo(companyId, targetUrunId, { forceClosedPeriod: true });
    return { success: true, mergedCount: cleanSources.length, recalc };
  }

  /**
   * Geçmiş Verilerin Taşınması (Aşama 2 altyapısı: Önce Dry-Run Önizleme + Bakiye Karşılaştırması, Onayla Gerçek Geçiş)
   */
  async migrateHistoricalFifo(companyId, { dryRun = true, user = null } = {}) {
    // 1) Geçiş öncesi ürün+depo stok miktar bakiyesi anlık görüntüsü
    const getBalances = async () => {
      const bRs = await client.execute({
        sql: `SELECT urun_id, depo_id,
                     ROUND(SUM(CASE WHEN tip IN ('GIRIS', 'DEVIR', 'TRANSFER_GIRIS', 'SAYIM_GIRIS') THEN miktar ELSE -miktar END), 6) as bakiye
              FROM stok_hareketler
              WHERE company_id = ? AND (iptal IS NULL OR iptal = 0)
              GROUP BY urun_id, depo_id`,
        args: [companyId]
      });
      const map = new Map();
      for (const r of bRs.rows) {
        map.set(`${r.urun_id}:${r.depo_id}`, Number(r.bakiye) || 0);
      }
      return map;
    };

    const beforeBalances = await getBalances();
    const duplicateGroups = await this.findDuplicateProducts(companyId);

    const pRs = await client.execute({
      sql: `SELECT DISTINCT urun_id FROM stok_hareketler WHERE company_id = ? AND (iptal IS NULL OR iptal = 0)`,
      args: [companyId]
    });

    const stats = {
      dryRun,
      totalProductsProcessed: 0,
      totalOutboundsProcessed: 0,
      statusCounts: { KESIN: 0, TAHMINI: 0, MANUEL: 0, BELIRSIZ: 0 },
      shortfallWarnings: [],
      duplicateProductGroups: duplicateGroups.length,
      balanceVerified: true,
      balanceMismatches: [],
    };

    for (const row of pRs.rows) {
      if (!row.urun_id) continue;
      const res = await this.recalculateProductFifo(companyId, row.urun_id, {
        dryRun,
        forceClosedPeriod: true,
      });
      if (res.skipped) continue;
      stats.totalProductsProcessed++;
      stats.totalOutboundsProcessed += res.recalculatedOutbounds;
      if (res.shortfallWarnings?.length) {
        stats.shortfallWarnings.push(...res.shortfallWarnings);
      }
      for (const sum of Object.values(res.outboundSummaries || {})) {
        const st = sum.status || 'KESIN';
        stats.statusCounts[st] = (stats.statusCounts[st] || 0) + 1;
      }
    }

    const afterBalances = await getBalances();
    for (const [key, beforeVal] of beforeBalances.entries()) {
      const afterVal = afterBalances.get(key) ?? 0;
      if (Math.abs(beforeVal - afterVal) > 0.0001) {
        stats.balanceVerified = false;
        stats.balanceMismatches.push({ key, beforeVal, afterVal });
      }
    }

    if (!dryRun) {
      await client.execute({
        sql: `INSERT INTO stok_maliyet_denetim (
                id, company_id, islem_tipi, yeni_deger_json, kullanici_id, kullanici_adi, aciklama
              ) VALUES (?, ?, 'GECMIS_VERI_FIFO_GECISI', ?, ?, ?, ?)`,
        args: [
          uuidv4(), companyId, JSON.stringify(stats),
          user?.id || null, user?.name || user?.tc || 'Sistem',
          'Geçmiş stok hareketleri FIFO maliyet tahsis geçişi tamamlandı'
        ]
      });
    }

    return stats;
  }
}

export const stockCostingService = new StockCostingService();
