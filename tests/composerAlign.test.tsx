/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { documentAnchor } from "../src/core/anchorEngine";
import { Comments } from "../src/core/comments";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { ChatView } from "../src/ui/chat";
import { CommentCard } from "../src/ui/comments";
import { Composer } from "../src/ui/composer";
import { Draft } from "../src/ui/shared";
import { VaultChat } from "../src/core/vaultChatRunner";

const host = document.createElement("div");
afterEach(() => { act(() => render(null, host)); host.remove(); document.body.replaceChildren(); });

function type(area: HTMLElement, value: string) {
  area.replaceChildren();
  if (value) area.append(document.createTextNode(value));
  else area.append(document.createElement("br"));
  area.dispatchEvent(new InputEvent("input", { bubbles: true }));
}

it("keeps a stable running toolbar and only reveals follow-up actions after typing", async () => {
  const draft = new Draft();
  const runtime = new RuntimeSelection({ pi: vi.fn() }, { agent: "pi", model: "short", thinking: "low" }, vi.fn());
  const submit = vi.fn(), steer = vi.fn();
  document.body.append(host);
  act(() => render(<Composer draft={draft} runtime={runtime} submit={submit} allowQueue stop={vi.fn()}
    steer={{ runtime: runtime.value, send: steer }} actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }}
    placeholder="继续回复…" />, host));
  const composer = host.querySelector(".miao-composer")!;
  const tools = host.querySelector(".miao-composer-tools")!;
  const height = composer.getBoundingClientRect().height;
  expect(host.querySelector(".miao-follow-actions")).toBeNull();
  expect(host.querySelector('[aria-label="停止生成"]')).toBeTruthy();
  expect(host.querySelector('[aria-label="排队发送"]')).toBeNull();
  expect(host.querySelector(".miao-runtime-selector")?.textContent).toContain("short");
  act(() => type(host.querySelector(".miao-composer-input")!, "下一条"));
  expect(host.querySelector('[aria-label="排队发送"]')).toBeTruthy();
  expect(host.querySelector('[aria-label="发送方式"]')).toBeTruthy();
  expect(host.querySelector('[aria-label="停止生成"]')).toBeTruthy();
  expect(host.querySelector(".miao-composer-tools")).toBe(tools);
  expect(composer.getBoundingClientRect().height).toBe(height);
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送方式"]')!.click());
  expect(document.querySelector('[aria-label="补充"]')).toBeTruthy();
  await act(async () => { document.querySelector<HTMLButtonElement>('[aria-label="补充"]')!.click(); });
  expect(steer).toHaveBeenCalledWith("下一条");
  expect(submit).not.toHaveBeenCalled();
});

it("aligns comment selectors with chat and keeps personal comments in the picker", async () => {
  const thread = { id: "t", messages: [], anchor: documentAnchor(), runtimeAgent: "pi" as const };
  const comments = new Comments({
    get: async () => ({ id: "n", threads: [thread] }), save: vi.fn(), rename: vi.fn(), delete: vi.fn()
  }, { read: vi.fn(), update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn());
  await comments.open("n.md");
  const catalog = async () => ({ models: [], defaultEfforts: [] });
  const runtime = new RuntimeSelection({ pi: catalog, claude: catalog }, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const draft = new Draft();
  document.body.append(host);
  const send = vi.spyOn(comments, "send").mockResolvedValue(undefined as never);
  act(() => render(<CommentCard ui={{
    runtime, comments, sendToAgent: true, remove: vi.fn(), quoteChat: vi.fn(), reveal: vi.fn(),
    draftFor: () => draft, actions: { attach: vi.fn(), remove: vi.fn(), report: vi.fn() }
  }} thread={thread} source="" />, host));
  try {
    expect(host.querySelector(".miao-comment-target")).toBeNull();
    expect(host.querySelector(".miao-composer-leading .miao-add-image")).toBeTruthy();
    expect(host.querySelector(".miao-composer-leading [aria-label='引用其他评论']")).toBeNull();
    const trigger = host.querySelector<HTMLButtonElement>(".miao-runtime-selector button")!;
    expect(trigger.querySelector("svg")).toBeTruthy();
    expect(trigger.textContent).toContain("Pi");
    expect(host.querySelector(".miao-composer-tools .miao-runtime-selector")).toBeTruthy();
    act(() => trigger.click());
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="仅保存评论"]')!.click());
    expect(host.querySelector(".miao-runtime-selector")?.textContent).toContain("仅保存评论");
    act(() => draft.set("只是批注"));
    await act(async () => { host.querySelector<HTMLButtonElement>(".miao-send")!.click(); });
    expect(send).toHaveBeenCalledWith("只是批注", [], "t", undefined, true, expect.objectContaining({ oneShot: true }));
    act(() => host.querySelector<HTMLButtonElement>(".miao-runtime-selector button")!.click());
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="Pi"]')!.click());
    expect(host.querySelector(".miao-runtime-selector")?.textContent).toContain("Pi");
  } finally { comments.dispose(); }
});

