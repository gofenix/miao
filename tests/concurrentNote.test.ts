import { expect, it, vi } from "vitest";
import { makeAnchor } from "../src/core/anchorEngine";
import { Authorship } from "../src/core/authorship";
import { Comments, type DocExecutor, type NoteAccess } from "../src/core/comments";
import { InlineAgent } from "../src/core/inlineAgent";
import { applyNativeSession, resumableNativeSession } from "../src/core/nativeSession";
import { NoteGate } from "../src/core/noteGate";
import { vaultHistory } from "../src/core/noteRecovery";
import { PresenceBoard } from "../src/core/presence";
import { PluginStorage } from "../src/core/storage";
import type { CommentEditRecord, CommentThread } from "../src/core/types";
import type { AgentKind } from "../src/runtime/runtimeSelection";

const path = "plan.md", base = "morning\nunchanged\nevening";
function signal() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

it.each([
  ["comment", "comment", false], ["comment", "comment", true],
  ["slash", "comment", false], ["slash", "comment", true], ["comment", "slash", true]
] as const)("same note, %s finishes before %s (conflict: %s)", async (fast, slow, conflict) => {
  let text = base;
  const report = vi.fn(), board = new PresenceBoard();
  const files = new Map<string, string>();
  const storage = new PluginStorage({
    exists: async key => files.has(key), read: async key => files.get(key)!,
    write: async (key, data) => { files.set(key, data); },
    mkdir: vi.fn(), remove: vi.fn(), writeBinary: vi.fn()
  }, "plugin");
  const history = vaultHistory(storage), authors = new Authorship(history, storage, report);
  const writes: Promise<unknown>[] = [];
  const record = (note: string, source: "comment" | "slash", engine: AgentKind, edit: CommentEditRecord) => {
    writes.push(history.record(note, { engine, source, prompt: "", before: edit.beforeApply ?? edit.base, after: edit.appliedText! }));
  };
  const gate = new NoteGate(), locked = vi.spyOn(gate, "run");
  const notes: NoteAccess = {
    gate, read: async () => text, readTitle: async () => "plan", renameTitle: vi.fn(),
    update: async (_, transform) => { text = transform(text); }, confirmPersisted: async (_, expected) => text === expected
  };
  const started = signal(), finish = signal();
  const winning = base.replace("morning", "dawn");
  const later = base.replace(conflict ? "morning" : "evening", "noon");
  const run = vi.fn<DocExecutor>(async ({ request }) => {
    if (request.prompt === "slow") { started.release(); await finish.ready; }
    return { status: "done", text: "ok", segments: [], sessionId: request.sessionId,
      proposed: request.prompt === "slow" ? later : winning };
  });
  const pi = { agent: "pi" as const, model: "", thinking: "" };
  const inline = new InlineAgent(notes, run, board, report, () => pi, notice =>
    record(notice.notePath, "slash", inline.sessions.get(notice.sessionId)!.messages.at(-1)!.agent!, notice.edit));
  const threads: CommentThread[] = [];
  const comments = new Comments({
    get: async () => ({ id: "note", threads }), save: async () => {}, rename: vi.fn(), delete: vi.fn()
  }, notes, run, vi.fn(), report, undefined, undefined, undefined, (note, _, reply) =>
    record(note, "comment", reply.agent!, reply.editRecord!));
  const actor = (source: "slash" | "comment", name: "slow" | "fast", agent: "pi" | "codex") => {
    const range = name === "slow" && !conflict ? { from: base.indexOf("evening"), to: base.length } : { from: 0, to: 7 };
    const thread: CommentThread = { id: name, messages: [], anchor: makeAnchor(base, range)! };
    const session = source === "slash" ? inline.openCompose(path, range) : undefined;
    if (!session) threads.push(thread);
    const owner = session ?? thread;
    applyNativeSession(owner, agent, { sessionId: name, status: "done" }, 0);
    const choice = { ...pi, agent };
    return { owner, send: (prompt: string = name, queue = false) => session
      ? inline.send(session.id, prompt, choice, queue) : comments.send(prompt, [], thread.id, choice, queue),
      queue: () => session ? inline.queueOf(session.id) : comments.queues.get(thread.id) };
  };
  try {
    const a = actor(slow, "slow", "pi"), b = actor(fast, "fast", "codex");
    await comments.open(path);
    const pending = a.send();
    await started.ready;
    if (conflict) await a.send("next", true);
    await b.send();
    expect(text).toBe(winning);
    finish.release();
    await pending;
    await Promise.all(writes);
    // Both snapshots and both write attempts go through the same note gate.
    expect(locked.mock.calls.every(([note]) => note === path)).toBe(true);
    expect(run.mock.calls.slice(0, 2).map(([job]) => [job.base, job.request.sessionId])).toEqual([[base, "slow"], [base, "fast"]]);
    expect(resumableNativeSession(a.owner, "pi")).toBe("slow");
    expect(resumableNativeSession(b.owner, "codex")).toBe("fast");
    const edit = a.owner.messages.find(item => item.editRecord?.proposed === later)?.editRecord
      ?? a.owner.messages.at(-1)?.editRecord;
    if (conflict) {
      expect(text).toBe(winning);
      expect(edit).toMatchObject({ status: "conflict", proposed: later });
      if (slow === "comment") {
        expect(a.queue()?.map(item => item.text) ?? []).toEqual([]);
        expect(run.mock.calls.some(([job]) => job.request.prompt === "next")).toBe(true);
      } else {
        expect(a.queue()?.map(item => item.text)).toEqual(["next"]);
      }
    } else {
      expect(text).toBe("dawn\nunchanged\nnoon");
      expect(edit).toMatchObject({ status: "applied", beforeApply: winning, appliedText: text });
    }
    const entries = (await history.snapshot(path)).entries;
    expect(entries.map(e => [e.source, e.engine])).toEqual(conflict
      ? [[fast, "codex"]] : [[fast, "codex"], [slow, "pi"]]);
    await authors.load(path);
    expect(authors.authors(path, text)).toEqual(["codex", undefined, conflict ? undefined : "pi"]);
    expect(report).not.toHaveBeenCalled();
  } finally {
    finish.release();
    comments.dispose();
    inline.dispose();
    board.dispose();
    await authors.dispose();
  }
});
