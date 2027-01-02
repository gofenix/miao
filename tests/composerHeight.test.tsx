/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { Comments } from "../src/core/comments";
import { CommentCard } from "../src/ui/comments";
import { documentAnchor } from "../src/core/anchorEngine";
import { Composer } from "../src/ui/composer";
import { Draft } from "../src/ui/shared";

it.each([true, false])("skips placeholder measurements and honors preserveHeightOnSubmit=%s", async preserve => {
  const draft = new Draft();
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const host = document.createElement("div");
  const submit = vi.fn();
  const actions = { attach: vi.fn(), remove: vi.fn(), preview: vi.fn(), report: vi.fn() };
  const measure = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(111);
  try {
    act(() => render(<Composer draft={draft} runtime={runtime} submit={submit} actions={actions}
      preserveHeightOnSubmit={preserve} placeholder="回复评论…" />, host));
    const area = host.querySelector<HTMLElement>(".miao-composer-input")!;
    const imageButton = host.querySelector(".miao-add-image[aria-label='添加图片或文档']");
    expect(imageButton?.getAttribute("aria-label")).toBe("添加图片或文档");
    expect(imageButton?.textContent).toBe("");
    expect(imageButton?.querySelector("svg")).toBeTruthy();
    expect(area.style.height).toBe("0px");
    expect(measure).not.toHaveBeenCalled();
    const input = (text: string) => act(() => {
      area.replaceChildren();
      if (text) area.append(document.createTextNode(text));
      else area.append(document.createElement("br"));
      area.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste" }));
    });
    measure.mockReturnValue(69);
    input("a\nb\nc");
    expect(area.style.height).toBe("69px");
    await act(async () => { host.querySelector<HTMLButtonElement>(".miao-send")!.click(); });
    expect(submit).toHaveBeenCalledOnce();
    expect(area.style.height).toBe(preserve ? "69px" : "0px");
    measure.mockReturnValue(27);
    input("x");
    expect(area.style.height).toBe("27px");
    input("");
    expect(area.style.height).toBe("0px");
    expect(measure).toHaveBeenCalledTimes(2);
  } finally {
    measure.mockRestore();
    act(() => render(null, host));
  }
});

