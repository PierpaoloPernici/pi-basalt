import {
  getGlobalConfigPath,
  getProjectConfigPath,
  loadConfig,
  readConfigFile,
  withStatePathOptions,
} from "./config.ts";
import type {
  BasaltConfigFile,
  BasaltRuntimeState,
  BasaltServerConfig,
  HostKind,
  PiArgumentCompletion,
} from "./types.ts";
import type { ModelEntry } from "./ui.ts";
import { formatModelPickerRow, sortModelsForAction } from "./ui.ts";

export const BASALT_SUBCOMMANDS: readonly PiArgumentCompletion[] = [
  { value: "list", label: "list — show servers and models" },
  { value: "status", label: "status — inspect server and model status" },
  { value: "info", label: "info — show full details of a model" },
  { value: "ping", label: "ping — probe server health and latency" },
  { value: "doctor", label: "doctor — run read-only diagnostics" },
  { value: "use", label: "use — pick and switch to a Basalt model" },
  { value: "refresh", label: "refresh — re-sync servers and models" },
  { value: "add", label: "add — add a Basalt server" },
  { value: "edit", label: "edit — edit a Basalt server" },
  { value: "remove", label: "remove — remove a Basalt server" },
  { value: "load", label: "load — load or wake a model" },
  { value: "unload", label: "unload — unload a model" },
  { value: "sleep", label: "sleep — put a model to sleep (free VRAM, keep RAM)" },
  { value: "wake", label: "wake — wake a sleeping model" },
  { value: "answer-now", label: "answer-now — end the active reply's thinking and answer now" },
];

/** Deterministic order for server completion candidates. */
function byServerName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name);
}

function serverCompletion(
  sub: string,
  name: string,
  url: string | undefined,
  argPrefix: string,
): PiArgumentCompletion | undefined {
  if (!name.toLowerCase().startsWith(argPrefix)) return undefined;
  // The URL suffix only appears when there is one to show.
  const trimmedUrl = url?.trim();
  return {
    value: `${sub} ${name}`,
    label: trimmedUrl ? `${name} (${trimmedUrl})` : name,
  };
}

/**
 * Candidates for edit/remove completions. Merged, global, project and
 * runtime entries are combined, preferring the live runtime URL per server.
 * Only used when both config files are readable; the edit/remove commands
 * cannot honor runtime-state-only servers otherwise.
 */
function serverCandidates(
  state: BasaltRuntimeState,
  options:
    | { globalPath?: string; projectPath?: string; env?: NodeJS.ProcessEnv; host?: HostKind; cwd?: string }
    | undefined,
  globalFile: BasaltConfigFile | null,
  projectFile: BasaltConfigFile | null,
): BasaltServerConfig[] {
  const stateServers = [...state.results.values()].map((r) => r.server);

  let mergedServers: BasaltServerConfig[] = [];
  try {
    mergedServers = loadConfig(options).servers;
  } catch {
    mergedServers = [];
  }

  const byName = new Map<string, BasaltServerConfig>();
  for (const server of [
    ...mergedServers,
    ...(globalFile?.servers ?? []),
    ...(projectFile?.servers ?? []),
  ]) {
    if (!byName.has(server.name)) {
      byName.set(server.name, server);
    }
  }
  // Runtime entries win: their URL is the one in live use, and state-only
  // servers stay editable (they become global entries on save).
  for (const server of stateServers) {
    const existing = byName.get(server.name);
    byName.set(
      server.name,
      existing ? { ...existing, ...server } : server,
    );
  }
  return [...byName.values()];
}

