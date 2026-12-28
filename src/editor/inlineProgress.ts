import { tr } from "../i18n";
import { elapsedText, liveStatus } from "../ui/toolSummary";
import type { CommentEditRecord, LiveChatSegment, ToolStep } from "../core/types";
import type { InlinePhase } from "../core/inlineAgent";
import type { UIActions } from "../ui/shared";
import { h, render } from "preact";
import { MarkdownBlock, PreviewMarkdown } from "../ui/reply";

export type InlineProgressState = {
  phase: InlinePhase;
  liveText: string;
  segments?: LiveChatSegment[];
  /** Signature for cheap change detection — caller supplies segmentSignature(). */
  segmentSig: string;
  expanded: boolean;
  waiting?: boolean;
  nativeStatus?: string;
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
  ui?: UIActions;
  source?: string;
};

const roots = new WeakMap<HTMLElement, { root: HTMLDivElement; ui: UIActions; wrapped: UIActions }>();

function unmount(el: Element | null | undefined) {
  const entry = el && roots.get(el as HTMLElement);
  if (!entry) return;
  roots.delete(el as HTMLElement);
  render(null, entry.root);
  entry.root.remove();
}

function mount(el: HTMLElement, ui: UIActions) {
  let entry = roots.get(el);
  if (!entry || entry.ui !== ui) {
    unmount(el);
    const root = el.ownerDocument.createElement("div");
    el.replaceChildren(root);
    const markdown = ui.markdown;
    // Renderers that fill synchronously without signalling readiness are shown at once.
    const wrapped: UIActions = markdown ? { ...ui, markdown: (text, target, source, ready) => {
      let done = false;
      const finish = () => { if (!done) { done = true; ready?.(); } };
      const dispose = markdown(text, target, source, finish);
      if (!done && target.childNodes.length) finish();
      return dispose;
    } } : ui;
    entry = { root, ui, wrapped };
    roots.set(el, entry);
  }
  el.classList.add("miao-markdown");
  return entry;
}

