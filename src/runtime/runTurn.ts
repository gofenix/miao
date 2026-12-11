import type { LiveChatSegment, Message } from "../core/types";
import { errorText } from "../core/types";
import { LiveChatTimeline } from "./liveChatTimeline";
import type { RuntimeChoice } from "./runtimeSelection";
import type { RuntimeObserver } from "./types";
export type TurnRequest = {
  prompt: string; sessionId?: string; signal: AbortSignal; images: string[]; instructions: string; runtime?: RuntimeChoice;
};
export type TurnExecutor = (request: TurnRequest, observer: RuntimeObserver) => Promise<void>;
export type TurnResult = {
  text: string; segments: LiveChatSegment[]; sessionId?: string; status: "done" | "stopped" | "error"; error?: string;
};
export async function runTurn(execute: TurnExecutor, request: TurnRequest, history: Message[],
  update: (segments: LiveChatSegment[], text: string) => void): Promise<TurnResult> {
  let text = "", segments: LiveChatSegment[] = [], sessionId = request.sessionId, progressed = false;
  const timeline = new LiveChatTimeline((next, prose) => { segments = next; text = prose; update(next, prose); });
  let status: TurnResult["status"] = "done";
  let error: string | undefined;
  const attempt = async (fresh: boolean) => {
    const transcript = history.map(item => (item.role === "user" ? "User" : item.agent ?? "Pi") + ": " + item.text
      + (item.attachments?.length ? " [images: " + item.attachments.map(image => image.name).join(", ") + "]" : "")).join("\n\n");
    const prompt = fresh && transcript
      ? "Earlier conversation (context only):\n" + transcript + "\n\nCurrent request:\n" + request.prompt : request.prompt;
    await execute({ ...request, sessionId: fresh ? undefined : request.sessionId, prompt }, {
      session: id => { sessionId = id; },
      event: event => {
        if (event.type === "text" || event.type === "tool-start" || event.type === "tool-end") progressed = true;
        timeline.push(event);
      }
    });
  };
  try {
    try { await attempt(!request.sessionId); }
    catch (failure) {
      // Replaying after any visible output or tool invocation could duplicate writes.
      if (!request.sessionId || request.signal.aborted || progressed) throw failure;
      sessionId = undefined;
      timeline.reset();
      await attempt(true);
    }
  } catch (failure) {
    status = request.signal.aborted || (failure instanceof Error && failure.name === "AbortError") ? "stopped" : "error";
    if (status === "error") error = errorText(failure);
  }
  timeline.flush();
  return { text, segments, sessionId, status, error };
}
