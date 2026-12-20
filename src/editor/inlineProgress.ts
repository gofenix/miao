import { elapsedText, toolSummary } from "../ui/toolSummary";
import type { CommentEditRecord, LiveChatSegment, ToolStep } from "../core/types";
import type { InlinePhase } from "../core/inlineAgent";

export type InlineProgressState = {
  phase: InlinePhase;
  liveText: string;
  segments?: LiveChatSegment[];
  /** Signature for cheap change detection — caller supplies segmentSignature(). */
  segmentSig: string;
  expanded: boolean;
  waiting?: boolean;
  retrying?: boolean;
  /** Wall clock when the current send/turn began (not compose draft time). */
  turnStartedAt?: number;
  durationMs?: number;
  editRecord?: Pick<CommentEditRecord, "status" | "reverted">;
  hasDraft?: boolean;
  error?: string;
};

export type InlineProgressHandlers = {
  toolbarElapsed?: HTMLElement | null;
  setExpanded: (expanded: boolean) => void;
  report?: (error: unknown) => void;
};

const elapsedTimers = new WeakMap<HTMLElement, ReturnType<typeof setInterval>>();
const openSteps = new WeakMap<HTMLElement, Set<string>>();

const ICON = {
  chevron: "m9 6 6 6-6 6",
  check: "m5 12 4 4L19 6",
  close: "m6 6 12 12M18 6 6 18",
  copy: "M9 9h12v12H9zM15 6V3H3v12h3",
  tool: "m3 18 8-8-2-2 4-4 7 7-4 4-2-2-8 8zM13 4l-2-2m9 9 2 2"
} as const;

/** Same split as reply WorkProcess: activity before the final prose blob. */
export function processLength(segments: LiveChatSegment[]): number {
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i]?.type !== "text") return i + 1;
  }
  return 0;
}

export function statusLabel(state: Pick<InlineProgressState, "phase" | "waiting" | "retrying" | "liveText" | "segments" | "editRecord" | "hasDraft" | "error">): string {
  if (state.phase === "writing") return "写入中";
  if (state.phase === "done") {
    if (state.editRecord?.reverted) return "已撤销";
    if (state.editRecord?.status === "kept") return "已保留原文";
    return state.editRecord?.status === "applied" ? "已写入" : "已完成";
  }
  if (state.phase === "stopped") return "已停止";
  if (state.phase === "error") return "运行失败";
  if (state.phase === "conflict") return state.hasDraft && state.error ? "已保留草稿" : "正文冲突";
  if (state.phase !== "running") return "";
  if (state.waiting) return "仍在等待响应";
  if (state.retrying) return "重试中";
  const pending = latestPendingTool(state.segments);
  if (pending) return "执行中";
  if (state.segments?.length || state.liveText.trim()) return "生成中";
  return "等待响应";
}

// The reply itself lives below the progress row. Never echo text or tool arguments here.
export function latestActivity(segments: LiveChatSegment[] | undefined, finished = false): string {
  if (!segments?.length) return "";
  const pending = !finished && latestPendingTool(segments);
  if (pending) {
    switch (pending.name.toLowerCase()) {
      case "bash": case "commandexecution": case "shell": return "运行命令";
      case "read": case "read_file": return "读取文件";
      case "grep": case "glob": case "find": case "websearch": return "搜索";
      case "edit": case "write": case "multiedit": case "filechange": return "修改文件";
      default: return "调用工具";
    }
  }
  const steps = segments.flatMap(segment => segment.type === "tools" ? segment.steps : []);
  const summary = toolSummary(steps, finished);
  return /[a-z]/i.test(summary.label) ? "工具调用 " + steps.length + " 次" : summary.label;
}

function latestPendingTool(segments: LiveChatSegment[] | undefined): ToolStep | undefined {
  if (!segments) return undefined;
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (seg?.type !== "tools") continue;
    for (let j = seg.steps.length - 1; j >= 0; j--) {
      const step = seg.steps[j]!;
      if (step.output === undefined && !step.failed) return step;
    }
  }
  return undefined;
}

function svg(name: keyof typeof ICON, size = 12): SVGSVGElement {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  el.setAttribute("width", String(size));
  el.setAttribute("height", String(size));
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("fill", "none");
  el.setAttribute("stroke", "currentColor");
  el.setAttribute("stroke-width", "1.5");
  el.setAttribute("stroke-linecap", "round");
  el.setAttribute("stroke-linejoin", "round");
  el.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", ICON[name]);
  el.append(path);
  return el;
}

