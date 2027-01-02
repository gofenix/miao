/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import { options, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { DocJob, DocResult } from "../src/core/comments";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import { inlineAiEditorExtension } from "../src/editor/inlineAiExtension";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { Composer } from "../src/ui/composer";
import { commentDraftFilled, Draft } from "../src/ui/shared";
import { dictationHelp, findDictation, VoiceButton } from "../src/ui/voiceInput";

const voice = vi.hoisted(() => ({ local: false, start: vi.fn(), checks: 0 }));
vi.mock("../src/ui/voiceRecorder", () => ({
  hasLocalVoice: () => { voice.checks++; return voice.local; },
  startVoiceRecording: (signal: AbortSignal, onLevel: (level: number) => void, onPartial?: (text: string) => void, onError?: (error: unknown) => void) =>
    voice.start(signal, onLevel, onPartial, onError)
}));

const host = document.body.appendChild(document.createElement("div"));
afterEach(() => {
  voice.local = false;
  voice.checks = 0;
  voice.start.mockReset();
  vi.useRealTimers();
  act(() => render(null, host));
});
const button = () => host.querySelector<HTMLButtonElement>(".miao-voice-button")!;
const live = () => host.querySelector<HTMLElement>(".miao-voice-live")!;
const electron = (remote: unknown) => ({ require: (id: string) => id === "electron" ? { remote } : undefined }) as unknown as Window;
const choice = { agent: "pi" as const, model: "", thinking: "" };
const load = async () => ({ models: [], defaultEfforts: [] });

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
  expect(button().closest(".miao-voice-idle")?.previousElementSibling?.classList.contains("miao-add-image")).toBe(true);
  expect(button().getAttribute("aria-label")).toBe("系统听写帮助");
  act(() => button().click());
  expect(document.activeElement).toBe(host.querySelector(".miao-composer-input"));
  expect(host.querySelector(".miao-quote-hint")?.textContent).toBe(dictationHelp());
});

function recording(transcript = "你好") {
  let onLevel: ((level: number) => void) | undefined;
  let onPartial: ((text: string) => void) | undefined;
  let onError: ((error: unknown) => void) | undefined;
  let finish: ((text: string) => void) | undefined;
  let fail: ((error: unknown) => void) | undefined;
  voice.local = true;
  voice.start.mockImplementation(async (signal: AbortSignal, level: (value: number) => void, partial?: (text: string) => void, error?: (reason: unknown) => void) => {
    onLevel = level;
    onPartial = partial;
    onError = error;
    return {
      stop: () => new Promise<string>((resolve, reject) => {
        const abort = () => reject(new DOMException("已停止", "AbortError"));
        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
        finish = resolve;
        fail = reject;
      }).then(text => text || transcript)
    };
  });
  return {
    level: (value: number) => onLevel?.(value),
    partial: (text: string) => onPartial?.(text),
    error: (reason: unknown) => onError?.(reason),
    complete: (text = transcript) => finish?.(text),
    reject: (error: unknown) => fail?.(error)
  };
}

async function startLocal() {
  await act(async () => { button().click(); });
  await vi.waitFor(() => expect(live()?.querySelector(".miao-voice-stop")).toBeTruthy());
}

it("records locally with a compact meter, timer, stop and cancel", async () => {
  const rec = recording();
  const insert = vi.fn();
  act(() => render(<VoiceButton focus={vi.fn()} help={vi.fn()} insert={insert} />, host));
  expect(button().getAttribute("aria-label")).toBe("开始语音输入");
  await startLocal();
  expect(live().querySelector(".miao-voice-dot")).toBeNull();
  expect(live().querySelectorAll(".miao-voice-bars i")).toHaveLength(5);
  expect(live().querySelector(".miao-voice-time")?.textContent).toBe("00:00");
  expect(live().querySelector(".miao-voice-stop")).toBeTruthy();
  expect(live().querySelector(".miao-voice-cancel")).toBeTruthy();
  act(() => rec.level(0.9));
  expect((live().querySelectorAll(".miao-voice-bars i")[4] as HTMLElement).style.height).toBe("13px");
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  expect(live().textContent).toContain("转写中…");
  await act(async () => { rec.complete("填入"); });
  await vi.waitFor(() => expect(insert).toHaveBeenCalledWith("填入"));
  expect(button()).toBeTruthy();
});

it("cancels recording and ignores a late transcript", async () => {
  const rec = recording();
  const insert = vi.fn();
  act(() => render(<VoiceButton focus={vi.fn()} help={vi.fn()} insert={insert} />, host));
  await startLocal();
  act(() => live().querySelector<HTMLButtonElement>(".miao-voice-cancel")!.click());
  rec.complete("不该出现");
  await act(async () => {});
  expect(insert).not.toHaveBeenCalled();
  expect(button()).toBeTruthy();
});

