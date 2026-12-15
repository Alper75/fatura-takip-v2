import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// İzole geçici yerel SQLite veritabanı (Canlı Turso verisine ASLA dokunmaz!)
const tmpDbPath = path.join(os.tmpdir(), `fatura_fifo_test_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.db`);
process.env.TEST_SQLITE_URL = `file:${tmpDbPath.replace(/\\/g, '/')}`;

const { client, initDb } = await import('../api/db.js');
const { stockSyncService } = await import('../api/services/stockSyncService.js');
const { stockCostingService } = await import('../api/services/stockCostingService.js');

async function getNetStock(companyId, urunId, depoId = null) {
  let sql = `SELECT COALESCE(SUM(CASE WHEN tip IN ('GIRIS','DEVIR','TRANSFER_GIRIS','SAYIM_GIRIS') THEN miktar ELSE -miktar END), 0) as net
             FROM stok_hareketler WHERE company_id = ? AND urun_id = ? AND (iptal IS NULL OR iptal = 0)`;
  const args = [companyId, urunId];
  if (depoId) {
    sql += ' AND depo_id = ?';
    args.push(depoId);
  }
  const rs = await client.execute({ sql, args });
  return Number(rs.rows[0]?.net) || 0;
}

test.before(async () => {
  await initDb({ force: true });
  await client.batch([
    { sql: "INSERT OR IGNORE INTO companies (id, name, tax_no) VALUES (1, 'Test Firma A', '1111111111')", args: [] },
    { sql: "INSERT OR IGNORE INTO companies (id, name, tax_no) VALUES (2, 'Test Firma B', '2222222222')", args: [] },
    { sql: "INSERT INTO stok_depolar (id, kod, ad, varsayilan, aktif, company_id) VALUES ('depo-a', 'DEP-A', 'Merkez Depo', 1, 1, 1)", args: [] },
    { sql: "INSERT INTO stok_depolar (id, kod, ad, varsayilan, aktif, company_id) VALUES ('depo-b', 'DEP-B', 'Şube Depo', 0, 1, 1)", args: [] },
    { sql: "INSERT INTO stok_depolar (id, kod, ad, varsayilan, aktif, company_id) VALUES ('depo-c2', 'DEP-C2', 'Firma B Depo', 1, 1, 2)", args: [] },
  ], 'write');
});

test.after(async () => {
  try { client.close?.(); } catch {}
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try { if (fs.existsSync(tmpDbPath + suffix)) fs.unlinkSync(tmpDbPath + suffix); } catch {}
  }
});

