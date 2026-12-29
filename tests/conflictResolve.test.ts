import { describe, expect, it, vi } from "vitest";
import type { DocExecutor, NoteAccess } from "../src/core/comments";
import { InlineAgent } from "../src/core/inlineAgent";
import { conflictRegions, resolvePrefer } from "../src/core/threeWayMerge";
import { PresenceBoard } from "../src/core/presence";
function memoryNotes(initial: string): NoteAccess & { doc: string; versions: string[] } {
  const state = { doc: initial, versions: [initial] as string[] };
  return {
    get doc() { return state.doc; },
    set doc(value: string) { state.doc = value; },
    versions: state.versions,
    read: async () => state.doc,
    update: async (_path, transform) => {
      state.doc = transform(state.doc);
      state.versions.push(state.doc);
    },
    readTitle: async () => "Note",
    renameTitle: async () => "Note.md"
  };
}

describe("conflict boundaries", () => {
  it.each(["ours", "theirs"] as const)("preserves human inserts at both replacement edges when preferring %s", prefer => {
    const base = "A\nB\nC\n";
    const current = "humanA\nB\nbefore\nC\nafter\n";
    const proposed = "aiA\nB\naiC\n";
    const first = prefer === "ours" ? "humanA" : "aiA";
    expect(resolvePrefer(base, current, proposed, prefer).text).toBe(first + "\nB\nbefore\naiC\nafter\n");
  });

  it("excludes a boundary insert when adopting a replacement with an interior conflict", () => {
    const base = "A\nB\nC\n";
    const current = "insert\nA\nhumanB\nC\n";
    const proposed = "aiA\naiB\nC\n";
    expect(conflictRegions(base, current, proposed)[0]?.currentText).toBe("A\nhumanB\n");
    expect(resolvePrefer(base, current, proposed, "theirs").text).toBe("insert\naiA\naiB\nC\n");
  });

  it.each(["aiA\nB\nC\n", "A\naiB\nC\n"])("refuses ambiguous partial writes while previewing the full human hunk (%j)", proposed => {
    const base = "A\nB\nC\n";
    const current = "humanA\nhumanB\ninsert\nC\n";
    expect(conflictRegions(base, current, proposed)[0]?.currentText).toBe("humanA\nhumanB\ninsert\n");
    expect(resolvePrefer(base, current, proposed, "ours").text).toBe(current);
    expect(() => resolvePrefer(base, current, proposed, "theirs")).toThrow("无法安全映射");
  });

  it("previews both same-point insertions after an earlier human insertion", () => {
    const base = "A\nB\n";
    const current = "intro\nA\nfirst\nsecond\nB\n";
    const proposed = "A\nai\nB\n";
    expect(conflictRegions(base, current, proposed)).toEqual([{
      currentFrom: 3, currentTo: 4, currentText: "first\nsecond\n", proposedText: "ai\n", baseText: ""
    }]);
    expect(resolvePrefer(base, current, proposed, "theirs").text).toBe("intro\nA\nai\nB\n");
  });
});

