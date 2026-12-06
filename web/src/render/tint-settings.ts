import { idbGet, idbPut } from "../storage/store";
import { DEFAULT_FPS, DEFAULT_PALETTE, type Palette, type PatternKind, type StrengthName } from "./liquid-tint";

export interface TintSettings {
  strength: StrengthName;
  fps: number;
  ambientFps: number;
  planes: number;
  pattern: PatternKind;
  jitter: boolean;
  band: boolean;
  palette: Palette;
}

export const DEFAULT_TINT_SETTINGS: TintSettings = {
  strength: "medium",
  fps: DEFAULT_FPS,
  ambientFps: 30,
  planes: 2,
  pattern: "stripe",
  jitter: true,
  band: true,
  palette: { ...DEFAULT_PALETTE },
};

export const tintSettings: TintSettings = { ...DEFAULT_TINT_SETTINGS, palette: { ...DEFAULT_TINT_SETTINGS.palette } };

export async function loadTintSettings(): Promise<void> {
  const stored = await idbGet<Partial<TintSettings>>("meta", "tint");
  if (!stored) {
    return;
  }
  Object.assign(tintSettings, stored);
  tintSettings.palette = { ...DEFAULT_PALETTE, ...(stored.palette ?? {}) };
}

export async function saveTintSettings(): Promise<void> {
  await idbPut("meta", "tint", { ...tintSettings, palette: { ...tintSettings.palette } });
}

export async function resetTintSettings(): Promise<void> {
  Object.assign(tintSettings, DEFAULT_TINT_SETTINGS);
  tintSettings.palette = { ...DEFAULT_PALETTE };
  await saveTintSettings();
}
