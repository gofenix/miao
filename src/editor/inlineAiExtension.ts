import { Facet, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import { h, render } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Queued, type ComposerQueue } from "../ui/queued";
import type { InlineAgent, InlineFollowUp, InlinePhase, InlineSession } from "../core/inlineAgent";
import { AGENT_COLORS } from "../core/presence";
import type { QueuedAction } from "../core/queuedTurn";
import { conflictRegions } from "../core/threeWayMerge";
import { supportsSteer } from "../runtime/chatRuntimeBind";
import { resumableNativeSession } from "../core/nativeSession";
import { AGENT_LABELS, AGENT_ORDER, type RuntimeSelection } from "../runtime/runtimeSelection";
import type { LiveChatSegment } from "../core/types";
import { RuntimeSelector } from "../ui/runtimeSelector";
import { destroyInlineProgress, syncInlineProgress } from "./inlineProgress";
import { scrollDeltaForBlockResize } from "./presenceLayout";

const syncInline = StateEffect.define<InlinePaint[]>();

/** Immutable paint model — never hold the mutable InlineSession for eq(). */
type InlinePaint = {
  id: string;
  phase: InlinePhase;
  prompt: string;
  liveText: string;
  expanded: boolean;
  error?: string;
  retrying?: boolean;
  turnStartedAt?: number;
  agent: InlineSession["runtime"]["agent"];
  selectedAgent: InlineSession["runtime"]["agent"];
  supportsSteer: boolean;
  model: string;
  thinking: string;
  from: number;
  queue: (InlineFollowUp & { action: QueuedAction })[];
  segmentSig: string;
  editSig: string;
  current?: string;
  proposed?: string;
};

type InlineActions = {
  stop: (id: string) => void;
  setExpanded: (id: string, value: boolean) => void;
  resolve: (id: string, action: "overwrite" | "keep", displayedCurrent?: string) => void | Promise<void>;
  cancelCompose: (id: string) => void;
  dismiss: (id: string) => void;
  resumeCompose: (id: string) => void;
  undo: (id: string) => void | Promise<void>;
  send: (id: string, text: string, queue?: boolean) => void;
  steer: (id: string, text: string) => Promise<void>;
  queue: (id: string, items: InlineFollowUp[]) => ComposerQueue;
  updatePrompt: (id: string, text: string) => void;
  report: (error: unknown) => void;
  conflictSummary: (id: string) => ReturnType<typeof conflictRegions>;
  canSteerLive: (id: string, text: string) => boolean;
  runtimeFork: (id: string) => RuntimeSelection | undefined;
};

const focusOnce = new Set<string>();
const inlineBridgeFacet = Facet.define<InlineBridge, InlineBridge>({
  combine: values => values[values.length - 1]!
});

function segmentSignature(segments: LiveChatSegment[] | undefined): string {
  if (!segments?.length) return "";
  return segments.map(seg => {
    if (seg.type === "tools") {
      return "t:" + seg.steps.map(step =>
        step.id + "/" + step.name + "/" + (step.output?.length ?? -1) + "/" + (step.failed ? "1" : "0")).join(",");
    }
    return seg.type[0] + ":" + seg.text.length;
  }).join("|");
}

function paintOf(session: InlineSession, inline: InlineAgent): InlinePaint {
  const edit = session.editRecord;
  return {
    id: session.id,
    phase: session.phase,
    prompt: session.prompt,
    liveText: session.liveText,
    expanded: session.expanded,
    error: session.error,
    retrying: session.retrying,
    turnStartedAt: session.turnStartedAt,
    agent: session.runningRuntime?.agent ?? session.runtime.agent,
    selectedAgent: session.runtime.agent,
    supportsSteer: !!session.runningRuntime && supportsSteer(session.runningRuntime.agent, resumableNativeSession(session, session.runningRuntime.agent)),
    model: session.runtime.model,
    thinking: session.runtime.thinking,
    from: session.range.from,
    queue: inline.queueOf(session.id).map(item => ({ ...item, action: inline.queuedAction(session.id, item) })),
    segmentSig: segmentSignature(session.segments),
    editSig: edit
      ? [edit.status, edit.reverted ? "1" : "0", edit.addedLines, edit.removedLines, edit.diffLines.length].join("/")
      : "",
    current: session.draft?.current,
    proposed: session.draft?.proposed
  };
}

