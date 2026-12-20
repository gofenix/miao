import { rejectAgyModel } from "./agyModel";
import { promptWithHandoff } from "../core/handoff";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Stdio, obj, str } from "./stdio";
import { NDJSONBuffer } from "./ndjsonBuffer";
import { OwnedProcess } from "./ownedProcess";
import { parsePiEvent } from "./piProtocol";
import { PiFirstResponseTimeout } from "./types";
import type { RuntimeConnection, RuntimeObserver, RuntimeRequest } from "./types";
function piOptions(request: RuntimeRequest): string[] {
  rejectAgyModel(request.model);
  const args: string[] = [];
  if (request.sessionDir) args.push("--session-dir", request.sessionDir);
  if (request.sessionId) args.push("--session", request.sessionId);
  if (request.model?.trim()) args.push("--model", request.model.trim());
  if (request.thinking?.trim()) args.push("--thinking", request.thinking.trim());
  // Never append plugin system prompts. Optional instructions stay unused by callers.
  if (request.piExtension) args.push("--extension", request.piExtension);
  return args;
}
export function piArguments(request: RuntimeRequest): string[] {
  const args = ["-p", "--mode", "json", ...piOptions(request)];
  for (const image of request.images ?? []) args.push("@" + image);
  // Pi parses any positional argument starting with "@" as a file attachment, even after "--".
  const prompt = promptWithHandoff(request);
  return [...args, "--", prompt.startsWith("@") ? " " + prompt : prompt];
}
export class PiAdapter implements RuntimeConnection {
  readonly kind = "pi" as const;
  readonly acceptsSteering = true;
  private readonly rpc = new Stdio();
  private active = new Set<() => void>();
  constructor(private readonly idleMs = 180_000, private readonly firstResponseMs = 20_000) {}
  stopAll(): void { this.rpc.stopAll(); for (const stop of [...this.active]) stop(); }
  private async runRpc(request: RuntimeRequest, observer: RuntimeObserver): Promise<void> {
    const steering = request.steering!;
    const args = ["--mode", "rpc", ...piOptions(request)];
    const images = await Promise.all((request.images ?? []).map(async file => ({
      type: "image", data: (await readFile(file)).toString("base64"),
      mimeType: "image/" + path.extname(file).slice(1).replace(/^jpg$/, "jpeg")
    })));
    let pending: { resolve: () => void; reject: (e: Error) => void } | undefined;
    let error: string | undefined;
    const timeout = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, timeout.signal]) : timeout.signal;
    let first: ReturnType<typeof setTimeout> | undefined;
    // Time only the initial silent provider wait. Never interrupt a tool or a steered turn.
    const disarm = () => { clearTimeout(first); first = undefined; };
    try {
      await this.rpc.exchange<void>({ ...request, signal }, args, { type: "get_state" }, (frame, { send, done }) => {
        if (frame.type === "response") {
          if (frame.command === "steer") {
            if (frame.success) pending?.resolve();
            else pending?.reject(new Error(str(frame.error) || "Pi 未接受补充说明。"));
            pending = undefined;
            return;
          }
          if (!frame.success) throw new Error(str(frame.error) || "Pi 请求失败。");
          if (frame.command === "get_state") {
            const state = obj(frame.data), model = obj(state.model);
            rejectAgyModel(str(model.id) || str(state.model), str(model.provider) || str(state.provider));
            const id = str(state.sessionId);
            if (id) observer.session(id);
            first = setTimeout(() => timeout.abort(), this.firstResponseMs);
            send({ type: "prompt", message: promptWithHandoff(request), images });
          }
          return;
        }
        if (first && (frame.type === "tool_execution_start" || frame.type === "tool_execution_end" ||
            frame.type === "turn_end" || frame.type === "agent_end" || frame.type === "auto_retry_start" ||
            (frame.type === "message_update" && obj(frame.assistantMessageEvent).type !== "start"))) disarm();
        if (frame.type === "agent_start") steering.send = text => new Promise((resolve, reject) => {
          if (pending) throw new Error("请等待上一条补充说明确认后再发送。");
          if (signal.aborted) throw new Error("本轮回复已结束，请重新发送消息。");
          disarm();
          steering.used = true;
          pending = { resolve, reject };
          send({ type: "steer", message: text });
        });
        if (frame.type === "agent_end") {
          if (error) throw new Error(error);
          done();
          return;
        }
        if (frame.type === "turn_start") error = undefined;
        for (const event of parsePiEvent(frame)) {
          if (event.type === "error") error = event.message;
          else if (event.type !== "session" && event.type !== "completed") observer.event(event);
        }
      }, false, this.idleMs,
      request.sessionId && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(request.sessionId)
        ? `No session found matching '${request.sessionId}'` : undefined);
      observer.event({ type: "completed" });
    } catch (failure) {
      if (timeout.signal.aborted && !request.signal?.aborted)
        throw new PiFirstResponseTimeout("Pi 等待首个响应超时，请稍后重试。");
      throw failure;
    } finally {
      disarm();
      delete steering.send;
      pending?.reject(new Error("Pi 已结束，补充说明未能送达。"));
    }
  }
  run(request: RuntimeRequest, observer: RuntimeObserver): Promise<void> {
    if (request.steering) return this.runRpc(request, observer);
    return new Promise((resolve, reject) => {
      if (request.signal?.aborted) { reject(new DOMException("已停止", "AbortError")); return; }
      const owned = new OwnedProcess(request.binary, piArguments(request), request.cwd, request.env);
      let settled = false;
      let complete = false;
      let nativeId: string | undefined;
      let announced = false;
      let stderr = "";
      // JSON mode prints a session ID before the session file exists. Publish only after a later event.
      const announce = () => {
        if (!announced && nativeId) { announced = true; observer.session(nativeId); }
      };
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
        timer = setTimeout(() => finish(new Error("Pi 已超过 " + this.idleMs / 1000 + " 秒未返回响应。")), this.idleMs);
      };
      const buffer = new NDJSONBuffer(frame => {
        if (settled) return;
        for (const event of parsePiEvent(frame)) {
          if (event.type === "session") nativeId = event.id;
          else if (event.type === "error") { finish(new Error(event.message)); return; }
          else if (event.type === "completed") { announce(); complete = true; }
          else { announce(); observer.event(event); }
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
        else finish(new Error("Pi 意外退出（" + (code ?? signal ?? "未知") + "），未完成回复。" + (stderr.trim() ? "\n" + stderr.trim() : "")));
      });
    });
  }
}