it.each([
  ["agy", true], ["agy", false], ["opencode", true], ["opencode", false]
] as const)("handles unsupported steering for %s in comment=%s", async (agent, comment) => {
  const draft = new Draft("继续");
  const runtime = new RuntimeSelection({ [agent]: async () => ({ models: [], defaultEfforts: [] }) },
    { agent, model: "", thinking: "" }, vi.fn());
  const host = document.createElement("div");
  const submit = vi.fn(), steer = vi.fn();
  const actions = { attach: vi.fn(), remove: vi.fn(), report: vi.fn() };
  act(() => render(<Composer draft={draft} runtime={runtime} submit={submit} actions={actions}
    comment={comment ? { toAgent: true, set: vi.fn() } : undefined}
    placeholder="继续" allowQueue stop={vi.fn()} steer={{ runtime: runtime.value, send: steer }} />, host));
  try {
    expect(host.querySelector(".miao-follow-actions")).toBeNull();
    expect(host.querySelector('[aria-label="排队发送"]')).toBeTruthy();
    expect(host.querySelector('[aria-label="发送方式"]')).toBeNull();
    expect(host.querySelector('[aria-label="停止生成"]')).toBeTruthy();
    await act(async () => {
      host.querySelector(".miao-composer-input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    expect(steer).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(draft.text).toBe("继续");
    expect(actions.report).toHaveBeenCalledOnce();
  } finally { act(() => render(null, host)); }
});

it.each([
  ["same selection", "a", "low", true],
  ["changed model", "b", "low", false],
  ["changed effort", "a", "high", false]
] as const)("checks the full turn selection before steering (%s)", async (_, model, thinking, immediate) => {
  const active = { agent: "pi" as const, model: "a", thinking: "low" };
  const runtime = new RuntimeSelection({ pi: async () => ({ models: [], defaultEfforts: [] }) }, active, vi.fn());
  const host = document.createElement("div");
  document.body.append(host);
  const submit = vi.fn(), send = vi.fn();
  const actions = { attach: vi.fn(), remove: vi.fn(), report: vi.fn() };
  act(() => render(<Composer draft={new Draft("@Pi 再看一眼")} runtime={runtime} submit={submit} actions={actions}
    placeholder="继续" allowQueue stop={vi.fn()} steer={{ runtime: active, send }} />, host));
  try {
    act(() => runtime.select({ model, thinking }));
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送方式"]')!.click());
    expect([...document.querySelectorAll<HTMLButtonElement>(".miao-menu-item")].find(el => el.textContent?.includes("现在插话补充"))?.disabled).toBe(!immediate);
    await act(async () => {
      host.querySelector(".miao-composer-input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    });
    expect(send).toHaveBeenCalledTimes(immediate ? 1 : 0);
    expect(submit).not.toHaveBeenCalled();
    expect(actions.report).toHaveBeenCalledTimes(immediate ? 0 : 1);
  } finally { act(() => render(null, host)); host.remove(); }
});

it.each([true, false])("re-enables comment delivery with the thread selector, ignoring a one-shot agent (personal=%s)", async personal => {
  const thread = {
    id: "t", messages: [], anchor: documentAnchor(), personal, runtimeAgent: "claude" as const,
    runtimeChoice: personal ? undefined : { agent: "codex" as const, model: "custom", thinking: "high" }
  };
  const comments = new Comments({
    get: async () => ({ id: "n", threads: [thread] }), save: async () => {}, rename: vi.fn(), delete: vi.fn()
  }, { read: vi.fn(), update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn());
  await comments.open("n.md");
  comments.select("t");
  const catalog = async () => ({ models: [], defaultEfforts: [] });
  const runtime = new RuntimeSelection({ pi: catalog, claude: catalog, codex: catalog, opencode: catalog },
    { agent: "pi", model: "", thinking: "" }, vi.fn());
  const draft = new Draft();
  const host = document.createElement("div");
  document.body.append(host);
  const ui = { runtime, comments, sendToAgent: true, remove: vi.fn(), quoteChat: vi.fn(), reveal: vi.fn(),
    draftFor: () => draft, actions: { attach: vi.fn(), remove: vi.fn(), report: vi.fn() } };
  act(() => render(<CommentCard ui={ui} thread={thread} source="" />, host));
  try {
    const trigger = () => host.querySelector<HTMLButtonElement>(".miao-runtime-selector button")!;
    const sendTo = () => host.querySelector<HTMLInputElement>(".miao-comment-send input")!;
    expect(host.querySelector(".miao-comment-target .miao-comment-send")).toBeTruthy();
    expect(host.querySelector(".miao-comment-target .miao-runtime-selector")).toBeTruthy();
    if (!personal) {
      act(() => { sendTo().checked = false; sendTo().dispatchEvent(new Event("change", { bubbles: true })); });
    }
    expect(sendTo().checked).toBe(false);
    act(() => draft.set("@Claude 你好"));
    expect(sendTo().checked).toBe(true);
    expect(host.querySelector(".miao-recipient")).toBeNull();
    expect(trigger().textContent).toContain("Claude");
    act(() => draft.set("@opencode 你好"));
    expect(trigger().textContent).toContain("OpenCode");
    act(() => draft.set(""));
    expect(sendTo().checked).toBe(true);
    act(() => trigger().click());
    act(() => document.querySelector<HTMLButtonElement>(personal ? '[aria-label="Pi"]' : '[aria-label="Codex"]')!.click());
    expect(trigger().getAttribute("aria-label"))
      .toBe(personal ? "伙伴与模型 · Pi · 默认" : "伙伴与模型 · Codex · custom · 高");
  } finally { act(() => render(null, host)); host.remove(); comments.dispose(); }
});

it("uses native sizing while collapsed and holds the submitted height through expansion until typing resumes", async () => {
  const draft = new Draft();
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const host = document.createElement("div");
  host.className = "miao-chat";
  const actions = { attach: vi.fn(), remove: vi.fn(), preview: vi.fn(), report: vi.fn() };
  const mount = (collapsed: boolean) => render(<Composer draft={draft} runtime={runtime} submit={() => mount(false)}
    actions={actions} preserveHeightOnSubmit={collapsed} placeholder="回复评论…" />, host);
  vi.stubGlobal("CSS", { supports: () => true });
  try {
    act(() => mount(true));
    const area = host.querySelector<HTMLElement>(".miao-composer-input")!;
    const measure = vi.fn(() => 67);
    Object.defineProperty(area, "scrollHeight", { get: measure });
    const input = (text: string) => act(() => {
      area.textContent = text;
      area.dispatchEvent(new InputEvent("input"));
    });
    input("a");
    input("a\nb\nc");
    expect(measure).not.toHaveBeenCalled();
    expect(area.style.height).toBe("");
    await act(async () => { host.querySelector<HTMLButtonElement>(".miao-send")!.click(); });
    expect(draft.text).toBe("");
    expect(area.style.height).toBe("67px");
    input("x");
    expect(area.style.height).toBe("");
    expect(measure).toHaveBeenCalledOnce();
  } finally {
    act(() => render(null, host));
    vi.unstubAllGlobals();
  }
});
