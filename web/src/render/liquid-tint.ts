export type Rgb = readonly [number, number, number];
export type Pixels = Uint8ClampedArray<ArrayBuffer>;
export type StrengthName = "weak" | "medium" | "strong";
export type PatternKind = "stripe" | "diagonal" | "crosshatch" | "none";

export interface StrengthPreset {
  amplitude: number;
  blockMultiplier: number;
  hardness: number;
}

export interface Palette {
  color: string;
  background: string;
}

export interface FitResult {
  color: string;
  background: string;
  ratio: number;
  moved: boolean;
  contrast: number;
}

export interface PaletteCheck {
  ratio: number;
  grade: "good" | "weak";
  warnings: string[];
}

export interface TextLayout {
  lines: string[];
  width: number;
  height: number;
  fontPx: number;
  lineHeight: number;
  padding: number;
}

export interface SplitParams {
  coverage: Float32Array;
  width: number;
  height: number;
  color: Rgb;
  background: Rgb;
  preset: StrengthPreset;
  planes?: number;
  block?: number;
  stroke?: number;
  pattern?: PatternKind;
  patternPeriod?: number;
  seed?: number;
}

export interface FrameSet {
  width: number;
  height: number;
  planeCount: number;
  block: number;
  stroke: number;
  planes: Pixels[];
  frames: Pixels[];
  swing: [number, number, number];
  pattern: PatternKind;
  coverage: Float32Array | null;
}

export interface SplitOptions {
  planes?: number;
  pattern?: PatternKind;
  patternPeriod?: number;
  padding?: number;
  seed?: number;
  keepCoverage?: boolean;
  factory?: CanvasFactory;
}

export interface FlickerOptions {
  fps?: number;
  jitter?: boolean;
  band?: boolean;
  forceReducedMotion?: boolean;
  onWarn?: (message: string) => void;
}

export interface LeakOptions {
  recognize?: (frame: Pixels, width: number, height: number) => Promise<string> | string;
  expectedText?: string;
}

export interface AverageResult {
  mean: Pixels;
  maxErrorCodes: number;
  rmsErrorCodes: number;
  maxLinearError: number;
}

export type CanvasLike = HTMLCanvasElement | OffscreenCanvas;
export type CanvasFactory = (width: number, height: number) => CanvasLike;

export const GAMMA = 2.4;
export const DEFAULT_FPS = 90;
export const MIN_FPS = 1;
export const MAX_FPS = 120;
export const BAND_MIN = 64;
export const BAND_MAX = 224;
export const PATTERN_SHARE = 0.18;
export const DEFAULT_PADDING = 12;
export const DEFAULT_PALETTE: Palette = { color: "#9ea6b4", background: "#6b7280" };
export const LIMITATION_NOTE =
  "liquid_tint defeats camera capture of a live screen by temporal multiplexing. It cannot stop operating-system screen recording or HDMI capture, which sample every displayed frame; native wrappers must add OS-level capture prevention.";

export const STRENGTH_PRESETS: Record<StrengthName, StrengthPreset> = {
  weak: { amplitude: 0.6, blockMultiplier: 1.5, hardness: 0.5 },
  medium: { amplitude: 1.1, blockMultiplier: 2, hardness: 0.85 },
  strong: { amplitude: 1.1, blockMultiplier: 3, hardness: 1 },
};

const LINEAR_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  LINEAR_LUT[i] = Math.pow(i / 255, GAMMA);
}

const ENCODE_STEPS = 16384;
const ENCODE_LUT = new Uint8Array(ENCODE_STEPS + 1);
for (let i = 0; i <= ENCODE_STEPS; i++) {
  ENCODE_LUT[i] = Math.round(255 * Math.pow(i / ENCODE_STEPS, 1 / GAMMA));
}

export function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

export function codeToLinear(code: number): number {
  return LINEAR_LUT[clamp(Math.round(code), 0, 255)] ?? 0;
}

export function linearToCode(value: number): number {
  return ENCODE_LUT[Math.round(clamp(value, 0, 1) * ENCODE_STEPS)] ?? 0;
}

export function parseColor(text: string): Rgb {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text.trim());
  if (!match || !match[1]) {
    throw new RangeError("unsupported colour: " + text);
  }
  let hex = match[1];
  if (hex.length === 3) {
    hex = hex
      .split("")
      .map((ch) => ch + ch)
      .join("");
  }
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

