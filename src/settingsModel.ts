import { tr } from "./i18n";
import {
  AGENT_DISPLAY, AGENT_ORDER, MissingCliError, effortLabel, isAgentKind, type AgentKind, type RuntimeChoice, type RuntimeDefaults
} from "./runtime/runtimeSelection";
import { errorText } from "./core/types";
import type { AgentAvailability } from "./ui/settingsAgents";
import { modelPathParts } from "./ui/modelLabels";

export type EntryAgent = "inherit" | AgentKind;
export type CommentEntryAgent = EntryAgent | "personal";
export type ShapePref = "minimized" | "collapsed" | "expanded" | "docked";
export type DefaultShape = "remember" | "minimized" | "expanded" | "docked";

export function isDefaultShape(value: unknown): value is DefaultShape {
  return value === "remember" || value === "minimized" || value === "expanded" || value === "docked";
}

export function isShapePref(value: unknown): value is ShapePref {
  return value === "minimized" || value === "collapsed" || value === "expanded" || value === "docked";
}

export type Settings = {
  claudePath: string;
  codexPath: string;
  agyPath: string;
  opencodePath: string;
  piPath: string;
  agent: AgentKind;
  enabled: Record<AgentKind, boolean>;
  entryAgents: { chat: EntryAgent; comment: CommentEntryAgent; slash: EntryAgent };
  defaults: RuntimeDefaults;
  /** Legacy mirror — kept in sync with entryAgents.comment !== "personal". */
  commentToAgent: boolean;
  /** Legacy mirror of defaults[agent] for downgrade safety. */
  model: string;
  thinking: string;
  defaultShape: DefaultShape;
  lastShape: ShapePref;
  floatingThreshold: number;
  showAuthors: boolean;
};

export const DEFAULT_SETTINGS: Settings = {
  claudePath: "",
  codexPath: "",
  agyPath: "",
  opencodePath: "",
  piPath: "",
  agent: "pi",
  enabled: { pi: true, claude: true, codex: true, agy: true, opencode: true },
  entryAgents: { chat: "inherit", comment: "inherit", slash: "inherit" },
  defaults: {},
  commentToAgent: true,
  model: "",
  thinking: "",
  defaultShape: "minimized",
  lastShape: "minimized",
  showAuthors: true,
  floatingThreshold: 860
};

export function classifyDetect(customPath: string, failure: unknown): AgentAvailability {
  if (!customPath.trim() && failure instanceof MissingCliError) return { status: "missing" };
  return { status: "unavailable", detail: errorText(failure) };
}

export function enabledAgents(enabled: Record<AgentKind, boolean>): AgentKind[] {
  return AGENT_ORDER.filter(agent => enabled[agent] !== false);
}

export function firstEnabled(enabled: Record<AgentKind, boolean>, prefer?: AgentKind): AgentKind {
  const list = enabledAgents(enabled);
  if (prefer && list.includes(prefer)) return prefer;
  return list[0] ?? "pi";
}

export function resolveEntryAgent(entry: EntryAgent, fallback: AgentKind): AgentKind {
  return entry === "inherit" ? fallback : entry;
}

export function resolveCommentAgent(entry: CommentEntryAgent, fallback: AgentKind): AgentKind | "personal" {
  return entry === "personal" ? "personal" : resolveEntryAgent(entry, fallback);
}

export function shortModelLabel(model: string): string {
  return model ? modelPathParts(model).leaf : tr("默认", "Default");
}

export function agentConfigSummary(settings: Settings, agent: AgentKind): string {
  const def = settings.defaults[agent];
  const model = shortModelLabel(def?.model ?? "");
  return def?.thinking ? model + " · " + effortLabel(def.thinking) : model;
}

export function entrySummary(settings: Settings, entry: CommentEntryAgent): string {
  if (entry === "personal") return tr("仅保存评论", "Save only");
  const agent = resolveEntryAgent(entry === "inherit" ? "inherit" : entry, settings.agent);
  return AGENT_DISPLAY[agent] + " · " + agentConfigSummary(settings, agent);
}

/** Persist an active picker choice. Empty model/thinking is a real CLI-default pick. */
export function rememberHarnessChoice(settings: Settings, choice: RuntimeChoice): void {
  settings.agent = choice.agent;
  settings.defaults[choice.agent] = { model: choice.model, thinking: choice.thinking };
  syncSettingMirrors(settings);
}

/**
 * Old installs may have no data.json. Seed missing harness memory from the last
 * saved conversation, without letting blank defaults overwrite a real history pick.
 */
