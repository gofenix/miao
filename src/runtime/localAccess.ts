import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

// A synced vault (including its plugin data.json) must never grant tool access.
export function localAccess(vault: string, home = homedir()) {
  const directory = path.join(home, ".config", "miao", "permissions");
  const key = createHash("sha256").update(path.resolve(vault)).digest("hex");
  const file = path.join(directory, key + ".json");
  return {
    async enabled(): Promise<boolean> {
      try { return JSON.parse(await readFile(file, "utf8")).fullAccess === true; }
      catch { return false; }
    },
    async set(enabled: boolean) {
      if (!enabled) return rm(file, { force: true });
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(file, JSON.stringify({ fullAccess: true }), { mode: 0o600 });
    }
  };
}