describe("inline conflict resolvePrefer", () => {
  it("keeps non-overlapping human edits when adopting AI", async () => {
    const notes = memoryNotes("A\nB\nC\n");
    const board = new PresenceBoard();
    const execute: DocExecutor = async ({ base, onLive }) => {
      onLive({ text: "ok", segments: [] });
      // Human edits A (conflict) and B (safe) while agent proposes A' and leaves B/C.
      notes.doc = "A-human\nB-human\nC\n";
      return { status: "done", text: "ok", segments: [], proposed: "A-ai\nB\nC\n", sessionId: "s" };
    };
    const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
    const session = inline.beginCompose("n.md", { from: 0, to: 2 }, "edit");
    await inline.send(session.id, "rewrite A");
    expect(session.phase).toBe("conflict");
    expect(notes.doc).toBe("A-human\nB-human\nC\n");
    await inline.resolveConflict(session.id, "overwrite");
    expect(notes.doc).toBe("A-ai\nB-human\nC\n");
    expect(session.phase).toBe("done");
    expect(session.editRecord?.status).toBe("applied");
    inline.dispose();
    board.dispose();
  });

  it("adopts only the conflicting hunk, keeping adjacent human edits inside the block and anchoring the merge", async () => {
    const notes = memoryNotes("top\nA\nB\nend");
    const board = new PresenceBoard(), applied = vi.fn();
    const inline = new InlineAgent(notes, async ({ base }) => {
      notes.doc = "new top\nA-human\nB-human\nend!";
      return { status: "done", text: "", segments: [], proposed: base.replace("A", "A-ai") };
    }, board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }), applied);
    try {
      const session = inline.openCompose("n.md", { from: 4, to: 8 }, "", notes.doc);
      await inline.send(session.id, "rewrite A");
      expect(session.phase).toBe("conflict");
      const current = notes.doc;
      await inline.resolveConflict(session.id, "overwrite", current);
      const merged = "A-ai\nB-human\n";
      expect(notes.doc).toBe("new top\n" + merged + "end!");
      expect(session.range).toEqual({ from: 8, to: 8 + merged.length });
      expect(session.anchor?.quote).toBe(merged);
      expect(applied.mock.calls[0]![0].changed).toEqual([session.range]);
      await inline.undo(session.id);
      expect(notes.doc).toBe(current);
    } finally { inline.dispose(); board.dispose(); }
  });

  it("rejects stale adopt after the user edits again while viewing the conflict", async () => {
    const notes = memoryNotes("alpha\nbeta\n");
    const board = new PresenceBoard();
    const execute: DocExecutor = async ({ onLive }) => {
      onLive({ text: "x", segments: [] });
      notes.doc = "ALPHA\nbeta\n";
      return { status: "done", text: "x", segments: [], proposed: "alpha!\nbeta\n", sessionId: "s" };
    };
    const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "codex", model: "", thinking: "" }));
    const session = inline.beginCompose("n.md", { from: 0, to: 5 }, "rewrite");
    await inline.send(session.id, "rewrite");
    expect(session.phase).toBe("conflict");
    notes.doc = "ALPHA\nbeta\nedited-after-review\n";
    await expect(inline.resolveConflict(session.id, "overwrite")).rejects.toThrow("有更新");
    expect(notes.doc).toContain("edited-after-review");
    inline.dispose();
    board.dispose();
  });

  it("preserves prompt on stop and supports resumeCompose / undo after apply", async () => {
    let doc = "one\ntwo\n";
    const notes: NoteAccess = {
      read: async () => doc,
      update: async (_p, transform) => { doc = transform(doc); },
      readTitle: async () => "Note",
      renameTitle: async () => "Note.md"
    };
    const board = new PresenceBoard();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const execute: DocExecutor = async ({ onLive, request, base }) => {
      onLive({ text: "…", segments: [] });
      await gate;
      if (request.signal.aborted) throw new DOMException("已停止", "AbortError");
      return { status: "done", text: "done", segments: [], proposed: "ONE\ntwo\n", sessionId: "s" };
    };
    const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "claude", model: "", thinking: "" }));
    const session = inline.beginCompose("n.md", { from: 0, to: 3 }, "make one loud");
    const pending = inline.send(session.id, "make one loud");
    inline.stop(session.id);
    release();
    await pending;
    expect(session.phase).toBe("stopped");
    expect(session.prompt).toBe("make one loud");
    inline.resumeCompose(session.id);
    expect(session.phase).toBe("compose");
    expect(session.prompt).toBe("");
    expect(session.messages[0]?.text).toBe("make one loud");

    const execute2: DocExecutor = async ({ onLive }) => {
      onLive({ text: "ok", segments: [] });
      return { status: "done", text: "ok", segments: [], proposed: "ONE\ntwo\n", sessionId: "s2" };
    };
    const inline2 = new InlineAgent(notes, execute2, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
    const done = inline2.beginCompose("n.md", { from: 0, to: 3 }, "apply");
    await inline2.send(done.id, "apply");
    expect(done.phase).toBe("done");
    expect(doc).toBe("ONE\ntwo\n");
    doc = "ONE\ntwo\nhuman-after\n";
    await inline2.undo(done.id);
    expect(doc).toBe("one\ntwo\nhuman-after\n");
    expect(done.editRecord?.reverted).toBe(true);
    inline.dispose();
    inline2.dispose();
    board.dispose();
  });

  it("keeps a recoverable draft when EOF human edits conflict with /ai, and persists it", async () => {
    const notes = memoryNotes("tail\n");
    const board = new PresenceBoard();
    const saved: string[] = [];
    const drafts = {
      save: async (id: string) => { saved.push("save:" + id); },
      remove: async (id: string) => { saved.push("rm:" + id); }
    };
    const execute: DocExecutor = async ({ onLive, base }) => {
      onLive({ text: "ok", segments: [] });
      notes.doc = base + "\n其他的呢\n";
      return { status: "done", text: "ok", segments: [], proposed: base + "\n```mermaid\nmindmap\n  root((x))\n```\n", sessionId: "s" };
    };
    const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }), undefined, undefined, undefined, drafts);
    const session = inline.beginCompose("n.md", { from: 5, to: 5 }, "画个图");
    await inline.send(session.id, "画个图");
    expect(session.phase).toBe("conflict");
    expect(session.draft?.proposed).toContain("mindmap");
    expect(notes.doc).toContain("其他的呢");
    expect(notes.doc).not.toContain("mindmap");
    expect(saved.some(item => item.startsWith("save:"))).toBe(true);
    inline.dispose();
    board.dispose();
  });

  it("still writebacks after the teal session was removed mid-run", async () => {
    const notes = memoryNotes("hello\n");
    const board = new PresenceBoard();
    let sessionId = "";
    const execute: DocExecutor = async ({ onLive, base }) => {
      onLive({ text: "ok", segments: [] });
      // Simulate chrome dismiss / drop while the agent is finishing.
      inline.sessions.delete(sessionId);
      return { status: "done", text: "ok", segments: [], proposed: base.replace("hello", "HELLO"), sessionId: "s" };
    };
    const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
    const session = inline.beginCompose("n.md", { from: 0, to: 5 }, "loud");
    sessionId = session.id;
    await inline.send(session.id, "loud");
    expect(notes.doc).toBe("HELLO\n");
    expect(inline.sessions.get(sessionId)?.phase).toBe("done");
    expect(inline.sessions.get(sessionId)?.editRecord?.status).toBe("applied");
    inline.dispose();
    board.dispose();
  });

  it("does not mark applied when the note read-back does not match the merge", async () => {
    const notes = memoryNotes("a\n");
    const board = new PresenceBoard();
    const execute: DocExecutor = async ({ onLive, base }) => {
      onLive({ text: "ok", segments: [] });
      return { status: "done", text: "ok", segments: [], proposed: "b\n", sessionId: "s" };
    };
    const flaky: NoteAccess = {
      read: async () => notes.doc,
      update: async (_p, transform) => {
        // Pretend the editor accepted the transform, then an external reload reverted it.
        transform(notes.doc);
        notes.doc = "a\n";
      },
      readTitle: async () => "Note",
      renameTitle: async () => "Note.md"
    };
    const inline = new InlineAgent(flaky, execute, board, () => {}, () => ({ agent: "codex", model: "", thinking: "" }));
    const session = inline.beginCompose("n.md", { from: 0, to: 1 }, "edit");
    await inline.send(session.id, "edit");
    expect(session.phase).toBe("conflict");
    expect(session.editRecord?.status).toBe("conflict");
    expect(session.draft?.proposed).toBe("b\n");
    inline.dispose();
    board.dispose();
  });

  it("does not auto-write error / length / stopped partials — parks a recoverable draft instead", async () => {
    const notes = memoryNotes("base\n");
    const board = new PresenceBoard();
    const saved: string[] = [];
    const drafts = {
      save: async (id: string) => { saved.push("save:" + id); },
      remove: async (id: string) => { saved.push("rm:" + id); }
    };

    const errorExec: DocExecutor = async ({ onLive, base }) => {
      onLive({ text: "half", segments: [] });
      return {
        status: "error", text: "half", segments: [], error: "Pi turn ended with length.",
        proposed: base + "INCOMPLETE\n", sessionId: "s"
      };
    };
    const inline = new InlineAgent(notes, errorExec, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }),
      undefined, undefined, undefined, drafts);
    const session = inline.beginCompose("n.md", { from: 5, to: 5 }, "draw");
    await inline.send(session.id, "draw");
    expect(notes.doc).toBe("base\n");
    expect(session.phase).toBe("conflict");
    expect(session.draft?.proposed).toContain("INCOMPLETE");
    expect(session.error).toMatch(/未写入|可恢复|未完成/);
    expect(saved.some(item => item.startsWith("save:"))).toBe(true);
    inline.dispose();

    // Active stop after a staged scratch delta: still no writeback.
    const notes2 = memoryNotes("keep\n");
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const stopExec: DocExecutor = async ({ onLive, request, base }) => {
      onLive({ text: "…", segments: [] });
      markStarted();
      await gate;
      return {
        status: request.signal.aborted ? "stopped" : "done",
        text: "…", segments: [],
        proposed: base + (request.signal.aborted ? "partial\n" : "full\n"),
        sessionId: "s2"
      };
    };
    const inline2 = new InlineAgent(notes2, stopExec, board, () => {}, () => ({ agent: "claude", model: "", thinking: "" }),
      undefined, undefined, undefined, drafts);
    const stopped = inline2.beginCompose("n.md", { from: 5, to: 5 }, "stop me");
    const pending = inline2.send(stopped.id, "stop me");
    await started;
    inline2.stop(stopped.id);
    release();
    await pending;
    expect(notes2.doc).toBe("keep\n");
    expect(stopped.phase).toBe("conflict");
    expect(stopped.draft?.proposed).toContain("partial");
    inline2.dispose();
    board.dispose();
  });

  it("marks done with a clear no-change state and clears any prior draft", async () => {
    const notes = memoryNotes("same\n");
    const board = new PresenceBoard();
    const ops: string[] = [];
    const drafts = {
      save: async (id: string) => { ops.push("save:" + id); },
      remove: async (id: string) => { ops.push("rm:" + id); }
    };
    const execute: DocExecutor = async ({ onLive, base }) => {
      onLive({ text: "no edit", segments: [] });
      return { status: "done", text: "no edit", segments: [], proposed: base, sessionId: "s" };
    };
    const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }),
      undefined, undefined, undefined, drafts);
    const session = inline.beginCompose("n.md", { from: 0, to: 0 }, "noop");
    await inline.send(session.id, "noop");
    expect(session.phase).toBe("done");
    expect(session.error).toBeUndefined();
    expect(session.draft).toBeUndefined();
    expect(session.editRecord).toBeUndefined();
    expect(notes.doc).toBe("same\n");
    expect(ops.some(item => item.startsWith("rm:"))).toBe(true);
    inline.dispose();
    board.dispose();
  });

  it("parks direct Claude corrections until the stopped draft is resolved", async () => {
    const notes = memoryNotes("A\n");
    const board = new PresenceBoard();
    const seen: string[] = [];
    let releaseFirst!: () => void;
    let markStarted!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const execute: DocExecutor = async ({ onLive, request, base }) => {
      const prompt = request.prompt;
      onLive({ text: "…", segments: [] });
      if (prompt.includes("纠正")) {
        seen.push(base);
        return {
          status: "done", text: "fixed", segments: [],
          proposed: base.replace("A", "A-fixed"), sessionId: "s2"
        };
      }
      // First turn is inside execute (past the pre-execute abort check).
      markStarted();
      await firstGate;
      return {
        status: request.signal.aborted ? "stopped" : "done",
        text: "old", segments: [], proposed: base + "OLD\n", sessionId: "s"
      };
    };
    const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "claude", model: "", thinking: "" }));
    const session = inline.beginCompose("n.md", { from: 0, to: 2 }, "fix");
    const pending = inline.send(session.id, "fix");
    await started;
    await expect(inline.steer(session.id, "纠正：只要 A-fixed")).resolves.toBeUndefined();
    releaseFirst();
    await pending;
    expect(session.phase).toBe("conflict");
    expect(session.draft?.proposed).toBe("A\nOLD\n");
    expect(notes.doc).toBe("A\n");
    expect(seen).toEqual([]);
    const queued = inline.queueOf(session.id)[0]!;
    expect(queued.text).toBe("纠正：只要 A-fixed");
    expect(inline.queuedAction(session.id, queued.id)).toBeUndefined();
    await inline.resolveConflict(session.id, "keep");
    expect(session.error).toBeUndefined();
    await inline.promoteQueued(session.id, queued.id);
    await vi.waitFor(() => expect(session.phase).toBe("done"), { interval: 1 });
    expect(notes.doc).toBe("A-fixed\n");
    expect(notes.doc).not.toContain("OLD");
    expect(seen[0]).toBe("A\n"); // correction saw the original, not OLD
    expect(session.phase).toBe("done");
    inline.dispose();
    board.dispose();
  });

  it("serializes pending.json save/remove so concurrent writes do not clobber", async () => {
    const { Serial } = await import("../src/core/storage");
    const io = new Serial();
    let file: Record<string, { v: number }> = {};
    const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    const save = (id: string, v: number) => io.run(async () => {
      const all = { ...file };
      await delay(5);
      all[id] = { v };
      file = all;
    });
    const remove = (id: string) => io.run(async () => {
      const all = { ...file };
      await delay(5);
      delete all[id];
      file = all;
    });
    await Promise.all([save("a", 1), save("b", 2), remove("a"), save("c", 3)]);
    expect(file).toEqual({ b: { v: 2 }, c: { v: 3 } });
    expect(file).not.toHaveProperty("a");
  });

  it("uses confirmPersisted at the apply boundary and keeps a draft when it fails", async () => {
    const notes = memoryNotes("x\n");
    const board = new PresenceBoard();
    const execute: DocExecutor = async ({ onLive }) => {
      onLive({ text: "ok", segments: [] });
      return { status: "done", text: "ok", segments: [], proposed: "y\n", sessionId: "s" };
    };
    const access: NoteAccess = {
      read: async () => notes.doc,
      update: async (_p, transform) => { notes.doc = transform(notes.doc); },
      readTitle: async () => "Note",
      renameTitle: async () => "Note.md",
      confirmPersisted: async () => false
    };
    const inline = new InlineAgent(access, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
    const session = inline.beginCompose("n.md", { from: 0, to: 1 }, "edit");
    await inline.send(session.id, "edit");
    // update ran, but persistence check failed → conflict draft, not success toast.
    expect(session.phase).toBe("conflict");
    expect(session.editRecord?.status).toBe("conflict");
    expect(session.draft?.proposed).toBe("y\n");
    inline.dispose();
    board.dispose();
  });

  it("passes a zero-width insertion anchor into doc context for blank-line slash", async () => {
    const notes = memoryNotes("head\n\ntail\n");
    const board = new PresenceBoard();
    let saw: { status?: string; range?: { from: number; to: number } } | undefined;
    const at = "head\n".length; // empty line between head and tail
    const execute: DocExecutor = async ({ thread, onLive, base }) => {
      const { resolveAnchor } = await import("../src/core/anchorEngine");
      saw = resolveAnchor(thread.anchor, base);
      onLive({ text: "ok", segments: [] });
      return { status: "done", text: "ok", segments: [], proposed: base, sessionId: "s" };
    };
    const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
    const session = inline.beginCompose("n.md", { from: at, to: at }, "slash");
    await inline.send(session.id, "slash");
    expect(saw).toEqual({ status: "anchored", range: { from: at, to: at } });
    expect(session.phase).toBe("done");
    inline.dispose();
    board.dispose();
  });
});

