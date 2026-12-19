import { afterEach, describe, expect, it, vi } from "vitest";
import { makeAnchor } from "../src/core/anchorEngine";
import { Comments, type DocExecutor } from "../src/core/comments";
import { InlineAgent } from "../src/core/inlineAgent";
import { applyNativeSession, resumableNativeSession } from "../src/core/nativeSession";
import { SESSION_PROTOCOL } from "../src/core/noteHistory";
import { PresenceBoard } from "../src/core/presence";
import type { ChatSession } from "../src/core/types";
import { VaultChat } from "../src/core/vaultChatRunner";
import { runTurn, type TurnExecutor, type TurnRequest } from "../src/runtime/runTurn";

afterEach(() => { vi.useRealTimers(); });

const pi = { agent: "pi" as const, model: "", thinking: "" };
const claude = { agent: "claude" as const, model: "", thinking: "" };
const noteBody = "head\nold\ntail\n";

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
}

describe("native session binding helpers", () => {
  it("resumes only a trusted current-protocol binding for the same agent", () => {
    expect(resumableNativeSession({
      runtimeSessions: { pi: { id: "pi-1", count: 2, protocol: SESSION_PROTOCOL } },
      runtimeSession: "claude-1", runtimeAgent: "claude", sessionProtocol: SESSION_PROTOCOL
    }, "pi")).toBe("pi-1");
    expect(resumableNativeSession({
      runtimeSession: "legacy", runtimeAgent: "pi", sessionProtocol: SESSION_PROTOCOL
    }, "pi")).toBe("legacy");
    expect(resumableNativeSession({ runtimeSession: "legacy", runtimeAgent: "pi" }, "pi")).toBeUndefined();
    expect(resumableNativeSession({
      runtimeSessions: { pi: { id: "old", count: 1, protocol: SESSION_PROTOCOL - 1 } }
    }, "pi")).toBeUndefined();
  });

  it("keeps a prior ID when a scratch turn returns none, and drops only a lost resume", () => {
    const record = {
      runtimeSessions: { pi: { id: "keep", count: 1, protocol: SESSION_PROTOCOL } },
      runtimeSession: "keep", runtimeAgent: "pi" as const, sessionProtocol: SESSION_PROTOCOL
    };
    applyNativeSession(record, "pi", { sessionId: undefined }, 2);
    expect(record.runtimeSessions?.pi?.id).toBe("keep");
    applyNativeSession(record, "pi", { sessionLost: true }, 3);
    expect(record.runtimeSessions?.pi).toBeUndefined();
    expect(record.runtimeSession).toBeUndefined();
  });
});

describe("runTurn native continuity", () => {
  it("returns the issued session ID after a stop, including the first turn", async () => {
    const abort = new AbortController();
    const execute: TurnExecutor = async (_input, observer) => {
      observer.session("native-1");
      abort.abort();
      throw new DOMException("已停止", "AbortError");
    };
    const result = await runTurn(execute, { prompt: "first", signal: abort.signal, images: [] }, vi.fn());
    expect(result).toMatchObject({ status: "stopped", sessionId: "native-1" });
  });

  it("does not retry a resume that fails before any native attach", async () => {
    const execute = vi.fn<TurnExecutor>(async () => { throw new Error("thread missing"); });
    const result = await runTurn(execute, {
      prompt: "again", sessionId: "gone", signal: new AbortController().signal, images: []
    }, vi.fn());
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.sessionId).toBe("gone");
    expect(result.sessionLost).toBeUndefined();
    expect(result.error).toMatch(/无法继续上次原生会话/);
  });

  it("drops the binding only when the native session is actually missing", async () => {
    const execute = vi.fn<TurnExecutor>(async () => { throw new Error("session not found"); });
    const result = await runTurn(execute, {
      prompt: "again", sessionId: "gone", signal: new AbortController().signal, images: []
    }, vi.fn());
    expect(result).toMatchObject({ status: "error", sessionLost: true, sessionId: undefined });
  });

  it("keeps the native ID when resume is blocked by a still-active writer", async () => {
    const result = await runTurn(async () => {
      throw new Error("thread abc already has an active writer");
    }, { prompt: "again", sessionId: "abc", signal: new AbortController().signal, images: [] }, vi.fn());
    expect(result).toMatchObject({ status: "error", sessionId: "abc" });
    expect(result.sessionLost).toBeUndefined();
    expect(result.error).toContain("active writer");
  });
});