export function formatColor(rgb: Rgb): string {
  return "#" + rgb.map((c) => clamp(Math.round(c), 0, 255).toString(16).padStart(2, "0")).join("");
}

function wcagChannel(code: number): number {
  const v = code / 255;
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function wcagLuminance(rgb: Rgb): number {
  return 0.2126 * wcagChannel(rgb[0]) + 0.7152 * wcagChannel(rgb[1]) + 0.0722 * wcagChannel(rgb[2]);
}

export function linearLuminance(rgb: Rgb): number {
  return 0.2126 * codeToLinear(rgb[0]) + 0.7152 * codeToLinear(rgb[1]) + 0.0722 * codeToLinear(rgb[2]);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = wcagLuminance(a);
  const lb = wcagLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

function inBand(rgb: Rgb): boolean {
  return rgb.every((c) => c >= BAND_MIN && c <= BAND_MAX);
}

export function headroomOf(color: Rgb, background: Rgb): [number, number, number] {
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const lt = codeToLinear(color[c] ?? 0);
    const lb = codeToLinear(background[c] ?? 0);
    out[c] = Math.min(lt, 1 - lt, lb, 1 - lb);
  }
  return out;
}

export function maskingMargin(color: string, background: string): { swing: number; contrast: number; margin: number } {
  const fg = parseColor(color);
  const bg = parseColor(background);
  const headroom = headroomOf(fg, bg);
  const swing = (headroom[0] * 0.2126 + headroom[1] * 0.7152 + headroom[2] * 0.0722) * 1;
  const contrast = Math.abs(linearLuminance(fg) - linearLuminance(bg));
  return { swing, contrast, margin: contrast === 0 ? Infinity : swing / contrast };
}

export function checkPalette(color: string, background: string): PaletteCheck {
  const fg = parseColor(color);
  const bg = parseColor(background);
  const ratio = contrastRatio(fg, bg);
  const warnings: string[] = [];
  const names = ["red", "green", "blue"];
  const sides: Array<[string, Rgb]> = [
    ["text", fg],
    ["background", bg],
  ];
  for (const [label, rgb] of sides) {
    for (let c = 0; c < 3; c++) {
      const code = rgb[c] ?? 0;
      if (code === 0 || code === 255) {
        warnings.push(label + " " + names[c] + " channel is pinned at " + code + " and cannot carry noise");
      } else if (code < BAND_MIN || code > BAND_MAX) {
        warnings.push(label + " " + names[c] + " channel is outside the maskable band " + BAND_MIN + "-" + BAND_MAX);
      }
    }
  }
  if (ratio < 1.4) {
    warnings.push("contrast ratio " + ratio.toFixed(2) + " is too low to read comfortably");
  }
  const pinned = warnings.some((w) => w.includes("pinned") || w.includes("outside"));
  return { ratio, grade: pinned || ratio < 1.4 ? "weak" : "good", warnings };
}

function rgbToHsl(rgb: Rgb): [number, number, number] {
  const r = rgb[0] / 255;
  const g = rgb[1] / 255;
  const b = rgb[2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) {
    return [0, 0, l];
  }
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) {
    h = ((g - b) / d) % 6;
  } else if (max === g) {
    h = (b - r) / d + 2;
  } else {
    h = (r - g) / d + 4;
  }
  h *= 60;
  if (h < 0) {
    h += 360;
  }
  return [h, clamp(s, 0, 1), l];
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) {
    r = c;
    g = x;
  } else if (h < 120) {
    r = x;
    g = c;
  } else if (h < 180) {
    g = c;
    b = x;
  } else if (h < 240) {
    g = x;
    b = c;
  } else if (h < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

type Preference = "nearest" | "light" | "dark";

function fitColor(rgb: Rgb, preference: Preference): Rgb {
  const [h, s, l] = rgbToHsl(rgb);
  if (preference === "nearest" && inBand(rgb)) {
    return rgb;
  }
  for (let sat = s; sat > -0.0001; sat -= 0.05) {
    const s2 = Math.max(0, sat);
    let best: Rgb | null = null;
    let bestScore = Infinity;
    for (let step = 0; step <= 400; step++) {
      const l2 = step / 400;
      const candidate = hslToRgb(h, s2, l2);
      if (!inBand(candidate)) {
        continue;
      }
      let score: number;
      if (preference === "light") {
        score = -l2;
      } else if (preference === "dark") {
        score = l2;
      } else {
        score = Math.abs(l2 - l);
      }
      if (score < bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
    if (best) {
      return best;
    }
  }
  return [128, 128, 128];
}

const warnedPairs = new Set<string>();

export function fitToBand(color: string, background: string): FitResult {
  const fg0 = parseColor(color);
  const bg0 = parseColor(background);
  const polarity = linearLuminance(fg0) >= linearLuminance(bg0) ? 1 : -1;
  let fg = fitColor(fg0, "nearest");
  let bg = fitColor(bg0, "nearest");
  const diff = (linearLuminance(fg) - linearLuminance(bg)) * polarity;
  const moved = fg[0] !== fg0[0] || fg[1] !== fg0[1] || fg[2] !== fg0[2] || bg[0] !== bg0[0] || bg[1] !== bg0[1] || bg[2] !== bg0[2];
  if (moved && diff < 0.02) {
    fg = fitColor(fg0, polarity > 0 ? "light" : "dark");
    bg = fitColor(bg0, polarity > 0 ? "dark" : "light");
  }
  const outColor = formatColor(fg);
  const outBackground = formatColor(bg);
  const key = color.toLowerCase() + "|" + background.toLowerCase();
  if (moved && !warnedPairs.has(key)) {
    warnedPairs.add(key);
    console.warn(
      "[liquid_tint] palette " + color + " on " + background + " cannot carry noise (saturated channels have zero swing); substituting " + outColor + " on " + outBackground,
    );
  }
  return {
    color: outColor,
    background: outBackground,
    ratio: contrastRatio(fg, bg),
    moved,
    contrast: Math.abs(linearLuminance(fg) - linearLuminance(bg)),
  };
}

export function resetPaletteWarnings(): void {
  warnedPairs.clear();
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function cryptoSeed(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] ?? 1;
}

export function parseFontPx(font: string): number {
  const match = /(\d+(?:\.\d+)?)px/.exec(font);
  return match && match[1] ? parseFloat(match[1]) : 16;
}

let measureContext: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

function getMeasureContext(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D {
  if (measureContext) {
    return measureContext;
  }
  const canvas = defaultFactory(1, 1);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("2d canvas context unavailable");
  }
  measureContext = ctx as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  return measureContext;
}

function defaultFactory(width: number, height: number): CanvasLike {
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(width, height);
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function layoutText(text: string, font: string, maxWidth: number, padding: number = DEFAULT_PADDING, measure?: (s: string) => number): TextLayout {
  const fontPx = parseFontPx(font);
  const lineHeight = Math.round(fontPx * 1.38);
  let measureFn = measure;
  if (!measureFn) {
    const ctx = getMeasureContext();
    ctx.font = font;
    measureFn = (s: string) => ctx.measureText(s).width;
  }
  const inner = Math.max(fontPx, maxWidth - padding * 2);
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (paragraph.length === 0) {
      lines.push("");
      continue;
    }
    let line = "";
    for (const word of paragraph.split(" ")) {
      const trial = line.length === 0 ? word : line + " " + word;
      if (measureFn(trial) <= inner) {
        line = trial;
        continue;
      }
      if (line.length > 0) {
        lines.push(line);
        line = "";
      }
      if (measureFn(word) <= inner) {
        line = word;
        continue;
      }
      for (const ch of Array.from(word)) {
        if (measureFn(line + ch) > inner && line.length > 0) {
          lines.push(line);
          line = ch;
        } else {
          line += ch;
        }
      }
    }
    lines.push(line);
  }
  let widest = 0;
  for (const line of lines) {
    widest = Math.max(widest, measureFn(line));
  }
  const width = Math.min(maxWidth, Math.ceil(widest) + padding * 2);
  const height = lines.length * lineHeight + padding * 2;
  return { lines, width: Math.max(width, padding * 2 + 8), height, fontPx, lineHeight, padding };
}

export function rasterizeCoverage(
  layout: TextLayout,
  font: string,
  widthPx: number,
  heightPx: number,
  factory: CanvasFactory = defaultFactory,
): Float32Array {
  const canvas = factory(widthPx, heightPx);
  const ctx = canvas.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) {
    throw new Error("2d canvas context unavailable");
  }
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, widthPx, heightPx);
  ctx.setTransform(widthPx / (layout.width || 1), 0, 0, heightPx / (layout.height || 1), 0, 0);
  ctx.font = font;
  ctx.fillStyle = "#fff";
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  for (let i = 0; i < layout.lines.length; i++) {
    ctx.fillText(layout.lines[i] ?? "", layout.padding, layout.padding + i * layout.lineHeight + layout.lineHeight / 2);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const data = ctx.getImageData(0, 0, widthPx, heightPx).data;
  const coverage = new Float32Array(widthPx * heightPx);
  for (let i = 0; i < coverage.length; i++) {
    coverage[i] = (data[i * 4] ?? 0) / 255;
  }
  return coverage;
}

export function estimateStrokeWidth(coverage: Float32Array, width: number, height: number, fallbackPx: number): number {
  let area = 0;
  let edges = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const here = coverage[row + x] ?? 0;
      area += here;
      const on = here > 0.5;
      if (x + 1 < width && on !== ((coverage[row + x + 1] ?? 0) > 0.5)) {
        edges++;
      }
      if (y + 1 < height && on !== ((coverage[row + width + x] ?? 0) > 0.5)) {
        edges++;
      }
    }
  }
  if (edges === 0 || area === 0) {
    return Math.max(1, fallbackPx);
  }
  return Math.max(1, (2 * area) / edges);
}

