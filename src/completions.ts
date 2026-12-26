import { loadConfig } from "./config.ts";
import type { BasaltRuntimeState, PiArgumentCompletion } from "./types.ts";
import type { ModelEntry } from "./ui.ts";
import { formatModelPickerRow, sortModelsForAction } from "./ui.ts";

export const BASALT_SUBCOMMANDS: readonly PiArgumentCompletion[] = [
  { value: "list", label: "list — show servers and models" },
  { value: "status", label: "status — inspect server and model status" },
  { value: "ping", label: "ping — probe server health and latency" },
  { value: "doctor", label: "doctor — run read-only diagnostics" },
  { value: "use", label: "use — pick and switch to a Basalt model" },
  { value: "refresh", label: "refresh — re-sync servers and models" },
  { value: "add", label: "add — add a Basalt server" },
  { value: "edit", label: "edit — edit a Basalt server" },
  { value: "remove", label: "remove — remove a Basalt server" },
  { value: "load", label: "load — load or wake a model" },
  { value: "unload", label: "unload — unload a model" },
];

export function getBasaltArgumentCompletions(
  prefix: string,
  state: BasaltRuntimeState,
  options?: {
    globalPath?: string;
    projectPath?: string;
    env?: NodeJS.ProcessEnv;
  },
): PiArgumentCompletion[] {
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
    const servers = new Map<string, string>();
    try {
      const cfg = loadConfig(options);
      for (const server of cfg.servers) {
        servers.set(server.name, server.baseUrl);
      }
    } catch {
      // Ignore config read errors and fall back to runtime state.
    }

    for (const result of state.results.values()) {
      servers.set(result.server.name, result.server.baseUrl);
    }

    const completions: PiArgumentCompletion[] = [];
    for (const [name, url] of servers.entries()) {
      if (name.toLowerCase().startsWith(argPrefix)) {
        completions.push({
          value: `${sub} ${name}`,
          label: `${name} (${url})`,
        });
      }
    }
    return completions;
  }

  if (sub === "load" || sub === "unload" || sub === "use") {
    const entries: ModelEntry[] = [];
    for (const result of state.results.values()) {
      for (const model of result.models) {
        entries.push({ server: result.server, model });
      }
    }

    const sorted = sortModelsForAction(entries, sub);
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