function ensureElapsed(host: HTMLElement, slot: HTMLElement, startedAt: number | undefined, active: boolean): void {
  clearElapsed(host);
  if (!active || startedAt == null) {
    slot.textContent = "";
    return;
  }
  const tick = () => { slot.textContent = elapsedText(Date.now() - startedAt); };
  tick();
  elapsedTimers.set(host, setInterval(tick, 1000));
}

export function clearElapsed(host: HTMLElement): void {
  const timer = elapsedTimers.get(host);
  if (timer) clearInterval(timer);
  elapsedTimers.delete(host);
}

async function copyText(text: string, report?: (error: unknown) => void): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch (error) {
    report?.(error);
  }
}

function stepKey(step: ToolStep, index: number): string {
  return step.id || step.name + ":" + index;
}

function renderToolStep(step: ToolStep, finished: boolean, key: string, open: Set<string>, report?: (error: unknown) => void): HTMLElement {
  const details = document.createElement("details");
  details.className = "miao-tool-step";
  details.open = open.has(key);
  details.ontoggle = () => {
    if (details.open) open.add(key);
    else open.delete(key);
  };

  const summary = document.createElement("summary");
  const pending = step.output === undefined && !step.failed;
  const status = document.createElement("span");
  status.className = "miao-step-status" + (step.failed ? " is-failed" : "");
  status.title = step.failed ? "失败" : pending ? (finished ? "未完成" : "运行中") : "已完成";
  if (pending && !finished) {
    const pulse = document.createElement("i");
    pulse.className = "miao-pulse";
    status.append(pulse);
  } else status.append(svg(step.failed || pending ? "close" : "check", 13));

  const name = document.createElement("span");
  name.className = "miao-step-name";
  name.textContent = step.name + (step.target ? " " + step.target : "");

  summary.append(status, name);
  if (step.durationMs != null) {
    const dur = document.createElement("small");
    dur.textContent = (step.durationMs / 1000).toFixed(1) + "s";
    summary.append(dur);
  }
  summary.append(svg("chevron", 12));
  details.append(summary);

  const body = document.createElement("div");
  body.className = "miao-step-detail";
  if (step.input) {
    const label = document.createElement("small");
    label.textContent = "输入";
    const pre = document.createElement("pre");
    pre.textContent = step.input;
    body.append(label, pre);
  }
  if (step.output) {
    const label = document.createElement("small");
    label.textContent = "输出";
    const pre = document.createElement("pre");
    pre.textContent = step.output;
    body.append(label, pre);
  }
  if (step.input || step.output) {
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "miao-text-button miao-inline-copy";
    copy.textContent = "复制";
    copy.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      void copyText([step.input && "输入\n" + step.input, step.output && "输出\n" + step.output].filter(Boolean).join("\n\n"), report);
    };
    body.append(copy);
  }
  details.append(body);
  return details;
}

/** Match CSS max-height on .miao-inline-work-content / .miao-inline-live. */
export const INLINE_WORK_MAX_HEIGHT = 260;
export const INLINE_LIVE_MAX_HEIGHT = 200;

/**
 * While a turn is running, keep the progress pane from changing outer height
 * between stream patches. Grow only up to the measured content height.
 * Clear the lock when collapsed or the turn finishes so exit can settle.
 */
export function ratchetMinHeight(prevLock: number, measured: number, maxPx: number): number {
  if (!(maxPx > 0)) return 0;
  const capped = Math.min(maxPx, Math.max(0, measured));
  return Math.min(maxPx, Math.max(0, prevLock, capped));
}

function applyHeightLock(
  el: HTMLElement | null | undefined,
  lock: boolean,
  maxPx: number
): void {
  if (!el) return;
  if (!lock) {
    el.style.minHeight = "";
    delete el.dataset.miaoHeightLock;
    return;
  }
  const prev = Number(el.dataset.miaoHeightLock || 0) || 0;
  const measured = Math.max(el.offsetHeight, Math.min(maxPx, el.scrollHeight));
  const next = ratchetMinHeight(prev, measured, maxPx);
  if (next > 0) {
    el.dataset.miaoHeightLock = String(next);
    if (el.style.minHeight !== next + "px") el.style.minHeight = next + "px";
  }
}

