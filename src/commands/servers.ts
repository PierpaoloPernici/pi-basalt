import { fetchHealth } from "../client.ts";
import {
  formatSafeBaseUrl,
  getGlobalConfigPath,
  getProjectConfigPath,
  isSecretReference,
  loadConfig,
  normalizeBaseUrl,
  readConfigFile,
  upsertServer,
  withStatePathOptions,
} from "../config.ts";
import { formatProviderId } from "../mapper.ts";
import type { BasaltCommandOptions } from "../register.ts";
import {
  forgetServerState,
  recordSyncFailure,
  removeAndUnregisterServer,
  syncServer,
  unregisterProviderSafely,
} from "../sync.ts";
import type {
  BasaltApiProtocol,
  BasaltConfigFile,
  BasaltHealthResponse,
  HostKind,
  BasaltRuntimeState,
  BasaltServerConfig,
  PiCommandContext,
  PiExtensionAPI,
} from "../types.ts";
import { isNonTui, notify } from "../ui.ts";
import {
  API_PROTOCOLS,
  LOAD_ON_SELECT_LABELS,
  LOAD_ON_SELECT_MODES,
  type LoadOnSelectMode,
  errorMessage,
  hasInsecureRemoteServerUrl,
  isApiProtocol,
  isProjectServer,
  isValidServerName,
  notifyProjectOnlyServer,
  sameNormalizedBaseUrl,
  scrubSecret,
  scrubServerSecrets,
} from "./shared.ts";