it("does not insert after unmount", async () => {
  const rec = recording();
  const insert = vi.fn();
  act(() => render(<VoiceButton focus={vi.fn()} help={vi.fn()} insert={insert} />, host));
  await startLocal();
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  act(() => render(null, host));
  rec.complete("卸载后");
  await act(async () => {});
  expect(insert).not.toHaveBeenCalled();
});

it("shows a clear error when recording or transcription fails", async () => {
  voice.local = true;
  voice.start.mockRejectedValue(new Error("需要麦克风权限"));
  const help = vi.fn();
  act(() => render(<VoiceButton focus={vi.fn()} help={help} insert={vi.fn()} />, host));
  await act(async () => { button().click(); });
  await vi.waitFor(() => expect(live().querySelector(".miao-voice-error-text")?.textContent).toContain("需要麦克风权限"));
  expect(help).not.toHaveBeenCalled();
  expect(live().querySelector(".miao-voice-retry")).toBeTruthy();
  expect(live().querySelector(".miao-voice-dismiss")).toBeTruthy();
  act(() => live().querySelector<HTMLButtonElement>(".miao-voice-dismiss")!.click());

  const rec = recording();
  act(() => render(<VoiceButton focus={vi.fn()} help={help} insert={vi.fn()} />, host));
  await startLocal();
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  await act(async () => { rec.reject(new Error("本地语音转写失败。")); });
  await vi.waitFor(() => expect(live().querySelector(".miao-voice-error-text")?.textContent).toContain("本地语音转写失败。"));
  expect(help).not.toHaveBeenCalled();
});

function composer(draft = new Draft()) {
  const runtime = new RuntimeSelection({ pi: load, codex: load }, choice, vi.fn());
  const submit = vi.fn();
  const draw = (scope = "a", current = draft) => act(() => render(
    <Composer scope={scope} draft={current} runtime={runtime} submit={submit} actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} placeholder="输入" />, host));
  draw();
  return { draft, submit, draw };
}

it("inserts the transcript at the original caret and keeps quotes and attachments", async () => {
  const rec = recording();
  const draft = new Draft("前后");
  draft.caret = 1;
  draft.quote("引用");
  draft.caret = 2;
  draft.attachments = [{ path: "attachments/a.png", name: "a.png" }];
  const c = composer(draft);
  await startLocal();
  expect(commentDraftFilled(host)).toBe(true);
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  await act(async () => { rec.complete("语音"); });
  await vi.waitFor(() => expect(draft.text).toContain("语音"));
  expect(draft.chips.map(chip => chip.text)).toEqual(["引用"]);
  expect(draft.attachments).toEqual([{ path: "attachments/a.png", name: "a.png" }]);
  expect(c.submit).not.toHaveBeenCalled();
});

it("does not write a transcript into another session draft", async () => {
  const rec = recording();
  const first = new Draft("甲");
  const second = new Draft("乙");
  const c = composer(first);
  await startLocal();
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  c.draw("b", second);
  rec.complete("串写");
  await act(async () => {});
  expect(first.text).toBe("甲");
  expect(second.text).toBe("乙");
});

it("resets the live voice UI when the token changes", async () => {
  recording();
  const draw = (token: string) => act(() => render(<VoiceButton token={token} focus={vi.fn()} help={vi.fn()} insert={vi.fn()} />, host));
  draw("a");
  await startLocal();
  draw("b");
  expect(host.querySelector(".miao-voice-live")).toBeNull();
  expect(button().getAttribute("aria-label")).toBe("开始语音输入");
});

it("waits for the microphone without timing and can cancel", async () => {
  let release: (() => void) | undefined;
  voice.local = true;
  voice.start.mockImplementation((_signal: AbortSignal, _level: (value: number) => void) => new Promise(resolve => {
    release = () => resolve({ stop: async () => "迟了" });
  }));
  const insert = vi.fn();
  act(() => render(<VoiceButton focus={vi.fn()} help={vi.fn()} insert={insert} />, host));
  await act(async () => { button().click(); });
  await vi.waitFor(() => expect(live().textContent).toContain("等待麦克风…"));
  expect(live().querySelector(".miao-voice-time")).toBeNull();
  expect(live().querySelector(".miao-voice-stop")).toBeNull();
  act(() => live().querySelector<HTMLButtonElement>(".miao-voice-cancel")!.click());
  release?.();
  await act(async () => {});
  expect(insert).not.toHaveBeenCalled();
  expect(button()).toBeTruthy();
});

