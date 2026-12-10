import * as pdfjsLib from 'pdfjs-dist';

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
 * Masa/arka plan üzerindeki beyaz fiş kağıdının sınırlarını (bounding box) otomatik tespit eder.
 * Böylece ahşap masa/gölge gürültüsü OCR'ı bozmaz.
 */
function detectReceiptPaperBox(
  data: Uint8ClampedArray,
  w: number,
  h: number
): { x: number; y: number; cw: number; ch: number } | null {
  // Hızlı 2px adımlı tarama: beyaz/açık gri kağıt piksellerini işaretle (düşük doygunluk + yüksek parlaklık)
  const colBright = new Int32Array(w);
  const rowBright = new Int32Array(h);

  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const idx = (y * w + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC - minC;
      // Fiş kağıdı: parlak (lum >= 145) ve nötr renkli (sat <= 48)
      if (lum >= 145 && sat <= 48) {
        colBright[x]++;
        rowBright[y]++;
      }
    }
  }

  const minRowHits = Math.max(10, Math.floor((w / 2) * 0.22));
  const minColHits = Math.max(10, Math.floor((h / 2) * 0.22));

  let left = 0;
  while (left < w && colBright[left] < minColHits) left += 2;
  let right = w - 1;
  while (right > left && colBright[right] < minColHits) right -= 2;

  let top = 0;
  while (top < h && rowBright[top] < minRowHits) top += 2;
  let bottom = h - 1;
  while (bottom > top && rowBright[bottom] < minRowHits) bottom -= 2;

  const cw = right - left + 1;
  const ch = bottom - top + 1;
  const areaRatio = (cw * ch) / (w * h);

  // Sadece gerçek bir masa/arka plan çevresi varsa kırp (kağıt alanın %18-%94'ü arasındaysa)
  if (cw > w * 0.25 && ch > h * 0.25 && areaRatio >= 0.18 && areaRatio <= 0.94) {
    // Kağıt kenarındaki koyu gölgeyi atmak için %1.5 içe al
    const insetX = Math.round(cw * 0.015);
    const insetY = Math.round(ch * 0.01);
    return {
      x: Math.min(w - 1, left + insetX),
      y: Math.min(h - 1, top + insetY),
      cw: Math.max(50, cw - insetX * 2),
      ch: Math.max(50, ch - insetY * 2),
    };
  }
  return null;
}

/**
 * İntegral görüntü ile hızlı yerel adaptif temizleme (CamScanner / belge tarayıcı mantığı):
 * - Gölge, kağıt kırışıklığı ve arka yüz yazı sızmasını tamamen beyaza çevirir.
 * - Sadece yerel ortalamasından belirgin koyu olan gerçek mürekkebi net siyah yapar.
 */
