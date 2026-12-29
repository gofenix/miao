/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { DocJob, DocResult } from "../src/core/comments";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import { message, type Attachment } from "../src/core/types";
import { VaultChat } from "../src/core/vaultChatRunner";
import { inlineAiEditorExtension } from "../src/editor/inlineAiExtension";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { ChatView } from "../src/ui/chat";
import { Composer, type HistoryEntry } from "../src/ui/composer";
import { atLineEdge, codeTokens, isLongPaste, refoldText, unfoldText } from "../src/ui/quoteDraft";
import { setCaret } from "../src/ui/quoteEditor";
import { Draft, DraftStore, refill, type UIActions } from "../src/ui/shared";

const host = document.createElement("div");
afterEach(() => { act(() => render(null, host)); host.remove(); document.body.replaceChildren(); });

const image: Attachment = { path: "attachments/0a1b.png", name: "shot.png" };
const long = Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 行`).join("\n");

function actions(): UIActions {
  return { attach: vi.fn(async () => image), remove: vi.fn(async () => {}), report: vi.fn() };
}
function runtime() {
  return new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
}
function mount(draft = new Draft(), history?: HistoryEntry[], comment = false) {
  const submit = vi.fn(), ui = actions();
  document.body.append(host);
  act(() => render(<Composer draft={draft} history={history && (() => history)} runtime={runtime()} submit={submit}
    comment={comment ? { toAgent: false, set: vi.fn() } : undefined} actions={ui} placeholder="输入" />, host));
  const input = host.querySelector<HTMLElement>(".miao-composer-input")!;
  act(() => { input.focus(); });
  return { draft, submit, ui, input };
}
function key(el: HTMLElement, name: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
  act(() => { el.dispatchEvent(event); });
  return event;
}
function clipboard(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return { files: [], types: [], setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? "" };
}
function clip(el: HTMLElement, type: string, clipboardData: ReturnType<typeof clipboard>) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: clipboardData });
  act(() => { el.dispatchEvent(event); });
  return event;
}
function typeInto(el: HTMLElement, text: string) {
  act(() => {
    el.replaceChildren(document.createTextNode(text));
    setCaret(el, text.length);
    el.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
}
function memory() {
  let saved: unknown = null;
  return { load: () => saved && JSON.parse(JSON.stringify(saved)), save: (data: unknown) => { saved = data; }, peek: () => saved };
}

it("persists quotes, attachments and failed sends per key and keeps images on unload", () => {
  const storage = memory(), ui = actions();
  const store = new DraftStore(storage, ui);
  const draft = store.open("chat:a", new Draft());
  draft.set("未发送");
  draft.quote("原文", { messageId: "m1", excerpt: "原文" });
  draft.attachments = [image];
  draft.recover({ parts: [{ type: "text", value: "失败" }], chips: [], attachments: [], caret: 2 });
  store.open("comment:t1", new Draft(), "n.md").set("评论草稿");
  store.close();
  expect(ui.remove).not.toHaveBeenCalled();

  const again = new DraftStore(storage, ui);
  const restored = again.open("chat:a", new Draft());
  expect(restored.text).toBe("未发送");
  expect(restored.chips[0]).toMatchObject({ text: "原文", source: { messageId: "m1", excerpt: "原文" } });
  expect(restored.attachments).toEqual([image]);
  expect(restored.failed).toHaveLength(1);
  expect(again.open("chat:b", new Draft()).text).toBe("");
  expect(again.pathOf("comment:t1")).toBe("n.md");
  again.movePath("n.md", "m.md");
  expect(again.pathOf("comment:t1")).toBe("m.md");
  again.drop("chat:a");
  expect(ui.remove).toHaveBeenCalledWith(image.path);
  expect(again.has("chat:a")).toBe(false);
  again.open("comment:t1", new Draft()).clear();
  again.close();
  expect(storage.peek()).toBeNull();
});

it("retargets chat drafts after a note or folder move", () => {
  const storage = memory(), ui = actions();
  const note = (path: string) => ({ path, title: path.replace(/\.md$/i, "").split("/").at(-1)! });
  const store = new DraftStore(storage, ui);
  const live = store.open("chat:live", new Draft());
  live.target = note("folder/n.md");
  live.set("正在写");
  live.recover({ target: note("folder/n.md"), parts: [{ type: "text", value: "失败" }], chips: [], attachments: [], caret: 2 });

  const browsing = store.open("chat:browse", new Draft());
  browsing.target = note("folder/n.md");
  browsing.set("原草稿");
  browsing.browse(browsing.snapshot(), { text: "历史", retryNote: note("other.md") });

  const closed = store.open("chat:closed", new Draft());
  closed.target = note("folder/n.md");
  closed.set("未打开");
  store.close();

  const again = new DraftStore(storage, ui);
  const opened = again.open("chat:live", new Draft());
  const parked = again.open("chat:browse", new Draft());
  expect(opened.target).toEqual(note("folder/n.md"));
  expect(opened.failed[0]?.target).toEqual(note("folder/n.md"));
  parked.browse(parked.snapshot(), { text: "历史", retryNote: note("other.md") });
  again.movePath("folder", "next");
  expect(opened.target).toEqual(note("next/n.md"));
  expect(opened.failed[0]?.target).toEqual(note("next/n.md"));
  expect(parked.browsing?.target).toEqual(note("next/n.md"));
  expect(parked.target).toEqual(note("other.md"));
  parked.restoreBrowsing();
  expect(parked.target).toEqual(note("next/n.md"));
  again.flush();

  const restarted = new DraftStore(storage, ui);
  expect(restarted.open("chat:live", new Draft()).target).toEqual(note("next/n.md"));
  expect(restarted.open("chat:browse", new Draft()).target).toEqual(note("next/n.md"));
  const unopened = restarted.open("chat:closed", new Draft());
  expect(unopened.target).toEqual(note("next/n.md"));
  restarted.movePath("next/n.md", "renamed.md");
  expect(unopened.target).toEqual(note("renamed.md"));
  restarted.flush();
  const after = new DraftStore(storage, ui);
  expect(after.open("chat:live", new Draft()).failed[0]?.target).toEqual(note("renamed.md"));
  expect(after.open("chat:closed", new Draft()).target).toEqual(note("renamed.md"));
});

it("persists a live comment draft path after rename without closing", () => {
  const storage = memory(), ui = actions();
  const store = new DraftStore(storage, ui);
  store.open("comment:t1", new Draft(), "n.md").set("评论草稿");
  store.movePath("n.md", "m.md");
  expect(store.pathOf("comment:t1")).toBe("m.md");
  store.flush();
  expect(new DraftStore(storage, ui).pathOf("comment:t1")).toBe("m.md");
});

it("keeps a refilled draft target independent of in-place history rename", () => {
  const storage = memory(), ui = actions();
  const store = new DraftStore(storage, ui);
  const draft = store.open("chat:a", new Draft());
  const retryNote = { path: "old/a.md", title: "a" };
  refill(draft, { id: "m1", role: "user", text: "重发", at: 1, retryNote }, ui);
  expect(draft.target).toEqual(retryNote);
  expect(draft.target).not.toBe(retryNote);
  retryNote.path = "new/a.md";
  retryNote.title = "a";
  expect(draft.target).toEqual({ path: "old/a.md", title: "a" });
  store.movePath("old/a.md", "new/a.md");
  expect(draft.target).toEqual({ path: "new/a.md", title: "a" });
  store.flush();
  expect(new DraftStore(storage, ui).open("chat:a", new Draft()).target).toEqual({ path: "new/a.md", title: "a" });
});

it("drops missing images, ignores corrupt storage and cleans discarded sends", async () => {
  const storage = memory(), ui = actions();
  storage.save({ drafts: { "chat:a": { parts: [{ type: "text", value: "x" }], chips: [], attachments: [image, { path: "../bad", name: "" }], caret: 99 } } });
  const draft = new DraftStore(storage, ui, async () => false).open("chat:a", new Draft());
  expect(draft.caret).toBe(1);
  await vi.waitFor(() => expect(draft.attachments).toEqual([]));
  draft.recover({ parts: [{ type: "text", value: "y" }], chips: [], attachments: [image], caret: 1 });
  draft.discardFailed(ui);
  expect(ui.remove).toHaveBeenCalledWith(image.path);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(new DraftStore({ load: () => { throw new Error("bad"); }, save: vi.fn() }, ui).keys()).toEqual([]);
  warn.mockRestore();
});

it.each([false, true])("walks sent messages and restores the draft (comment: %s)", comment => {
  const { draft, input } = mount(new Draft("草稿"), [{ text: "一" }, { text: "二" }], comment);
  setCaret(input, 2);
  key(input, "ArrowUp");
  expect(draft.text).toBe("二");
  key(input, "ArrowUp");
  expect(draft.text).toBe("一");
  key(input, "ArrowUp");
  expect(draft.text).toBe("一");
  key(input, "ArrowDown");
  expect(draft.text).toBe("二");
  key(input, "ArrowDown");
  expect(draft.text).toBe("草稿");
  expect(draft.browsing).toBeUndefined();
});

it("respects IME and multiline caret boundaries while recalling", () => {
  const { draft, input } = mount(new Draft("上\n下"), [{ text: "旧" }, { text: "甲\n乙" }]);
  setCaret(input, 3);
  expect(key(input, "ArrowUp").defaultPrevented).toBe(false);
  setCaret(input, 0);
  expect(key(input, "ArrowUp", { isComposing: true }).defaultPrevented).toBe(false);
  act(() => { input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
  key(input, "ArrowUp");
  expect(draft.text).toBe("上\n下");
  act(() => { input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
  setCaret(input, 0);
  key(input, "ArrowUp");
  expect(draft.text).toBe("甲\n乙");
  act(() => { input.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })); });
  expect(key(input, "ArrowUp").defaultPrevented).toBe(false);
  setCaret(input, 0);
  key(input, "ArrowUp");
  expect(draft.text).toBe("旧");
  typeInto(input, "旧改");
  expect(key(input, "ArrowDown").defaultPrevented).toBe(false);
  expect(draft.text).toBe("旧改");
  expect(atLineEdge("a\nb", 0, 1, true)).toBe(false);
});

it("keeps the unsent draft saved while browsing and restores it on unmount", () => {
  const storage = memory(), store = new DraftStore(storage, actions());
  const draft = store.open("chat:a", new Draft());
  draft.set("草稿");
  const { input } = mount(draft, [{ text: "历史" }]);
  setCaret(input, 2);
  key(input, "ArrowUp");
  expect(draft.text).toBe("历史");
  store.flush();
  expect(new DraftStore(storage, actions()).open("chat:a", new Draft()).text).toBe("草稿");
  act(() => render(null, host));
  expect(draft.text).toBe("草稿");
  store.close();
});

const failedText = (draft: Draft) => draft.failed.map(entry => entry.parts.map(part => part.type === "text" ? part.value : "").join(""));
const sendNow = () => act(async () => { host.querySelector<HTMLButtonElement>(".miao-send")!.click(); });

it("restores the original draft after sending a recalled message", async () => {
  const { draft, input, submit } = mount(new Draft("草稿"), [{ text: "历史" }]);
  setCaret(input, 2);
  key(input, "ArrowUp");
  await sendNow();
  expect(submit).toHaveBeenCalledExactlyOnceWith("历史", []);
  expect(draft.text).toBe("草稿");
  expect(draft.failed).toEqual([]);
  key(input, "Enter", { repeat: true });
  expect(submit).toHaveBeenCalledOnce();
  act(() => render(null, host));
  expect(draft.text).toBe("草稿");
  expect(draft.failed).toEqual([]);
});

it("keeps the original draft and the failed recalled message when sending fails", async () => {
  const { draft, input, submit } = mount(new Draft("草稿"), [{ text: "历史" }]);
  submit.mockRejectedValueOnce(new Error("offline"));
  setCaret(input, 2);
  key(input, "ArrowUp");
  await sendNow();
  expect(draft.text).toBe("草稿");
  expect(failedText(draft)).toEqual(["历史"]);
});

it("parks the original draft once when a recalled message is edited", async () => {
  const { draft, input, submit } = mount(new Draft("草稿"), [{ text: "历史" }]);
  setCaret(input, 2);
  key(input, "ArrowUp");
  typeInto(input, "历史改");
  typeInto(input, "历史再改");
  expect(draft.text).toBe("历史再改");
  expect(failedText(draft)).toEqual(["草稿"]);
  await sendNow();
  expect(submit).toHaveBeenCalledExactlyOnceWith("历史再改", []);
  expect(draft.text).toBe("");
  act(() => host.querySelector<HTMLButtonElement>(".miao-failed-draft button")!.click());
  expect(draft.text).toBe("草稿");
  expect(draft.failed).toEqual([]);
});

it("keeps the original draft when browsing is cleared or the session switches", () => {
  const first = new Draft("草稿"), second = new Draft("另一份");
  const { input } = mount(first, [{ text: "历史" }]);
  setCaret(input, 2);
  key(input, "ArrowUp");
  act(() => first.clear());
  expect(first.text).toBe("");
  expect(failedText(first)).toEqual(["草稿"]);
  act(() => first.recover(first.failed.shift()!));
  setCaret(input, 2);
  key(input, "ArrowUp");
  expect(first.text).toBe("历史");
  mount(second, [{ text: "历史" }]);
  expect(first.text).toBe("草稿");
  expect(first.browsing).toBeUndefined();
  expect(second.text).toBe("另一份");
});

it("never stores a merely browsed message", () => {
  const storage = memory(), store = new DraftStore(storage, actions());
  const draft = store.open("chat:a", new Draft());
  const { input } = mount(draft, [{ text: "历史" }]);
  key(input, "ArrowUp");
  expect(draft.text).toBe("历史");
  store.close();
  expect(storage.peek()).toBeNull();
  expect(draft.text).toBe("");
  expect(draft.failed).toEqual([]);
});

it("recalls chat history from the chat view", () => {
  const chat = new VaultChat({ list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => [] },
    vi.fn(async () => {}), vi.fn(), vi.fn());
  chat.newChat();
  chat.session!.messages.push(message("user", "第一问"), message("assistant", "答"), message("user", "第二问"));
  const draft = new Draft();
  document.body.append(host);
  act(() => render(<ChatView chat={chat} shape="docked" setShape={vi.fn()} openFile={vi.fn()} currentNote={() => undefined}
    draft={draft} runtime={runtime()} actions={actions()} />, host));
  const input = host.querySelector<HTMLElement>(".miao-composer-input")!;
  key(input, "ArrowUp");
  expect(draft.text).toBe("第二问");
  key(input, "ArrowUp");
  expect(draft.text).toBe("第一问");
});

it("pastes outside > text as plain text and keeps internally copied quotes", () => {
  const { draft, input } = mount();
  clip(input, "paste", clipboard({ "text/plain": "> 普通引用" }));
  expect(draft.chips).toEqual([]);
  expect(draft.text).toBe("> 普通引用");

  act(() => { draft.clear(); draft.quote("内部引用", { messageId: "m2", excerpt: "内部引用" }); });
  const range = document.createRange();
  range.selectNodeContents(input);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  const copied = clipboard();
  clip(input, "copy", copied);
  expect(copied.getData("text/plain")).toBe("> 内部引用");
  act(() => draft.clear());
  clip(input, "paste", copied);
  expect(draft.chips).toHaveLength(1);
  expect(draft.chips[0]).toMatchObject({ text: "内部引用", source: { messageId: "m2" } });
});

it("folds long pastes, sends them verbatim, and can expand or remove them", async () => {
  const { draft, input, submit } = mount(new Draft("前"));
  setCaret(input, 1);
  clip(input, "paste", clipboard({ "text/plain": long }));
  const chip = () => host.querySelector<HTMLElement>(".miao-quote-chip.miao-paste-chip")!;
  expect(chip().querySelector(".miao-paste-count")?.textContent).toBe("14 行");
  expect(chip().textContent).toContain("第 1 行");
  expect(draft.messageText()).toBe("前" + long);
  act(() => {
    input.append(document.createTextNode("后"));
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  expect(draft.messageText()).toBe("前" + long + "后");
  act(() => chip().click());
  expect(host.querySelector(".miao-paste-chip")).toBeNull();
  expect(draft.text).toBe("前" + long + "后");

  act(() => draft.clear());
  clip(input, "paste", clipboard({ "text/plain": long }));
  act(() => chip().querySelector<HTMLElement>(".miao-quote-chip-remove")!.click());
  expect(draft.chips).toEqual([]);
  clip(input, "paste", clipboard({ "text/plain": long }));
  await act(async () => { host.querySelector<HTMLButtonElement>(".miao-send")!.click(); });
  expect(submit).toHaveBeenCalledWith(long, []);
  expect(isLongPaste("短")).toBe(false);
});

it("highlights code in the composer without changing its text", () => {
  const { draft, input } = mount();
  const text = "看 `const a = 1` 这里";
  typeInto(input, text);
  expect(draft.text).toBe(text);
  expect(input.textContent).toBe(text);
  expect(input.querySelector(".miao-input-code.is-keyword")?.textContent).toBe("const");
  expect(input.querySelector(".miao-input-code.is-number")?.textContent).toBe("1");
  const fenced = "```js\n// note\nrun(\"x\")\n```";
  expect(codeTokens(fenced).map(token => token.kind)).toEqual(expect.arrayContaining(["fence", "comment", "function", "string"]));
  typeInto(input, "普通文字");
  expect(input.querySelector(".miao-input-code")).toBeNull();
});

