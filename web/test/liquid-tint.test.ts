import { describe, expect, it } from "vitest";
import {
  STRENGTH_PRESETS,
  averageFrames,
  cellVector,
  checkPalette,
  contrastRatio,
  correlationScore,
  denoisedLeak,
  estimateStrokeWidth,
  fitToBand,
  maskingMargin,
  layoutText,
  luminanceOf,
  measureLeak,
  mulberry32,
  parseColor,
  renderSource,
  splitPlanes,
  textSimilarity,
  boxBlur,
  type Pixels,
} from "../src/render/liquid-tint";

const WIDTH = 160;
const HEIGHT = 64;

function syntheticCoverage(strokeWidth: number): Float32Array {
  const coverage = new Float32Array(WIDTH * HEIGHT);
  for (let x = 12; x < WIDTH - 12; x += strokeWidth * 3) {
    for (let y = 12; y < HEIGHT - 12; y++) {
      for (let s = 0; s < strokeWidth; s++) {
        coverage[y * WIDTH + x + s] = 1;
      }
    }
  }
  for (let y = 28; y < 28 + strokeWidth; y++) {
    for (let x = 12; x < WIDTH - 12; x++) {
      coverage[y * WIDTH + x] = 1;
    }
  }
  return coverage;
}

describe("palette fitting", () => {
  it("leaves the default mid-tone palette untouched", () => {
    const fit = fitToBand("#9ea6b4", "#6b7280");
    expect(fit.moved).toBe(false);
    expect(fit.color).toBe("#9ea6b4");
    expect(fit.background).toBe("#6b7280");
    expect(fit.ratio).toBeGreaterThan(1.5);
  });

  it("substitutes pure white on pure black while keeping light-on-dark polarity", () => {
    const fit = fitToBand("#ffffff", "#000000");
    expect(fit.moved).toBe(true);
    const fg = parseColor(fit.color);
    const bg = parseColor(fit.background);
    for (const channel of [...fg, ...bg]) {
      expect(channel).toBeGreaterThanOrEqual(64);
      expect(channel).toBeLessThanOrEqual(224);
    }
    expect(contrastRatio(fg, bg)).toBeGreaterThan(3);
    expect(fg[0]).toBeGreaterThan(bg[0]);
  });

  it("keeps dark-on-light polarity and hue where possible", () => {
    const fit = fitToBand("#000000", "#ffffff");
    expect(parseColor(fit.color)[0]).toBeLessThan(parseColor(fit.background)[0]);
  });

  it("desaturates only when a pinned channel leaves no choice", () => {
    const fit = fitToBand("#ff0000", "#003300");
    expect(fit.moved).toBe(true);
    const fg = parseColor(fit.color);
    expect(Math.max(...fg)).toBeLessThanOrEqual(224);
    expect(Math.min(...fg)).toBeGreaterThanOrEqual(64);
    expect(fg[0]).toBeGreaterThan(fg[1]);
  });

  it("grades palettes and lists warnings", () => {
    expect(checkPalette("#9ea6b4", "#6b7280").grade).toBe("good");
    const saturated = checkPalette("#ffffff", "#000000");
    expect(saturated.grade).toBe("weak");
    expect(saturated.warnings.length).toBeGreaterThan(0);
    expect(checkPalette("#808080", "#818181").grade).toBe("weak");
  });
});

describe("plane splitting", () => {
  const color = parseColor("#9ea6b4");
  const background = parseColor("#6b7280");

  it("derives the noise block from twice the stroke width", () => {
    const coverage = syntheticCoverage(3);
    const stroke = estimateStrokeWidth(coverage, WIDTH, HEIGHT, 1);
    expect(stroke).toBeGreaterThan(2);
    expect(stroke).toBeLessThan(4.5);
    const set = splitPlanes({ coverage, width: WIDTH, height: HEIGHT, color, background, preset: STRENGTH_PRESETS.medium, stroke: 3, seed: 7 });
    expect(set.block).toBe(6);
  });

  for (const count of [2, 3, 4]) {
    for (const pattern of ["none", "stripe", "diagonal", "crosshatch"] as const) {
      it("planes average back to the source with " + count + " planes and pattern " + pattern, () => {
        const coverage = syntheticCoverage(3);
        const set = splitPlanes({
          coverage,
          width: WIDTH,
          height: HEIGHT,
          color,
          background,
          preset: STRENGTH_PRESETS.strong,
          planes: count,
          stroke: 3,
          pattern,
          seed: 11,
        });
        const source = renderSource(coverage, color, background);
        const planesResult = averageFrames(set.planes, source);
        expect(planesResult.maxErrorCodes).toBeLessThanOrEqual(2);
        const framesResult = averageFrames(set.frames, source);
        expect(framesResult.maxErrorCodes).toBeLessThanOrEqual(2);
      });
    }
  }

  it("never lets a plane clip outside the available headroom", () => {
    const coverage = syntheticCoverage(3);
    const set = splitPlanes({ coverage, width: WIDTH, height: HEIGHT, color, background, preset: STRENGTH_PRESETS.strong, stroke: 3, seed: 3 });
    for (const frame of set.frames) {
      let min = 255;
      for (let i = 0; i < frame.length; i += 4) {
        min = Math.min(min, frame[i] ?? 255);
      }
      expect(min).toBeGreaterThanOrEqual(0);
    }
  });

  it("makes a single captured frame far less readable than the source", async () => {
    const coverage = syntheticCoverage(3);
    const source = renderSource(coverage, color, background);
    const sourceLeak = await measureLeak(source, coverage, WIDTH, HEIGHT);
    expect(sourceLeak).toBeGreaterThan(0.95);
    for (const name of ["medium", "strong"] as const) {
      const set = splitPlanes({ coverage, width: WIDTH, height: HEIGHT, color, background, preset: STRENGTH_PRESETS[name], stroke: 3, seed: 5 });
      const leaks: number[] = [];
      for (const frame of set.frames) {
        leaks.push(await measureLeak(frame, coverage, WIDTH, HEIGHT));
      }
      expect(Math.max(...leaks)).toBeLessThan(0.8);
      expect(Math.max(...leaks)).toBeLessThan(sourceLeak - 0.15);
    }
  });

  it("is harder to denoise at 2x stroke than at 1x stroke", async () => {
    const coverage = syntheticCoverage(3);
    const trials = async (multiplier: number): Promise<number> => {
      let worst = 0;
      for (let seed = 1; seed <= 4; seed++) {
        const set = splitPlanes({
          coverage,
          width: WIDTH,
          height: HEIGHT,
          color,
          background,
          preset: { amplitude: 1.1, blockMultiplier: multiplier, hardness: 1 },
          stroke: 3,
          pattern: "none",
          seed,
        });
        const first = set.planes[0] as Pixels;
        const result = await denoisedLeak(first, coverage, WIDTH, HEIGHT, 8);
        worst = Math.max(worst, result.score);
      }
      return worst;
    };
    const fine = await trials(0.5);
    const matched = await trials(2);
    expect(matched).toBeLessThan(fine);
  });

  it("is deterministic for a fixed seed", () => {
    const coverage = syntheticCoverage(3);
    const a = splitPlanes({ coverage, width: WIDTH, height: HEIGHT, color, background, preset: STRENGTH_PRESETS.medium, stroke: 3, seed: 99 });
    const b = splitPlanes({ coverage, width: WIDTH, height: HEIGHT, color, background, preset: STRENGTH_PRESETS.medium, stroke: 3, seed: 99 });
    expect(Buffer.compare(Buffer.from(a.frames[0] as Pixels), Buffer.from(b.frames[0] as Pixels))).toBe(0);
  });
});

