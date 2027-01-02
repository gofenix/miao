/** @vitest-environment happy-dom */
import { readFileSync } from "node:fs";
import { EditorView } from "@codemirror/view";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { DocJob, DocResult } from "../src/core/comments";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import { inlineAiEditorExtension } from "../src/editor/inlineAiExtension";
import { presenceEditorExtension } from "../src/editor/presenceExtension";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import type { ChatProps } from "../src/ui/chat";
import { Composer } from "../src/ui/composer";
import { FloatingChat, type FloatingGeometry } from "../src/ui/floatingChat";
import { Draft } from "../src/ui/shared";

vi.mock("../src/ui/voiceRecorder", () => ({ hasLocalVoice: () => false, startVoiceRecording: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

const css = () => readFileSync("src/styles.css", "utf8");
const rule = (selector: string) => css().split("\n").find(line => line.startsWith(selector + " {")) ?? "";
const choice = { agent: "pi" as const, model: "", thinking: "" };
const load = async () => ({ models: [], defaultEfforts: [] });
const selection = () => new RuntimeSelection({ pi: load, codex: load }, choice, vi.fn());
const actions = () => ({ attach: vi.fn(), remove: vi.fn(async () => {}), report: vi.fn() });
const mount = () => document.body.appendChild(document.createElement("div"));

function composer(draft = new Draft()) {
  const host = mount();
  const runtime = selection();
  const submit = vi.fn();
  const ui = actions();
  const draw = (scope = "a", current = draft) => act(() => render(
    <Composer scope={scope} draft={current} runtime={runtime} submit={submit} actions={ui} placeholder="输入" />, host));
  draw();
  const area = () => host.querySelector<HTMLElement>(".miao-composer-input")!;
  const type = (text: string) => act(() => {
    area().replaceChildren(document.createTextNode(text));
    area().dispatchEvent(new InputEvent("input", { inputType: "insertText" }));
  });
  return { host, runtime, submit, draw, area, type, done: () => act(() => render(null, host)) };
}

it("gives the @ menu an opaque surface, border and selected state from host variables", () => {
  const menu = rule(".miao-mention");
  expect(menu).toContain("background: var(--background-primary)");
  expect(menu).toContain("border: 1px solid var(--background-modifier-border)");
  expect(menu).toContain("border-radius: 8px");
  expect(rule('.miao-mention button[role="option"]:is(:hover, [aria-selected="true"])'))
    .toContain("background: var(--background-modifier-hover)");
  expect(css()).not.toMatch(/\.miao-mention[^{]*\{[^}]*var\(--miao-/);
});

it("dismisses composer dictation help after typing, sending or switching", async () => {
  const draft = new Draft("你好");
  const c = composer(draft);
  const open = () => {
    act(() => c.host.querySelector<HTMLButtonElement>(".miao-voice-button")!.click());
    expect(c.host.querySelector(".miao-voice-help")).toBeTruthy();
  };
  const gone = () => expect(c.host.querySelector(".miao-voice-help")).toBeNull();
  try {
    open();
    c.draw();
    expect(c.host.querySelector(".miao-voice-help")).toBeTruthy();
    c.type("你好呀");
    gone();

    open();
    await act(async () => { c.host.querySelector<HTMLButtonElement>(".miao-send")!.click(); });
    expect(c.submit).toHaveBeenCalledOnce();
    gone();

    open();
    c.draw("b");
    gone();
    c.draw("a");
    gone();

    open();
    c.draw("a", new Draft());
    gone();
    c.draw();

    open();
    act(() => c.runtime.select({ agent: "codex" }));
    gone();

    open();
    const outside = document.body.appendChild(document.createElement("button"));
    act(() => outside.focus());
    gone();
  } finally { c.done(); }
});

it("dismisses inline dictation help after typing, sending or switching", async () => {
  const report = vi.fn();
  const execute = vi.fn(({ request }: DocJob) => new Promise<DocResult>(resolve => {
    request.signal.addEventListener("abort", () => resolve({ status: "stopped", segments: [], text: "" }));
  }));
  const inline = new InlineAgent(
    { read: async () => "text", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() },
    execute, new PresenceBoard(), report, () => choice
  );
  const view = new EditorView({ doc: "text", parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report, runtime: selection(), ui: actions() })] });
  const session = inline.openCompose("n.md", 0);
  const find = <T extends HTMLElement>(selector: string) => vi.waitFor(() => {
    const el = view.dom.querySelector<T>(selector);
    if (!el) throw new Error(selector);
    return el;
  });
  const open = async () => { (await find(".miao-voice-button")).click(); await find(".miao-voice-help"); };
  const gone = () => vi.waitFor(() => expect(view.dom.querySelector(".miao-voice-help")).toBeNull());
  try {
    const area = await find<HTMLTextAreaElement>(".miao-inline-input");
    await open();
    area.value = "改写";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    await gone();

    await open();
    inline.setRuntime(session.id, { agent: "codex" });
    await gone();

    await open();
    (await find(".miao-inline-send")).click();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    await gone();
    await find(".miao-inline-stop");
    expect(view.dom.querySelector(".miao-voice-help")).toBeNull();
  } finally { view.destroy(); view.dom.remove(); inline.dispose(); }
});

it("hides the composer placeholder during IME composition", () => {
  const draft = new Draft();
  const c = composer(draft);
  try {
    const area = c.area();
    expect(area.dataset.empty).toBe("true");
    act(() => { area.dispatchEvent(new CompositionEvent("compositionstart")); });
    expect(area.dataset.empty).toBeUndefined();
    expect(area.hasAttribute("data-composing")).toBe(true);
    act(() => { area.replaceChildren(document.createTextNode("ni")); area.dispatchEvent(new InputEvent("input", { isComposing: true })); });
    act(() => c.runtime.select({ agent: "codex" }));
    expect(area.dataset.empty).toBeUndefined();
    expect(rule(".miao-composer-input[data-composing]::before")).toContain("content: none");

    act(() => { area.replaceChildren(); area.dispatchEvent(new CompositionEvent("compositionend")); });
    expect(area.hasAttribute("data-composing")).toBe(false);
    expect(area.dataset.empty).toBe("true");

    act(() => { area.dispatchEvent(new CompositionEvent("compositionstart")); });
    act(() => { area.replaceChildren(document.createTextNode("你")); area.dispatchEvent(new CompositionEvent("compositionend")); });
    expect(draft.text).toBe("你");
    expect(area.dataset.empty).toBeUndefined();
  } finally { c.done(); }
});

it("opens the minimized capsule on click and keeps it closed after a drag", () => {
  const host = mount();
  Object.defineProperties(host, { clientWidth: { value: 1200 }, clientHeight: { value: 800 } });
  const setShape = vi.fn();
  const geometry: FloatingGeometry = {};
  const chat = { session: { id: "c", title: "对话", updatedAt: 1, messages: [] }, entries: [], queue: [], paused: new Set(),
    attachNote: true, subscribe: () => () => {}, publish: () => {} };
  act(() => render(<FloatingChat geometry={geometry} chat={chat as unknown as ChatProps["chat"]} shape="minimized"
    setShape={setShape} currentNote={() => undefined} openFile={vi.fn()} draft={new Draft()} runtime={selection()}
    actions={actions()} />, host));
  try {
    const capsule = host.querySelector<HTMLButtonElement>(".miao-capsule")!;
    let captured: Element | undefined;
    const proto = HTMLElement.prototype as HTMLElement;
    const original = proto.setPointerCapture;
    proto.setPointerCapture = function () { captured = this; };
    const pointer = (type: string, x: number, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
      Object.defineProperty(event, "pointerId", { value: 1 });
      return event;
    };
    // Browsers dispatch the click on the element holding pointer capture.
    const gesture = (dx: number) => act(() => {
      captured = undefined;
      capsule.querySelector("span")!.dispatchEvent(pointer("pointerdown", 500, 500));
      const target = captured!;
      target.dispatchEvent(pointer("pointermove", 500 + dx, 500));
      target.dispatchEvent(pointer("lostpointercapture", 500 + dx, 500));
      target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: 500 + dx, clientY: 500 }));
    });
    try {
      gesture(30);
      expect(captured).toBe(capsule);
      expect(setShape).not.toHaveBeenCalled();
      expect(geometry.right).toBeTypeOf("number");
      gesture(1);
      expect(setShape).toHaveBeenCalledExactlyOnceWith("expanded");
    } finally { proto.setPointerCapture = original; }
  } finally { act(() => render(null, host)); }
});

it("clears ended presence without dispatching inside a CodeMirror update", () => {
  vi.useFakeTimers();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const presence = new PresenceBoard();
  const view = new EditorView({ doc: "hello world", parent: mount(),
    extensions: [presenceEditorExtension({ presence, path: () => "n.md" })] });
  const add = (id: string) => presence.upsert({ id, agent: "pi", source: "comment", notePath: "n.md", range: { from: 0, to: 5 },
    approximate: false, label: id, phase: "working", taskId: id, startedAt: 1 });
  try {
    add("one");
    vi.advanceTimersByTime(100);
    expect(view.dom.querySelector('[data-miao-presence="one"]')).toBeTruthy();
    presence.remove("one");
    view.dispatch({ selection: { anchor: 2 } });
    vi.advanceTimersByTime(100);
    expect(view.dom.querySelector('[data-miao-presence="one"]')).toBeNull();
    add("two");
    vi.advanceTimersByTime(100);
    expect(view.dom.querySelector('[data-miao-presence="two"]')).toBeTruthy();
    expect(errors).not.toHaveBeenCalled();
  } finally { view.destroy(); presence.dispose(); }
});
