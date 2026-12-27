import { tr } from "../i18n";
import path from "node:path";
import { RuntimeDiscovery } from "./runtimeDiscovery";

/** True when this process is Obsidian/Electron — process.execPath is the app, not node. */
export function isElectronRuntime(): boolean {
  return typeof process.versions?.electron === "string" && process.versions.electron.length > 0;
}

export function looksLikeNodeBinary(file: string): boolean {
  const base = path.basename(file).toLowerCase();
  if (!base || base === "obsidian" || base === "obsidian.exe") return false;
  if (base.includes("electron")) return false;
  return base === "node" || base === "node.exe" || /^node(\.\d+)*$/.test(base);
}

const nodeCommands = new Map<string, { expires: number; result: Promise<string> }>();

export function resetNodeCommandCache(): void { nodeCommands.clear(); }

/**
 * Resolve a real system `node` for MCP/tool spawns.
 * Reuses CLI discovery PATH expansion (GUI lean PATH, nvm/fnm/homebrew).
 * Never falls back to Electron/Obsidian execPath.
 */
export async function resolveNodeCommand(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (!isElectronRuntime() && looksLikeNodeBinary(process.execPath)) return process.execPath;
  const key = env.PATH ?? env.Path ?? "";
  const now = Date.now();
  const cached = nodeCommands.get(key);
  if (cached && cached.expires > now) return cached.result;
  for (const [path, entry] of nodeCommands) if (entry.expires <= now) nodeCommands.delete(path);
  const result = discoverNode(env);
  nodeCommands.set(key, { expires: now + 5 * 60_000, result });
  result.catch(() => { if (nodeCommands.get(key)?.result === result) nodeCommands.delete(key); });
  return result;
}

async function discoverNode(env: NodeJS.ProcessEnv): Promise<string> {
  const discovery = new RuntimeDiscovery({ command: "node" as const, env });
  try {
    const found = await discovery.detect();
    if (!looksLikeNodeBinary(found.binary)) {
      throw new Error(tr("找到的程序不是 Node.js：", "The executable is not Node.js: ") + found.binary);
    }
    return found.binary;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(tr("未找到可用的 Node.js。请安装 Node.js 20 或更高版本后，重启 Obsidian。这一轮暂时用不了协作工具。", "Miao could not find Node.js. Install Node.js 20 or later and restart Obsidian. Collaboration tools are unavailable for this turn.") + (detail ? " " + detail : ""));
  } finally {
    discovery.dispose();
  }
}