test('Senaryo 1-3: Tek alış, çoklu alış, bir satışın birden fazla partiye bölünmesi ve satış fiyatı/maliyet ayrımı', async () => {
  await client.execute({
    sql: "INSERT INTO stok_urunler (id, stok_kodu, urun_adi, urun_tipi, ana_birim, aktif, company_id) VALUES ('u-1', 'STK-1', 'Ürün A', 'STOK', 'Adet', 1, 1)",
    args: []
  });

  // 3 Alış partisi: 10x100, 20x120, 15x140 (Prompt örneği ile birebir!)
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'alis-1', faturaTipi: 'alis', muhasebeKodu: '153.01', faturaTarihi: '2026-01-01', depoId: 'depo-a',
    items: [{ urunId: 'u-1', miktar: 10, birimFiyat: 100 }]
  });
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'alis-2', faturaTipi: 'alis', muhasebeKodu: '153.01', faturaTarihi: '2026-01-05', depoId: 'depo-a',
    items: [{ urunId: 'u-1', miktar: 20, birimFiyat: 120 }]
  });
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'alis-3', faturaTipi: 'alis', muhasebeKodu: '153.01', faturaTarihi: '2026-01-10', depoId: 'depo-a',
    items: [{ urunId: 'u-1', miktar: 15, birimFiyat: 140 }]
  });

  // Satış: 15 adet @ 180 TL satış fiyatı
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'satis-1', faturaTipi: 'satis', faturaTarihi: '2026-01-12', depoId: 'depo-a',
    items: [{ kalemRef: 'satis-1:L1', urunId: 'u-1', miktar: 15, birimFiyat: 180 }]
  });

  assert.equal(await getNetStock(1, 'u-1', 'depo-a'), 30);

  const outRs = await client.execute({
    sql: "SELECT * FROM stok_hareketler WHERE bagli_fatura_id = 'satis-1' AND company_id = 1",
    args: []
  });
  assert.equal(outRs.rows.length, 1);
  const outMov = outRs.rows[0];
  assert.equal(Number(outMov.satis_birim_fiyat), 180);
  assert.equal(Number(outMov.birim_maliyet), 106.6667); // 1600 / 15 = 106.6667
  assert.equal(outMov.maliyet_durumu, 'KESIN');

  const allocRs = await client.execute({
    sql: 'SELECT * FROM stok_lot_tahsisleri WHERE cikis_hareket_id = ? ORDER BY birim_maliyet ASC',
    args: [outMov.id]
  });
  assert.equal(allocRs.rows.length, 2);
  assert.equal(Number(allocRs.rows[0].miktar), 10);
  assert.equal(Number(allocRs.rows[0].tutar), 1000);
  assert.equal(Number(allocRs.rows[1].miktar), 5);
  assert.equal(Number(allocRs.rows[1].tutar), 600);

  const lots = await stockCostingService.getProductLots(1, 'u-1', { depoId: 'depo-a' });
  assert.equal(lots[0].kalanMiktar, 0);
  assert.equal(lots[1].kalanMiktar, 15);
  assert.equal(lots[2].kalanMiktar, 15);
});

test('Senaryo 4-6: Depo bazlı FIFO, seçili depoda yetersiz stok (izinsiz diğer depoya dokunmama) ve onaylı diğer depo kullanımı', async () => {
  await client.execute({
    sql: "INSERT INTO stok_urunler (id, stok_kodu, urun_adi, urun_tipi, ana_birim, aktif, company_id) VALUES ('u-depo', 'STK-DEP', 'Depo Ürünü', 'STOK', 'Adet', 1, 1)",
    args: []
  });

  // Depo A: 3 adet @ 50 TL, Depo B: 10 adet @ 80 TL
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'd-alis-a', faturaTipi: 'alis', muhasebeKodu: '153', faturaTarihi: '2026-02-01', depoId: 'depo-a',
    items: [{ urunId: 'u-depo', miktar: 3, birimFiyat: 50 }]
  });
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'd-alis-b', faturaTipi: 'alis', muhasebeKodu: '153', faturaTarihi: '2026-02-01', depoId: 'depo-b',
    items: [{ urunId: 'u-depo', miktar: 10, birimFiyat: 80 }]
  });

  // Depo A'dan 5 adet satış -> Depo B'den İZİNSİZ düşmemeli! 3 adet KESIN (50) + 2 adet TAHMINI
  const syncRes = await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'd-satis-1', faturaTipi: 'satis', faturaTarihi: '2026-02-05', depoId: 'depo-a',
    items: [{ urunId: 'u-depo', miktar: 5, birimFiyat: 120 }]
  });

  assert.equal(await getNetStock(1, 'u-depo', 'depo-b'), 10); // Depo B korundu!
  assert.equal(await getNetStock(1, 'u-depo', 'depo-a'), -2);
  assert.equal(syncRes.fifoSummaries[0].shortfallWarnings.length, 1);
  assert.equal(syncRes.fifoSummaries[0].shortfallWarnings[0].otherWarehouses[0].depoId, 'depo-b');

  const outMov = (await client.execute("SELECT * FROM stok_hareketler WHERE bagli_fatura_id = 'd-satis-1'")).rows[0];
  assert.equal(outMov.maliyet_durumu, 'TAHMINI');

  // Şimdi kullanıcı onayıyla (approveCrossWarehouseTransfer: true) eksik 2 adedi Depo B partisiyle karşıla!
  const lotsA = await stockCostingService.getProductLots(1, 'u-depo', { depoId: 'depo-a' });
  const lotsB = await stockCostingService.getProductLots(1, 'u-depo', { depoId: 'depo-b' });

  // Onaysız deneme reddedilmeli
  await assert.rejects(
    () => stockCostingService.setManualAllocation(1, {
      cikisHareketId: outMov.id,
      mode: 'PARTI',
      approveCrossWarehouseTransfer: false,
      allocations: [
        { girisHareketId: lotsA[0].girisHareketId, miktar: 3 },
        { girisHareketId: lotsB[0].girisHareketId, miktar: 2 },
      ]
    }),
    /farklı bir depoda/
  );

  // Onaylı deneme otomatik maliyet-korumalı transfer açıp MANUEL tahsis yapmalı!
  await stockCostingService.setManualAllocation(1, {
    cikisHareketId: outMov.id,
    mode: 'PARTI',
    approveCrossWarehouseTransfer: true,
    allocations: [
      { girisHareketId: lotsA[0].girisHareketId, miktar: 3 },
      { girisHareketId: lotsB[0].girisHareketId, miktar: 2 },
    ],
    user: { id: 1, name: 'Test Admin' }
  });

  assert.equal(await getNetStock(1, 'u-depo', 'depo-b'), 8);
  assert.equal(await getNetStock(1, 'u-depo', 'depo-a'), 0);
  const updatedOut = (await client.execute({ sql: 'SELECT * FROM stok_hareketler WHERE id = ?', args: [outMov.id] })).rows[0];
  assert.equal(updatedOut.maliyet_durumu, 'MANUEL');
  assert.equal(Number(updatedOut.birim_maliyet), 62); // (3*50 + 2*80) / 5 = 310 / 5 = 62
});