it("hints when transcription is empty", async () => {
  const rec = recording();
  const help = vi.fn();
  const insert = vi.fn();
  act(() => render(<VoiceButton focus={vi.fn()} help={help} insert={insert} />, host));
  await startLocal();
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  await act(async () => { rec.complete("   "); });
  await vi.waitFor(() => expect(live().classList.contains("miao-voice-empty")).toBe(true));
  expect(live().textContent).toBe("没有听到语音");
  expect(insert).not.toHaveBeenCalled();
  expect(help).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(button()).toBeTruthy(), { timeout: 3500 });
});

it("keeps the live composer caret instead of resetting it before recording", async () => {
  const rec = recording();
  const draft = new Draft("你好世界");
  draft.caret = 4;
  composer(draft);
  const area = host.querySelector<HTMLElement>(".miao-composer-input")!;
  act(() => {
    area.focus();
    const text = area.firstChild!;
    const range = document.createRange();
    range.setStart(text, 2);
    range.collapse(true);
    const sel = document.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    draft.caret = 4;
  });
  await startLocal();
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  await act(async () => { rec.complete("啊"); });
  await vi.waitFor(() => expect(draft.text).toBe("你好啊世界"));
});

it("does not overwrite composer edits made while transcribing", async () => {
  const rec = recording();
  const draft = new Draft("原稿");
  draft.caret = 2;
  composer(draft);
  await startLocal();
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  const area = host.querySelector<HTMLElement>(".miao-composer-input")!;
  act(() => {
    area.replaceChildren(document.createTextNode("原稿改过"));
    area.dispatchEvent(new InputEvent("input", { inputType: "insertText" }));
    draft.caret = 4;
  });
  await act(async () => { rec.complete("语音"); });
  await vi.waitFor(() => expect(draft.text).toContain("语音"));
  expect(draft.text).toContain("改过");
  expect(draft.text).not.toBe("原稿语音");
});

it("does not steal focus back after transcription", async () => {
  const rec = recording();
  const draft = new Draft("留着");
  composer(draft);
  await startLocal();
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  const outside = document.body.appendChild(document.createElement("textarea"));
  act(() => outside.focus());
  await act(async () => { rec.complete("语音"); });
  await vi.waitFor(() => expect(draft.text).toContain("语音"));
  expect(document.activeElement).toBe(outside);
  outside.remove();
});

it("fills a queued composer edit from voice input", async () => {
  const rec = recording();
  const draft = new Draft("旁边草稿");
  const queue = {
    items: [{ id: "q1", text: "排队原文", runtime: choice, attachments: [] as { path: string; name: string }[] }],
    action: () => "steer" as const,
    promote: vi.fn(), edit: vi.fn(), remove: vi.fn()
  };
  const runtime = new RuntimeSelection({ pi: load, codex: load }, choice, vi.fn());
  act(() => render(<Composer queue={queue} draft={draft} runtime={runtime} submit={vi.fn()}
    actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} placeholder="输入" />, host));
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="编辑待发送消息"]')!.click());
  await vi.waitFor(() => expect(host.querySelector(".miao-composer-input")?.textContent).toBe("排队原文"));
  await startLocal();
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  await act(async () => { rec.complete("补一句"); });
  await vi.waitFor(() => expect(host.querySelector(".miao-composer-input")?.textContent).toContain("补一句"));
  expect(draft.text).toBe("旁边草稿");
});

it("holds a composer transcript until composition ends", async () => {
  const rec = recording();
  const draft = new Draft("原稿");
  draft.caret = 2;
  const c = composer(draft);
  await startLocal();
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  const area = host.querySelector<HTMLElement>(".miao-composer-input")!;
  act(() => { area.dispatchEvent(new CompositionEvent("compositionstart")); });
  await act(async () => { rec.complete("语音"); });
  expect(draft.text).toBe("原稿");
  act(() => {
    area.replaceChildren(document.createTextNode("原稿拼"));
    area.dispatchEvent(new CompositionEvent("compositionend"));
  });
  await vi.waitFor(() => expect(draft.text).toContain("语音"));
  expect(draft.text).toContain("拼");
  expect(c.submit).not.toHaveBeenCalled();
});

it("drops a pending composer transcript after switching drafts", async () => {
  const rec = recording();
  const first = new Draft("甲");
  const second = new Draft("乙");
  const c = composer(first);
  await startLocal();
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  act(() => { host.querySelector(".miao-composer-input")!.dispatchEvent(new CompositionEvent("compositionstart")); });
  await act(async () => { rec.complete("语音"); });
  c.draw("b", second);
  await act(async () => {});
  expect(first.text).toBe("甲");
  expect(second.text).toBe("乙");
  act(() => render(null, host));
  expect(first.text).toBe("甲");
  expect(second.text).toBe("乙");
});

