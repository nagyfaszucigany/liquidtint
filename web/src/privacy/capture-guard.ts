export const CAPTURE_LIMITATIONS: readonly string[] = [
  "A web context cannot block operating-system screen recording, AirPlay or HDMI mirroring, or a physical camera pointed at the display.",
  "iOS screen recording and screenshots cannot be intercepted by a PWA; the browser exposes no capture-state signal.",
  "PrintScreen, print and key-chord handling is best effort: the operating system may capture before any page script runs.",
  "Native wrappers must replace this module through the NativeCaptureBridge seam: Android uses WindowManager.LayoutParams.FLAG_SECURE, iOS observes UIScreen.isCaptured and the userDidTakeScreenshotNotification and covers the window with a secure text field layer.",
];

export const NATIVE_SEAM_NOTE =
  "window.veilNative.captureGuard is the documented seam: native shells inject setSecure(enabled) and onCaptureChanged(callback) and the web layer defers to them while still applying the browser defences.";

export interface NativeCaptureBridge {
  setSecure(enabled: boolean): void;
  onCaptureChanged?(callback: (capturing: boolean) => void): void;
}

declare global {
  interface Window {
    veilNative?: { captureGuard?: NativeCaptureBridge };
  }
}

export interface CaptureGuardOptions {
  onShield: (active: boolean, reason: string) => void;
  onPanic: (reason: string) => void;
  allowSelection: (target: EventTarget | null) => boolean;
  scrambleOnDevtools: boolean;
}

export interface CaptureGuardStatus {
  installed: boolean;
  shielded: boolean;
  reasons: string[];
  devtoolsOpen: boolean;
  nativeBridge: boolean;
  displayCaptureHooked: boolean;
  panics: number;
}

const TIMED_REASON_MS = 1800;
const DEVTOOLS_THRESHOLD = 160;

export class CaptureGuard {
  private readonly reasons = new Set<string>();
  private readonly timers = new Map<string, number>();
  private shield: HTMLDivElement | null = null;
  private installedFlag = false;
  private devtoolsTimer = 0;
  private devtoolsOpen = false;
  private panicCount = 0;
  private nativeActive = false;
  private originalDisplayMedia: MediaDevices["getDisplayMedia"] | null = null;
  private hooked = false;

  constructor(private readonly options: CaptureGuardOptions) {}

  get status(): CaptureGuardStatus {
    return {
      installed: this.installedFlag,
      shielded: this.reasons.size > 0,
      reasons: [...this.reasons],
      devtoolsOpen: this.devtoolsOpen,
      nativeBridge: this.nativeActive,
      displayCaptureHooked: this.hooked,
      panics: this.panicCount,
    };
  }

  install(): void {
    if (this.installedFlag) {
      return;
    }
    this.installedFlag = true;
    this.shield = document.createElement("div");
    this.shield.className = "shield";
    this.shield.setAttribute("aria-hidden", "true");
    const mark = document.createElement("div");
    mark.className = "shield-mark";
    this.shield.append(mark);
    document.body.append(this.shield);

    window.addEventListener("keydown", this.onKeyDown, true);
    window.addEventListener("keyup", this.onKeyUp, true);
    window.addEventListener("beforeprint", this.onBeforePrint);
    window.addEventListener("afterprint", this.onAfterPrint);
    window.addEventListener("contextmenu", this.onContextMenu, true);
    window.addEventListener("selectstart", this.onSelectStart, true);
    window.addEventListener("dragstart", this.onDragStart, true);
    window.addEventListener("copy", this.onClipboard, true);
    window.addEventListener("cut", this.onClipboard, true);
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("focus", this.onFocus);
    window.addEventListener("pagehide", this.onPageHide);
    window.addEventListener("pageshow", this.onPageShow);
    document.addEventListener("visibilitychange", this.onVisibility);
    document.addEventListener("freeze", this.onPageHide);

    this.hookDisplayMedia();
    this.attachNativeBridge();
    this.devtoolsTimer = window.setInterval(() => this.checkDevtools(), 1000);
    if (document.visibilityState === "hidden") {
      this.raise("hidden");
    }
  }

  uninstall(): void {
    if (!this.installedFlag) {
      return;
    }
    this.installedFlag = false;
    window.removeEventListener("keydown", this.onKeyDown, true);
    window.removeEventListener("keyup", this.onKeyUp, true);
    window.removeEventListener("beforeprint", this.onBeforePrint);
    window.removeEventListener("afterprint", this.onAfterPrint);
    window.removeEventListener("contextmenu", this.onContextMenu, true);
    window.removeEventListener("selectstart", this.onSelectStart, true);
    window.removeEventListener("dragstart", this.onDragStart, true);
    window.removeEventListener("copy", this.onClipboard, true);
    window.removeEventListener("cut", this.onClipboard, true);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("focus", this.onFocus);
    window.removeEventListener("pagehide", this.onPageHide);
    window.removeEventListener("pageshow", this.onPageShow);
    document.removeEventListener("visibilitychange", this.onVisibility);
    document.removeEventListener("freeze", this.onPageHide);
    window.clearInterval(this.devtoolsTimer);
    for (const timer of this.timers.values()) {
      window.clearTimeout(timer);
    }
    this.timers.clear();
    this.reasons.clear();
    this.render();
    this.restoreDisplayMedia();
    this.shield?.remove();
    this.shield = null;
  }

