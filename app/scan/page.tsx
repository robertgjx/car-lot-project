"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import Link from "next/link";
import { vehicles } from "@/app/lib/vehicles";
import { useLang } from "@/app/lib/LanguageContext";

/* =========================================================
   Types
   ========================================================= */
interface NHTSAResult { Variable: string; Value: string | null; }
interface DecodedVehicle {
  year: string; make: string; model: string; trim: string;
  engine: string; bodyStyle: string; driveType: string;
  transmission: string; doors: string; fuel: string;
}
type Mode = "idle" | "camera" | "photo" | "ocr" | "manual" | "loading" | "result" | "error";

/* =========================================================
   NHTSA
   ========================================================= */
function parseNHTSA(results: NHTSAResult[]): DecodedVehicle {
  const get = (label: string) => results.find((r) => r.Variable === label)?.Value || "";
  return {
    year: get("Model Year"), make: get("Make"), model: get("Model"), trim: get("Trim"),
    engine: [get("Displacement (L)") && `${get("Displacement (L)")}L`, get("Engine Number of Cylinders") && `${get("Engine Number of Cylinders")} cyl`].filter(Boolean).join(" "),
    bodyStyle: get("Body Class"), driveType: get("Drive Type"),
    transmission: get("Transmission Style"), doors: get("Doors"), fuel: get("Fuel Type - Primary"),
  };
}

/* =========================================================
   VIN check digit (position 9). Lets us reject misreads
   instead of looking up the wrong vehicle.
   ========================================================= */
const VIN_VALUES: Record<string, number> = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8,
  J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
};
const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
const VIN_CHARS = /^[A-HJ-NPR-Z0-9]{17}$/;

function isValidVIN(vin: string): boolean {
  if (!VIN_CHARS.test(vin)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const c = vin[i];
    const v = /[0-9]/.test(c) ? Number(c) : VIN_VALUES[c];
    if (v === undefined) return false;
    sum += v * VIN_WEIGHTS[i];
  }
  const r = sum % 11;
  return vin[8] === (r === 10 ? "X" : String(r));
}

// Position 10 is the model year, which can never be U, Z or 0
function plausible(vin: string): boolean {
  return VIN_CHARS.test(vin) && !/[UZ0]/.test(vin[9]);
}

// Pairs of characters OCR mixes up most often on VIN stickers and plates
const SWAPS: Record<string, string[]> = {
  "2": ["Z"], Z: ["2"], "5": ["S"], S: ["5"], "8": ["B"], B: ["8"],
  "0": ["D"], D: ["0"], "6": ["G"], G: ["6"], "1": ["L", "T"], L: ["1"],
  "7": ["T"], T: ["7", "1"], "4": ["A"], A: ["4"],
};

// If exactly ONE single-character swap makes the check digit pass, return it.
// Used only to pre-fill the box for the user to confirm, never to auto-lookup.
function suggestFix(vin: string): string | null {
  if (vin.length !== 17) return null;
  const fixes = new Set<string>();
  for (let i = 0; i < 17; i++) {
    for (const a of SWAPS[vin[i]] || []) {
      const v = vin.slice(0, i) + a + vin.slice(i + 1);
      if (plausible(v) && isValidVIN(v)) fixes.add(v);
    }
  }
  return fixes.size === 1 ? [...fixes][0] : null;
}

// VINs never contain I, O or Q, so those are always misreads of 1 / 0
function normalize(t: string) {
  return t.toUpperCase().replace(/[OQ]/g, "0").replace(/I/g, "1");
}

// Pull possible VINs out of messy OCR text, best candidates first:
//  tier 1: a single word that is exactly 17 characters
//  tier 2: neighbouring words that add up to 17 (OCR split the VIN)
//  tier 3: a 17 character window inside an 18-20 character word (junk stuck on)
function vinCandidates(text: string): string[][] {
  const t1: string[] = [], t2: string[] = [], t3: string[] = [];
  for (const line of text.split(/\n/)) {
    const words = line.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean)
      .filter((w) => w !== "VIN" && w !== "V1N")
      .map(normalize);
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w.length === 17) t1.push(w);
      if (w.length >= 18 && w.length <= 20) {
        for (let k = 0; k + 17 <= w.length; k++) t3.push(w.slice(k, k + 17));
      }
      let joined = w;
      for (let j = i + 1; j < words.length && joined.length < 17; j++) {
        joined += words[j];
        if (joined.length === 17) t2.push(joined);
      }
    }
  }
  return [t1, t2, t3];
}

// How much a string looks like a VIN (higher is better, -1 = not a VIN)
function vinScore(raw: string): number {
  const w = normalize(raw).replace(/[^A-Z0-9]/g, "");
  if (w.length < 15 || w.length > 19) return -1;
  const digits = (w.match(/[0-9]/g) || []).length;
  if (digits < 4) return -1; // "GVWRGAWRFRT..." style junk
  let score = Math.min(digits, 12);
  if (w.length === 17) score += 6;
  if (/[0-9]{4}$/.test(w)) score += 5; // last characters of a VIN are numbers
  if (w.length === 17 && plausible(w)) score += 3;
  if (w.length === 17 && plausible(w) && isValidVIN(w)) score += 100;
  return score;
}