it("holds an inline transcript until composition ends", async () => {
  const rec = recording();
  const report = vi.fn();
  const execute = vi.fn(({ request }: DocJob) => new Promise<DocResult>(resolve => {
    request.signal.addEventListener("abort", () => resolve({ status: "stopped", segments: [], text: "" }));
  }));
  const inline = new InlineAgent(
    { read: async () => "text", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() },
    execute, new PresenceBoard(), report, () => choice
  );
  const runtime = new RuntimeSelection({ pi: load, codex: load }, choice, vi.fn());
  const ui = { report, remove: vi.fn(async () => {}), attach: vi.fn() };
  const view = new EditorView({ doc: "text", parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report, runtime, ui })] });
  const session = inline.openCompose("n.md", 0);
  const find = <T extends HTMLElement>(selector: string) => vi.waitFor(() => {
    const el = view.dom.querySelector<T>(selector);
    if (!el) throw new Error(selector);
    return el;
  });
  try {
    const area = await find<HTMLTextAreaElement>(".miao-inline-input");
    area.value = "改写";
    area.setSelectionRange(2, 2);
    area.dispatchEvent(new Event("input", { bubbles: true }));
    await act(async () => { (await find<HTMLButtonElement>(".miao-voice-button")).click(); });
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-voice-stop")).toBeTruthy());
    await act(async () => { (await find<HTMLButtonElement>(".miao-voice-stop")).click(); });
    area.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    await act(async () => { rec.complete("语音"); });
    expect(session.prompt).toBe("改写");
    area.value = "改写拼";
    area.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await vi.waitFor(() => expect(session.prompt).toContain("语音"));
    expect(session.prompt).toContain("拼");
  } finally { view.destroy(); view.dom.remove(); inline.dispose(); }
});

it("inserts inline AI transcripts into the original prompt caret", async () => {
  const rec = recording();
  const report = vi.fn();
  const execute = vi.fn(({ request }: DocJob) => new Promise<DocResult>(resolve => {
    request.signal.addEventListener("abort", () => resolve({ status: "stopped", segments: [], text: "" }));
  }));
  const inline = new InlineAgent(
    { read: async () => "text", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() },
    execute, new PresenceBoard(), report, () => choice
  );
  const runtime = new RuntimeSelection({ pi: load, codex: load }, choice, vi.fn());
  const ui = { report, remove: vi.fn(async () => {}), attach: vi.fn() };
  const view = new EditorView({ doc: "text", parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report, runtime, ui })] });
  const session = inline.openCompose("n.md", 0);
  const find = <T extends HTMLElement>(selector: string) => vi.waitFor(() => {
    const el = view.dom.querySelector<T>(selector);
    if (!el) throw new Error(selector);
    return el;
  });
  try {
    const area = await find<HTMLTextAreaElement>(".miao-inline-input");
    area.value = "改写这里";
    area.setSelectionRange(2, 2);
    area.dispatchEvent(new Event("input", { bubbles: true }));
    await act(async () => { (await find<HTMLButtonElement>(".miao-voice-button")).click(); });
    await find(".miao-voice-live");
    await act(async () => { (await find<HTMLButtonElement>(".miao-voice-stop")).click(); });
    await act(async () => { rec.complete("语音"); });
    await vi.waitFor(() => expect(session.prompt).toBe("改写语音这里"));
    expect(execute).not.toHaveBeenCalled();
  } finally { view.destroy(); view.dom.remove(); inline.dispose(); }
});

