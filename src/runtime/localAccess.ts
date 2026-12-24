import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Serial } from "../core/storage";
import { AGENT_ORDER, type AgentKind } from "./runtimeSelection";

/** Vault-level grant stored outside the synced plugin folder. */
export type LocalGrant = { fullAccess: boolean };

function asGrant(value: unknown): boolean {
  if (value === true) return true;
  if (value === false) return false;
  // Legacy per-agent object: stay on unless any recorded engine was opted out.
  if (value && typeof value === "object") {
    const entries = value as Partial<Record<AgentKind, unknown>>;
    return AGENT_ORDER.every(agent => entries[agent] !== false);
  }
  // Unreadable or invalid stored values fail closed.
  return false;
}

// Never derive a grant from the synced vault or plugin data.json.
export function localAccess(vault: string, home = homedir()) {
  const directory = path.join(home, ".config", "miao", "permissions");
  const key = createHash("sha256").update(path.resolve(vault)).digest("hex");
  const file = path.join(directory, key + ".json");
  const writes = new Serial();
  async function read(): Promise<LocalGrant> {
    try {
      const raw = JSON.parse(await readFile(file, "utf8")) as { fullAccess?: unknown };
      return { fullAccess: asGrant(raw.fullAccess) };
    } catch (error) {
      // Missing files default on. Corrupt files fail closed.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { fullAccess: true };
      return { fullAccess: false };
    }
  }
  return {
    read,
    set(enabled: boolean): Promise<LocalGrant> {
      return writes.run(async () => {
        const grant: LocalGrant = { fullAccess: enabled };
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const temp = file + "." + randomUUID();
        try {
          // Persist an explicit boolean, including false, so upgrades never flip the grant.
          await writeFile(temp, JSON.stringify(grant), { mode: 0o600, flag: "wx" });
          await rename(temp, file);
        } finally {
          await rm(temp, { force: true });
        }
        return grant;
      });
    }
  };
}
