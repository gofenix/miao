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
    notePath: "Note.md", range: { from: 0, to: 0 }, prompt: "rewrite", base, current: "H1\nB\nC\n", proposed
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