export function getBasaltArgumentCompletions(
  prefix: string,
  state: BasaltRuntimeState,
  options?: {
    globalPath?: string;
    projectPath?: string;
    env?: NodeJS.ProcessEnv;
    host?: HostKind;
    cwd?: string;
  },
): PiArgumentCompletion[] {
  options = withStatePathOptions(state, options);
  const trimmedStart = prefix.trimStart();
  const wsMatch = /\s/.exec(trimmedStart);

  if (!wsMatch) {
    const query = trimmedStart.toLowerCase();
    return BASALT_SUBCOMMANDS.filter((c) => c.value.startsWith(query));
  }

  const splitIndex = wsMatch.index;
  const sub = trimmedStart.slice(0, splitIndex).toLowerCase();
  const argPrefix = trimmedStart.slice(splitIndex).trimStart().toLowerCase();

  if (sub === "remove" || sub === "edit") {
    const globalPath = options?.globalPath ?? getGlobalConfigPath(options?.env, options?.host);
    const projectPath = options?.projectPath ?? getProjectConfigPath(options?.cwd, options?.host);

    let globalFile: BasaltConfigFile | null = null;
    let projectFile: BasaltConfigFile | null = null;
    try {
      globalFile = readConfigFile(globalPath);
      projectFile = readConfigFile(projectPath);
    } catch {
      // Unreadable config files must never break completions. The edit/remove
      // commands cannot honor runtime-state-only servers when the config is
      // unreadable (they write or delete config entries), so offer nothing.
      return [];
    }

    const candidates = serverCandidates(state, options, globalFile, projectFile);

    // Mirror handleRemove/handleEdit: removal only touches servers defined in
    // the global config file, while editing accepts everything except
    // project-only servers (which the global write could not override).
    const globalNames = new Set(
      (globalFile?.servers ?? []).map((s) => s.name),
    );
    const projectNames = new Set(
      (projectFile?.servers ?? []).map((s) => s.name),
    );

    const allowed = candidates.filter((server) => {
      if (sub === "remove") return globalNames.has(server.name);
      return !(projectNames.has(server.name) && !globalNames.has(server.name));
    });
    allowed.sort(byServerName);

    const completions: PiArgumentCompletion[] = [];
    for (const server of allowed) {
      const completion = serverCompletion(
        sub,
        server.name,
        server.baseUrl,
        argPrefix,
      );
      if (completion) completions.push(completion);
    }
    return completions;
  }

  if (sub === "refresh" || sub === "status") {
    let servers: BasaltServerConfig[];
    if (sub === "status") {
      // Status reports on servers already known to the runtime.
      servers = [...state.results.values()].map((r) => r.server);
    } else {
      // Refresh re-syncs the merged configured servers (disabled ones stay
      // out), falling back to the runtime state when config is unreadable.
      try {
        servers = loadConfig(options).servers.filter((s) => s.enabled !== false);
      } catch {
        servers = [...state.results.values()].map((r) => r.server);
      }
    }
    servers = [...servers].sort(byServerName);

    const completions: PiArgumentCompletion[] = [];
    for (const server of servers) {
      // Prefer the live runtime URL over the configured one.
      const liveUrl = state.results.get(server.name)?.server.baseUrl;
      const completion = serverCompletion(
        sub,
        server.name,
        liveUrl ?? server.baseUrl,
        argPrefix,
      );
      if (completion) completions.push(completion);
    }
    return completions;
  }

  if (
    sub === "load" || sub === "unload" || sub === "sleep" ||
    sub === "wake" || sub === "use" || sub === "info"
  ) {
    const entries: ModelEntry[] = [];
    for (const result of state.results.values()) {
      for (const model of result.models) {
        entries.push({ server: result.server, model });
      }
    }

    const action = sub === "info" ? "use" : sub as "load" | "unload" | "sleep" | "wake" | "use";
    const sorted = sortModelsForAction(entries, action);
    const filtered = argPrefix
      ? sorted.filter((e) =>
          `${e.server.name}/${e.model.config.id}`
            .toLowerCase()
            .includes(argPrefix),
        )
      : sorted;

    return filtered.map((e) => ({
      value: `${sub} ${e.server.name}/${e.model.config.id}`,
      label: formatModelPickerRow(e.server.name, e.model),
    }));
  }

  return [];
}
