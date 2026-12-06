import QRCode from "qrcode";
import jsQR from "jsqr";

export async function renderQr(canvas: HTMLCanvasElement, text: string): Promise<void> {
  await QRCode.toCanvas(canvas, text, {
    errorCorrectionLevel: "M",
    margin: 2,
    scale: 6,
    color: { dark: "#0b0d12", light: "#ffffff" },
  });
}

interface DetectedBarcode {
  rawValue: string;
}

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<DetectedBarcode[]>;
}

type BarcodeDetectorCtor = new (options: { formats: string[] }) => BarcodeDetectorLike;

export interface QrScanner {
  stop(): void;
}

export async function startQrScan(video: HTMLVideoElement, onResult: (text: string) => void, onError: (message: string) => void): Promise<QrScanner> {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
    throw new Error("camera access is not available in this browser");
  }
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } }, audio: false });
  video.srcObject = stream;
  video.setAttribute("playsinline", "true");
  video.muted = true;
  await video.play();

  const Detector = (globalThis as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  const detector = Detector ? new Detector({ formats: ["qr_code"] }) : null;
  const scratch = document.createElement("canvas");
  const scratchContext = scratch.getContext("2d", { willReadFrequently: true });
  let running = true;
  let timer = 0;

  const stop = (): void => {
    running = false;
    window.clearTimeout(timer);
    for (const track of stream.getTracks()) {
      track.stop();
    }
    video.srcObject = null;
  };

  const loop = async (): Promise<void> => {
    if (!running) {
      return;
    }
    try {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        let found: string | null = null;
        if (detector) {
          const codes = await detector.detect(video);
          found = codes[0]?.rawValue ?? null;
        } else if (scratchContext) {
          scratch.width = video.videoWidth;
          scratch.height = video.videoHeight;
          scratchContext.drawImage(video, 0, 0);
          const image = scratchContext.getImageData(0, 0, scratch.width, scratch.height);
          found = jsQR(image.data, image.width, image.height, { inversionAttempts: "dontInvert" })?.data ?? null;
        }
        if (found) {
          stop();
          onResult(found);
          return;
        }
      }
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
    timer = window.setTimeout(() => {
      void loop();
    }, 180);
  };
  void loop();
  return { stop };
}