function hardPattern(n: number): number[] {
  if (n === 2) {
    return [1, -1];
  }
  if (n === 3) {
    return [1, -0.5, -0.5];
  }
  return [1, 1, -1, -1];
}

export function cellVector(rng: () => number, n: number, hardness: number, out: Float32Array, offset: number): void {
  const hard = hardPattern(n);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = hard[i] ?? 0;
    hard[i] = hard[j] ?? 0;
    hard[j] = tmp;
  }
  const soft: number[] = [];
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = rng() * 2 - 1;
    soft.push(v);
    sum += v;
  }
  const mean = sum / n;
  let peak = 0;
  const merged: number[] = [];
  for (let i = 0; i < n; i++) {
    const value = hardness * (hard[i] ?? 0) + (1 - hardness) * ((soft[i] ?? 0) - mean);
    merged.push(value);
    peak = Math.max(peak, Math.abs(value));
  }
  const scale = peak > 1 ? 1 / peak : 1;
  for (let i = 0; i < n; i++) {
    out[offset + i] = (merged[i] ?? 0) * scale;
  }
}

function patternValue(kind: PatternKind, x: number, y: number, half: number): number {
  const sx = Math.floor(x / half) & 1 ? 1 : -1;
  if (kind === "stripe") {
    return sx;
  }
  if (kind === "diagonal") {
    return Math.floor((x + y) / half) & 1 ? 1 : -1;
  }
  if (kind === "crosshatch") {
    const sy = Math.floor(y / half) & 1 ? 1 : -1;
    return 0.5 * (sx + sy);
  }
  return 0;
}

