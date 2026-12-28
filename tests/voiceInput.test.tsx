/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { Composer } from "../src/ui/composer";
import { Draft } from "../src/ui/shared";
import { dictationHelp, findDictation, VoiceButton } from "../src/ui/voiceInput";

const host = document.body.appendChild(document.createElement("div"));
afterEach(() => act(() => render(null, host)));
const button = () => host.querySelector<HTMLButtonElement>(".miao-voice-button")!;
const electron = (remote: unknown) => ({ require: (id: string) => id === "electron" ? { remote } : undefined }) as unknown as Window;

it("starts macOS dictation through the native menu action", () => {
  const sendActionToFirstResponder = vi.fn();
  const dictation = findDictation(electron({ Menu: { sendActionToFirstResponder } }), "darwin")!;
  dictation.start();
  dictation.stop();
  expect(sendActionToFirstResponder.mock.calls).toEqual([["startDictation:"], ["stopDictation:"]]);
});

it("clicks an exposed dictation menu item and gives up when none exists", () => {
  const click = vi.fn();
  const Menu = { getApplicationMenu: () => ({ items: [{ label: "编辑", submenu: { items: [{ label: "开始听写…", click }] } }] }) };
  findDictation(electron({ Menu }), "darwin")!.start();
  expect(click).toHaveBeenCalledOnce();
  expect(findDictation(electron({ Menu: { getApplicationMenu: () => ({ items: [] }) } }), "darwin")).toBeUndefined();
  expect(findDictation(electron({ Menu: { sendActionToFirstResponder: vi.fn() } }), "win32")).toBeUndefined();
  expect(findDictation({} as Window, "darwin")).toBeUndefined();
});

function dictating() {
  const calls: string[] = [];
  const dictation = { start: () => calls.push("start"), stop: () => calls.push("stop") };
  const input = document.body.appendChild(document.createElement("textarea"));
  const other = document.body.appendChild(document.createElement("textarea"));
  const draw = (disabled = false) => act(() => render(<VoiceButton focus={() => { calls.push("focus"); input.focus(); }}
    help={vi.fn()} dictation={dictation} disabled={disabled} />, host));
  draw();
  return { calls, input, other, draw, done: () => { input.remove(); other.remove(); } };
}

it("focuses before dictating and stops on unmount", () => {
  const { calls, done } = dictating();
  expect(calls).toEqual([]);
  expect(button().getAttribute("aria-label")).toBe("开始系统听写");
  act(() => button().click());
  expect(calls).toEqual(["focus", "start"]);
  act(() => render(null, host));
  expect(calls).toEqual(["focus", "start", "stop"]);
  done();
});

it("leaves dictation alone once focus has moved elsewhere", () => {
  const { calls, other, draw, done } = dictating();
  act(() => button().click());
  other.focus();
  draw(true);
  draw();
  act(() => button().click());
  other.focus();
  act(() => render(null, host));
  expect(calls).not.toContain("stop");
  done();
});

it("leaves dictation alone when the window lost focus", () => {
  const { calls, done } = dictating();
  act(() => button().click());
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  act(() => render(null, host));
  focused.mockRestore();
  expect(calls).not.toContain("stop");
  done();
});

it("is labelled as help in the composer when dictation is unavailable", () => {
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const actions = { attach: vi.fn(), remove: vi.fn(), report: vi.fn() };
  act(() => render(<Composer draft={new Draft()} runtime={runtime} submit={vi.fn()} actions={actions} placeholder="输入" />, host));
  expect(button().previousElementSibling?.classList.contains("miao-add-image")).toBe(true);
  expect(button().getAttribute("aria-label")).toBe("系统听写帮助");
  act(() => button().click());
  expect(document.activeElement).toBe(host.querySelector(".miao-composer-input"));
  expect(host.querySelector(".miao-quote-hint")?.textContent).toBe(dictationHelp());
});