describe("inline writing targets", () => {
  it.each([
    { doc: "hello world", from: 3, to: 3 },
    { doc: "hello world\n", from: 12, to: 12 },
    { doc: "hello world", from: 2, to: 5 },
    { doc: "abc\ndef\nghi", from: 2, to: 9 }
  ])("sends exact offsets $from…$to and never snaps back to the line start", async ({ doc, from, to }) => {
    const notes = memoryNotes(doc);
    const board = new PresenceBoard();
    const calls: Parameters<DocExecutor>[0][] = [];
    const execute: DocExecutor = async job => {
      calls.push(job);
      return { status: "done", text: "ok", segments: [], proposed: doc.slice(0, from) + "!" + doc.slice(to) };
    };
    const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
    const session = inline.openCompose("n.md", { from, to });
    const pending = inline.send(session.id, "write");
    expect(board.get(session.id)?.range).toEqual({ from, to: from });
    await pending;
    expect(calls[0]?.thread.anchor).toMatchObject({ offsetHint: from, quote: doc.slice(from, to),
      prefix: doc.slice(0, from), suffix: doc.slice(to) });
    expect(session.phase).toBe("done");
    expect(session.range).toEqual({ from, to: from + 1 });
    inline.dispose();
    board.dispose();
  });

  it("maps an edited selection and falls back to its caret when the selection disappears", async () => {
    const notes = memoryNotes("abXYZde");
    const board = new PresenceBoard();
    const calls: Parameters<DocExecutor>[0][] = [];
    const execute: DocExecutor = async job => {
      calls.push(job);
      return { status: "done", text: "ok", segments: [], proposed: job.base };
    };
    const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
    const session = inline.openCompose("n.md", 2, "draft");
    expect(inline.openCompose("n.md", { from: 2, to: 5 })).toBe(session);
    expect(session.prompt).toBe("draft");
    inline.mapNote("n.md", [{ from: 0, to: 0, insert: "!" }]);
    inline.mapNote("n.md", [{ from: 4, to: 5, insert: "yz" }]);
    expect(session.range).toEqual({ from: 3, to: 7 });
    notes.doc = "!abXyzZde";
    await inline.send(session.id, "write");
    expect(calls[0]?.thread.anchor).toMatchObject({ offsetHint: 3, quote: "XyzZ" });
    const next = inline.openCompose("n.md", { from: 3, to: 7 });
    inline.mapNote("n.md", [{ from: 3, to: 7, insert: "" }]);
    notes.doc = "!abde";
    await inline.send(next.id, "write");
    expect(calls[1]?.thread.anchor).toMatchObject({ offsetHint: 3, quote: "", prefix: "!ab", suffix: "de" });
    inline.dispose();
    board.dispose();
  });
});

