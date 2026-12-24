import { expect, it, vi } from "vitest";
import { InlineAgent, type InlineAppliedNotice } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import type { AppliedEditBoard } from "../src/core/appliedEdits";
import { Window } from "happy-dom";
import { Text } from "@codemirror/state";
import { loadPlugin } from "./pluginHost";

it("keeps a real host receipt across a long follow-up draft, then drops it on dispatch", async () => {
  const Plugin = await loadPlugin();
  vi.useFakeTimers();
  vi.stubGlobal("document", { querySelectorAll: () => [] });
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  vi.stubGlobal("HTMLTextAreaElement", class {});
  const host = new Plugin() as {
    inline: InlineAgent; applied: AppliedEditBoard; syncInlineReceipts: () => void;
    showInlineEdit(notice: InlineAppliedNotice): void; findEditor: () => undefined;
  };
  const board = new PresenceBoard();
  let body = "old";
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  host.findEditor = () => undefined;
  const record = host.applied.record.bind(host.applied);
  vi.spyOn(host.applied, "record").mockImplementationOnce(entry => {
    record(entry);
    throw new Error("editor closed during receipt rendering");
  });
  const inline = host.inline = new InlineAgent({
    read: async () => body, update: async (_, change) => { body = change(body); },
    readTitle: async () => "note", renameTitle: vi.fn()
  }, async () => ({ status: "done", text: "done", proposed: "new", segments: [] }),
  board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }), notice => host.showInlineEdit(notice));
  inline.subscribe(host.syncInlineReceipts);
  try {
    const session = inline.openCompose("n.md", { from: 0, to: 3 }, "", body);
    const id = "slash:" + session.id;
    await inline.send(session.id, "write");
    expect(warn).toHaveBeenCalledOnce();
    expect(session.phase).toBe("done");
    expect(session.draft).toBeUndefined();
    expect(body).toBe("new");
    vi.advanceTimersByTime(29 * 60_000);
    host.applied.get(id)!.actions.continueAdjust();
    expect(host.applied.get(id)?.hidden).toBe(true);
    vi.advanceTimersByTime(31 * 60_000);
    inline.cancelCompose(session.id);
    expect(host.applied.get(id)?.hidden).toBe(false);
    vi.advanceTimersByTime(29 * 60_000);
    host.applied.get(id)!.actions.continueAdjust();
    inline.updateCompose(session.id, "draft");
    inline.cancelCompose(session.id);
    vi.advanceTimersByTime(31 * 60_000);
    host.applied.get(id)!.actions.continueAdjust();
    expect(session.prompt).toBe("draft");
    await inline.send(session.id, "ask");
    expect(host.applied.get(id)).toBeUndefined();

    body = "old";
    const undo = inline.openCompose("undo.md", { from: 0, to: 3 }, "", body);
    await inline.send(undo.id, "write again");
    await host.applied.get("slash:" + undo.id)!.actions.undo!();
    expect(body).toBe("old");
    expect(host.applied.get("slash:" + undo.id)).toBeUndefined();

    const last = inline.openCompose("last.md", { from: 0, to: 3 }, "", body);
    await inline.send(last.id, "last write");
    expect(host.applied.get("slash:" + last.id)).toBeDefined();
    vi.advanceTimersByTime(31 * 60_000);
    expect(inline.sessions.has(last.id)).toBe(false);
    expect(host.applied.get("slash:" + last.id)).toBeUndefined();
  } finally {
    vi.unstubAllGlobals(); inline.dispose(); board.dispose(); host.applied.dispose(); warn.mockRestore(); vi.useRealTimers();
  }
});