test('Senaryo 7-8: Hiç alışı olmayan eksi stok (BELIRSIZ) ve sonradan geriye tarihli alış girilince otomatik KESIN olması', async () => {
  await client.execute({
    sql: "INSERT INTO stok_urunler (id, stok_kodu, urun_adi, urun_tipi, ana_birim, aktif, company_id) VALUES ('u-neg', 'STK-NEG', 'Eksi Ürün', 'STOK', 'Adet', 1, 1)",
    args: []
  });

  // Hiç alış yokken 4 adet satış -> BELIRSIZ (0 maliyet)
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'neg-satis-1', faturaTipi: 'satis', faturaTarihi: '2026-03-10', depoId: 'depo-a',
    items: [{ urunId: 'u-neg', miktar: 4, birimFiyat: 250 }]
  });

  let out = (await client.execute("SELECT * FROM stok_hareketler WHERE bagli_fatura_id = 'neg-satis-1'")).rows[0];
  assert.equal(out.maliyet_durumu, 'BELIRSIZ');
  assert.equal(Number(out.birim_maliyet), 0);

  // Sonradan geriye tarihli (2026-03-01) 10 adet @ 150 TL alış giriliyor -> otomatik KESIN (150 TL) olmalı!
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'neg-alis-1', faturaTipi: 'alis', muhasebeKodu: '153', faturaTarihi: '2026-03-01', depoId: 'depo-a',
    items: [{ urunId: 'u-neg', miktar: 10, birimFiyat: 150 }]
  });

  out = (await client.execute("SELECT * FROM stok_hareketler WHERE bagli_fatura_id = 'neg-satis-1'")).rows[0];
  assert.equal(out.maliyet_durumu, 'KESIN');
  assert.equal(Number(out.birim_maliyet), 150);
  assert.equal(await getNetStock(1, 'u-neg', 'depo-a'), 6);
});