it("keeps inline steering, one-shot mentions, queued turns and later selector changes separate", async () => {
  const notes = memoryNotes("A\n");
  const board = new PresenceBoard();
  const pi = { agent: "pi" as const, model: "first", thinking: "low" };
  const claude = { agent: "claude" as const, model: "sonnet", thinking: "high" };
  const seen: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const inline = new InlineAgent(notes, async ({ request }) => {
    seen.push(request.runtime);
    if (seen.length === 1) await gate;
    return { status: "done", text: "done", segments: [] };
  }, board, () => {}, () => pi);
  const { id } = inline.beginCompose("n.md", { from: 0, to: 0 }, "edit");
  try {
    inline.setRuntime(id, claude);
    inline.setRuntime(id, { agent: "pi" });
    const first = inline.send(id, "edit");
    expect(inline.canSteer(id, "more")).toBe(true);
    inline.setRuntime(id, { thinking: "high" });
    expect(inline.canSteer(id, "more")).toBe(false);
    await expect(inline.steer(id, "more")).rejects.toThrow("无法补充");
    await inline.send(id, "second", undefined, true);
    await inline.send(id, "@Claude third", undefined, true);
    inline.setRuntime(id, { model: "later" });
    release();
    await first;
    expect(seen).toEqual([pi, { ...pi, thinking: "high" }, claude]);
    expect(inline.sessions.get(id)?.runtime).toEqual({ ...pi, model: "later", thinking: "high" });
  } finally { inline.dispose(); board.dispose(); }
});

