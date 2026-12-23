import { KeyRound } from "lucide-react";
import { IDP_ICON_PATHS, PRESET_ICON_BRAND } from "./idp-icons";
import type { Preset } from "./sign-in-presets";

/** Decorative: the tile's text label stays the accessible name. Monochrome via currentColor. */
export function PresetIcon({ preset }: { preset: Preset }) {
  const box = "flex h-6 w-6 shrink-0 items-center justify-center rounded border border-border text-fg-dim";
  const brand = PRESET_ICON_BRAND[preset.id];
  const path = brand ? IDP_ICON_PATHS[brand] : undefined;
  if (path) {
    return (
      <span className={box} data-testid={`sign-in-preset-icon-${preset.id}`} data-icon="svg" aria-hidden>
        <svg viewBox="0 0 24 24" width={16} height={16} fill="currentColor" aria-hidden="true"><path d={path} /></svg>
      </span>
    );
  }
  if (preset.group === "custom") {
    return (
      <span className={box} data-testid={`sign-in-preset-icon-${preset.id}`} data-icon="svg" aria-hidden>
        <KeyRound size={14} aria-hidden />
      </span>
    );
  }
  return (
    <span className={`${box} text-xs font-semibold`} data-testid={`sign-in-preset-icon-${preset.id}`} data-icon="initial" aria-hidden>
      {preset.name.trim().charAt(0).toUpperCase()}
    </span>
  );
}
