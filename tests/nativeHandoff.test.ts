import { it, expect, vi } from "vitest";
import { applyNativeSession, nativeHandoff, type NativeSessionRecord } from "../src/core/nativeSession";
import { SESSION_PROTOCOL } from "../src/core/noteHistory";
import { message, type Message } from "../src/core/types";
import { runTurn } from "../src/runtime/runTurn";

const pair = (agent: "pi" | "codex", text: string): Message[] => [
  message("user", text + "-ask"),
  { ...message("assistant", text + "-answer"), agent, status: "done" }
];
const pending = [message("user", "current-question"), message("assistant", "")];
const messages = [...pair("pi", "first"), ...pair("codex", "second"), ...pending];

it("excludes the pending turn, passes only missed history and avoids same-engine wrapping", () => {
  const record = { messages, runtimeSessions: { pi: { id: "p", count: 2, protocol: SESSION_PROTOCOL } } };
  const delta = nativeHandoff(record, "pi");
  expect(delta).toContain("second-ask");
  expect(delta).toContain("second-answer");
  expect(delta).not.toContain("first-");
  expect(delta).not.toContain("current-question");
  expect(nativeHandoff({ messages }, "claude")).toContain("first-answer");
  expect(nativeHandoff({ messages: [...pair("pi", "first"), ...pending] }, "pi")).toBeUndefined();
});

it("includes personal annotations and legacy unmarked questions in comment handoffs", () => {
  const thread = { anchor: {}, messages: [message("user", "personal-note"), ...messages] };
  expect(nativeHandoff(thread, "claude")).toContain("personal-note");
  expect(nativeHandoff(thread, "claude")).toContain("first-ask");
});

it.each([99, -1, 4, 2.5])("recovers cursor %s using the last successful matching reply", count => {
  const record = { messages, runtimeSessions: { pi: { id: "p", count, protocol: SESSION_PROTOCOL } } };
  expect(nativeHandoff(record, "pi")).toContain("second-answer");
  expect(nativeHandoff(record, "pi")).not.toContain("first-answer");
});

it("migrates a legacy binding without marking a later engine's turn delivered", () => {
  const record: NativeSessionRecord & { messages: Message[] } = {
    messages, runtimeAgent: "pi", runtimeSession: "p", sessionProtocol: SESSION_PROTOCOL
  };
  expect(nativeHandoff(record, "pi")).toContain("second-answer");
  applyNativeSession(record, "claude", { sessionId: "c", status: "done" }, messages.length);
  expect(record.runtimeSessions?.pi?.count).toBe(2);
  expect(record.runtimeSessions?.claude?.count).toBe(messages.length);
});

it.each(["stopped", "error"] as const)("keeps the prior cursor for %s and starts a new ID at zero", status => {
  const record: NativeSessionRecord = {};
  applyNativeSession(record, "pi", { sessionId: "p", status: "done" }, 2);
  applyNativeSession(record, "pi", { sessionId: "p", status }, 6);
  expect(record.runtimeSessions?.pi?.count).toBe(2);
  applyNativeSession(record, "pi", { sessionId: "new", status }, 8);
  expect(record.runtimeSessions?.pi?.count).toBe(0);
});

it("passes raw prompt and handoff separately and never replays a missing resume", async () => {
  const execute = vi.fn(async () => { throw new Error("session not found"); });
  const input = { prompt: "continue", handoff: "previous", signal: new AbortController().signal, images: [], sessionId: "p" };
  const result = await runTurn(execute, input, vi.fn());
  expect(execute).toHaveBeenCalledWith(input, expect.anything());
  expect(execute).toHaveBeenCalledTimes(1);
  expect(result.sessionLost).toBe(true);
});
