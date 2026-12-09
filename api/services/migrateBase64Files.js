import { client } from '../db.js';
import { saveBase64File, isEphemeralFs } from './fileStorage.js';

let isMigrationRunning = false;

/**
 * Veritabanında Base64 olarak saklanan fatura ve dekontları YALNIZCA kalıcı disk (VM veya bağlı volume)
 * mevcutsa küçük paketler (LIMIT 25) halinde sunucu diskine taşır.
 * Cloud Run / App Engine / Vercel gibi geçici dosya sistemlerinde veri kaybını önlemek için çalışmaz.
 */
export async function runBase64DiskMigration(options = { logProgress: true }) {
  if (isEphemeralFs) {
    if (options.logProgress) {
      console.log('[Base64Migration] Geçici dosya sistemi algılandı (Cloud Run/Serverless). Veri kaybını önlemek için DB Base64 kayıtları korundu.');
    }
    return { status: 'skipped_ephemeral_fs' };
  }

  if (isMigrationRunning) {
    return { status: 'already_running' };
  }

  isMigrationRunning = true;
  const startTime = Date.now();
  const BATCH_SIZE = 25;

  try {
    let alisCount = 0;
    let satisCount = 0;
    let dekontCount = 0;

    // 1. ALIS FATURALARI - PDF & GÖRSELLER (RAM şişmesini önlemek için 25'erli paketler)
    while (true) {
      const alisRs = await client.execute(`
        SELECT id, company_id, fatura_no, muhasebe_kodu, pdf_dosya, pdf_dosya_adi
        FROM alis_faturalari
        WHERE (pdf_dosya LIKE 'data:%' OR (length(pdf_dosya) > 500 AND pdf_dosya NOT LIKE '/uploads/%' AND pdf_dosya NOT LIKE 'http%'))
        LIMIT ${BATCH_SIZE}
      `);
      if (!alisRs.rows || alisRs.rows.length === 0) break;

      let progressed = 0;
      for (const row of alisRs.rows) {
        try {
          const isExpense =
            (row.muhasebe_kodu && String(row.muhasebe_kodu).trim().startsWith('7')) ||
            /whatsapp|image|jpeg|jpg|png|fis/i.test(row.pdf_dosya_adi || '') ||
            (typeof row.pdf_dosya === 'string' && row.pdf_dosya.startsWith('data:image/'));
          const folder = isExpense ? 'fisler' : 'faturalar';
          const originalName = row.pdf_dosya_adi || (isExpense ? `fis_${row.fatura_no || row.id}.jpg` : `fatura_${row.fatura_no || row.id}.pdf`);
          const diskPath = saveBase64File(row.pdf_dosya, originalName, folder);
          if (diskPath && diskPath.startsWith('/uploads/')) {
            await client.execute({
              sql: 'UPDATE alis_faturalari SET pdf_dosya = ? WHERE id = ? AND company_id = ?',
              args: [diskPath, row.id, row.company_id]
            });
            alisCount++;
            progressed++;
          }
        } catch (itemErr) {
          console.error(`[Base64Migration] Alış faturası #${row.id} taşıma hatası:`, itemErr.message);
        }
      }
      if (progressed === 0) break;
    }

    // 2. SATIS FATURALARI - PDF
    while (true) {
      const satisRs = await client.execute(`
        SELECT id, company_id, fatura_no, pdf_dosya, pdf_dosya_adi
        FROM satis_faturalari
        WHERE (pdf_dosya LIKE 'data:%' OR (length(pdf_dosya) > 500 AND pdf_dosya NOT LIKE '/uploads/%' AND pdf_dosya NOT LIKE 'http%'))
        LIMIT ${BATCH_SIZE}
      `);
      if (!satisRs.rows || satisRs.rows.length === 0) break;

      let progressed = 0;
      for (const row of satisRs.rows) {
        try {
          const originalName = row.pdf_dosya_adi || `satis_${row.fatura_no || row.id}.pdf`;
          const diskPath = saveBase64File(row.pdf_dosya, originalName, 'faturalar');
          if (diskPath && diskPath.startsWith('/uploads/')) {
            await client.execute({
              sql: 'UPDATE satis_faturalari SET pdf_dosya = ? WHERE id = ? AND company_id = ?',
              args: [diskPath, row.id, row.company_id]
            });
            satisCount++;
            progressed++;
          }
        } catch (itemErr) {
          console.error(`[Base64Migration] Satış faturası #${row.id} taşıma hatası:`, itemErr.message);
        }
      }
      if (progressed === 0) break;
    }

    // 3. DEKONTLAR
    while (true) {
      const dekontAlisRs = await client.execute(`
        SELECT id, company_id, odeme_dekontu, odeme_dekontu_adi
        FROM alis_faturalari
        WHERE (odeme_dekontu LIKE 'data:%' OR (length(odeme_dekontu) > 500 AND odeme_dekontu NOT LIKE '/uploads/%' AND odeme_dekontu NOT LIKE 'http%'))
        LIMIT ${BATCH_SIZE}
      `);
      if (!dekontAlisRs.rows || dekontAlisRs.rows.length === 0) break;

      let progressed = 0;
      for (const row of dekontAlisRs.rows) {
        try {
          const diskPath = saveBase64File(row.odeme_dekontu, row.odeme_dekontu_adi || 'dekont.pdf', 'dekontlar');
          if (diskPath && diskPath.startsWith('/uploads/')) {
            await client.execute({
              sql: 'UPDATE alis_faturalari SET odeme_dekontu = ? WHERE id = ? AND company_id = ?',
              args: [diskPath, row.id, row.company_id]
            });
            dekontCount++;
            progressed++;
          }
        } catch (e) {
          console.error(`[Base64Migration] Dekont #${row.id} taşıma hatası:`, e.message);
        }
      }
      if (progressed === 0) break;
    }

    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    if (options.logProgress && (alisCount + satisCount + dekontCount > 0)) {
      console.log(`[Base64Migration] TAMAMLANDI (${duration}s): ${alisCount} alış, ${satisCount} satış, ${dekontCount} dekont taşındı.`);
    }

    return { success: true, duration: `${duration}s`, alisCount, satisCount, dekontCount };
  } catch (error) {
    console.error('[Base64Migration] Genel hata:', error);
    return { success: false, error: error.message };
  } finally {
    isMigrationRunning = false;
  }
}
