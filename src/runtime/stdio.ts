import { tr } from "../i18n";
import { runtimeFailure } from "../core/types";
import { NDJSONBuffer } from "./ndjsonBuffer";
import { OwnedProcess } from "./ownedProcess";
import type { RuntimeRequest } from "./types";

function partnerName(request: RuntimeRequest): string {
  if (request.partner?.trim()) return request.partner.trim();
  const base = (request.binary || "").split(/[/\\]/).pop() || "";
  return base.replace(/\.(exe|cmd)$/i, "") || tr("搭档", "Agent");
}

export type Frame = Record<string, unknown>;
export const obj = (value: unknown): Frame =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Frame : {};
export const list = (value: unknown): Frame[] => Array.isArray(value) ? value.map(obj) : [];
export const str = (value: unknown): string => typeof value === "string" ? value : "";

// Handshakes and discovery must finish. After dispatch, silence can be a
// long-running tool or a permission prompt; only the user can cancel the turn.
export function responseWatch(request: RuntimeRequest, ms: number, startupTimeout: () => void) {
  let running = false, waiting = false;
  const notify = (value: boolean) => {
    if (waiting === value) return;
    waiting = value;
    request.onWaiting?.(value);
  };
  const idle = () => running ? notify(true) : startupTimeout();
  // Once dispatched, a minute of silence only changes the UI. Startup retains its own deadline.
  const arm = () => setTimeout(idle, running ? Math.min(ms, 60_000) : ms);
  let timer = arm();
  return {
    started: () => { if (!running) { running = true; clearTimeout(timer); timer = arm(); } },
    touch: () => { clearTimeout(timer); timer = arm(); notify(false); },
    clear: () => { clearTimeout(timer); notify(false); }
  };
}

type Channel<T> = { send(frame: Frame): void; done(result: T): void; started(): void };
export class Stdio {
  private active = new Set<() => void>();
  stopAll(): void { for (const cancel of [...this.active]) cancel(); }

  exchange<T>(request: RuntimeRequest, args: string[], initial: Frame,
    handle: (frame: Frame, channel: Channel<T>) => void, singleInput = false, timeout = 180000,
    missingSessionDiagnostic?: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const { signal } = request;
      signal?.throwIfAborted();
      const owned = new OwnedProcess(request.binary, args, request.cwd, request.env, true);
      const { child } = owned;
      let ended = false;
      let closed = false;
      const afterClose = (finish: () => void) => { if (closed) finish(); else child.once("close", finish); };
      const cleanup = () => {
        ended = true;
        watch.clear();
        signal?.removeEventListener("abort", cancel);
        this.active.delete(cancel);
        owned.stop();
      };
      // Wait until the CLI process is gone so the next resume does not race a still-held writer lock.
      const fail = (error: unknown) => { if (!ended) { cleanup(); afterClose(() => reject(error)); } };
      const cancel = () => {
        if (ended) return;
        cleanup();
        afterClose(() => reject(new DOMException(tr("已停止", "Stopped"), "AbortError")));
      };
      const partner = partnerName(request);
      const watch = responseWatch(request, timeout, () => fail(new Error(tr(`等待 ${partner} 响应超时，请稍后重试。`, `${partner} timed out. Try again later.`))));
      const channel: Channel<T> = {
        started: watch.started,
        send: frame => { child.stdin!.write(JSON.stringify(frame) + "\n"); },
        done: value => { if (!ended) { cleanup(); afterClose(() => resolve(value)); } }
      };
      const buffer = new NDJSONBuffer(frame => { if (!ended) handle(frame, channel); });
      this.active.add(cancel);
      signal?.addEventListener("abort", cancel, { once: true });
      child.on("error", fail);
      child.stdin!.on("error", fail);
      child.stdout!.on("data", (chunk: Buffer) => {
        if (ended) return;
        watch.touch();
        try { buffer.push(chunk); } catch (error) { fail(error); }
      });
      // Only compare the exact, opt-in startup diagnostic. Never publish raw stderr.
      let diagnostic = "";
      if (missingSessionDiagnostic) child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
        if (diagnostic.length <= 128) diagnostic = (diagnostic + chunk).slice(0, 129);
      });
      else child.stderr!.resume();
      child.on("exit", () => owned.stop());
      child.on("close", (code, signal) => {
        closed = true;
        if (ended) return;
        try { buffer.flush(); } catch (error) { fail(error); }
        if (code === 1 && missingSessionDiagnostic && diagnostic.length <= 128 &&
            diagnostic.replace(/\r?\n$/, "") === missingSessionDiagnostic) {
          fail(runtimeFailure(partner + tr(" 找不到上次的会话。", " could not find the previous session."), { sessionMissing: true }));
          return;
        }
        const endedAs = code != null ? tr("退出码 ", "exit code ") + code : signal ? tr("被中断", "interrupted") : tr("未知原因", "unknown reason");
        fail(new Error(tr(
          `${partner} 未完成回复（${endedAs}）。请在终端检查登录和模型设置。`,
          `${partner} did not finish responding (${endedAs}). Check your login and model settings in the terminal.`
        )));
      });
      channel.send(initial);
      if (singleInput) child.stdin!.end();
    });
  }
}
