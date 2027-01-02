/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, vi } from "vitest";
import type { DocJob, DocResult } from "../src/core/comments";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import { inlineAiEditorExtension } from "../src/editor/inlineAiExtension";

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });

async function mount() {
  let live!: DocJob["onLive"];
  const execute = vi.fn(({ request, onLive }: DocJob) => new Promise<DocResult>(resolve => {
    live = onLive;
    request.signal.addEventListener("abort", () => resolve({ status: "stopped", segments: [], text: "" }));
  }));
  const inline = new InlineAgent(
    { read: async () => "text", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() },
    execute, new PresenceBoard(), vi.fn(), () => ({ agent: "pi", model: "", thinking: "" })
  );
  const view = new EditorView({
    doc: "text", parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report: vi.fn() })]
  });
  const session = inline.openCompose("n.md", 0);
  const input = await vi.waitFor(() => {
    const el = view.dom.querySelector<HTMLTextAreaElement>(".miao-inline-input");
    if (!el) throw new Error("inline input");
    return el;
  });
  input.value = "start";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  const block = await vi.waitFor(() => {
    const el = view.dom.querySelector<HTMLElement>(".miao-inline-block");
    if (!el || !view.dom.querySelector(".miao-inline-stop")) throw new Error("running block");
    return el;
  });
  return {
    inline, view, session, block, live,
    input: () => view.dom.querySelector<HTMLTextAreaElement>(".miao-inline-input")!,
    destroy: () => { view.destroy(); view.dom.remove(); inline.dispose(); }
  };
}

function watchLayout(view: EditorView, block: HTMLElement) {
  const height = vi.fn(() => 80);
  Object.defineProperty(block, "offsetHeight", { configurable: true, get: height });
  const coords = vi.spyOn(view, "coordsAtPos");
  const scroll = vi.spyOn(view.scrollDOM, "scrollTop", "get");
  return { height, coords, scroll };
}

async function stream(q: Awaited<ReturnType<typeof mount>>, text: string) {
  q.live({ text, segments: [{ type: "text", text }] });
  await vi.waitFor(() => expect(q.view.dom.querySelector(".miao-inline-live-body")?.textContent).toBe(text));
}

it("skips layout reads when the inline input holds focus during stream updates", async () => {
  const q = await mount();
  try {
    const input = q.input();
    input.focus();
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const layout = watchLayout(q.view, q.block);
    q.view.scrollDOM.scrollTop = 48;
    await stream(q, "answer");
    expect(q.input()).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(layout.height).not.toHaveBeenCalled();
    expect(layout.coords).not.toHaveBeenCalled();
    expect(layout.scroll).not.toHaveBeenCalled();
    expect(q.view.scrollDOM.scrollTop).toBe(48);
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  } finally { q.destroy(); }
});

it("skips layout reads when focus is outside the note editor", async () => {
  const q = await mount();
  try {
    q.input().blur();
    document.body.appendChild(document.createElement("button")).focus();
    const layout = watchLayout(q.view, q.block);
    q.view.scrollDOM.scrollTop = 36;
    await stream(q, "away");
    expect(layout.height).not.toHaveBeenCalled();
    expect(layout.coords).not.toHaveBeenCalled();
    expect(layout.scroll).not.toHaveBeenCalled();
    expect(q.view.scrollDOM.scrollTop).toBe(36);
  } finally { q.destroy(); }
});

it("still compensates scroll when the note editor holds the caret", async () => {
  const q = await mount();
  try {
    q.input().blur();
    q.view.focus();
    expect(q.view.hasFocus).toBe(true);
    let reads = 0;
    Object.defineProperty(q.block, "offsetHeight", { configurable: true, get: () => (++reads === 1 ? 80 : 140) });
    vi.spyOn(q.block, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 20, 300, 60));
    vi.spyOn(q.view.scrollDOM, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 500));
    const coords = vi.spyOn(q.view, "coordsAtPos").mockReturnValue(new DOMRect(12, 400, 1, 20));
    q.view.scrollDOM.scrollTop = 100;
    await stream(q, "caret");
    expect(coords).toHaveBeenCalled();
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(q.view.scrollDOM.scrollTop).toBe(160);
  } finally { q.destroy(); }
});
