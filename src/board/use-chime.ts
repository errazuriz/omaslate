import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { T3ThreadPhase } from "../shared/types.ts";

const CHIME_STORAGE_KEY = "omaslate.chimeEnabled";

type ChimeTone = "perm" | "input" | "failed" | "done" | "confirm";

interface ToneNote {
  freq: number;
  start: number;
  duration: number;
  gain: number;
  type?: OscillatorType;
}

const CHIME_PATTERNS: Record<ChimeTone, ToneNote[]> = {
  // Warm amber attention two-tone (A5 -> D6)
  perm: [
    { freq: 880, start: 0, duration: 0.16, gain: 0.11, type: "sine" },
    { freq: 1174.66, start: 0.13, duration: 0.24, gain: 0.12, type: "sine" },
  ],
  // Crisp indigo question ping (G5 -> C6)
  input: [
    { freq: 783.99, start: 0, duration: 0.15, gain: 0.1, type: "sine" },
    { freq: 1046.5, start: 0.12, duration: 0.22, gain: 0.11, type: "sine" },
  ],
  // Distinct descending alert for failed (E5 -> C5)
  failed: [
    { freq: 659.25, start: 0, duration: 0.16, gain: 0.11, type: "triangle" },
    { freq: 523.25, start: 0.14, duration: 0.28, gain: 0.11, type: "triangle" },
  ],
  // Soft completion chime (C5 -> G5)
  done: [
    { freq: 523.25, start: 0, duration: 0.14, gain: 0.08, type: "sine" },
    { freq: 783.99, start: 0.11, duration: 0.22, gain: 0.08, type: "sine" },
  ],
  // Subtle single soft tick when user enables chime
  confirm: [
    { freq: 880, start: 0, duration: 0.12, gain: 0.06, type: "sine" },
  ],
};

function readStoredChimeEnabled(): boolean {
  try {
    return window.localStorage.getItem(CHIME_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

export interface ChimeController {
  enabled: boolean;
  toggle: () => void;
  playForPhase: (phase: T3ThreadPhase) => void;
}

export function useChime(): ChimeController {
  const [enabled, setEnabled] = useState<boolean>(() => readStoredChimeEnabled());
  const ctxRef = useRef<AudioContext | null>(null);

  useEffect(() => {
    return () => {
      void ctxRef.current?.close().catch(() => {});
      ctxRef.current = null;
    };
  }, []);

  const ensureAudioContext = useCallback((): AudioContext | null => {
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;
    try {
      if (!ctxRef.current || ctxRef.current.state === "closed") {
        ctxRef.current = new Ctor();
      }
      if (ctxRef.current.state === "suspended") {
        void ctxRef.current.resume().catch(() => {});
      }
      return ctxRef.current;
    } catch {
      return null;
    }
  }, []);

  const playPattern = useCallback(
    (tone: ChimeTone) => {
      const ctx = ensureAudioContext();
      if (!ctx) return;

      const notes = CHIME_PATTERNS[tone];
      const baseTime = ctx.currentTime + 0.01;

      for (const note of notes) {
        try {
          const osc = ctx.createOscillator();
          const gainNode = ctx.createGain();
          osc.type = note.type ?? "sine";
          osc.frequency.setValueAtTime(note.freq, baseTime + note.start);

          gainNode.gain.setValueAtTime(0.0001, baseTime + note.start);
          gainNode.gain.exponentialRampToValueAtTime(
            note.gain,
            baseTime + note.start + 0.015,
          );
          gainNode.gain.exponentialRampToValueAtTime(
            0.0001,
            baseTime + note.start + note.duration,
          );

          osc.connect(gainNode);
          gainNode.connect(ctx.destination);

          osc.start(baseTime + note.start);
          osc.stop(baseTime + note.start + note.duration + 0.02);
        } catch {
          // Ignore Web Audio scheduling errors on restricted browsers.
        }
      }
    },
    [ensureAudioContext],
  );

  const toggle = useCallback(() => {
    setEnabled((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(CHIME_STORAGE_KEY, next ? "true" : "false");
      } catch {
        // Ignore storage write failures (e.g. private browsing).
      }
      if (next) {
        // Unlock AudioContext inside direct user gesture (required on iPad Safari).
        playPattern("confirm");
      }
      return next;
    });
  }, [playPattern]);

  const playForPhase = useCallback(
    (phase: T3ThreadPhase) => {
      if (!enabled) return;
      if (
        phase === "perm" ||
        phase === "input" ||
        phase === "failed" ||
        phase === "done"
      ) {
        playPattern(phase);
      }
    },
    [enabled, playPattern],
  );

  return { enabled, toggle, playForPhase };
}
