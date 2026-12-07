import { describe, expect, test } from "bun:test";
import { boardGridStyle } from "../src/board/app.tsx";
import {
  ActionExecutor,
  type CommandResult,
  type RunCommand,
} from "../src/bridge/action-executor.ts";
import {
  createMediaAudioProvider,
  isMprisDbusSignalLine,
  parsePlayerctlList,
  parsePlayerctlMetadata,
  parseWpctlSourceName,
  parseWpctlVolumeOutput,
  sanitizeArtUrl,
} from "../src/bridge/widgets/media-audio.ts";
import type { DeckConfig, MediaAudioState } from "../src/shared/types.ts";

interface FakeTimers {
  setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;
  setIntervalFn: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn: (id: ReturnType<typeof setInterval>) => void;
  advanceBy: (ms: number) => void;
  pendingTimeouts: () => number;
  pendingIntervals: () => number;
  now: () => number;
}

function createFakeTimers(initialNowMs = 100_000): FakeTimers {
  let currentMs = initialNowMs;
  let nextId = 1;
  const timeouts = new Map<number, { fireAt: number; fn: () => void }>();
  const intervals = new Map<number, { everyMs: number; nextFireAt: number; fn: () => void }>();

  return {
    now: () => currentMs,
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      timeouts.set(id, { fireAt: currentMs + Math.max(0, ms), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn(id) {
      timeouts.delete(id as unknown as number);
    },
    setIntervalFn(fn, ms) {
      const id = nextId++;
      const everyMs = Math.max(1, ms);
      intervals.set(id, { everyMs, nextFireAt: currentMs + everyMs, fn });
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearIntervalFn(id) {
      intervals.delete(id as unknown as number);
    },
    advanceBy(ms) {
      const targetMs = currentMs + Math.max(0, ms);
      while (true) {
        let earliestMs = Infinity;
        let nextKind: "timeout" | "interval" | null = null;
        let nextTimerId = -1;

        for (const [id, entry] of timeouts.entries()) {
          if (entry.fireAt <= targetMs && entry.fireAt < earliestMs) {
            earliestMs = entry.fireAt;
            nextKind = "timeout";
            nextTimerId = id;
          }
        }
        for (const [id, entry] of intervals.entries()) {
          if (entry.nextFireAt <= targetMs && entry.nextFireAt < earliestMs) {
            earliestMs = entry.nextFireAt;
            nextKind = "interval";
            nextTimerId = id;
          }
        }

        if (!nextKind) break;
        currentMs = earliestMs;
        if (nextKind === "timeout") {
          const entry = timeouts.get(nextTimerId);
          timeouts.delete(nextTimerId);
          entry?.fn();
        } else {
          const entry = intervals.get(nextTimerId);
          if (entry) {
            entry.nextFireAt = currentMs + entry.everyMs;
            entry.fn();
          }
        }
      }
      currentMs = targetMs;
    },
    pendingTimeouts: () => timeouts.size,
    pendingIntervals: () => intervals.size,
  };
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

describe("parseWpctlVolumeOutput", () => {
  test("parses normal volume percentages and [MUTED] flag", () => {
    expect(parseWpctlVolumeOutput("Volume: 0.45\n")).toEqual({
      volumePercent: 45,
      muted: false,
    });
    expect(parseWpctlVolumeOutput("Volume: 1.00")).toEqual({
      volumePercent: 100,
      muted: false,
    });
    expect(parseWpctlVolumeOutput("Volume: 0.45 [MUTED]\n")).toEqual({
      volumePercent: 45,
      muted: true,
    });
    expect(parseWpctlVolumeOutput("Volume: 0.00 [MUTED]")).toEqual({
      volumePercent: 0,
      muted: true,
    });
  });

  test("handles amplified volumes above 1.0 and clamps cleanly to 150%", () => {
    expect(parseWpctlVolumeOutput("Volume: 1.25")).toEqual({
      volumePercent: 125,
      muted: false,
    });
    expect(parseWpctlVolumeOutput("Volume: 1.95 [MUTED]")).toEqual({
      volumePercent: 150,
      muted: true,
    });
  });

  test("returns null for empty or malformed output", () => {
    expect(parseWpctlVolumeOutput("")).toBeNull();
    expect(parseWpctlVolumeOutput("   \n")).toBeNull();
    expect(parseWpctlVolumeOutput("Error: Sink not found")).toBeNull();
    expect(parseWpctlVolumeOutput("Volume: -0.25")).toBeNull();
    expect(parseWpctlVolumeOutput("Volume: NaN")).toBeNull();
  });
});

describe("parseWpctlSourceName", () => {
  test("extracts node.description from real wpctl inspect output and trims ALSA suffixes", () => {
    const realInspectOutput = [
      "id 56, type PipeWire:Interface:Node",
      '    alsa.card = "2"',
      '    alsa.card_name = "USB Studio Mic"',
      '  * media.class = "Audio/Source"',
      '  * node.description = "USB Studio Mic Analog Stereo"',
      '  * node.name = "alsa_input.usb-Generic_USB_Studio_Mic-02.analog-stereo"',
      '  * node.nick = "USB Studio Mic"',
    ].join("\n");

    expect(parseWpctlSourceName(realInspectOutput)).toBe("USB Studio Mic");
    expect(
      parseWpctlSourceName('  * node.description = "Blue Yeti Digital Stereo"\n'),
    ).toBe("Blue Yeti");
    expect(
      parseWpctlSourceName(
        '  * node.description = "Focusrite Scarlett Digital Stereo (IEC958)"\n',
      ),
    ).toBe("Focusrite Scarlett");
    expect(
      parseWpctlSourceName('  * node.description = "HyperX SoloCast Analog Mono"\n'),
    ).toBe("HyperX SoloCast");
    expect(
      parseWpctlSourceName('  * node.description = "Shure MV7 Mono"\n'),
    ).toBe("Shure MV7");
    expect(
      parseWpctlSourceName(
        '  * node.description = "Built-in Internal Microphone"\n',
      ),
    ).toBe("Built-in Internal Microphone");
  });

  test("falls back to node.nick then alsa.card_name when node.description is missing", () => {
    expect(
      parseWpctlSourceName(
        [
          "id 42, type PipeWire:Interface:Node",
          '    alsa.card_name = "Card Fallback"',
          '  * node.nick = "Rode NT-USB Mini Analog Mono"',
        ].join("\n"),
      ),
    ).toBe("Rode NT-USB Mini");

    expect(
      parseWpctlSourceName(
        [
          "id 42, type PipeWire:Interface:Node",
          '  * node.description = ""',
          '    alsa.card_name = "USB Studio Mic"',
        ].join("\n"),
      ),
    ).toBe("USB Studio Mic");
  });

  test("falls back to the raw value if suffix trimming would empty it", () => {
    expect(
      parseWpctlSourceName('  * node.description = "Analog Stereo"\n'),
    ).toBe("Analog Stereo");
    expect(parseWpctlSourceName('  * node.description = "Mono"\n')).toBe(
      "Mono",
    );
  });

  test("returns undefined for empty, error, or unrecognized wpctl inspect output", () => {
    expect(parseWpctlSourceName("")).toBeUndefined();
    expect(parseWpctlSourceName("   \n")).toBeUndefined();
    expect(
      parseWpctlSourceName("id 56, type PipeWire:Interface:Node\n    alsa.card = \"2\"\n"),
    ).toBeUndefined();
    expect(
      parseWpctlSourceName("Error: Node @DEFAULT_AUDIO_SOURCE@ not found"),
    ).toBeUndefined();
  });
});

describe("sanitizeArtUrl", () => {
  test("accepts valid https URLs, trims whitespace, and rewrites Spotify open.spotify.com/image URLs to i.scdn.co", () => {
    expect(sanitizeArtUrl("https://example.com/cover.jpg")).toBe(
      "https://example.com/cover.jpg",
    );
    expect(
      sanitizeArtUrl("  https://cdn.example.com/albums/42.png?w=300  "),
    ).toBe("https://cdn.example.com/albums/42.png?w=300");
    expect(
      sanitizeArtUrl("https://open.spotify.com/image/ab67616d00001e02abc123"),
    ).toBe("https://i.scdn.co/image/ab67616d00001e02abc123");
    expect(
      sanitizeArtUrl("  https://OPEN.SPOTIFY.COM/image/abc123?size=large  "),
    ).toBe("https://i.scdn.co/image/abc123?size=large");
    // Non-/image/ Spotify paths are left untouched
    expect(sanitizeArtUrl("https://open.spotify.com/track/12345")).toBe(
      "https://open.spotify.com/track/12345",
    );
  });

  test("rejects non-https schemes, credentials, malformed strings, and empty inputs", () => {
    expect(sanitizeArtUrl(undefined)).toBeNull();
    expect(sanitizeArtUrl("")).toBeNull();
    expect(sanitizeArtUrl("   \t\n")).toBeNull();
    expect(sanitizeArtUrl("http://example.com/cover.jpg")).toBeNull();
    expect(sanitizeArtUrl("http://open.spotify.com/image/abc123")).toBeNull();
    expect(sanitizeArtUrl("file:///tmp/cover.png")).toBeNull();
    expect(sanitizeArtUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeArtUrl("data:image/png;base64,iVBORw0KGgo=")).toBeNull();
    expect(sanitizeArtUrl("ftp://example.com/cover.jpg")).toBeNull();
    expect(sanitizeArtUrl("not-a-url")).toBeNull();
    expect(sanitizeArtUrl("https://")).toBeNull();
    expect(sanitizeArtUrl("https://user:pass@example.com/cover.jpg")).toBeNull();
    expect(sanitizeArtUrl("https://user:pass@open.spotify.com/image/abc")).toBeNull();
    expect(sanitizeArtUrl("https://user@example.com/cover.jpg")).toBeNull();
    expect(sanitizeArtUrl("https://:secret@example.com/cover.jpg")).toBeNull();
  });
});

describe("parsePlayerctlList", () => {
  test("parses deduplicated safe player names and rejects unsafe/error lines", () => {
    expect(
      parsePlayerctlList(
        [
          "spotify",
          "  chromium.instance1234  ",
          "spotify",
          "mpv_player-2",
          "",
          "No players found",
          "--all-players",
          "bad;rm -rf /",
          "bad/name",
        ].join("\n"),
      ),
    ).toEqual(["spotify", "chromium.instance1234", "mpv_player-2"]);

    expect(parsePlayerctlList("")).toEqual([]);
    expect(parsePlayerctlList("No players found\n")).toEqual([]);
  });
});

describe("isMprisDbusSignalLine", () => {
  test("matches MPRIS signal headers and filters startup/payload lines", () => {
    expect(
      isMprisDbusSignalLine(
        "signal time=1712345679.123 sender=:1.88 -> destination=(null destination) serial=42 path=/org/mpris/MediaPlayer2; interface=org.freedesktop.DBus.Properties; member=PropertiesChanged",
      ),
    ).toBe(true);
    expect(
      isMprisDbusSignalLine(
        "signal time=1712345680.123 sender=:1.88 -> destination=(null destination) serial=43 path=/org/mpris/MediaPlayer2; interface=org.mpris.MediaPlayer2.Player; member=Seeked",
      ),
    ).toBe(true);
    expect(
      isMprisDbusSignalLine(
        "signal time=1712345681.123 sender=org.freedesktop.DBus -> destination=(null destination) serial=44 path=/org/freedesktop/DBus; interface=org.freedesktop.DBus; member=NameOwnerChanged",
      ),
    ).toBe(true);

    // Filtered lines: startup NameAcquired/NameLost, banners, payload lines
    expect(
      isMprisDbusSignalLine(
        "signal time=1712345678.001 sender=org.freedesktop.DBus -> destination=:1.42 serial=2 path=/org/freedesktop/DBus; interface=org.freedesktop.DBus; member=NameAcquired",
      ),
    ).toBe(false);
    expect(
      isMprisDbusSignalLine(
        "signal time=1712345678.002 sender=org.freedesktop.DBus -> destination=:1.42 serial=3 path=/org/freedesktop/DBus; interface=org.freedesktop.DBus; member=NameLost",
      ),
    ).toBe(false);
    expect(
      isMprisDbusSignalLine('   string "org.mpris.MediaPlayer2.Player"'),
    ).toBe(false);
    expect(isMprisDbusSignalLine("method call time=1.0 ... member=PropertiesChanged")).toBe(
      false,
    );
  });
});

describe("parsePlayerctlMetadata", () => {
  test("parses full 9-field tab-delimited metadata with Spotify art rewrite, trackId, microseconds, and sampledAtMs", () => {
    expect(
      parsePlayerctlMetadata(
        "Playing\tTime\tPink Floyd\tThe Dark Side of the Moon\tspotify\thttps://open.spotify.com/image/ab67616d00001e02abc\t/com/spotify/track/0123\t45000000\t413000000\n",
        1_700_000_000_000,
      ),
    ).toEqual({
      available: true,
      status: "Playing",
      title: "Time",
      artist: "Pink Floyd",
      album: "The Dark Side of the Moon",
      player: "spotify",
      artUrl: "https://i.scdn.co/image/ab67616d00001e02abc",
      trackId: "/com/spotify/track/0123",
      positionUs: 45_000_000,
      lengthUs: 413_000_000,
      rate: 1,
      sampledAtMs: 1_700_000_000_000,
    });

    // Zero position is valid and preserves sampledAtMs; blank/invalid length becomes null
    expect(
      parsePlayerctlMetadata(
        "Paused\tLive Radio\tStation\t\tmpv\t\t/org/mpris/track/1\t0\tnot-a-number\n",
        1_700_000_005_000,
      ),
    ).toEqual({
      available: true,
      status: "Paused",
      title: "Live Radio",
      artist: "Station",
      player: "mpv",
      artUrl: null,
      trackId: "/org/mpris/track/1",
      positionUs: 0,
      lengthUs: null,
      rate: 1,
      sampledAtMs: 1_700_000_005_000,
    });

    // Missing/negative position produces positionUs: null and sampledAtMs: null
    expect(
      parsePlayerctlMetadata(
        "Playing\tStream\tHost\t\tbrave\t\t\t-500\t120000000\n",
        1_700_000_005_000,
      ),
    ).toEqual({
      available: true,
      status: "Playing",
      title: "Stream",
      artist: "Host",
      player: "brave",
      artUrl: null,
      trackId: null,
      positionUs: null,
      lengthUs: 120_000_000,
      rate: 1,
      sampledAtMs: null,
    });
  });

  test("handles 4-, 5-, and 6-field outputs cleanly and sanitizes unsafe artUrl schemes", () => {
    expect(
      parsePlayerctlMetadata("Paused\tLo-Fi Stream\tChilledCow\t\tchromium"),
    ).toEqual({
      available: true,
      status: "Paused",
      title: "Lo-Fi Stream",
      artist: "ChilledCow",
      player: "chromium",
      artUrl: null,
      trackId: null,
      positionUs: null,
      lengthUs: null,
      rate: 1,
      sampledAtMs: null,
    });

    expect(
      parsePlayerctlMetadata("Playing\tEchoes\tPink Floyd\tMeddle"),
    ).toEqual({
      available: true,
      status: "Playing",
      title: "Echoes",
      artist: "Pink Floyd",
      album: "Meddle",
      artUrl: null,
      trackId: null,
      positionUs: null,
      lengthUs: null,
      rate: 1,
      sampledAtMs: null,
    });

    expect(
      parsePlayerctlMetadata(
        "Playing\tLocal Song\tIndie Artist\tDemo\tmpv\tfile:///tmp/cover.png\n",
      ).artUrl,
    ).toBeNull();
    expect(
      parsePlayerctlMetadata(
        "Playing\tHTTP Track\tArtist\tAlbum\tspotify\thttp://example.com/cover.jpg\n",
      ).artUrl,
    ).toBeNull();
    expect(
      parsePlayerctlMetadata(
        "Playing\tXSS Track\tArtist\tAlbum\tspotify\tjavascript:alert(1)\n",
      ).artUrl,
    ).toBeNull();
  });

  test("degrades cleanly to idle when no player is active", () => {
    const idle = {
      available: false,
      status: "Idle" as const,
      title: "",
      artist: "",
      artUrl: null,
    };

    expect(parsePlayerctlMetadata("")).toEqual(idle);
    expect(parsePlayerctlMetadata("   \n")).toEqual(idle);
    expect(parsePlayerctlMetadata("No players found")).toEqual(idle);
  });
});

describe("MediaAudioProvider V2", () => {
  test("refuses every action when actionExecutor reports session locked", async () => {
    const executed: string[][] = [];
    const runCommand: RunCommand = async (cmd) => {
      executed.push(cmd);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => true,
    });
    const provider = createMediaAudioProvider({ runCommand, actionExecutor });

    const actions: Array<[string, unknown?]> = [
      ["playPause"],
      ["next"],
      ["previous"],
      ["seek", { deltaSeconds: 10 }],
      ["setPosition", { positionSeconds: 42 }],
      ["switchPlayer"],
      ["switchPlayer", { player: "spotify" }],
      ["setVolume", { volumePercent: 60 }],
      ["adjustVolume", { delta: 5 }],
      ["toggleMute"],
      ["toggleMicMute"],
    ];

    for (const [action, payload] of actions) {
      const result = await provider.execute(action, payload);
      expect(result.ok).toBe(false);
      expect(result.code).toBe("locked");
    }

    expect(executed).toHaveLength(0);
  });

  test("enforces strict domain isolation: audio actions invoke 0 playerctl calls and media actions invoke 0 wpctl calls", async () => {
    let micMuted = false;
    let sinkMuted = false;
    let volume = 0.45;
    let status = "Paused";
    const calls: string[][] = [];
    const timers = createFakeTimers(50_000);

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "playerctl" && cmd[1] === "-l") {
        return { exitCode: 0, stdout: "spotify\n", stderr: "" };
      }
      if (cmd[0] === "playerctl" && cmd.includes("metadata")) {
        return {
          exitCode: 0,
          stdout: `${status}\tTrack One\tArtist A\t\tspotify\t\t/track/1\t10000000\t200000000\n`,
          stderr: "",
        };
      }
      if (cmd[0] === "playerctl" && cmd.includes("play-pause")) {
        status = status === "Playing" ? "Paused" : "Playing";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "playerctl" && cmd.includes("position")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "get-volume") {
        if (cmd[2] === "@DEFAULT_AUDIO_SINK@") {
          return {
            exitCode: 0,
            stdout: `Volume: ${volume.toFixed(2)}${sinkMuted ? " [MUTED]" : ""}\n`,
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: `Volume: 1.00${micMuted ? " [MUTED]" : ""}\n`,
          stderr: "",
        };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "inspect") {
        return {
          exitCode: 0,
          stdout: '  * node.description = "USB Studio Mic Analog Stereo"\n',
          stderr: "",
        };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "set-volume") {
        const arg = cmd[cmd.length - 1] ?? "";
        if (arg.endsWith("%+")) {
          volume = Math.min(1, volume + Number.parseInt(arg, 10) / 100);
        } else if (arg.endsWith("%-")) {
          volume = Math.max(0, volume - Number.parseInt(arg, 10) / 100);
        } else if (arg.endsWith("%")) {
          volume = Number.parseInt(arg, 10) / 100;
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "set-mute") {
        if (cmd[2] === "@DEFAULT_AUDIO_SINK@") sinkMuted = !sinkMuted;
        if (cmd[2] === "@DEFAULT_AUDIO_SOURCE@") micMuted = !micMuted;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createMediaAudioProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      now: timers.now,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    const emitted: MediaAudioState[] = [];
    provider.start((next) => emitted.push(next), { id: "media-audio" });
    await flushMicrotasks();

    expect(provider.snapshot()).toEqual({
      media: {
        available: true,
        status: "Paused",
        title: "Track One",
        artist: "Artist A",
        player: "spotify",
        players: ["spotify"],
        artUrl: null,
        trackId: "/track/1",
        positionUs: 10_000_000,
        lengthUs: 200_000_000,
        rate: 1,
        sampledAtMs: 50_000,
      },
      audio: { available: true, volumePercent: 45, muted: false },
      mic: { available: true, muted: false, deviceName: "USB Studio Mic" },
    });

    // 1. Audio actions MUST NEVER spawn playerctl
    calls.length = 0;
    const volRes = await provider.execute("setVolume", { volumePercent: 140 });
    expect(volRes.ok).toBe(true);
    expect(provider.snapshot().audio.volumePercent).toBe(100);
    await flushMicrotasks();

    const adjRes = await provider.execute("adjustVolume", { delta: -5 });
    expect(adjRes.ok).toBe(true);
    expect(provider.snapshot().audio.volumePercent).toBe(95);
    await flushMicrotasks();

    const muteRes = await provider.execute("toggleMute");
    expect(muteRes.ok).toBe(true);
    expect(provider.snapshot().audio.muted).toBe(true);
    await flushMicrotasks();

    const micRes = await provider.execute("toggleMicMute");
    expect(micRes.ok).toBe(true);
    expect(provider.snapshot().mic.muted).toBe(true);
    await flushMicrotasks();

    expect(calls.filter((c) => c[0] === "playerctl")).toHaveLength(0);
    expect(calls).toContainEqual([
      "wpctl",
      "set-volume",
      "@DEFAULT_AUDIO_SINK@",
      "100%",
    ]);
    expect(calls).toContainEqual([
      "wpctl",
      "set-volume",
      "-l",
      "1.0",
      "@DEFAULT_AUDIO_SINK@",
      "5%-",
    ]);

    // 2. Media actions MUST NEVER spawn wpctl and MUST NOT optimistically mutate media.status on Bridge
    calls.length = 0;
    const playRes = await provider.execute("playPause");
    expect(playRes.ok).toBe(true);
    // Single source of truth: Bridge waits for D-Bus or 250ms fallback, never mutating status at t=0
    expect(provider.snapshot().media.status).toBe("Paused");
    expect(calls).toEqual([["playerctl", "-p", "spotify", "play-pause"]]);

    // Advance 250ms -> fallback refreshMedia() runs and updates status to Playing (still 0 wpctl calls)
    timers.advanceBy(250);
    await flushMicrotasks();
    expect(provider.snapshot().media.status).toBe("Playing");
    expect(calls.filter((c) => c[0] === "wpctl")).toHaveLength(0);

    // Seek also invokes 0 wpctl calls
    calls.length = 0;
    const seekRes = await provider.execute("seek", { deltaSeconds: 10 });
    expect(seekRes.ok).toBe(true);
    expect(calls).toEqual([["playerctl", "-p", "spotify", "position", "10+"]]);
    timers.advanceBy(250);
    await flushMicrotasks();
    expect(calls.filter((c) => c[0] === "wpctl")).toHaveLength(0);

    provider.stop();
  });

  test("coalesces dbus-monitor signal bursts into 1 debounced refreshMedia, cancels action fallback on signal, and handles safety polls & lifecycle", async () => {
    let mediaStatus: "Playing" | "Paused" = "Paused";
    let trackTitle = "Track A";
    let metadataCalls = 0;
    let audioCalls = 0;
    let watcherStarts = 0;
    let watcherStops = 0;
    let emitSignal: (() => void) | null = null;
    let emitExit: (() => void) | null = null;

    const timers = createFakeTimers(100_000);

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[0] === "playerctl" && cmd[1] === "-l") {
        return { exitCode: 0, stdout: "spotify\n", stderr: "" };
      }
      if (cmd[0] === "playerctl" && cmd.includes("metadata")) {
        metadataCalls += 1;
        return {
          exitCode: 0,
          stdout: `${mediaStatus}\t${trackTitle}\tArtist A\t\tspotify\thttps://open.spotify.com/image/cover1\t/track/${trackTitle}\t15000000\t180000000\n`,
          stderr: "",
        };
      }
      if (cmd[0] === "playerctl" && cmd.includes("play-pause")) {
        // Simulate real Spotify async D-Bus lag: status updates slightly later when D-Bus signal fires
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "get-volume") {
        if (cmd[2] === "@DEFAULT_AUDIO_SINK@") audioCalls += 1;
        return { exitCode: 0, stdout: "Volume: 0.70\n", stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "inspect") {
        return {
          exitCode: 0,
          stdout: '  * node.description = "USB Studio Mic"\n',
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createMediaAudioProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 3500,
      mprisDebounceMs: 90,
      mediaActionFallbackMs: 250,
      mediaSafetyPollIntervalMs: 15_000,
      now: timers.now,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      startMprisWatcher: (onSignal, onExit) => {
        watcherStarts += 1;
        emitSignal = onSignal;
        emitExit = onExit;
        return {
          stop() {
            watcherStops += 1;
            emitSignal = null;
            emitExit = null;
          },
        };
      },
    });

    const emitted: MediaAudioState[] = [];
    provider.start((s) => emitted.push(s), { id: "media-audio" });
    await flushMicrotasks();

    expect(watcherStarts).toBe(1);
    expect(metadataCalls).toBe(1);
    expect(provider.snapshot().media.title).toBe("Track A");
    expect(provider.snapshot().media.artUrl).toBe(
      "https://i.scdn.co/image/cover1",
    );

    // 1. Burst of 5 rapid dbus-monitor signals coalesces into ONE refreshMedia() after 90ms debounce
    trackTitle = "Track B";
    mediaStatus = "Playing";
    for (let i = 0; i < 5; i++) {
      emitSignal!();
      if (i < 4) timers.advanceBy(15); // 15ms between signals (< 90ms debounce)
    }
    await flushMicrotasks();
    expect(metadataCalls).toBe(1); // Debounce has not fired yet

    timers.advanceBy(89);
    await flushMicrotasks();
    expect(metadataCalls).toBe(1); // Still 1ms short of 90ms debounce

    timers.advanceBy(1);
    await flushMicrotasks();
    expect(metadataCalls).toBe(2);
    expect(provider.snapshot().media.title).toBe("Track B");
    expect(provider.snapshot().media.status).toBe("Playing");

    // 2. Action fallback cancellation: playPause schedules 250ms fallback; D-Bus signal at 30ms cancels fallback and runs ONLY 1 debounced refresh!
    const callsBeforePlayPause = metadataCalls;
    const playRes = await provider.execute("playPause");
    expect(playRes.ok).toBe(true);
    expect(metadataCalls).toBe(callsBeforePlayPause); // Zero t=0 stale poll!
    expect(provider.snapshot().media.status).toBe("Playing"); // No Bridge optimistic flip!

    // At +30ms, Spotify updates and D-Bus signal fires
    timers.advanceBy(30);
    mediaStatus = "Paused";
    emitSignal!();
    await flushMicrotasks();
    expect(metadataCalls).toBe(callsBeforePlayPause);

    // At +120ms (90ms after signal), debounced refresh runs once
    timers.advanceBy(90);
    await flushMicrotasks();
    expect(metadataCalls).toBe(callsBeforePlayPause + 1);
    expect(provider.snapshot().media.status).toBe("Paused");

    // Advancing past original 250ms fallback window MUST NOT trigger a second refresh!
    timers.advanceBy(200);
    await flushMicrotasks();
    expect(metadataCalls).toBe(callsBeforePlayPause + 1);

    // 3. Periodic 3.5s ticks refresh audio ONLY while watcher is active; safety media poll fires once 15s elapses
    const audioBefore = audioCalls;
    const mediaBefore = metadataCalls;
    timers.advanceBy(3500);
    await flushMicrotasks();
    expect(audioCalls).toBe(audioBefore + 1);
    expect(metadataCalls).toBe(mediaBefore);

    timers.advanceBy(3500);
    await flushMicrotasks();
    expect(audioCalls).toBe(audioBefore + 2);
    expect(metadataCalls).toBe(mediaBefore);

    // Advance past 15s total (next 3.5s interval tick >= 15s since last media refresh) -> safety media poll runs once
    timers.advanceBy(10_500);
    await flushMicrotasks();
    expect(metadataCalls).toBe(mediaBefore + 1);

    // 4. Watcher unexpected exit triggers backoff reconnect (2s -> 4s)
    emitExit!();
    expect(watcherStarts).toBe(1);
    timers.advanceBy(1999);
    expect(watcherStarts).toBe(1);
    timers.advanceBy(1);
    expect(watcherStarts).toBe(2);

    // 5. setActive(false) tears down watcher and clears ALL timers (interval, debounce, fallback)
    emitSignal!(); // pending debounce timer
    await provider.execute("next"); // pending fallback timer
    expect(timers.pendingTimeouts()).toBeGreaterThan(0);
    expect(timers.pendingIntervals()).toBe(1);

    provider.setActive(false);
    expect(watcherStops).toBe(1);
    expect(emitSignal).toBeNull();
    expect(timers.pendingTimeouts()).toBe(0);
    expect(timers.pendingIntervals()).toBe(0);

    const idleMediaCalls = metadataCalls;
    const idleAudioCalls = audioCalls;
    timers.advanceBy(60_000);
    await flushMicrotasks();
    expect(metadataCalls).toBe(idleMediaCalls);
    expect(audioCalls).toBe(idleAudioCalls);

    // 6. setActive(true) re-attaches watcher, restarts interval, and refreshes immediately
    provider.setActive(true);
    await flushMicrotasks();
    expect(watcherStarts).toBe(3);
    expect(timers.pendingIntervals()).toBe(1);
    expect(metadataCalls).toBe(idleMediaCalls + 1);
    expect(audioCalls).toBe(idleAudioCalls + 1);

    provider.stop();
    expect(watcherStops).toBe(2);
    expect(timers.pendingTimeouts()).toBe(0);
    expect(timers.pendingIntervals()).toBe(0);
  });

  test("targets active player with -p, cycles/validates switchPlayer, auto-recovers on player exit, and clamps seek", async () => {
    let activePlayers = ["spotify", "brave.instance42"];
    const trackByPlayer: Record<string, string> = {
      spotify:
        "Playing\tSpotify Song\tBand A\tAlbum A\tspotify\thttps://open.spotify.com/image/sp1\t/sp/1\t30000000\t210000000\n",
      "brave.instance42":
        "Paused\tBrowser Video\tCreator B\t\tbrave\thttps://example.com/yt.jpg\t/br/2\t60000000\t600000000\n",
    };
    const calls: string[][] = [];
    const timers = createFakeTimers(200_000);

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "playerctl" && cmd[1] === "-l") {
        return {
          exitCode: activePlayers.length > 0 ? 0 : 1,
          stdout: activePlayers.join("\n"),
          stderr: activePlayers.length > 0 ? "" : "No players found",
        };
      }
      if (cmd[0] === "playerctl" && cmd[1] === "-p" && cmd[3] === "metadata") {
        const target = cmd[2]!;
        const line = trackByPlayer[target];
        if (!line) return { exitCode: 1, stdout: "", stderr: "Player not found" };
        return { exitCode: 0, stdout: line, stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "get-volume") {
        return { exitCode: 0, stdout: "Volume: 0.50\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createMediaAudioProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      now: timers.now,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    await provider.refreshMedia();
    expect(provider.snapshot().media.player).toBe("spotify");
    expect(provider.snapshot().media.players).toEqual([
      "spotify",
      "brave.instance42",
    ]);
    expect(provider.snapshot().media.title).toBe("Spotify Song");
    expect(calls).toContainEqual([
      "playerctl",
      "-p",
      "spotify",
      "metadata",
      "--format",
      "{{status}}\t{{title}}\t{{artist}}\t{{album}}\t{{playerName}}\t{{mpris:artUrl}}\t{{mpris:trackid}}\t{{position}}\t{{mpris:length}}",
    ]);

    // Transport actions target -p spotify
    calls.length = 0;
    await provider.execute("playPause");
    await provider.execute("next");
    await provider.execute("previous");
    await provider.execute("seek", { deltaSeconds: 10 });
    await provider.execute("seek", { deltaSeconds: -10 });
    await provider.execute("seek", { deltaSeconds: 180 }); // clamped to +60
    await provider.execute("seek", { deltaSeconds: -120 }); // clamped to -60
    await provider.execute("setPosition", { positionSeconds: 0 });
    await provider.execute("setPosition", { positionSeconds: 42.346 });
    await provider.execute("setPosition", { positionSeconds: 9999 }); // clamped to track length (210s)

    expect(calls).toEqual([
      ["playerctl", "-p", "spotify", "play-pause"],
      ["playerctl", "-p", "spotify", "next"],
      ["playerctl", "-p", "spotify", "previous"],
      ["playerctl", "-p", "spotify", "position", "10+"],
      ["playerctl", "-p", "spotify", "position", "10-"],
      ["playerctl", "-p", "spotify", "position", "60+"],
      ["playerctl", "-p", "spotify", "position", "60-"],
      ["playerctl", "-p", "spotify", "position", "0"],
      ["playerctl", "-p", "spotify", "position", "42.35"],
      ["playerctl", "-p", "spotify", "position", "210"],
    ]);

    // Invalid seek & setPosition payloads rejected without spawning playerctl
    calls.length = 0;
    expect((await provider.execute("seek", { deltaSeconds: 0 })).code).toBe(
      "invalid_action",
    );
    expect((await provider.execute("seek", { deltaSeconds: Number.NaN })).code).toBe(
      "invalid_action",
    );
    expect((await provider.execute("seek", { deltaSeconds: "10" })).code).toBe(
      "invalid_action",
    );
    expect(
      (await provider.execute("setPosition", { positionSeconds: -1 })).code,
    ).toBe("invalid_action");
    expect(
      (await provider.execute("setPosition", { positionSeconds: Number.NaN })).code,
    ).toBe("invalid_action");
    expect(
      (await provider.execute("setPosition", { positionSeconds: "45" })).code,
    ).toBe("invalid_action");
    expect(calls).toHaveLength(0);

    // switchPlayer without payload cycles spotify -> brave.instance42 and immediately refreshes media
    calls.length = 0;
    const cycleRes1 = await provider.execute("switchPlayer");
    expect(cycleRes1.ok).toBe(true);
    expect(provider.snapshot().media.title).toBe("Browser Video");
    expect(provider.snapshot().media.player).toBe("brave");
    expect(calls.filter((c) => c[0] === "wpctl")).toHaveLength(0);

    // Next playPause now targets -p brave.instance42
    calls.length = 0;
    await provider.execute("playPause");
    expect(calls).toEqual([["playerctl", "-p", "brave.instance42", "play-pause"]]);

    // Cycling again wraps back to spotify
    const cycleRes2 = await provider.execute("switchPlayer");
    expect(cycleRes2.ok).toBe(true);
    expect(provider.snapshot().media.title).toBe("Spotify Song");

    // Explicit switchPlayer selects allowlisted player and rejects unknown player with not_found
    const explicitRes = await provider.execute("switchPlayer", {
      player: "brave.instance42",
    });
    expect(explicitRes.ok).toBe(true);
    expect(provider.snapshot().media.title).toBe("Browser Video");

    const unknownRes = await provider.execute("switchPlayer", {
      player: "vlc",
    });
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.code).toBe("not_found");

    // If selected player exits (brave.instance42 closes), refreshMedia falls back to players[0] (spotify)
    activePlayers = ["spotify"];
    await provider.refreshMedia();
    expect(provider.snapshot().media.title).toBe("Spotify Song");
    expect(provider.snapshot().media.players).toEqual(["spotify"]);

    // When all players close, switchPlayer returns not_found
    activePlayers = [];
    await provider.refreshMedia();
    expect(provider.snapshot().media.available).toBe(false);
    const noPlayersRes = await provider.execute("switchPlayer");
    expect(noPlayersRes.ok).toBe(false);
    expect(noPlayersRes.code).toBe("not_found");

    provider.stop();
  });

  test("ignores transient empty-title Spotify track-skip frames without flashing Unknown Track", async () => {
    let metadataLine =
      "Playing\tTrack One\tArtist One\tAlbum One\tspotify\thttps://i.scdn.co/image/t1\t/track/1\t20000000\t180000000\n";

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[0] === "playerctl" && cmd[1] === "-l") {
        return { exitCode: 0, stdout: "spotify\n", stderr: "" };
      }
      if (cmd[0] === "playerctl" && cmd.includes("metadata")) {
        return { exitCode: 0, stdout: metadataLine, stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "get-volume") {
        return { exitCode: 0, stdout: "Volume: 0.50\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createMediaAudioProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
    });

    const emittedTitles: string[] = [];
    provider.start((s) => emittedTitles.push(s.media.title), {
      id: "media-audio",
    });
    await flushMicrotasks();

    expect(provider.snapshot().media.title).toBe("Track One");
    const emitCountBeforeSkip = emittedTitles.length;

    // Spotify transiently reports Playing with empty title during track skip -> MUST be ignored!
    metadataLine = "Playing\t\t\t\tspotify\t\t\t0\t0\n";
    await provider.refreshMedia();
    expect(provider.snapshot().media.title).toBe("Track One");
    expect(provider.snapshot().media.artist).toBe("Artist One");
    expect(emittedTitles).toHaveLength(emitCountBeforeSkip);

    // Real next track arrives -> updates cleanly!
    metadataLine =
      "Playing\tTrack Two\tArtist Two\tAlbum Two\tspotify\thttps://i.scdn.co/image/t2\t/track/2\t1000000\t200000000\n";
    await provider.refreshMedia();
    expect(provider.snapshot().media.title).toBe("Track Two");
    expect(emittedTitles[emittedTitles.length - 1]).toBe("Track Two");

    provider.stop();
  });

  test("populates mic.deviceName from wpctl inspect, caches for 30s, invalidates on toggleMicMute/source toggle, and degrades cleanly on failure", async () => {
    let nowMs = 1_000_000;
    let sourceAvailable = true;
    let micMuted = false;
    let inspectCalls = 0;
    let inspectResult: CommandResult | "throw" = {
      exitCode: 0,
      stdout: [
        "id 56, type PipeWire:Interface:Node",
        '    alsa.card_name = "USB Studio Mic"',
        '  * node.description = "USB Studio Mic Analog Stereo"',
        '  * node.nick = "USB Studio Mic"',
      ].join("\n"),
      stderr: "",
    };

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[0] === "playerctl") {
        return { exitCode: 1, stdout: "", stderr: "No players found" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "get-volume") {
        if (cmd[2] === "@DEFAULT_AUDIO_SINK@") {
          return { exitCode: 0, stdout: "Volume: 0.60\n", stderr: "" };
        }
        if (!sourceAvailable) {
          return { exitCode: 1, stdout: "", stderr: "Node not found" };
        }
        return {
          exitCode: 0,
          stdout: `Volume: 1.00${micMuted ? " [MUTED]" : ""}\n`,
          stderr: "",
        };
      }
      if (
        cmd[0] === "wpctl" &&
        cmd[1] === "inspect" &&
        cmd[2] === "@DEFAULT_AUDIO_SOURCE@"
      ) {
        inspectCalls += 1;
        if (inspectResult === "throw") {
          throw new Error("wpctl inspect crashed");
        }
        return inspectResult;
      }
      if (
        cmd[0] === "wpctl" &&
        cmd[1] === "set-mute" &&
        cmd[2] === "@DEFAULT_AUDIO_SOURCE@"
      ) {
        micMuted = !micMuted;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createMediaAudioProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      now: () => nowMs,
    });

    // 1. Cold refreshAudio spawns wpctl inspect once
    await provider.refreshAudio(false);
    expect(inspectCalls).toBe(1);
    expect(provider.snapshot().mic).toEqual({
      available: true,
      muted: false,
      deviceName: "USB Studio Mic",
    });

    // 2. Subsequent audio refreshes within 30s reuse cache
    nowMs += 10_000;
    await provider.refreshAudio(false);
    nowMs += 15_000;
    await provider.refreshAudio(false);
    expect(inspectCalls).toBe(1);

    // 3. After 30s TTL expires, wpctl inspect runs again
    nowMs += 6_000;
    inspectResult = {
      exitCode: 0,
      stdout: '  * node.description = "Desk Condenser Mic Analog Mono"\n',
      stderr: "",
    };
    await provider.refreshAudio(false);
    expect(inspectCalls).toBe(2);
    expect(provider.snapshot().mic.deviceName).toBe("Desk Condenser Mic");

    // 4. toggleMicMute forces wpctl inspect immediately
    nowMs += 1_000;
    inspectResult = {
      exitCode: 0,
      stdout: '  * node.description = "Built-in Internal Microphone"\n',
      stderr: "",
    };
    const toggleRes = await provider.execute("toggleMicMute");
    expect(toggleRes.ok).toBe(true);
    expect(inspectCalls).toBe(3);
    await flushMicrotasks();
    expect(provider.snapshot().mic).toEqual({
      available: true,
      muted: true,
      deviceName: "Built-in Internal Microphone",
    });

    // 5. Source unavailable -> available invalidates cache
    nowMs += 1_000;
    sourceAvailable = false;
    await provider.refreshAudio(false);
    expect(provider.snapshot().mic.available).toBe(false);
    expect(inspectCalls).toBe(3);

    nowMs += 1_000;
    sourceAvailable = true;
    inspectResult = {
      exitCode: 0,
      stdout: '  * node.description = "Podcast Mic Analog Stereo"\n',
      stderr: "",
    };
    await provider.refreshAudio(false);
    expect(inspectCalls).toBe(4);
    expect(provider.snapshot().mic.deviceName).toBe("Podcast Mic");

    // 6. Degrades cleanly when wpctl inspect fails or throws
    inspectResult = { exitCode: 1, stdout: "", stderr: "Object not found" };
    await provider.refreshAudio(true);
    expect(provider.snapshot().mic).toEqual({ available: true, muted: true });
    expect(provider.snapshot().mic.deviceName).toBeUndefined();

    inspectResult = "throw";
    await provider.refreshAudio(true);
    expect(provider.snapshot().mic).toEqual({ available: true, muted: true });
    expect(provider.snapshot().mic.deviceName).toBeUndefined();

    provider.stop();
  });

  test("requests 9-field metadata format, suppresses redundant emits on identical polls, and emits on artUrl/position changes", async () => {
    let nowMs = 500_000;
    let artUrl = "https://open.spotify.com/image/cover1";
    let positionUs = 30_000_000;
    const metadataCmds: string[][] = [];

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[0] === "playerctl" && cmd[1] === "-l") {
        return { exitCode: 0, stdout: "spotify\n", stderr: "" };
      }
      if (cmd[0] === "playerctl" && cmd.includes("metadata")) {
        metadataCmds.push([...cmd]);
        return {
          exitCode: 0,
          stdout: `Paused\tSame Track\tSame Artist\tSame Album\tspotify\t${artUrl}\t/track/same\t${positionUs}\t240000000\n`,
          stderr: "",
        };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "get-volume") {
        return { exitCode: 0, stdout: "Volume: 0.50\n", stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "inspect") {
        return {
          exitCode: 0,
          stdout: '  * node.description = "USB Studio Mic"\n',
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createMediaAudioProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      now: () => nowMs,
    });

    const emitted: Array<{ artUrl: string | null; positionUs?: number | null }> = [];
    provider.start(
      (next) =>
        emitted.push({
          artUrl: next.media.artUrl,
          positionUs: next.media.positionUs,
        }),
      { id: "media-audio" },
    );
    await flushMicrotasks();

    expect(metadataCmds[0]).toContain(
      "{{status}}\t{{title}}\t{{artist}}\t{{album}}\t{{playerName}}\t{{mpris:artUrl}}\t{{mpris:trackid}}\t{{position}}\t{{mpris:length}}",
    );
    expect(provider.snapshot().media.artUrl).toBe(
      "https://i.scdn.co/image/cover1",
    );
    const countAfterFirst = emitted.length;

    // Identical paused poll (even when clock advances) does NOT emit redundantly
    nowMs += 15_000;
    await provider.refreshMedia();
    expect(emitted).toHaveLength(countAfterFirst);

    // Changing only artUrl emits immediately
    artUrl = "https://example.com/cover-2.jpg";
    await provider.refreshMedia();
    expect(emitted).toHaveLength(countAfterFirst + 1);
    expect(emitted[emitted.length - 1]?.artUrl).toBe(
      "https://example.com/cover-2.jpg",
    );

    // Unsafe artUrl degrades to null and emits
    artUrl = "file:///tmp/local-cover.png";
    await provider.refreshMedia();
    expect(emitted).toHaveLength(countAfterFirst + 2);
    expect(emitted[emitted.length - 1]?.artUrl).toBeNull();

    // Position change emits cleanly
    positionUs = 45_000_000;
    await provider.refreshMedia();
    expect(emitted).toHaveLength(countAfterFirst + 3);
    expect(emitted[emitted.length - 1]?.positionUs).toBe(45_000_000);

    provider.stop();
  });

  test("serializes concurrent setVolume commands, prevents out-of-order volume regression, coalesces queued setVolume, and recovers on command errors (F6)", async () => {
    const timers = createFakeTimers(600_000);
    const pendingSetVolumes: Array<{
      arg: string;
      resolve: (res: CommandResult) => void;
      reject: (err: unknown) => void;
    }> = [];
    const setVolumeOrder: string[] = [];
    let sinkVol = 0.5;
    let throwNext = false;

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[0] === "wpctl" && cmd[1] === "set-volume") {
        const arg = cmd[3] ?? "";
        setVolumeOrder.push(arg);
        if (throwNext) {
          throwNext = false;
          throw new Error("wpctl boom");
        }
        return new Promise<CommandResult>((resolve, reject) => {
          pendingSetVolumes.push({ arg, resolve, reject });
        });
      }
      if (cmd[0] === "wpctl" && cmd[1] === "get-volume") {
        if (cmd[2] === "@DEFAULT_AUDIO_SINK@") {
          return { exitCode: 0, stdout: `Volume: ${sinkVol.toFixed(2)}\n`, stderr: "" };
        }
        return { exitCode: 0, stdout: "Volume: 1.00\n", stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "inspect") {
        return { exitCode: 0, stdout: 'node.description = "USB Mic"\n', stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "no player" };
    };

    const provider = createMediaAudioProvider({
      runCommand,
      actionExecutor: { guardLocked: async () => null },
      startMprisWatcher: null,
      pollIntervalMs: 60_000,
      now: timers.now,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    const emittedVols: number[] = [];
    provider.start((s) => emittedVols.push(s.audio.volumePercent), {
      id: "media-audio",
    });
    await flushMicrotasks();
    expect(provider.snapshot().audio.volumePercent).toBe(50);
    emittedVols.length = 0;

    // Start 30% so it is actively in-flight in wpctl, then overlap 55% (queued & superseded) and 80% (latest)
    const p30 = provider.execute("setVolume", { volumePercent: 30 });
    await flushMicrotasks();
    const p55 = provider.execute("setVolume", { volumePercent: 55 });
    const p80 = provider.execute("setVolume", { volumePercent: 80 });
    await flushMicrotasks();

    // Serialization invariant: ONLY the first wpctl set-volume (30%) has spawned so far
    expect(setVolumeOrder).toEqual(["30%"]);
    expect(pendingSetVolumes).toHaveLength(1);

    // Complete 30%: must NOT emit stale 30% because 80% is newer, and 55% is coalesced
    sinkVol = 0.3;
    pendingSetVolumes.shift()!.resolve({ exitCode: 0, stdout: "", stderr: "" });
    await p30;
    await p55;
    await flushMicrotasks();

    // 55% was coalesced; 80% is now in flight
    expect(setVolumeOrder).toEqual(["30%", "80%"]);
    expect(pendingSetVolumes).toHaveLength(1);
    expect(pendingSetVolumes[0]!.arg).toBe("80%");
    expect(emittedVols).not.toContain(30);

    // Complete 80%: applies optimistic 80% and reconciles cleanly
    sinkVol = 0.8;
    pendingSetVolumes.shift()!.resolve({ exitCode: 0, stdout: "", stderr: "" });
    const r80 = await p80;
    await flushMicrotasks();

    expect(r80.ok).toBe(true);
    expect(provider.snapshot().audio.volumePercent).toBe(80);
    expect(emittedVols).toEqual([80]);

    // Queue recovers cleanly after a throwing command
    throwNext = true;
    const errRes = await provider.execute("setVolume", { volumePercent: 40 });
    expect(errRes.ok).toBe(false);

    const p65 = provider.execute("setVolume", { volumePercent: 65 });
    await flushMicrotasks();
    expect(pendingSetVolumes).toHaveLength(1);
    sinkVol = 0.65;
    pendingSetVolumes.shift()!.resolve({ exitCode: 0, stdout: "", stderr: "" });
    const r65 = await p65;
    await flushMicrotasks();
    expect(r65.ok).toBe(true);
    expect(provider.snapshot().audio.volumePercent).toBe(65);

    provider.stop();
  });

  test("preserves mediaActionFallbackTimer across unrelated D-Bus signals until MPRIS state actually changes (F9)", async () => {
    const timers = createFakeTimers(700_000);
    let triggerSignal!: () => void;
    let spotifyStatus: "Playing" | "Paused" = "Playing";

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[0] === "playerctl" && cmd[2] === "spotify" && cmd[3] === "play-pause") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "playerctl" && cmd[1] === "-l") {
        return { exitCode: 0, stdout: "spotify\nfirefox\n", stderr: "" };
      }
      if (cmd[0] === "playerctl" && cmd[2] === "spotify" && cmd[3] === "metadata") {
        return {
          exitCode: 0,
          stdout: `${spotifyStatus}\tSong\tArtist\t\tspotify\t\t/t/1\t0\t1000000\n`,
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };

    const provider = createMediaAudioProvider({
      runCommand,
      actionExecutor: { guardLocked: async () => null },
      startMprisWatcher: (onSignal) => {
        triggerSignal = onSignal;
        return { stop() {} };
      },
      mprisDebounceMs: 90,
      mediaActionFallbackMs: 250,
      mediaSafetyPollIntervalMs: 15_000,
      now: timers.now,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    provider.start(() => {}, { id: "media-audio" });
    await flushMicrotasks();
    expect(provider.snapshot().media.status).toBe("Playing");

    // playPause arms 250ms fallback timer
    await provider.execute("playPause");

    // At t=20ms, an unrelated D-Bus signal arrives before MPRIS flips
    timers.advanceBy(20);
    triggerSignal();

    // At t=110ms, debounced refresh sees unchanged Playing state -> fallback must survive!
    timers.advanceBy(90);
    await flushMicrotasks();
    expect(provider.snapshot().media.status).toBe("Playing");

    // At t=150ms, player finishes flipping to Paused without emitting another signal
    timers.advanceBy(40);
    spotifyStatus = "Paused";

    // At t=250ms (+100ms more), fallback timer runs and catches the Paused flip!
    timers.advanceBy(100);
    await flushMicrotasks();
    expect(provider.snapshot().media.status).toBe("Paused");

    provider.stop();
  });

  test("preserves selectedPlayer across transient playerctl -l failure while clearing on authoritative empty list (F10)", async () => {
    const timers = createFakeTimers(800_000);
    let listMode: "both" | "fail" | "empty_ok" = "both";

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[0] === "playerctl" && cmd[1] === "-l") {
        if (listMode === "fail") {
          return { exitCode: 1, stdout: "", stderr: "D-Bus timeout" };
        }
        if (listMode === "empty_ok") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "spotify\nfirefox\n", stderr: "" };
      }
      if (cmd[0] === "playerctl" && cmd[2] === "firefox" && cmd[3] === "metadata") {
        return {
          exitCode: 0,
          stdout: "Playing\tVideo\tYT\t\tfirefox\t\t/v/1\t0\t1000000\n",
          stderr: "",
        };
      }
      if (cmd[0] === "playerctl" && cmd[2] === "spotify" && cmd[3] === "metadata") {
        return {
          exitCode: 0,
          stdout: "Paused\tSong\tArtist\t\tspotify\t\t/s/1\t0\t1000000\n",
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };

    const provider = createMediaAudioProvider({
      runCommand,
      actionExecutor: { guardLocked: async () => null },
      startMprisWatcher: null,
      pollIntervalMs: 60_000,
      now: timers.now,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    provider.start(() => {}, { id: "media-audio" });
    await flushMicrotasks();
    expect(provider.snapshot().media.player).toBe("spotify");

    await provider.execute("switchPlayer", { player: "firefox" });
    expect(provider.snapshot().media.player).toBe("firefox");

    // Transient playerctl -l error must preserve selectedPlayer = firefox
    listMode = "fail";
    await provider.refreshMedia();
    listMode = "both";
    await provider.refreshMedia();
    expect(provider.snapshot().media.player).toBe("firefox");

    // Authoritative empty list (exitCode 0) clears selectedPlayer so next recovery picks players[0]
    listMode = "empty_ok";
    await provider.refreshMedia();
    listMode = "both";
    await provider.refreshMedia();
    expect(provider.snapshot().media.player).toBe("spotify");

    provider.stop();
  });

  test("clears post-action audio refresh flags across setActive bounce, blocks inactive emits/spawns, and avoids stale switchPlayer snapshots (P2 B1/B3/B6)", async () => {
    const timers = createFakeTimers();
    let getVolumeCount = 0;
    let resolveFirstGetVolume = null as ((res: CommandResult) => void) | null;
    let holdFirstGetVolume = false;
    let holdSwitchList = false;
    let resolveSwitchList = null as ((res: CommandResult) => void) | null;
    let sinkVol = "0.50";
    let spawnCountAfterSuspend = 0;
    let isSuspended = false;

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (isSuspended) {
        spawnCountAfterSuspend += 1;
      }
      if (cmd[0] === "wpctl" && cmd[1] === "set-volume") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "get-volume" && cmd[2] === "@DEFAULT_AUDIO_SINK@") {
        getVolumeCount += 1;
        if (holdFirstGetVolume) {
          holdFirstGetVolume = false;
          return new Promise<CommandResult>((resolve) => {
            resolveFirstGetVolume = resolve;
          });
        }
        return { exitCode: 0, stdout: `Volume: ${sinkVol}\n`, stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "get-volume") {
        return { exitCode: 0, stdout: "Volume: 1.00\n", stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "inspect") {
        return { exitCode: 0, stdout: '  * node.description = "USB Mic"\n', stderr: "" };
      }
      if (cmd[0] === "playerctl" && cmd[1] === "-l") {
        if (holdSwitchList) {
          holdSwitchList = false;
          return new Promise<CommandResult>((resolve) => {
            resolveSwitchList = resolve;
          });
        }
        return { exitCode: 0, stdout: "spotify\nfirefox\n", stderr: "" };
      }
      if (cmd[0] === "playerctl" && cmd[2] === "firefox") {
        return { exitCode: 0, stdout: "Paused\tVideo\tYT\t\tfirefox\t\t\t0\t1000000\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "Playing\tSong\tArtist\t\tspotify\t\t\t0\t1000000\n", stderr: "" };
    };

    const emitted: MediaAudioState[] = [];
    const provider = createMediaAudioProvider({
      runCommand,
      actionExecutor: { guardLocked: async () => null },
      startMprisWatcher: null,
      pollIntervalMs: 60_000,
      now: timers.now,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    provider.start((s) => emitted.push(s), { id: "media-audio" });
    await flushMicrotasks();

    // 1. B1: In-flight postActionAudioRefresh across setActive(false) -> setActive(true) must not drop or leak gen=2 refresh
    holdFirstGetVolume = true;
    await provider.execute("setVolume", { volumePercent: 60 });
    provider.setActive(false);
    sinkVol = "0.77";
    provider.setActive(true);
    await flushMicrotasks();

    const beforeAction2 = getVolumeCount;
    const r2 = await provider.execute("setVolume", { volumePercent: 80 });
    await flushMicrotasks();
    expect(r2.ok).toBe(true);
    expect(getVolumeCount).toBeGreaterThan(beforeAction2);
    expect(provider.snapshot().audio.volumePercent).toBe(77);

    // Resolving stale gen=1 get-volume does not corrupt gen=2
    (resolveFirstGetVolume as ((res: CommandResult) => void) | null)?.({
      exitCode: 0,
      stdout: "Volume: 0.60\n",
      stderr: "",
    });
    await flushMicrotasks();
    expect(provider.snapshot().audio.volumePercent).toBe(77);

    // 2. B3 & B6: Suspending while switchPlayer awaits playerctl -l must NOT emit, spawn refresh, or return ok with stale snapshot
    holdSwitchList = true;
    const swPromise = provider.execute("switchPlayer", { player: "firefox" });
    await flushMicrotasks();

    const emitsBeforeSuspend = emitted.length;
    isSuspended = true;
    provider.setActive(false);
    (resolveSwitchList as ((res: CommandResult) => void) | null)?.({
      exitCode: 0,
      stdout: "spotify\nfirefox\n",
      stderr: "",
    });
    const swRes = await swPromise;
    await flushMicrotasks();

    expect(swRes.ok).toBe(false);
    expect(emitted.length).toBe(emitsBeforeSuspend);
    expect(spawnCountAfterSuspend).toBe(0);

    provider.stop();
  });
});

describe("boardGridStyle", () => {
  const defaultThreeRowConfig: DeckConfig = {
    face: "airport",
    grid: { columns: 12, gap: 12 },
    widgets: [
      {
        id: "t3-live",
        enabled: true,
        placement: { col: 1, row: 1, colSpan: 7, rowSpan: 3 },
      },
      {
        id: "system-clock",
        enabled: true,
        placement: { col: 8, row: 1, colSpan: 5, rowSpan: 1 },
      },
      {
        id: "media-audio",
        enabled: true,
        placement: { col: 8, row: 2, colSpan: 5, rowSpan: 1 },
      },
      {
        id: "macropad",
        enabled: true,
        placement: { col: 8, row: 3, colSpan: 5, rowSpan: 1 },
      },
    ],
  };

  test("returns balanced auto / 1.22fr / 0.98fr rows for default 3-row layout", () => {
    expect(boardGridStyle(defaultThreeRowConfig)).toEqual({
      gridTemplateColumns: "repeat(12, minmax(0, 1fr))",
      gridTemplateRows: "auto minmax(0, 1.22fr) minmax(0, 0.98fr)",
      gap: "12px",
    });

    // Also applies when rowSpan is omitted (implicit span 1)
    const implicitSpanConfig: DeckConfig = {
      ...defaultThreeRowConfig,
      widgets: defaultThreeRowConfig.widgets.map((w) =>
        w.id === "system-clock" || w.id === "media-audio"
          ? {
              ...w,
              placement: {
                col: w.placement?.col,
                row: w.placement?.row,
                colSpan: w.placement?.colSpan,
              },
            }
          : w,
      ),
    };
    expect(boardGridStyle(implicitSpanConfig).gridTemplateRows).toBe(
      "auto minmax(0, 1.22fr) minmax(0, 0.98fr)",
    );
  });

  test("preserves default gridTemplateRows behavior for custom layouts", () => {
    // 2-row layout (no row 3)
    const twoRowConfig: DeckConfig = {
      face: "airport",
      grid: { columns: 12, gap: 10 },
      widgets: [
        {
          id: "system-clock",
          enabled: true,
          placement: { col: 1, row: 1, colSpan: 6, rowSpan: 1 },
        },
        {
          id: "media-audio",
          enabled: true,
          placement: { col: 1, row: 2, colSpan: 6, rowSpan: 1 },
        },
      ],
    };
    expect(boardGridStyle(twoRowConfig)).toEqual({
      gridTemplateColumns: "repeat(12, minmax(0, 1fr))",
      gap: "10px",
    });

    // Explicit grid.rows: 2
    const explicitRowsConfig: DeckConfig = {
      ...twoRowConfig,
      grid: { columns: 12, rows: 2, gap: 12 },
    };
    expect(boardGridStyle(explicitRowsConfig)).toEqual({
      gridTemplateColumns: "repeat(12, minmax(0, 1fr))",
      gridTemplateRows: "repeat(2, minmax(0, 1fr))",
      gap: "12px",
    });

    // Swapped widget rows (media-audio row 1, system-clock row 2)
    const swappedConfig: DeckConfig = {
      ...defaultThreeRowConfig,
      widgets: defaultThreeRowConfig.widgets.map((w) => {
        if (w.id === "system-clock") {
          return { ...w, placement: { ...w.placement, row: 2 } };
        }
        if (w.id === "media-audio") {
          return { ...w, placement: { ...w.placement, row: 1 } };
        }
        return w;
      }),
    };
    expect(boardGridStyle(swappedConfig).gridTemplateRows).toBeUndefined();

    // Disabled system-clock does not trigger balanced override
    const clockDisabledConfig: DeckConfig = {
      ...defaultThreeRowConfig,
      widgets: defaultThreeRowConfig.widgets.map((w) =>
        w.id === "system-clock" ? { ...w, enabled: false } : w,
      ),
    };
    expect(boardGridStyle(clockDisabledConfig).gridTemplateRows).toBeUndefined();
  });
});