export function splitPlanes(params: SplitParams): FrameSet {
  const { coverage, width, height } = params;
  if (coverage.length !== width * height) {
    throw new RangeError("coverage size does not match dimensions");
  }
  const planeCount = clamp(Math.round(params.planes ?? 2), 2, 4);
  const pattern = params.pattern ?? "stripe";
  const patternOn = pattern !== "none";
  const stroke = params.stroke ?? estimateStrokeWidth(coverage, width, height, 1);
  const block = Math.max(2, Math.round(params.block ?? params.preset.blockMultiplier * stroke));
  const half = Math.max(1, (params.patternPeriod ?? 2) >> 1);
  const rng = mulberry32(params.seed ?? cryptoSeed());

  const lt = [codeToLinear(params.color[0]), codeToLinear(params.color[1]), codeToLinear(params.color[2])] as const;
  const lb = [codeToLinear(params.background[0]), codeToLinear(params.background[1]), codeToLinear(params.background[2])] as const;
  const headroom = headroomOf(params.color, params.background);
  const fraction = Math.min(params.preset.amplitude, 1);
  const share = patternOn ? PATTERN_SHARE : 0;
  const noiseSwing: [number, number, number] = [
    headroom[0] * fraction * (1 - share),
    headroom[1] * fraction * (1 - share),
    headroom[2] * fraction * (1 - share),
  ];
  const patSwing: [number, number, number] = [headroom[0] * fraction * share, headroom[1] * fraction * share, headroom[2] * fraction * share];

  const cols = Math.ceil(width / block);
  const rows = Math.ceil(height / block);
  const cells = cols * rows;
  const noise = new Float32Array(cells * planeCount);
  const vector = new Float32Array(planeCount);
  for (let cell = 0; cell < cells; cell++) {
    cellVector(rng, planeCount, params.preset.hardness, vector, 0);
    for (let k = 0; k < planeCount; k++) {
      noise[k * cells + cell] = vector[k] ?? 0;
    }
  }

  const render = (plane: number, sign: number, silent: boolean): Pixels => {
    const out = new Uint8ClampedArray(width * height * 4);
    let o = 0;
    for (let y = 0; y < height; y++) {
      const cellRow = Math.floor(y / block) * cols;
      for (let x = 0; x < width; x++) {
        const cov = coverage[y * width + x] ?? 0;
        const n = silent ? 0 : (noise[plane * cells + cellRow + Math.floor(x / block)] ?? 0);
        const p = !silent && sign !== 0 && patternOn ? sign * patternValue(pattern, x, y, half) : 0;
        for (let c = 0; c < 3; c++) {
          const base = (lb[c] ?? 0) + ((lt[c] ?? 0) - (lb[c] ?? 0)) * cov;
          out[o++] = linearToCode(base + n * (noiseSwing[c] ?? 0) + p * (patSwing[c] ?? 0));
        }
        out[o++] = 255;
      }
    }
    return out;
  };

  const planes: Pixels[] = [];
  for (let k = 0; k < planeCount; k++) {
    planes.push(render(k, 0, false));
  }
  let frames: Pixels[];
  if (patternOn) {
    frames = [];
    for (let j = 0; j < planeCount * 2; j++) {
      frames.push(render(j % planeCount, j < planeCount ? 1 : -1, false));
    }
  } else {
    frames = planes;
  }
  noise.fill(0);
  return { width, height, planeCount, block, stroke, planes, frames, swing: noiseSwing, pattern, coverage: null };
}

