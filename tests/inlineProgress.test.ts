/** @vitest-environment happy-dom */
import { readFileSync } from "node:fs";
import { setLanguage } from "../src/i18n";
import { afterEach, expect, it, vi } from "vitest";
import {
  destroyInlineProgress,
  INLINE_WORK_MAX_HEIGHT,
  processLength,
  ratchetMinHeight,
  statusLabel,
  syncInlineProgress
} from "../src/editor/inlineProgress";
import type { LiveChatSegment, ToolStep } from "../src/core/types";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("labels waiting until real events arrive, then tools / streaming / writing", () => {
  expect(statusLabel({ phase: "running", liveText: "partial", waiting: true, retrying: true })).toBe("还在想…");
  expect(statusLabel({ phase: "stopped", liveText: "partial", waiting: true })).toBe("已停下");
  expect(statusLabel({ phase: "running", liveText: "", segments: undefined })).toBe("在想…");
  expect(statusLabel({ phase: "running", liveText: "", segments: [], retrying: true })).toBe("重新连一下…");
  expect(statusLabel({
    phase: "running", liveText: "",
    segments: [{ type: "tools", steps: [{ id: "1", name: "Read", input: "a.md", target: "a.md", output: undefined }] }]
  })).toBe("阅读");
  expect(statusLabel({
    phase: "running", liveText: "hello",
    segments: [{ type: "text", text: "hello" }]
  })).toBe("");
  expect(statusLabel({ phase: "writing", liveText: "done" })).toBe("正在落笔");
});

it("summarizes activity without repeating prose or raw commands", () => {
  const segments: LiveChatSegment[] = [
    { type: "tools", steps: [
      { id: "1", name: "Bash", input: "ls", output: "ok" },
      { id: "2", name: "mcp__vault__search", input: "{\"q\":\"图\"}", target: "notes", output: undefined }
    ]},
    { type: "text", text: "后面才是正文" }
  ];
  const state = { phase: "running" as const, liveText: "", segments };
  expect(statusLabel(state)).toBe("");
  expect(statusLabel({ ...state, segments: segments.slice(0, 1) })).toBe("搜索");
  expect(statusLabel({ ...state, nativeStatus: "compacting" })).toBe("compacting");
  expect(processLength(segments)).toBe(1);
});

it("updates through a note selection and catches up after a selection inside the process", () => {
  const note = document.createElement("p"), host = document.createElement("div");
  note.textContent = "正文";
  document.body.append(note, host);
  const paint = (text: string) => syncInlineProgress(host, {
    phase: "running", liveText: "", segments: [{ type: "thinking", text }],
    segmentSig: text, expanded: true
  }, { setExpanded: vi.fn() });
  const selection = document.getSelection()!;
  paint("first");
  selection.selectAllChildren(note);
  paint("second");
  expect(host.textContent).toContain("second");
  selection.selectAllChildren(host.querySelector(".miao-trace-body")!);
  paint("third");
  paint("last");
  expect(host.textContent).toContain("second");
  selection.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
  expect(host.textContent).toContain("last");
  destroyInlineProgress(host);
});

it("cancels pending selection updates when the panel closes or is destroyed", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const selection = document.getSelection()!;
  const paint = (text: string, expanded = true) => syncInlineProgress(host, {
    phase: "running", liveText: "", segments: [{ type: "thinking", text }], segmentSig: text, expanded
  }, { setExpanded: vi.fn() });
  try {
    for (const action of ["collapse", "destroy"]) {
      paint("initial");
      selection.selectAllChildren(host.querySelector(".miao-trace-body")!);
      paint("deferred");
      paint("latest");
      if (action === "collapse") paint("latest", false);
      else destroyInlineProgress(host);
      selection.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
      expect(host.querySelector(".miao-trace-body")?.textContent).toBe(action === "collapse" ? undefined : "initial");
    }
  } finally { selection.removeAllRanges(); destroyInlineProgress(host); }
});

