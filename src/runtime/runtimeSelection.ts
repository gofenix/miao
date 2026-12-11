import { Observable } from "../core/observable";

export const AGENT_LABELS = { pi: "Pi", claude: "Claude", codex: "Codex" } as const;
export type AgentKind = keyof typeof AGENT_LABELS;
export type RuntimeModel = { id: string; name: string; provider?: string; efforts: string[] };
export type RuntimeCatalogSnapshot = { models: RuntimeModel[]; defaultEfforts: string[] };
export type RuntimeChoice = { agent: AgentKind; model: string; thinking: string };
export const PI_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const EMPTY_PI_CATALOG: RuntimeCatalogSnapshot = { models: [], defaultEfforts: PI_EFFORTS };
export const effortLabel = (level: string) => ({ xhigh: "XHigh" }[level] ?? level.charAt(0).toUpperCase() + level.slice(1));
const EMPTY: RuntimeCatalogSnapshot = { models: [], defaultEfforts: [] };
type CatalogLoader = (refresh: boolean) => Promise<RuntimeCatalogSnapshot>;

export class RuntimeSelection extends Observable {
  readonly agents: AgentKind[];
  readonly loading = new Set<AgentKind>();
  private readonly catalogs = new Map<AgentKind, RuntimeCatalogSnapshot>();
  private readonly requests = new Map<AgentKind, symbol>();
  private choice: RuntimeChoice;
  constructor(private readonly loaders: Partial<Record<AgentKind, CatalogLoader>>, choice: RuntimeChoice,
    private readonly save: (choice: RuntimeChoice) => void) {
    super();
    this.agents = (Object.keys(loaders) as AgentKind[]).filter(agent => !!loaders[agent]);
    this.choice = this.agents.includes(choice.agent) ? { ...choice } : { agent: this.agents[0] ?? "pi", model: "", thinking: "" };
  }
  get value(): RuntimeChoice { return { ...this.choice }; }
  catalog(agent = this.choice.agent): RuntimeCatalogSnapshot { return this.catalogs.get(agent) ?? (agent === "pi" ? EMPTY_PI_CATALOG : EMPTY); }
  efforts(model = this.choice.model): string[] {
    const catalog = this.catalog();
    return catalog.models.find(item => item.id === model)?.efforts ?? catalog.defaultEfforts;
  }
  select(change: Partial<RuntimeChoice>): void {
    if (change.agent && !this.agents.includes(change.agent)) return;
    const switching = change.agent && change.agent !== this.choice.agent;
    this.choice = { ...(switching ? { agent: change.agent!, model: "", thinking: "" } : this.choice), ...change };
    if ((switching || change.model !== undefined) && !this.efforts().includes(this.choice.thinking)) this.choice.thinking = "";
    this.save(this.value);
    this.publish();
    if (switching && !this.catalogs.has(this.choice.agent)) void this.load();
  }
  async load(refresh = false, agent = this.choice.agent): Promise<void> {
    const loader = this.loaders[agent];
    if (!loader || (!refresh && this.loading.has(agent))) return;
    const token = Symbol();
    this.requests.set(agent, token);
    this.loading.add(agent);
    this.publish();
    try {
      const catalog = await loader(refresh).catch(() => agent === "pi" ? EMPTY_PI_CATALOG : EMPTY);
      if (this.requests.get(agent) !== token) return;
      this.catalogs.set(agent, catalog);
      const model = catalog.models.find(item => item.id === this.choice.model);
      const supported = this.choice.model ? model?.efforts : catalog.defaultEfforts;
      if (agent === this.choice.agent && supported && this.choice.thinking && !supported.includes(this.choice.thinking)) {
        this.select({ thinking: "" });
      }
    } finally {
      if (this.requests.get(agent) === token) {
        this.requests.delete(agent);
        this.loading.delete(agent);
        this.publish();
      }
    }
  }
}

export function mentionedAgent(text: string, agents: AgentKind[]): AgentKind | undefined {
  for (const match of text.matchAll(/(?:^|[^\p{L}\p{N}_@])@([\p{L}\p{N}_]+)/giu)) {
    const agent = match[1]?.toLowerCase() as AgentKind;
    if (agents.includes(agent)) return agent;
  }
}