test('Senaryo 9-12: Manuel parti kilidinin korunması, faturanın tekrar kaydedilmesi, satır ekleme/değiştirme/silme (kalem_ref)', async () => {
  await client.execute({
    sql: "INSERT INTO stok_urunler (id, stok_kodu, urun_adi, urun_tipi, ana_birim, aktif, company_id) VALUES ('u-man', 'STK-MAN', 'Manuel Ürün', 'STOK', 'Adet', 1, 1)",
    args: []
  });
  await client.execute({
    sql: "INSERT INTO stok_urunler (id, stok_kodu, urun_adi, urun_tipi, ana_birim, aktif, company_id) VALUES ('u-man2', 'STK-MAN2', 'İkinci Ürün', 'STOK', 'Adet', 1, 1)",
    args: []
  });

  // 2 ayrı alış partisi: Parti 1 (10x100), Parti 2 (10x200)
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'm-alis-1', faturaTipi: 'alis', muhasebeKodu: '153', faturaTarihi: '2026-04-01', depoId: 'depo-a',
    items: [{ urunId: 'u-man', miktar: 10, birimFiyat: 100 }, { urunId: 'u-man2', miktar: 10, birimFiyat: 50 }]
  });
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'm-alis-2', faturaTipi: 'alis', muhasebeKodu: '153', faturaTarihi: '2026-04-05', depoId: 'depo-a',
    items: [{ urunId: 'u-man', miktar: 10, birimFiyat: 200 }]
  });

  // 2 satırlı satış faturası
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'm-satis-1', faturaTipi: 'satis', faturaTarihi: '2026-04-10', depoId: 'depo-a',
    items: [
      { kalemRef: 'L1', urunId: 'u-man', miktar: 4, birimFiyat: 300 },
      { kalemRef: 'L2', urunId: 'u-man2', miktar: 2, birimFiyat: 90 },
    ]
  });

  const l1Mov = (await client.execute("SELECT * FROM stok_hareketler WHERE bagli_fatura_id = 'm-satis-1' AND kalem_ref = 'L1'")).rows[0];
  assert.equal(Number(l1Mov.birim_maliyet), 100); // Otomatik FIFO 1. partiden aldı

  // Kullanıcı L1 satırını MANUEL olarak 2. partiye (200 TL) bağlıyor!
  const lots = await stockCostingService.getProductLots(1, 'u-man', { depoId: 'depo-a' });
  await stockCostingService.setManualAllocation(1, {
    cikisHareketId: l1Mov.id,
    mode: 'PARTI',
    allocations: [{ girisHareketId: lots[1].girisHareketId, miktar: 4 }],
    user: { id: 1, name: 'Admin' }
  });

  // Senaryo 10 & 12: Fatura tekrar kaydediliyor; L1 hiç değişmedi, L2 miktarı 2 -> 5 oldu!
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'm-satis-1', faturaTipi: 'satis', faturaTarihi: '2026-04-10', depoId: 'depo-a',
    items: [
      { kalemRef: 'L1', urunId: 'u-man', miktar: 4, birimFiyat: 310 }, // satış fiyatı değişse bile stok/parti aynı!
      { kalemRef: 'L2', urunId: 'u-man2', miktar: 5, birimFiyat: 90 },
    ]
  });

  // Mükerrer hareket oluşmamalı ve L1'in MANUEL 200 TL seçimi KORUNMALI!
  const activeMovs = (await client.execute("SELECT * FROM stok_hareketler WHERE bagli_fatura_id = 'm-satis-1' AND (iptal IS NULL OR iptal = 0)")).rows;
  assert.equal(activeMovs.length, 2);
  const l1After = activeMovs.find((m) => m.kalem_ref === 'L1');
  assert.equal(l1After.id, l1Mov.id);
  assert.equal(l1After.maliyet_durumu, 'MANUEL');
  assert.equal(Number(l1After.birim_maliyet), 200);
  assert.equal(await getNetStock(1, 'u-man2', 'depo-a'), 5); // 10 - 5 = 5

  // Geriye tarihli yeni ucuz alış girilse bile L1 MANUEL kilidi bozulmamalı!
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'm-alis-0', faturaTipi: 'alis', muhasebeKodu: '153', faturaTarihi: '2026-03-25', depoId: 'depo-a',
    items: [{ urunId: 'u-man', miktar: 5, birimFiyat: 70 }]
  });
  const l1StillManual = (await client.execute({ sql: 'SELECT * FROM stok_hareketler WHERE id = ?', args: [l1Mov.id] })).rows[0];
  assert.equal(l1StillManual.maliyet_durumu, 'MANUEL');
  assert.equal(Number(l1StillManual.birim_maliyet), 200);

  // Senaryo 11: L2 satırı faturadan siliniyor -> iptal=1 olmalı ve u-man2 stoğu 10'a geri dönmeli!
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'm-satis-1', faturaTipi: 'satis', faturaTarihi: '2026-04-10', depoId: 'depo-a',
    items: [{ kalemRef: 'L1', urunId: 'u-man', miktar: 4, birimFiyat: 310 }]
  });
  assert.equal(await getNetStock(1, 'u-man2', 'depo-a'), 10);
});