function applyAdaptiveDocumentClean(
  ctx: CanvasRenderingContext2D,
  pad: number,
  w: number,
  h: number
) {
  const imgData = ctx.getImageData(pad, pad, w, h);
  const data = imgData.data;
  const total = w * h;
  const gray = new Uint8Array(total);
  const integral = new Float64Array((w + 1) * (h + 1));

  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    const rowOff = y * w;
    const intRow = (y + 1) * (w + 1);
    const prevIntRow = y * (w + 1);
    for (let x = 0; x < w; x++) {
      const idx = (rowOff + x) * 4;
      const lum = Math.round(0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]);
      gray[rowOff + x] = lum;
      rowSum += lum;
      integral[intRow + x + 1] = integral[prevIntRow + x + 1] + rowSum;
    }
  }

  // Büyük pencere yarıçapı (kalın TOPKDV / TOPLAM fontlarının içi boşalmasın, telefon gölgesi yumuşak temizlensin)
  const r = Math.max(28, Math.min(60, Math.round(Math.min(w, h) / 16)));

  for (let y = 0; y < h; y++) {
    const y1 = Math.max(0, y - r);
    const y2 = Math.min(h - 1, y + r);
    const rowOff = y * w;
    const iY1 = y1 * (w + 1);
    const iY2 = (y2 + 1) * (w + 1);

    for (let x = 0; x < w; x++) {
      const x1 = Math.max(0, x - r);
      const x2 = Math.min(w - 1, x + r);
      const area = (x2 - x1 + 1) * (y2 - y1 + 1);
      const sum =
        integral[iY2 + x2 + 1] -
        integral[iY1 + x2 + 1] -
        integral[iY2 + x1] +
        integral[iY1 + x1];
      const localMean = Math.max(40, sum / area);
      const lum = gray[rowOff + x];

      // Yumuşak aydınlatma normalizasyonu (Division-based illumination normalization):
      // Telefon gölgesi ve kağıt rengi eşitlenir, kalın siyah yazılar ve ince rakamlar bozulmaz.
      let norm = (lum / localMean) * 248;
      // Arka yüz soluk yazı sızmasını beyaza çek, gerçek mürekkebi netleştir
      if (norm >= 224) {
        norm = 255;
      } else {
        norm = (norm - 175) * 1.75 + 175;
      }
      const out = Math.max(0, Math.min(255, Math.round(norm)));

      const idx = (rowOff + x) * 4;
      data[idx] = out;
      data[idx + 1] = out;
      data[idx + 2] = out;
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(imgData, pad, pad);
}

/**
 * Termal fiş ve Z raporları için tarayıcı içi ön işleme:
 * - Döndürme (0/90/180/270)
 * - Masa/arka planı otomatik kırpma (kağıt tespiti)
 * - Boyut optimizasyonu
 * - OCR kopyasında adaptif yerel aydınlatma / arka yüz sızması temizleme
 */
export async function preprocessReceiptImage(
  sourceDataUrl: string,
  options: PreprocessOptions = {}
): Promise<PreprocessedResult> {
  const {
    rotation = 0,
    enhanceContrast = true,
    maxDimension = 2000,
  } = options;

  const img = await loadImage(sourceDataUrl);
  const swap = rotation === 90 || rotation === 270;
  let rotW = swap ? img.naturalHeight : img.naturalWidth;
  let rotH = swap ? img.naturalWidth : img.naturalHeight;

  if (rotW > maxDimension || rotH > maxDimension) {
    const scale = maxDimension / Math.max(rotW, rotH);
    rotW = Math.round(rotW * scale);
    rotH = Math.round(rotH * scale);
  }

  // 1) Döndürülmüş tam görsel
  const rotCanvas = document.createElement('canvas');
  rotCanvas.width = rotW;
  rotCanvas.height = rotH;
  const rCtx = rotCanvas.getContext('2d');
  if (!rCtx) throw new Error('Canvas bağlamı oluşturulamadı.');

  rCtx.fillStyle = '#ffffff';
  rCtx.fillRect(0, 0, rotW, rotH);
  rCtx.save();
  rCtx.translate(rotW / 2, rotH / 2);
  rCtx.rotate((rotation * Math.PI) / 180);
  const drawW = swap ? rotH : rotW;
  const drawH = swap ? rotW : rotH;
  rCtx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  rCtx.restore();

  const displayDataUrl = rotCanvas.toDataURL('image/jpeg', 0.86);

  // 2) Kağıt alanını otomatik kırp (masa/arka planı temizle)
  const fullData = rCtx.getImageData(0, 0, rotW, rotH).data;
  const box = enhanceContrast ? detectReceiptPaperBox(fullData, rotW, rotH) : null;
  const srcX = box ? box.x : 0;
  const srcY = box ? box.y : 0;
  const srcW = box ? box.cw : rotW;
  const srcH = box ? box.ch : rotH;

  // OCR için en az ~1150px genişlik hedefle (dar fişlerde okuma kalitesini ciddi artırır)
  let ocrW = srcW;
  let ocrH = srcH;
  if (ocrW < 1050 && ocrH < 1800) {
    const up = Math.min(2.0, 1200 / Math.max(1, ocrW));
    ocrW = Math.round(ocrW * up);
    ocrH = Math.round(ocrH * up);
  }

  const pad = 28;
  const ocrCanvas = document.createElement('canvas');
  ocrCanvas.width = ocrW + pad * 2;
  ocrCanvas.height = ocrH + pad * 2;
  const oCtx = ocrCanvas.getContext('2d');
  if (!oCtx) {
    return { ocrDataUrl: displayDataUrl, displayDataUrl, width: rotW, height: rotH };
  }

  oCtx.fillStyle = '#ffffff';
  oCtx.fillRect(0, 0, ocrCanvas.width, ocrCanvas.height);
  oCtx.drawImage(rotCanvas, srcX, srcY, srcW, srcH, pad, pad, ocrW, ocrH);

  if (enhanceContrast) {
    applyAdaptiveDocumentClean(oCtx, pad, ocrW, ocrH);
  }

  const ocrDataUrl = ocrCanvas.toDataURL('image/png');
  return {
    ocrDataUrl,
    displayDataUrl,
    width: rotW,
    height: rotH,
  };
}