function isIme(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function setText(el: HTMLElement | null | undefined, text: string): void {
  if (el && el.textContent !== text) el.textContent = text;
}

function sameQueue(a: InlinePaint["queue"], b: InlinePaint["queue"]): boolean {
  return a.length === b.length && a.every((item, i) => item.id === b[i]?.id && item.text === b[i]?.text &&
    item.action === b[i]?.action && item.correction === b[i]?.correction && item.runtime.agent === b[i]?.runtime.agent);
}

function InlineQueue({ root, queue, report }: { root: HTMLElement; queue: ComposerQueue; report: InlineActions["report"] }) {
  const [editing, setEditing] = useState<string>();
  const editor = useRef<HTMLInputElement>(null);
  const item = queue.items.find(row => row.id === editing);
  useLayoutEffect(() => { editor.current?.focus(); }, [item?.id]);
  useLayoutEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      const input = event.target;
      if (isIme(event) || item || !(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) ||
          input.readOnly || !input.matches(".miao-inline-input, .miao-inline-follow-input")) return;
      if (event.altKey && event.key === "ArrowUp" && input.selectionStart === 0 && input.selectionEnd === 0) {
        const last = queue.items.at(-1);
        if (!last || last.correction || queue.action(last.id) === "busy") return;
        setEditing(last.id);
      } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter" &&
          (event.shiftKey || (event.ctrlKey && /Mac/.test(navigator.platform)) || !input.value.trim())) {
        root.querySelector<HTMLButtonElement>(".miao-queue-send")?.click();
      } else return;
      event.preventDefault();
      event.stopPropagation();
    };
    root.addEventListener("keydown", shortcut, true);
    return () => root.removeEventListener("keydown", shortcut, true);
  }, [root, queue, item]);
  return h(Queued, {
    queue, editing: !!item,
    onPromote: row => { void queue.promote(row.id).catch(report); },
    onEdit: row => setEditing(row.id),
    editor: item && { id: item.id, node: h("input", {
      ref: editor, type: "text", class: "miao-inline-follow-input", defaultValue: item.text,
      "aria-label": "编辑待发送消息，回车保存，Esc 取消",
      onKeyDown: event => {
        if (isIme(event) || (event.key !== "Enter" && event.key !== "Escape")) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Enter") {
          try { queue.edit(item.id, event.currentTarget.value.trim()); }
          catch (error) { report(error); return; }
        }
        setEditing(undefined);
        root.querySelector<HTMLElement>(".miao-inline-follow input, .miao-inline-input")?.focus();
      }
    }) }
  });
}

class InlineBlock extends WidgetType {
  constructor(
    private readonly paint: InlinePaint,
    private readonly actions: InlineActions,
    private readonly segmentsOf: (id: string) => LiveChatSegment[] | undefined
  ) { super(); }

  override eq(other: InlineBlock): boolean {
    const a = this.paint, b = other.paint;
    if (a.id !== b.id) return false;
    // CodeMirror skips updateDOM when eq() is true. Compare the paint fingerprint so
    // live segment/text changes still call updateDOM; updateDOM keeps inputs/IME mounted.
    return a.phase === b.phase && a.prompt === b.prompt && a.liveText === b.liveText &&
      a.expanded === b.expanded && a.error === b.error && a.agent === b.agent &&
      a.selectedAgent === b.selectedAgent && a.supportsSteer === b.supportsSteer && a.model === b.model && a.thinking === b.thinking &&
      a.retrying === b.retrying && a.turnStartedAt === b.turnStartedAt &&
      a.segmentSig === b.segmentSig && a.editSig === b.editSig && a.current === b.current && a.proposed === b.proposed &&
      sameQueue(a.queue, b.queue);
  }

  override toDOM(): HTMLElement {
    const root = document.createElement("div");
    root.className = "miao-inline-block phase-" + this.paint.phase;
    root.style.setProperty("--miao-agent", AGENT_COLORS[this.paint.agent]);
    root.setAttribute("data-miao-inline", this.paint.id);
    root.contentEditable = "false";
    this.render(root, true);
    return root;
  }

