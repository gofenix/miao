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
  const measure = vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockReturnValue(111);
  try {
    act(() => render(<Composer draft={draft} runtime={runtime} submit={submit} actions={actions}
      preserveHeightOnSubmit={preserve} placeholder="回复评论…" />, host));
    const area = host.querySelector("textarea")!;
    const imageButton = host.querySelector(".miao-add-image[aria-label='添加图片']");
    expect(imageButton?.getAttribute("title")).toBe("添加图片");
    expect(imageButton?.textContent).toBe("");
    expect(imageButton?.querySelector("svg")).toBeTruthy();
    expect(area.style.height).toBe("0px");
    expect(measure).not.toHaveBeenCalled();
    const input = (text: string) => act(() => {
      area.value = text;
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
] as const)("queues instead of steering %s in comment=%s", async (agent, comment) => {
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
    const controls = host.querySelectorAll(".miao-follow-actions button");
    expect(controls).toHaveLength(1);
    expect(controls[0]?.textContent).toContain("排队");
    await act(async () => {
      host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    expect(steer).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledWith("继续", []);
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
  const submit = vi.fn(), send = vi.fn();
  const actions = { attach: vi.fn(), remove: vi.fn(), report: vi.fn() };
  act(() => render(<Composer draft={new Draft("@Pi 再看一眼")} runtime={runtime} submit={submit} actions={actions}
    placeholder="继续" allowQueue stop={vi.fn()} steer={{ runtime: active, send }} />, host));
  try {
    act(() => runtime.select({ model, thinking }));
    expect(host.querySelector<HTMLButtonElement>(".miao-follow-actions button")?.disabled).toBe(!immediate);
    await act(async () => {
      host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    });
    expect(send).toHaveBeenCalledTimes(immediate ? 1 : 0);
    expect(submit).toHaveBeenCalledTimes(immediate ? 0 : 1);
  } finally { act(() => render(null, host)); }
});

it.each([true, false])("re-enables comment delivery with the thread selector, ignoring a one-shot agent (personal=%s)", async personal => {
  const thread = {
    id: "t", messages: [], anchor: documentAnchor(), personal, runtimeAgent: "claude" as const,
    runtimeChoice: personal ? undefined : { agent: "codex" as const, model: "custom", thinking: "high" }
  };
  const comments = new Comments({
    get: async () => ({ id: "n", threads: [thread] }), save: vi.fn(), rename: vi.fn(), delete: vi.fn()
  }, { read: vi.fn(), update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn());
  await comments.open("n.md");
  const runtime = new RuntimeSelection({ pi: vi.fn(), claude: vi.fn(), codex: vi.fn(), opencode: vi.fn() },
    { agent: "pi", model: "", thinking: "" }, vi.fn());
  const draft = new Draft();
  const host = document.createElement("div");
  document.body.append(host);
  const ui = { runtime, comments, sendToAgent: true, remove: vi.fn(), quoteChat: vi.fn(), reveal: vi.fn(),
    draftFor: () => draft, actions: { attach: vi.fn(), remove: vi.fn(), report: vi.fn() } };
  act(() => render(<CommentCard ui={ui} thread={thread} source="" />, host));
  try {
    const toggle = host.querySelector<HTMLInputElement>(".miao-comment-target input")!;
    if (!personal) act(() => toggle.click());
    expect(toggle.checked).toBe(false);
    expect(toggle.closest("label")?.textContent).toContain("仅保存评论");
    act(() => draft.set("@Claude 你好"));
    expect(host.querySelector(".miao-recipient")?.textContent).toBe("本条发送给 Claude");
    act(() => draft.set("@opencode 你好"));
    expect(host.querySelector(".miao-recipient")?.textContent).toBe("本条发送给 OpenCode");
    expect(host.querySelector(".miao-comment-target")).toBeNull();
    act(() => draft.set(""));
    const restored = host.querySelector<HTMLInputElement>(".miao-comment-target input")!;
    expect(restored.checked).toBe(false);
    act(() => restored.click());
    expect(host.querySelector(".miao-runtime-selector button")?.getAttribute("title"))
      .toBe(personal ? "发送给 Pi · CLI 默认" : "发送给 Codex · custom · High");
  } finally { act(() => render(null, host)); host.remove(); comments.dispose(); }
});