it("keeps folded inline text in order while editing around it", () => {
  const state = { visible: "ab", folds: [{ id: "1", at: 1, text: "X" }] };
  expect(unfoldText(refoldText(state, "zab"))).toBe("zaXb");
  expect(unfoldText(refoldText(state, "azb"))).toBe("aXzb");
  expect(unfoldText(refoldText(state, "abz"))).toBe("aXbz");
});

it("gives the inline composer history, folded pastes and code highlighting", async () => {
  const board = new PresenceBoard(), report = vi.fn();
  const execute = vi.fn(async (_: DocJob): Promise<DocResult> => ({ status: "done", text: "ok", segments: [] }));
  const inline = new InlineAgent({ read: async () => "text", update: async (_, change) => { change("text"); }, readTitle: async () => "n", renameTitle: vi.fn() },
    execute, board, report, () => ({ agent: "pi", model: "", thinking: "" }), undefined, () => ["pi"]);
  const view = new EditorView({ doc: "text", parent: document.body, extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report })] });
  const session = inline.openCompose("n.md", 0);
  const input = () => view.dom.querySelector<HTMLTextAreaElement>(".miao-inline-input")!;
  const type = (value: string) => { input().value = value; input().dispatchEvent(new Event("input", { bubbles: true })); };
  const press = (name: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
    input().dispatchEvent(event);
    return event;
  };
  const paste = (text: string) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: clipboard({ "text/plain": text }) });
    input().dispatchEvent(event);
    return event;
  };
  try {
    await vi.waitFor(() => expect(input()).toBeTruthy());
    expect(paste("> 引用").defaultPrevented).toBe(false);
    type("用 `return 2`");
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-inline-code .is-keyword")?.textContent).toBe("return"));
    type("");
    input().setSelectionRange(0, 0);
    expect(paste(long).defaultPrevented).toBe(true);
    expect(input().value).toBe("");
    expect(session.prompt).toBe(long);
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-paste-chip .miao-paste-count")?.textContent).toBe("14 行"));
    view.dom.querySelector<HTMLElement>(".miao-paste-chip")!.click();
    expect(input().value).toBe(long);
    type("");
    paste(long);
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-paste-chip")).toBeTruthy());
    view.dom.querySelector<HTMLElement>(".miao-paste-chip .miao-quote-chip-remove")!.click();
    expect(session.prompt).toBe("");
    paste(long);
    press("Enter");
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(execute.mock.calls[0]![0].request.prompt).toBe(long);
    await vi.waitFor(() => expect(session.phase).toBe("done"));
    inline.resumeCompose(session.id);
    await vi.waitFor(() => expect(input()?.value).toBe(""));
    type("第二");
    press("Enter");
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(session.phase).toBe("done"));
    inline.resumeCompose(session.id);
    await vi.waitFor(() => expect(input()?.value).toBe(""));
    type("草稿");
    input().setSelectionRange(0, 0);
    expect(press("ArrowUp").defaultPrevented).toBe(false);
    expect(input().value).toBe("草稿");
    expect(session.prompt).toBe("草稿");
    type("");
    input().setSelectionRange(0, 0);
    paste(long);
    expect(input().value).toBe("");
    expect(press("ArrowUp").defaultPrevented).toBe(false);
    expect(session.prompt).toBe(long);
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-paste-chip")).toBeTruthy());
    view.dom.querySelector<HTMLElement>(".miao-paste-chip .miao-quote-chip-remove")!.click();
    expect(session.prompt).toBe("");
    expect(press("ArrowUp", { isComposing: true }).defaultPrevented).toBe(false);
    press("ArrowUp");
    expect(input().value).toBe("第二");
    press("ArrowUp");
    expect(input().value).toBe(long);
    input().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(press("ArrowUp").defaultPrevented).toBe(false);
    press("ArrowDown");
    press("ArrowDown");
    expect(input().value).toBe("");
    press("ArrowUp");
    type("@Codex 改过");
    press("Enter");
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    report.mockClear();
    expect(input().value).toBe("@Codex 改过");
    expect(session.prompt).toBe("@Codex 改过");
    type("改过");
    press("Enter");
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(3));
    expect(execute.mock.calls[2]![0].request.prompt).toBe("改过");
    await vi.waitFor(() => expect(session.phase).toBe("done"));
    inline.resumeCompose(session.id);
    await vi.waitFor(() => expect(input()?.value).toBe(""));
    expect(execute).toHaveBeenCalledTimes(3);
    expect(report).not.toHaveBeenCalled();
  } finally { view.destroy(); view.dom.remove(); inline.dispose(); board.dispose(); }
});