it("keeps the scroller, open tool and output attached while reasoning and results stream", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const paint = (text: string, patch: Partial<ToolStep> = {}, phase: "running" | "done" = "running") =>
    syncInlineProgress(host, {
      phase, liveText: "", expanded: true, segmentSig: text,
      segments: [
        { type: "thinking", text },
        { type: "tools", steps: [{ id: "a", name: "Read", input: "doc", ...patch }] }
      ]
    }, { setExpanded: vi.fn() });
  paint("a");
  const content = host.querySelector<HTMLElement>(".miao-inline-work-content")!;
  const trace = content.querySelector(".miao-trace-body")!;
  const thinking = trace.firstChild;
  const details = content.querySelector<HTMLDetailsElement>(".miao-tool-step")!;
  const status = details.querySelector<HTMLElement>(".miao-step-status")!;
  const pulse = status.querySelector(".miao-pulse")!;
  const input = details.querySelector("pre")!;
  const copy = details.querySelector("button")!;
  const observer = new MutationObserver(() => {});
  observer.observe(host, { childList: true, subtree: true });
  try {
    details.open = true;
    content.scrollTop = 87;
    input.scrollTop = 12;
    paint("ab");
    expect(host.querySelector(".miao-inline-work-content")).toBe(content);
    expect(status.title).toBe("运行中");
    expect(status.firstChild).toBe(pulse);
    paint("abc", { output: "one", durationMs: 1000 });
    const output = details.querySelectorAll("pre")[1]!;
    const result = output.firstChild;
    output.scrollTop = 23;
    const check = status.querySelector("svg")!;
    const duration = details.querySelector("summary small")!;
    expect(check).toBeTruthy();
    expect(status.title).toBe("已完成");
    expect(duration.textContent).toBe("1.0s");
    paint("abcd", { target: "file", input: "document", output: "one two", durationMs: 1520 });
    expect(status.firstChild).toBe(check);
    expect(details.querySelector(".miao-step-name")?.textContent).toBe("Read file");
    expect(details.querySelector("summary small")).toBe(duration);
    expect(duration.textContent).toBe("1.5s");
    expect(details.querySelector("button")).toBe(copy);
    copy.click();
    expect(write).toHaveBeenCalledExactlyOnceWith("输入\ndocument\n\n输出\none two");
    paint("abcde", { input: "document", output: "one two error", failed: true }, "done");
    expect(status.title).toBe("失败");
    expect(status.classList.contains("is-failed")).toBe(true);
    expect(status.querySelector("svg")).not.toBe(check);
    expect(details.querySelector("summary small")).toBeNull();
    expect(host.querySelector(".miao-inline-work-content")).toBe(content);
    expect(content.querySelector(".miao-trace-body")).toBe(trace);
    expect(trace.firstChild).toBe(thinking);
    expect(trace.textContent).toBe("abcde");
    expect(content.querySelector(".miao-tool-step")).toBe(details);
    expect(details.open).toBe(true);
    expect(details.querySelector("pre")).toBe(input);
    expect(details.querySelectorAll("pre")[1]).toBe(output);
    expect(output.firstChild).toBe(result);
    expect(output.textContent).toBe("one two error");
    expect([content.scrollTop, input.scrollTop, output.scrollTop]).toEqual([87, 12, 23]);
    // Node identity alone cannot detect a detach followed by reinsertion.
    const removed = observer.takeRecords().flatMap(record => [...record.removedNodes]);
    for (const node of [content, trace, details.parentElement!, details, input, output, copy])
      expect(removed.includes(node)).toBe(false);
  } finally { observer.disconnect(); destroyInlineProgress(host); }
});

