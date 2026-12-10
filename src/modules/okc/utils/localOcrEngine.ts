import { createWorker, PSM, type Worker } from 'tesseract.js';

let sharedWorker: Worker | null = null;
let workerInitPromise: Promise<Worker> | null = null;
let activeProgressCb: ((percent: number, statusText: string) => void) | null = null;

async function getOrCreateWorker(): Promise<Worker> {
  if (sharedWorker) return sharedWorker;
  if (workerInitPromise) return workerInitPromise;

  workerInitPromise = (async () => {
    const worker = await createWorker('tur', 1, {
      logger: (m) => {
        if (!activeProgressCb) return;
        const pct = typeof m.progress === 'number' ? Math.round(m.progress * 100) : 0;
        let label = 'Yerel OCR hazırlanıyor...';
        if (m.status === 'loading tesseract core') label = 'OCR motoru yükleniyor...';
        else if (m.status === 'initializing tesseract') label = 'OCR başlatılıyor...';
        else if (m.status === 'loading language traineddata') label = 'Türkçe dil paketi indiriliyor (ilk seferde)...';
        else if (m.status === 'initializing api') label = 'Türkçe OCR hazırlanıyor...';
        else if (m.status === 'recognizing text') label = `Metin okunuyor (%${pct})...`;
        activeProgressCb(pct, label);
      },
    });

    // Termal fiş ve Z raporları tek sütunlu dikey belgelerdir;
    // SINGLE_COLUMN modu satır ve sağdaki tutar hizasını çok daha yüksek doğrulukla okur.
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.SINGLE_COLUMN,
      preserve_interword_spaces: '1',
    });

    sharedWorker = worker;
    return worker;
  })();

  try {
    return await workerInitPromise;
  } catch (err) {
    workerInitPromise = null;
    sharedWorker = null;
    throw err;
  }
}

export interface LocalOcrResult {
  text: string;
  confidence: number; // 0 - 100
}

/**
 * Sıfır maliyetli tarayıcı içi Türkçe OCR (Tesseract.js WASM).
 * Hiçbir harici API'ye veri göndermez.
 */
export async function runLocalOcr(
  imageSource: string,
  onProgress?: (percent: number, statusText: string) => void
): Promise<LocalOcrResult> {
  activeProgressCb = onProgress || null;
  try {
    const worker = await getOrCreateWorker();
    const { data } = await worker.recognize(imageSource);
    const text = (data?.text || '').trim();
    const confidence = Math.max(0, Math.min(100, Math.round(Number(data?.confidence) || 0)));
    return { text, confidence };
  } finally {
    activeProgressCb = null;
  }
}

export async function terminateLocalOcrWorker(): Promise<void> {
  if (sharedWorker) {
    try {
      await sharedWorker.terminate();
    } catch {}
    sharedWorker = null;
    workerInitPromise = null;
  }
}