function memoryChat() {
  const rows = new Map<string, ChatSession>();
  const turns: TurnRequest[] = [];
  let nextId = 1;
  let armHold = false;
  const execute: TurnExecutor = async (input, observer) => {
    turns.push({ ...input });
    observer.session(input.sessionId ?? ("sid-" + nextId++));
    if (armHold) {
      armHold = false;
      await waitForAbort(input.signal);
    }
    if (input.signal.aborted) throw new DOMException("已停止", "AbortError");
    observer.event({ type: "text", delta: "ok" });
  };
  const chat = new VaultChat({
    list: async () => [...rows.values()].map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
    get: async id => rows.get(id),
    save: async session => { rows.set(session.id, structuredClone(session)); },
    delete: async id => { rows.delete(id); return []; }
  }, execute, vi.fn(), vi.fn());
  return { chat, turns, holdNext: () => { armHold = true; } };
}

describe("vault chat native continuity", () => {
  it("keeps the first-turn native ID after stop and consecutive stops, then resumes", async () => {
    const { chat, turns, holdNext } = memoryChat();
    chat.newChat();
    holdNext();
    chat.send("first", [], undefined, pi);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    chat.stop();
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(chat.session?.runtimeSessions?.pi?.id).toBe("sid-1");
    holdNext();
    chat.send("second", [], undefined, pi);
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    chat.stop();
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(turns[1]?.sessionId).toBe("sid-1");
    expect(chat.session?.runtimeSessions?.pi?.id).toBe("sid-1");
    chat.send("third", [], undefined, pi);
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(turns[2]).toMatchObject({ sessionId: "sid-1", prompt: "third" });
    expect(turns.every(turn => !turn.instructions)).toBe(true);
  });

  it("isolates chats and agents, and restores the matching binding after a switch", async () => {
    const { chat, turns } = memoryChat();
    chat.newChat();
    chat.send("chat-a-pi", [], undefined, pi);
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    const first = chat.session!.id;
    chat.send("chat-a-claude", [], undefined, claude);
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    chat.newChat();
    chat.send("chat-b-pi", [], undefined, pi);
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    await chat.select(first);
    chat.send("chat-a-pi-again", [], undefined, pi);
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(turns.map(turn => [turn.prompt, turn.sessionId])).toEqual([
      ["chat-a-pi", undefined],
      ["chat-a-claude", undefined],
      ["chat-b-pi", undefined],
      ["chat-a-pi-again", "sid-1"]
    ]);
  });

  it("resumes after a queued follow-up once the user continues", async () => {
    const { chat, turns, holdNext } = memoryChat();
    chat.newChat();
    holdNext();
    chat.send("first", [], undefined, pi);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    chat.send("queued", [], undefined, pi);
    chat.stop();
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(chat.queue).toHaveLength(1);
    chat.resumeQueue(chat.session!.id);
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(turns[1]).toMatchObject({ sessionId: "sid-1", prompt: "queued" });
  });

  it("surfaces a lost native resume and starts fresh only on the next explicit send", async () => {
    const turns: TurnRequest[] = [];
    const chat = new VaultChat({
      list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => []
    }, async (input, observer) => {
      turns.push({ ...input });
      if (input.sessionId === "dead") throw new Error("session not found");
      observer.session(input.sessionId ?? "fresh");
      observer.event({ type: "text", delta: "ok" });
    }, vi.fn(), vi.fn());
    chat.newChat();
    chat.session!.runtimeSessions = { pi: { id: "dead", count: 1, protocol: SESSION_PROTOCOL } };
    chat.session!.runtimeSession = "dead";
    chat.session!.runtimeAgent = "pi";
    chat.session!.sessionProtocol = SESSION_PROTOCOL;
    chat.send("continue", [], undefined, pi);
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(turns).toHaveLength(1);
    expect(chat.session?.messages.at(-1)).toMatchObject({ status: "error" });
    expect(chat.session?.messages.at(-1)?.error).toContain("无法继续上次原生会话");
    expect(chat.session?.runtimeSessions?.pi).toBeUndefined();
    chat.send("retry as new", [], undefined, pi);
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(turns[1]).toMatchObject({ sessionId: undefined, prompt: "retry as new" });
  });

  it("keeps the native ID when a chat turn is stopped", async () => {
    const chat = new VaultChat({
      list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => []
    }, async (_input, observer) => {
      observer.session("sid");
      throw new DOMException("已停止", "AbortError");
    }, vi.fn(), vi.fn());
    chat.newChat();
    chat.send("stop me", [], { path: "n.md", title: "n" }, pi);
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(chat.session?.messages.at(-1)?.status).toBe("stopped");
    expect(chat.session?.runtimeSessions?.pi?.id).toBe("sid");
  });
});