it("reconciles changing segment kinds, skipped blanks, keyed steps and optional tool fields", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const paint = (segments: LiveChatSegment[]) => syncInlineProgress(host, {
    phase: "running", liveText: "", expanded: true, segments, segmentSig: JSON.stringify(segments)
  }, { setExpanded: vi.fn() });
  const a = { id: "a", name: "Read", input: "doc" };
  const b = { id: "b", name: "Find", input: "", output: "match" };
  paint([{ type: "thinking", text: "old" }, { type: "tools", steps: [a, b] }, { type: "thinking", text: "tail" }]);
  const content = host.querySelector<HTMLElement>(".miao-inline-work-content")!;
  const second = content.querySelectorAll("details")[1]!;
  const output = second.querySelector("pre");
  second.open = true;
  const blank = { type: "text", text: " " } as const;
  paint([blank, { type: "text", text: "new" }, { type: "tools", steps: [
    { ...b, input: "query" }, { ...a, id: "c", name: "Write" }
  ] }]);
  expect([...content.children].map(node => node.getAttribute("data-miao-seg-kind"))).toEqual(["text", "tools"]);
  expect(content.querySelector(".miao-trace-body")).toBeNull();
  const prose = content.querySelector(".miao-inline-progress-text")!;
  const text = prose.firstChild;
  expect(content.querySelector("details")).toBe(second);
  expect(second.open).toBe(true);
  expect(second.querySelectorAll("pre")[1]).toBe(output);
  expect([...content.querySelectorAll("details")].map(node => node.dataset.miaoStepKey)).toEqual(["b", "c"]);
  paint([{ type: "text", text: "newer" }, blank, { type: "tools", steps: [b] }]);
  expect(prose.firstChild).toBe(text);
  expect(prose.textContent).toBe("newer");
  expect(content.querySelectorAll("details")).toHaveLength(1);
  expect(second.querySelector("pre")).toBe(output);
  expect(second.querySelector(".miao-step-detail small")?.textContent).toBe("输出");
  paint([{ type: "thinking", text: "final" }, { type: "tools", steps: [{ ...b, output: undefined }] }]);
  expect(content.querySelector(".miao-step-detail")?.childElementCount).toBe(0);
  expect(content.querySelector(".miao-inline-progress-text")).toBeNull();
  paint([{ type: "thinking", text: "only" }]);
  expect(content.childElementCount).toBe(1);
  expect(content.textContent).toBe("only");
  destroyInlineProgress(host);
});

it("scrolls inline reasoning only in the outer pane while standalone traces still scroll", () => {
  const style = document.createElement("style");
  style.textContent = readFileSync("src/styles.css", "utf8");
  document.head.append(style);
  try {
    const editor = document.body.appendChild(document.createElement("div"));
    editor.className = "cm-editor";
    const pane = editor.appendChild(document.createElement("div"));
    pane.className = "miao-inline-work-content";
    const trace = pane.appendChild(document.createElement("div"));
    trace.className = "miao-trace-body";
    const standalone = document.body.appendChild(trace.cloneNode() as HTMLElement);
    expect(getComputedStyle(pane).overflow).toBe("auto");
    expect(getComputedStyle(trace).overflow).toBe("visible");
    expect(getComputedStyle(trace).maxHeight).toBe("none");
    expect(getComputedStyle(standalone).overflow).toBe("auto");
    expect(getComputedStyle(standalone).maxHeight).toBe("240px");
  } finally { style.remove(); }
});

it("ticks elapsed locally and only offers expansion once work exists", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-17T08:00:00Z"));
  const host = document.createElement("div");
  document.body.append(host);
  const toggles: boolean[] = [];
  syncInlineProgress(host, {
    phase: "running", liveText: "", segments: undefined, segmentSig: "",
    expanded: true, turnStartedAt: Date.now()
  }, { setExpanded: value => toggles.push(value) });

  const toggle = host.querySelector(".miao-inline-progress-toggle") as HTMLButtonElement;
  expect(toggle).toBeTruthy();
  expect(toggle.disabled).toBe(true);
  expect(toggle.hasAttribute("aria-expanded")).toBe(false);
  expect(host.textContent).toContain("在想…");
  expect(host.querySelector(".miao-elapsed")?.textContent).toBe("0 秒");
  expect(host.querySelector(".miao-inline-work-content")).toBeNull();

  vi.advanceTimersByTime(1000);
  expect(host.querySelector(".miao-elapsed")?.textContent).toBe("1 秒");

  toggle.click();
  expect(toggles).toEqual([]);

  syncInlineProgress(host, {
    phase: "running", liveText: "",
    segments: [{ type: "tools", steps: [
      { id: "t1", name: "Read", input: "path/to/note.md\nfull contents stay", target: "path/to/note.md", output: undefined }
    ]}],
    segmentSig: "t:t1/Read/-1/0", expanded: true, turnStartedAt: Date.now() - 1000
  }, { setExpanded: () => {} });

  expect(toggle.disabled).toBe(false);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(host.textContent).toContain("Read");
  const detail = host.querySelector(".miao-step-detail pre");
  expect(detail?.textContent).toBe("path/to/note.md\nfull contents stay");
  expect(host.querySelector(".miao-step-name")?.textContent).toBe("Read path/to/note.md");

  // Collapsed: do not rebuild/serialize tool body; keep a one-line activity hint.
  syncInlineProgress(host, {
    phase: "running", liveText: "",
    segments: [{ type: "tools", steps: [
      { id: "t1", name: "Read", input: "path/to/note.md\nfull contents stay", target: "path/to/note.md", output: undefined }
    ]}],
    segmentSig: "t:t1/Read/-1/0", expanded: false, turnStartedAt: Date.now() - 1000
  }, { setExpanded: () => {} });
  expect(host.querySelector(".miao-inline-work-content")).toBeNull();
  expect(host.querySelector(".miao-inline-progress-label")?.textContent).toBe("阅读");

  destroyInlineProgress(host);
  vi.advanceTimersByTime(5000);
});

