/** @vitest-environment happy-dom */
import { afterEach, expect, it, vi } from "vitest";
import {
  destroyInlineProgress,
  INLINE_WORK_MAX_HEIGHT,
  latestActivity,
  processLength,
  ratchetMinHeight,
  statusLabel,
  syncInlineProgress
} from "../src/editor/inlineProgress";
import type { LiveChatSegment } from "../src/core/types";

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

it("labels waiting until real events arrive, then tools / streaming / writing", () => {
  expect(statusLabel({ phase: "running", liveText: "", segments: undefined })).toBe("等待响应");
  expect(statusLabel({ phase: "running", liveText: "", segments: [], retrying: true })).toBe("重试中");
  expect(statusLabel({
    phase: "running", liveText: "",
    segments: [{ type: "tools", steps: [{ id: "1", name: "Read", input: "a.md", target: "a.md", output: undefined }] }]
  })).toBe("执行中");
  expect(statusLabel({
    phase: "running", liveText: "hello",
    segments: [{ type: "text", text: "hello" }]
  })).toBe("生成中");
  expect(statusLabel({ phase: "writing", liveText: "done" })).toBe("写入中");
});

it("surfaces the latest raw tool name + target without rewriting", () => {
  const segments: LiveChatSegment[] = [
    { type: "tools", steps: [
      { id: "1", name: "Bash", input: "ls", output: "ok" },
      { id: "2", name: "mcp__vault__search", input: "{\"q\":\"图\"}", target: "notes", output: undefined }
    ]},
    { type: "text", text: "后面才是正文" }
  ];
  // Pending tools win over trailing prose so the collapsed row stays actionable.
  expect(latestActivity(segments, "")).toBe("mcp__vault__search notes");
  expect(processLength(segments)).toBe(1);
  expect(latestActivity([
    { type: "tools", steps: [{ id: "1", name: "Bash", input: "ls", output: "ok" }] },
    { type: "text", text: "后面才是正文" }
  ], "")).toBe("后面才是正文");
});

it("mounts an expandable progress row before any output and ticks elapsed locally", () => {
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
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(host.textContent).toContain("等待响应");
  expect(host.querySelector(".miao-elapsed")?.textContent).toBe("0 秒");
  expect(host.querySelector(".miao-inline-work-content")).toBeTruthy();

  vi.advanceTimersByTime(1000);
  expect(host.querySelector(".miao-elapsed")?.textContent).toBe("1 秒");

  toggle.click();
  expect(toggles).toEqual([false]);

  syncInlineProgress(host, {
    phase: "running", liveText: "",
    segments: [{ type: "tools", steps: [
      { id: "t1", name: "Read", input: "path/to/note.md\nfull contents stay", target: "path/to/note.md", output: undefined }
    ]}],
    segmentSig: "t:t1/Read/-1/0", expanded: true, turnStartedAt: Date.now() - 1000
  }, { setExpanded: () => {} });

  expect(host.textContent).toContain("执行中");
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
  expect(host.querySelector(".miao-inline-progress-hint")?.textContent).toBe("Read path/to/note.md");

  destroyInlineProgress(host);
  vi.advanceTimersByTime(5000);
});

it("reserves running progress height so stream tool churn cannot shrink the pane", () => {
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
  expect(content.dataset.miaoHeightLock).toBe(String(INLINE_WORK_MAX_HEIGHT));
  expect(content.style.minHeight).toBe(INLINE_WORK_MAX_HEIGHT + "px");

  syncInlineProgress(host, {
    phase: "running", liveText: "",
    segments: [{ type: "tools", steps: [
      { id: "t0", name: "Read", input: "short", target: "a.md", output: "y", failed: false }
    ]}],
    segmentSig: "thin", expanded: true, turnStartedAt: Date.now()
  }, { setExpanded: () => {} });
  const next = host.querySelector(".miao-inline-work-content") as HTMLElement;
  expect(next.dataset.miaoHeightLock).toBe(String(INLINE_WORK_MAX_HEIGHT));
  expect(next.style.minHeight).toBe(INLINE_WORK_MAX_HEIGHT + "px");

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
});
