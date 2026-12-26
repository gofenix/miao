import { tr } from "../i18n";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
export class OwnedProcess {
  readonly child: ChildProcess;
  private stopped = false;
  constructor(binary: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv, pipeInput = false) {
    const windows = process.platform === "win32";
    // npm's Windows launcher is a batch file. Invoke its Node entry point directly
    // so a prompt is never interpreted by cmd.exe.
    if (windows && /\.cmd$/i.test(binary)) {
      const shim = readFileSync(binary, "utf8");
      const entry = /"%dp0%[\\/]([^"\r\n]+)"\s+%\*/i.exec(shim)?.[1];
      if (!entry) throw new Error(tr("无法启动这个命令行工具。请改用可执行文件，或安装对应的 Node.js 启动脚本。", "Could not start the CLI. Choose an executable or install the corresponding Node.js launcher."));
      args = [path.resolve(path.dirname(binary), entry), ...args];
      const node = path.join(path.dirname(binary), "node.exe");
      binary = existsSync(node) ? node : "node.exe";
    }
    this.child = spawn(binary, args, { cwd, env, stdio: [pipeInput ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true, detached: !windows });
  }
  stop(): void {
    const pid = this.child.pid;
    if (this.stopped || pid == null) return;
    this.stopped = true;
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.on("error", () => { this.child.kill(); });
      killer.unref();
    } else {
      try { process.kill(-pid, "SIGTERM"); } catch { return; }
      const escalation = setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch { /* group exited */ } }, 1200);
      escalation.unref?.();
    }
  }
}