it("shows a live preview above the toolbar without changing the draft", async () => {
  const rec = recording();
  const draft = new Draft("原稿");
  composer(draft);
  await startLocal();
  act(() => rec.partial("正在识别的长句预览"));
  await vi.waitFor(() => expect(host.querySelector(".miao-voice-preview")?.textContent).toBe("正在识别的长句预览"));
  const preview = host.querySelector(".miao-voice-preview")!;
  const tools = host.querySelector(".miao-composer-tools")!;
  expect(preview.compareDocumentPosition(tools) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(draft.text).toBe("原稿");
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  await act(async () => { rec.complete("终稿"); });
  await vi.waitFor(() => expect(draft.text).toContain("终稿"));
  expect(draft.text).not.toContain("正在识别的长句预览");
  expect(host.querySelector(".miao-voice-preview")).toBeNull();
});

it("offers system dictation after a helper error without switching automatically", async () => {
  voice.local = true;
  voice.start.mockRejectedValue(new Error("缺少语言包"));
  const help = vi.fn();
  const calls: string[] = [];
  const dictation = { start: () => calls.push("start"), stop: () => calls.push("stop") };
  act(() => render(<VoiceButton focus={() => calls.push("focus")} help={help} dictation={dictation} insert={vi.fn()} />, host));
  await act(async () => { button().click(); });
  await vi.waitFor(() => expect(live().querySelector(".miao-voice-error-text")?.textContent).toContain("缺少语言包"));
  expect(help).not.toHaveBeenCalled();
  expect(calls).toEqual(["focus", "focus"]);
  const fallback = host.querySelector<HTMLButtonElement>(".miao-voice-fallback")!;
  expect(fallback).toBeTruthy();
  act(() => fallback.click());
  expect(calls).toEqual(["focus", "focus", "focus", "start"]);
});

it("checks native voice availability once per button lifetime", () => {
  voice.local = true;
  const draw = () => act(() => render(<VoiceButton focus={vi.fn()} help={vi.fn()} insert={vi.fn()} />, host));
  draw();
  draw();
  expect(voice.checks).toBe(1);
});

it("shows a helper error that arrives while recording", async () => {
  const rec = recording();
  const help = vi.fn();
  act(() => render(<VoiceButton focus={vi.fn()} help={help} insert={vi.fn()} dictation={null} />, host));
  await startLocal();
  act(() => rec.error(new Error("缺少语言包")));
  await vi.waitFor(() => expect(live().querySelector(".miao-voice-error-text")?.textContent).toContain("缺少语言包"));
  expect(help).not.toHaveBeenCalled();
  act(() => live().querySelector<HTMLButtonElement>(".miao-voice-dismiss")!.click());
  expect(button()).toBeTruthy();
});

const press = (el: EventTarget, key: string) =>
  act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });

it("blocks send while the microphone is preparing", async () => {
  voice.local = true;
  voice.start.mockImplementation(() => new Promise(() => {}));
  const c = composer(new Draft("已有草稿"));
  await act(async () => { button().click(); });
  await vi.waitFor(() => expect(live().textContent).toContain("等待麦克风…"));
  expect(host.querySelector<HTMLButtonElement>(".miao-send")!.disabled).toBe(true);
  press(host.querySelector(".miao-composer-input")!, "Enter");
  expect(c.submit).not.toHaveBeenCalled();
});

it("sends after dictation when Enter is pressed while recording, even from an empty draft", async () => {
  const rec = recording();
  const c = composer(new Draft());
  await startLocal();
  expect(host.querySelector<HTMLButtonElement>(".miao-send")!.disabled).toBe(false);
  press(host.querySelector(".miao-composer-input")!, "Enter");
  expect(c.submit).not.toHaveBeenCalled();
  await act(async () => { rec.complete("直接发出"); });
  await vi.waitFor(() => expect(c.submit).toHaveBeenCalledOnce());
  expect(c.submit.mock.calls[0]![0]).toContain("直接发出");
});

it("does not send twice if Enter is pressed again while transcribing", async () => {
  const rec = recording();
  const c = composer(new Draft("原稿"));
  await startLocal();
  const area = host.querySelector(".miao-composer-input")!;
  press(area, "Enter");
  press(area, "Enter");
  await act(async () => { rec.complete("补一句"); });
  await vi.waitFor(() => expect(c.submit).toHaveBeenCalledOnce());
});

it("does not send when recording is cancelled, fails, or has no speech", async () => {
  const rec = recording();
  const c = composer(new Draft());
  await startLocal();
  press(host.querySelector(".miao-composer-input")!, "Enter");
  act(() => live().querySelector<HTMLButtonElement>(".miao-voice-cancel")!.click());
  rec.complete("不该发出");
  await act(async () => {});
  expect(c.submit).not.toHaveBeenCalled();

  const failed = recording();
  await startLocal();
  press(host.querySelector(".miao-composer-input")!, "Enter");
  await act(async () => { failed.reject(new Error("转写失败")); });
  await vi.waitFor(() => expect(live().classList.contains("miao-voice-error")).toBe(true));
  expect(c.submit).not.toHaveBeenCalled();
  act(() => live().querySelector<HTMLButtonElement>(".miao-voice-dismiss")!.click());

  const empty = recording();
  await startLocal();
  press(host.querySelector(".miao-composer-input")!, "Enter");
  await act(async () => { empty.complete("  "); });
  await vi.waitFor(() => expect(live().classList.contains("miao-voice-empty")).toBe(true));
  expect(c.submit).not.toHaveBeenCalled();
});