test('Senaryo 13-14: Satış iadesi (orijinal satış maliyetiyle geri alma) ve Alış iadesi (ilgili alış partisinden düşme)', async () => {
  // Satış İadesi: satis-1 (birim maliyet 106.6667, satış fiyatı 180) faturasından 3 adet iade geliyor
  await client.execute({
    sql: `INSERT INTO satis_faturalari (
            id, fatura_no, ad, soyad, kdv_orani, alinan_ucret, matrah, kdv_tutari,
            fatura_tipi, fatura_tarihi, odeme_durumu, olusturma_tarihi, iade_edilen_fatura_id, company_id
          ) VALUES ('satis-iade-1', 'SI-01', 'Test', 'Müşteri', 20, 648, 540, 108, 'IADE', '2026-01-15', 'odenmedi', '2026-01-15', 'satis-1', 1)`,
    args: []
  });
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'satis-iade-1', faturaTipi: 'satis', isIade: true, faturaTarihi: '2026-01-15', depoId: 'depo-a',
    items: [{ urunId: 'u-1', miktar: 3, birimFiyat: 180 }]
  });

  const retMov = (await client.execute("SELECT * FROM stok_hareketler WHERE bagli_fatura_id = 'satis-iade-1'")).rows[0];
  assert.equal(retMov.tip, 'GIRIS');
  // Satış fiyatı olan 180 DEĞİL, orijinal satışın FIFO maliyeti olan 106.6667 ile stoğa geri girmeli!
  assert.equal(Number(retMov.birim_maliyet), 106.6667);

  // Alış İadesi: alis-3 (140 TL'lik 3. parti) faturasına bağlı 5 adet alış iadesi -> 2. partiden değil, doğrudan 3. partiden düşmeli!
  await client.execute({
    sql: `INSERT INTO alis_faturalari (
            id, fatura_no, tedarikci_adi, toplam_tutar, kdv_orani, kdv_tutari, matrah,
            fatura_tipi, fatura_tarihi, odeme_durumu, olusturma_tarihi, muhasebe_kodu, iade_edilen_fatura_id, company_id
          ) VALUES ('alis-iade-1', 'AI-01', 'Tedarikçi', 840, 20, 140, 700, 'IADE', '2026-01-16', 'odenmedi', '2026-01-16', '153.01', 'alis-3', 1)`,
    args: []
  });
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'alis-iade-1', faturaTipi: 'alis', isIade: true, muhasebeKodu: '153.01', faturaTarihi: '2026-01-16', depoId: 'depo-a',
    items: [{ urunId: 'u-1', miktar: 5, birimFiyat: 140 }]
  });

  const pRetMov = (await client.execute("SELECT * FROM stok_hareketler WHERE bagli_fatura_id = 'alis-iade-1'")).rows[0];
  assert.equal(Number(pRetMov.birim_maliyet), 140);
  const lots = await stockCostingService.getProductLots(1, 'u-1', { depoId: 'depo-a' });
  const lot3 = lots.find((l) => l.bagliFaturaId === 'alis-3');
  assert.equal(lot3.kalanMiktar, 10); // 15 - 5 = 10!
});

