import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  MappedBasaltModel,
  PiArgumentCompletion,
  PiCommandContext,
  PiExtensionAPI,
  PiModelRegistry,
  PiProviderConfigInput,
} from "../../src/types.ts";
import { makeBasaltModel } from "./basalt-model.ts";

export interface RecordedNotification {
  msg: string;
  level: "info" | "warning" | "error" | undefined;
}

export interface MockPi {
  api: PiExtensionAPI;
  providers: Map<string, PiProviderConfigInput>;
  unregistered: string[];
  setModelCalls: unknown[];
  commandHandler:
    | ((args: string, ctx: PiCommandContext) => Promise<void> | void)
    | undefined;
  getArgumentCompletions:
    | ((prefix: string) => PiArgumentCompletion[])
    | undefined;
}

export interface MockPiOptions {
  withSetModel?: boolean;
  setModelResult?: boolean;
}

export function createMockPi(options: MockPiOptions = {}): MockPi {
  const withSetModel = options.withSetModel ?? true;
  const setModelResult = options.setModelResult ?? true;
  const mock: MockPi = {
    providers: new Map(),
    unregistered: [],
    setModelCalls: [],
    commandHandler: undefined,
    getArgumentCompletions: undefined,
    api: {
      registerProvider(name, config) {
        mock.providers.set(name, config);
      },
      unregisterProvider(name) {
        mock.unregistered.push(name);
        mock.providers.delete(name);
      },
      registerCommand(_name, def) {
        mock.commandHandler = def.handler;
        mock.getArgumentCompletions = def.getArgumentCompletions;
      },
      on() {
        // Not used in command tests.
      },
    },
  };
  if (withSetModel) {
    mock.api.setModel = async (model) => {
      mock.setModelCalls.push(model);
      return setModelResult;
    };
  }
  return mock;
}

export interface MockCtxOptions {
  mode?: string;
  inputs?: (string | undefined)[];
  selects?: (string | undefined)[];
  confirms?: boolean[];
  modelRegistry?: PiModelRegistry;
  model?: { provider: string; id: string };
  sessionManager?: { getSessionId(): string };
}

export function createMockCtx(options: MockCtxOptions = {}) {
  const notifications: RecordedNotification[] = [];
  const inputPrompts: string[] = [];
  const inputCalls: { prompt: string; defaultValue: string | undefined }[] = [];
  const selectPrompts: { prompt: string; options: string[] }[] = [];
  const confirmPrompts: string[] = [];
  const inputQueue = [...(options.inputs ?? [])];
  const selectQueue = [...(options.selects ?? [])];
  const confirmQueue = [...(options.confirms ?? [])];

  const ctx: PiCommandContext = {
    mode: options.mode ?? "tui",
    ...(options.model ? { model: options.model } : {}),
    ...(options.modelRegistry ? { modelRegistry: options.modelRegistry } : {}),
    ...(options.sessionManager ? { sessionManager: options.sessionManager } : {}),
    ui: {
      notify(msg, level) {
        notifications.push({ msg, level });
      },
      async input(prompt, defaultValue) {
        inputPrompts.push(prompt);
        inputCalls.push({ prompt, defaultValue });
        if (inputQueue.length === 0) return defaultValue;
        return inputQueue.shift();
      },
      async select(prompt, opts) {
        selectPrompts.push({ prompt, options: opts });
        if (selectQueue.length === 0) return undefined;
        return selectQueue.shift();
      },
      async confirm(prompt) {
        confirmPrompts.push(prompt);
        if (confirmQueue.length === 0) return false;
        return confirmQueue.shift() ?? false;
      },
    },
  };

  return {
    ctx,
    notifications,
    inputPrompts,
    inputCalls,
    selectPrompts,
    confirmPrompts,
  };
}

export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function makeModel(
  overrides: Partial<MappedBasaltModel> & { id: string },
): MappedBasaltModel {
  const { id, ...rest } = overrides;
  return {
    raw: makeBasaltModel({ id }),
    config: {
      id,
      name: id,
      type: "chat",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
      maxTokens: 16384,
    },
    hasVideo: false,
    hasImage: false,
    supportedEfforts: [],
    defaultEffort: null,
    status: "loaded",
    asleep: false,
    ...rest,
  };
}

const tempDirs: string[] = [];

export function createTempPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-basalt-cmd-test-"));
  tempDirs.push(dir);
  return {
    dir,
    globalPath: path.join(dir, "basalt.json"),
    projectPath: path.join(dir, "project-basalt.json"),
  };
}

export function cleanupTempDirs(): void {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
