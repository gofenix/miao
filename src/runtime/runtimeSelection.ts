import { tr } from "../i18n";
import { Observable } from "../core/observable";
import { withoutDocuments } from "../ui/quoteDraft";

export const AGENT_LABELS = { pi: "Pi", claude: "Claude", codex: "Codex", agy: "Agy", opencode: "OpenCode" } as const;
export const AGENT_DISPLAY = { pi: "Pi", claude: "Claude Code", codex: "Codex", agy: "Antigravity", opencode: "OpenCode" } as const;
export type AgentKind = keyof typeof AGENT_LABELS;
export const AGENT_ORDER: AgentKind[] = ["pi", "claude", "codex", "agy", "opencode"];
export function isAgentKind(value: unknown): value is AgentKind {
  return typeof value === "string" && Object.hasOwn(AGENT_LABELS, value);
}
export type RuntimeModel = { id: string; name: string; provider?: string; efforts: string[] };
export type CatalogStatus = "ready" | "missing" | "error";
export type RuntimeCatalogSnapshot = { models: RuntimeModel[]; defaultEfforts: string[]; status?: CatalogStatus };
export type RuntimeChoice = { agent: AgentKind; model: string; thinking: string };
export type RuntimeDefaults = Partial<Record<AgentKind, Pick<RuntimeChoice, "model" | "thinking">>>;
export const PI_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const EMPTY_PI_CATALOG: RuntimeCatalogSnapshot = { models: [], defaultEfforts: PI_EFFORTS };
const EFFORT_LABELS: Record<string, [string, string]> = {
  low: ["低", "Low"], medium: ["中", "Medium"], high: ["高", "High"], xhigh: ["很高", "Extra high"], max: ["极高", "Max"]
};
export function effortLabel(level: string): string {
  return Object.hasOwn(EFFORT_LABELS, level) ? tr(...EFFORT_LABELS[level]!) : level;
}
const EMPTY: RuntimeCatalogSnapshot = { models: [], defaultEfforts: [] };
type CatalogLoader = (refresh: boolean) => Promise<RuntimeCatalogSnapshot>;
/** Raised only for a missing executable, never for a failed version or model probe. */
export class MissingCliError extends Error {}
function missingCli(error: unknown): boolean {
  return error instanceof MissingCliError || (error instanceof Error && "code" in error && error.code === "ENOENT");
}

export type RuntimeScope = { runtimeChoices?: RuntimeDefaults; runtimeChoice?: RuntimeChoice };

export function choiceHasMemory(choice?: Pick<RuntimeChoice, "model" | "thinking">): boolean {
  return !!choice && (choice.model !== "" || choice.thinking !== "");
}

export function sessionHasRememberedChoice(session?: {
  messages?: unknown[];
  runtimeChoice?: RuntimeChoice;
  runtimeChoices?: RuntimeDefaults;
  runtimeAgent?: AgentKind;
}): boolean {
  if (!session) return false;
  if (choiceHasMemory(session.runtimeChoice)) return true;
  if (session.runtimeChoices && AGENT_ORDER.some(agent => choiceHasMemory(session.runtimeChoices?.[agent]))) return true;
  return (session.messages?.length ?? 0) > 0 && !!(session.runtimeChoice || session.runtimeAgent);
}

/** Keep the latest selector in sync with per-engine session memory. */
export function syncScopeChoice(scope: RuntimeScope | undefined, choice?: RuntimeChoice): void {
  if (!scope) return;
  const current = choice ?? scope.runtimeChoice;
  if (!current) return;
  const previous = scope.runtimeChoices?.[current.agent];
  // A blank empty selector must not wipe a real remembered pick during restore/migration.
  if (!choiceHasMemory(current) && choiceHasMemory(previous)) return;
  (scope.runtimeChoices ??= {})[current.agent] = { model: current.model, thinking: current.thinking };
}

