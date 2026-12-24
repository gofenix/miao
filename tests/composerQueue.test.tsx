/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { Composer } from "../src/ui/composer";
import type { ComposerQueue } from "../src/ui/queued";
import { Draft } from "../src/ui/shared";

const host = document.createElement("div");
afterEach(() => { act(() => render(null, host)); vi.restoreAllMocks(); });

function fixture(comment = false) {
  const choice = { agent: "pi" as const, model: "", thinking: "" };
  const runtime = new RuntimeSelection({ pi: vi.fn() }, choice, vi.fn());
  const draft = new Draft("原草稿");
  const submit = vi.fn(), steer = vi.fn(), promote = vi.fn(async () => {}), edit = vi.fn();
  const actions = { attach: vi.fn(), remove: vi.fn(), report: vi.fn() };
  const queue: ComposerQueue = {
    items: ["first", "second", "third", "last"].map(id => ({ id, runtime: choice, text: id })),
    action: id => id === "second" ? undefined : "steer", promote, edit, remove: vi.fn()
  };
  function draw(scope = "a") {
    act(() => render(<Composer queue={queue.items.length ? queue : undefined} scope={scope}
      draft={draft} actions={actions} runtime={runtime} submit={submit} placeholder="输入"
      allowQueue stop={vi.fn()} steer={{ runtime: choice, send: steer }}
      comment={comment ? { toAgent: true, set: vi.fn() } : undefined} />, host));
  }
  draw();
  const input = host.querySelector<HTMLElement>(".miao-composer-input")!;
  const key = (key: string, init: KeyboardEventInit = {}) => act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
  });
  const type = (value: string) => act(() => {
    input.replaceChildren();
    if (value) input.append(document.createTextNode(value));
    else input.append(document.createElement("br"));
    input.dispatchEvent(new InputEvent("input"));
  });
  const click = (selector: string) => act(() => host.querySelector<HTMLButtonElement>(selector)!.click());
  return { draft, input, click, key, type, queue, submit, steer, promote, edit, draw };
}

it.each([false, true])("promotes only the selected message and keeps drafts (comment=%s)", comment => {
  const { click, key, draft, input, promote, steer, submit, type } = fixture(comment);
  expect(host.querySelectorAll(".miao-queue-item")).toHaveLength(2);
  expect(host.querySelectorAll<HTMLButtonElement>(".miao-queue-send")[1]?.disabled).toBe(true);
  click(".miao-queue > button");
  expect(host.querySelectorAll(".miao-queue-item")).toHaveLength(4);
  click(".miao-queue-item:last-of-type .miao-queue-send");
  expect(promote).toHaveBeenCalledWith("last");
  key("Enter", { ctrlKey: true, shiftKey: true });
  expect(promote).toHaveBeenLastCalledWith("first");
  key("Enter", { metaKey: true, shiftKey: true, isComposing: true });
  key("Enter", { shiftKey: true });
  expect(promote).toHaveBeenCalledTimes(2);
  expect(input.textContent).toBe(draft.text);
  expect(draft.text).toBe("原草稿");
  type("");
  key("Enter", { metaKey: true });
  expect(promote).toHaveBeenCalledTimes(3);
  expect(submit).not.toHaveBeenCalled();
  expect(steer).not.toHaveBeenCalled();
});

it("edits text without modifying queued images, engine, or current draft and cancels with Escape", () => {
  const { queue, draw, type, key, draft, input, click, edit, submit } = fixture();
  draft.attachments = [{ path: "draft.png", name: "草稿图" }];
  draft.quotes = ["草稿引用"];
  queue.items[0]!.attachments = [{ path: "queued.png", name: "队列图" }];
  draw();
  click('[aria-label="编辑待发送消息"]');
  expect(input.textContent).toBe("first");
  expect(host.querySelector(".miao-thumbnails button")).toBeNull();
  expect(host.querySelector('[aria-label="停止生成"]')).not.toBeNull();
  type("updated");
  key("Enter");
  expect(edit).toHaveBeenCalledWith("first", "updated");
  expect(queue.items[0]?.attachments?.[0]?.path).toBe("queued.png");
  expect(input.textContent).toContain("原草稿");
  expect(draft.attachments[0]?.path).toBe("draft.png");
  expect(draft.quotes).toEqual(["草稿引用"]);
  draft.caret = 0;
  key("ArrowUp", { altKey: true });
  expect(input.textContent).toBe("last");
  type("discard");
  key("Escape");
  expect(input.textContent).toContain("原草稿");
  expect(edit).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
});

it("never sends stale edits when the queue drains and never leaks edits into another chat", () => {
  const { click, key, type, queue, draw, input, edit, submit } = fixture();
  click('[aria-label="编辑待发送消息"]');
  type("draft edit");
  const items = queue.items;
  queue.items = [];
  draw();
  key("Enter");
  expect(input.textContent).toBe("draft edit");
  expect(edit).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  key("Escape");
  expect(input.textContent).toContain("原草稿");
  queue.items = items;
  draw();
  click('[aria-label="编辑待发送消息"]');
  draw("b");
  expect(input.textContent).toContain("原草稿");
});

it("does not promote busy or hidden items and keeps immediate steering for typed text", async () => {
  const { queue, draw, key, promote, steer } = fixture();
  queue.action = () => "busy";
  draw();
  expect([...host.querySelectorAll<HTMLButtonElement>(".miao-queue-item button")].every(b => b.disabled)).toBe(true);
  key("Enter", { metaKey: true, shiftKey: true });
  queue.action = () => "restart";
  draw();
  expect(host.querySelector(".miao-queue-send")?.getAttribute("aria-label")).toContain("先停下，改说这条");
  queue.hidden = true;
  draw();
  key("Enter", { ctrlKey: true, shiftKey: true });
  expect(promote).not.toHaveBeenCalled();
  key("Enter", { metaKey: true });
  expect(steer).toHaveBeenCalledWith("原草稿");
});
