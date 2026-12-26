import { tr } from "../i18n";
import { isAgyModel } from "./agyModel";
import os from "node:os";
import { OwnedProcess } from "./ownedProcess";
import { EMPTY_PI_CATALOG, PI_EFFORTS, type RuntimeCatalogSnapshot, type RuntimeModel } from "./runtimeSelection";
export type { AgentKind, RuntimeCatalogSnapshot, RuntimeModel } from "./runtimeSelection";

export function parsePiModelList(text: string): RuntimeModel[] {
  const lines = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split(/\r?\n/);
  for (const [i, header] of lines.entries()) {
    const columns = [...header.toLowerCase().matchAll(/\S+/g)];
    const column = (key: string) => columns.find(item => item[0] === key)?.index ?? -1;
    const provider = column("provider"), model = column("model"), context = column("context"), thinking = column("thinking");
    if (provider < 0 || !(provider < model && model < context && context < thinking)) continue;
    const contextEnd = columns.find(item => item.index > context)?.index;
    const next = columns.find(item => item.index > thinking)?.index;
    const rows = lines.slice(i + 1).flatMap(line => {
      const p = line.slice(provider, model).trim(), id = line.slice(model, context).trim();
      const ctx = line.slice(context, contextEnd).trim();
      const capability = line.slice(thinking, next).trim().toLowerCase();
      return p && id && ctx && capability ? [{ provider: p, id, thinking: capability.startsWith("yes") }] : [];
    });
    const providers = new Map<string, Set<string>>();
    for (const row of rows) {
      if (!providers.has(row.id)) providers.set(row.id, new Set());
      providers.get(row.id)!.add(row.provider);
    }
    const seen = new Set<string>();
    return rows.flatMap(row => {
      // Keep provider qualification when another provider advertised the same ID.
      if (isAgyModel(row.id, row.provider)) return [];
      const ambiguous = providers.get(row.id)!.size > 1;
      const id = ambiguous ? row.provider + "/" + row.id : row.id;
      if (seen.has(id)) return [];
      seen.add(id);
      return [{ id, name: ambiguous ? row.id + " · " + row.provider : row.id, provider: row.provider, efforts: row.thinking ? [...PI_EFFORTS] : [] }];
    });
  }
  return [];
}

// agy models is TSV. ACP exposes the model family and its thought levels separately.
export function parseAgyModelList(text: string): RuntimeModel[] {
  const models = new Map<string, RuntimeModel>();
  const levels = ["low", "medium", "high", "xhigh"];
  for (const line of text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split(/\r?\n/)) {
    const [id, name] = line.trim().split("\t");
    if (!id || !name || /\s/.test(id)) continue;
    const level = levels.find(value => id.endsWith("-" + value) && name.toLowerCase().endsWith(" (" + value + ")"));
    const key = level ? id.slice(0, -level.length - 1) : id;
    const model: RuntimeModel = models.get(key) ?? { id: key, name: level ? name.slice(0, -level.length - 3) : name, efforts: [] };
    if (level && !model.efforts.includes(level)) model.efforts.push(level);
    models.set(key, model);
  }
  for (const model of models.values()) model.efforts.sort((a, b) => levels.indexOf(a) - levels.indexOf(b));
  return [...models.values()];
}

function parseOpenCodeRows(rows: unknown[]): RuntimeModel[] {
  const models = new Map<string, RuntimeModel>();
  for (const raw of rows) {
    const row = raw as { enabled?: unknown; type?: unknown; providerID?: unknown; id?: unknown; name?: unknown; variants?: unknown } | null | undefined;
    if (row?.enabled === false || row?.type && row.type !== "chat" ||
        typeof row?.providerID !== "string" || typeof row.id !== "string") continue;
    const id = row.providerID + "/" + row.id;
    if (!/^[\w.-]+\/[^\s/][^\s]*$/.test(id) || isAgyModel(id) || models.has(id)) continue;
    const levels = new Set<string>();
    if (Array.isArray(row.variants)) for (const variant of row.variants) {
      if (typeof variant?.id === "string" && variant.id && variant.id !== "default") levels.add(variant.id);
    }
    const provider = id.slice(0, id.indexOf("/"));
    models.set(id, { id, provider, name: typeof row.name === "string" && row.name ? row.name : id, efforts: [...levels] });
  }
  return [...models.values()].sort((a, b) => Number(b.provider === "opencode") - Number(a.provider === "opencode"));
}

function parseOpenCodeApi(text: string): { models: RuntimeModel[]; empty: boolean } | undefined {
  let rows: unknown;
  try { rows = JSON.parse(text)?.data; } catch { return undefined; }
  if (!Array.isArray(rows)) return undefined;
  return { models: parseOpenCodeRows(rows), empty: rows.length === 0 };
}