export function seedPreferencesFromHistory(
  settings: Settings,
  history?: { runtimeChoice?: RuntimeChoice; runtimeChoices?: RuntimeDefaults; runtimeAgent?: AgentKind; messages?: unknown[] }
): boolean {
  if (!history) return false;
  let changed = false;
  const remember = (agent: AgentKind, model: string, thinking: string, overwrite = false) => {
    if (!overwrite && !model && !thinking) return;
    const current = settings.defaults[agent];
    if (!overwrite && current && (current.model || current.thinking)) return;
    if (current?.model === model && current?.thinking === thinking) return;
    settings.defaults[agent] = { model, thinking };
    changed = true;
  };
  if (history.runtimeChoices) {
    for (const agent of AGENT_ORDER) {
      const entry = history.runtimeChoices[agent];
      if (entry) remember(agent, entry.model, entry.thinking);
    }
  }
  const latest = history.runtimeChoice;
  if (latest) {
    const stale = history.runtimeChoices?.[latest.agent];
    const latestEmpty = !latest.model && !latest.thinking;
    const staleReal = !!(stale && (stale.model || stale.thinking));
    // Blank new sessions must not wipe a real per-engine history pick.
    if (!(latestEmpty && staleReal)) remember(latest.agent, latest.model, latest.thinking, true);
    if (settings.enabled[latest.agent] !== false && settings.agent !== latest.agent && (!latestEmpty || !staleReal)) {
      settings.agent = latest.agent;
      changed = true;
    }
  }
  if (changed) syncSettingMirrors(settings);
  return changed;
}

/** Keep top-level model/thinking mirrors and commentToAgent aligned after mutations. */
export function syncSettingMirrors(settings: Settings): void {
  const def = settings.defaults[settings.agent];
  settings.model = def?.model ?? "";
  settings.thinking = def?.thinking ?? "";
  settings.commentToAgent = settings.entryAgents.comment !== "personal";
}

export function normalizeSettings(data: unknown): Settings {
  if (!data || typeof data !== "object") return structuredClone(DEFAULT_SETTINGS);
  const raw = data as Partial<Settings> & { defaults?: RuntimeDefaults };
  const enabled: Record<AgentKind, boolean> = {
    pi: raw.enabled?.pi !== false,
    claude: raw.enabled?.claude !== false,
    codex: raw.enabled?.codex !== false,
    agy: raw.enabled?.agy !== false,
    opencode: raw.enabled?.opencode !== false
  };
  let agent: AgentKind = isAgentKind(raw.agent) ? raw.agent : "pi";
  const legacyAgent = agent;
  // Newly installed engines must not take over an older all-disabled setup.
  const allLegacyOff = !enabled.pi && !enabled.claude && !enabled.codex &&
    raw.enabled?.agy !== true && raw.enabled?.opencode !== true;
  if (allLegacyOff) {
    enabled[agent] = true;
  }
  if (!enabled[agent]) agent = firstEnabled(enabled);

  const defaults: RuntimeDefaults = {};
  for (const kind of AGENT_ORDER) {
    const entry = raw.defaults?.[kind];
    if (entry && typeof entry.model === "string" && typeof entry.thinking === "string") {
      defaults[kind] = { model: entry.model, thinking: entry.thinking };
    }
  }
  const legacyModel = typeof raw.model === "string" ? raw.model : "";
  const legacyThinking = typeof raw.thinking === "string" ? raw.thinking : "";
  if (!defaults[legacyAgent] && (legacyModel || legacyThinking)) {
    defaults[legacyAgent] = { model: legacyModel, thinking: legacyThinking };
  }

  function parseEntry(value: unknown): EntryAgent {
    if (isAgentKind(value)) {
      return enabled[value] ? value : "inherit";
    }
    return "inherit";
  }
  function parseCommentEntry(value: unknown): CommentEntryAgent {
    return value === "personal" ? "personal" : parseEntry(value);
  }

  let comment: CommentEntryAgent;
  if (raw.entryAgents && typeof raw.entryAgents === "object" && "comment" in raw.entryAgents) {
    comment = parseCommentEntry(raw.entryAgents.comment);
  } else if (raw.commentToAgent === false) {
    comment = "personal";
  } else {
    comment = "inherit";
  }

  const settings: Settings = {
    claudePath: typeof raw.claudePath === "string" ? raw.claudePath : "",
    codexPath: typeof raw.codexPath === "string" ? raw.codexPath : "",
    opencodePath: typeof raw.opencodePath === "string" ? raw.opencodePath : "",
    agyPath: typeof raw.agyPath === "string" ? raw.agyPath : "",
    piPath: typeof raw.piPath === "string" ? raw.piPath : "",
    agent,
    enabled,
    entryAgents: {
      chat: parseEntry(raw.entryAgents?.chat),
      comment,
      slash: parseEntry(raw.entryAgents?.slash)
    },
    defaults,
    commentToAgent: comment !== "personal",
    model: defaults[agent]?.model ?? legacyModel,
    thinking: defaults[agent]?.thinking ?? legacyThinking,
    defaultShape: isDefaultShape(raw.defaultShape) ? raw.defaultShape
      : data == null ? DEFAULT_SETTINGS.defaultShape : "expanded",
    lastShape: isShapePref((raw as { lastShape?: unknown }).lastShape)
      ? (raw as { lastShape: ShapePref }).lastShape
      : isDefaultShape(raw.defaultShape) && raw.defaultShape !== "remember" ? raw.defaultShape
      : data == null ? DEFAULT_SETTINGS.lastShape : "expanded",
    showAuthors: raw.showAuthors !== false,
    floatingThreshold: typeof raw.floatingThreshold === "number" && Number.isFinite(raw.floatingThreshold)
      ? Math.max(640, Math.min(1600, raw.floatingThreshold))
      : DEFAULT_SETTINGS.floatingThreshold
  };
  syncSettingMirrors(settings);
  return settings;
}