export async function handleAdd(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options?: BasaltCommandOptions,
): Promise<void> {
  options = withStatePathOptions(state, options);
  if (isNonTui(ctx)) {
    notify(ctx, "Interactive /basalt add requires TUI mode.", "error");
    return;
  }

  const rawName = await ctx.ui.input(
    "Server name (Enter for: basalt)",
    "basalt",
  );
  if (rawName === undefined) {
    notify(ctx, "Add server canceled.", "info");
    return;
  }
  const name = rawName.trim() || "basalt";

  if (!isValidServerName(name)) {
    notify(
      ctx,
      'Invalid server name: use letters, digits, ".", "_" or "-".',
      "error",
    );
    return;
  }

  // Adding never overwrites: an existing server (global or project) must be
  // edited explicitly instead of being replaced with a new entry. Resolve
  // globalPath from options?.env first, then pass an empty env so the
  // in-memory BASALT_URL fallback does not shadow the name being saved.
  const globalPath = options?.globalPath ?? getGlobalConfigPath(options?.env, options?.host);
  const existingConfig = loadConfig({ ...options, globalPath, env: {} });
  if (existingConfig.servers.some((s) => s.name.trim() === name)) {
    notify(
      ctx,
      `Server "${name}" already exists. Run /basalt edit ${name} to change it.`,
      "error",
    );
    return;
  }

  const rawUrl = await ctx.ui.input(
    "Server URL (Enter for: http://127.0.0.1:8080)",
    "http://127.0.0.1:8080",
  );
  if (rawUrl === undefined) {
    notify(ctx, "Add server canceled.", "info");
    return;
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(rawUrl.trim() || "http://127.0.0.1:8080");
  } catch (err) {
    notify(ctx, `Invalid server URL: ${errorMessage(err)}`, "error");
    return;
  }

  let health: BasaltHealthResponse | undefined;
  try {
    health = await fetchHealth(baseUrl, {
      fetchImpl: options?.fetchImpl,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch {
    // Health endpoint check is best-effort before API key prompt.
  }

  const keyPrompt = health?.api_key === true
    ? "API key (required by server; literal, $ENV_VAR, or !command)"
    : "API key (optional; literal, $ENV_VAR, or !command)";
  const rawApiKey = await ctx.ui.input(keyPrompt, "");
  if (rawApiKey === undefined) {
    notify(ctx, "Add server canceled.", "info");
    return;
  }
  const apiKey = rawApiKey.trim() || undefined;

  const selectedApi = await ctx.ui.select("API protocol", API_PROTOCOLS);
  if (selectedApi === undefined) {
    notify(ctx, "Add server canceled.", "info");
    return;
  }
  const api: BasaltApiProtocol = isApiProtocol(selectedApi)
    ? selectedApi
    : "openai-completions";

  const server: BasaltServerConfig = {
    name,
    baseUrl,
    api,
    ...(apiKey ? { apiKey } : {}),
  };

  // Warn before the validation request so credentials are never sent over
  // plain HTTP before the user has been told.
  if ((server.apiKey || server.headers) && hasInsecureRemoteServerUrl(server)) {
    notify(
      ctx,
      `Server "${name}" sends credentials over plain HTTP. Use HTTPS for remote servers.`,
      "warning",
    );
  }

  const result = await syncServer(pi, server, state, {
    deferFailure: true,
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });

  // A newer sync took over or the request was aborted while validating:
  // never offer to save a config that this flow did not actually validate.
  if (result.superseded || result.aborted) {
    notify(
      ctx,
      result.aborted
        ? `Validation for "${name}" was aborted. Run /basalt add again.`
        : `Validation for "${name}" was superseded by a newer sync. Run /basalt add again.`,
      "info",
    );
    return;
  }

  if (!result.ok) {
    const safeError = scrubSecret(result.error ?? "unknown error", apiKey);
    const saveAnyway = await ctx.ui.confirm(
      `Validation failed for "${name}" (${safeError}). Save anyway?`,
      "",
    );
    if (!saveAnyway) {
      notify(ctx, `Canceled saving "${name}".`, "info");
      return;
    }
  }

  upsertServer(server, globalPath);
  if (!result.ok) recordSyncFailure(pi, state, result);
  options?.onRefresh?.();

  if (result.ok) {
    notify(
      ctx,
      `Added Basalt server "${name}" (${baseUrl}, ${result.registeredCount} model(s) registered).`,
      "info",
    );
  } else {
    notify(
      ctx,
      `Saved Basalt server "${name}" (${baseUrl}) despite validation error.`,
      "warning",
    );
  }
}

async function selectServerToEdit(
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  config: { servers: BasaltServerConfig[] },
  globalPath: string,
  options?: BasaltCommandOptions,
): Promise<string | undefined> {
  options = withStatePathOptions(state, options);
  // Same rules as the completions and the named form: a project-only server
  // cannot be edited here (the global write would not override it), so the
  // picker never offers one. State-only/env-fallback servers stay editable.
  const globalFile = readConfigFile(globalPath);
  const projectFile = readConfigFile(
    options?.projectPath ?? getProjectConfigPath(options?.cwd, options?.host),
  );
  const globalNames = new Set((globalFile?.servers ?? []).map((s) => s.name));
  const projectNames = new Set(
    (projectFile?.servers ?? []).map((s) => s.name),
  );
  const names = Array.from(
    new Set([
      ...config.servers.map((s) => s.name),
      ...state.results.keys(),
    ]),
  ).filter(
    (candidate) => !(projectNames.has(candidate) && !globalNames.has(candidate)),
  );
  if (names.length === 0) {
    notify(ctx, "No Basalt servers configured to edit.", "info");
    return undefined;
  }
  const picked = await ctx.ui.select("Edit Basalt server", names);
  if (!picked) {
    notify(ctx, "Edit server canceled.", "info");
    return undefined;
  }
  return picked;
}

async function promptEditFields(
  ctx: PiCommandContext,
  baseForEdit: BasaltServerConfig,
  host?: HostKind,
): Promise<BasaltServerConfig | undefined> {
  const safeExistingUrl = formatSafeBaseUrl(baseForEdit.baseUrl);
  const rawUrl = await ctx.ui.input(
    safeExistingUrl
      ? `Server URL (Enter to keep: ${safeExistingUrl})`
      : "Server URL (Enter for: http://127.0.0.1:8080)",
    safeExistingUrl,
  );
  if (rawUrl === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return undefined;
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(
      rawUrl.trim() || (safeExistingUrl || "http://127.0.0.1:8080"),
    );
  } catch (err) {
    notify(ctx, `Invalid server URL: ${errorMessage(err)}`, "error");
    return undefined;
  }

  const isRef = isSecretReference(baseForEdit.apiKey);
  const hasLiteralKey = Boolean(baseForEdit.apiKey && !isRef);

  let keyPrompt: string;
  let keyDefault: string;
  if (isRef) {
    keyPrompt = `API key (Enter to keep ${baseForEdit.apiKey}, '-' to clear, or new value)`;
    keyDefault = baseForEdit.apiKey ?? "";
  } else if (hasLiteralKey) {
    keyPrompt = "API key (Enter to keep current, '-' to clear, or new value)";
    keyDefault = "";
  } else {
    keyPrompt =
      "API key (optional; Enter to skip, or literal / $ENV_VAR / !command)";
    keyDefault = "";
  }

  const rawApiKey = await ctx.ui.input(keyPrompt, keyDefault);
  if (rawApiKey === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return undefined;
  }

  const trimmedKey = rawApiKey.trim();
  let nextApiKey: string | undefined;
  if (trimmedKey === "") {
    nextApiKey = baseForEdit.apiKey;
  } else if (trimmedKey === "-") {
    nextApiKey = undefined;
  } else {
    nextApiKey = trimmedKey;
  }

  const currentApi: BasaltApiProtocol =
    baseForEdit.api && isApiProtocol(baseForEdit.api)
      ? baseForEdit.api
      : "openai-completions";
  const orderedProtocols: BasaltApiProtocol[] = [
    currentApi,
    ...API_PROTOCOLS.filter((p) => p !== currentApi),
  ];
  const selectedApi = await ctx.ui.select("API protocol", orderedProtocols);
  if (selectedApi === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return undefined;
  }
  const api: BasaltApiProtocol = isApiProtocol(selectedApi)
    ? selectedApi
    : currentApi;

  const currentMaxTokens = baseForEdit.maxTokensCap ?? 32768;
  const rawMaxTokens = await ctx.ui.input(
    `Max tokens cap (Enter to keep: ${currentMaxTokens})`,
    String(currentMaxTokens),
  );
  if (rawMaxTokens === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return undefined;
  }
  const trimmedMaxTokens = rawMaxTokens.trim();
  let parsedMaxTokens: number;
  if (trimmedMaxTokens === "") {
    parsedMaxTokens = currentMaxTokens;
  } else {
    parsedMaxTokens = /^\d+$/.test(trimmedMaxTokens)
      ? Number(trimmedMaxTokens)
      : Number.NaN;
    if (!Number.isSafeInteger(parsedMaxTokens) || parsedMaxTokens <= 0) {
      notify(
        ctx,
        "Invalid max tokens cap: must be a positive integer.",
        "error",
      );
      return undefined;
    }
  }

  const includeUnloadedChoice = await ctx.ui.select(
    "Include unloaded models",
    baseForEdit.includeUnloaded === false ? ["No", "Yes"] : ["Yes", "No"],
  );
  if (includeUnloadedChoice === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return undefined;
  }
  const includeUnloaded = includeUnloadedChoice === "Yes";

  const includeVideoChoice = await ctx.ui.select(
    "Include video modality in Pi input",
    baseForEdit.includeVideoModality === true ? ["Yes", "No"] : ["No", "Yes"],
  );
  if (includeVideoChoice === undefined) {
    notify(ctx, "Edit server canceled.", "info");
    return undefined;
  }
  const includeVideoModality = includeVideoChoice === "Yes";

  let loadOnSelect = baseForEdit.loadOnSelect;
  // OMP has no model_select event, so this question cannot trigger the
  // immediate-selection behavior that loadOnSelect controls.
  if (host !== "omp") {
    const currentLoadOnSelect = baseForEdit.loadOnSelect ?? "ask";
    const orderedLoadOnSelect: LoadOnSelectMode[] = [
      currentLoadOnSelect,
      ...LOAD_ON_SELECT_MODES.filter((mode) => mode !== currentLoadOnSelect),
    ];
    const selectedLoadOnSelect = await ctx.ui.select(
      "Load model on select",
      orderedLoadOnSelect.map((mode) => LOAD_ON_SELECT_LABELS[mode]),
    );
    if (selectedLoadOnSelect === undefined) {
      notify(ctx, "Edit server canceled.", "info");
      return undefined;
    }
    loadOnSelect = orderedLoadOnSelect.find(
      (mode) => LOAD_ON_SELECT_LABELS[mode] === selectedLoadOnSelect,
    ) ?? currentLoadOnSelect;
  }

  const updatedGlobal: BasaltServerConfig = {
    ...baseForEdit,
    baseUrl,
    api,
    maxTokensCap: parsedMaxTokens,
    includeUnloaded,
    includeVideoModality,
    ...(host === "omp" ? {} : { loadOnSelect }),
  };
  if (nextApiKey !== undefined) {
    updatedGlobal.apiKey = nextApiKey;
  } else {
    delete updatedGlobal.apiKey;
  }
  return updatedGlobal;
}

async function validateAndSaveEdit(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  params: {
    name: string;
    globalPath: string;
    baseForEdit: BasaltServerConfig;
    existing: BasaltServerConfig;
    updatedGlobal: BasaltServerConfig;
    projectEntry: BasaltServerConfig | undefined;
    options?: BasaltCommandOptions;
  },
): Promise<void> {
  const {
    name,
    globalPath,
    baseForEdit,
    existing,
    updatedGlobal,
    projectEntry,
    options,
  } = params;
  const { baseUrl } = updatedGlobal;

  const effectiveServer: BasaltServerConfig = projectEntry
    ? { ...updatedGlobal, ...projectEntry }
    : updatedGlobal;

  if ((updatedGlobal.apiKey || updatedGlobal.headers) && projectEntry) {
    const changesBaseUrl = Object.hasOwn(projectEntry, "baseUrl") &&
      formatSafeBaseUrl(projectEntry.baseUrl) !==
        formatSafeBaseUrl(updatedGlobal.baseUrl);
    const changesWebUrl = Object.hasOwn(projectEntry, "webUrl") &&
      formatSafeBaseUrl(projectEntry.webUrl) !==
        formatSafeBaseUrl(updatedGlobal.webUrl ?? updatedGlobal.baseUrl);
    if (changesBaseUrl || changesWebUrl) {
      notify(
        ctx,
        `Project Basalt config cannot change the URL of an authenticated server. Update ${globalPath}.`,
        "error",
      );
      return;
    }
  }

  if (effectiveServer.enabled === false) {
    options?.lifecycle?.cancelServer(name);
    upsertServer(updatedGlobal, globalPath);
    state.syncTokens?.delete(name);
    state.syncTokenBaseUrls?.delete(name);
    state.results.delete(name);
    const providerId = formatProviderId(name);
    if (state.registeredProviders.has(providerId)) {
      unregisterProviderSafely(pi, providerId);
      state.registeredProviders.delete(providerId);
      state.providerSignatures?.delete(providerId);
    }
    options?.onRefresh?.();
    notify(
      ctx,
      `Updated disabled Basalt server "${name}" (${baseUrl}). Enable it to sync models.`,
      "info",
    );
    return;
  }

  // Warn before the validation request so credentials are never sent over
  // plain HTTP before the user has been told.
  if (
    (effectiveServer.apiKey || effectiveServer.headers) &&
    hasInsecureRemoteServerUrl(effectiveServer)
  ) {
    notify(
      ctx,
      `Server "${name}" sends credentials over plain HTTP. Use HTTPS for remote servers.`,
      "warning",
    );
  }

  const result = await syncServer(pi, effectiveServer, state, {
    deferFailure: true,
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });

  // A newer sync took over or the request was aborted while validating:
  // never offer to save an outdated configuration or report a false
  // validation failure.
  if (result.superseded || result.aborted) {
    notify(
      ctx,
      result.aborted
        ? `Validation for "${name}" was aborted. Run /basalt edit ${name} again.`
        : `Validation for "${name}" was superseded by a newer sync. Run /basalt edit ${name} again.`,
      "info",
    );
    return;
  }

  if (!result.ok) {
    let safeError = scrubSecret(
      result.error ?? "unknown error",
      updatedGlobal.apiKey,
    );
    safeError = scrubSecret(safeError, baseForEdit.apiKey);
    if (existing.apiKey && existing.apiKey !== baseForEdit.apiKey) {
      safeError = scrubSecret(safeError, existing.apiKey);
    }
    const saveAnyway = await ctx.ui.confirm(
      `Validation failed for "${name}" (${safeError}). Save anyway?`,
      "",
    );
    if (!saveAnyway) {
      notify(ctx, `Canceled updating "${name}".`, "info");
      return;
    }
  }

  const endpointChanged =
    !sameNormalizedBaseUrl(baseForEdit.baseUrl, effectiveServer.baseUrl) ||
    !sameNormalizedBaseUrl(
      baseForEdit.webUrl ?? baseForEdit.baseUrl,
      effectiveServer.webUrl ?? effectiveServer.baseUrl,
    );
  upsertServer(updatedGlobal, globalPath);
  if (endpointChanged) options?.lifecycle?.cancelServer(name);
  if (!result.ok) recordSyncFailure(pi, state, result);
  options?.onRefresh?.();

  if (result.ok) {
    notify(
      ctx,
      `Updated Basalt server "${name}" (${baseUrl}, ${result.registeredCount} model(s) registered).`,
      "info",
    );
  } else {
    notify(
      ctx,
      `Saved changes to Basalt server "${name}" (${baseUrl}) despite validation error.`,
      "warning",
    );
  }
}

export async function handleEdit(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rawName: string,
  options?: BasaltCommandOptions,
): Promise<void> {
  options = withStatePathOptions(state, options);
  if (isNonTui(ctx)) {
    notify(ctx, "Interactive /basalt edit requires TUI mode.", "error");
    return;
  }

  const globalPath = options?.globalPath ?? getGlobalConfigPath(options?.env, options?.host);
  const config = loadConfig({ ...options, globalPath });

  let name = rawName.trim();
  if (!name) {
    const picked = await selectServerToEdit(
      state,
      ctx,
      config,
      globalPath,
      options,
    );
    if (!picked) return;
    name = picked;
  }

  const existing =
    config.servers.find((s) => s.name === name) ??
    state.results.get(name)?.server;
  if (!existing) {
    notify(ctx, `Server "${name}" was not found.`, "error");
    return;
  }

  // Editing writes the global config, so a project-only server cannot be
  // changed here: the project file would keep overriding the global entry.
  // Servers coming only from the BASALT_URL fallback stay editable and become
  // global entries.
  const globalFile = readConfigFile(globalPath);
  const globalEntry = globalFile?.servers.find((s) => s.name === name);
  const projectFile = readConfigFile(
    options?.projectPath ?? getProjectConfigPath(options?.cwd, options?.host),
  );
  const projectEntry = projectFile?.servers.find((s) => s.name === name);
  if (!globalEntry && projectEntry) {
    notifyProjectOnlyServer(ctx, name, options, state);
    return;
  }

  const baseForEdit = globalEntry ?? existing;
  const updatedGlobal = await promptEditFields(ctx, baseForEdit, options?.host);
  if (!updatedGlobal) return;

  await validateAndSaveEdit(pi, state, ctx, {
    name,
    globalPath,
    baseForEdit,
    existing,
    updatedGlobal,
    projectEntry,
    options,
  });
}

/**
 * Toggles `enabled` for a global-config server from the Manage servers menu.
 * Disabling cancels pending loads, unregisters the provider and drops runtime
 * state; enabling saves the entry back and immediately re-syncs the server.
 */
export async function handleToggleEnabled(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  options?: BasaltCommandOptions,
): Promise<void> {
  options = withStatePathOptions(state, options);
  if (isNonTui(ctx)) {
    notify(ctx, "Interactive server enable/disable requires TUI mode.", "error");
    return;
  }

  const globalPath = options?.globalPath ?? getGlobalConfigPath(options?.env, options?.host);
  const projectPath = options?.projectPath ?? getProjectConfigPath(options?.cwd, options?.host);
  const globalFile = readConfigFile(globalPath);
  const globalServers = globalFile?.servers ?? [];
  if (globalServers.length === 0) {
    notify(
      ctx,
      `No Basalt servers defined in the global config (${globalPath}) to enable or disable.`,
      "info",
    );
    return;
  }

  // A malformed or unreadable project file could hide an `enabled` override,
  // so report it explicitly and refuse to write before any selection.
  let projectFile: BasaltConfigFile | null;
  try {
    projectFile = readConfigFile(projectPath);
  } catch (err) {
    notify(
      ctx,
      `Cannot enable/disable servers while the project config is invalid: ${errorMessage(err)}`,
      "error",
    );
    return;
  }
  // Merge for truthful state labels. A merge failure (for example project
  // credentials) still leaves the global entries toggleable since both files
  // parsed successfully; it only skips the effective-state labels.
  let effectiveConfig: BasaltServerConfig[] | undefined;
  try {
    effectiveConfig = loadConfig({ ...options, globalPath, projectPath }).servers;
  } catch {
    effectiveConfig = undefined;
  }

  const choices = globalServers.map((server) => {
    const effective =
      effectiveConfig?.find((entry) => entry.name === server.name) ?? server;
    const stateText = effective.enabled === false ? "disabled" : "enabled";
    return { label: `${server.name} · ${stateText}`, name: server.name };
  });
  const pickedLabel = await ctx.ui.select(
    "Enable/disable Basalt server",
    choices.map((choice) => choice.label),
  );
  if (!pickedLabel) {
    notify(ctx, "Enable/disable server canceled.", "info");
    return;
  }
  const name = choices.find((choice) => choice.label === pickedLabel)?.name;
  if (!name) {
    notify(ctx, "Enable/disable server canceled.", "info");
    return;
  }

  const globalEntry = globalServers.find((server) => server.name === name);
  if (!globalEntry) {
    notify(
      ctx,
      `Server "${name}" was not found in the global config.`,
      "error",
    );
    return;
  }

  // The project file overrides the global entry on load: toggling the global
  // field would have no effect, so point at the file that actually controls it.
  const projectEntry = projectFile?.servers.find(
    (server) => server.name === name,
  );
  if (projectEntry && Object.hasOwn(projectEntry, "enabled")) {
    notify(
      ctx,
      `Server "${name}" enabled state is controlled by the project config (${projectPath}). Update that file.`,
      "error",
    );
    return;
  }

  const effectiveEntry = effectiveConfig?.find((entry) => entry.name === name);
  const currentlyEnabled = (effectiveEntry ?? globalEntry).enabled !== false;
  const nextEnabled = !currentlyEnabled;
  const updatedGlobal: BasaltServerConfig = {
    ...globalEntry,
    enabled: nextEnabled,
  };

  if (!nextEnabled) {
    upsertServer(updatedGlobal, globalPath);
    options?.lifecycle?.cancelServer(name);
    const cleaned = forgetServerState(pi, state, name);
    options?.onRefresh?.();
    notify(
      ctx,
      cleaned
        ? `Disabled Basalt server "${name}". Provider unregistered and runtime state cleaned.`
        : `Disabled Basalt server "${name}".`,
      "info",
    );
    return;
  }

  // Enabling: save first, then load the effective merged config so project
  // overrides (timeouts, model overrides, model settings) apply to the sync.
  upsertServer(updatedGlobal, globalPath);
  let effectiveServer: BasaltServerConfig | undefined;
  try {
    effectiveServer = loadConfig({ ...options, globalPath, projectPath }).servers.find((server) => server.name === name);
  } catch (err) {
    options?.onRefresh?.();
    notify(
      ctx,
      `Enabled Basalt server "${name}", but loading config failed: ${errorMessage(err)}`,
      "warning",
    );
    return;
  }
  if (!effectiveServer) {
    options?.onRefresh?.();
    notify(ctx, `Server "${name}" was not found after enabling.`, "warning");
    return;
  }

  // Warn before discovery sends credentials over plain HTTP.
  if (
    (effectiveServer.apiKey || effectiveServer.headers) &&
    hasInsecureRemoteServerUrl(effectiveServer)
  ) {
    notify(
      ctx,
      `Server "${name}" sends credentials over plain HTTP. Use HTTPS for remote servers.`,
      "warning",
    );
  }

  const result = await syncServer(pi, effectiveServer, state, {
    env: options?.env,
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });
  options?.onRefresh?.();

  if (result.superseded || result.aborted) {
    notify(
      ctx,
      result.aborted
        ? `Enabled Basalt server "${name}", but discovery was aborted. Run /basalt refresh ${name} to sync.`
        : `Enabled Basalt server "${name}", but a newer sync replaced discovery. Run /basalt refresh ${name} to sync.`,
      "info",
    );
    return;
  }
  if (!result.ok) {
    const safeError = scrubServerSecrets(
      result.error ?? "unknown error",
      effectiveServer,
    );
    notify(
      ctx,
      `Enabled Basalt server "${name}", but discovery failed: ${safeError}`,
      "warning",
    );
    return;
  }
  notify(
    ctx,
    `Enabled Basalt server "${name}" (${result.registeredCount} model(s) registered).`,
    "info",
  );
}

export async function handleRemove(
  pi: PiExtensionAPI,
  state: BasaltRuntimeState,
  ctx: PiCommandContext,
  rawName: string,
  options?: BasaltCommandOptions,
): Promise<void> {
  options = withStatePathOptions(state, options);
  const globalPath = options?.globalPath ?? getGlobalConfigPath(options?.env, options?.host);
  let name = rawName.trim();

  if (!name) {
    if (isNonTui(ctx)) {
      notify(ctx, "Usage: /basalt remove <name>", "error");
      return;
    }
    // Removal only touches the global config, so the picker offers exactly
    // its servers: project-only, env-fallback and state-only names would all
    // be refused after selection and must never reach the picker.
    let globalNames: string[] = [];
    try {
      globalNames = (readConfigFile(globalPath)?.servers ?? []).map(
        (s) => s.name,
      );
    } catch {
      // An unreadable global config offers nothing removable.
      globalNames = [];
    }
    if (globalNames.length === 0) {
      notify(
        ctx,
        `No removable Basalt servers. /basalt remove only manages servers defined in the global config (${globalPath}).`,
        "info",
      );
      return;
    }
    const picked = await ctx.ui.select("Remove Basalt server", globalNames);
    if (!picked) {
      notify(ctx, "Remove server canceled.", "info");
      return;
    }
    name = picked;
  }

  // Removal only touches the global config. A project-only server would stay
  // defined after unregistration and be re-added by the next sync, so refuse
  // before asking for confirmation.
  const globalFile = readConfigFile(globalPath);
  const inGlobal = globalFile?.servers.some((s) => s.name === name) ?? false;
  if (!inGlobal) {
    if (isProjectServer(name, options, state)) {
      notifyProjectOnlyServer(ctx, name, options, state);
      return;
    }
    const merged = loadConfig({ ...options, globalPath });
    if (merged.servers.some((s) => s.name === name)) {
      notify(
        ctx,
        `Server "${name}" comes from the BASALT_URL environment fallback and cannot be removed from config.`,
        "error",
      );
      return;
    }
    // Not defined in any config: there is nothing to remove, and an unknown
    // name must never reach the confirmation prompt.
    notify(ctx, `Server "${name}" was not found.`, "error");
    return;
  }

  const projectPath = options?.projectPath ?? getProjectConfigPath(options?.cwd, options?.host);
  const projectFile = readConfigFile(projectPath);
  const projectOverrideWithoutUrl =
    projectFile?.servers.some(
      (s) => s.name === name && !Object.hasOwn(s, "baseUrl"),
    ) ?? false;
  if (projectOverrideWithoutUrl) {
    notify(
      ctx,
      `Cannot remove "${name}" from global config because the project config overrides it without a baseUrl. Remove or add baseUrl to "${name}" in ${projectPath} first.`,
      "error",
    );
    return;
  }

  if (ctx.hasUI === false) {
    notify(
      ctx,
      `/basalt remove "${name}" requires an interactive confirmation (TUI or RPC mode).`,
      "error",
    );
    return;
  }

  const confirmed = await ctx.ui.confirm(`Remove Basalt server "${name}"?`, "");
  if (!confirmed) {
    notify(ctx, `Removal of "${name}" canceled.`, "info");
    return;
  }

  options?.lifecycle?.cancelServer(name);
  const removed = removeAndUnregisterServer(
    pi,
    name,
    state,
    globalPath,
    options?.env,
    options?.host,
  );
  options?.onRefresh?.();
  if (removed) {
    notify(ctx, `Removed Basalt server "${name}".`, "info");
  } else {
    notify(ctx, `Server "${name}" was not found.`, "warning");
  }
}
