import { NDJSONBuffer } from "./ndjsonBuffer";
import { OwnedProcess } from "./ownedProcess";
import { parsePiEvent } from "./piProtocol";
import type { RuntimeConnection, RuntimeObserver, RuntimeRequest } from "./types";
export function piArguments(request: RuntimeRequest): string[] {
  const args = ["-p", "--mode", "json"];
  if (request.restrictTools) args.push("--tools", "read,edit,write,grep,find,ls", "--no-mcp");
  if (request.sessionDir) args.push("--session-dir", request.sessionDir);
  if (request.sessionId) args.push("--session", request.sessionId);
  if (request.model?.trim()) args.push("--model", request.model.trim());
  if (request.thinking?.trim()) args.push("--thinking", request.thinking.trim());
  if (request.instructions?.trim()) args.push("--append-system-prompt", request.instructions);
  for (const image of request.images ?? []) args.push("@" + image);
  // Pi parses any positional argument starting with "@" as a file attachment, even after "--".
  const prompt = request.prompt.startsWith("@") ? " " + request.prompt : request.prompt;
  return [...args, "--", prompt];
}
export class PiAdapter implements RuntimeConnection {
  readonly kind = "pi" as const;
  readonly acceptsSteering = false;
  private active = new Set<() => void>();
  constructor(private readonly idleMs = 180_000) {}
  stopAll(): void { for (const stop of [...this.active]) stop(); }
  run(request: RuntimeRequest, observer: RuntimeObserver): Promise<void> {
    return new Promise((resolve, reject) => {
      if (request.signal?.aborted) { reject(new DOMException("已停止", "AbortError")); return; }
      const owned = new OwnedProcess(request.binary, piArguments(request), request.cwd, request.env);
      let settled = false;
      let complete = false;
      let stderr = "";
      let timer: ReturnType<typeof setTimeout>;
      const finish = (failure?: unknown, stop = true) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", cancel);
        this.active.delete(cancel);
        if (stop) owned.stop();
        if (failure) reject(failure); else resolve();
      };
      const cancel = () => finish(new DOMException("已停止", "AbortError"));
      const touch = () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(new Error("Pi 已超过 " + this.idleMs / 1000 + " 秒未返回事件。")), this.idleMs);
      };
      const buffer = new NDJSONBuffer(frame => {
        if (settled) return;
        for (const event of parsePiEvent(frame)) {
          if (event.type === "session") observer.session(event.id);
          else if (event.type === "error") { finish(new Error(event.message)); return; }
          else if (event.type === "completed") complete = true;
          else observer.event(event);
        }
      });
      this.active.add(cancel);
      request.signal?.addEventListener("abort", cancel, { once: true });
      touch();
      owned.child.stdout?.on("data", (chunk: Buffer) => {
        if (settled) return;
        touch();
        try { buffer.push(chunk); } catch (error) { finish(error); }
      });
      owned.child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-1400); });
      owned.child.on("error", error => finish(error));
      // Reap process-group descendants that still hold the stdio pipes open.
      if (process.platform !== "win32") owned.child.on("exit", () => owned.stop());
      owned.child.on("close", (code, signal) => {
        if (settled) return;
        try { buffer.flush(); } catch (error) { finish(error); }
        if (settled) return;
        if (code === 0 && complete) { observer.event({ type: "completed" }); finish(undefined, false); }
        else finish(new Error("Pi 退出（" + (code ?? signal ?? "未知") + "），未完成回复。" + (stderr.trim() ? "\n" + stderr.trim() : "")));
      });
    });
  }
}
