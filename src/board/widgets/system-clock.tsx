import { memo } from "preact/compat";
import { useRef } from "preact/hooks";
import type { SystemClockState } from "../../shared/types.ts";
import {
  advanceFlapSlots,
  extractClockDigits,
  type FlapSlotState,
  SplitFlapCard,
  SplitFlapDigit,
} from "../split-flap.tsx";
import type { WidgetViewProps } from "../widget-registry.tsx";

const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();
const timeFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getDateFormatter(
  locale?: string,
  timeZone?: string,
): Intl.DateTimeFormat {
  const key = `${locale ?? "default"}|${timeZone ?? "default"}`;
  let formatter = dateFormatterCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      weekday: "short",
      month: "short",
      day: "numeric",
      ...(timeZone ? { timeZone } : {}),
    });
    dateFormatterCache.set(key, formatter);
  }
  return formatter;
}

function getTimeFormatter(
  locale?: string,
  timeZone?: string,
): Intl.DateTimeFormat {
  const key = `${locale ?? "default"}|${timeZone ?? "default"}`;
  let formatter = timeFormatterCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      ...(timeZone ? { timeZone } : {}),
    });
    timeFormatterCache.set(key, formatter);
  }
  return formatter;
}

function formatLocalFallback(safe: Date): { time: string; date: string } {
  const hours = String(safe.getHours()).padStart(2, "0");
  const minutes = String(safe.getMinutes()).padStart(2, "0");
  const seconds = String(safe.getSeconds()).padStart(2, "0");
  const date = getDateFormatter().format(safe);
  return {
    time: `${hours}:${minutes}:${seconds}`,
    date: date.toUpperCase(),
  };
}

export function formatClock(
  timestamp?: string,
  locale?: string,
  timeZone?: string,
): { time: string; date: string } {
  const dateObj = timestamp ? new Date(timestamp) : new Date();
  const safe = Number.isNaN(dateObj.getTime()) ? new Date() : dateObj;

  try {
    const parts = getTimeFormatter(locale, timeZone).formatToParts(safe);
    const hour = parts.find((p) => p.type === "hour")?.value;
    const minute = parts.find((p) => p.type === "minute")?.value;
    const second = parts.find((p) => p.type === "second")?.value;
    const date = getDateFormatter(locale, timeZone).format(safe);

    if (hour && minute && second) {
      const normalizedHour = hour === "24" ? "00" : hour.padStart(2, "0");
      return {
        time: `${normalizedHour}:${minute.padStart(2, "0")}:${second.padStart(2, "0")}`,
        date: date.toUpperCase(),
      };
    }
  } catch {
    // Fall back to local timezone if an invalid timeZone or locale ever arrives.
  }

  return formatLocalFallback(safe);
}

function formatMemoryDetail(
  usedMb: number | null | undefined,
  totalMb: number | null | undefined,
): string {
  if (usedMb == null || totalMb == null) return "—";
  const usedGb = (usedMb / 1024).toFixed(1);
  const totalGb = (totalMb / 1024).toFixed(1);
  return `${usedGb} / ${totalGb} GB`;
}

export const SystemClockWidget = memo(function SystemClockWidget({
  config,
  state,
}: WidgetViewProps<SystemClockState>) {
  const locale =
    typeof config.options?.locale === "string"
      ? config.options.locale
      : undefined;
  const timeZone =
    typeof config.options?.timeZone === "string"
      ? config.options.timeZone
      : undefined;

  const { time, date } = formatClock(state?.timestamp, locale, timeZone);
  const cpuPercent = state?.cpuPercent ?? null;
  const memPercent = state?.memPercent ?? null;

  const slotsRef = useRef<FlapSlotState[] | null>(null);
  const digits = extractClockDigits(time);
  const slots = advanceFlapSlots(slotsRef.current, digits);
  slotsRef.current = slots;

  const cpuText = cpuPercent !== null ? `${cpuPercent}%` : "—";
  const memText = memPercent !== null ? `${memPercent}%` : "—";
  const cpuScale = Math.max(0, Math.min(100, cpuPercent ?? 0)) / 100;
  const memScale = Math.max(0, Math.min(100, memPercent ?? 0)) / 100;

  return (
    <div class="widget-clock-shell">
      <div class="widget-card-header clock-card-header">
        <span class="widget-card-title">
          {config?.title ?? config?.id ?? "System & Clock"}
        </span>
        <SplitFlapCard
          className="clock-date"
          toneClass="flap-tone-amber-dark"
          value={date}
          delayMs={150}
        />
      </div>

      <div class="widget-card-body">
        <div class="widget-clock">
          <div class="clock-time" aria-label={time}>
            <SplitFlapDigit slot={slots[0]!} slotIndex={0} />
            <SplitFlapDigit slot={slots[1]!} slotIndex={1} />
            <span class="clock-sep" aria-hidden="true">
              :
            </span>
            <SplitFlapDigit slot={slots[2]!} slotIndex={2} />
            <SplitFlapDigit slot={slots[3]!} slotIndex={3} />
            <span class="clock-sep" aria-hidden="true">
              :
            </span>
            <SplitFlapDigit slot={slots[4]!} slotIndex={4} />
            <SplitFlapDigit slot={slots[5]!} slotIndex={5} />
          </div>

          <div class="telemetry-grid">
            <div class="telemetry-row">
              <div class="telemetry-meta">
                <span class="telemetry-label">CPU</span>
                <span class="telemetry-value">
                  <span class="telemetry-metric">{cpuText}</span>
                </span>
              </div>
              <div
                class="telemetry-bar"
                role="progressbar"
                aria-valuenow={cpuPercent ?? 0}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  class="telemetry-bar-fill telemetry-bar-cpu"
                  style={{ transform: `scaleX(${cpuScale})` }}
                />
              </div>
            </div>

            <div class="telemetry-row">
              <div class="telemetry-meta">
                <span class="telemetry-label">MEM</span>
                <span class="telemetry-value">
                  <span class="telemetry-metric">{memText}</span>
                  <span class="telemetry-sub">
                    ({formatMemoryDetail(state?.memUsedMb, state?.memTotalMb)})
                  </span>
                </span>
              </div>
              <div
                class="telemetry-bar"
                role="progressbar"
                aria-valuenow={memPercent ?? 0}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  class="telemetry-bar-fill telemetry-bar-mem"
                  style={{ transform: `scaleX(${memScale})` }}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
