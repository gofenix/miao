import { expect, it, vi } from "vitest";
import { makeAnchor } from "../src/core/anchorEngine";
import { Comments, type DocExecutor, type NoteAccess } from "../src/core/comments";
import { InlineAgent } from "../src/core/inlineAgent";
import { NoteGate } from "../src/core/noteGate";
import { noteTitle } from "../src/core/noteTitle";
import { PresenceBoard } from "../src/core/presence";

function signal() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

const runtime = { agent: "pi" as const, model: "", thinking: "" };
const original = "alpha\nuntouched\nomega\n";

it.each(["comment", "inline", "rename", "human"] as const)(
  "serializes write and persistence across comments and inline without locking model turns (%s first)",
  async first => {
    const file = { path: "note.md", text: original };
    const other = { path: "other.md", text: original };
    const lookup = (path: string) => path === file.path ? file : path === other.path ? other : undefined;
    const saving = signal(), saved = signal(), commentStarted = signal(), inlineStarted = signal();
    const commentReady = signal(), inlineReady = signal();
    const events: string[] = [];
    const notes: NoteAccess = {
      gate: new NoteGate(lookup),
      read: async path => lookup(path)!.text,
      readTitle: async path => noteTitle(path),
      renameTitle: async () => {
        inline.renameNote(file.path, "renamed.md");
        return file.path = "renamed.md";
      },
      update: async (path, transform) => {
        const target = lookup(path)!;
        target.text = transform(target.text);
        if (target === file) events.push("write");
      },
      confirmPersisted: async (path, expected) => {
        if (lookup(path) === file) {
          events.push("save");
          saving.release();
          await saved.ready;
          events.push("confirmed");
        }
        return lookup(path)!.text === expected;
      }
    };
    const run: DocExecutor = async ({ request, base }) => {
      const answer = { status: "done" as const, text: "ok", segments: [] };
      if (request.prompt === "comment") {
        commentStarted.release();
        await commentReady.ready;
        return { ...answer, proposed: base.replace("alpha", "A"), proposedTitle: first === "rename" ? "renamed" : undefined };
      }
      if (request.prompt === "inline") {
        inlineStarted.release();
        await inlineReady.ready;
      }
      return { ...answer, proposed: base.replace("omega", "Z") };
    };
    const board = new PresenceBoard();
    const inline = new InlineAgent(notes, run, board, vi.fn(), () => runtime);
    const comments = new Comments({
      get: async () => undefined, save: async () => {}, rename: async () => {}, delete: async () => []
    }, notes, run, async () => {}, vi.fn());
    try {
      await comments.open(file.path);
      comments.startDraft(makeAnchor(original, { from: 0, to: 5 })!);
      const session = inline.openCompose(file.path, { from: 16, to: 21 });
      const comment = comments.send("comment", [], undefined, runtime);
      const writing = inline.send(session.id, "inline");
      await Promise.all([commentStarted.ready, inlineStarted.ready]);
      (first === "inline" ? inlineReady : commentReady).release();
      await saving.ready;
      (first === "inline" ? commentReady : inlineReady).release();
      // Another note can complete while the first is still waiting for disk.
      const independent = inline.openCompose(other.path, { from: 16, to: 21 });
      await inline.send(independent.id, "other");
      expect(other.text).toContain("Z");
      expect(events).toEqual(["write", "save"]);
      if (first === "human") file.text = file.text.replace("omega", "human edit");
      saved.release();
      await Promise.all([comment, writing]);
      const edit = comments.threads[0]!.messages.at(-1)?.editRecord;
      if (first === "human") {
        expect(file.text).toBe("A\nuntouched\nhuman edit\n");
        expect(edit?.status).toBe("conflict");
        expect(session.draft?.proposed).toContain("Z");
        expect(events).toEqual(["write", "save", "confirmed"]);
      } else {
        expect(events).toEqual(["write", "save", "confirmed", "write", "save", "confirmed"]);
        expect(edit?.status).toBe("applied");
        expect(session.editRecord?.status).toBe("applied");
        expect(file.text).toBe("A\nuntouched\nZ\n");
        if (first === "rename") expect(session.notePath).toBe("renamed.md");
      }
    } finally {
      saved.release();
      inlineReady.release();
      commentReady.release();
      comments.dispose();
      inline.dispose();
      board.dispose();
    }
  }
);

it("waits for manual conflict adoption to persist before reading the next turn", async () => {
  const saving = signal(), saved = signal();
  let text = original;
  const gate = new NoteGate();
  const read = vi.fn(async () => text);
  const board = new PresenceBoard();
  const execute = vi.fn<DocExecutor>(async () => ({ status: "done", text: "ok", segments: [] }));
  const inline = new InlineAgent({
    gate, read, readTitle: async () => "note", renameTitle: async path => path,
    update: async (_, transform) => { text = transform(text); },
    confirmPersisted: async (_, expected) => {
      saving.release();
      await saved.ready;
      return text === expected;
    }
  }, execute, board, vi.fn(), () => runtime);
  try {
    inline.restorePersisted("draft", {
      notePath: "note.md", base: original, current: original, proposed: "edited",
      prompt: "edit", range: { from: 0, to: original.length }
    });
    const applied = inline.resolveConflict("draft", "overwrite");
    await saving.ready;
    const next = inline.send(inline.openCompose("note.md", 2).id, "read");
    await gate.run("other.md", async () => {});
    expect(read).not.toHaveBeenCalled();
    saved.release();
    await Promise.all([applied, next]);
    expect(execute.mock.calls[0]?.[0].base).toBe("edited");
  } finally {
    saved.release();
    inline.dispose();
    board.dispose();
  }
});