export class RuntimeSelection extends Observable {
  private localChoices: RuntimeDefaults = {};
  useScope(scope: RuntimeScope | undefined): void {
    this.localChoices = scope ? scope.runtimeChoices ??= {} : {};
    syncScopeChoice(scope);
  }
  /** Carry picks made before the first send into the newly created conversation. */
  get choices(): RuntimeDefaults { return { ...this.localChoices }; }
  private enabledList: AgentKind[];
  readonly loading: Set<AgentKind>;
  private readonly catalogs: Map<AgentKind, RuntimeCatalogSnapshot>;
  private readonly requests: Map<AgentKind, symbol>;
  private choice: RuntimeChoice;
  private parent?: RuntimeSelection;
  /** When false (forks), agent switches do not write shared settings defaults. */
  private readonly persistDefaults: boolean;
  private readonly persistUser?: (choice: RuntimeChoice) => void;
  private readonly onCatalogLoaded?: (agent: AgentKind, catalog: RuntimeCatalogSnapshot) => void;
  private readonly onCatalogInvalidated?: (agent?: AgentKind) => void;
  constructor(
    private readonly loaders: Partial<Record<AgentKind, CatalogLoader>>,
    choice: RuntimeChoice,
    private readonly save: (choice: RuntimeChoice) => void,
    private readonly defaults: RuntimeDefaults = {},
    options?: {
      enabled?: AgentKind[];
      persistDefaults?: boolean;
      persistUser?: (choice: RuntimeChoice) => void;
      parent?: RuntimeSelection;
      initialCatalogs?: Partial<Record<AgentKind, RuntimeCatalogSnapshot>>;
      onCatalogLoaded?: (agent: AgentKind, catalog: RuntimeCatalogSnapshot) => void;
      onCatalogInvalidated?: (agent?: AgentKind) => void;
      catalogs?: Map<AgentKind, RuntimeCatalogSnapshot>;
      loading?: Set<AgentKind>;
      requests?: Map<AgentKind, symbol>;
    }
  ) {
    super();
    this.persistDefaults = options?.persistDefaults !== false;
    this.persistUser = options?.persistUser;
    this.parent = options?.parent;
    this.loading = options?.loading ?? new Set();
    this.catalogs = options?.catalogs ?? new Map();
    this.onCatalogLoaded = options?.onCatalogLoaded;
    this.onCatalogInvalidated = options?.onCatalogInvalidated;
    if (!options?.catalogs && options?.initialCatalogs) {
      for (const agent of AGENT_ORDER) {
        const catalog = options.initialCatalogs[agent];
        if (catalog?.models.length) this.catalogs.set(agent, { ...catalog, status: "ready" });
      }
    }
    this.requests = options?.requests ?? new Map();
    const available = (Object.keys(loaders) as AgentKind[]).filter(agent => !!loaders[agent]);
    this.enabledList = (options?.enabled ?? available).filter(agent => available.includes(agent));
    if (!this.enabledList.length && available[0]) this.enabledList = [available[0]];
    this.choice = this.enabledList.includes(choice.agent)
      ? { agent: choice.agent, model: choice.model, thinking: choice.thinking }
      : { agent: this.enabledList[0] ?? "pi", model: "", thinking: "", ...this.defaults[this.enabledList[0] ?? "pi"] };
  }
  get agents(): AgentKind[] {
    return this.parent ? this.parent.agents : [...this.enabledList];
  }
  setEnabledAgents(agents: AgentKind[]): void {
    if (this.parent) {
      this.parent.setEnabledAgents(agents);
      return;
    }
    const available = (Object.keys(this.loaders) as AgentKind[]).filter(agent => !!this.loaders[agent]);
    const next = agents.filter(agent => available.includes(agent));
    this.enabledList = next.length ? next : available[0] ? [available[0]] : [];
    if (!this.enabledList.includes(this.choice.agent)) {
      const fallback = this.enabledList[0];
      if (fallback) this.choice = { agent: fallback, model: "", thinking: "", ...this.defaults[fallback] };
      this.save(this.value);
    }
    this.publish();
  }
  fork(choice: RuntimeChoice, save: (choice: RuntimeChoice) => void = () => {}): RuntimeSelection {
    const root = this.root();
    return new RuntimeSelection(this.loaders, choice, save, this.defaults, {
      enabled: root.agents,
      persistDefaults: false,
      persistUser: root.persistUser,
      parent: root,
      catalogs: root.catalogs,
      loading: root.loading,
      requests: root.requests
    });
  }
  private root(): RuntimeSelection {
    return this.parent?.root() ?? this;
  }
  // A warm-up on the root can finish while a fork's picker is open.
  // Keep these notifications separate from session choice persistence.
  readonly pickerChanges = {
    subscribe: (refresh: () => void) => {
      const local = this.subscribe(refresh);
      const shared = this.parent?.subscribe(refresh);
      return () => { local(); shared?.(); };
    }
  };
  get value(): RuntimeChoice { return { ...this.choice }; }
  choiceFor(agent: AgentKind): RuntimeChoice {
    if (agent === this.choice.agent) return this.value;
    const remembered = this.localChoices[agent];
    if (remembered) return { agent, ...remembered };
    const rememberedDefault = this.root().defaults[agent];
    return { agent, model: rememberedDefault?.model ?? "", thinking: rememberedDefault?.thinking ?? "" };
  }
  catalog(agent = this.choice.agent): RuntimeCatalogSnapshot {
    return this.catalogs.get(agent) ?? (agent === "pi" ? EMPTY_PI_CATALOG : EMPTY);
  }
  catalogStatus(agent = this.choice.agent): CatalogStatus {
    if (this.loading.has(agent) && !this.catalogs.has(agent)) return "ready";
    const snapshot = this.catalogs.get(agent);
    if (!snapshot) return "ready";
    if (snapshot.status) return snapshot.status;
    return snapshot.models.length ? "ready" : "error";
  }
  hasCatalog(agent = this.choice.agent): boolean {
    return this.catalogs.has(agent);
  }
  invalidate(agent?: AgentKind): void {
    const root = this.root();
    if (agent) {
      root.catalogs.delete(agent);
      root.requests.delete(agent);
      root.loading.delete(agent);
    } else {
      root.catalogs.clear();
      root.requests.clear();
      root.loading.clear();
    }
    root.onCatalogInvalidated?.(agent);
    root.publish();
  }
  efforts(model = this.choice.model): string[] {
    const catalog = this.catalog();
    return catalog.models.find(item => item.id === model)?.efforts ?? catalog.defaultEfforts;
  }
  select(change: Partial<RuntimeChoice>): void {
    if (change.agent && !this.agents.includes(change.agent)) return;
    const switching = change.agent && change.agent !== this.choice.agent;
    const choices = this.persistDefaults ? this.defaults : this.localChoices;
    if (switching) {
      choices[this.choice.agent] = { model: this.choice.model, thinking: this.choice.thinking };
    }
    this.choice = {
      ...(switching
        ? this.choiceFor(change.agent!)
        : this.choice),
      ...change
    };
    if ((switching || change.model !== undefined) && this.catalogs.has(this.choice.agent) && !this.efforts().includes(this.choice.thinking)) {
      this.choice.thinking = "";
    }
    choices[this.choice.agent] = { model: this.choice.model, thinking: this.choice.thinking };
    this.save(this.value);
    this.publish();
    if (switching && !this.catalogs.has(this.choice.agent)) void this.load();
  }
  /** Apply a stored/session choice without writing the current scope or persisting. */
  restore(choice: RuntimeChoice, loadCatalog = true): void {
    if (!this.agents.includes(choice.agent)) return;
    this.choice = { agent: choice.agent, model: choice.model, thinking: choice.thinking };
    this.publish();
    if (loadCatalog && !this.catalogs.has(this.choice.agent)) void this.load();
  }
  /** Keep root memory aligned with saved harness defaults without treating it as a user pick. */
  adopt(choice: RuntimeChoice): void {
    const root = this.root();
    root.defaults[choice.agent] = { model: choice.model, thinking: choice.thinking };
    root.choice = { agent: choice.agent, model: choice.model, thinking: choice.thinking };
    root.publish();
  }
  /** User-driven picker change. Programmatic restore/fallback still uses select(). */
  pick(change: Partial<RuntimeChoice>): void {
    this.select(change);
    this.root().persistUser?.(this.value);
  }
  /** Update engine defaults without changing the active choice (settings page). */
  setDefault(agent: AgentKind, patch: Partial<Pick<RuntimeChoice, "model" | "thinking">>): void {
    const current = this.root().defaults[agent] ?? { model: "", thinking: "" };
    const next = { model: patch.model ?? current.model, thinking: patch.thinking ?? current.thinking };
    if (this.catalogs.has(agent) && next.model) {
      const efforts = this.catalog(agent).models.find(item => item.id === next.model)?.efforts ?? this.catalog(agent).defaultEfforts;
      if (next.thinking && !efforts.includes(next.thinking)) next.thinking = "";
    }
    this.root().defaults[agent] = next;
    if (this.root().choice.agent === agent) {
      this.root().choice = { ...this.root().choice, ...next };
      this.root().save(this.root().value);
    }
    this.root().publish();
  }
  async load(refresh = false, agent = this.choice.agent): Promise<void> {
    const loader = this.loaders[agent];
    if (!loader || (!refresh && this.loading.has(agent))) return;
    const previous = this.catalogs.get(agent);
    const token = Symbol();
    this.requests.set(agent, token);
    this.loading.add(agent);
    this.publish();
    this.parent?.publish();
    try {
      let catalog: RuntimeCatalogSnapshot;
      try {
        catalog = await loader(refresh);
        if (!catalog.status) catalog = { ...catalog, status: catalog.models.length ? "ready" : "error" };
      } catch (error) {
        catalog = { ...(agent === "pi" ? EMPTY_PI_CATALOG : EMPTY), status: missingCli(error) ? "missing" : "error" };
      }
      if (this.requests.get(agent) !== token) return;
      if (catalog.models.length) {
        const ready = { ...catalog, status: "ready" as const };
        this.catalogs.set(agent, ready);
        this.root().onCatalogLoaded?.(agent, ready);
      } else if (catalog.status === "missing") {
        this.catalogs.set(agent, catalog);
        this.root().onCatalogInvalidated?.(agent);
      } else if (!previous?.models.length) {
        this.catalogs.set(agent, catalog);
      }
      const active = this.catalog(agent);
      const model = active.models.find(item => item.id === this.choice.model);
      const supported = this.choice.model ? model?.efforts : active.defaultEfforts;
      if (agent === this.choice.agent && supported && this.choice.thinking && !supported.includes(this.choice.thinking)) {
        this.restore({ ...this.choice, thinking: "" });
      }
    } finally {
      if (this.requests.get(agent) === token) {
        this.requests.delete(agent);
        this.loading.delete(agent);
        this.publish();
        this.parent?.publish();
      }
    }
  }
}

