import type {
  ActionResult,
  SnippetsState,
  WidgetConfig,
  WidgetProvider,
} from "../../shared/types.ts";
import type { PasteEngine } from "../paste-engine.ts";
import type {
  SnippetsConfigModule,
  SnippetsConfigSnapshot,
} from "../snippets-config.ts";

export interface SnippetsProviderOptions {
  snippetsConfig: SnippetsConfigModule;
  pasteEngine: PasteEngine;
}

function deriveSnippetsState(snap: SnippetsConfigSnapshot): SnippetsState {
  const snippets = snap.config.snippets.map((item) => ({ ...item }));
  const categories = new Set<string>();
  for (const item of snippets) {
    if (item.category && item.category.trim().length > 0) {
      categories.add(item.category);
    }
  }

  return {
    available: true,
    snippets,
    categories: Array.from(categories),
    configError: snap.error ? structuredClone(snap.error) : null,
  };
}

export class SnippetsProvider implements WidgetProvider<SnippetsState> {
  public readonly id = "snippets";
  public readonly onDemand = true;

  private readonly snippetsConfig: SnippetsConfigModule;
  private readonly pasteEngine: PasteEngine;

  private state: SnippetsState;
  private lastSerialized: string;
  private emitFn: ((state: SnippetsState) => void) | null = null;
  private unsubscribeConfig: (() => void) | null = null;

  constructor(options: SnippetsProviderOptions) {
    this.snippetsConfig = options.snippetsConfig;
    this.pasteEngine = options.pasteEngine;
    this.state = deriveSnippetsState(this.snippetsConfig.snapshot());
    this.lastSerialized = JSON.stringify(this.state);
  }

  public start(
    emit: (state: SnippetsState) => void,
    _config: WidgetConfig,
  ): void {
    this.stop();
    this.emitFn = emit;
    this.applySnapshot(this.snippetsConfig.snapshot(), false);

    this.unsubscribeConfig = this.snippetsConfig.subscribe((snap) => {
      this.applySnapshot(snap, true);
    });
  }

  public stop(): void {
    if (this.unsubscribeConfig) {
      this.unsubscribeConfig();
      this.unsubscribeConfig = null;
    }
    this.emitFn = null;
  }

  public snapshot(): SnippetsState {
    return structuredClone(this.state);
  }

  public async execute(
    action: string,
    payload?: unknown,
  ): Promise<ActionResult> {
    if (action !== "paste") {
      return {
        ok: false,
        code: "invalid_action",
        message: `snippets does not support action "${action}"`,
      };
    }

    let id: string | null = null;
    let autoEnterOverride: boolean | undefined;

    if (typeof payload === "string") {
      id = payload;
    } else if (typeof payload === "object" && payload !== null) {
      const obj = payload as { id?: unknown; autoEnter?: unknown };
      if (typeof obj.id === "string") {
        id = obj.id;
      }
      if (obj.autoEnter !== undefined) {
        if (typeof obj.autoEnter !== "boolean") {
          return {
            ok: false,
            code: "invalid_action",
            message: 'snippets "paste" autoEnter must be a boolean',
          };
        }
        autoEnterOverride = obj.autoEnter;
      }
    }

    if (!id || id.trim().length === 0) {
      return {
        ok: false,
        code: "invalid_action",
        message: 'snippets "paste" requires a non-empty snippet id',
      };
    }

    const snippets = this.snippetsConfig.snapshot().config.snippets;
    const snippet = snippets.find((item) => item.id === id);
    if (!snippet) {
      return {
        ok: false,
        code: "not_found",
        message: `Snippet "${id}" not found`,
      };
    }

    const autoEnter = autoEnterOverride ?? snippet.autoEnter ?? false;
    return this.pasteEngine.paste(snippet.text, { autoEnter });
  }

  private applySnapshot(
    snap: SnippetsConfigSnapshot,
    emitIfChanged: boolean,
  ): void {
    const next = deriveSnippetsState(snap);
    const serialized = JSON.stringify(next);
    if (serialized === this.lastSerialized) return;
    this.lastSerialized = serialized;
    this.state = next;
    if (emitIfChanged) {
      this.emitFn?.(this.snapshot());
    }
  }
}

export function createSnippetsProvider(
  options: SnippetsProviderOptions,
): SnippetsProvider {
  return new SnippetsProvider(options);
}