test('Senaryo 15-18: Hizmet satışı (stok değişmez), Faturasız Alış/Satış, Alış Nakliye Ek Maliyeti ve Döviz/ÖTV', async () => {
  await client.execute({
    sql: "INSERT INTO stok_urunler (id, stok_kodu, urun_adi, urun_tipi, ana_birim, aktif, company_id) VALUES ('u-srv', 'SRV-1', 'Montaj Hizmeti', 'HIZMET', 'Adet', 1, 1)",
    args: []
  });
  await client.execute({
    sql: "INSERT INTO stok_urunler (id, stok_kodu, urun_adi, urun_tipi, ana_birim, aktif, company_id) VALUES ('u-fts', 'STK-FTS', 'Operasyonel Ürün', 'STOK', 'Adet', 1, 1)",
    args: []
  });

  // Senaryo 15: Hizmet satışı stok hareketi üretmemeli
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'srv-satis-1', faturaTipi: 'satis', faturaTarihi: '2026-05-01', depoId: 'depo-a',
    items: [{ urunId: 'u-srv', miktar: 2, birimFiyat: 1500 }]
  });
  assert.equal(await getNetStock(1, 'u-srv'), 0);
  const srvMovs = (await client.execute("SELECT * FROM stok_hareketler WHERE urun_id = 'u-srv'")).rows;
  assert.equal(srvMovs.length, 0);

  // Senaryo 16: Faturasız Alış (10 adet @ 80 TL) + Senaryo 18: 200 TL Alış Nakliyesi (birim başı +20 TL -> 100 TL!)
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'fts-alis-1', faturaTipi: 'alis', muhasebeKodu: '153', kaynakTipi: 'FATURASIZ',
    faturaTarihi: '2026-05-02', depoId: 'depo-a',
    items: [{ urunId: 'u-fts', miktar: 10, birimFiyat: 80, forceStock: true }]
  });

  await client.execute({
    sql: `INSERT INTO satis_maliyet_kalemleri (id, company_id, hedef_tipi, fatura_id, maliyet_turu, dagitim_yontemi, tutar)
          VALUES ('ek-1', 1, 'ALIS_PARTI', 'fts-alis-1', 'NAKLIYE', 'MIKTAR_ORANLI', 200)`,
    args: []
  });
  await stockCostingService.recalculateProductFifo(1, 'u-fts');

  // Dövizli + ÖTV'li Faturalı Alış: 10 adet @ 3 USD (Kur: 35 TL = 105 TL) + 50 TL ÖTV (+5 TL/birim) => 110 TL/birim!
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'fx-alis-1', faturaTipi: 'alis', muhasebeKodu: '153',
    paraBirimi: 'USD', dovizKuru: 35, otvTutari: 50,
    faturaTarihi: '2026-05-03', depoId: 'depo-a',
    items: [{ urunId: 'u-fts', miktar: 10, birimFiyat: 3 }]
  });

  // Senaryo 17: Faturasız Satış (15 adet -> 10x100 + 5x110 = 1550 TL maliyet!)
  await stockSyncService.syncInvoiceStockMovements(1, {
    faturaId: 'fts-satis-1', faturaTipi: 'satis', kaynakTipi: 'FATURASIZ',
    faturaTarihi: '2026-05-04', depoId: 'depo-a',
    items: [{ urunId: 'u-fts', miktar: 15, birimFiyat: 200 }]
  });

  const ftsOut = (await client.execute("SELECT * FROM stok_hareketler WHERE bagli_fatura_id = 'fts-satis-1'")).rows[0];
  assert.equal(Number(ftsOut.birim_maliyet), 103.3333); // 1550 / 15 = 103.3333
  assert.equal(await getNetStock(1, 'u-fts', 'depo-a'), 5);
});

