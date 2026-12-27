import { useEffect, useRef, useState, useCallback } from 'react';
import { Camera, X, Zap, RefreshCw, Upload, CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface ReceiptCameraScannerModalProps {
  open: boolean;
  onClose: () => void;
  onCapture: (file: File) => void;
}

interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const DEFAULT_GUIDE: NormalizedRect = { x: 0.16, y: 0.08, w: 0.68, h: 0.80 };

/**
 * Küçük canvas üzerinde parlak termal fiş/Z raporu dikdörtgenini bulur.
 * Arka plandan (masa, klavye, koyu zemin) yeterince ayrışıyorsa bounding-box ve kilit güveni döner.
 */
function detectReceiptRect(
  video: HTMLVideoElement,
  sampleCanvas: HTMLCanvasElement
): { rect: NormalizedRect; locked: boolean; confidence: number } {
  const sw = 160;
  const sh = 120;
  if (sampleCanvas.width !== sw) sampleCanvas.width = sw;
  if (sampleCanvas.height !== sh) sampleCanvas.height = sh;
  const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || !video.videoWidth || !video.videoHeight) {
    return { rect: DEFAULT_GUIDE, locked: false, confidence: 0 };
  }

  ctx.drawImage(video, 0, 0, sw, sh);
  const { data } = ctx.getImageData(0, 0, sw, sh);

  // Merkez bölge ortalaması ile kenar (arka plan) ortalamasını kıyasla
  let borderSum = 0;
  let borderCnt = 0;
  const lum = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const i = (y * sw + x) * 4;
      const v = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      lum[y * sw + x] = v;
      if (x < 10 || x >= sw - 10 || y < 8 || y >= sh - 8) {
        borderSum += v;
        borderCnt++;
      }
    }
  }
  const borderAvg = borderCnt > 0 ? borderSum / borderCnt : 110;
  const threshold = Math.min(215, Math.max(125, borderAvg + 28));

  // Parlak (kağıt) piksellerin satır/sütun yoğunluklarına göre dikdörtgeni belirle
  let minX = sw;
  let maxX = 0;
  let minY = sh;
  let maxY = 0;
  let brightCount = 0;

  for (let y = 4; y < sh - 4; y++) {
    let rowBright = 0;
    let rowMinX = sw;
    let rowMaxX = 0;
    for (let x = 6; x < sw - 6; x++) {
      if (lum[y * sw + x] >= threshold) {
        rowBright++;
        if (x < rowMinX) rowMinX = x;
        if (x > rowMaxX) rowMaxX = x;
      }
    }
    // Satırda anlamlı bir kağıt genişliği varsa (>= 22px)
    if (rowBright >= 22) {
      brightCount += rowBright;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (rowMinX < minX) minX = rowMinX;
      if (rowMaxX > maxX) maxX = rowMaxX;
    }
  }

  if (maxX <= minX || maxY <= minY) {
    return { rect: DEFAULT_GUIDE, locked: false, confidence: 0 };
  }

  const w = (maxX - minX) / sw;
  const h = (maxY - minY) / sh;
  const boxArea = Math.max(0.01, w * h);
  const fillRatio = brightCount / (sw * sh * boxArea);

  const validSize = w >= 0.24 && w <= 0.92 && h >= 0.35 && h <= 0.94;
  const goodFill = fillRatio >= 0.55;
  const locked = validSize && goodFill;

  if (!locked) {
    return {
      rect: DEFAULT_GUIDE,
      locked: false,
      confidence: Math.round(Math.min(1, fillRatio) * 100),
    };
  }

  // Kenarlardan hiçbir rakam / Z no kesilmemesi için ufak güvenli pay (padding)
  const padX = 0.025;
  const padY = 0.025;
  const nx = Math.max(0, minX / sw - padX);
  const ny = Math.max(0, minY / sh - padY);
  const nw = Math.min(1 - nx, w + padX * 2);
  const nh = Math.min(1 - ny, h + padY * 2);

  return {
    rect: { x: nx, y: ny, w: nw, h: nh },
    locked: true,
    confidence: Math.min(99, Math.round(fillRatio * 100)),
  };
}

