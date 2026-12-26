import { tr } from "../i18n";
import type { LiveChatSegment, Message } from "../core/types";
import { errorText, isSessionMissing } from "../core/types";
import { LiveChatTimeline } from "./liveChatTimeline";
import type { RuntimeChoice } from "./runtimeSelection";
import type { RuntimeObserver } from "./types";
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
function resumeError(detail: string, lost: boolean): string {
  const message = tr("无法接上上次的对话，本次没有自动重开，以免重复写入。",
    "Could not resume the previous conversation. Miao skipped automatic retry to avoid duplicate edits.");
  const hint = lost ? tr("请重新发送以开始新的一轮。", " Send your message again to start a new turn.") : "";
  return message + hint + (detail ? tr(`（${detail}）`, ` (${detail})`) : "");
}
function aborted(signal: AbortSignal, failure: unknown): boolean {
  return signal.aborted || (failure instanceof Error && failure.name === "AbortError");
}
function nativeSessionMissing(failure: unknown): boolean {
  if (isSessionMissing(failure)) return true;
  return /\b(?:(?:session|thread|conversation)(?: (?:with id )?["']?[\w-]+["']?)? (?:not found|does not exist)|no (?:session|thread|conversation|rollout) found|(?:no such|unknown|invalid) (?:session|thread|conversation)\b(?! [a-z]+\b))/i
    .test(errorText(failure));
}
export async function runTurn(execute: TurnExecutor, request: TurnRequest,
  update: (segments: LiveChatSegment[], text: string, retrying?: boolean, label?: string) => void): Promise<TurnResult> {
  let text = "", segments: LiveChatSegment[] = [], sessionId = request.sessionId, progressed = false, issued = false;
  let label: string | undefined;
  const timeline = new LiveChatTimeline((next, prose) => { segments = next; text = prose; update(next, prose, undefined, label); });
  let status: TurnResult["status"] = "done";
  let error: string | undefined;
  let sessionLost = false;
  try {
    // Only the provider can retry. Replaying a silent turn could double the charge or write.
    await execute({ ...request }, {
      session: id => { sessionId = id; issued = true; },
      event: event => {
        if (event.type === "text" || event.type === "thinking" || event.type === "tool-start" || event.type === "tool-end" || event.type === "file-change") progressed = true;
        if (event.type === "retry") { timeline.flush(); label = undefined; update(segments, text, true); }
        else {
          // Agent status is transient UI metadata, never a transcript segment or prompt.
          label = event.type === "status" ? event.label.trim() || undefined : undefined;
          timeline.push(event);
        }
      }
    });
  } catch (failure) {
    status = aborted(request.signal, failure) ? "stopped" : "error";
    if (status === "error") {
      if (request.sessionId && !issued && !progressed) {
        const detail = errorText(failure);
        if (nativeSessionMissing(failure)) {
          sessionLost = true;
          sessionId = undefined;
        }
        // Preserve the trusted ID for an explicit retry unless the CLI confirmed the session is missing.
        error = resumeError(detail, sessionLost);
      } else error = errorText(failure);
    }
  }
  label = undefined;
  timeline.flush();
  return { text, segments, sessionId, status, error, sessionLost: sessionLost || undefined };
}
