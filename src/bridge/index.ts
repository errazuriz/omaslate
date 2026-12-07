import { resolveWidgetType } from "../shared/types.ts";
import {
  ActionExecutor,
  SessionLockMonitor,
  createBunCommandRunner,
  createFastHyprlockProbe,
} from "./action-executor.ts";
import { CanvasCompiler } from "./canvas/compiler.ts";
import { CanvasSocketServer } from "./canvas/socket-server.ts";
import { CanvasStore } from "./canvas/store.ts";
import { DeckConfigModule } from "./deck-config.ts";
import { createHyprlandIpcExecutor } from "./hyprland-ipc.ts";
import { HyprlandStateModule } from "./hyprland-state.ts";
import { OmarchyThemeModule } from "./omarchy-theme.ts";
import { PasteEngine } from "./paste-engine.ts";
import { BridgeServer } from "./server.ts";
import { SnippetsConfigModule } from "./snippets-config.ts";
import { createCanvasProvider } from "./widgets/canvas.ts";
import { createBunMprisDbusWatcher } from "./widgets/media-audio.ts";
import {
  collectWidgetOptionValidators,
  createBuiltInWidgetFactories,
} from "./widget-factories.ts";

const hostname = (process.env.OMASLATE_HOST ?? "127.0.0.1").trim() || "127.0.0.1";
const rawPort = process.env.OMASLATE_PORT?.trim();
const parsedPort =
  rawPort !== undefined && /^\d+$/.test(rawPort)
    ? Number.parseInt(rawPort, 10)
    : Number.NaN;
const port =
  Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
    ? parsedPort
    : 8765;

const normalizedHost = hostname.toLowerCase().replace(/^\[|\]$/g, "");
const isLoopbackHost =
  normalizedHost === "127.0.0.1" ||
  normalizedHost === "::1" ||
  normalizedHost === "localhost";
if (!isLoopbackHost) {
  if (process.env.OMASLATE_ALLOW_NON_LOOPBACK !== "1") {
    console.error(
      `[omaslate] Refusing to bind Bridge to non-loopback host "${hostname}". ` +
        `OmaSlate has no built-in authentication and grants desktop input and microphone control. ` +
        `Prefer binding to 127.0.0.1 behind a private tunnel (e.g. Tailscale Serve), or set OMASLATE_ALLOW_NON_LOOPBACK=1 to opt in explicitly.`,
    );
    process.exit(1);
  }
  console.warn(
    `[omaslate] WARNING: Binding Bridge to non-loopback host "${hostname}" (OMASLATE_ALLOW_NON_LOOPBACK=1). ` +
      `OmaSlate has no built-in authentication — restrict network access to your personal devices.`,
  );
}

const deckConfig = new DeckConfigModule();
const snippetsConfig = new SnippetsConfigModule();
const omarchyTheme = new OmarchyThemeModule();
const runCommand = createBunCommandRunner();
const isLocked = createFastHyprlockProbe({ cacheTtlMs: 150 });
const hyprlandIpc = createHyprlandIpcExecutor();
const actionExecutor = new ActionExecutor({
  runCommand,
  hyprlandIpc,
  isLocked,
});
const pasteEngine = new PasteEngine({ runCommand, actionExecutor });
const hyprlandState = new HyprlandStateModule();
const lockMonitor = new SessionLockMonitor({ isLocked });
const canvasStore = new CanvasStore();
const canvasCompiler = new CanvasCompiler();
const canvasProvider = createCanvasProvider({
  store: canvasStore,
  compiler: canvasCompiler,
  actionExecutor,
  pasteEngine,
});

const factories = createBuiltInWidgetFactories({
  deckConfig,
  snippetsConfig,
  runCommand,
  actionExecutor,
  pasteEngine,
  startMprisWatcher: createBunMprisDbusWatcher,
  canvasProvider,
});
deckConfig.setWidgetOptionValidators(collectWidgetOptionValidators(factories));

const numpadFactory = factories.find((factory) => factory.type === "numpad");
const numpadFallbackProvider = numpadFactory?.create("numpad");

const server = new BridgeServer({
  hostname,
  port,
  deckConfig,
  initialTheme: omarchyTheme.snapshot(),
  initialHyprland: hyprlandState.snapshot(),
  factories,
  getCanvasSvg: (boardId, pageId) => canvasStore.getPageSvg(boardId, pageId),
  actionHandler: async (_target, action, payload) => {
    if (action === "numpad.key") {
      const widgets = deckConfig.getConfig().widgets;
      const hasEnabledNumpad = widgets.some(
        (w) => w.enabled !== false && resolveWidgetType(w) === "numpad",
      );
      const hasDisabledNumpad = widgets.some(
        (w) =>
          w.enabled === false &&
          (w.id === "numpad" || resolveWidgetType(w) === "numpad"),
      );
      if (!hasEnabledNumpad && hasDisabledNumpad) {
        return {
          ok: false,
          code: "not_found",
          message: 'Widget "numpad" is disabled in Deck Config',
        };
      }
      if (!numpadFallbackProvider) {
        return {
          ok: false,
          code: "not_found",
          message: 'Widget "numpad" is not registered',
        };
      }
      return numpadFallbackProvider.execute("key", payload);
    }
    return actionExecutor.executeCoreAction(action, payload);
  },
  onClientActivityChange: (active) => {
    lockMonitor.setActive(active);
    hyprlandState.setActive(active);
  },
});

const info = server.start();
snippetsConfig.start();
omarchyTheme.start((theme) => server.updateTheme(theme));
hyprlandState.start((state) => server.updateHyprland(state));
lockMonitor.start((locked) => server.updateLocked(locked));

const canvasSocketServer = new CanvasSocketServer({
  store: canvasStore,
  compiler: canvasCompiler,
  provider: canvasProvider,
  getClientCount: () => server.getClientCount(),
});
void canvasSocketServer
  .start()
  .then(() => {
    console.log(
      `[omaslate] Canvas socket listening on ${canvasSocketServer.socketPath}`,
    );
  })
  .catch((err) => {
    console.error(
      `[omaslate] Canvas socket failed to start: ${err instanceof Error ? err.message : String(err)}`,
    );
  });

console.log(
  `[omaslate] Bridge listening on ${info.url} (config: ${deckConfig.configPath}, theme: ${omarchyTheme.snapshot().name})`,
);

function shutdown(signal: string): void {
  console.log(`[omaslate] Received ${signal}, shutting down...`);
  canvasSocketServer.stop();
  snippetsConfig.stop();
  omarchyTheme.stop();
  lockMonitor.stop();
  hyprlandState.stop();
  server.stop();
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