export function splitFrames(
  text: string,
  font: string,
  w: number,
  h: number,
  dpr: number,
  strength: StrengthName | StrengthPreset,
  palette: Palette = DEFAULT_PALETTE,
  options: SplitOptions = {},
): FrameSet & { layout: TextLayout; palette: FitResult } {
  const preset = typeof strength === "string" ? STRENGTH_PRESETS[strength] : strength;
  const fit = fitToBand(palette.color, palette.background);
  const padding = options.padding ?? DEFAULT_PADDING;
  const layout = layoutText(text, font, w, padding);
  const widthPx = Math.max(1, Math.round(w * dpr));
  const heightPx = Math.max(1, Math.round(h * dpr));
  const scaled: TextLayout = { ...layout, width: w, height: h };
  const coverage = rasterizeCoverage(scaled, font, widthPx, heightPx, options.factory ?? defaultFactory);
  const stroke = estimateStrokeWidth(coverage, widthPx, heightPx, layout.fontPx * dpr * 0.09);
  const set = splitPlanes({
    coverage,
    width: widthPx,
    height: heightPx,
    color: parseColor(fit.color),
    background: parseColor(fit.background),
    preset,
    planes: options.planes,
    stroke,
    pattern: options.pattern,
    patternPeriod: options.patternPeriod,
    seed: options.seed,
  });
  if (options.keepCoverage) {
    set.coverage = coverage;
  } else {
    coverage.fill(0);
  }
  return { ...set, layout, palette: fit };
}

export function disposeFrameSet(set: FrameSet): void {
  const seen = new Set<Pixels>();
  for (const frame of [...set.planes, ...set.frames]) {
    if (!seen.has(frame)) {
      seen.add(frame);
      frame.fill(0);
    }
  }
  set.planes.length = 0;
  set.frames.length = 0;
  if (set.coverage) {
    set.coverage.fill(0);
    set.coverage = null;
  }
}