describe("comment and inline native continuity", () => {
  it("persists a comment session ID returned from a stopped turn, then resumes", async () => {
    const calls: TurnRequest[] = [];
    let hang = true;
    const executor: DocExecutor = async job => {
      calls.push(job.request);
      if (hang) {
        hang = false;
        await waitForAbort(job.request.signal);
        return { status: "stopped", text: "partial", segments: [], sessionId: "thread-native", proposed: noteBody };
      }
      return { status: "done", text: "ok", segments: [], sessionId: job.request.sessionId ?? "thread-native", proposed: noteBody };
    };
    const comments = new Comments({
      get: async () => undefined, save: async () => {}, rename: async () => {}, delete: async () => []
    }, {
      read: async () => noteBody, update: async () => {},
      readTitle: async () => "note", renameTitle: async () => "note.md"
    }, executor, vi.fn(), vi.fn());
    await comments.open("note.md");
    comments.startDraft(makeAnchor(noteBody, { from: 5, to: 8 })!);
    const first = comments.send("edit", [], undefined, pi);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    comments.stop(comments.selected!);
    await first;
    expect(comments.threads[0]?.runtimeSessions?.pi?.id).toBe("thread-native");
    const second = comments.send("again", [], comments.selected!, pi);
    await second;
    expect(calls[1]).toMatchObject({ sessionId: "thread-native", prompt: "again" });
  });

  it("isolates comment agents and restores the previous engine binding", async () => {
    const calls: TurnRequest[] = [];
    const executor: DocExecutor = async job => {
      calls.push(job.request);
      return {
        status: "done", text: "ok", segments: [],
        sessionId: job.request.runtime?.agent + "-native",
        proposed: noteBody
      };
    };
    const comments = new Comments({
      get: async () => undefined, save: async () => {}, rename: async () => {}, delete: async () => []
    }, {
      read: async () => noteBody, update: async () => {},
      readTitle: async () => "note", renameTitle: async () => "note.md"
    }, executor, vi.fn(), vi.fn());
    await comments.open("note.md");
    comments.startDraft(makeAnchor(noteBody, { from: 5, to: 8 })!);
    await comments.send("pi-1", [], undefined, pi);
    const id = comments.selected!;
    await comments.send("claude-1", [], id, claude);
    await comments.send("pi-2", [], id, pi);
    expect(calls.map(call => call.sessionId)).toEqual([undefined, undefined, "pi-native"]);
  });

  it("does not write a comment edit after stop even if scratch changed", async () => {
    let current = noteBody;
    let started = false;
    const update = vi.fn(async (_path: string, edit: (value: string) => string) => { current = edit(current); });
    const comments = new Comments({
      get: async () => undefined, save: async () => {}, rename: async () => {}, delete: async () => []
    }, {
      read: async () => current, update,
      readTitle: async () => "note",
      renameTitle: async () => "note.md"
    }, async job => {
      started = true;
      await waitForAbort(job.request.signal);
      return { status: "stopped", text: "partial", segments: [], sessionId: "kept", proposed: "head\nnew\ntail\n" };
    }, vi.fn(), vi.fn());
    await comments.open("note.md");
    comments.startDraft(makeAnchor(current, { from: 5, to: 8 })!);
    const sending = comments.send("edit", [], undefined, pi);
    await vi.waitFor(() => expect(started).toBe(true));
    comments.stop(comments.selected!);
    await sending;
    expect(current).toBe(noteBody);
    expect(update).not.toHaveBeenCalled();
    expect(comments.threads[0]?.runtimeSessions?.pi?.id).toBe("kept");
  });

  it("resumes an inline task after stop and keeps other slash sessions separate", async () => {
    const notes = {
      doc: "hello\nworld",
      read: async () => notes.doc,
      update: async (_path: string, transform: (value: string) => string) => { notes.doc = transform(notes.doc); },
      readTitle: async () => "Note",
      renameTitle: async () => "Note.md"
    };
    const calls: { id: string; sessionId?: string; prompt: string }[] = [];
    let hang = true;
    const execute: DocExecutor = async job => {
      calls.push({ id: job.thread.id, sessionId: job.request.sessionId, prompt: job.request.prompt });
      if (hang) {
        hang = false;
        await waitForAbort(job.request.signal);
        return { status: "stopped", text: "partial", segments: [], sessionId: job.thread.id + "-native", proposed: notes.doc };
      }
      return {
        status: "done", text: "ok", segments: [],
        sessionId: job.request.sessionId ?? job.thread.id + "-native",
        proposed: notes.doc
      };
    };
    const board = new PresenceBoard();
    const inline = new InlineAgent(notes, execute, board, () => {}, () => pi);
    const one = inline.beginCompose("n.md", { from: 0, to: 0 }, "one");
    const two = inline.beginCompose("n.md", { from: 6, to: 6 }, "two");
    const first = inline.send(one.id, "first");
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    inline.stop(one.id);
    await first;
    expect(inline.sessions.get(one.id)?.runtimeSessions?.pi?.id).toBe(one.id + "-native");
    await inline.send(one.id, "continue");
    await inline.send(two.id, "other");
    expect(calls[1]).toMatchObject({ id: one.id, sessionId: one.id + "-native", prompt: "continue" });
    expect(calls[2]?.sessionId).toBeUndefined();
    expect(inline.sessions.get(two.id)?.runtimeSessions?.pi?.id).toBe(two.id + "-native");
    inline.dispose();
    board.dispose();
  });

  it("does not resume an inline session across a different agent", async () => {
    const notes = {
      read: async () => "hello\n",
      update: async () => {},
      readTitle: async () => "Note",
      renameTitle: async () => "Note.md"
    };
    const calls: Array<string | undefined> = [];
    const execute: DocExecutor = async job => {
      calls.push(job.request.sessionId);
      return { status: "done", text: "ok", segments: [], sessionId: job.request.runtime?.agent + "-native", proposed: "hello\n" };
    };
    const board = new PresenceBoard();
    const inline = new InlineAgent(notes, execute, board, () => {}, () => pi);
    const session = inline.beginCompose("n.md", { from: 0, to: 0 }, "x");
    await inline.send(session.id, "pi turn", pi);
    await inline.send(session.id, "claude turn", claude);
    await inline.send(session.id, "pi again", pi);
    expect(calls).toEqual([undefined, undefined, "pi-native"]);
    inline.dispose();
    board.dispose();
  });

  it("does not write an inline edit after stop", async () => {
    let doc = "hello\n";
    const notes = {
      read: async () => doc,
      update: async (_path: string, transform: (value: string) => string) => { doc = transform(doc); },
      readTitle: async () => "Note",
      renameTitle: async () => "Note.md"
    };
    let started = false;
    const execute: DocExecutor = async job => {
      started = true;
      await waitForAbort(job.request.signal);
      return { status: "stopped", text: "partial", segments: [], sessionId: "inline-native", proposed: "HELLO\n" };
    };
    const board = new PresenceBoard();
    const inline = new InlineAgent(notes, execute, board, () => {}, () => pi);
    const session = inline.beginCompose("n.md", { from: 0, to: 0 }, "x");
    const sending = inline.send(session.id, "rewrite");
    await vi.waitFor(() => expect(started).toBe(true));
    inline.stop(session.id);
    await sending;
    expect(doc).toBe("hello\n");
    expect(inline.sessions.get(session.id)?.runtimeSessions?.pi?.id).toBe("inline-native");
    inline.dispose();
    board.dispose();
  });
});