test('Senaryo 19-20 & Ekler: Şirket izolasyonu, Kapanmış dönem engeli, Mükerrer ürün birleştirme ve Geçmiş veri Dry-Run bakiye doğrulaması', async () => {
  // Senaryo 19: Firma 2 aynı stok kodlu/isimli üründe Firma 1'in partilerini ASLA görmemeli!
  await client.execute({
    sql: "INSERT INTO stok_urunler (id, stok_kodu, urun_adi, urun_tipi, ana_birim, aktif, company_id) VALUES ('u-c2', 'STK-C2', 'Ürün A', 'STOK', 'Adet', 1, 2)",
    args: []
  });
  await stockSyncService.syncInvoiceStockMovements(2, {
    faturaId: 'c2-satis-1', faturaTipi: 'satis', faturaTarihi: '2026-01-20', depoId: 'depo-c2',
    items: [{ urunId: 'u-c2', miktar: 2, birimFiyat: 500 }]
  });
  const c2Out = (await client.execute("SELECT * FROM stok_hareketler WHERE bagli_fatura_id = 'c2-satis-1' AND company_id = 2")).rows[0];
  assert.equal(c2Out.maliyet_durumu, 'BELIRSIZ'); // Firma 1'deki Ürün A partilerine erişemedi!

  // Senaryo 20: Kapanmış dönem kilidi (2026-01-31 ve öncesi kilitleniyor)
  await client.execute({
    sql: "INSERT INTO stok_donem_kilitleri (id, company_id, bitis_tarihi, aciklama, aktif) VALUES ('kilit-1', 1, '2026-01-31', 'Ocak Kapanışı', 1)",
    args: []
  });

  await assert.rejects(
    () => stockSyncService.syncInvoiceStockMovements(1, {
      faturaId: 'kilitli-satis', faturaTipi: 'satis', faturaTarihi: '2026-01-25', depoId: 'depo-a',
      items: [{ urunId: 'u-1', miktar: 1, birimFiyat: 200 }]
    }),
    /Kapanmış dönem kilidi aktif/
  );

  // Kilidi kaldır
  await client.execute("UPDATE stok_donem_kilitleri SET aktif = 0 WHERE id = 'kilit-1'");

  // Mükerrer Ürün Tespiti & Birleştirme
  await client.execute({
    sql: "INSERT INTO stok_urunler (id, stok_kodu, urun_adi, urun_tipi, ana_birim, aktif, company_id) VALUES ('u-dup', 'STK-DUP', 'ürün a ', 'STOK', 'Adet', 1, 1)",
    args: []
  });
  const dups = await stockCostingService.findDuplicateProducts(1);
  assert.ok(dups.some((g) => g.products.some((p) => p.id === 'u-1') && g.products.some((p) => p.id === 'u-dup')));

  const mergeRes = await stockCostingService.mergeDuplicateProducts(1, {
    targetUrunId: 'u-1',
    sourceUrunIds: ['u-dup'],
  });
  assert.equal(mergeRes.mergedCount, 1);

  // Geçmiş Veri Taşıma Dry-Run & Gerçek Geçiş Bakiye Tutarlılık Testi
  const dryReport = await stockCostingService.migrateHistoricalFifo(1, { dryRun: true });
  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.balanceVerified, true);
  assert.equal(dryReport.balanceMismatches.length, 0);

  const realReport = await stockCostingService.migrateHistoricalFifo(1, { dryRun: false });
  assert.equal(realReport.dryRun, false);
  assert.equal(realReport.balanceVerified, true);
});