export function averageFrames(frames: Pixels[], reference?: Pixels): AverageResult {
  const first = frames[0];
  if (!first) {
    throw new RangeError("no frames to average");
  }
  const length = first.length;
  const mean = new Uint8ClampedArray(length);
  const inverse = 1 / frames.length;
  for (let i = 0; i < length; i++) {
    if (i % 4 === 3) {
      mean[i] = 255;
      continue;
    }
    let sum = 0;
    for (const frame of frames) {
      sum += LINEAR_LUT[frame[i] ?? 0] ?? 0;
    }
    mean[i] = linearToCode(sum * inverse);
  }
  let maxErrorCodes = 0;
  let maxLinearError = 0;
  let squares = 0;
  let counted = 0;
  if (reference) {
    for (let i = 0; i < length; i++) {
      if (i % 4 === 3) {
        continue;
      }
      const diff = Math.abs((mean[i] ?? 0) - (reference[i] ?? 0));
      maxErrorCodes = Math.max(maxErrorCodes, diff);
      squares += diff * diff;
      counted++;
      let sum = 0;
      for (const frame of frames) {
        sum += LINEAR_LUT[frame[i] ?? 0] ?? 0;
      }
      maxLinearError = Math.max(maxLinearError, Math.abs(sum * inverse - (LINEAR_LUT[reference[i] ?? 0] ?? 0)));
    }
  }
  return { mean, maxErrorCodes, rmsErrorCodes: counted > 0 ? Math.sqrt(squares / counted) : 0, maxLinearError };
}

export function renderSource(coverage: Float32Array, color: Rgb, background: Rgb): Pixels {
  const out = new Uint8ClampedArray(coverage.length * 4);
  let o = 0;
  for (let i = 0; i < coverage.length; i++) {
    const cov = coverage[i] ?? 0;
    for (let c = 0; c < 3; c++) {
      const lt = codeToLinear(color[c] ?? 0);
      const lb = codeToLinear(background[c] ?? 0);
      out[o++] = linearToCode(lb + (lt - lb) * cov);
    }
    out[o++] = 255;
  }
  return out;
}

export function luminanceOf(frame: Pixels, width: number, height: number): Float32Array {
  const out = new Float32Array(width * height);
  for (let i = 0; i < out.length; i++) {
    out[i] =
      0.2126 * (LINEAR_LUT[frame[i * 4] ?? 0] ?? 0) + 0.7152 * (LINEAR_LUT[frame[i * 4 + 1] ?? 0] ?? 0) + 0.0722 * (LINEAR_LUT[frame[i * 4 + 2] ?? 0] ?? 0);
  }
  return out;
}

export function boxBlur(source: Float32Array, width: number, height: number, radius: number): Float32Array {
  if (radius <= 0) {
    return source.slice();
  }
  const stride = width + 1;
  const table = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    for (let x = 0; x < width; x++) {
      rowSum += source[y * width + x] ?? 0;
      table[(y + 1) * stride + x + 1] = (table[y * stride + x + 1] ?? 0) + rowSum;
    }
  }
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const total =
        (table[y1 * stride + x1] ?? 0) - (table[y0 * stride + x1] ?? 0) - (table[y1 * stride + x0] ?? 0) + (table[y0 * stride + x0] ?? 0);
      out[y * width + x] = total / ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

export function correlationScore(luminance: Float32Array, coverage: Float32Array): number {
  const n = luminance.length;
  if (n === 0 || coverage.length !== n) {
    return 0;
  }
  let sl = 0;
  let sc = 0;
  for (let i = 0; i < n; i++) {
    sl += luminance[i] ?? 0;
    sc += coverage[i] ?? 0;
  }
  const ml = sl / n;
  const mc = sc / n;
  let cov = 0;
  let vl = 0;
  let vc = 0;
  for (let i = 0; i < n; i++) {
    const a = (luminance[i] ?? 0) - ml;
    const b = (coverage[i] ?? 0) - mc;
    cov += a * b;
    vl += a * a;
    vc += b * b;
  }
  if (vl === 0 || vc === 0) {
    return 0;
  }
  return Math.abs(cov / Math.sqrt(vl * vc));
}

export function textSimilarity(a: string, b: string): number {
  const left = a.replace(/\s+/g, " ").trim();
  const right = b.replace(/\s+/g, " ").trim();
  if (left.length === 0 && right.length === 0) {
    return 1;
  }
  const rows = left.length + 1;
  const cols = right.length + 1;
  let previous = new Array<number>(cols);
  for (let j = 0; j < cols; j++) {
    previous[j] = j;
  }
  for (let i = 1; i < rows; i++) {
    const current = new Array<number>(cols);
    current[0] = i;
    for (let j = 1; j < cols; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
    }
    previous = current;
  }
  const distance = previous[cols - 1] ?? 0;
  return clamp(1 - distance / Math.max(left.length, right.length), 0, 1);
}