it("keeps an unsent follow-up across streaming, a queued write, and a model change after an answer", async () => {
  const notes = memoryNotes("A");
  const board = new PresenceBoard();
  const calls: Parameters<DocExecutor>[0][] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const inline = new InlineAgent(notes, async job => {
    calls.push(job);
    if (calls.length === 1) await gate;
    return { status: "done", text: "reply", segments: [], proposed: "B", sessionId: "native" };
  }, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
  try {
    const session = inline.openCompose("n.md", { from: 0, to: 1 });
    const { id } = session;
    const first = inline.send(id, "write");
    const paint = vi.fn();
    inline.subscribe(paint);
    inline.updateCompose(id, "a");
    inline.updateCompose(id, "ask");
    expect(paint).not.toHaveBeenCalled();
    expect(session.prompt).toBe("write");
    await inline.send(id, "ask", undefined, true);
    expect(session.inputDraft).toBeUndefined();
    inline.updateCompose(id, "another");
    release();
    await first;
    expect(session.messages[1]?.editRecord?.status).toBe("applied");
    expect(session.editRecord).toBeUndefined();
    expect(session.quiet).toBeFalsy();
    expect(session.prompt).toBe("ask");
    expect(inline.openCompose("n.md", 0)).toBe(session);
    expect(session.inputDraft).toBe("another");
    inline.setRuntime(id, { model: "next" });
    await inline.send(id, "another");
    expect(calls[2]?.request).toMatchObject({ sessionId: "native", prompt: "another", runtime: { model: "next" } });
    expect(session.inputDraft).toBeUndefined();
    expect(session.messages).toHaveLength(6);
    await inline.undo(id, session.messages[1]?.editRecord);
    expect(notes.doc).toBe("A");
  } finally { inline.dispose(); board.dispose(); }
});

it.each(["ack", "edited", "failed"] as const)("waits for direct steering and protects newer inputs (%s)", async outcome => {
  const board = new PresenceBoard();
  let finish!: () => void, ack!: () => void, ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const turn = new Promise<void>(resolve => { finish = resolve; });
  const receipt = new Promise<void>(resolve => { ack = resolve; });
  const deliver = vi.fn(async () => {
    await receipt;
    if (outcome === "failed") throw new Error("rejected");
  });
  const inline = new InlineAgent(memoryNotes("A"), async ({ request }) => {
    request.steering!.send = deliver;
    ready();
    await turn;
    return { status: "done", text: "reply", segments: [], sessionId: "pi-id" };
  }, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
  try {
    const session = inline.openCompose("n.md", 0);
    const { id } = session;
    const pending = inline.send(id, "ask");
    await started;
    inline.updateCompose(id, "extra");
    const sending = inline.steer(id, "extra");
    await expect(inline.steer(id, "extra")).rejects.toThrow();
    await expect(inline.send(id, "extra", undefined, true)).rejects.toThrow();
    if (outcome === "edited") {
      inline.updateCompose(id, "other");
      inline.updateCompose(id, "extra");
    }
    finish();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(session.phase).toBe("running");
    ack();
    if (outcome === "failed") await expect(sending).rejects.toThrow("rejected");
    else await sending;
    await pending;
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(session.inputDraft).toBe(outcome === "ack" ? undefined : "extra");
    expect(session.runtimeSessions?.pi?.count).toBe(outcome === "failed" ? 2 : 3);
    expect(session.messages.at(-1)?.role).toBe("assistant");
  } finally { inline.dispose(); board.dispose(); }
});

it("does not hide a write with a follow-up, or drop a conflict on reopen or retry", async () => {
  const board = new PresenceBoard();
  const inline = new InlineAgent(memoryNotes("A"), async ({ request }) => ({
    status: request.prompt === "write" ? "done" : "stopped", text: "", segments: [],
    proposed: request.prompt === "write" ? "B" : "C"
  }), board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
  try {
    const session = inline.openCompose("n.md", { from: 0, to: 1 });
    const { id } = session;
    const first = inline.send(id, "write");
    inline.updateCompose(id, "change again");
    await first;
    expect(session.quiet).toBeFalsy();
    inline.resumeCompose(id);
    expect(session.prompt).toBe("change again");
    expect(session.turnStartedAt).toBeDefined();
    const second = inline.send(id, session.prompt);
    await inline.send(id, "later", undefined, true);
    inline.updateCompose(id, "unsent");
    await second;
    expect(inline.openCompose("n.md", 0)).toBe(session);
    inline.resumeCompose(id);
    await inline.send(id, "follow up");
    expect(session.phase).toBe("conflict");
    expect(session.inputDraft).toBe("unsent");
    expect(session.draft?.proposed).toBe("C");
    expect(inline.queueOf(id)[0]?.text).toBe("later");
    await inline.resolveConflict(id, "overwrite");
    expect(session.error).toBeUndefined();
    expect(session.quiet).toBeFalsy();
    expect(session.inputDraft).toBe("unsent");
  } finally { inline.dispose(); board.dispose(); }
});

it("does not resurrect a deleted note on late completion", async () => {
  const notes = memoryNotes("hello");
  const board = new PresenceBoard();
  const saved = vi.fn(async () => {});
  const inline = new InlineAgent(notes, async () => {
    inline.forgetNote("folder");
    return { status: "done", text: "finished", segments: [], proposed: "HELLO" };
  }, board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }), undefined, undefined, undefined,
    { save: saved, remove: async () => {} });
  try {
    const session = inline.beginCompose("folder/n.md", { from: 0, to: 5 }, "rewrite");
    await inline.send(session.id, "rewrite");
    expect(inline.sessions.has(session.id)).toBe(false);
    expect(saved).not.toHaveBeenCalled();
    expect(notes.doc).toBe("hello");
  } finally { inline.dispose(); board.dispose(); }
});

it("does not undo an inline edit in a new note reusing a deleted path", async () => {
  const notes = memoryNotes("hello");
  const board = new PresenceBoard();
  const inline = new InlineAgent(notes, async () => ({ status: "done", text: "ok", segments: [], proposed: "HELLO" }),
    board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }));
  try {
    const session = inline.beginCompose("n.md", { from: 0, to: 5 }, "rewrite");
    await inline.send(session.id, "rewrite");
    expect(notes.doc).toBe("HELLO");
    const undo = inline.undo(session.id);
    inline.forgetNote("n.md");
    notes.doc = "HELLO";
    await expect(undo).rejects.toThrow("未撤销");
    expect(notes.doc).toBe("HELLO");
    expect(session.editRecord?.reverted).toBe(false);
  } finally { inline.dispose(); board.dispose(); }
});
