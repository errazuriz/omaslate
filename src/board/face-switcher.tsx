import { memo } from "preact/compat";
import { useCallback, useEffect, useState } from "preact/hooks";
import { VALID_FACES, type FaceId } from "../shared/types.ts";
import { BoardIcon } from "./icons.tsx";

const STORAGE_KEY = "omaslate.faceOverride";
const AIRPORT_THEME_COLOR = "#0c0d10";

function isValidFace(value: string | null): value is FaceId {
  return value !== null && (VALID_FACES as readonly string[]).includes(value);
}

function readStoredFaceOverride(): FaceId | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return isValidFace(raw) ? raw : null;
  } catch {
    return null;
  }
}

function writeStoredFaceOverride(face: FaceId | null): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (face === null) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, face);
    }
  } catch {
    // Ignore storage failures (e.g., Safari private browsing quota errors).
  }
}

export interface FacePreference {
  face: FaceId;
  override: FaceId | null;
  isOverridden: boolean;
  selectFace: (target: FaceId) => void;
}

export function useFacePreference(
  configFace: FaceId,
  themeBg?: string,
): FacePreference {
  const [override, setOverride] = useState<FaceId | null>(readStoredFaceOverride);

  const face: FaceId = override ?? configFace;
  const isOverridden = override !== null && override !== configFace;

  const selectFace = useCallback(
    (target: FaceId) => {
      // Selecting the config-defined face or re-tapping the active override
      // clears the local override so this Surface follows DeckConfig.face again.
      if (target === configFace || (override !== null && target === override)) {
        writeStoredFaceOverride(null);
        setOverride(null);
        return;
      }
      writeStoredFaceOverride(target);
      setOverride(target);
    },
    [configFace, override],
  );

  // Sync <html> data-face and PWA status bar theme-color
  useEffect(() => {
    document.documentElement.dataset.face = face;
    const meta = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    );
    if (meta) {
      meta.content =
        face === "airport" ? AIRPORT_THEME_COLOR : (themeBg ?? "#111214");
    }
  }, [face, themeBg]);

  return { face, override, isOverridden, selectFace };
}

export interface FaceSwitcherProps {
  face: FaceId;
  isOverridden: boolean;
  themeName?: string;
  onSelect: (face: FaceId) => void;
}

export const FaceSwitcher = memo(function FaceSwitcher({
  face,
  isOverridden,
  themeName,
  onSelect,
}: FaceSwitcherProps) {
  const nextFace: FaceId = face === "airport" ? "omarchy" : "airport";
  const currentName = face === "airport" ? "Airport" : "Omarchy";
  const nextName = nextFace === "airport" ? "Airport" : "Omarchy";
  const shortLabel = face === "airport" ? "AIR" : "OMA";
  const themeSuffix = face === "omarchy" && themeName ? ` · ${themeName}` : "";
  const overrideSuffix = isOverridden ? " (local override)" : "";
  const tooltip = `Switch Face (current: ${currentName}${themeSuffix}${overrideSuffix} — tap for ${nextName})`;

  return (
    <button
      type="button"
      class="face-switcher-btn"
      data-face-current={face}
      data-overridden={isOverridden ? "true" : "false"}
      aria-label={`Switch Face (current: ${currentName}, switch to ${nextName})`}
      title={tooltip}
      onClick={() => onSelect(nextFace)}
    >
      <BoardIcon name="contrast" size={13} class="face-switcher-icon" />
      <span class="face-switcher-tag">{shortLabel}</span>
    </button>
  );
});