const fallback: UIActions = { attach: async () => { throw new Error("unsupported"); }, remove: async () => {}, report: () => {} };
const plain = (text: string) => !/\n\s*\n|[`*\[#>|~]|\]\(|^\s*([-+]|\d+[.)])\s/m.test(text);

const elapsedTimers = new WeakMap<HTMLElement, ReturnType<typeof setInterval>>();
const openSteps = new WeakMap<HTMLElement, Set<string>>();

const deferred = new WeakMap<HTMLElement, () => void>();

function selected(content: HTMLElement): boolean {
  const selection = content.ownerDocument.getSelection();
  return !!selection && !selection.isCollapsed && selection.rangeCount > 0 &&
    selection.getRangeAt(0).intersectsNode(content);
}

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

export function statusLabel(state: Pick<InlineProgressState, "phase" | "nativeStatus" | "waiting" | "retrying" | "liveText" | "segments" | "editRecord" | "hasDraft" | "error">): string {
  if (state.phase === "writing") return tr("正在落笔", "Writing");
  if (state.phase === "done") {
    if (state.hasDraft) return tr("正文保留了你的修改", "Your changes were preserved");
    if (state.editRecord?.reverted) return tr("已撤销", "Undone");
    if (state.editRecord?.status === "kept") return tr("已保留原文", "Original kept");
    return state.editRecord?.status === "applied" ? tr("已写入", "Applied") : tr("已完成", "Done");
  }
  if (state.phase === "stopped") return tr("已停下", "Stopped");
  if (state.phase === "error") return tr("没能完成", "Couldn’t finish");
  if (state.phase === "conflict") return tr("正文保留了你的修改", "Your changes were preserved");
  return state.phase === "running"
    ? liveStatus(state.segments, state.liveText, state.nativeStatus, state.waiting, state.retrying)
    : "";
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

export async function copyText(text: string, report?: (error: unknown) => void): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch (error) {
    report?.(error);
  }
}

function stepKey(step: ToolStep, index: number): string {
  return step.id || step.name + ":" + index;
}

function patchTextInPlace(el: HTMLElement, text: string): void {
  const node = el.firstChild;
  if (el.childNodes.length === 1 && node instanceof Text && text.startsWith(node.data)) {
    if (text.length > node.length) node.appendData(text.slice(node.length));
  } else if (el.textContent !== text) el.textContent = text;
}

function createToolStep(key: string, open: Set<string>): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "miao-tool-step";
  details.dataset.miaoStepKey = key;
  details.open = open.has(key);
  details.ontoggle = () => {
    if (details.open) open.add(key);
    else open.delete(key);
  };

  const summary = document.createElement("summary");
  const status = document.createElement("span");
  status.className = "miao-step-status";
  const name = document.createElement("span");
  name.className = "miao-step-name";
  summary.append(status, name, svg("chevron", 12));
  const body = document.createElement("div");
  body.className = "miao-step-detail";
  details.append(summary, body);
  return details;
}

function patchStepField(body: HTMLElement, field: "input" | "output", value: string | undefined): void {
  let pre = body.querySelector<HTMLPreElement>(`pre[data-miao-field="${field}"]`);
  if (!value) {
    pre?.previousElementSibling?.remove();
    pre?.remove();
    return;
  }
  if (!pre) {
    const label = document.createElement("small");
    pre = document.createElement("pre");
    pre.dataset.miaoField = field;
    const before = field === "input" ? body.firstElementChild : body.querySelector("button");
    body.insertBefore(label, before);
    body.insertBefore(pre, before);
  }
  patchTextInPlace(pre.previousElementSibling as HTMLElement, field === "input" ? tr("输入", "Input") : tr("输出", "Output"));
  patchTextInPlace(pre, value);
}

function patchToolStep(details: HTMLDetailsElement, step: ToolStep, finished: boolean, report?: (error: unknown) => void): void {
  const summary = details.querySelector("summary")!;
  const pending = step.output === undefined && !step.failed;
  const status = summary.querySelector<HTMLElement>(".miao-step-status")!;
  status.classList.toggle("is-failed", !!step.failed);
  const title = step.failed ? tr("失败", "Failed") : pending ? (finished ? tr("未完成", "Incomplete") : tr("运行中", "Running")) : tr("已完成", "Done");
  if (status.title !== title) status.title = title;
  const icon = pending && !finished ? "pulse" : step.failed || pending ? "close" : "check";
  if (status.dataset.miaoIcon !== icon) {
    status.dataset.miaoIcon = icon;
    if (icon === "pulse") {
      const pulse = document.createElement("i");
      pulse.className = "miao-pulse";
      status.replaceChildren(pulse);
    } else status.replaceChildren(svg(icon, 13));
  }
  patchTextInPlace(summary.querySelector<HTMLElement>(".miao-step-name")!, step.name + (step.target ? " " + step.target : ""));
  let duration = summary.querySelector("small");
  if (step.durationMs == null) duration?.remove();
  else {
    if (!duration) duration = summary.insertBefore(document.createElement("small"), summary.lastElementChild);
    patchTextInPlace(duration, (step.durationMs / 1000).toFixed(1) + "s");
  }

  const body = details.querySelector<HTMLElement>(".miao-step-detail")!;
  patchStepField(body, "input", step.input);
  patchStepField(body, "output", step.output);
  let copy = body.querySelector("button");
  if (!step.input && !step.output) {
    copy?.remove();
    return;
  }
  if (!copy) {
    copy = document.createElement("button");
    copy.type = "button";
    copy.className = "miao-text-button miao-inline-copy";
    body.append(copy);
  }
  patchTextInPlace(copy, tr("复制", "Copy"));
  copy.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    void copyText([step.input && tr("输入\n", "Input\n") + step.input, step.output && tr("输出\n", "Output\n") + step.output].filter(Boolean).join("\n\n"), report);
  };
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
    el.style.removeProperty("min-height");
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

function patchToolTrack(track: HTMLElement, steps: ToolStep[], finished: boolean, open: Set<string>, report?: (error: unknown) => void): void {
  const existing = new Map<string, HTMLDetailsElement>();
  for (const child of track.children) {
    const details = child as HTMLDetailsElement;
    existing.set(details.dataset.miaoStepKey!, details);
  }
  steps.forEach((step, index) => {
    const key = stepKey(step, index);
    const details = existing.get(key) ?? createToolStep(key, open);
    existing.delete(key);
    const current = track.children.item(index);
    if (current !== details) track.insertBefore(details, current);
    patchToolStep(details, step, finished, report);
  });
  while (track.childElementCount > steps.length) track.lastElementChild!.remove();
}

const segmentClass = {
  thinking: "miao-trace-body miao-tool-track miao-prose",
  text: "miao-reply-segment miao-inline-progress-text",
  tools: "miao-tool-track"
};

function patchWorkContent(content: HTMLElement, segments: LiveChatSegment[], count: number, finished: boolean, open: Set<string>, handlers: InlineProgressHandlers): void {
  const report = handlers.report;
  let slot = 0;
  for (const segment of segments.slice(0, count)) {
    if (segment.type === "text" && !segment.text.trim()) continue;
    let entry = content.children.item(slot++) as HTMLElement | null;
    if (entry?.dataset.miaoSegKind !== segment.type) {
      const next = document.createElement("div");
      next.className = segmentClass[segment.type];
      next.dataset.miaoSegKind = segment.type;
      if (entry) { unmount(entry); entry.replaceWith(next); }
      else content.append(next);
      entry = next;
    }
    if (segment.type === "tools") patchToolTrack(entry, segment.steps, finished, open, report);
    else if (plain(segment.text)) { unmount(entry); patchTextInPlace(entry, segment.text); }
    else {
      const { root } = mount(entry, handlers.ui ?? fallback);
      render(h(PreviewMarkdown, { text: segment.text, source: handlers.source ?? "", open: handlers.ui?.openLink, report }), root);
    }
  }
  while (content.childElementCount > slot) { unmount(content.lastElementChild); content.lastElementChild!.remove(); }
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

  const status = document.createElement("span");
  status.className = "miao-inline-progress-label";
  const elapsed = document.createElement("span");
  elapsed.className = "miao-elapsed";
  toggle.append(status, elapsed, svg("chevron", 14));
  host.prepend(toggle);
  return toggle;
}

/**
 * Incremental progress DOM for the slash inline block.
 * Keeps the follow-up input outside this host; only mutates progress chrome.
 */
export function syncInlineProgress(host: HTMLElement, state: InlineProgressState, handlers: InlineProgressHandlers): void {
  deferred.get(host)?.();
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
    const label = statusText;
    const toggle = ensureToggleSkeleton(host);
    toggle.disabled = !count;
    if (count) {
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.setAttribute("aria-label", expanded ? tr("收起思考与步骤", "Hide reasoning and steps") : tr("展开思考与步骤", "Show reasoning and steps"));
      toggle.removeAttribute("title");
    } else {
      toggle.removeAttribute("aria-expanded");
      toggle.removeAttribute("title");
    }
    toggle.onclick = count ? event => {
      event.preventDefault();
      event.stopPropagation();
      handlers.setExpanded(!expanded);
    } : null;

    toggle.querySelector("svg")?.toggleAttribute("hidden", !count);
    const status = toggle.querySelector(".miao-inline-progress-label") as HTMLElement;
    if (status.textContent !== label) status.textContent = label;
    status.hidden = !label;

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
      content = document.createElement("div");
      content.className = "miao-work-content miao-inline-work-content";
      const toggle = host.querySelector(".miao-inline-progress-toggle");
      host.insertBefore(content, toggle ? toggle.nextSibling : host.firstChild);
    }
    // Even reinserting the same scroller cancels Chromium's active thumb drag.
    if (content.dataset.miaoProgressSig !== sig) {
      if (selected(content)) {
        // Preserve a selection in this pane only. Even the final frame must
        // catch up on release when no further agent events are expected.
        const pane = content;
        const doc = pane.ownerDocument;
        const resume = () => {
          if (!selected(pane)) syncInlineProgress(host, state, handlers);
        };
        doc.addEventListener("selectionchange", resume);
        deferred.set(host, () => {
          doc.removeEventListener("selectionchange", resume);
          deferred.delete(host);
        });
      } else {
        patchWorkContent(content, state.segments ?? [], count, finished, open, handlers);
        content.dataset.miaoProgressSig = sig;
      }
    }
    applyHeightLock(content, lockHeight, INLINE_WORK_MAX_HEIGHT);
  } else {
    for (const el of content?.children ?? []) unmount(el);
    content?.remove();
  }

  // Before a tool finishes, the live prose may already be in the expanded timeline.
  // Only the host can confirm that a proposed edit reached the note.
  // Conflict keeps the body safe and still shows the agent's last words so the
  // discussion can continue in place. Writing/error/stopped keep the previous hide.
  const prose = state.phase === "writing" || state.phase === "error" || state.phase === "stopped" ||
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
      copy.setAttribute("aria-label", tr("复制回复", "Copy reply"));
      copy.title = tr("复制回复", "Copy reply");
      copy.append(svg("copy", 14));
      live.append(body, copy);
      host.append(live);
    }
    const body = live.querySelector(".miao-inline-live-body") as HTMLElement;
    const ui = handlers.ui;
    if (plain(prose) && (!finished || !ui?.markdown) && !roots.has(body)) patchTextInPlace(body, prose);
    else {
      const entry = mount(body, ui ?? fallback);
      render(h(MarkdownBlock, { text: finished && state.liveText ? state.liveText : prose, actions: entry.wrapped,
        source: handlers.source ?? "", live: !finished, hold: true }), entry.root);
    }
    const copy = live.querySelector(".miao-inline-copy") as HTMLButtonElement;
    copy.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      void copyText(prose, handlers.report).then(() => {
        copy.replaceChildren(svg("check", 14));
        copy.title = tr("已复制", "Copied");
        setTimeout(() => {
          if (!copy.isConnected) return;
          copy.replaceChildren(svg("copy", 14));
          copy.title = tr("复制回复", "Copy reply");
        }, 1500);
      });
    };
    // Live prose is usually short; ratchet avoids a tall empty box.
    applyHeightLock(live, lockHeight, INLINE_LIVE_MAX_HEIGHT);
  } else {
    unmount(live?.querySelector(".miao-inline-live-body"));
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
  deferred.get(host)?.();
  clearElapsed(host);
  openSteps.delete(host);
  for (const el of host.querySelectorAll(".miao-inline-live-body, [data-miao-seg-kind]")) unmount(el);
}