it("locks only measured running progress height without reserving a large empty pane", () => {
  const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(120);
  expect(ratchetMinHeight(0, 120, INLINE_WORK_MAX_HEIGHT)).toBe(120);
  expect(ratchetMinHeight(180, 90, INLINE_WORK_MAX_HEIGHT)).toBe(180);
  expect(ratchetMinHeight(240, 400, INLINE_WORK_MAX_HEIGHT)).toBe(INLINE_WORK_MAX_HEIGHT);

  const host = document.createElement("div");
  document.body.append(host);
  const fat: LiveChatSegment[] = [{
    type: "tools",
    steps: Array.from({ length: 8 }, (_, i) => ({
      id: "t" + i, name: "Read", input: "x".repeat(40), target: "a.md",
      output: "out\n".repeat(4), failed: false
    }))
  }];
  syncInlineProgress(host, {
    phase: "running", liveText: "", segments: fat, segmentSig: "fat",
    expanded: true, turnStartedAt: Date.now()
  }, { setExpanded: () => {} });
  const content = host.querySelector(".miao-inline-work-content") as HTMLElement;
  expect(content).toBeTruthy();
  expect(content.dataset.miaoHeightLock).toBe("120");
  expect(content.style.minHeight).toBe("120px");
  height.mockReturnValue(28);

  syncInlineProgress(host, {
    phase: "running", liveText: "",
    segments: [{ type: "tools", steps: [
      { id: "t0", name: "Read", input: "short", target: "a.md", output: "y", failed: false }
    ]}],
    segmentSig: "thin", expanded: true, turnStartedAt: Date.now()
  }, { setExpanded: () => {} });
  const next = host.querySelector(".miao-inline-work-content") as HTMLElement;
  expect(next.dataset.miaoHeightLock).toBe("120");
  expect(next.style.minHeight).toBe("120px");
  height.mockRestore();

  syncInlineProgress(host, {
    phase: "running", liveText: "",
    segments: [{ type: "tools", steps: [
      { id: "t0", name: "Read", input: "short", target: "a.md", output: "y", failed: false }
    ]}],
    segmentSig: "thin", expanded: false, turnStartedAt: Date.now()
  }, { setExpanded: () => {} });
  expect(host.querySelector(".miao-inline-work-content")).toBeNull();
});

it("keeps agent prose separate from tool process and supports full output copy targets", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const longOut = "x".repeat(500);
  syncInlineProgress(host, {
    phase: "running",
    liveText: "图在这儿",
    segments: [
      { type: "tools", steps: [
        { id: "1", name: "Write", input: "file.md", target: "file.md", output: longOut }
      ]},
      { type: "text", text: "图在这儿" }
    ],
    segmentSig: "t:1/Write/500/0|t:8",
    expanded: true,
    turnStartedAt: Date.now()
  }, { setExpanded: () => {} });

  expect(host.querySelector(".miao-inline-live-body")?.textContent).toBe("图在这儿");
  expect(host.querySelector(".miao-step-detail pre:last-of-type")?.textContent).toBe(longOut);
  expect(host.querySelector(".miao-inline-copy")).toBeTruthy();
  destroyInlineProgress(host);
});

it("keeps the agent's last sentence visible after a conflict", () => {
  const host = document.createElement("div");
  const spoken = "我想用月台这个词，读起来更轻。";
  syncInlineProgress(host, {
    phase: "conflict", liveText: spoken, hasDraft: true, expanded: false, segmentSig: "",
    segments: [{ type: "text", text: spoken }], durationMs: 10000, turnStartedAt: Date.now() - 10000
  }, { setExpanded: () => {} });
  expect(host.querySelector(".miao-inline-progress-label")?.textContent).toBe("正文保留了你的修改");
  expect(host.querySelector(".miao-inline-live-body")?.textContent).toBe(spoken);
  destroyInlineProgress(host);
});

