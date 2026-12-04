import type {
  WidgetOptionValidator,
  WidgetProviderFactory,
  WidgetType,
} from "../shared/types.ts";
import type { ActionExecutor, RunCommand } from "./action-executor.ts";
import {
  validateSystemClockOptions,
  type DeckConfigModule,
} from "./deck-config.ts";
import type { PasteEngine } from "./paste-engine.ts";
import type { SnippetsConfigModule } from "./snippets-config.ts";
import { createMacropadProvider } from "./widgets/macropad.ts";
import {
  createMediaAudioProvider,
  type MprisWatcherStarter,
} from "./widgets/media-audio.ts";
import { createNumpadProvider } from "./widgets/numpad.ts";
import { createSnippetsProvider } from "./widgets/snippets.ts";
import { createSuperwhisperProvider } from "./widgets/superwhisper.ts";
import { createSystemClockProvider } from "./widgets/system-clock.ts";
import { createT3LiveProvider } from "./widgets/t3-live.ts";

export interface BridgeContext {
  deckConfig: DeckConfigModule;
  snippetsConfig: SnippetsConfigModule;
  runCommand: RunCommand;
  actionExecutor: ActionExecutor;
  pasteEngine: PasteEngine;
  startMprisWatcher?: MprisWatcherStarter | null;
}

/**
 * Single Bridge registration point for all built-in Widget Types.
 */
export function createBuiltInWidgetFactories(
  ctx: BridgeContext,
): WidgetProviderFactory[] {
  return [
    {
      type: "system-clock",
      validateOptions: validateSystemClockOptions,
      create: (instanceId) => createSystemClockProvider({ id: instanceId }),
    },
    {
      type: "media-audio",
      create: () =>
        createMediaAudioProvider({
          runCommand: ctx.runCommand,
          actionExecutor: ctx.actionExecutor,
          startMprisWatcher: ctx.startMprisWatcher ?? null,
        }),
    },
    {
      type: "macropad",
      create: () =>
        createMacropadProvider(ctx.deckConfig, ctx.actionExecutor, {
          runCommand: ctx.runCommand,
        }),
    },
    {
      type: "t3-live",
      create: () =>
        createT3LiveProvider({
          runCommand: ctx.runCommand,
          actionExecutor: ctx.actionExecutor,
          pasteEngine: ctx.pasteEngine,
        }),
    },
    {
      type: "numpad",
      onDemand: true,
      create: () => createNumpadProvider({ actionExecutor: ctx.actionExecutor }),
    },
    {
      type: "snippets",
      onDemand: true,
      create: () =>
        createSnippetsProvider({
          snippetsConfig: ctx.snippetsConfig,
          pasteEngine: ctx.pasteEngine,
        }),
    },
    {
      type: "superwhisper",
      onDemand: true,
      create: () =>
        createSuperwhisperProvider({
          runCommand: ctx.runCommand,
          actionExecutor: ctx.actionExecutor,
        }),
    },
  ];
}

export function collectWidgetOptionValidators(
  factories: readonly WidgetProviderFactory[],
): Record<WidgetType, WidgetOptionValidator> {
  const validators: Record<WidgetType, WidgetOptionValidator> = {};
  for (const factory of factories) {
    if (factory.validateOptions) {
      validators[factory.type] = factory.validateOptions;
    }
  }
  return validators;
}