it("cancels only the current recording on Escape and keeps the draft", async () => {
  recording();
  const draft = new Draft("留下原稿");
  const c = composer(draft);
  await startLocal();
  press(document, "Escape");
  expect(draft.text).toBe("留下原稿");
  expect(button()).toBeTruthy();
  expect(c.submit).not.toHaveBeenCalled();
});

it("sends a comment after dictation", async () => {
  const rec = recording();
  const runtime = new RuntimeSelection({ pi: load, codex: load }, choice, vi.fn());
  const submit = vi.fn();
  act(() => render(<Composer draft={new Draft()} runtime={runtime} submit={submit}
    comment={{ toAgent: true, set: vi.fn() }} actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} placeholder="评论" />, host));
  await startLocal();
  press(host.querySelector(".miao-composer-input")!, "Enter");
  await act(async () => { rec.complete("评论语音"); });
  await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]![0]).toContain("评论语音");
});

it("updates a queued composer edit after dictation", async () => {
  const rec = recording();
  const queue = {
    items: [{ id: "q1", text: "排队原文", runtime: choice, attachments: [] as { path: string; name: string }[] }],
    action: () => "steer" as const,
    promote: vi.fn(), edit: vi.fn(), remove: vi.fn()
  };
  const runtime = new RuntimeSelection({ pi: load, codex: load }, choice, vi.fn());
  act(() => render(<Composer queue={queue} draft={new Draft("旁边草稿")} runtime={runtime} submit={vi.fn()}
    actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} placeholder="输入" />, host));
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="编辑待发送消息"]')!.click());
  await vi.waitFor(() => expect(host.querySelector(".miao-composer-input")?.textContent).toBe("排队原文"));
  await startLocal();
  press(host.querySelector(".miao-composer-input")!, "Enter");
  await act(async () => { rec.complete("补一句"); });
  await vi.waitFor(() => expect(queue.edit).toHaveBeenCalled());
  expect(String(queue.edit.mock.calls[0]![1])).toContain("补一句");
});

it("sends inline AI after dictation", async () => {
  const rec = recording();
  const report = vi.fn();
  const execute = vi.fn(({ request }: DocJob) => new Promise<DocResult>(resolve => {
    request.signal.addEventListener("abort", () => resolve({ status: "stopped", segments: [], text: "" }));
  }));
  const inline = new InlineAgent(
    { read: async () => "text", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() },
    execute, new PresenceBoard(), report, () => choice
  );
  const runtime = new RuntimeSelection({ pi: load, codex: load }, choice, vi.fn());
  const ui = { report, remove: vi.fn(async () => {}), attach: vi.fn() };
  const view = new EditorView({ doc: "text", parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report, runtime, ui })] });
  inline.openCompose("n.md", 0);
  const find = <T extends HTMLElement>(selector: string) => vi.waitFor(() => {
    const el = view.dom.querySelector<T>(selector);
    if (!el) throw new Error(selector);
    return el;
  });
  try {
    const area = await find<HTMLTextAreaElement>(".miao-inline-input");
    await act(async () => { (await find<HTMLButtonElement>(".miao-voice-button")).click(); });
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-voice-stop")).toBeTruthy());
    press(area, "Enter");
    await act(async () => { rec.complete("行内语音"); });
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
  } finally { view.destroy(); view.dom.remove(); inline.dispose(); }
});

it("updates a queued inline edit after dictation", async () => {
  const rec = recording();
  const report = vi.fn();
  const execute = vi.fn(({ request }: DocJob) => new Promise<DocResult>(resolve => {
    request.signal.addEventListener("abort", () => resolve({ status: "stopped", segments: [], text: "" }));
  }));
  const inline = new InlineAgent(
    { read: async () => "text", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() },
    execute, new PresenceBoard(), report, () => choice
  );
  const runtime = new RuntimeSelection({ pi: load, codex: load }, choice, vi.fn());
  const ui = { report, remove: vi.fn(async () => {}), attach: vi.fn() };
  const view = new EditorView({ doc: "text", parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report, runtime, ui })] });
  const session = inline.openCompose("n.md", 0);
  const find = <T extends HTMLElement>(selector: string) => vi.waitFor(() => {
    const el = view.dom.querySelector<T>(selector);
    if (!el) throw new Error(selector);
    return el;
  });
  try {
    await find(".miao-inline-input");
    await inline.send(session.id, "start", undefined, true);
    await inline.send(session.id, "排队原文", undefined, true);
    (await find('[aria-label="编辑待发送消息"]')).click();
    const area = await find<HTMLTextAreaElement>(".miao-inline-input");
    await vi.waitFor(() => expect(area.value).toBe("排队原文"));
    await act(async () => { (await find<HTMLButtonElement>(".miao-voice-button")).click(); });
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-voice-stop")).toBeTruthy());
    press(area, "Enter");
    await act(async () => { rec.complete("补一句"); });
    await vi.waitFor(() => expect(inline.queueOf(session.id).some(item => item.text.includes("补一句"))).toBe(true));
    expect(session.inputDraft ?? "").not.toContain("补一句");
  } finally { view.destroy(); view.dom.remove(); inline.dispose(); }
});

