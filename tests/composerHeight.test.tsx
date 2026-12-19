/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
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

it.each([true, false])("queues instead of steering Antigravity in comment=%s", async comment => {
  const draft = new Draft("继续");
  const runtime = new RuntimeSelection({ agy: async () => ({ models: [], defaultEfforts: [] }) },
    { agent: "agy", model: "", thinking: "" }, vi.fn());
  const host = document.createElement("div");
  const submit = vi.fn(), steer = vi.fn();
  const actions = { attach: vi.fn(), remove: vi.fn(), report: vi.fn() };
  act(() => render(<Composer draft={draft} runtime={runtime} submit={submit} actions={actions}
    comment={comment ? { toAgent: true, set: vi.fn() } : undefined}
    placeholder="继续" allowQueue stop={vi.fn()} steer={{ agent: "agy", send: steer }} />, host));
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
