import * as pdfjsLib from 'pdfjs-dist';

// PDF.js worker CDN fallback (same version as installed pdfjs-dist)
if (typeof window !== 'undefined' && !(pdfjsLib as any).GlobalWorkerOptions?.workerSrc) {
  (pdfjsLib as any).GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${(pdfjsLib as any).version || '4.10.38'}/pdf.worker.min.mjs`;
}

export interface PreprocessOptions {
  rotation?: 0 | 90 | 180 | 270;
  enhanceContrast?: boolean;
  maxDimension?: number;
}

export interface PreprocessedResult {
  ocrDataUrl: string;
  displayDataUrl: string;
  width: number;
  height: number;
}

export async function fileToDataUrl(file: File): Promise<string> {
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  if (isPdf) {
    return renderPdfFirstPageToDataUrl(file);
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Dosya okunamadı.'));
    reader.readAsDataURL(file);
  });
}

async function renderPdfFirstPageToDataUrl(file: File): Promise<string> {
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const page = await pdf.getPage(1);
  const viewport = page.getViewport({ scale: 2.0 });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas oluşturulamadı.');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas.toDataURL('image/jpeg', 0.92);
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Görsel yüklenemedi.'));
    img.src = src;
  });
}

/**
 * Termal fiş ve Z raporları için tarayıcı içi ön işleme:
 * - Döndürme (0/90/180/270)
 * - Boyut optimizasyonu (max 1800px)
 * - OCR kopyasında gri tonlama + adaptif kontrast güçlendirme
 */
export async function preprocessReceiptImage(
  sourceDataUrl: string,
  options: PreprocessOptions = {}
): Promise<PreprocessedResult> {
  const {
    rotation = 0,
    enhanceContrast = true,
    maxDimension = 1800,
  } = options;

  const img = await loadImage(sourceDataUrl);
  const swap = rotation === 90 || rotation === 270;
  let targetW = swap ? img.naturalHeight : img.naturalWidth;
  let targetH = swap ? img.naturalWidth : img.naturalHeight;

  // Küçük/dar termal fiş görsellerini Tesseract için en az ~1100px genişliğe ölçekle
  if (targetW < 1000 && targetH < 1600) {
    const upScale = Math.min(2.0, 1150 / Math.max(1, targetW));
    targetW = Math.round(targetW * upScale);
    targetH = Math.round(targetH * upScale);
  }

  if (targetW > maxDimension || targetH > maxDimension) {
    const scale = maxDimension / Math.max(targetW, targetH);
    targetW = Math.round(targetW * scale);
    targetH = Math.round(targetH * scale);
  }

  // 1) Temiz görüntüleme/arşiv kopyası
  const displayCanvas = document.createElement('canvas');
  displayCanvas.width = targetW;
  displayCanvas.height = targetH;
  const dCtx = displayCanvas.getContext('2d');
  if (!dCtx) throw new Error('Canvas bağlamı oluşturulamadı.');

  dCtx.fillStyle = '#ffffff';
  dCtx.fillRect(0, 0, targetW, targetH);
  dCtx.save();
  dCtx.translate(targetW / 2, targetH / 2);
  dCtx.rotate((rotation * Math.PI) / 180);
  const drawW = swap ? targetH : targetW;
  const drawH = swap ? targetW : targetH;
  dCtx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  dCtx.restore();

  const displayDataUrl = displayCanvas.toDataURL('image/jpeg', 0.86);

  if (!enhanceContrast) {
    return {
      ocrDataUrl: displayDataUrl,
      displayDataUrl,
      width: targetW,
      height: targetH,
    };
  }

  // 2) OCR için kenar boşluğu (24px beyaz çerçeve) + yumuşak kontrast & gri tonlama
  const pad = 24;
  const ocrCanvas = document.createElement('canvas');
  ocrCanvas.width = targetW + pad * 2;
  ocrCanvas.height = targetH + pad * 2;
  const oCtx = ocrCanvas.getContext('2d');
  if (!oCtx) {
    return { ocrDataUrl: displayDataUrl, displayDataUrl, width: targetW, height: targetH };
  }
  oCtx.fillStyle = '#ffffff';
  oCtx.fillRect(0, 0, ocrCanvas.width, ocrCanvas.height);
  oCtx.drawImage(displayCanvas, pad, pad);

  const imgData = oCtx.getImageData(pad, pad, targetW, targetH);
  const data = imgData.data;

  // Histogram ile 2. ve 98. yüzdelik parlaklık (gürültüye dayanıklı kontrast germe)
  let minL = 255;
  let maxL = 0;
  for (let i = 0; i < data.length; i += 4) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    if (lum < minL) minL = lum;
    if (lum > maxL) maxL = lum;
  }

  const range = Math.max(25, maxL - minL);
  const contrastFactor = 1.22;

  for (let i = 0; i < data.length; i += 4) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    let norm = ((lum - minL) / range) * 255;
    norm = (norm - 128) * contrastFactor + 128;
    if (norm > 222) norm = 255;
    const clamped = Math.max(0, Math.min(255, Math.round(norm)));
    data[i] = clamped;
    data[i + 1] = clamped;
    data[i + 2] = clamped;
  }

  oCtx.putImageData(imgData, pad, pad);
  const ocrDataUrl = ocrCanvas.toDataURL('image/png');

  return {
    ocrDataUrl,
    displayDataUrl,
    width: targetW,
    height: targetH,
  };
}