it("re-enables another mounted composer after the recording owner releases", async () => {
  recording();
  const runtime = new RuntimeSelection({ pi: load, codex: load }, choice, vi.fn());
  const actions = { attach: vi.fn(), remove: vi.fn(), report: vi.fn() };
  act(() => render(<>
    <Composer draft={new Draft("对话")} runtime={runtime} submit={vi.fn()} actions={actions} placeholder="输入" />
    <Composer draft={new Draft()} runtime={runtime} submit={vi.fn()} comment={{ toAgent: true, set: vi.fn() }}
      actions={actions} placeholder="评论" />
  </>, host));
  const buttons = () => [...host.querySelectorAll<HTMLButtonElement>(".miao-voice-button")];
  expect(buttons()).toHaveLength(2);
  await act(async () => { buttons()[0]!.click(); });
  await vi.waitFor(() => expect(live()?.querySelector(".miao-voice-stop")).toBeTruthy());
  expect(buttons()).toHaveLength(1);
  expect(buttons()[0]!.disabled).toBe(true);
  act(() => live().querySelector<HTMLButtonElement>(".miao-voice-cancel")!.click());
  await vi.waitFor(() => expect(buttons()).toHaveLength(2));
  expect(buttons().every(item => !item.disabled)).toBe(true);
});

it("keeps a newer recording of the same owner when an earlier start finishes late", async () => {
  let finishFirst: ((session: { stop: () => Promise<string> }) => void) | undefined;
  const rec = recording();
  voice.start.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
  const insert = vi.fn();
  act(() => render(<VoiceButton focus={vi.fn()} help={vi.fn()} insert={insert} />, host));
  await act(async () => { button().click(); });
  await vi.waitFor(() => expect(live().textContent).toContain("等待麦克风…"));
  act(() => live().querySelector<HTMLButtonElement>(".miao-voice-cancel")!.click());
  await startLocal();
  finishFirst?.({ stop: async () => "迟了" });
  await act(async () => {});
  expect(live()?.querySelector(".miao-voice-stop")).toBeTruthy();
  expect(insert).not.toHaveBeenCalled();
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  await act(async () => { rec.complete("新录音"); });
  await vi.waitFor(() => expect(insert).toHaveBeenCalledWith("新录音"));
});

it("does not swallow Escape in another editor after a finished empty or error prompt", async () => {
  const rec = recording();
  act(() => render(<VoiceButton focus={vi.fn()} help={vi.fn()} insert={vi.fn()} />, host));
  await startLocal();
  await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
  await act(async () => { rec.complete("   "); });
  await vi.waitFor(() => expect(live().classList.contains("miao-voice-empty")).toBe(true));
  const outside = document.body.appendChild(document.createElement("textarea"));
  const emptyEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  outside.dispatchEvent(emptyEsc);
  expect(emptyEsc.defaultPrevented).toBe(false);
  outside.remove();
  act(() => render(null, host));

  voice.local = true;
  voice.start.mockRejectedValue(new Error("需要麦克风权限"));
  act(() => render(<VoiceButton focus={vi.fn()} help={vi.fn()} insert={vi.fn()} />, host));
  await act(async () => { button().click(); });
  await vi.waitFor(() => expect(live().classList.contains("miao-voice-error")).toBe(true));
  const editor = document.body.appendChild(document.createElement("textarea"));
  const errorEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  editor.dispatchEvent(errorEsc);
  expect(errorEsc.defaultPrevented).toBe(false);
  editor.remove();
});

const METER_LEVELS = 40;
const METER_PREVIEWS = 10;
const METER_ELAPSED_MS = 1000;