// OpenCode 2 exposes configured model aliases and per-model variants. The
// modelID can point to a different upstream ID, so ACP needs providerID/id.
export function parseOpenCodeModels(text: string, plain = false): RuntimeModel[] {
  if (!plain) {
    const rows = JSON.parse(text)?.data;
    return Array.isArray(rows) ? parseOpenCodeRows(rows) : [];
  }
  const models = new Map<string, RuntimeModel>();
  for (const line of text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split(/\r?\n/)) {
    const id = line.trim();
    if (!/^[\w.-]+\/[^\s/][^\s]*$/.test(id) || isAgyModel(id) || models.has(id)) continue;
    const provider = id.slice(0, id.indexOf("/"));
    models.set(id, { id, provider, name: id, efforts: [] });
  }
  return [...models.values()].sort((a, b) => Number(b.provider === "opencode") - Number(a.provider === "opencode"));
}

const TTL = 5 * 60_000;
const MAX_OUTPUT = 4 * 1024 * 1024;
const OPENCODE_WARMUP_DELAYS = [300, 600, 1200];
export class CliRuntimeCatalog {
  private readonly cache = new Map<string, { expires: number; result: Promise<RuntimeCatalogSnapshot> }>();
  private readonly probes = new Map<string, () => void>();
  private closed = false;
  constructor(
    private readonly agent: "pi" | "agy" | "opencode",
    private readonly now = Date.now,
    private readonly retryDelays: readonly number[] = OPENCODE_WARMUP_DELAYS
  ) {}
  private get empty(): RuntimeCatalogSnapshot {
    return this.agent === "pi" ? EMPTY_PI_CATALOG : { models: [], defaultEfforts: [] };
  }
  load(binary: string, options: { env?: NodeJS.ProcessEnv; refresh?: boolean } = {}): Promise<RuntimeCatalogSnapshot> {
    if (this.closed) return Promise.resolve({ ...this.empty, status: "error" });
    const cached = this.cache.get(binary);
    if (!options.refresh && cached && cached.expires > this.now()) return cached.result;
    this.probes.get(binary)?.();
    const probe = async (): Promise<RuntimeCatalogSnapshot> => {
      if (this.agent === "opencode") {
        const current = () => !this.closed && this.cache.get(binary)?.result === result;
        let models: RuntimeModel[] = [];
        for (let attempt = 0; ; attempt++) {
          const parsed = await this.capture(binary, ["api", "model.list"], options.env)
            .then(parseOpenCodeApi, () => undefined);
          if (!parsed) break;
          models = parsed.models;
          if (models.length || !parsed.empty || attempt >= this.retryDelays.length || !current()) break;
          if (!(await this.wait(binary, this.retryDelays[attempt]!)) || !current()) break;
        }
        // Older releases only support "models". Never restart an invalidated probe.
        if (!models.length && current()) {
          models = parseOpenCodeModels(await this.capture(binary, ["models"], options.env), true);
        }
        return { models, defaultEfforts: [] };
      }
      const text = await this.capture(binary, [this.agent === "agy" ? "models" : "--list-models"], options.env);
      if (this.agent === "agy") return { models: parseAgyModelList(text), defaultEfforts: [] };
      const models = parsePiModelList(text);
      // The listing does not identify the CLI default. A mixed catalog cannot confirm its capabilities.
      return { models, defaultEfforts: models.every(model => model.efforts.length > 0) ? [...PI_EFFORTS] : [] };
    };
    const result = probe().then(
      snapshot => ({ ...snapshot, status: snapshot.models.length ? "ready" as const : "error" as const }),
      () => ({ ...this.empty, status: "error" as const })
    );
    this.cache.set(binary, { expires: this.now() + TTL, result });
    return result;
  }
  dispose(): void {
    this.closed = true;
    this.invalidate();
  }
  invalidate(): void {
    for (const stop of this.probes.values()) stop();
    this.cache.clear();
  }
  private wait(binary: string, ms: number): Promise<boolean> {
    return new Promise(resolve => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.probes.get(binary) === cancel) this.probes.delete(binary);
        resolve(ok);
      };
      const cancel = () => done(false);
      const timer = setTimeout(() => done(true), ms);
      this.probes.set(binary, cancel);
    });
  }
  private capture(binary: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
    return new Promise((resolve, reject) => {
      const owned = new OwnedProcess(binary, args, os.homedir(), env);
      const stdout: Buffer[] = [];
      let size = 0, settled = false;
      const finish = (value?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.probes.delete(binary);
        if (value === undefined) { owned.stop(); reject(new Error(tr("无法获取模型列表。", "Could not load the model list."))); }
        else resolve(value);
      };
      const timer = setTimeout(() => finish(), 10_000);
      this.probes.set(binary, finish);
      const receive = (chunk: Buffer, keep: boolean) => {
        if (settled) return;
        size += chunk.byteLength;
        if (size > MAX_OUTPUT) finish();
        else if (keep) stdout.push(chunk);
      };
      owned.child.stdout?.on("data", (chunk: Buffer) => receive(chunk, true));
      owned.child.stderr?.on("data", (chunk: Buffer) => receive(chunk, false));
      owned.child.on("error", () => finish());
      if (process.platform !== "win32") owned.child.on("exit", () => owned.stop());
      owned.child.on("close", code => finish(code === 0 ? Buffer.concat(stdout).toString("utf8") : undefined));
    });
  }
}