export function ReceiptCameraScannerModal({
  open,
  onClose,
  onCapture,
}: ReceiptCameraScannerModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sampleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fallbackInputRef = useRef<HTMLInputElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const steadyCountRef = useRef<number>(0);

  const [cameraError, setCameraError] = useState<string | null>(null);
  const [autoCapture, setAutoCapture] = useState<boolean>(true);
  const [detectedRect, setDetectedRect] = useState<NormalizedRect>(DEFAULT_GUIDE);
  const [isLocked, setIsLocked] = useState<boolean>(false);
  const [steadyProgress, setSteadyProgress] = useState<number>(0);
  const [capturing, setCapturing] = useState<boolean>(false);

  const stopCamera = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    steadyCountRef.current = 0;
    setSteadyProgress(0);
    setIsLocked(false);
  }, []);

  const captureFromRect = useCallback(
    async (rectToCrop: NormalizedRect) => {
      const video = videoRef.current;
      if (!video || !video.videoWidth || !video.videoHeight || capturing) return;
      setCapturing(true);
      try {
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        const sx = Math.max(0, Math.round(rectToCrop.x * vw));
        const sy = Math.max(0, Math.round(rectToCrop.y * vh));
        const sw = Math.max(100, Math.min(vw - sx, Math.round(rectToCrop.w * vw)));
        const sh = Math.max(100, Math.min(vh - sy, Math.round(rectToCrop.h * vh)));

        const out = document.createElement('canvas');
        out.width = sw;
        out.height = sh;
        const ctx = out.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);

        const blob = await new Promise<Blob | null>((resolve) =>
          out.toBlob((b) => resolve(b), 'image/jpeg', 0.92)
        );
        if (!blob) return;

        const file = new File([blob], `fis_kamera_${Date.now()}.jpg`, {
          type: 'image/jpeg',
        });
        stopCamera();
        onCapture(file);
        onClose();
      } finally {
        setCapturing(false);
      }
    },
    [capturing, onCapture, onClose, stopCamera]
  );

  const startCamera = useCallback(async () => {
    setCameraError(null);
    stopCamera();
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError('Bu tarayıcıda canlı kamera erişimi desteklenmiyor (HTTPS gerekebilir).');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      if (!sampleCanvasRef.current) {
        sampleCanvasRef.current = document.createElement('canvas');
      }

      timerRef.current = window.setInterval(() => {
        const v = videoRef.current;
        const sc = sampleCanvasRef.current;
        if (!v || !sc || v.readyState < 2) return;
        const result = detectReceiptRect(v, sc);
        setDetectedRect(result.rect);
        setIsLocked(result.locked);

        if (result.locked) {
          steadyCountRef.current += 1;
          const pct = Math.min(100, Math.round((steadyCountRef.current / 5) * 100));
          setSteadyProgress(pct);
          if (autoCapture && steadyCountRef.current >= 5) {
            void captureFromRect(result.rect);
          }
        } else {
          steadyCountRef.current = Math.max(0, steadyCountRef.current - 1);
          setSteadyProgress(Math.round((steadyCountRef.current / 5) * 100));
        }
      }, 220);
    } catch (err) {
      const msg = (err as Error)?.message || 'Kamera açılamadı.';
      setCameraError(`Kamera izni alınamadı: ${msg}`);
    }
  }, [autoCapture, captureFromRect, stopCamera]);

  useEffect(() => {
    if (open) {
      void startCamera();
    } else {
      stopCamera();
    }
    return () => stopCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const rectStyle = {
    left: `${detectedRect.x * 100}%`,
    top: `${detectedRect.y * 100}%`,
    width: `${detectedRect.w * 100}%`,
    height: `${detectedRect.h * 100}%`,
  };

  return (
    <div className="fixed inset-0 z-50 bg-black flex flex-col">
      {/* Üst Bar */}
      <div className="flex items-center justify-between px-4 py-3 bg-black/80 text-white z-20">
        <div className="flex items-center gap-2">
          <Camera className="w-5 h-5 text-emerald-400" />
          <span className="text-sm font-semibold">Akıllı Fiş / Z Raporu Kamera</span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setAutoCapture((v) => !v)}
            className={`flex items-center gap-1 text-xs px-2.5 py-1 rounded-full border transition ${
              autoCapture
                ? 'bg-emerald-600/30 border-emerald-400 text-emerald-200'
                : 'bg-slate-800 border-slate-600 text-slate-300'
            }`}
          >
            <Zap className="w-3.5 h-3.5" />
            Oto Çek: {autoCapture ? 'Açık' : 'Kapalı'}
          </button>
          <button
            type="button"
            onClick={() => {
              stopCamera();
              onClose();
            }}
            className="p-1.5 rounded-full hover:bg-white/10"
            aria-label="Kapat"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Kamera Alanı */}
      <div className="relative flex-1 overflow-hidden bg-black flex items-center justify-center">
        {cameraError ? (
          <div className="max-w-sm mx-4 p-5 rounded-xl bg-slate-900 border border-slate-700 text-center text-white space-y-3">
            <p className="text-sm text-amber-300">{cameraError}</p>
            <p className="text-xs text-slate-400">
              Telefonun kendi kamerasıyla çekip yüklemek için aşağıdaki butonu kullanabilirsiniz.
            </p>
            <div className="flex justify-center gap-2">
              <Button variant="outline" size="sm" onClick={() => void startCamera()}>
                <RefreshCw className="w-4 h-4 mr-1.5" />
                Tekrar Dene
              </Button>
              <Button
                size="sm"
                className="bg-emerald-600 hover:bg-emerald-700 text-white"
                onClick={() => fallbackInputRef.current?.click()}
              >
                <Upload className="w-4 h-4 mr-1.5" />
                Telefon Kamerasını Aç
              </Button>
            </div>
          </div>
        ) : (
          <>
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              className="w-full h-full object-cover"
            />

            {/* Otomatik Algılanan / Kılavuz Dikdörtgen */}
            <div
              className={`absolute pointer-events-none transition-all duration-150 rounded-lg ${
                isLocked
                  ? 'border-2 border-emerald-400 shadow-[0_0_0_9999px_rgba(0,0,0,0.50)]'
                  : 'border-2 border-dashed border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.45)]'
              }`}
              style={rectStyle}
            >
              {/* Köşe İşaretçileri */}
              <div className={`absolute -top-0.5 -left-0.5 w-6 h-6 border-t-4 border-l-4 rounded-tl ${isLocked ? 'border-emerald-400' : 'border-amber-300'}`} />
              <div className={`absolute -top-0.5 -right-0.5 w-6 h-6 border-t-4 border-r-4 rounded-tr ${isLocked ? 'border-emerald-400' : 'border-amber-300'}`} />
              <div className={`absolute -bottom-0.5 -left-0.5 w-6 h-6 border-b-4 border-l-4 rounded-bl ${isLocked ? 'border-emerald-400' : 'border-amber-300'}`} />
              <div className={`absolute -bottom-0.5 -right-0.5 w-6 h-6 border-b-4 border-r-4 rounded-br ${isLocked ? 'border-emerald-400' : 'border-amber-300'}`} />

              {/* Durum Etiketi */}
              <div className="absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap">
                <span
                  className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                    isLocked
                      ? 'bg-emerald-600 text-white'
                      : 'bg-black/70 text-white/90'
                  }`}
                >
                  {isLocked ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {autoCapture ? `Fiş yakalandı (%${steadyProgress})` : 'Fiş hazır — çekebilirsiniz'}
                    </>
                  ) : (
                    'Fiş veya Z raporunu çerçeve içine alın'
                  )}
                </span>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Alt Çekim Barı */}
      <div className="flex items-center justify-center gap-6 px-4 py-4 bg-black/85 z-20">
        <button
          type="button"
          onClick={() => fallbackInputRef.current?.click()}
          className="text-xs text-slate-300 hover:text-white flex flex-col items-center gap-1"
        >
          <Upload className="w-5 h-5" />
          Galeri
        </button>

        <button
          type="button"
          disabled={capturing || Boolean(cameraError)}
          onClick={() => void captureFromRect(detectedRect)}
          className={`w-16 h-16 rounded-full border-4 flex items-center justify-center transition ${
            isLocked
              ? 'border-emerald-400 bg-emerald-500 hover:bg-emerald-400'
              : 'border-white bg-white/90 hover:bg-white'
          } disabled:opacity-40`}
          aria-label="Fişi Yakala"
        >
          <div className={`w-12 h-12 rounded-full ${isLocked ? 'bg-white' : 'bg-slate-900/10'}`} />
        </button>

        <button
          type="button"
          onClick={() => {
            stopCamera();
            onClose();
          }}
          className="text-xs text-slate-300 hover:text-white flex flex-col items-center gap-1"
        >
          <X className="w-5 h-5" />
          İptal
        </button>
      </div>

      {/* Yedek native kamera / galeri inputu */}
      <input
        ref={fallbackInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) {
            stopCamera();
            onCapture(f);
            onClose();
          }
        }}
      />
    </div>
  );
}
