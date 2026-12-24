import { expect, it } from "vitest";
import type { NoteAccess } from "../src/core/comments";
import { InlineAgent, type InlineDraftStore } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";

it("refreshes stale previews without writing and reopens the latest draft after restart", async () => {
  const board = new PresenceBoard();
  const base = "A\nB\nC\n";
  const proposed = "AI\nB\nC\n";
  let body = "H2\nB\nC\n";
  let writes = 0;
  const notes: NoteAccess = {
    read: async () => body,
    readTitle: async () => "Note",
    renameTitle: async () => "Note.md",
    update: async (_, transform) => { body = transform(body); writes++; }
  };
  const saved = new Map<string, Parameters<InlineDraftStore["save"]>[1]>();
  const create = () => new InlineAgent(notes, async () => { throw new Error("unexpected run"); },
    board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }), undefined, undefined, undefined, {
      save: async (id, draft) => { saved.set(id, structuredClone(draft)); },
      remove: async id => { saved.delete(id); }
    });
  const inline = create();
  const session = inline.restorePersisted("id", {
    notePath: "Note.md", range: { from: 0, to: 1 }, prompt: "rewrite", base, current: "H1\nB\nC\n", proposed
  })!;
  inline.markConflictReviewed("id");
  const previews: string[] = [];
  inline.subscribe(() => previews.push(inline.conflictSummary("id")[0]?.currentText ?? ""));
  const clicks = await Promise.allSettled([inline.resolveConflict("id", "overwrite"), inline.resolveConflict("id", "overwrite")]);
  expect(clicks.map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect(previews).toEqual(["H2\n"]);
  expect(session.draft?.reviewedAt).toBeUndefined();
  expect(session.editRecord?.beforeApply).toBe(body);
  expect(saved.get("id")?.current).toBe(body);
  // The previous button can still receive clicks before the scheduled editor repaint.
  await expect(inline.resolveConflict("id", "overwrite", "H1\nB\nC\n")).rejects.toThrow("预览有更新");
  expect(writes).toBe(0);
  inline.dispose();

  const reopened = create();
  reopened.restorePersisted("id", saved.get("id")!);
  body = "H2\nB\nuser\n";
  await expect(reopened.resolveConflict("id", "overwrite")).rejects.toThrow("有更新");
  expect(writes).toBe(0);
  expect(saved.get("id")?.current).toBe(body);
  await reopened.resolveConflict("id", "overwrite", body);
  expect(body).toBe("AI\nB\nuser\n");
  expect(writes).toBe(1);
  expect(saved.has("id")).toBe(false);
  reopened.dispose();
  board.dispose();
});

it("keeps a legacy out-of-scope draft available to discard, never to write", async () => {
  const board = new PresenceBoard();
  const unexpected = async (): Promise<never> => { throw new Error("unexpected access"); };
  let removed = "";
  const inline = new InlineAgent({ read: unexpected, readTitle: unexpected, update: unexpected, renameTitle: unexpected },
    unexpected, board, unexpected, () => ({ agent: "pi", model: "", thinking: "" }), undefined, undefined, undefined,
    { save: unexpected, remove: async id => { removed = id; } });
  try {
    const s = inline.restorePersisted("legacy", { notePath: "n.md", base: "abc", current: "abc", proposed: "Xbc",
      prompt: "old", range: { from: 1, to: 2 } })!;
    expect(s.draft?.proposed).toBe("Xbc");
    expect(s.error).toContain("旧草稿已保留");
    await expect(inline.resolveConflict(s.id, "overwrite")).rejects.toThrow("旧草稿已保留");
    await inline.resolveConflict(s.id, "keep");
    expect(removed).toBe("legacy");
    expect(s.draft).toBeUndefined();
  } finally { inline.dispose(); board.dispose(); }
});

it("restores interrupted multi-site work, merges only on confirmation, and undoes the entire turn", async () => {
  const board = new PresenceBoard();
  const base = "one\nkeep\ntwo\nkeep\nthree";
  let doc = base;
  const notes: NoteAccess = { read: async () => doc, readTitle: async () => "n", renameTitle: async () => "n",
    update: async (_, transform) => { doc = transform(doc); } };
  let saved!: Parameters<InlineDraftStore["save"]>[1];
  const create = () => new InlineAgent(notes, async () => ({
    status: "stopped", text: "", segments: [], proposed: "ONE\nkeep\nTWO\nkeep\nthree"
  }), board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }), undefined, undefined, undefined,
  { save: async (_, draft) => { saved = structuredClone(draft); }, remove: async () => {} });
  const inline = create(), reopened = create();
  try {
    const s = inline.openCompose("n.md", { from: 9, to: 12 });
    await inline.send(s.id, "adjust");
    expect(doc).toBe(base);
    expect(s.phase).toBe("conflict");
    inline.dispose();
    const draft = reopened.restorePersisted(s.id, saved)!;
    expect(draft.draft?.readOnly).toBe(false);
    const latest = doc = "human\nkeep\ntwo\nkeep\nmanual";
    await expect(reopened.resolveConflict(s.id, "overwrite")).rejects.toThrow("有更新");
    expect(doc).toBe(latest);
    await reopened.resolveConflict(s.id, "overwrite", latest);
    expect(doc).toBe("ONE\nkeep\nTWO\nkeep\nmanual");
    expect(draft.anchor?.quote).toBe("TWO");
    await reopened.undo(s.id);
    expect(doc).toBe(latest);
  } finally { reopened.dispose(); board.dispose(); }
});

it("can discuss a restored draft without losing it or overwriting newer work", async () => {
  const board = new PresenceBoard();
  let body = "human\nkeep";
  const cleared: string[] = [];
  const received: (string | undefined)[] = [];
  const inline = new InlineAgent({
    read: async () => body, update: async (_, change) => { body = change(body); },
    readTitle: async () => "n", renameTitle: async () => "n.md"
  }, async ({ draft, request, base }) => {
    received.push(draft?.body);
    if (request.prompt === "offline") throw new Error("offline");
    const proposed = request.prompt === "unrelated" ? base.replace("keep", "KEEP") :
      request.prompt === "finish" ? base.replace("human", "finished") : base;
    return { text: "answer", status: "done", segments: [], proposed };
  }, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }), undefined, undefined, undefined,
  { save: async () => {}, remove: async id => { cleared.push(id); } });
  try {
    const s = inline.restorePersisted("id", { base: "old\nkeep", current: body, proposed: "draft\nkeep",
      notePath: "n.md", range: { from: 0, to: 3 }, prompt: "rewrite", wholeNote: true })!;
    await inline.send(s.id, "offline");
    await inline.send(s.id, "why?");
    expect(s.liveText).toBe("answer");
    expect(s.phase).toBe("done");
    expect(body).toBe("human\nkeep");
    expect(s.draft).toBeUndefined();
    expect(cleared).toEqual(["id"]);
    await inline.send(s.id, "unrelated");
    expect(body).toBe("human\nKEEP");
    await inline.send(s.id, "finish");
    expect(received.slice(0, 2)).toEqual(["draft\nkeep", "draft\nkeep"]);
    expect(received.slice(2)).toEqual([undefined, undefined]);
    expect(body).toBe("finished\nKEEP");
    expect(s.draft).toBeUndefined();
  } finally { inline.dispose(); board.dispose(); }
});