  override updateDOM(dom: HTMLElement, view: EditorView): boolean {
    // Progress panes lock min-height while running; only compensate real outer growth
    // (first expand / ratchet-up). Avoid scroll fights on every stream patch.
    const beforeH = dom.offsetHeight;
    const scrollBefore = view.scrollDOM.scrollTop;
    let caretBefore: number | null = null;
    try { caretBefore = view.coordsAtPos(view.state.selection.main.head)?.top ?? null; } catch { /* ignore */ }
    this.render(dom, false);
    const delta = dom.offsetHeight - beforeH;
    if (delta) {
      // Settle scroll immediately inside updateDOM. Waiting for the next measure
      // leaves a one-frame caret jump that reads as whole-page shake while typing.
      const rect = dom.getBoundingClientRect();
      const vp = view.scrollDOM.getBoundingClientRect();
      const adjust = scrollDeltaForBlockResize({
        blockTop: rect.top,
        blockBottom: rect.bottom,
        viewportTop: vp.top,
        viewportBottom: vp.bottom,
        caretTop: caretBefore,
        heightDelta: delta
      });
      if (adjust) view.scrollDOM.scrollTop = scrollBefore + adjust;
    }
    return true;
  }

  override destroy(dom: HTMLElement): void {
    focusOnce.delete(this.paint.id);
    destroyInlineProgress(dom.querySelector(".miao-inline-progress") as HTMLElement | null);
    const runtimeHost = dom.querySelector(".miao-inline-runtime-host");
    if (runtimeHost instanceof HTMLElement) render(null, runtimeHost);
    const host = dom.querySelector<HTMLElement>(".miao-inline-queue");
    if (host) render(null, host);
    const area = dom.querySelector("textarea");
    if (area instanceof HTMLTextAreaElement) area.oninput = area.onkeydown = null;
  }

  override ignoreEvent(event: Event): boolean {
    const target = event.target;
    if (!(target instanceof Element)) return false;
    if (target.closest("textarea, input, button, details, summary, .miao-menu-host, .miao-runtime-selector")) return true;
    return false;
  }

