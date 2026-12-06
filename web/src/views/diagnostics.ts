import { h, clear, toast } from "../util/dom";
import {
  DEFAULT_FPS,
  LIMITATION_NOTE,
  MAX_FPS,
  MIN_FPS,
  STRENGTH_PRESETS,
  Flicker,
  averageFrames,
  checkPalette,
  denoisedLeak,
  disposeFrameSet,
  fitToBand,
  layoutText,
  maskingMargin,
  measureLeak,
  measureRefreshRate,
  parseColor,
  renderSource,
  sizeCanvasExact,
  splitFrames,
  type FrameSet,
  type PatternKind,
  type StrengthName,
} from "../render/liquid-tint";
import { BUBBLE_FONT } from "../render/bubble";
import { resetTintSettings, saveTintSettings, tintSettings } from "../render/tint-settings";
import { installStatus, promptInstall } from "../pwa";
import { CAPTURE_LIMITATIONS, NATIVE_SEAM_NOTE } from "../privacy/capture-guard";
import type { AppContext, View } from "../context";

const SAMPLE_TEXT = "The quick brown fox jumps over 13 lazy dogs. 0123456789";

function select(options: string[], value: string): HTMLSelectElement {
  const el = h("select", {});
  for (const option of options) {
    el.append(h("option", { value: option }, option));
  }
  el.value = value;
  return el;
}

function labelled(text: string, control: HTMLElement): HTMLElement {
  return h("label", { class: "field field-inline" }, h("span", {}, text), control);
}

function section(title: string, ...children: Array<Node | null>): HTMLElement {
  return h("section", { class: "diag-section glass" }, h("h3", {}, title), ...children);
}