it("keeps multi-edit silent and jumps from the companion only when requested", async () => {
  const Plugin = await loadPlugin();
  const win = new Window();
  vi.useFakeTimers();
  vi.stubGlobal("document", win.document);
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  vi.stubGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
  vi.stubGlobal("CSS", win.CSS);
  const host = new Plugin();
  const board = new PresenceBoard();
  const dispatch = vi.fn();
  let body = "";
  const cm = { get state() { return { doc: Text.of(body.split("\n")) }; }, dispatch };
  host.findEditor = () => ({ cm, offsetToPos: vi.fn(), scrollIntoView: vi.fn() });
  host.openEditLocation = vi.fn();
  let draft = false, queued = false;
  const inline: InlineAgent = host.inline = new InlineAgent({
    read: async () => body, update: async (_, change) => { body = change(body); },
    readTitle: async () => "note", renameTitle: vi.fn()
  }, async () => {
    if (draft) inline.updateCompose(session.id, "unfinished");
    if (queued && session.prompt !== "next") await inline.send(session.id, "next", undefined, true);
    return { status: "done", text: "done", proposed: "A\nunchanged\nZ", segments: session.notePath === "viewProcess.md" ? [{ type: "thinking", text: "reviewing" }] : [] };
  }, board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }),
  notice => host.showInlineEdit(notice));
  inline.subscribe(host.syncInlineReceipts);
  let session: ReturnType<InlineAgent["openCompose"]>;
  try {
    for (const action of ["jump", "continueAdjust", "viewProcess", "undo", "draft", "queue"] as const) {
      body = "a\nunchanged\nz";
      draft = action === "draft";
      queued = action === "queue";
      session = inline.openCompose(action + ".md", { from: 0, to: 1 }, "", body);
      await inline.send(session.id, "change two places");
      expect(win.document.body.lastElementChild).toBeNull();
      expect(dispatch).not.toHaveBeenCalled();
      const receipt = (host.applied as AppliedEditBoard).get("slash:" + session.id)!;
      if (action === "queue") {
        expect(session.prompt).toBe("next");
      } else if (action === "draft") {
        expect(session.inputDraft).toBe("unfinished");
        expect(receipt.hidden).toBe(true);
      } else if (action === "jump") {
        expect(receipt.actions.viewProcess).toEqual(expect.any(Function));
        expect(receipt.ranges.length).toBe(2);
        await host.jumpToFinding({ kind: "slash", path: session.notePath, target: session.id });
        expect(dispatch).toHaveBeenCalledOnce();
        dispatch.mockClear();
      } else {
        await receipt.actions[action]!();
        expect(host.applied.get(receipt.id)?.hidden ?? true).toBe(true);
      }
    }
  } finally {
    inline.dispose(); board.dispose(); host.applied.dispose();
    vi.unstubAllGlobals(); vi.useRealTimers(); await win.happyDOM.close();
  }
});

it("offers keyboard access to the newest visible edit in just the active note", async () => {
  const Plugin = await loadPlugin();
  const host = new Plugin();
  const dispatch = vi.fn();
  const cm = { state: { doc: Text.of(["first", "prior", "last"]) }, dispatch };
  host.app = { workspace: { getActiveFile: () => ({ path: "note.md" }) } };
  host.findEditor = () => ({ cm });
  const board: AppliedEditBoard = host.applied;
  try {
    expect(host.latestReceipt(true)).toBe(false);
    const entry = board.record({ id: "slash:first", source: "slash", author: "Pi", agent: "pi", notePath: "note.md",
      ranges: [{ from: 0, to: 3 }], actions: { viewProcess: vi.fn(), continueAdjust: vi.fn() } });
    board.record({ ...entry, source: "comment", id: "comment:latest", ranges: [{ from: 12, to: 16 }] });
    board.record({ ...entry, id: "slash:draft", hidden: true });
    board.record({ ...entry, id: "slash:elsewhere", notePath: "other.md" });
    expect(host.latestReceipt(true)).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    host.latestReceipt(false);
    expect(dispatch.mock.calls[0]![0].effects[1].value).toEqual({ id: "comment:latest", first: 3, focus: true });
  } finally { board.dispose(); }
});