// Returns a verified VIN, or a best guess the user can fix by hand
function findVIN(text: string): { vin: string; verified: boolean; score: number } | null {
  const [t1, t2, t3] = vinCandidates(text);
  const all = [...t1, ...t2, ...t3];
  for (const c of all) if (plausible(c) && isValidVIN(c)) return { vin: c, verified: true, score: 1000 };
  let best: { vin: string; verified: boolean; score: number } | null = null;
  for (const c of all) {
    const sc = vinScore(c);
    if (sc > 0 && (!best || sc > best.score)) best = { vin: c, verified: false, score: sc };
  }
  return best;
}

// Barcodes on imported cars often start with an extra "I"
function cleanBarcode(text: string): string | null {
  let t = text.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (t.length === 18 && t.startsWith("I")) t = t.slice(1);
  if (VIN_CHARS.test(t)) return t;
  const m = t.match(/[A-HJ-NPR-Z0-9]{17}/);
  return m ? m[0] : null;
}

/* =========================================================
   Image helpers
   ========================================================= */
// Map the on-screen guide box onto the real video pixels (video uses object-cover)
function guideRectInVideo(video: HTMLVideoElement, box: HTMLElement) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const vr = video.getBoundingClientRect();
  const br = box.getBoundingClientRect();
  const scale = Math.max(vr.width / vw, vr.height / vh);
  const offX = (vw * scale - vr.width) / 2;
  const offY = (vh * scale - vr.height) / 2;
  const pad = 0.15; // grab a little extra around the box
  const bw = br.width * (1 + pad), bh = br.height * (1 + pad * 3);
  const bx = br.left - vr.left - (bw - br.width) / 2;
  const by = br.top - vr.top - (bh - br.height) / 2;
  const x = Math.max(0, (bx + offX) / scale);
  const y = Math.max(0, (by + offY) / scale);
  return {
    x, y,
    w: Math.min(vw - x, bw / scale),
    h: Math.min(vh - y, bh / scale),
  };
}

