import * as pdfjsLib from 'pdfjs-dist';
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker';

let configured = false;

/**
 * PDF.js Web Worker kurulumu:
 * Vite `?worker` kullanarak worker dosyasını `.mjs` yerine standart `.js` olarak derler.
 * Böylece Ubuntu/Nginx varsayılan `mime.types` üzerinde `.mjs -> application/octet-stream`
 * hatası yüzünden oluşan "Failed to fetch dynamically imported module ... pdf.worker.min.mjs"
 * hatası sunucu ayarı değiştirmeye gerek kalmadan tamamen ortadan kalkar.
 */
export function ensurePdfJsWorker(): typeof pdfjsLib {
  if (!configured && typeof window !== 'undefined') {
    configured = true;
    try {
      pdfjsLib.GlobalWorkerOptions.workerPort = new PdfWorker();
    } catch {
      // Yedek: CDN üzerinden HTTPS ES modülü
      pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${pdfjsLib.version || '4.10.38'}/pdf.worker.min.mjs`;
    }
  }
  return pdfjsLib;
}

export { pdfjsLib };