it("describes only actual writes as written, distinguishing drafts and conflict outcomes", () => {
  const state = { phase: "done" as const, liveText: "回答" };
  expect(statusLabel(state)).toBe("已完成");
  expect(statusLabel({ ...state, hasDraft: true })).toBe("正文保留了你的修改");
  expect(statusLabel({ ...state, editRecord: { status: "applied", reverted: false } })).toBe("已写入");
  expect(statusLabel({ ...state, editRecord: { status: "applied", reverted: true } })).toBe("已撤销");
  expect(statusLabel({ ...state, editRecord: { status: "kept", reverted: false } })).toBe("已保留原文");
  expect(statusLabel({ ...state, phase: "conflict", hasDraft: true })).toBe("正文保留了你的修改");
  expect(statusLabel({ ...state, phase: "conflict", hasDraft: true, error: "已停止" })).toBe("正文保留了你的修改");
  expect(statusLabel({ ...state, phase: "stopped" })).toBe("已停下");
});

it("keeps command details out of the collapsed row and freezes time across toggles", () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const handlers = { setExpanded: vi.fn() };
  const state = { phase: "running" as const, turnStartedAt: Date.now(), segmentSig: "1", expanded: false,
    liveText: "正在整理", segments: [
      { type: "tools", steps: [{ id: "a", name: "commandExecution", input: "ls -la" }] },
      { type: "text", text: "正在整理" }
    ] as LiveChatSegment[] };
  syncInlineProgress(host, state, handlers);
  expect(host.textContent).not.toContain("commandExecution");
  expect(host.textContent).not.toContain("ls -la");
  expect(host.textContent?.match(/正在整理/g)).toHaveLength(1);
  const finished = { ...state, phase: "done" as const, durationMs: 4300 };
  syncInlineProgress(host, finished, handlers);
  expect(host.querySelector(".miao-elapsed")?.textContent).toBe("4 秒");
  vi.advanceTimersByTime(14000);
  syncInlineProgress(host, { ...finished, expanded: true }, handlers);
  expect(host.querySelector(".miao-elapsed")?.textContent).toBe("4 秒");
  expect(host.querySelector(".miao-step-detail")?.textContent).toContain("ls -la");
  expect(vi.getTimerCount()).toBe(0);
  destroyInlineProgress(host);
});

it("renders pre-tool narration only once when expanding a live command", () => {
  const host = document.createElement("div");
  const state = { phase: "running" as const, segmentSig: "1", expanded: false,
    liveText: "核对中", segments: [
      { type: "text", text: "核对中" },
      { type: "tools", steps: [{ id: "a", name: "commandExecution", input: "ls" }] }
    ] as LiveChatSegment[] };
  syncInlineProgress(host, state, { setExpanded: vi.fn() });
  expect(host.textContent).toContain("命令");
  expect(host.textContent?.match(/核对中/g)).toHaveLength(1);
  syncInlineProgress(host, { ...state, expanded: true }, { setExpanded: vi.fn() });
  expect(host.textContent?.match(/核对中/g)).toHaveLength(1);
  destroyInlineProgress(host);
});

it("preserves the live text node under a selection as the next tokens arrive", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const update = (liveText: string) => syncInlineProgress(host, {
    phase: "running", liveText, segmentSig: liveText, expanded: false
  }, { setExpanded: () => {} });
  try {
    update("海风");
    const node = host.querySelector(".miao-inline-live-body")!.firstChild!;
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, 2);
    document.getSelection()!.addRange(range);
    update("海风吹过");
    expect(host.querySelector(".miao-inline-live-body")!.firstChild).toBe(node);
    expect(range.toString()).toBe("海风");
    expect(node.textContent).toBe("海风吹过");
  } finally { document.getSelection()?.removeAllRanges(); destroyInlineProgress(host); host.remove(); }
});

it("localizes edit results at runtime without changing the record", () => {
  const state = { phase: "done", liveText: "", editRecord: { status: "applied", reverted: true } } as const;
  try {
    setLanguage("en");
    expect(statusLabel(state)).toBe("Undone");
    expect(statusLabel({ ...state, hasDraft: true })).toBe("Your changes were preserved");
  } finally { setLanguage("zh"); }
  expect(statusLabel(state)).toBe("已撤销");
});