  private render(root: HTMLElement, fresh: boolean): void {
    const paint = this.paint;
    root.className = "miao-inline-block phase-" + paint.phase;
    root.style.setProperty("--miao-agent", AGENT_COLORS[paint.agent]);
    root.setAttribute("data-miao-inline", paint.id);

    let bar = root.querySelector(".miao-inline-bar") as HTMLElement | null;
    let body = root.querySelector(".miao-inline-body") as HTMLElement | null;
    let follow = root.querySelector(".miao-inline-follow") as HTMLElement | null;
    let progress = root.querySelector(".miao-inline-progress") as HTMLElement | null;

    if (!bar) {
      bar = document.createElement("div");
      bar.className = "miao-inline-bar";
      root.append(bar);
    }

    // Incremental bar updates — never replaceChildren (preserves stop-button click + selection).
    let agent = bar.querySelector(".miao-inline-agent") as HTMLElement | null;
    if (!agent) {
      agent = document.createElement("span");
      agent.className = "miao-inline-agent";
      bar.prepend(agent);
    }
    setText(agent, AGENT_LABELS[paint.agent]);

    const ensureBtn = (cls: string, label: string, onClick: (event: MouseEvent) => void): HTMLButtonElement => {
      let btn = bar!.querySelector("." + cls.split(" ").join(".")) as HTMLButtonElement | null;
      if (!btn) {
        btn = document.createElement("button");
        btn.type = "button";
        btn.className = cls;
        bar!.append(btn);
      }
      setText(btn, label);
      btn.onclick = onClick;
      return btn;
    };
    const removeSel = (sel: string) => { for (const el of bar!.querySelectorAll(sel)) el.remove(); };

    const syncRuntimeHost = (show: boolean): void => {
      let host = bar!.querySelector(".miao-inline-runtime-host") as HTMLElement | null;
      if (!show) {
        if (host) {
          render(null, host);
          host.remove();
        }
        return;
      }
      if (!host) {
        host = document.createElement("div");
        host.className = "miao-inline-runtime-host";
        agent!.after(host);
      }
      const sig = paint.selectedAgent + "/" + paint.model + "/" + paint.thinking;
      if (host.dataset.runtimeSig === sig && host.childElementCount) return;
      const fork = this.actions.runtimeFork(paint.id);
      if (!fork) return;
      host.dataset.runtimeSig = sig;
      render(h(RuntimeSelector, { runtime: fork, compact: true }), host);
    };

    if (paint.phase === "compose" || paint.phase === "stopped" || paint.phase === "error") {
      destroyInlineProgress(progress);
      progress?.remove();
      progress = null;
      root.querySelector(".miao-inline-asked")?.remove();
      follow?.remove();
      follow = null;
      root.querySelector(".miao-inline-conflict")?.remove();
      root.querySelector(".miao-inline-receipt")?.remove();
      removeSel(".miao-inline-stop, .miao-text-button:not(.miao-inline-runtime), .miao-inline-status, .miao-inline-hint");
      syncRuntimeHost(true);

      if (paint.phase === "compose") {
        let hint = bar.querySelector(".miao-inline-hint") as HTMLElement | null;
        if (!hint) {
          hint = document.createElement("span");
          hint.className = "miao-inline-hint";
          bar.append(hint);
        }
        setText(hint, "按回车发送 · 可用 @Agent 临时指定");
      } else {
        removeSel(".miao-inline-hint");
        let status = bar.querySelector(".miao-inline-status") as HTMLElement | null;
        if (!status) {
          status = document.createElement("span");
          status.className = "miao-inline-status" + (paint.phase === "error" ? " is-error" : "");
          bar.append(status);
        }
        status.className = "miao-inline-status" + (paint.phase === "error" ? " is-error" : "");
        setText(status, paint.phase === "stopped" ? "已停止，修改说明后可重新发送" : (paint.error?.slice(0, 120) || "运行失败"));
        ensureBtn("miao-text-button miao-inline-retry", "重试", event => {
          event.preventDefault();
          event.stopPropagation();
          const text = paint.prompt.trim();
          if (!text) return;
          try { this.actions.send(paint.id, text, false); }
          catch (error) { this.actions.report(error); }
        });
      }
      ensureBtn("miao-inline-cancel", "关闭", event => {
        event.preventDefault();
        event.stopPropagation();
        this.actions.cancelCompose(paint.id);
      });

      if (!body) {
        body = document.createElement("div");
        body.className = "miao-inline-body";
        const area = document.createElement("textarea");
        area.className = "miao-inline-input";
        area.rows = 2;
        area.placeholder = "描述需要 AI 完成的内容… 可用 " + AGENT_ORDER.map(kind => "@" + AGENT_LABELS[kind]).join(" / ");
        area.value = paint.prompt;
        area.oninput = () => {
          area.style.height = "auto";
          area.style.height = Math.min(160, area.scrollHeight) + "px";
          this.actions.updatePrompt(paint.id, area.value);
        };
        area.onkeydown = event => {
          if (event.key !== "Enter" || event.shiftKey || isIme(event)) return;
          event.preventDefault();
          event.stopPropagation();
          const text = area.value.trim();
          if (!text) return;
          try { this.actions.send(paint.id, text, false); }
          catch (error) { this.actions.report(error); }
        };
        body.append(area);
        root.append(body);
      } else {
        const area = body.querySelector("textarea");
        if (area instanceof HTMLTextAreaElement && document.activeElement !== area && area.value !== paint.prompt) {
          area.value = paint.prompt;
        }
      }
      if (fresh || focusOnce.has(paint.id)) {
        focusOnce.delete(paint.id);
        const area = body?.querySelector("textarea");
        if (area instanceof HTMLTextAreaElement) {
          requestAnimationFrame(() => {
            area.focus();
            const end = area.value.length;
            area.setSelectionRange(end, end);
          });
        }
      }
      this.syncQueue(root);
      return;
    }

    body?.remove();
    body = null;
    removeSel(".miao-inline-cancel, .miao-inline-hint, .miao-inline-retry");
    syncRuntimeHost(paint.phase === "running" || paint.phase === "writing");

    if (paint.phase === "running" || paint.phase === "writing") {
      removeSel(".miao-inline-status, .miao-text-button:not(.miao-inline-runtime)");
      ensureBtn("miao-inline-stop", "停止", event => {
        event.preventDefault();
        event.stopPropagation();
        this.actions.stop(paint.id);
      });
    } else if (paint.phase === "conflict") {
      removeSel(".miao-inline-stop");
      let note = bar.querySelector(".miao-inline-status") as HTMLElement | null;
      if (!note) {
        note = document.createElement("span");
        note.className = "miao-inline-status";
        bar.append(note);
      }
      const regions = this.actions.conflictSummary(paint.id);
      setText(note, regions.length
        ? `有 ${regions.length} 处冲突（约第 ${regions.map(r => r.currentFrom).join("、")} 行），采用 AI 版本仅替换冲突部分`
        : "AI 草稿待确认");
      ensureBtn("miao-text-button miao-inline-keep", "保留当前版本", event => {
        event.preventDefault();
        void Promise.resolve(this.actions.resolve(paint.id, "keep")).catch(this.actions.report);
      });
      ensureBtn("miao-text-button miao-inline-take", "采用 AI 版本", event => {
        event.preventDefault();
        void Promise.resolve(this.actions.resolve(paint.id, "overwrite", paint.current)).catch(this.actions.report);
      });
    } else if (paint.phase === "done") {
      removeSel(".miao-inline-stop, .miao-inline-keep, .miao-inline-take");
      let note = bar.querySelector(".miao-inline-status") as HTMLElement | null;
      if (!note) {
        note = document.createElement("span");
        note.className = "miao-inline-status";
        bar.append(note);
      }
      setText(note, "已写入");
      ensureBtn("miao-text-button miao-inline-dismiss", "关闭", event => {
        event.preventDefault();
        this.actions.dismiss(paint.id);
      });
    } else {
      removeSel(".miao-inline-stop, .miao-inline-keep, .miao-inline-take, .miao-inline-dismiss, .miao-inline-status");
    }

    let asked = root.querySelector(".miao-inline-asked") as HTMLElement | null;
    if (paint.prompt) {
      if (!asked) {
        asked = document.createElement("div");
        asked.className = "miao-inline-asked";
        bar.after(asked);
      }
      setText(asked, paint.prompt);
    } else {
      asked?.remove();
      asked = null;
    }

    // Conflict range diff (lightweight, not a permanent comment card).
    let conflictEl = root.querySelector(".miao-inline-conflict") as HTMLElement | null;
    if (paint.phase === "conflict") {
      const regions = this.actions.conflictSummary(paint.id);
      if (!conflictEl) {
        conflictEl = document.createElement("div");
        conflictEl.className = "miao-inline-conflict";
      }
      const anchor = asked ?? bar;
      if (conflictEl.previousElementSibling !== anchor) anchor.after(conflictEl);
      conflictEl.replaceChildren();
      for (const region of regions.slice(0, 6)) {
        const block = document.createElement("details");
        block.className = "miao-inline-conflict-hunk";
        block.open = regions.length <= 2;
        const summary = document.createElement("summary");
        summary.textContent = `第 ${region.currentFrom}–${region.currentTo} 行`;
        const grid = document.createElement("div");
        grid.className = "miao-inline-conflict-grid";
        const left = document.createElement("pre");
        left.className = "is-current";
        left.textContent = region.currentText || "（空）";
        const right = document.createElement("pre");
        right.className = "is-proposed";
        right.textContent = region.proposedText || "（空）";
        grid.append(left, right);
        block.append(summary, grid);
        conflictEl.append(block);
      }
      if (!regions.length) {
        const empty = document.createElement("div");
        empty.className = "miao-inline-status";
        empty.textContent = "未发现重叠改动。可保留当前版本，或将 AI 草稿合并到正文。";
        conflictEl.append(empty);
      }
    } else {
      conflictEl?.remove();
      conflictEl = null;
    }

    // Done receipt with undo / continue.
    let receipt = root.querySelector(".miao-inline-receipt") as HTMLElement | null;
    if (paint.phase === "done" && paint.editSig) {
      if (!receipt) {
        receipt = document.createElement("div");
        receipt.className = "miao-inline-receipt";
      }
      const anchor = conflictEl ?? asked ?? bar;
      if (receipt.previousElementSibling !== anchor) anchor.after(receipt);
      if (!receipt.dataset.ready) {
        receipt.dataset.ready = "1";
        const undo = document.createElement("button");
        undo.type = "button";
        undo.className = "miao-text-button";
        undo.textContent = "撤销修改";
        undo.onclick = event => {
          event.preventDefault();
          void Promise.resolve(this.actions.undo(paint.id)).catch(this.actions.report);
        };
        const cont = document.createElement("button");
        cont.type = "button";
        cont.className = "miao-text-button";
        cont.textContent = "继续调整";
        cont.onclick = event => {
          event.preventDefault();
          this.actions.resumeCompose(paint.id);
        };
        receipt.replaceChildren(undo, cont);
      }
    } else {
      receipt?.remove();
      receipt = null;
    }

    // Progress + agent output sit above follow-up so the input stays put.
    if (!progress) {
      progress = document.createElement("div");
      progress.className = "miao-inline-progress miao-work";
    }
    const afterAsked = receipt ?? conflictEl ?? asked ?? bar;
    if (progress.previousElementSibling !== afterAsked) afterAsked.after(progress);
    syncInlineProgress(progress, {
      phase: paint.phase,
      liveText: paint.liveText,
      segments: this.segmentsOf(paint.id),
      segmentSig: paint.segmentSig,
      expanded: paint.expanded,
      retrying: paint.retrying,
      turnStartedAt: paint.turnStartedAt,
      // Error shown once in compose/stop chrome — avoid a second copy under progress.
      error: undefined
    }, {
      setExpanded: expanded => this.actions.setExpanded(paint.id, expanded),
      report: this.actions.report
    });

    if (paint.phase === "running" || paint.phase === "writing") {
      if (!follow) {
        follow = document.createElement("div");
        follow.className = "miao-inline-follow";
        const input = document.createElement("input");
        input.type = "text";
        input.className = "miao-inline-follow-input";
        input.placeholder = "输入补充说明…";
        const steer = document.createElement("button");
        steer.type = "button";
        steer.className = "miao-text-button miao-inline-steer";
        const queue = document.createElement("button");
        queue.type = "button";
        queue.className = "miao-text-button miao-inline-queue-btn";
        queue.textContent = "排队";
        const take = () => input.value.trim();
        steer.onclick = event => {
          event.preventDefault();
          const text = take();
          if (!text) return;
          input.readOnly = steer.disabled = queue.disabled = true;
          void this.actions.steer(paint.id, text).then(() => { input.value = ""; }).catch(this.actions.report).finally(() => {
            input.readOnly = queue.disabled = false;
            input.dispatchEvent(new Event("input"));
          });
        };
        queue.onclick = event => {
          event.preventDefault();
          const text = take();
          if (!text) return;
          try {
            this.actions.send(paint.id, text, true);
            input.value = "";
            steer.disabled = true;
          } catch (error) { this.actions.report(error); }
        };
        input.onkeydown = event => {
          if (event.key !== "Enter" || event.shiftKey || isIme(event)) return;
          event.preventDefault();
          event.stopPropagation();
          if ((event.metaKey || event.ctrlKey) && !steer.disabled) steer.click();
          else queue.click();
        };
        follow.append(input, steer, queue);
      }
      const steer = follow.querySelector<HTMLButtonElement>(".miao-inline-steer")!;
      const input = follow.querySelector("input")!;
      steer.style.display = paint.supportsSteer ? "" : "none";
      steer.textContent = paint.agent === "claude" ? "停止并发送" : "补充";
      const refreshSteer = () => {
        steer.disabled = input.readOnly || !paint.supportsSteer || paint.phase === "writing" || !input.value.trim() || !this.actions.canSteerLive(paint.id, input.value);
        steer.title = steer.disabled ? "请加入队列等待下一轮" : paint.agent === "claude" ? "停止当前轮并发送" : "立即补充到当前轮";
      };
      input.oninput = refreshSteer;
      refreshSteer();
      if (follow.previousElementSibling !== progress) progress.after(follow);
      else if (!follow.isConnected) progress.after(follow);
    } else {
      follow?.remove();
      follow = null;
    }

    this.syncQueue(root);
  }