export async function measureLeak(frame: Pixels, coverage: Float32Array, width: number, height: number, options: LeakOptions = {}): Promise<number> {
  if (options.recognize && options.expectedText !== undefined) {
    const recognised = await options.recognize(frame, width, height);
    return textSimilarity(recognised, options.expectedText);
  }
  return correlationScore(luminanceOf(frame, width, height), coverage);
}

export async function denoisedLeak(
  frame: Pixels,
  coverage: Float32Array,
  width: number,
  height: number,
  maxRadius: number,
  options: LeakOptions = {},
): Promise<{ score: number; radius: number }> {
  const luminance = luminanceOf(frame, width, height);
  let best = { score: correlationScore(luminance, coverage), radius: 0 };
  for (let radius = 1; radius <= maxRadius; radius++) {
    const blurred = boxBlur(luminance, width, height, radius);
    let score: number;
    if (options.recognize && options.expectedText !== undefined) {
      const restored = new Uint8ClampedArray(width * height * 4);
      let low = Infinity;
      let high = -Infinity;
      for (const v of blurred) {
        low = Math.min(low, v);
        high = Math.max(high, v);
      }
      const span = high - low || 1;
      for (let i = 0; i < blurred.length; i++) {
        const code = linearToCode(((blurred[i] ?? 0) - low) / span);
        restored[i * 4] = code;
        restored[i * 4 + 1] = code;
        restored[i * 4 + 2] = code;
        restored[i * 4 + 3] = 255;
      }
      score = textSimilarity(await options.recognize(restored, width, height), options.expectedText);
    } else {
      score = correlationScore(blurred, coverage);
    }
    if (score > best.score) {
      best = { score, radius };
    }
  }
  return best;
}

export function sizeCanvasExact(canvas: HTMLCanvasElement, widthPx: number, heightPx: number, dpr: number): void {
  canvas.width = widthPx;
  canvas.height = heightPx;
  canvas.style.width = widthPx / dpr + "px";
  canvas.style.height = heightPx / dpr + "px";
}

export function checkCanvasMapping(canvas: HTMLCanvasElement, dpr: number): { exact: boolean; deviceWidth: number; deviceHeight: number } {
  const rect = canvas.getBoundingClientRect();
  const deviceWidth = rect.width * dpr;
  const deviceHeight = rect.height * dpr;
  const exact = Math.abs(deviceWidth - canvas.width) < 0.51 && Math.abs(deviceHeight - canvas.height) < 0.51;
  return { exact, deviceWidth, deviceHeight };
}