it("preserves a compatible single-engine binding when switching away", () => {
  const record = { runtimeSession: "old-pi", sessionProtocol: SESSION_PROTOCOL };
  applyNativeSession(record, "codex", { sessionId: "new-codex" }, 4);
  expect(resumableNativeSession(record, "pi")).toBe("old-pi");
  expect(resumableNativeSession(record, "codex")).toBe("new-codex");
});

it.each(["model not found", "directory does not exist"])("keeps the session on %s", async detail => {
  const result = await runTurn(async () => { throw new Error(detail); },
    { prompt: "again", sessionId: "abc", signal: new AbortController().signal, images: [] }, vi.fn());
  expect(result.sessionLost).toBeUndefined();
  expect(result.sessionId).toBe("abc");
});

it("keeps ordinary queued inline messages on the selected engine during a one-shot mention", async () => {
  const board = new PresenceBoard();
  const preferred = { ...pi, model: "custom", thinking: "high" };
  const calls: TurnRequest[] = [];
  const inline = new InlineAgent({
    read: async () => noteBody, update: async () => {},
    readTitle: async () => "Note", renameTitle: async () => "Note.md"
  }, async ({ request }) => {
    calls.push(request);
    return { status: "done", text: "ok", segments: [], sessionId: request.runtime!.agent };
  }, board, vi.fn(), () => preferred);
  const { id } = inline.beginCompose("n.md", { from: 0, to: 0 }, "one");
  try {
    const first = inline.send(id, "@Codex first");
    await inline.send(id, "second", undefined, true);
    await first;
    expect(calls.map(c => c.runtime?.agent)).toEqual(["codex", "pi"]);
    expect(calls[1]?.runtime).toEqual(preferred);
    expect(inline.sessions.get(id)?.runtime).toEqual(preferred);
  } finally {
    inline.dispose();
    board.dispose();
  }
});