  private syncQueue(root: HTMLElement): void {
    let host = root.querySelector<HTMLElement & { items?: InlinePaint["queue"] }>(".miao-inline-queue");
    if (!this.paint.queue.length) {
      if (host) { render(null, host); host.remove(); }
      return;
    }
    if (!host) {
      host = document.createElement("div");
      host.className = "miao-inline-queue";
    }
    if (host !== root.lastElementChild) root.append(host);
    // Keep the editor and its keyboard handler intact across streaming frames.
    if (host.items && sameQueue(host.items, this.paint.queue)) return;
    host.items = this.paint.queue;
    const queue = this.actions.queue(this.paint.id, this.paint.queue);
    render(h(InlineQueue, { root, queue, report: this.actions.report }), host);
  }
}

function actionsFor(bridge: InlineBridge): InlineActions {
  return {
    stop: id => bridge.inline.stop(id),
    setExpanded: (id, expanded) => bridge.inline.setExpanded(id, expanded),
    resolve: (id, action, displayedCurrent) => bridge.inline.resolveConflict(id, action, displayedCurrent),
    cancelCompose: id => bridge.inline.cancelCompose(id),
    dismiss: id => bridge.inline.dismiss(id),
    resumeCompose: id => bridge.inline.resumeCompose(id),
    undo: id => bridge.inline.undo(id),
    send: (id, text, queue) => {
      void bridge.inline.send(id, text, undefined, !!queue).catch(bridge.report);
    },
    steer: (id, text) => bridge.inline.steer(id, text),
    queue: (id, items) => ({
      items,
      action: key => bridge.inline.queuedAction(id, key),
      promote: key => bridge.inline.promoteQueued(id, key),
      edit: (key, text) => bridge.inline.editQueued(id, key, text),
      remove: key => bridge.inline.cancelQueued(id, key)
    }),
    updatePrompt: (id, text) => bridge.inline.updateCompose(id, text),
    report: error => bridge.report(error),
    conflictSummary: id => bridge.inline.conflictSummary(id),
    canSteerLive: (id, text) => bridge.inline.canSteer(id, text),
    runtimeFork: id => {
      const session = bridge.inline.sessions.get(id);
      if (!session || !bridge.runtime) return undefined;
      let expected = session.runtime;
      const fork = bridge.runtime.fork(expected, next => {
        // A catalog reply from an unmounted picker must not replace a newer choice.
        if (session.runtime !== expected) return;
        bridge.inline.setRuntime(id, next);
        expected = session.runtime;
      });
      fork.useScope(session);
      return fork;
    }
  };
}

const inlineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes);
    for (const effect of tr.effects) if (effect.is(syncInline)) {
      const bridge = tr.state.facet(inlineBridgeFacet);
      if (!bridge) { value = Decoration.none; continue; }
      const actions = actionsFor(bridge);
      const widgets = [];
      for (const paint of effect.value) {
        const from = Math.max(0, Math.min(paint.from, tr.state.doc.length));
        widgets.push(Decoration.widget({
          widget: new InlineBlock(paint, actions, id => bridge.inline.sessions.get(id)?.segments),
          block: true,
          side: -1
        }).range(from));
      }
      value = Decoration.set(widgets, true);
    }
    return value;
  },
  provide: field => EditorView.decorations.from(field)
});

export type InlineBridge = {
  inline: InlineAgent;
  path: (view: EditorView) => string | undefined;
  report: (error: unknown) => void;
  runtime?: RuntimeSelection;
};

function paintsFor(bridge: InlineBridge, path: string): InlinePaint[] {
  return bridge.inline.visible(path).map(session => paintOf(session, bridge.inline));
}

/** Focus the compose textarea for a session — works even when the widget is already mounted. */
export function focusInlineCompose(id: string): void {
  focusOnce.add(id);
  const tryFocus = (): boolean => {
    const area = document.querySelector(`[data-miao-inline="${CSS.escape(id)}"] textarea`);
    if (!(area instanceof HTMLTextAreaElement)) return false;
    area.focus();
    const end = area.value.length;
    area.setSelectionRange(end, end);
    focusOnce.delete(id);
    return true;
  };
  if (tryFocus()) return;
  requestAnimationFrame(() => {
    if (tryFocus()) return;
    requestAnimationFrame(() => { tryFocus(); });
  });
}

