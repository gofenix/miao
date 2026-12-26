import { tr } from "../i18n";
import type { RuntimeEvent } from "./types";
export type PiEvent = RuntimeEvent | { type: "session"; id: string };
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (value: unknown, fallback = "") => typeof value === "string" ? value : fallback;
function summary(value: unknown): string {
  if (value == null) return "";
  const result = object(value);
  const content = Array.isArray(result.content) ? result.content.map(entry => string(object(entry).text)).filter(Boolean) : [];
  return (content.length ? content.join("\n") : typeof value === "string" ? value : JSON.stringify(value));
}
export function parsePiEvent(input: unknown): PiEvent[] {
  const frame = object(input);
  switch (frame.type) {
    case "auto_retry_start": return [{ type: "retry" }];
    case "session": return typeof frame.id === "string" && frame.id ? [{ type: "session", id: frame.id }] : [];
    case "message_update": {
      const event = object(frame.assistantMessageEvent);
      const delta = string(event.delta);
      if (!delta) return [];
      if (event.type === "text_delta") return [{ type: "text", delta }];
      if (event.type === "thinking_delta") return [{ type: "thinking", delta }];
      return [];
    }
    case "tool_execution_start": {
      const args = object(frame.args), name = string(frame.toolName, tr("工具", "Tool"));
      const target = typeof args.path === "string" ? args.path : undefined;
      const entries = Array.isArray(args.edits) ? args.edits.map(object) : [args];
      const edits = entries.flatMap(entry =>
        typeof entry.oldText === "string" && typeof entry.newText === "string" ? [{ oldText: entry.oldText, newText: entry.newText }] : []);
      const mutation = name === "write" && typeof args.content === "string" ? { content: args.content }
        : name === "edit" && edits.length > 0 && edits.length === entries.length ? { edits } : undefined;
      return [{ type: "tool-start", id: string(frame.toolCallId), name, summary: JSON.stringify(frame.args ?? {}),
        ...(target ? { target } : {}), ...(target && mutation ? { mutation } : {}) }];
    }
    case "tool_execution_end":
      return [{ type: "tool-end", id: string(frame.toolCallId), summary: summary(frame.result),
        failed: frame.isError === true, durationMs: typeof frame.durationMs === "number" ? frame.durationMs : undefined }];
    case "turn_end": {
      const message = object(frame.message);
      const reason = string(message.stopReason);
      if (["error", "aborted", "length"].includes(reason)) {
        const fallback = reason === "length" ? tr("Pi 本轮输出被截断。", "Pi reached the output limit.")
          : reason === "aborted" ? tr("Pi 已停止。", "Pi stopped.")
          : tr("Pi 本轮没有完成。", "Pi did not finish this turn.");
        return [{ type: "error", message: string(message.errorMessage) || fallback }];
      }
      // Pi emits a turn_end for tool rounds as well as for the final answer.
      if (reason === "toolUse" || reason === "tool_use" || reason === "toolCalls"
          || (Array.isArray(frame.toolResults) && frame.toolResults.length > 0)) return [];
      return [{ type: "completed" }];
    }
    case "error": return [{ type: "error", message: string(frame.message, tr("Pi 报告出错了。", "Pi reported an error.")) }];
    default: return [];
  }
}
