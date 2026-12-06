import { DEFAULT_PADDING, Flicker, disposeFrameSet, fitToBand, measureRefreshRate, parseColor, sizeCanvasExact, splitFrames, layoutText, checkCanvasMapping, type FrameSet, type StrengthName } from "./liquid-tint";
import { tintSettings } from "./tint-settings";

export const BUBBLE_FONT = '500 16px ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const PLACEHOLDER_FONT_PX = 14;
const PLACEHOLDER_HEIGHT = 44;

export interface RevealPayload {
  text: string;
  readMs: number;
  burnAfter: boolean;
  commit(): Promise<void>;
  abort(): void;
}

export interface BubbleOptions {
  side: "in" | "out";
  maxWidth: number;
  label: string;
  request: () => Promise<RevealPayload>;
  onRevealed?: (readMs: number) => void;
  onEnded?: (reason: "burnt" | "resealed") => void;
  onError?: (message: string) => void;
}

type BubbleState = "sealed" | "revealed" | "covered" | "ended";

const live = new Set<Bubble>();
let focusedBubble: Bubble | null = null;
let cachedRefresh: number | null = null;
let refreshProbe: Promise<number> | null = null;

async function displayRefresh(): Promise<number> {
  if (cachedRefresh !== null) {
    return cachedRefresh;
  }
  if (!refreshProbe) {
    refreshProbe = measureRefreshRate(24).then((hz) => {
      cachedRefresh = hz;
      return hz;
    });
  }
  return refreshProbe;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

export function coverAllBubbles(): void {
  for (const bubble of [...live]) {
    bubble.cover();
  }
}

export function burnAllBubbles(): void {
  for (const bubble of [...live]) {
    bubble.end("burnt");
  }
}

export function sealAllBubbles(): void {
  for (const bubble of [...live]) {
    bubble.end("resealed");
  }
}

export function revealedBubbleCount(): number {
  let count = 0;
  for (const bubble of live) {
    if (bubble.isRevealed) {
      count++;
    }
  }
  return count;
}

export class Bubble {
  readonly element: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private state: BubbleState = "sealed";
  private busy = false;
  private focusedSet: FrameSet | null = null;
  private ambientSet: FrameSet | null = null;
  private flicker: Flicker | null = null;
  private burnTimer = 0;
  private dpr = 1;
  private burnAfter = true;
  private readonly resolutionQuery: MediaQueryList | null;
  private readonly onResolution = (): void => {
    if (this.state === "revealed" || this.state === "covered") {
      this.end(this.burnAfter ? "burnt" : "resealed");
    }
  };

  constructor(private readonly options: BubbleOptions) {
    this.element = document.createElement("div");
    this.element.className = "bubble bubble-" + options.side + " bubble-sealed";
    this.canvas = document.createElement("canvas");
    this.canvas.className = "bubble-canvas";
    this.canvas.setAttribute("role", "img");
    this.canvas.setAttribute("aria-label", "Protected message");
    this.element.append(this.canvas);
    this.element.addEventListener("click", () => {
      void this.onTap();
    });
    this.resolutionQuery = typeof matchMedia === "function" ? matchMedia("(resolution: " + (window.devicePixelRatio || 1) + "dppx)") : null;
    this.resolutionQuery?.addEventListener("change", this.onResolution);
    live.add(this);
    this.drawPlaceholder(options.label);
  }

  get isRevealed(): boolean {
    return this.state === "revealed";
  }

  get currentState(): string {
    return this.state;
  }

  get mappingExact(): boolean {
    return checkCanvasMapping(this.canvas, this.dpr).exact;
  }

  private palette(): { color: string; background: string } {
    const fit = fitToBand(tintSettings.palette.color, tintSettings.palette.background);
    return { color: fit.color, background: fit.background };
  }

  private drawPlaceholder(label: string): void {
    const dpr = window.devicePixelRatio || 1;
    this.dpr = dpr;
    const cssWidth = Math.min(this.options.maxWidth, 230);
    const widthPx = Math.max(1, Math.round(cssWidth * dpr));
    const heightPx = Math.max(1, Math.round(PLACEHOLDER_HEIGHT * dpr));
    sizeCanvasExact(this.canvas, widthPx, heightPx, dpr);
    const ctx = this.canvas.getContext("2d");
    if (!ctx) {
      return;
    }
    const colors = this.palette();
    const bg = parseColor(colors.background);
    const fg = parseColor(colors.color);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "rgb(" + bg.join(",") + ")";
    ctx.fillRect(0, 0, widthPx, heightPx);
    ctx.fillStyle = "rgba(" + fg.join(",") + ",0.16)";
    for (let x = -heightPx; x < widthPx; x += Math.round(10 * dpr)) {
      ctx.beginPath();
      ctx.moveTo(x, heightPx);
      ctx.lineTo(x + heightPx, 0);
      ctx.lineTo(x + heightPx + 3 * dpr, 0);
      ctx.lineTo(x + 3 * dpr, heightPx);
      ctx.closePath();
      ctx.fill();
    }
    ctx.fillStyle = "rgb(" + fg.join(",") + ")";
    ctx.font = "600 " + PLACEHOLDER_FONT_PX * dpr + "px ui-sans-serif, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, widthPx / 2, heightPx / 2);
  }

  private buildSet(text: string, width: number, height: number, mode: "focused" | "ambient"): FrameSet {
    const name: StrengthName = mode === "focused" ? tintSettings.strength : "weak";
    return splitFrames(text, BUBBLE_FONT, width, height, this.dpr, name, this.palette(), {
      planes: mode === "focused" ? tintSettings.planes : 2,
      pattern: mode === "focused" ? tintSettings.pattern : "none",
      padding: DEFAULT_PADDING,
    });
  }

  private async onTap(): Promise<void> {
    if (this.state === "sealed") {
      await this.reveal();
      return;
    }
    if (this.state === "covered") {
      this.uncover();
      return;
    }
    if (this.state === "revealed") {
      this.focus();
    }
  }

  private async reveal(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    let payload: RevealPayload;
    try {
      payload = await this.options.request();
    } catch (error) {
      this.busy = false;
      this.options.onError?.(error instanceof Error ? error.message : String(error));
      return;
    }
    try {
      this.dpr = window.devicePixelRatio || 1;
      const layout = layoutText(payload.text, BUBBLE_FONT, this.options.maxWidth, DEFAULT_PADDING);
      const focused = this.buildSet(payload.text, layout.width, layout.height, "focused");
      const ambient = tintSettings.strength === "weak" && tintSettings.pattern === "none" ? focused : this.buildSet(payload.text, layout.width, layout.height, "ambient");
      payload.text = "";
      this.focusedSet = focused;
      this.ambientSet = ambient;
      this.burnAfter = payload.burnAfter;
      sizeCanvasExact(this.canvas, focused.width, focused.height, this.dpr);
      const flicker = new Flicker(this.canvas, focused, {
        fps: tintSettings.fps,
        jitter: tintSettings.jitter,
        band: tintSettings.band,
      });
      flicker.setRefreshRate(await displayRefresh());
      this.flicker = flicker;
      this.element.classList.remove("bubble-sealed");
      this.element.classList.add("bubble-live");
      this.state = "revealed";
      this.focus();
      flicker.start();
      await nextFrame();
      await nextFrame();
      await payload.commit();
      this.burnTimer = window.setTimeout(() => this.end(payload.burnAfter ? "burnt" : "resealed"), payload.readMs);
      this.options.onRevealed?.(payload.readMs);
    } catch (error) {
      payload.abort();
      this.end("resealed");
      this.options.onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      this.busy = false;
    }
  }

  focus(): void {
    if (this.state !== "revealed") {
      return;
    }
    if (focusedBubble && focusedBubble !== this) {
      focusedBubble.defocus();
    }
    focusedBubble = this;
    if (this.flicker && this.focusedSet) {
      this.flicker.setFrames(this.focusedSet);
      this.flicker.setFps(tintSettings.fps);
      this.flicker.setOptions({ jitter: tintSettings.jitter, band: tintSettings.band });
    }
    this.element.classList.add("bubble-focused");
  }

  private defocus(): void {
    this.element.classList.remove("bubble-focused");
    if (this.state === "revealed" && this.flicker && this.ambientSet) {
      this.flicker.setFrames(this.ambientSet);
      this.flicker.setFps(tintSettings.ambientFps);
      this.flicker.setOptions({ jitter: false, band: false });
    }
  }

  cover(): void {
    if (this.state !== "revealed") {
      return;
    }
    this.flicker?.stop();
    this.state = "covered";
    this.element.classList.add("bubble-covered");
    const ctx = this.canvas.getContext("2d");
    if (ctx) {
      const bg = parseColor(this.palette().background);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = "rgb(" + bg.join(",") + ")";
      ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
      const fg = parseColor(this.palette().color);
      ctx.fillStyle = "rgb(" + fg.join(",") + ")";
      ctx.font = "600 " + PLACEHOLDER_FONT_PX * this.dpr + "px ui-sans-serif, system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("Tap to reveal", this.canvas.width / 2, this.canvas.height / 2);
    }
  }

  private uncover(): void {
    if (this.state !== "covered") {
      return;
    }
    this.element.classList.remove("bubble-covered");
    this.state = "revealed";
    this.flicker?.start();
    this.focus();
  }

  private wipe(): void {
    window.clearTimeout(this.burnTimer);
    this.burnTimer = 0;
    this.flicker?.destroy();
    this.flicker = null;
    if (this.focusedSet) {
      disposeFrameSet(this.focusedSet);
    }
    if (this.ambientSet) {
      disposeFrameSet(this.ambientSet);
    }
    this.focusedSet = null;
    this.ambientSet = null;
    if (focusedBubble === this) {
      focusedBubble = null;
    }
  }

  end(reason: "burnt" | "resealed"): void {
    if (this.state === "ended") {
      return;
    }
    const wasLive = this.state === "revealed" || this.state === "covered";
    this.wipe();
    this.element.classList.remove("bubble-live", "bubble-focused", "bubble-covered");
    if (reason === "resealed") {
      this.state = "sealed";
      this.element.classList.add("bubble-sealed");
      this.drawPlaceholder(this.options.label);
    } else {
      this.state = "ended";
      this.element.classList.add("bubble-burnt");
      const ctx = this.canvas.getContext("2d");
      if (ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      }
    }
    if (wasLive) {
      this.options.onEnded?.(reason);
    }
  }

  destroy(): void {
    this.resolutionQuery?.removeEventListener("change", this.onResolution);
    this.wipe();
    this.state = "ended";
    live.delete(this);
    this.element.remove();
  }
}
