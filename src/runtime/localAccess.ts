import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Serial } from "../core/storage";
import { AGENT_ORDER, type AgentKind } from "./runtimeSelection";

export type AccessByAgent = Record<AgentKind, boolean>;

function permissions(value: unknown): AccessByAgent {
  // A legacy boolean applies to all engines. Invalid stored values fail closed.
  const entries = value && typeof value === "object" ? value as Partial<AccessByAgent> : undefined;
  return Object.fromEntries(AGENT_ORDER.map(agent => [agent, value === true || entries?.[agent] === true])) as AccessByAgent;
}

// Never derive a grant from the synced vault or plugin data.json.
export function localAccess(vault: string, home = homedir()) {
  const directory = path.join(home, ".config", "miao", "permissions");
  const key = createHash("sha256").update(path.resolve(vault)).digest("hex");
  const file = path.join(directory, key + ".json");
  const writes = new Serial();
  async function read(): Promise<AccessByAgent> {
    try { return permissions(JSON.parse(await readFile(file, "utf8")).fullAccess); }
    catch (error) {
      // The old global switch also removed this file when switched off.
      return permissions((error as NodeJS.ErrnoException).code === "ENOENT");
    }
  }
  return {
    read,
    set(agent: AgentKind, enabled: boolean): Promise<AccessByAgent> {
      return writes.run(async () => {
        const fullAccess = await read();
        fullAccess[agent] = enabled;
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const temp = file + "." + randomUUID();
        try {
          await writeFile(temp, JSON.stringify({ fullAccess }), { mode: 0o600, flag: "wx" });
          await rename(temp, file);
        } finally {
          await rm(temp, { force: true });
        }
        return fullAccess;
      });
    }
  };
}