// Grayscale + contrast stretch, optionally a hard black/white threshold
function prepForOCR(src: HTMLCanvasElement, threshold: boolean, targetWidth = 1600): HTMLCanvasElement {
  const scale = Math.min(4, Math.max(1, targetWidth / src.width));
  const c = document.createElement("canvas");
  c.width = Math.round(src.width * scale);
  c.height = Math.round(src.height * scale);
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, c.width, c.height);
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  const hist = new Array(256).fill(0);
  for (let i = 0; i < d.length; i += 4) {
    const g = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    d[i] = g; hist[g | 0]++;
  }
  // contrast stretch using 2nd and 98th percentile
  const total = c.width * c.height;
  let lo = 0, hi = 255, acc = 0;
  for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc > total * 0.02) { lo = i; break; } }
  acc = 0;
  for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc > total * 0.02) { hi = i; break; } }
  const range = Math.max(1, hi - lo);
  // Otsu threshold
  let t = 128;
  if (threshold) {
    let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = 0;
    for (let i = 0; i < 256; i++) {
      wB += hist[i]; if (!wB) continue;
      const wF = total - wB; if (!wF) break;
      sumB += i * hist[i];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) ** 2;
      if (between > best) { best = between; t = i; }
    }
  }
  for (let i = 0; i < d.length; i += 4) {
    let g = d[i];
    if (threshold) g = g > t ? 255 : 0;
    else g = Math.max(0, Math.min(255, ((g - lo) * 255) / range));
    d[i] = d[i + 1] = d[i + 2] = g;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

function cropCanvas(source: CanvasImageSource, x: number, y: number, w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = Math.round(w); c.height = Math.round(h);
  c.getContext("2d")!.drawImage(source, x, y, w, h, 0, 0, c.width, c.height);
  return c;
}

// Wait for React to mount a <video> after switching modes
async function waitForRef<T>(ref: { current: T | null }): Promise<T | null> {
  for (let i = 0; i < 40; i++) {
    if (ref.current) return ref.current;
    await new Promise((r) => setTimeout(r, 25));
  }
  return ref.current;
}

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

/* =========================================================
   Page
   ========================================================= */
export default function ScanPage() {
  const { lang } = useLang();
  const en = lang === "en";
  const [mode, setMode] = useState<Mode>("idle");
  const [vin, setVin] = useState("");
  const [manualInput, setManualInput] = useState("");
  const [decoded, setDecoded] = useState<DecodedVehicle | null>(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [ocrProgress, setOcrProgress] = useState(0);
  const [ocrStatus, setOcrStatus] = useState("");
  const [capturedImage, setCapturedImage] = useState<string | null>(null);
  const [torchOn, setTorchOn] = useState(false);
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [scanHint, setScanHint] = useState("");

  const videoRef = useRef<HTMLVideoElement>(null);
  const photoVideoRef = useRef<HTMLVideoElement>(null);
  const scanBoxRef = useRef<HTMLDivElement>(null);
  const photoBoxRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanningRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastReadRef = useRef<string>("");
  const ocrWorkerRef = useRef<any>(null);
  const ocrWorkerPromise = useRef<Promise<any> | null>(null);

  const txt = {
    title: en ? "VIN Scanner" : "Escáner de VIN",
    subtitle: en ? "Scan a barcode, snap a photo, or type the VIN." : "Escanea un código, toma una foto o escribe el VIN.",
    scanBtn: en ? "Scan Barcode" : "Escanear Código de Barras",
    photoBtn: en ? "Snap VIN Photo" : "Tomar Foto del VIN",
    manualBtn: en ? "Enter VIN Manually" : "Ingresar VIN Manual",
    placeholder: en ? "Enter 17-character VIN..." : "Ingresa el VIN de 17 caracteres...",
    lookupBtn: en ? "Look Up Vehicle" : "Buscar Vehículo",
    inInventory: en ? "✅ We have this vehicle in stock!" : "✅ ¡Tenemos este vehículo en inventario!",
    notInventory: en ? "This vehicle is not currently in our inventory." : "Este vehículo no está en nuestro inventario actualmente.",
    viewListing: en ? "View Our Listing →" : "Ver Nuestro Listado →",
    tryAnother: en ? "Scan Another" : "Escanear Otro",
    back: en ? "← Back" : "← Regresar",
    scanning: en ? "Fill the box with the barcode and hold steady" : "Llena el cuadro con el código de barras y no te muevas",
    photoPrompt: en ? "Line up the VIN inside the box, then tap Capture" : "Alinea el VIN dentro del cuadro y toca Capturar",
    captureBtn: en ? "📸 Capture" : "📸 Capturar",
    useCameraApp: en ? "Use my camera app instead" : "Usar la app de cámara",
    loading: en ? "Looking up vehicle..." : "Buscando vehículo...",
    cancel: en ? "Cancel" : "Cancelar",
    torch: en ? "Flashlight" : "Linterna",
    tip: en ? "Tip" : "Consejo",
    tipText: en
      ? "The VIN barcode is on the driver's door jamb sticker. The VIN plate is at the bottom of the windshield on the driver's side."
      : "El código de barras del VIN está en la etiqueta del marco de la puerta del conductor. La placa del VIN está abajo del parabrisas del lado del conductor.",
    slowHint: en
      ? "Not catching it? Move a little closer or farther, turn on the flashlight, or avoid glare."
      : "¿No lo detecta? Acércate o aléjate un poco, prende la linterna o evita el reflejo.",
    checkFixed: en
      ? "We read this from the photo and fixed one character that's easy to misread. Make sure it matches the vehicle, then tap Look Up."
      : "Leímos esto de la foto y corregimos un carácter fácil de confundir. Verifica que coincida con el vehículo y toca Buscar.",
    checkGuess: en
      ? "We read this from the photo but couldn't fully confirm it. Check it against the vehicle and fix any wrong characters."
      : "Leímos esto de la foto pero no pudimos confirmarlo. Compáralo con el vehículo y corrige cualquier error.",
  };

  /* ---------- camera ---------- */
  const stopCamera = useCallback(() => {
    scanningRef.current = false;
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    if (hintTimerRef.current) { clearTimeout(hintTimerRef.current); hintTimerRef.current = null; }
    if (streamRef.current) { streamRef.current.getTracks().forEach((t) => t.stop()); streamRef.current = null; }
    if (videoRef.current) videoRef.current.srcObject = null;
    if (photoVideoRef.current) photoVideoRef.current.srcObject = null;
    setTorchOn(false);
    setTorchAvailable(false);
    setScanHint("");
  }, []);

  useEffect(() => () => {
    stopCamera();
    ocrWorkerRef.current?.terminate?.();
  }, [stopCamera]);

  async function openCamera(video: HTMLVideoElement) {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      audio: false,
    });
    streamRef.current = stream;
    video.srcObject = stream;
    video.setAttribute("playsinline", "true");
    await video.play();

    // Continuous autofocus + flashlight where the phone supports it (mostly Android Chrome)
    const track = stream.getVideoTracks()[0];
    const caps: any = track.getCapabilities?.() || {};
    if (Array.isArray(caps.focusMode) && caps.focusMode.includes("continuous")) {
      try { await track.applyConstraints({ advanced: [{ focusMode: "continuous" } as any] }); } catch {}
    }
    if (caps.torch) setTorchAvailable(true);
  }

  async function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    try {
      await track.applyConstraints({ advanced: [{ torch: !torchOn } as any] });
      setTorchOn(!torchOn);
    } catch {}
  }

  /* ---------- barcode reader ---------- */
  async function makeBarcodeReader(): Promise<(src: HTMLCanvasElement) => Promise<string | null>> {
    // 1) Native BarcodeDetector (Android Chrome). Fast and very accurate.
    const BD = (window as any).BarcodeDetector;
    if (BD) {
      try {
        const supported: string[] = await BD.getSupportedFormats();
        const wanted = ["code_39", "code_128", "data_matrix", "qr_code", "pdf417"].filter((f) => supported.includes(f));
        if (wanted.length) {
          const detector = new BD({ formats: wanted });
          return async (canvas) => {
            const codes = await detector.detect(canvas);
            for (const c of codes) { const v = cleanBarcode(c.rawValue || ""); if (v) return v; }
            return null;
          };
        }
      } catch {}
    }

    // 2) zxing fallback (iPhone Safari). Only look for formats VINs actually use.
    const { BrowserMultiFormatReader } = await import("@zxing/browser");
    const { DecodeHintType, BarcodeFormat } = await import("@zxing/library");
    const hints = new Map();
    hints.set(DecodeHintType.POSSIBLE_FORMATS, [
      BarcodeFormat.CODE_39, BarcodeFormat.CODE_128, BarcodeFormat.DATA_MATRIX, BarcodeFormat.QR_CODE, BarcodeFormat.PDF_417,
    ]);
    hints.set(DecodeHintType.TRY_HARDER, true);
    const reader = new BrowserMultiFormatReader(hints);
    return async (canvas) => {
      try {
        // NOTE: decodeFromCanvas is synchronous and THROWS when nothing is found
        const result = reader.decodeFromCanvas(canvas);
        return cleanBarcode(result.getText());
      } catch {
        return null;
      }
    };
  }

  async function startCamera() {
    setMode("camera");
    setErrorMsg("");
    lastReadRef.current = "";
    const video = await waitForRef(videoRef);
    if (!video) return;

    try {
      await openCamera(video);
    } catch {
      stopCamera();
      setErrorMsg(en
        ? "Camera access denied. Go to Settings → Safari → Camera → Allow."
        : "Acceso denegado. Ve a Configuración → Safari → Cámara → Permitir.");
      setMode("error");
      return;
    }

    let decode: (c: HTMLCanvasElement) => Promise<string | null>;
    try {
      decode = await makeBarcodeReader();
    } catch {
      stopCamera();
      setMode("manual");
      setErrorMsg(en ? "Barcode scanning unavailable. Enter VIN manually." : "Escaneo no disponible. Ingresa el VIN manualmente.");
      return;
    }

    scanningRef.current = true;
    hintTimerRef.current = setTimeout(() => setScanHint(txt.slowHint), 8000);
    let frame = 0;

    const tick = async () => {
      if (!scanningRef.current || !videoRef.current) return;
      const v = videoRef.current;
      if (v.readyState >= 2 && v.videoWidth) {
        frame++;
        // Alternate between the guide box area (sharper, faster) and the full frame
        let canvas: HTMLCanvasElement;
        if (frame % 3 !== 0 && scanBoxRef.current) {
          const r = guideRectInVideo(v, scanBoxRef.current);
          canvas = cropCanvas(v, r.x, r.y, r.w, r.h);
        } else {
          canvas = cropCanvas(v, 0, 0, v.videoWidth, v.videoHeight);
        }
        const found = await decode(canvas);
        if (found && scanningRef.current) {
          // Accept right away if the check digit passes. Otherwise need the same read twice.
          if (isValidVIN(found) || lastReadRef.current === found) {
            if (navigator.vibrate) navigator.vibrate(80);
            stopCamera();
            lookupVIN(found);
            return;
          }
          lastReadRef.current = found;
        }
      }
      if (scanningRef.current) timerRef.current = setTimeout(tick, 120);
    };
    tick();
  }

  /* ---------- OCR ---------- */
  function getOcrWorker() {
    if (ocrWorkerRef.current) return Promise.resolve(ocrWorkerRef.current);
    if (ocrWorkerPromise.current) return ocrWorkerPromise.current;
    ocrWorkerPromise.current = (async () => {
      const Tesseract = await import("tesseract.js");
      const worker = await Tesseract.createWorker("eng", 1, {
        logger: (m: any) => {
          if (m.status === "recognizing text") setOcrProgress(Math.round(10 + m.progress * 90));
        },
      });
      await worker.setParameters({
        tessedit_char_whitelist: "ABCDEFGHJKLMNPRSTUVWXYZ0123456789",
        tessedit_pageseg_mode: Tesseract.PSM.SINGLE_LINE,
        preserve_interword_spaces: "0",
      } as any);
      ocrWorkerRef.current = worker;
      return worker;
    })();
    return ocrWorkerPromise.current;
  }

  async function startPhotoCamera() {
    setMode("photo");
    setCapturedImage(null);
    setErrorMsg("");
    getOcrWorker().catch(() => {}); // start loading the text reader in the background
    const video = await waitForRef(photoVideoRef);
    if (!video) return;
    try {
      await openCamera(video);
    } catch {
      stopCamera();
      setErrorMsg(en ? "Camera access denied." : "Acceso a cámara denegado.");
      setMode("error");
    }
  }

  // Reads a VIN from an image in up to 3 steps, stopping as soon as one passes the check digit:
  //  1) if it's already a tight crop of one line, read it as a single line
  //  2) read the whole image, find the words that look most like a VIN
  //  3) zoom in on just those words and read them again
  async function readVIN(base: HTMLCanvasElement, isLine: boolean): Promise<{ vin: string; verified: boolean; score: number } | null> {
    const worker = await getOcrWorker();
    const WL = "ABCDEFGHJKLMNPRSTUVWXYZ0123456789";
    let best: { vin: string; verified: boolean; score: number } | null = null;
    const keep = (h: ReturnType<typeof findVIN>) => { if (h && (!best || h.score > best.score)) best = h; return h?.verified; };
    let step = 0;
    const status = (total: number) => {
      step++;
      setOcrStatus(en ? `Reading VIN (step ${step} of ${total})...` : `Leyendo VIN (paso ${step} de ${total})...`);
    };
    const total = (isLine ? 2 : 0) + 2 * 4;

    const variants = [prepForOCR(base, false, isLine ? 1600 : 2000), prepForOCR(base, true, isLine ? 1600 : 2000)];

    if (isLine) {
      for (const v of variants) {
        status(total);
        await worker.setParameters({ tessedit_char_whitelist: WL, tessedit_pageseg_mode: "7" } as any);
        const { data } = await worker.recognize(v);
        if (keep(findVIN(data.text || ""))) return best;
      }
    }

    for (const v of variants) {
      status(total);
      await worker.setParameters({ tessedit_char_whitelist: "", tessedit_pageseg_mode: "11" } as any);
      const { data } = await worker.recognize(v, {}, { text: true, blocks: true } as any);
      if (keep(findVIN(data.text || ""))) return best;

      // Collect words with their position, then score single words and runs of 2-3 words on the same line
      type T = { text: string; x0: number; y0: number; x1: number; y1: number; score: number };
      const targets: T[] = [];
      for (const block of (data as any).blocks || []) {
        for (const para of block.paragraphs || []) {
          for (const line of para.lines || []) {
            const words = (line.words || []) as any[];
            for (let i = 0; i < words.length; i++) {
              let text = "";
              let bb = { ...words[i].bbox };
              for (let j = i; j < Math.min(words.length, i + 3); j++) {
                text += String(words[j].text).toUpperCase().replace(/[^A-Z0-9]/g, "");
                bb = { x0: Math.min(bb.x0, words[j].bbox.x0), y0: Math.min(bb.y0, words[j].bbox.y0), x1: Math.max(bb.x1, words[j].bbox.x1), y1: Math.max(bb.y1, words[j].bbox.y1) };
                const sc = vinScore(text);
                if (sc > 0) targets.push({ text, ...bb, score: sc });
              }
            }
          }
        }
      }
      targets.sort((p, q) => q.score - p.score);

      // Zoom in on the top 3 and read each as one clean line
      for (const t of targets.slice(0, 3)) {
        status(total);
        const h = t.y1 - t.y0, w = t.x1 - t.x0;
        const x = Math.max(0, t.x0 - h * 0.6), y = Math.max(0, t.y0 - h * 0.5);
        const crop = cropCanvas(v, x, y, Math.min(v.width - x, w + h * 1.2), Math.min(v.height - y, h * 2));
        await worker.setParameters({ tessedit_char_whitelist: WL, tessedit_pageseg_mode: "7" } as any);
        const { data: d2 } = await worker.recognize(prepForOCR(crop, false, 1400));
        if (keep(findVIN(d2.text || ""))) return best;
        const { data: d3 } = await worker.recognize(prepForOCR(crop, true, 1400));
        if (keep(findVIN(d3.text || ""))) return best;
      }
    }
    return best;
  }

  async function runOCR(base: HTMLCanvasElement, isLine: boolean) {
    setMode("ocr");
    setOcrProgress(5);
    setOcrStatus(en ? "Loading text reader..." : "Cargando lector de texto...");
    try {
      const hit = await readVIN(base, isLine);
      if (hit?.verified) { lookupVIN(hit.vin); return; }
      setMode("manual");
      if (hit) {
        const fixed = suggestFix(hit.vin);
        setManualInput(fixed || hit.vin);
        setErrorMsg(fixed ? txt.checkFixed : txt.checkGuess);
      } else {
        setErrorMsg(en
          ? "Couldn't read a VIN from the photo. Get closer so the VIN fills the box, avoid glare, or enter it manually."
          : "No se encontró un VIN en la foto. Acércate para que el VIN llene el cuadro, evita el reflejo o ingrésalo manualmente.");
      }
    } catch {
      setMode("manual");
      setErrorMsg(en ? "OCR failed. Please enter the VIN manually." : "Error al leer. Ingresa el VIN manualmente.");
    }
  }

  async function captureAndOCR() {
    const video = photoVideoRef.current;
    if (!video || !video.videoWidth) return;
    const full = cropCanvas(video, 0, 0, video.videoWidth, video.videoHeight);
    const r = photoBoxRef.current ? guideRectInVideo(video, photoBoxRef.current) : { x: 0, y: 0, w: full.width, h: full.height };
    const roi = cropCanvas(full, r.x, r.y, r.w, r.h);
    setCapturedImage(roi.toDataURL("image/jpeg", 0.9));
    stopCamera();

    // A door sticker photo might also have a readable barcode, try that first
    try {
      const decode = await makeBarcodeReader();
      const bc = (await decode(roi)) || (await decode(full));
      if (bc && isValidVIN(bc)) { lookupVIN(bc); return; }
    } catch {}

    runOCR(roi, true);
  }

  // Photo from the phone's own camera app: full resolution and real autofocus
  async function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    stopCamera();
    getOcrWorker().catch(() => {});
    try {
      const img = await loadImage(file);
      const maxSide = 2400;
      const s = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      const full = document.createElement("canvas");
      full.width = Math.round(img.naturalWidth * s);
      full.height = Math.round(img.naturalHeight * s);
      full.getContext("2d")!.drawImage(img, 0, 0, full.width, full.height);
      setCapturedImage(full.toDataURL("image/jpeg", 0.8));

      try {
        const decode = await makeBarcodeReader();
        const bc = await decode(full);
        if (bc && isValidVIN(bc)) { lookupVIN(bc); return; }
      } catch {}

      runOCR(full, false);
    } catch {
      setMode("manual");
      setErrorMsg(en ? "Couldn't open that photo. Enter the VIN manually." : "No se pudo abrir la foto. Ingresa el VIN manualmente.");
    }
  }

  /* ---------- lookup ---------- */
  async function lookupVIN(v: string) {
    setVin(v);
    setMode("loading");
    try {
      const res = await fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/decodevin/${v}?format=json`);
      const data = await res.json();
      const parsed = parseNHTSA(data.Results);
      if (!parsed.make || !parsed.year) {
        setManualInput(v);
        setErrorMsg(en ? "That VIN didn't match a vehicle. Double check it and fix any wrong characters." : "Ese VIN no coincide con un vehículo. Revísalo y corrige cualquier error.");
        setMode("manual"); return;
      }
      setDecoded(parsed);
      setMode("result");
    } catch {
      setErrorMsg(en ? "Network error. Check your connection." : "Error de red. Verifica tu conexión.");
      setMode("error");
    }
  }

  function reset() {
    stopCamera();
    setMode("idle"); setVin(""); setManualInput(""); setDecoded(null);
    setErrorMsg(""); setOcrProgress(0); setOcrStatus(""); setCapturedImage(null);
  }

  const inventoryMatch = vin ? vehicles.find((v) => v.vin?.toUpperCase() === vin.toUpperCase()) : null;
  const rows = decoded ? [
    { label: en ? "Year" : "Año", value: decoded.year },
    { label: en ? "Make" : "Marca", value: decoded.make },
    { label: en ? "Model" : "Modelo", value: decoded.model },
    { label: en ? "Trim" : "Versión", value: decoded.trim },
    { label: en ? "Engine" : "Motor", value: decoded.engine },
    { label: en ? "Body Style" : "Carrocería", value: decoded.bodyStyle },
    { label: en ? "Drive Type" : "Tracción", value: decoded.driveType },
    { label: en ? "Transmission" : "Transmisión", value: decoded.transmission },
    { label: en ? "Doors" : "Puertas", value: decoded.doors },
    { label: en ? "Fuel" : "Combustible", value: decoded.fuel },
  ].filter((r) => r.value) : [];

  const manualValid = manualInput.length === 17 && isValidVIN(manualInput);

  const corners = (color: string) => (
    <>
      <div className={`absolute top-0 left-0 w-6 h-6 border-t-4 border-l-4 ${color} rounded-tl-md`} />
      <div className={`absolute top-0 right-0 w-6 h-6 border-t-4 border-r-4 ${color} rounded-tr-md`} />
      <div className={`absolute bottom-0 left-0 w-6 h-6 border-b-4 border-l-4 ${color} rounded-bl-md`} />
      <div className={`absolute bottom-0 right-0 w-6 h-6 border-b-4 border-r-4 ${color} rounded-br-md`} />
    </>
  );

  const torchButton = torchAvailable && (
    <button onClick={toggleTorch}
      className={`absolute top-3 right-3 px-3 py-2 rounded-full text-sm font-semibold backdrop-blur transition ${torchOn ? "bg-yellow-300 text-gray-900" : "bg-black/50 text-white"}`}>
      🔦 {txt.torch}
    </button>
  );

  return (
    <main className="min-h-screen bg-white text-gray-900 px-4 py-6 max-w-lg mx-auto">
      <input ref={fileInputRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={handleFile} />

      {/* Header */}
      <div className="flex items-center gap-3 mb-6">
        <Link href="/" className="text-gray-400 hover:text-gray-700 transition">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="15 18 9 12 15 6"/>
          </svg>
        </Link>
        <div>
          <h1 className="text-2xl font-extrabold text-gray-900">{txt.title}</h1>
          <p className="text-sm text-gray-500 mt-0.5">{txt.subtitle}</p>
        </div>
      </div>

      {/* IDLE */}
      {mode === "idle" && (
        <div className="flex flex-col gap-3">
          <button onClick={startCamera}
            className="w-full flex items-center justify-center gap-3 bg-red-600 hover:bg-red-700 active:bg-red-800 text-white font-bold py-5 rounded-2xl text-lg transition shadow-md">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/>
              <path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/>
              <line x1="7" y1="8" x2="7" y2="16"/><line x1="10" y1="8" x2="10" y2="16"/>
              <line x1="13" y1="8" x2="13" y2="16"/><line x1="16" y1="8" x2="16" y2="16"/>
            </svg>
            {txt.scanBtn}
          </button>
          <button onClick={startPhotoCamera}
            className="w-full flex items-center justify-center gap-3 bg-gray-900 hover:bg-gray-800 active:bg-gray-700 text-white font-bold py-5 rounded-2xl text-lg transition shadow-md">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
              <circle cx="12" cy="13" r="4"/>
            </svg>
            {txt.photoBtn}
          </button>
          <button onClick={() => setMode("manual")}
            className="w-full flex items-center justify-center gap-3 border-2 border-gray-200 hover:border-red-400 active:bg-gray-50 text-gray-800 font-bold py-4 rounded-2xl text-base transition">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
            </svg>
            {txt.manualBtn}
          </button>
          <div className="mt-1 rounded-2xl bg-gray-50 border border-gray-200 p-4 text-sm text-gray-500">
            <p className="font-semibold text-gray-700 mb-1">💡 {txt.tip}</p>
            <p>{txt.tipText}</p>
          </div>
        </div>
      )}

      {/* BARCODE CAMERA */}
      {mode === "camera" && (
        <div className="flex flex-col gap-4">
          <div className="relative rounded-2xl overflow-hidden bg-black w-full" style={{ aspectRatio: "3/4" }}>
            <video ref={videoRef} className="w-full h-full object-cover" playsInline muted autoPlay />
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div ref={scanBoxRef} className="relative" style={{ width: "88%", height: "30%" }}>
                {corners("border-red-500")}
                <div className="absolute inset-x-4 top-1/2 h-0.5 bg-red-500/70 animate-pulse" />
              </div>
            </div>
            {torchButton}
          </div>
          <p className="text-center text-sm text-gray-500">{txt.scanning}</p>
          {scanHint && (
            <div className="rounded-2xl bg-yellow-50 border border-yellow-200 px-4 py-3 text-sm text-yellow-800">{scanHint}</div>
          )}
          <button onClick={reset}
            className="w-full border-2 border-gray-200 text-gray-700 font-semibold py-3 rounded-2xl hover:bg-gray-50 transition">
            {txt.cancel}
          </button>
        </div>
      )}

      {/* PHOTO CAMERA */}
      {mode === "photo" && (
        <div className="flex flex-col gap-4">
          <div className="relative rounded-2xl overflow-hidden bg-black w-full" style={{ aspectRatio: "3/4" }}>
            <video ref={photoVideoRef} className="w-full h-full object-cover" playsInline muted autoPlay />
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div ref={photoBoxRef} className="relative" style={{ width: "90%", height: "14%" }}>
                {corners("border-white")}
              </div>
            </div>
            {torchButton}
          </div>
          <p className="text-center text-sm text-gray-500">{txt.photoPrompt}</p>
          <button onClick={captureAndOCR}
            className="w-full bg-gray-900 hover:bg-gray-800 text-white font-bold py-4 rounded-2xl text-lg transition">
            {txt.captureBtn}
          </button>
          <button onClick={() => fileInputRef.current?.click()}
            className="w-full text-sm text-gray-600 underline underline-offset-4 py-1">
            {txt.useCameraApp}
          </button>
          <button onClick={reset}
            className="w-full border-2 border-gray-200 text-gray-700 font-semibold py-3 rounded-2xl hover:bg-gray-50 transition">
            {txt.cancel}
          </button>
        </div>
      )}

      {/* OCR PROCESSING */}
      {mode === "ocr" && (
        <div className="flex flex-col gap-6 py-8">
          {capturedImage && (
            <div className="rounded-2xl overflow-hidden border border-gray-200">
              <img src={capturedImage} alt="Captured" className="w-full object-contain opacity-70" style={{ maxHeight: "180px" }} />
            </div>
          )}
          <div className="flex flex-col items-center gap-4">
            <div className="relative w-20 h-20">
              <div className="absolute inset-0 rounded-full border-4 border-red-100" />
              <div className="absolute inset-0 rounded-full border-4 border-red-600 border-t-transparent animate-spin" />
              <div className="absolute inset-0 flex items-center justify-center text-2xl">🔍</div>
            </div>
            <div className="w-full">
              <div className="flex justify-between text-sm mb-1">
                <span className="text-gray-600 font-medium">{ocrStatus}</span>
                <span className="text-red-600 font-bold">{ocrProgress}%</span>
              </div>
              <div className="w-full bg-gray-100 rounded-full h-3 overflow-hidden">
                <div className="bg-red-600 h-3 rounded-full transition-all duration-300" style={{ width: `${ocrProgress}%` }} />
              </div>
            </div>
            <p className="text-xs text-gray-400 text-center">
              {en ? "This may take a few seconds on first use" : "Esto puede tardar unos segundos la primera vez"}
            </p>
          </div>
        </div>
      )}

      {/* MANUAL */}
      {mode === "manual" && (
        <div className="flex flex-col gap-4">
          {errorMsg && (
            <div className="rounded-2xl bg-yellow-50 border border-yellow-200 px-4 py-3 text-sm text-yellow-800">{errorMsg}</div>
          )}
          {capturedImage && errorMsg && (
            <div className="rounded-2xl overflow-hidden border border-gray-200">
              <img src={capturedImage} alt="Captured" className="w-full object-contain" style={{ maxHeight: "140px" }} />
            </div>
          )}
          <div>
            <label className="block text-sm font-semibold text-gray-700 mb-2">VIN</label>
            <input
              type="text" maxLength={17} value={manualInput}
              onChange={(e) => setManualInput(
                e.target.value.toUpperCase().replace(/[OQ]/g, "0").replace(/I/g, "1").replace(/[^A-HJ-NPR-Z0-9]/g, "")
              )}
              placeholder={txt.placeholder}
              className={`w-full border-2 rounded-2xl px-4 py-4 text-base font-mono tracking-widest outline-none transition ${
                manualInput.length === 17 ? (manualValid ? "border-green-500" : "border-yellow-400") : "border-gray-200 focus:border-red-500"
              }`}
              autoCapitalize="characters" autoCorrect="off" spellCheck={false}
            />
            <div className="flex justify-between text-xs mt-1">
              <span className={manualValid ? "text-green-600" : "text-yellow-700"}>
                {manualInput.length === 17 && (manualValid
                  ? (en ? "✓ Looks like a valid VIN" : "✓ Parece un VIN válido")
                  : (en ? "Check digit doesn't match, one character may be off" : "El dígito de control no coincide, puede haber un error"))}
              </span>
              <span className="text-gray-400">{manualInput.length}/17</span>
            </div>
          </div>
          <button onClick={() => manualInput.length === 17 && lookupVIN(manualInput)}
            disabled={manualInput.length !== 17}
            className="w-full bg-red-600 hover:bg-red-700 disabled:bg-gray-200 disabled:text-gray-400 text-white font-bold py-4 rounded-2xl text-base transition">
            {txt.lookupBtn}
          </button>
          <button onClick={reset}
            className="w-full border-2 border-gray-200 text-gray-700 font-semibold py-3 rounded-2xl hover:bg-gray-50 transition">
            {txt.back}
          </button>
        </div>
      )}

      {/* LOADING */}
      {mode === "loading" && (
        <div className="flex flex-col items-center justify-center gap-4 py-20">
          <div className="w-12 h-12 border-4 border-red-600 border-t-transparent rounded-full animate-spin" />
          <p className="text-gray-500 font-medium">{txt.loading}</p>
          <p className="font-mono text-sm text-gray-400">{vin}</p>
        </div>
      )}

      {/* RESULT */}
      {mode === "result" && decoded && (
        <div className="flex flex-col gap-4">
          <div className="rounded-2xl bg-gray-50 border border-gray-200 px-4 py-3 flex items-center justify-between">
            <span className="text-xs text-gray-400 font-semibold uppercase tracking-wider">VIN</span>
            <span className="font-mono text-sm text-gray-700">{vin}</span>
          </div>
          <div>
            <h2 className="text-2xl font-extrabold text-gray-900">{decoded.year} {decoded.make} {decoded.model}</h2>
            {decoded.trim && <p className="text-gray-500 text-sm mt-0.5">{decoded.trim}</p>}
          </div>
          {inventoryMatch ? (
            <div className="rounded-2xl bg-green-50 border-2 border-green-400 p-4">
              <p className="font-bold text-green-700 text-sm mb-2">{txt.inInventory}</p>
              <p className="text-green-800 font-extrabold text-xl">
                {inventoryMatch.price ? `$${inventoryMatch.price.toLocaleString()}` : (en ? "Call for price" : "Llame para precio")}
              </p>
              {inventoryMatch.down && <p className="text-green-600 text-sm">{en ? "Down" : "Enganche"}: ${inventoryMatch.down.toLocaleString()}</p>}
              <Link href={`/inventory/${inventoryMatch.id}`}
                className="mt-3 inline-flex items-center justify-center w-full bg-green-600 hover:bg-green-700 text-white font-bold py-3 rounded-xl transition">
                {txt.viewListing}
              </Link>
            </div>
          ) : (
            <div className="rounded-2xl bg-gray-50 border border-gray-200 px-4 py-3 text-sm text-gray-500">
              {txt.notInventory}
            </div>
          )}
          <div className="rounded-2xl border border-gray-200 overflow-hidden">
            {rows.map((row, i) => (
              <div key={row.label} className={`flex justify-between px-4 py-3 text-sm ${i % 2 === 0 ? "bg-white" : "bg-gray-50"}`}>
                <span className="text-gray-500 font-medium">{row.label}</span>
                <span className="text-gray-900 font-semibold text-right max-w-[55%]">{row.value}</span>
              </div>
            ))}
          </div>
          <button onClick={reset} className="w-full bg-red-600 hover:bg-red-700 text-white font-bold py-4 rounded-2xl transition">
            {txt.tryAnother}
          </button>
        </div>
      )}

      {/* ERROR */}
      {mode === "error" && (
        <div className="flex flex-col gap-4">
          <div className="rounded-2xl bg-red-50 border border-red-200 p-5 text-center">
            <p className="text-3xl mb-2">⚠️</p>
            <p className="font-bold text-red-700">{en ? "Something went wrong" : "Algo salió mal"}</p>
            <p className="text-sm text-red-500 mt-1">{errorMsg}</p>
          </div>
          <button onClick={reset} className="w-full bg-red-600 hover:bg-red-700 text-white font-bold py-4 rounded-2xl transition">
            {txt.tryAnother}
          </button>
          <button onClick={() => { setErrorMsg(""); setMode("manual"); }}
            className="w-full border-2 border-gray-200 text-gray-700 font-semibold py-3 rounded-2xl hover:bg-gray-50 transition">
            {txt.manualBtn}
          </button>
        </div>
      )}
    </main>
  );
}