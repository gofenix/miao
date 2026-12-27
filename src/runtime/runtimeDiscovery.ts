import { tr } from "../i18n";
import os from "node:os";
import path from "node:path";
import { access, readdir, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { OwnedProcess } from "./ownedProcess";
import { AGENT_DISPLAY, MissingCliError } from "./runtimeSelection";

const COMMAND_LABEL: Record<string, string> = {
  pi: AGENT_DISPLAY.pi, claude: AGENT_DISPLAY.claude, codex: AGENT_DISPLAY.codex,
  agy: AGENT_DISPLAY.agy, opencode: AGENT_DISPLAY.opencode, node: "Node.js"
};
function partnerLabel(command: string): string {
  return COMMAND_LABEL[command] ?? command;
}

export type FoundRuntime = { binary: string; version: string; env: NodeJS.ProcessEnv };
type DiscoveryOptions = { ttlMs?: number; command?: "pi" | "codex" | "claude" | "agy" | "opencode" | "node"; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string; now?: () => number;
  executable?: (file: string) => Promise<boolean>; version?: (file: string, env: NodeJS.ProcessEnv) => Promise<string>;
  directories?: (root: string) => Promise<string[]> };
async function executable(file: string): Promise<boolean> {
  try { await access(file, process.platform === "win32" ? constants.F_OK : constants.X_OK); return (await stat(file)).isFile(); }
  catch { return false; }
}
async function directories(root: string): Promise<string[]> {
  try { return (await readdir(root, { withFileTypes: true })).filter(item => item.isDirectory()).map(item => item.name); }
  catch { return []; }
}
function version(file: string, env: NodeJS.ProcessEnv, probes: Set<() => void>): Promise<string> {
  return new Promise((resolve, reject) => {
    const owned = new OwnedProcess(file, ["--version"], os.homedir(), env);
    let stdout = "";
    const finish = (failure?: Error) => {
      clearTimeout(timer);
      probes.delete(cancel);
      if (failure) { owned.stop(); reject(failure); } else resolve(stdout.trim());
    };
    const cancel = () => finish(new DOMException(tr("已停止", "Stopped"), "AbortError"));
    const timer = setTimeout(() => finish(new Error(path.basename(file) + tr(" 启动后没有及时回应，请稍后重试。", " timed out on startup. Try again later."))), 4000);
    probes.add(cancel);
    owned.child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout = (stdout + chunk).slice(0, 1024); });
    owned.child.on("error", error => finish(error));
    owned.child.on("close", code => {
      const name = path.basename(file);
      finish(code === 0 && stdout.trim() ? undefined : new Error(tr(
        `${name} 没能正常启动（退出码 ${code ?? "未知"}）。`,
        `${name} failed to start (exit code ${code ?? "unknown"}).`
      )));
    });
  });
}
export class RuntimeDiscovery {
  private closed = false;
  private readonly probes = new Set<() => void>();
  private cache?: { override: string; expires: number; result: Promise<FoundRuntime> };
  constructor(private readonly options: DiscoveryOptions = {}) {}
  dispose(): void {
    this.closed = true;
    for (const stop of [...this.probes]) stop();
  }
  /** Drop cached detect result without spawning a process. */
  invalidate(override?: string): void {
    if (override === undefined || this.cache?.override === override.trim()) this.cache = undefined;
  }
  detect(override = "", refresh = false): Promise<FoundRuntime> {
    if (this.closed) return Promise.reject(new DOMException(tr("已停止", "Stopped"), "AbortError"));
    override = override.trim();
    const now = (this.options.now ?? Date.now)();
    if (!refresh && this.cache?.override === override && this.cache.expires > now) return this.cache.result;
    const result = this.search(override);
    const ttl = this.options.ttlMs ?? 15_000;
    const entry = this.cache = { override, expires: now + ttl, result };
    result.catch(() => { entry.expires = now + Math.min(ttl, 15_000); });
    return result;
  }
  private async search(override: string): Promise<FoundRuntime> {
    const { command = "pi", platform = process.platform, env = process.env, home = os.homedir() } = this.options;
    const windows = platform === "win32";
    const paths = windows ? path.win32 : path.posix;
    const pathKey = Object.keys(env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
    const dirs = (env[pathKey] ?? "").split(paths.delimiter).map(dir => dir.replace(/^"|"$/g, "")).filter(dir => paths.isAbsolute(dir));
    const versions = this.options.directories ?? directories;
    const addVersions = async (roots: Map<string, string[]>) => {
      const groups = await Promise.all([...roots].map(async ([root, suffix]) =>
        (await versions(root)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
          .map(entry => paths.join(root, entry, ...suffix))));
      for (const group of groups) dirs.push(...group);
    };
    if (windows) {
      dirs.push(paths.join(env.APPDATA || paths.join(home, "AppData", "Roaming"), "npm"));
      if (env.LOCALAPPDATA) dirs.push(paths.join(env.LOCALAPPDATA, "Volta", "bin"));
      const roots = new Map<string, string[]>();
      if (env.NVM_HOME) roots.set(env.NVM_HOME, []);
      const fnm = env.FNM_DIR ? paths.join(env.FNM_DIR, "node-versions") : env.APPDATA ? paths.join(env.APPDATA, "fnm", "node-versions") : undefined;
      if (fnm) roots.set(fnm, ["installation"]);
      await addVersions(roots);
    } else {
      dirs.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin",
        ...[".local/bin", ".npm-global/bin", ".bun/bin", ".volta/bin", ".local/share/mise/shims", ".asdf/shims"].map(dir => paths.join(home, dir)));
      if (command === "opencode") dirs.push(paths.join(home, ".opencode", "bin"));
      const roots = new Map<string, string[]>([
        [paths.join(env.NVM_DIR ?? paths.join(home, ".nvm"), "versions/node"), ["bin"]],
        [paths.join(home, ".local/share/fnm/node-versions"), ["installation", "bin"]],
        [paths.join(home, ".fnm/node-versions"), ["installation", "bin"]],
        [paths.join(home, "Library/Application Support/fnm/node-versions"), ["installation", "bin"]]
      ]);
      if (env.FNM_DIR) roots.set(paths.join(env.FNM_DIR, "node-versions"), ["installation", "bin"]);
      await addVersions(roots);
    }
    if (override && !paths.isAbsolute(override)) throw new Error(tr("请填写 CLI 的绝对路径。", "Enter the absolute path to the CLI."));
    const unique = [...new Set(dirs)];
    const candidates = override ? [override] : unique.flatMap(dir => (windows ? [command + ".exe", command + ".cmd"] : [command]).map(name => paths.join(dir, name)));
    let failure: unknown;
    for (const binary of candidates) {
      if (!(await (this.options.executable ?? executable)(binary))) continue;
      if (this.closed) throw new DOMException(tr("已停止", "Stopped"), "AbortError");
      const launchEnv = { ...env, [pathKey]: [...new Set([paths.dirname(binary), ...unique])].join(paths.delimiter) };
      try { return { binary, version: await (this.options.version?.(binary, launchEnv) ?? version(binary, launchEnv, this.probes)), env: launchEnv }; }
      catch (error) { failure = error; }
    }
    const label = partnerLabel(command);
    if (failure) throw failure;
    if (override) throw new Error(tr(
      `指定路径的 ${label} 不存在或无法运行，请检查路径。`,
      `Could not find or run ${label} at the specified path. Check the path.`
    ));
    throw new MissingCliError(tr(`未安装 ${label}。`, `${label} is not installed.`));
  }
}