function transferHeightLock(from: HTMLElement, to: HTMLElement): void {
  const lock = from.dataset.miaoHeightLock;
  if (!lock) return;
  to.dataset.miaoHeightLock = lock;
  to.style.minHeight = lock + "px";
}

function renderWorkContent(segments: LiveChatSegment[], count: number, finished: boolean, open: Set<string>, report?: (error: unknown) => void): HTMLElement {
  const content = document.createElement("div");
  content.className = "miao-work-content miao-inline-work-content";
  content.setAttribute("data-miao-progress-sig", "");
  for (let index = 0; index < count; index++) {
    const segment = segments[index]!;
    if (segment.type === "tools") {
      const track = document.createElement("div");
      track.className = "miao-tool-track";
      segment.steps.forEach((step, stepIndex) => {
        track.append(renderToolStep(step, finished, stepKey(step, stepIndex), open, report));
      });
      content.append(track);
    } else if (segment.type === "thinking") {
      const think = document.createElement("div");
      think.className = "miao-trace-body miao-tool-track miao-prose";
      think.textContent = segment.text;
      content.append(think);
    } else if (segment.text.trim()) {
      const prose = document.createElement("div");
      prose.className = "miao-reply-segment miao-inline-progress-text";
      prose.textContent = segment.text;
      content.append(prose);
    }
  }
  return content;
}

export function replyProse(segments: LiveChatSegment[] | undefined, liveText: string): string {
  if (segments?.length) {
    const count = processLength(segments);
    const parts: string[] = [];
    for (let i = count; i < segments.length; i++) {
      const seg = segments[i];
      if (seg?.type === "text" && seg.text) parts.push(seg.text);
    }
    if (parts.length) return parts.join("\n");
  }
  return liveText.trim();
}

function ensureToggleSkeleton(host: HTMLElement): HTMLButtonElement {
  let toggle = host.querySelector(".miao-inline-progress-toggle") as HTMLButtonElement | null;
  if (toggle) return toggle;
  toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "miao-work-toggle miao-inline-progress-toggle";

  const pulse = document.createElement("i");
  pulse.className = "miao-pulse";
  const status = document.createElement("span");
  status.className = "miao-inline-progress-label";
  const elapsed = document.createElement("span");
  elapsed.className = "miao-elapsed";
  const hint = document.createElement("span");
  hint.className = "miao-inline-progress-hint";
  toggle.append(pulse, status, hint, elapsed, svg("chevron", 14));
  host.prepend(toggle);
  return toggle;
}

/**
 * Incremental progress DOM for the slash inline block.
 * Keeps the follow-up input outside this host; only mutates progress chrome.
 */