function countRenders() {
  const names = new Map<string, number>();
  const hooks = options as typeof options & { __r?: (vnode: { type?: unknown }) => void };
  const previous = hooks.__r;
  hooks.__r = vnode => {
    if (typeof vnode.type === "function") {
      const type = vnode.type as { name?: string; displayName?: string };
      const name = type.name || type.displayName || "anonymous";
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    previous?.(vnode);
  };
  return {
    names,
    stop: () => { hooks.__r = previous; }
  };
}

async function startLocalNow() {
  await act(async () => { button().click(); });
  await act(async () => {});
  expect(live()?.querySelector(".miao-voice-stop")).toBeTruthy();
}

function meterBurst(rec: ReturnType<typeof recording>) {
  for (let i = 0; i < METER_LEVELS; i++) act(() => rec.level(0.2 + (i % 8) * 0.1));
  for (let i = 0; i < METER_PREVIEWS; i++) act(() => rec.partial("预览" + i));
  act(() => { vi.advanceTimersByTime(METER_ELAPSED_MS); });
}

it("keeps the composer still while the meter, preview and timer update", async () => {
  const rec = recording();
  const renders = countRenders();
  vi.useFakeTimers();
  try {
    composer(new Draft("原稿"));
    await startLocalNow();
    const namesBefore = new Map(renders.names);
    meterBurst(rec);
    const named = Object.fromEntries([...renders.names].map(([name, count]) => [name, count - (namesBefore.get(name) ?? 0)]));
    expect(named.Composer ?? 0).toBe(0);
    expect(named.VoiceButton ?? 0).toBe(0);
    expect(named.VoiceMeter ?? 0).toBeGreaterThanOrEqual(METER_LEVELS);
    expect(host.querySelector(".miao-voice-preview")?.textContent).toBe("预览9");
    expect(host.querySelector(".miao-voice-time")?.textContent).toBe("00:01");
    expect((host.querySelectorAll(".miao-voice-bars i")[4] as HTMLElement).style.height).toBe("13px");
  } finally { renders.stop(); vi.useRealTimers(); }
});

it("still re-renders the composer when the voice phase changes", async () => {
  const rec = recording();
  const renders = countRenders();
  try {
    composer(new Draft("原稿"));
    const idle = renders.names.get("Composer") ?? 0;
    await startLocal();
    expect(renders.names.get("Composer") ?? 0).toBeGreaterThan(idle);
    expect(host.querySelector<HTMLButtonElement>(".miao-send")!.disabled).toBe(false);
    const recordingRenders = renders.names.get("Composer") ?? 0;
    await act(async () => { live().querySelector<HTMLButtonElement>(".miao-voice-stop")!.click(); });
    expect(live().textContent).toContain("转写中…");
    expect(renders.names.get("Composer") ?? 0).toBeGreaterThan(recordingRenders);
    await act(async () => { rec.complete("填入"); });
    await vi.waitFor(() => expect(host.querySelector(".miao-voice-button")).toBeTruthy());
    expect(renders.names.get("Composer") ?? 0).toBeGreaterThan(recordingRenders);
  } finally { renders.stop(); }
});

it("keeps the inline composer still while the meter, preview and timer update", async () => {
  const rec = recording();
  const report = vi.fn();
  const execute = vi.fn(({ request }: DocJob) => new Promise<DocResult>(resolve => {
    request.signal.addEventListener("abort", () => resolve({ status: "stopped", segments: [], text: "" }));
  }));
  const inline = new InlineAgent(
    { read: async () => "text", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() },
    execute, new PresenceBoard(), report, () => choice
  );
  const runtime = new RuntimeSelection({ pi: load, codex: load }, choice, vi.fn());
  const ui = { report, remove: vi.fn(async () => {}), attach: vi.fn() };
  const view = new EditorView({ doc: "text", parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report, runtime, ui })] });
  const renders = countRenders();
  try {
    inline.openCompose("n.md", 0);
    const buttonEl = await vi.waitFor(() => {
      const el = view.dom.querySelector<HTMLButtonElement>(".miao-voice-button");
      if (!el) throw new Error("voice");
      return el;
    });
    vi.useFakeTimers();
    await act(async () => { buttonEl.click(); });
    await act(async () => {});
    expect(view.dom.querySelector(".miao-voice-stop")).toBeTruthy();
    const namesBefore = new Map(renders.names);
    meterBurst(rec);
    const named = Object.fromEntries([...renders.names].map(([name, count]) => [name, count - (namesBefore.get(name) ?? 0)]));
    expect(named.InlineComposer ?? 0).toBe(0);
    expect(named.VoiceButton ?? 0).toBe(0);
    expect(named.VoiceMeter ?? 0).toBeGreaterThanOrEqual(METER_LEVELS);
    expect(view.dom.querySelector(".miao-voice-preview")?.textContent).toBe("预览9");
    expect(view.dom.querySelector(".miao-voice-time")?.textContent).toBe("00:01");
    expect((view.dom.querySelectorAll(".miao-voice-bars i")[4] as HTMLElement).style.height).toBe("13px");
  } finally {
    renders.stop();
    vi.useRealTimers();
    view.destroy();
    view.dom.remove();
    inline.dispose();
  }
});