export function renderDiagnostics(root: HTMLElement, ctx: AppContext): View {
  clear(root);
  let flicker: Flicker | null = null;
  let previewSet: FrameSet | null = null;
  let destroyed = false;

  const output = h("pre", { class: "diag-output", role: "status" }, "Run the self-test to measure leakage.");
  const strength = select(Object.keys(STRENGTH_PRESETS), tintSettings.strength);
  const fps = h("input", { type: "number", min: String(MIN_FPS), max: String(MAX_FPS), value: String(tintSettings.fps) });
  const planes = select(["2", "3", "4"], String(tintSettings.planes));
  const pattern = select(["stripe", "diagonal", "crosshatch", "none"], tintSettings.pattern);
  const jitter = h("input", { type: "checkbox", checked: tintSettings.jitter });
  const band = h("input", { type: "checkbox", checked: tintSettings.band });
  const color = h("input", { type: "text", value: tintSettings.palette.color, maxLength: 7 });
  const background = h("input", { type: "text", value: tintSettings.palette.background, maxLength: 7 });
  const preview = h("canvas", { class: "diag-preview" });
  const paletteNote = h("p", { class: "muted" });
  const wsInfo = h("pre", { class: "diag-output" });
  const pwaInfo = h("pre", { class: "diag-output" });
  const guardInfo = h("pre", { class: "diag-output" });
  const keyInfo = h("pre", { class: "diag-output" });
  const motionWarning = h("p", { class: "warn", hidden: true }, "prefers-reduced-motion is enabled: liquid_tint masking is OFF and text is displayed statically.");

  const readSettings = (): boolean => {
    const fpsValue = Number(fps.value);
    if (!Number.isFinite(fpsValue) || fpsValue < MIN_FPS || fpsValue > MAX_FPS) {
      toast("fps must be between " + MIN_FPS + " and " + MAX_FPS, "error");
      return false;
    }
    try {
      parseColor(color.value);
      parseColor(background.value);
    } catch {
      toast("colours must be #rgb or #rrggbb", "error");
      return false;
    }
    tintSettings.strength = strength.value as StrengthName;
    tintSettings.fps = fpsValue;
    tintSettings.planes = Number(planes.value);
    tintSettings.pattern = pattern.value as PatternKind;
    tintSettings.jitter = jitter.checked;
    tintSettings.band = band.checked;
    tintSettings.palette = { color: color.value, background: background.value };
    return true;
  };

  const updatePaletteNote = (): void => {
    try {
      const check = checkPalette(color.value, background.value);
      const fit = fitToBand(color.value, background.value);
      const margin = maskingMargin(fit.color, fit.background);
      paletteNote.textContent =
        "contrast " + check.ratio.toFixed(2) + ":1 (" + check.grade + ")" + (fit.moved ? ", will be fitted to " + fit.color + " on " + fit.background : ", maskable as authored") +
        ". swing/contrast margin " + margin.margin.toFixed(2) + (check.warnings.length > 0 ? ". " + check.warnings.join("; ") : "");
    } catch {
      paletteNote.textContent = "invalid colour";
    }
  };

  const startPreview = (): void => {
    flicker?.destroy();
    if (previewSet) {
      disposeFrameSet(previewSet);
    }
    const dpr = window.devicePixelRatio || 1;
    const layout = layoutText(SAMPLE_TEXT, BUBBLE_FONT, 300);
    previewSet = splitFrames(SAMPLE_TEXT, BUBBLE_FONT, layout.width, layout.height, dpr, tintSettings.strength, tintSettings.palette, {
      planes: tintSettings.planes,
      pattern: tintSettings.pattern,
    });
    sizeCanvasExact(preview, previewSet.width, previewSet.height, dpr);
    flicker = new Flicker(preview, previewSet, { fps: tintSettings.fps, jitter: tintSettings.jitter, band: tintSettings.band });
    void measureRefreshRate(24).then((hz) => {
      flicker?.setRefreshRate(hz);
    });
    flicker.start();
    motionWarning.hidden = flicker.masking;
  };

  const runSelfTest = async (): Promise<void> => {
    if (!readSettings()) {
      return;
    }
    output.textContent = "Running...";
    await new Promise((resolve) => setTimeout(resolve, 30));
    const dpr = window.devicePixelRatio || 1;
    const layout = layoutText(SAMPLE_TEXT, BUBBLE_FONT, 300);
    const set = splitFrames(SAMPLE_TEXT, BUBBLE_FONT, layout.width, layout.height, dpr, tintSettings.strength, tintSettings.palette, {
      planes: tintSettings.planes,
      pattern: tintSettings.pattern,
      keepCoverage: true,
    });
    const coverage = set.coverage;
    if (!coverage) {
      output.textContent = "coverage unavailable";
      return;
    }
    const fit = set.palette;
    const source = renderSource(coverage, parseColor(fit.color), parseColor(fit.background));
    const averaged = averageFrames(set.frames, source);
    const sourceLeak = await measureLeak(source, coverage, set.width, set.height);
    const leaks: number[] = [];
    for (const frame of set.frames) {
      leaks.push(await measureLeak(frame, coverage, set.width, set.height));
    }
    const denoise = await denoisedLeak(set.planes[0] ?? source, coverage, set.width, set.height, Math.max(2, set.block * 2));
    const margin = maskingMargin(fit.color, fit.background);
    const mean = leaks.reduce((a, b) => a + b, 0) / leaks.length;
    const lines = [
      "canvas: " + set.width + "x" + set.height + " device px (dpr " + dpr + ")",
      "stroke: " + set.stroke.toFixed(2) + " px, noise block: " + set.block + " px (" + STRENGTH_PRESETS[tintSettings.strength].blockMultiplier + "x stroke)",
      "planes: " + set.planeCount + ", frames in cycle: " + set.frames.length + ", pattern: " + set.pattern,
      "palette: " + fit.color + " on " + fit.background + (fit.moved ? " (fitted)" : "") + ", wcag ratio " + fit.ratio.toFixed(2),
      "masking margin (swing/contrast): " + margin.margin.toFixed(2),
      "averageFrames: max error " + averaged.maxErrorCodes + " codes, rms " + averaged.rmsErrorCodes.toFixed(3) + ", max linear error " + averaged.maxLinearError.toExponential(2) + " => " + (averaged.maxErrorCodes <= 2 ? "PASS" : "FAIL"),
      "measureLeak: source " + sourceLeak.toFixed(3) + ", single frame max " + Math.max(...leaks).toFixed(3) + ", mean " + mean.toFixed(3),
      "denoisedLeak: " + denoise.score.toFixed(3) + " at box radius " + denoise.radius + " px",
      "leak method: matched-filter correlation against the true glyph mask (1.0 = fully readable); plug an OCR engine through LeakOptions.recognize for text accuracy",
      "scope: " + LIMITATION_NOTE,
    ];
    output.textContent = lines.join("\n");
    disposeFrameSet(set);
    source.fill(0);
  };

  const refreshInfo = (): void => {
    const status = installStatus();
    wsInfo.textContent = ["state: " + ctx.ws.state, "reconnect attempts: " + ctx.ws.reconnectAttempts, "clock skew vs server: " + ctx.api.clockSkew + " s"].join("\n");
    pwaInfo.textContent = [
      "standalone: " + status.standalone,
      "service worker: " + status.serviceWorker,
      "install prompt available: " + status.installPromptAvailable,
      "secure context: " + status.secureContext,
      "prefers-reduced-motion: " + status.reducedMotion,
    ].join("\n");
    const guard = ctx.guard.status;
    guardInfo.textContent = [
      "installed: " + guard.installed,
      "shielded: " + guard.shielded + (guard.reasons.length > 0 ? " (" + guard.reasons.join(", ") + ")" : ""),
      "devtools open: " + guard.devtoolsOpen,
      "native bridge: " + guard.nativeBridge,
      "getDisplayMedia hooked: " + guard.displayCaptureHooked,
      "panic wipes: " + guard.panics,
      "",
      ...CAPTURE_LIMITATIONS,
      "",
      NATIVE_SEAM_NOTE,
    ].join("\n");
    keyInfo.textContent = [
      "veil_id: " + ctx.identity.profile.id,
      "handle: " + ctx.identity.profile.handle,
      "x25519 key extractable: " + ctx.identity.x25519.private.extractable,
      "ed25519 key extractable: " + ctx.identity.ed25519.private.extractable,
      "local vault key extractable: " + ctx.identity.vault.extractable,
    ].join("\n");
    motionWarning.hidden = !status.reducedMotion;
  };
  refreshInfo();
  const offState = ctx.ws.on("state", refreshInfo);
  const infoTimer = window.setInterval(refreshInfo, 2000);

  const apply = h("button", { class: "btn btn-primary", type: "button" }, "Apply and save");
  apply.addEventListener("click", () => {
    void (async () => {
      if (!readSettings()) {
        return;
      }
      await saveTintSettings();
      startPreview();
      updatePaletteNote();
      toast("liquid_tint settings saved");
    })();
  });
  const reset = h("button", { class: "btn", type: "button" }, "Reset defaults");
  reset.addEventListener("click", () => {
    void (async () => {
      await resetTintSettings();
      strength.value = tintSettings.strength;
      fps.value = String(DEFAULT_FPS);
      planes.value = String(tintSettings.planes);
      pattern.value = tintSettings.pattern;
      jitter.checked = tintSettings.jitter;
      band.checked = tintSettings.band;
      color.value = tintSettings.palette.color;
      background.value = tintSettings.palette.background;
      startPreview();
      updatePaletteNote();
    })();
  });
  const runButton = h("button", { class: "btn", type: "button" }, "Run self-test");
  runButton.addEventListener("click", () => {
    void runSelfTest();
  });
  color.addEventListener("input", updatePaletteNote);
  background.addEventListener("input", updatePaletteNote);
  updatePaletteNote();

  const probe = h("button", { class: "btn", type: "button" }, "Probe server");
  probe.addEventListener("click", () => {
    void (async () => {
      try {
        const meta = await ctx.api.meta();
        toast("veilserver " + meta.version + ", protocol " + meta.protocol);
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), "error");
      }
    })();
  });
  const install = h("button", { class: "btn", type: "button" }, "Install app");
  install.addEventListener("click", () => {
    void promptInstall().then((result) => toast("install: " + result));
  });
  const rotate = h("button", { class: "btn", type: "button" }, "Rotate identity (wipe, then set up with backup)");
  rotate.addEventListener("click", () => {
    if (window.confirm("This wipes this device and creates a new identity. Contacts must re-pair. Continue?")) {
      void ctx.wipe();
    }
  });
  const wipe = h("button", { class: "btn btn-danger", type: "button" }, "Wipe all local data");
  wipe.addEventListener("click", () => {
    if (window.confirm("Delete all keys, contacts and messages from this device?")) {
      void ctx.wipe();
    }
  });

  root.append(
    h(
      "main",
      { class: "diagnostics" },
      h("header", { class: "bar glass" }, h("button", { class: "btn btn-ghost", type: "button", on: { click: () => ctx.navigate("chat") } }, "Back"), h("h2", {}, "Diagnostics")),
      motionWarning,
      section(
        "liquid_tint",
        h("div", { class: "preview-wrap" }, preview),
        h("div", { class: "grid" }, labelled("strength", strength), labelled("fps (1-120)", fps), labelled("planes", planes), labelled("pattern", pattern), labelled("jitter", jitter), labelled("rolling band", band), labelled("text colour", color), labelled("bubble colour", background)),
        paletteNote,
        h("div", { class: "row" }, apply, runButton, reset),
        output,
      ),
      section("WebSocket", wsInfo, h("div", { class: "row" }, probe)),
      section("PWA", pwaInfo, h("div", { class: "row" }, install)),
      section("Capture guard", guardInfo),
      section(
        "Keys",
        keyInfo,
        h("p", { class: "muted" }, "Private keys are non-extractable, so a backup can only be created while an identity is being set up. Rotate the identity to produce a fresh encrypted backup, or restore an existing backup from the setup screen."),
        h("div", { class: "row" }, rotate),
      ),
      section("Local data", h("div", { class: "row" }, wipe)),
    ),
  );
  startPreview();

  return {
    destroy: () => {
      if (destroyed) {
        return;
      }
      destroyed = true;
      window.clearInterval(infoTimer);
      offState();
      flicker?.destroy();
      if (previewSet) {
        disposeFrameSet(previewSet);
      }
      clear(root);
    },
  };
}