export function syncInlineProgress(host: HTMLElement, state: InlineProgressState, handlers: InlineProgressHandlers): void {
  host.className = "miao-inline-progress miao-work";
  const finished = state.phase !== "running" && state.phase !== "writing";
  const statusText = statusLabel(state);
  const count = processLength(state.segments ?? []);
  const expanded = count > 0 && state.expanded;
  const open = openSteps.get(host) ?? new Set<string>();
  openSteps.set(host, open);

  let elapsed = handlers.toolbarElapsed;
  if (elapsed) host.querySelector(".miao-inline-progress-toggle")?.remove();
  else {
    const activity = expanded ? "" : latestActivity(state.segments, finished);
    const label = statusText === "执行中" && activity ? "" : statusText;
    const hintText = !label && activity ? "正在" + activity : activity;
    const toggle = ensureToggleSkeleton(host);
    toggle.disabled = !count;
    if (count) {
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.title = expanded ? "收起工作过程" : "展开工作过程";
    } else {
      toggle.removeAttribute("aria-expanded");
      toggle.removeAttribute("title");
    }
    toggle.onclick = count ? event => {
      event.preventDefault();
      event.stopPropagation();
      handlers.setExpanded(!expanded);
    } : null;

    const pulse = toggle.querySelector(".miao-pulse") as HTMLElement | null;
    if (pulse) pulse.hidden = finished;
    const status = toggle.querySelector(".miao-inline-progress-label") as HTMLElement;
    if (status.textContent !== label) status.textContent = label;
    status.hidden = !label;

    const hint = toggle.querySelector(".miao-inline-progress-hint") as HTMLElement;
    if (hint.textContent !== hintText) {
      hint.textContent = hintText;
      hint.title = hintText;
    }
    hint.hidden = !hintText;

    elapsed = toggle.querySelector(".miao-elapsed") as HTMLElement;
  }
  const activeClock = state.phase === "running" || state.phase === "writing";
  // Restart the 1 Hz ticker only when the turn clock or active bit changes.
  const clockKey = [state.turnStartedAt, activeClock ? "running" : "finished", state.durationMs].join(":");
  if (host.dataset.miaoClock !== clockKey) {
    host.dataset.miaoClock = clockKey;
    ensureElapsed(host, elapsed, state.turnStartedAt, activeClock);
    if (finished && (state.durationMs != null || state.turnStartedAt != null))
      elapsed.textContent = elapsedText(state.durationMs ?? Date.now() - state.turnStartedAt!);
  }

  // Running+expanded: keep outer height stable so stream tool churn cannot shove the note.
  const lockHeight = expanded && (state.phase === "running" || state.phase === "writing");

  let content = host.querySelector(".miao-inline-work-content") as HTMLElement | null;
  if (expanded) {
    const sig = state.segmentSig + "|" + (finished ? "1" : "0");
    if (!content) {
      content = renderWorkContent(state.segments ?? [], count, finished, open, handlers.report);
      content.dataset.miaoProgressSig = sig;
      host.prepend(content);
      host.querySelector(".miao-inline-progress-toggle")?.after(content);
    } else if (content.dataset.miaoProgressSig !== sig) {
      // Prefer patching text/status in place; full rebuild only when structure signature changes.
      const prevTop = content.scrollTop;
      const hadSelection = !!content.ownerDocument.getSelection()?.toString();
      if (hadSelection) {
        // Keep the user's selection — defer structural rebuild until they clear it.
        content.dataset.miaoProgressPending = sig;
      } else {
        const next = renderWorkContent(state.segments ?? [], count, finished, open, handlers.report);
        next.dataset.miaoProgressSig = sig;
        transferHeightLock(content, next);
        content.replaceWith(next);
        next.scrollTop = prevTop;
        content = next;
      }
    }
    applyHeightLock(content, lockHeight, INLINE_WORK_MAX_HEIGHT);
  } else {
    content?.remove();
    content = null;
  }

  // Before a tool finishes, the live prose may already be in the expanded timeline.
  // Only the host can confirm that a proposed edit reached the note.
  const prose = state.phase === "writing" || state.phase === "error" || state.phase === "conflict" || state.phase === "stopped" ||
    expanded && count === state.segments?.length && state.segments.some(item => item.type === "text")
    ? "" : replyProse(state.segments, state.liveText);
  let live = host.querySelector(".miao-inline-live") as HTMLElement | null;
  if (prose) {
    if (!live) {
      live = document.createElement("div");
      live.className = "miao-inline-live";
      const body = document.createElement("div");
      body.className = "miao-inline-live-body";
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "miao-text-button miao-inline-copy";
      copy.setAttribute("aria-label", "复制回复");
      copy.title = "复制回复";
      copy.append(svg("copy", 14));
      live.append(body, copy);
      host.append(live);
    }
    const body = live.querySelector(".miao-inline-live-body") as HTMLElement;
    if (body.textContent !== prose) body.textContent = prose;
    const copy = live.querySelector(".miao-inline-copy") as HTMLButtonElement;
    copy.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      void copyText(prose, handlers.report);
    };
    // Live prose is usually short; ratchet avoids a tall empty box.
    applyHeightLock(live, lockHeight, INLINE_LIVE_MAX_HEIGHT);
  } else {
    live?.remove();
  }

  if (state.error && finished) {
    let err = host.querySelector(".miao-error") as HTMLElement | null;
    if (!err) {
      err = document.createElement("div");
      err.className = "miao-error";
      err.setAttribute("role", "status");
      host.append(err);
    }
    if (err.textContent !== state.error) err.textContent = state.error;
  } else {
    host.querySelector(".miao-error")?.remove();
  }
}

export function destroyInlineProgress(host: HTMLElement | null | undefined): void {
  if (!host) return;
  clearElapsed(host);
  openSteps.delete(host);
}