// Syntax only. Shared by completion and routing so literal examples never
// select a recipient. Ordinary drafts without @ avoid scanning Markdown.
export function mentionText(text: string): string {
  if (!text.includes("@")) return "";
  const withoutBlocks = withoutDocuments(text).replace(/\[\[[^\[\]\n]*\]\]/g, " ").replace(/^ {0,3}>.*$/gm, " ")
    .replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)/g, " ");
  return withoutBlocks
    .replace(/(`{1,2})[^`\n]*(?:\1|$)|\\@/gm, " ")
    .replace(/「[^」\n]*(?:」|$)|『[^』\n]*(?:』|$)|“[^”\n]*(?:”|$)|‘[^’\n]*(?:’|$)|"[^"\n]*(?:"|$)|(?:^|\s)'[^'\n]*(?:'|$)/gm, " ");
}

export function mentionedAgent(text: string, agents: AgentKind[]): AgentKind | undefined {
  for (const match of mentionText(text).matchAll(/(?:^|[^a-zA-Z0-9._%+-@])@([\p{L}\p{N}_]+)/giu)) {
    const name = match[1]?.toLowerCase();
    const agent = name === "cc" ? "claude" : name === "antigravity" ? "agy" : name as AgentKind;
    if (agents.includes(agent)) return agent;
  }
}

/** Resolve an @Agent token against the full engine list (including disabled). */
export function mentionedAnyAgent(text: string, agents: readonly AgentKind[] = AGENT_ORDER): AgentKind | undefined {
  return mentionedAgent(text, [...agents]);
}