export function measureRefreshRate(samples: number = 30): Promise<number> {
  return new Promise((resolve) => {
    const stamps: number[] = [];
    const step = (now: number) => {
      stamps.push(now);
      if (stamps.length >= samples) {
        const deltas: number[] = [];
        for (let i = 1; i < stamps.length; i++) {
          deltas.push((stamps[i] ?? 0) - (stamps[i - 1] ?? 0));
        }
        deltas.sort((a, b) => a - b);
        const median = deltas[Math.floor(deltas.length / 2)] ?? 16.7;
        resolve(clamp(Math.round(1000 / median / 5) * 5, 30, MAX_FPS));
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

export class Flicker {
  private readonly ctx: CanvasRenderingContext2D;
  private frameSet: FrameSet;
  private work: ImageData;
  private target: number;
  private raf = 0;
  private active = false;
  private last = 0;
  private cursor = 0;
  private counter = 0;
  private refresh = MAX_FPS;
  private readonly options: FlickerOptions;
  private staticMean: Pixels | null = null;
  private readonly rng = mulberry32(cryptoSeed());

  constructor(
    private readonly canvas: HTMLCanvasElement,
    set: FrameSet,
    options: FlickerOptions = {},
  ) {
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) {
      throw new Error("2d canvas context unavailable");
    }
    this.ctx = ctx;
    this.frameSet = set;
    this.options = { jitter: true, band: true, ...options };
    this.target = clamp(options.fps ?? DEFAULT_FPS, MIN_FPS, MAX_FPS);
    this.adoptCanvasSize(set);
    this.work = new ImageData(new Uint8ClampedArray(set.width * set.height * 4), set.width, set.height);
  }

  private adoptCanvasSize(set: FrameSet): void {
    if (this.canvas.width !== set.width) {
      this.canvas.width = set.width;
    }
    if (this.canvas.height !== set.height) {
      this.canvas.height = set.height;
    }
  }

  get running(): boolean {
    return this.active;
  }

  get masking(): boolean {
    return !this.reducedMotion();
  }

  get fps(): number {
    return Math.min(this.target, this.refresh);
  }

  private warn(message: string): void {
    if (this.options.onWarn) {
      this.options.onWarn(message);
    } else {
      console.warn("[liquid_tint] " + message);
    }
  }

  private reducedMotion(): boolean {
    if (this.options.forceReducedMotion !== undefined) {
      return this.options.forceReducedMotion;
    }
    return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  setFps(fps: number): void {
    this.target = clamp(fps, MIN_FPS, MAX_FPS);
  }

  setRefreshRate(hz: number): void {
    this.refresh = clamp(hz, MIN_FPS, MAX_FPS);
  }

  setOptions(next: Partial<FlickerOptions>): void {
    Object.assign(this.options, next);
  }

  setFrames(set: FrameSet): void {
    this.frameSet = set;
    this.adoptCanvasSize(set);
    if (this.work.width !== set.width || this.work.height !== set.height) {
      this.work.data.fill(0);
      this.work = new ImageData(new Uint8ClampedArray(set.width * set.height * 4), set.width, set.height);
    }
    this.cursor = 0;
    if (this.staticMean) {
      this.staticMean.fill(0);
      this.staticMean = null;
    }
    if (this.active && !this.masking) {
      this.drawStatic();
    }
  }

  start(): void {
    if (this.active) {
      return;
    }
    this.active = true;
    if (this.reducedMotion()) {
      this.warn("prefers-reduced-motion is set: temporal masking is OFF and text is shown as a static image that a camera can read");
      this.drawStatic();
      return;
    }
    this.last = 0;
    this.raf = requestAnimationFrame(this.tick);
  }

  stop(): void {
    this.active = false;
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  }

  destroy(): void {
    this.stop();
    this.work.data.fill(0);
    if (this.staticMean) {
      this.staticMean.fill(0);
      this.staticMean = null;
    }
    this.ctx.fillStyle = "#000";
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  private drawStatic(): void {
    if (!this.staticMean) {
      this.staticMean = averageFrames(this.frameSet.planes).mean;
    }
    this.work.data.set(this.staticMean);
    this.ctx.putImageData(this.work, 0, 0);
  }

  private readonly tick = (now: number): void => {
    if (!this.active) {
      return;
    }
    this.raf = requestAnimationFrame(this.tick);
    const interval = 1000 / this.fps;
    if (this.last === 0) {
      this.last = now;
      this.draw();
      return;
    }
    const elapsed = now - this.last;
    if (elapsed + 1.5 < interval) {
      return;
    }
    this.last = elapsed > interval * 3 ? now : this.last + interval;
    this.draw();
  };

  private draw(): void {
    const frames = this.frameSet.frames;
    const count = frames.length;
    if (count === 0) {
      return;
    }
    const frame = frames[this.cursor % count];
    if (!frame) {
      return;
    }
    const data = this.work.data;
    data.set(frame);
    const width = this.frameSet.width;
    const height = this.frameSet.height;
    if (this.options.band) {
      const bandHeight = Math.max(4, Math.round(height * 0.12));
      const speed = Math.max(2, Math.round(height / 48));
      const span = height + bandHeight;
      const y0 = ((this.counter * speed) % span) - bandHeight;
      const from = Math.max(0, y0);
      const to = Math.min(height, y0 + bandHeight);
      const alt = frames[(this.cursor + 1) % count];
      if (alt && to > from) {
        const rowBytes = width * 4;
        data.set(alt.subarray(from * rowBytes, to * rowBytes), from * rowBytes);
      }
    }
    if (this.options.jitter) {
      const amplitude = 2;
      const stride = 4;
      let pixel = Math.floor(this.rng() * stride);
      const total = width * height;
      while (pixel < total) {
        const o = pixel * 4;
        const delta = (this.rng() < 0.5 ? -1 : 1) * amplitude;
        data[o] = clamp((data[o] ?? 0) + delta, 0, 255);
        data[o + 1] = clamp((data[o + 1] ?? 0) + delta, 0, 255);
        data[o + 2] = clamp((data[o + 2] ?? 0) + delta, 0, 255);
        pixel += stride;
      }
    }
    this.ctx.putImageData(this.work, 0, 0);
    this.cursor = (this.cursor + 1) % count;
    this.counter++;
  }
}