  panic(reason: string): void {
    this.panicCount++;
    this.options.onPanic(reason);
    this.clearClipboard();
  }

  raise(reason: string, holdMs?: number): void {
    const had = this.reasons.size > 0;
    this.reasons.add(reason);
    if (holdMs !== undefined) {
      window.clearTimeout(this.timers.get(reason));
      this.timers.set(
        reason,
        window.setTimeout(() => this.release(reason), holdMs),
      );
    }
    this.render();
    if (!had) {
      this.options.onShield(true, reason);
    }
  }

  release(reason: string): void {
    if (!this.reasons.delete(reason)) {
      return;
    }
    window.clearTimeout(this.timers.get(reason));
    this.timers.delete(reason);
    this.render();
    if (this.reasons.size === 0) {
      this.options.onShield(false, reason);
    }
  }

  private render(): void {
    const active = this.reasons.size > 0;
    document.documentElement.classList.toggle("veil-shielded", active);
    this.shield?.classList.toggle("shield-on", active);
  }

  private clearClipboard(): void {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        void navigator.clipboard.writeText("").catch(() => undefined);
      }
    } catch {
      return;
    }
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const key = event.key;
    const mod = event.ctrlKey || event.metaKey;
    if (key === "PrintScreen") {
      this.clearClipboard();
      this.raise("printscreen", TIMED_REASON_MS);
      this.panic("printscreen");
      return;
    }
    if (mod && key.toLowerCase() === "p") {
      event.preventDefault();
      event.stopPropagation();
      this.raise("print", TIMED_REASON_MS);
      return;
    }
    if (mod && key.toLowerCase() === "s") {
      event.preventDefault();
      return;
    }
    if (event.metaKey && event.shiftKey && (event.code === "Digit3" || event.code === "Digit4" || event.code === "Digit5" || event.code === "KeyS")) {
      this.raise("capture-chord", TIMED_REASON_MS * 2);
      this.panic("capture-chord");
    }
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    if (event.key === "PrintScreen") {
      this.clearClipboard();
      this.raise("printscreen", TIMED_REASON_MS);
      this.panic("printscreen");
    }
  };

  private readonly onBeforePrint = (): void => {
    this.raise("print");
    this.panic("print");
  };

  private readonly onAfterPrint = (): void => {
    this.release("print");
  };

  private readonly onContextMenu = (event: Event): void => {
    event.preventDefault();
  };

  private readonly onSelectStart = (event: Event): void => {
    if (!this.options.allowSelection(event.target)) {
      event.preventDefault();
    }
  };

  private readonly onDragStart = (event: Event): void => {
    event.preventDefault();
  };

  private readonly onClipboard = (event: ClipboardEvent): void => {
    if (this.options.allowSelection(event.target)) {
      return;
    }
    event.preventDefault();
    event.clipboardData?.setData("text/plain", "");
  };

  private readonly onBlur = (): void => {
    this.raise("blur");
  };

  private readonly onFocus = (): void => {
    if (document.visibilityState === "visible") {
      this.release("blur");
    }
  };

  private readonly onPageHide = (): void => {
    this.raise("hidden");
  };

  private readonly onPageShow = (): void => {
    if (document.visibilityState === "visible") {
      this.release("hidden");
    }
  };

  private readonly onVisibility = (): void => {
    if (document.visibilityState === "hidden") {
      this.raise("hidden");
    } else {
      this.release("hidden");
      if (document.hasFocus()) {
        this.release("blur");
      }
    }
  };

  private checkDevtools(): void {
    const wide = window.outerWidth - window.innerWidth > DEVTOOLS_THRESHOLD;
    const tall = window.outerHeight - window.innerHeight > DEVTOOLS_THRESHOLD;
    const open = wide || tall;
    if (open === this.devtoolsOpen) {
      return;
    }
    this.devtoolsOpen = open;
    if (open) {
      this.raise("devtools");
      if (this.options.scrambleOnDevtools) {
        this.panic("devtools");
      }
    } else {
      this.release("devtools");
    }
  }

  private hookDisplayMedia(): void {
    const devices = navigator.mediaDevices as MediaDevices | undefined;
    if (!devices || typeof devices.getDisplayMedia !== "function") {
      return;
    }
    const original = devices.getDisplayMedia.bind(devices);
    this.originalDisplayMedia = devices.getDisplayMedia;
    devices.getDisplayMedia = async (constraints?: DisplayMediaStreamOptions): Promise<MediaStream> => {
      this.panic("display-capture");
      this.raise("display-capture", TIMED_REASON_MS * 3);
      return original(constraints);
    };
    this.hooked = true;
  }

  private restoreDisplayMedia(): void {
    const devices = navigator.mediaDevices as MediaDevices | undefined;
    if (devices && this.originalDisplayMedia) {
      devices.getDisplayMedia = this.originalDisplayMedia;
    }
    this.originalDisplayMedia = null;
    this.hooked = false;
  }

  private attachNativeBridge(): void {
    const bridge = window.veilNative?.captureGuard;
    if (!bridge) {
      return;
    }
    this.nativeActive = true;
    bridge.setSecure(true);
    bridge.onCaptureChanged?.((capturing) => {
      if (capturing) {
        this.raise("os-capture");
        this.panic("os-capture");
      } else {
        this.release("os-capture");
      }
    });
  }
}
