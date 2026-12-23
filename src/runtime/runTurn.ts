import type { LiveChatSegment, Message } from "../core/types";
import { errorText } from "../core/types";
import { LiveChatTimeline } from "./liveChatTimeline";
import type { RuntimeChoice } from "./runtimeSelection";
import { PiFirstResponseTimeout, type RuntimeObserver } from "./types";
export type TurnRequest = {
  onWaiting?: (waiting: boolean) => void;
  history?: Message[];
  steering?: import("./types").Steering;
  prompt: string; handoff?: string; sessionId?: string; scratch?: boolean; signal: AbortSignal; images: string[];
  instructions?: string; runtime?: RuntimeChoice;
  mcpConfigFile?: string; piExtension?: string; env?: NodeJS.ProcessEnv;
  /** Local identity for retries. Never forward message text to the scheduler. */
  followSource?: () => string;
  chatId?: string;
  commentThreadId?: string;
};
export type TurnExecutor = (request: TurnRequest, observer: RuntimeObserver) => Promise<void>;
export type TurnResult = {
  text: string; segments: LiveChatSegment[]; sessionId?: string; status: "done" | "stopped" | "error"; error?: string;
  /** Resume was requested but the CLI never reattached a native session. */
  sessionLost?: boolean;
};
const RESUME_LOST = "无法继续上次原生会话，本次未自动开启新会话以免重复写入。请重新发送以开始新的原生会话。";
const RESUME_BLOCKED = "无法继续上次原生会话，本次未自动开启新会话以免重复写入。";
function aborted(signal: AbortSignal, failure: unknown): boolean {
  return signal.aborted || (failure instanceof Error && failure.name === "AbortError");
}
function nativeSessionMissing(failure: unknown): boolean {
  return /\b(?:(?:session|thread|conversation)(?: (?:with id )?["']?[\w-]+["']?)? (?:not found|does not exist)|no (?:session|thread|conversation|rollout) found|(?:no such|unknown|invalid) (?:session|thread|conversation)\b(?! [a-z]+\b))/i
    .test(errorText(failure));
}
export async function runTurn(execute: TurnExecutor, request: TurnRequest,
  update: (segments: LiveChatSegment[], text: string, retrying?: boolean) => void): Promise<TurnResult> {
  let text = "", segments: LiveChatSegment[] = [], sessionId = request.sessionId, progressed = false, issued = false;
  const timeline = new LiveChatTimeline((next, prose) => { segments = next; text = prose; update(next, prose); });
  let status: TurnResult["status"] = "done";
  let error: string | undefined;
  let sessionLost = false;
  const attempt = async (fresh: boolean) => {
    // Pass the user prompt verbatim — no transcript wrapping or identity headers.
    await execute({ ...request, sessionId: fresh ? undefined : request.sessionId, prompt: request.prompt }, {
      session: id => { sessionId = id; issued = true; },
      event: event => {
        if (event.type === "text" || event.type === "thinking" || event.type === "tool-start" || event.type === "tool-end" || event.type === "file-change") progressed = true;
        if (event.type === "retry") { timeline.flush(); update(segments, text, true); }
        else timeline.push(event);
      }
    });
  };
  try {
    try { await attempt(!request.sessionId); }
    catch (failure) {
      // Resume failures must surface. Only a silent first response on a fresh turn may retry once.
      if (aborted(request.signal, failure) || progressed || request.steering?.used || request.sessionId ||
          !(failure instanceof PiFirstResponseTimeout)) throw failure;
      sessionId = undefined;
      issued = false;
      timeline.reset();
      update(segments, text, true);
      await attempt(true);
    }
  } catch (failure) {
    status = aborted(request.signal, failure) ? "stopped" : "error";
    if (status === "error") {
      if (request.sessionId && !issued && !progressed) {
        const detail = errorText(failure);
        if (nativeSessionMissing(failure)) {
          sessionLost = true;
          sessionId = undefined;
          error = detail ? RESUME_LOST + "（" + detail + "）" : RESUME_LOST;
        } else {
          // Keep the trusted ID for a later explicit retry. Do not start a new native session.
          error = detail ? RESUME_BLOCKED + "（" + detail + "）" : RESUME_BLOCKED;
        }
      } else error = errorText(failure);
    }
  }
  timeline.flush();
  return { text, segments, sessionId, status, error, sessionLost: sessionLost || undefined };
}
