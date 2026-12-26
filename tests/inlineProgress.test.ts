/** @vitest-environment happy-dom */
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
import type { LiveChatSegment } from "../src/core/types";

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
