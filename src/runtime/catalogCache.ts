import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Serial } from "../core/storage";
import { isAgentKind, type AgentKind, type RuntimeCatalogSnapshot } from "./runtimeSelection";

export const CATALOG_CACHE_TTL_MS = 30 * 60_000;
export type CachedCatalogEntry = { catalog: RuntimeCatalogSnapshot; updatedAt: number; pathOverride?: string };
export type CatalogCacheFile = { version: 1; agents: Partial<Record<AgentKind, CachedCatalogEntry>> };

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

function valid(entry: CachedCatalogEntry | undefined): entry is CachedCatalogEntry {
  const catalog = entry?.catalog;
  return !!entry && Number.isFinite(entry.updatedAt) &&
    (entry.pathOverride === undefined || typeof entry.pathOverride === "string") &&
    !!catalog && (catalog.status === undefined || catalog.status === "ready") &&
    strings(catalog.defaultEfforts) && Array.isArray(catalog.models) && catalog.models.length > 0 &&
    catalog.models.every(model => model && typeof model.id === "string" && typeof model.name === "string" &&
      (model.provider === undefined || typeof model.provider === "string") && strings(model.efforts));
}

export function localCatalogCache(home = homedir()) {
  const directory = path.join(home, ".config", "miao");
  const file = path.join(directory, "catalog-cache.json");
  const writes = new Serial();

  async function readExisting(): Promise<CatalogCacheFile["agents"] | undefined> {
    try {
      const raw = JSON.parse(await readFile(file, "utf8")) as CatalogCacheFile;
      if (raw.version !== 1) return {};
      const agents: CatalogCacheFile["agents"] = {};
      for (const [agent, entry] of Object.entries(raw.agents)) {
        if (!isAgentKind(agent) || !valid(entry)) continue;
        agents[agent] = { ...entry, catalog: { ...entry.catalog, status: "ready" } };
      }
      return agents;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : {};
    }
  }

  async function read(): Promise<CatalogCacheFile["agents"]> {
    return await readExisting() ?? {};
  }

  async function persist(agents: CatalogCacheFile["agents"]): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temp = file + "." + randomUUID();
    try {
      await writeFile(temp, JSON.stringify({ version: 1, agents }), { mode: 0o600, flag: "wx" });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  return {
    read,
    async write(agent: AgentKind, catalog: RuntimeCatalogSnapshot, pathOverride = "", updatedAt = Date.now()): Promise<void> {
      if (!catalog.models.length || (catalog.status && catalog.status !== "ready")) return;
      return writes.run(async () => {
        const agents = await read();
        agents[agent] = {
          catalog: { models: catalog.models, defaultEfforts: catalog.defaultEfforts, status: "ready" },
          updatedAt, ...(pathOverride ? { pathOverride } : {})
        };
        await persist(agents);
      });
    },
    remove(agent?: AgentKind): Promise<void> {
      return writes.run(async () => {
        if (!agent) return persist({});
        const agents = await readExisting();
        if (!agents) return;
        delete agents[agent];
        await persist(agents);
      });
    }
  };
}
