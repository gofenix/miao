import { it, expect, vi } from "vitest";
import { applyNativeSession, conversationContext, type NativeSessionRecord } from "../src/core/nativeSession";
import { SESSION_PROTOCOL } from "../src/core/noteHistory";
import { message, type Message } from "../src/core/types";
import { runTurn } from "../src/runtime/runTurn";

const pair = (agent: "pi" | "codex" | "agy", text: string): Message[] => [
  message("user", text + "-ask"),
  { ...message("assistant", text + "-answer"), agent, status: "done" }
];
const pending = [message("user", "current-question"), message("assistant", "")];
const messages = [...pair("pi", "first"), ...pair("codex", "second"), ...pending];

const codex = { id: "x", count: 4, protocol: SESSION_PROTOCOL };
const texts = (handoff?: string) => JSON.parse(handoff!).messages.map((row: Message) => row.text);

it("restores only external turns after the cursor, even when the other engines cannot resume", () => {
  const history = [...messages.slice(0, -2), ...pair("agy", "third")];
  const record = { messages: [...history, ...pending], runtimeSessions: {
    pi: { id: "p", count: 2, protocol: SESSION_PROTOCOL }, codex: { ...codex, protocol: -1 }
  } };
  const context = conversationContext(record, "pi");
  expect(context.history).toEqual(history);
  expect(texts(context.handoff)).toEqual(history.slice(2).map(m => m.text));
  expect(texts(conversationContext(record, "claude").handoff)).toEqual(history.map(m => m.text));
  expect(texts(conversationContext({ messages }, "claude").handoff)).toEqual(messages.slice(0, -2).map(m => m.text));
  expect(conversationContext({ messages, runtimeSessions: { codex } }, "codex").handoff).toBeUndefined();
});

it("keeps tool indices stable but excludes personal notes and the current turn from handoff", () => {
  const thread = { messages: [message("user", "personal-note"), ...messages] };
  const context = conversationContext(thread, "claude");
  expect(context.history?.[0]?.text).toBe("personal-note");
  expect(JSON.parse(context.handoff!).messages.map((m: { index: number }) => m.index)).toEqual([1, 2, 3, 4]);
  expect(context.handoff).not.toContain("personal-note");
  expect(context.handoff).not.toContain("current-question");
});

it("starts with the visible thread on explicit retry after losing the destination session", () => {
  const record = { messages, runtimeSessions: { pi: { id: "p", count: 2, protocol: SESSION_PROTOCOL } } };
  applyNativeSession(record, "pi", { sessionLost: true, status: "error" }, 6);
  expect(texts(conversationContext(record, "pi").handoff)).toEqual(messages.slice(0, -2).map(m => m.text));
});

it.each([99, -1, 4, 2.5])("recovers cursor %s using the last successful matching reply", count => {
  const record = { messages, runtimeSessions: { pi: { id: "p", count, protocol: SESSION_PROTOCOL }, codex } };
  expect(texts(conversationContext(record, "pi").handoff)).toEqual(["second-ask", "second-answer"]);
});

it("migrates a legacy binding without marking a later engine's turn delivered", () => {
  const record: NativeSessionRecord & { messages: Message[] } = {
    messages, runtimeAgent: "pi", runtimeSession: "p", sessionProtocol: SESSION_PROTOCOL
  };
  expect(texts(conversationContext({ ...record, messages: [...pair("pi", "first"), ...pending] }, "claude").handoff))
    .toEqual(["first-ask", "first-answer"]);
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

it("rebuilds same-engine legacy messages after session loss, even after an ID-only stop", () => {
  const record = { messages: [...pair("pi", "first"), ...pending], runtimeSession: "legacy", sessionProtocol: SESSION_PROTOCOL };
  expect(conversationContext(record, "pi").handoff).toBeUndefined();
  applyNativeSession(record, "pi", { status: "error", sessionLost: true }, 4);
  expect(texts(conversationContext(record, "pi").handoff)).toEqual(["first-ask", "first-answer"]);
  applyNativeSession(record, "pi", { status: "stopped", sessionId: "new", text: " " }, 4);
  expect(texts(conversationContext(record, "pi").handoff)).toEqual(["first-ask", "first-answer"]);
});

it("hands the independent follow-up back to the same native engine exactly once", () => {
  const reply: Message = {...message("assistant","船期改到 19:15"),background:true,agent:"codex",status:"done"};
  const record = {messages:[...messages.slice(0,-2),reply,...pending],runtimeSessions:{codex:{...codex}}};
  expect(texts(conversationContext(record,"codex").handoff)).toEqual([reply.text]);
  record.messages.pop();
  record.messages.push({...message("assistant","知道了"),agent:"codex",status:"done"});
  applyNativeSession(record,"codex",{status:"done",sessionId:"x"},record.messages.length);
  record.messages.push(...pending);
  expect(conversationContext(record,"codex").handoff).toBeUndefined();
});

it("also hands off a check arriving during streaming, without replaying the live turn",()=>{
  const live = {...message("assistant","live"),agent:"codex" as const,status:"done" as const};
  const check = {...message("assistant","检查结果"),agent:"codex" as const,status:"done" as const,background:true as const,backgroundDuring:live.id};
  const record = {messages:[{...message("user","问"),replyId:live.id},check,live,...pending],
    runtimeSessions:{codex:{...codex,count:3}}};
  expect(texts(conversationContext(record,"codex").handoff)).toEqual(["检查结果"]);
});
