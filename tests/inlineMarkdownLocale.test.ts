/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, vi } from "vitest";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import { inlineAiEditorExtension } from "../src/editor/inlineAiExtension";
import { setLanguage } from "../src/i18n";

afterEach(() => setLanguage("zh"));

it.each(["zh", "en"])("renders a conflict reply once across %s progress updates and disposes Markdown", async locale => {
  setLanguage(locale);
  let note = "The station went quiet.";
  const report = vi.fn(), dispose = vi.fn();
  const spoken = locale === "zh" ? "我建议用月台。" : "I suggest platform.";
  const markdown = vi.fn((text: string, host: HTMLElement) => {
    host.textContent = text;
    return dispose;
  });
  const inline = new InlineAgent({
    read: async () => note, readTitle: async () => "n", renameTitle: vi.fn(),
    update: async (_, change) => { note = change(note); }
  }, async ({ base }) => {
    note = "I rewrote this.";
    return { status: "done", text: spoken, proposed: base.replace("station", "platform"),
      segments: [{ type: "thinking", text: "Checking" }, { type: "text", text: spoken }] };
  }, new PresenceBoard(), report, () => ({ agent: "pi", model: "", thinking: "" }));
  const view = new EditorView({ doc: note, parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report,
      ui: { attach: vi.fn(), remove: vi.fn(), report, markdown } })] });
  try {
    const session = inline.openCompose("n.md", { from: 0, to: note.length }, "", note);
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-inline-input")).toBeTruthy());
    await inline.send(session.id, "Edit this.");
    await vi.waitFor(() => expect(session.phase).toBe("conflict"));
    await vi.waitFor(() => expect(markdown).toHaveBeenCalledOnce());
    const body = () => view.dom.querySelector(".miao-inline-live-body")!;
    expect(body().textContent).toBe(spoken);
    const root = body().firstElementChild;
    for (const expanded of [true, false, true]) {
      inline.setExpanded(session.id, expanded);
      await vi.waitFor(() => expect(!!view.dom.querySelector(".miao-inline-work-content")).toBe(expanded));
      expect(body().firstElementChild).toBe(root);
      expect(body().textContent).toBe(spoken);
      expect(body().childNodes).toHaveLength(1);
    }
    expect(markdown).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
  } finally { view.destroy(); inline.dispose(); }
  expect(dispose).toHaveBeenCalledOnce();
});