describe("masking margin", () => {
  it("reports the swing to contrast ratio that bounds single frame masking", () => {
    const fit = fitToBand("#9ea6b4", "#6b7280");
    const margin = maskingMargin(fit.color, fit.background);
    expect(margin.swing).toBeGreaterThan(0.1);
    expect(margin.contrast).toBeGreaterThan(0.1);
    expect(margin.margin).toBeCloseTo(margin.swing / margin.contrast, 6);
    const tighter = maskingMargin("#8a93a3", "#6b7280");
    expect(tighter.margin).toBeGreaterThan(margin.margin);
  });
});

describe("noise vectors", () => {
  it("sum to zero and stay within unit amplitude for every hardness", () => {
    const rng = mulberry32(1234);
    const out = new Float32Array(4);
    for (const n of [2, 3, 4]) {
      for (const hardness of [0, 0.5, 0.85, 1]) {
        for (let i = 0; i < 200; i++) {
          cellVector(rng, n, hardness, out, 0);
          let sum = 0;
          for (let k = 0; k < n; k++) {
            sum += out[k] ?? 0;
            expect(Math.abs(out[k] ?? 0)).toBeLessThanOrEqual(1.0001);
          }
          expect(Math.abs(sum)).toBeLessThan(1e-5);
        }
      }
    }
  });

  it("slams every plane to full amplitude at hardness 1 with two planes", () => {
    const rng = mulberry32(5);
    const out = new Float32Array(2);
    cellVector(rng, 2, 1, out, 0);
    expect(Math.abs(out[0] ?? 0)).toBeCloseTo(1, 5);
    expect(Math.abs(out[1] ?? 0)).toBeCloseTo(1, 5);
  });
});

describe("helpers", () => {
  it("wraps text using the supplied measurer", () => {
    const layout = layoutText("alpha beta gamma delta", "16px sans-serif", 120, 10, (s) => s.length * 8);
    expect(layout.lines.length).toBeGreaterThan(1);
    for (const line of layout.lines) {
      expect(line.length * 8).toBeLessThanOrEqual(100);
    }
    expect(layout.height).toBe(layout.lines.length * layout.lineHeight + 20);
  });

  it("breaks words longer than the line", () => {
    const layout = layoutText("abcdefghijklmnopqrstuvwxyz", "16px sans-serif", 60, 10, (s) => s.length * 8);
    expect(layout.lines.length).toBeGreaterThan(2);
    expect(layout.lines.join("")).toBe("abcdefghijklmnopqrstuvwxyz");
  });

  it("scores text similarity", () => {
    expect(textSimilarity("hello world", "hello world")).toBe(1);
    expect(textSimilarity("hello world", "")).toBe(0);
    expect(textSimilarity("hello", "hallo")).toBeCloseTo(0.8, 5);
  });

  it("box blur preserves the mean of a constant field and spreads an impulse", () => {
    const field = new Float32Array(25).fill(0.5);
    const blurred = boxBlur(field, 5, 5, 2);
    for (const v of blurred) {
      expect(v).toBeCloseTo(0.5, 6);
    }
    const impulse = new Float32Array(25);
    impulse[12] = 1;
    const spread = boxBlur(impulse, 5, 5, 1);
    expect(spread[12]).toBeCloseTo(1 / 9, 6);
    expect(spread[0]).toBe(0);
  });

  it("correlation is zero for constant frames", () => {
    const coverage = new Float32Array(16).map((_, i) => (i % 2 === 0 ? 1 : 0));
    expect(correlationScore(new Float32Array(16).fill(0.3), coverage)).toBe(0);
    const frame = new Uint8ClampedArray(16 * 4).fill(128) as Pixels;
    expect(luminanceOf(frame, 4, 4).length).toBe(16);
  });
});