it("keeps global chat quotes free of comment actions and uses the shared running hint", async () => {
  const chat = new VaultChat(
    { list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => [] },
    async request => { await new Promise<void>(resolve => request.signal.addEventListener("abort", () => resolve())); },
    vi.fn(), vi.fn()
  );
  const runtime = new RuntimeSelection({ pi: vi.fn() }, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const draft = new Draft();
  document.body.append(host);
  act(() => render(<ChatView chat={chat} shape="expanded" setShape={vi.fn()} openFile={vi.fn()}
    currentNote={() => undefined} draft={draft} runtime={runtime}
    actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} />, host));
  try {
    expect(host.querySelector(".miao-composer-input")?.getAttribute("data-placeholder")).toBe("询问 Pi…");
    chat.send("先问一句", [], undefined, runtime.value);
    await vi.waitFor(() => expect(host.querySelector(".miao-composer-input")?.getAttribute("data-placeholder")).toBe("继续回复…"));
    expect(host.querySelector(".miao-follow-actions")).toBeNull();
    expect(host.querySelector('[aria-label="停止生成"]')).toBeTruthy();
    expect(host.querySelector('[aria-label="排队发送"]')).toBeNull();
    expect(host.querySelector('[aria-label="评论"]')).toBeNull();
    act(() => type(host.querySelector(".miao-composer-input")!, "跟进"));
    expect(host.querySelector('[aria-label="排队发送"]')).toBeTruthy();
    await vi.waitFor(() => expect(host.querySelector('[aria-label="发送方式"]')).toBeTruthy());
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送方式"]')!.click());
    expect(document.querySelector(".miao-menu-host[role='dialog']")).toBeTruthy();
    expect(document.querySelector('[aria-label="排队发送"]')).toBeTruthy();
  } finally { chat.dispose(); }
});

it.each([true, false])("never clears the next sentence on a delayed steer receipt (success %s)", async success => {
  const draft = new Draft("保留第一句。");
  const runtime = new RuntimeSelection({ pi: vi.fn() }, { agent: "pi", model: "", thinking: "" }, vi.fn());
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const send = vi.fn(async () => { await wait; if (!success) throw Error("offline"); });
  document.body.append(host);
  act(() => render(<Composer draft={draft} runtime={runtime} submit={vi.fn()} allowQueue stop={vi.fn()}
    steer={{ runtime: runtime.value, send }} actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }}
    placeholder="继续回复…" />, host));
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送方式"]')!.click());
  act(() => document.querySelector<HTMLButtonElement>('[aria-label="补充"]')!.click());
  expect(draft.text).toBe("");
  act(() => type(host.querySelector(".miao-composer-input")!, "还有，结尾别动。"));
  await act(async () => { finish(); await wait; });
  expect(send).toHaveBeenCalledWith("保留第一句。");
  expect(draft.text).toBe("还有，结尾别动。");
  expect(draft.failed.length).toBe(success ? 0 : 1);
  if (!success) expect(draft.failed[0]?.parts).toEqual([{type:"text", value:"保留第一句。"}]);
});