export function inlineAiEditorExtension(bridge: InlineBridge): Extension {
  return [
    inlineBridgeFacet.of(bridge),
    inlineField,
    ViewPlugin.define(view => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const paint = () => {
        const path = bridge.path(view);
        view.dispatch({ effects: syncInline.of(path ? paintsFor(bridge, path) : []) });
      };
      const schedule = () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (view.dom.isConnected) paint();
        }, 48);
      };
      const off = bridge.inline.subscribe(schedule);
      // CM6 disallows synchronous dispatch during plugin initialization.
      schedule();
      return {
        update(update) {
          if (!update.docChanged) return;
          const path = bridge.path(update.view);
          if (!path) return;
          const sessions = bridge.inline.list(path);
          // Fast path: no inline work → skip change mapping.
          if (!sessions.length) return;

          const changes: { from: number; to: number; insert: string }[] = [];
          update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
            changes.push({ from: fromA, to: toA, insert: inserted.toString() });
          });
          // CM6 reports old-document offsets. Map right to left so earlier edits cannot shift later offsets.
          if (changes.length) bridge.inline.mapNote(path, changes.reverse());
        },
        destroy() {
          clearTimeout(timer);
          off();
          // Do NOT clear a module-level bridge — each editor keeps its own facet value.
        }
      };
    })
  ];
}
