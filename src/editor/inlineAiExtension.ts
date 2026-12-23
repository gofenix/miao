import { Facet, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import { Fragment, h, render } from "preact";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { Queued, type ComposerQueue } from "../ui/queued";
import { MenuItem, Popover } from "../ui/popover";
import type { InlineAgent, InlineFollowUp, InlinePhase, InlineSession } from "../core/inlineAgent";
import type { QueuedAction } from "../core/queuedTurn";
import { conflictRegions } from "../core/threeWayMerge";
import { supportsSteer } from "../runtime/chatRuntimeBind";
import { resumableNativeSession } from "../core/nativeSession";
import { AGENT_LABELS, type RuntimeSelection } from "../runtime/runtimeSelection";
import { waitingForResponse, type LiveChatSegment } from "../core/types";
import { Icon } from "../ui/shared";
import { RuntimeSelector } from "../ui/runtimeSelector";
import { destroyInlineProgress, processLength, replyProse, syncInlineProgress } from "./inlineProgress";
import { restoreEditorFocus } from "./slashReceipt";
import { scrollDeltaForBlockResize } from "./presenceLayout";

const syncInline = StateEffect.define<InlinePaint[]>();

/** Immutable paint model — never hold the mutable InlineSession for eq(). */
type InlinePaint = {
  id: string;
  phase: InlinePhase;
  prompt: string;
  asked: string;
  historyEnd: number;
  durationMs?: number;
  editRecord?: Pick<NonNullable<InlineSession["editRecord"]>, "status" | "reverted">;
  undoable: boolean;
  liveText: string;
  expanded: boolean;
  error?: string;
  waiting?: boolean;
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
  session: (id: string) => InlineSession | undefined;
  undo: (id: string) => void | Promise<void>;
  send: (id: string, text: string) => Promise<void>;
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
  // Streaming answer text is painted separately and must not rebuild expanded tools.
  return segments.slice(0, processLength(segments)).map(seg => {
    if (seg.type === "tools") {
      return "t:" + seg.steps.map(step =>
        step.id + "/" + step.name + "/" + (step.output?.length ?? -1) + "/" + (step.failed ? "1" : "0")).join(",");
    }
    return seg.type[0] + ":" + seg.text.length;
  }).join("|");
}

function paintOf(session: InlineSession, inline: InlineAgent): InlinePaint {
  const edit = session.editRecord;
  const messages = session.messages;
  const reply = messages.at(-1);
  // Accepted steering messages precede the assistant reply in the same turn.
  let historyEnd = messages.length;
  if (session.phase !== "compose" && reply?.role === "assistant") historyEnd--;
  while (historyEnd && messages[historyEnd - 1]?.role === "user") historyEnd--;
  return {
    id: session.id,
    phase: session.phase,
    prompt: session.prompt,
    asked: messages.slice(historyEnd, -1).map(item => item.text).join("\n") || session.prompt,
    historyEnd,
    durationMs: reply?.durationMs,
    editRecord: edit && { status: edit.status, reverted: edit.reverted },
    undoable: session.phase === "done" && edit?.status === "applied" && !edit.reverted &&
      edit.appliedText != null && edit.appliedText !== (edit.beforeApply ?? edit.base),
    liveText: replyProse(session.segments, session.liveText),
    expanded: session.expanded,
    error: session.error,
    waiting: reply?.[waitingForResponse],
    retrying: session.retrying,
    turnStartedAt: session.turnStartedAt,
    agent: session.runningRuntime?.agent ?? reply?.agent ?? session.runtime.agent,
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

function sameQueue(a: InlinePaint["queue"], b: InlinePaint["queue"]): boolean {
  return a.length === b.length && a.every((item, i) => item.id === b[i]?.id && item.text === b[i]?.text &&
    item.action === b[i]?.action && item.correction === b[i]?.correction && item.runtime.agent === b[i]?.runtime.agent);
}

type PanelProps = { paint: InlinePaint; actions: InlineActions };

function History({ paint, actions }: PanelProps) {
  const [loaded, setLoaded] = useState(false);
  const entries = useMemo(() => {
    if (!loaded) return null;
    return actions.session(paint.id)?.messages.slice(0, paint.historyEnd).map(item => {
      const text = item.role === "user" ? item.text : replyProse(item.segments, item.text);
      return text.trim() && h("div", { class: "miao-inline-history-entry", key: item.id },
        h("strong", null, item.role === "user" ? "我" : item.agent ? AGENT_LABELS[item.agent] : "AI"),
        h("div", null, text));
    });
  }, [loaded, paint.id, paint.historyEnd]);
  return h("details", { class: "miao-inline-history", onToggle: event => {
    if ((event.currentTarget as HTMLDetailsElement).open) setLoaded(true);
  } }, h("summary", null, "之前的对话"), loaded && h("div", { class: "miao-inline-history-content" }, entries));
}

function Conflict({ paint, actions }: PanelProps) {
  const resolve = (choice: "keep" | "overwrite") =>
    void Promise.resolve(actions.resolve(paint.id, choice, paint.current)).catch(actions.report);
  const keep = h("button", { type: "button", class: "miao-text-button miao-inline-keep", onClick: () => resolve("keep") }, "保留当前版本");
  if (actions.session(paint.id)?.draft?.readOnly) {
    return h("div", { class: "miao-inline-conflict" },
      h("details", { class: "miao-inline-conflict-hunk" }, h("summary", null, "查看旧草稿（只读）"),
        h("pre", { class: "is-proposed" }, paint.proposed || "（空）")), keep);
  }
  const regions = actions.conflictSummary(paint.id);
  return h("div", { class: "miao-inline-conflict" },
    h("div", { class: "miao-inline-status" }, regions.length
      ? `有 ${regions.length} 处冲突，采用 AI 版本仅替换冲突部分`
      : "未发现重叠改动。可保留当前版本，或将 AI 草稿合并到正文。"),
    regions.slice(0, 6).map(region => h("details", { class: "miao-inline-conflict-hunk", open: regions.length <= 2 },
      h("summary", null, `第 ${region.currentFrom}–${region.currentTo} 行`),
      h("div", { class: "miao-inline-conflict-grid" },
        h("pre", { class: "is-current" }, region.currentText || "（空）"),
        h("pre", { class: "is-proposed" }, region.proposedText || "（空）")))),
    keep,
    h("button", { type: "button", class: "miao-text-button miao-inline-take", onClick: () => resolve("overwrite") }, "采用 AI 版本"));
}

function growInlineInput(input: HTMLTextAreaElement) {
  if (!input.value) {
    if (input.style.height) input.style.height = "";
    return;
  }
  if (input.closest(".miao-inline-block") && globalThis.CSS?.supports?.("field-sizing", "content")) {
    if (input.style.height) input.style.height = "";
    return;
  }
  const previous = input.style.height;
  input.style.height = "0px";
  const next = Math.min(144, input.scrollHeight) + "px";
  input.style.height = previous === next ? previous : next;
}

function InlineComposer({ paint, actions, selector }: PanelProps & { selector?: ReturnType<typeof RuntimeSelector> | null }) {
  const { id, phase } = paint;
  const running = phase === "running" || phase === "writing";
  const blocked = phase === "conflict" || paint.current !== undefined;
  const queue = actions.queue(id, paint.queue);
  const area = useRef<HTMLTextAreaElement>(null);
  const follow = useRef<HTMLButtonElement>(null);
  const composing = useRef(false);
  const session = actions.session(id);
  const editing = session?.editingDraft;
  const [steering, setSteering] = useState(false);
  const [followOpen, setFollowOpen] = useState(false);
  const [, refresh] = useState(0);
  // The session owns unsent text. A pending queue edit must never replace that draft.
  const value = editing?.text ?? (session?.phase === "compose" ? session.prompt : session?.inputDraft ?? "");
  const [draft, setDraft] = useState(value);
  const present = editing && queue.items.some(item => item.id === editing.id);
  const text = draft.trim();
  const filled = !!text;
  const canSend = !blocked && !steering && filled && (!editing || !!present);
  const canSteer = running && canSend && paint.supportsSteer && actions.canSteerLive(id, text);
  const steerLabel = paint.agent === "claude" ? "停止并发送" : "补充";
  const sendLabel = running || queue.items.length ? "排队发送" : "发送";
  const placeholder = blocked ? "请先确认正文修改" : running || queue.items.length ? "继续回复…"
    : phase === "compose" ? "询问 " + AGENT_LABELS[paint.selectedAgent] + "…" : "继续回复…";
  useLayoutEffect(() => {
    const input = area.current;
    if (!input || composing.current) return;
    if (draft !== value) setDraft(value);
    if (input.value !== value) input.value = value;
    growInlineInput(input);
  }, [value, editing?.id, phase]);
  useLayoutEffect(() => { if (!filled) setFollowOpen(false); }, [filled]);
  const setEditing = (next?: InlineSession["editingDraft"]) => {
    if (!session) return;
    if (next?.id !== session.editingDraft?.id) area.current?.focus();
    session.editingDraft = next;
    refresh(n => n + 1);
  };
  const submit = async (immediate = false) => {
    const content = area.current!.value.trim();
    if (!content) return;
    try {
      if (editing) {
        if (!present) return;
        queue.edit(editing.id, content);
        setEditing();
      } else if (!blocked && !steering) {
        if (immediate) {
          if (!(phase === "running" && actions.canSteerLive(id, content))) {
            actions.report(new Error("当前无法补充，请按回车加入队列。"));
            return;
          }
          setSteering(true);
          try { await actions.steer(id, content); }
          finally { setSteering(false); }
        } else await actions.send(id, content);
        if (area.current) {
          const sessionNow = actions.session(id);
          const next = sessionNow?.phase === "compose" ? sessionNow.prompt : sessionNow?.inputDraft ?? "";
          area.current.value = next;
          setDraft(next);
          growInlineInput(area.current);
        }
      }
    } catch (error) { actions.report(error); }
  };
  const promote = (key: string) => {
    const action = queue.action(key);
    if (!blocked && !editing && !steering && action && action !== "busy")
      void queue.promote(key).catch(actions.report);
  };
  const recall = () => {
    const last = actions.session(id)?.messages.slice().reverse().find(item => item.role === "user")?.text;
    const input = area.current;
    if (!last || !input || input.value || editing) return;
    input.value = last;
    setDraft(last);
    actions.updatePrompt(id, last);
    growInlineInput(input);
    input.setSelectionRange(last.length, last.length);
  };
  const keydown = (event: KeyboardEvent) => {
    if (isIme(event) || composing.current) return;
    const input = area.current!;
    const modifier = event.metaKey || event.ctrlKey;
    if (editing && event.key === "Escape") setEditing();
    else if (event.key === "Escape" && phase === "compose" && !input.value.trim()) {
      const view = EditorView.findFromDOM(input);
      actions.cancelCompose(id);
      if (view) restoreEditorFocus(view);
    } else if (!editing && event.key === "ArrowUp" && !event.altKey && !event.shiftKey && !modifier &&
        !input.value && !input.selectionStart && !input.selectionEnd) {
      recall();
    } else if (!editing && event.key === "ArrowUp" && event.altKey && !input.selectionStart && !input.selectionEnd) {
      const last = queue.items.at(-1);
      if (!last || last.correction || queue.action(last.id) === "busy") return;
      setEditing({ id: last.id, text: last.text });
    } else if (event.key === "Enter") {
      const first = queue.items[0];
      if (!editing && first && modifier && (event.shiftKey || !input.value.trim()))
        promote(first.id);
      else if (event.shiftKey) return;
      else if (editing) void submit();
      else if (modifier && running) void submit(true);
      else void submit();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };
  return h(Fragment, null,
    queue.items.length > 0 && h("div", { class: "miao-inline-queue" }, h(Queued, {
      queue, editing: !!editing || steering, onPromote: row => promote(row.id),
      onEdit: row => setEditing({ id: row.id, text: row.text })
    })),
    h("div", { class: "miao-composer miao-inline-body" },
      h("textarea", {
        ref: area, class: "miao-inline-input miao-composer-input", rows: 1, value: draft, readOnly: blocked,
        placeholder, "aria-label": editing ? "编辑待发送消息，回车更新，Esc 取消" : "行内 AI 输入",
        onKeyDown: keydown,
        onCompositionStart: () => { composing.current = true; },
        onCompositionEnd: () => {
          composing.current = false;
          const next = area.current!.value;
          setDraft(next);
          if (editing) setEditing({ ...editing, text: next });
          else actions.updatePrompt(id, next);
          growInlineInput(area.current!);
        },
        onInput: () => {
          if (composing.current) return;
          const next = area.current!.value;
          setDraft(next);
          if (editing) {
            if (session) session.editingDraft = { ...editing, text: next };
          } else actions.updatePrompt(id, next);
          growInlineInput(area.current!);
        }
      }),
      editing ? h("div", { class: "miao-composer-tools miao-inline-actions" },
        h("div", { class: "miao-composer-leading" },
          h("small", null, present ? "编辑待发送消息" : "消息已离开队列")),
        h("button", { type: "button", class: "miao-text-button miao-inline-edit-cancel", onClick: () => setEditing() }, "取消"),
        h("button", { type: "button", class: "miao-text-button miao-inline-edit-save",
          disabled: !present || !text, onClick: () => void submit() }, "更新 ↵"),
        running && h("button", { type: "button", class: "miao-stop miao-inline-stop", title: "停止", "aria-label": "停止",
          onClick: () => actions.stop(id) }, h(Icon, { name: "square", size: 15 })))
      : h("div", { class: "miao-composer-tools miao-inline-actions" },
        h("div", { class: "miao-composer-leading" }),
        selector && h("div", { class: "miao-inline-runtime-host" }, selector),
        running && filled && h("button", { type: "button", class: "miao-inline-send miao-send",
          title: "排队发送", "aria-label": "排队发送", disabled: !canSend,
          onClick: () => void submit() }, h(Icon, { name: "send", size: 15 })),
        running && filled && h("button", { ref: follow, type: "button", class: "miao-icon-button miao-follow-toggle",
          "aria-label": "发送方式", title: "发送方式", "aria-haspopup": "menu", "aria-expanded": followOpen,
          onClick: () => setFollowOpen(open => !open) }, h(Icon, { name: "down", size: 14 })),
        followOpen && h(Popover, { anchor: follow, close: () => setFollowOpen(false), label: "发送方式", width: 168,
          children: [
            h(MenuItem, { text: "排队发送", hint: "↵", title: "排队发送", onClick: () => { setFollowOpen(false); void submit(); } }),
            paint.supportsSteer && h(MenuItem, { text: steerLabel, hint: "⌘↵", title: steerLabel, disabled: !canSteer,
              onClick: () => { setFollowOpen(false); void submit(true); } })
          ] }),
        running && h("button", { type: "button", class: "miao-stop miao-inline-stop", title: "停止", "aria-label": "停止",
          onClick: () => actions.stop(id) }, h(Icon, { name: "square", size: 15 })),
        !running && h("button", { type: "button", class: "miao-inline-send miao-send",
          title: sendLabel, "aria-label": sendLabel, disabled: blocked || !filled || steering,
          onClick: () => void submit() }, h(Icon, { name: "send", size: 15 })))));
}

function InlinePanel({ paint, actions }: PanelProps) {
  const { id, phase } = paint;
  const running = phase === "running" || phase === "writing";
  const conflict = phase === "conflict" || paint.current !== undefined;
  const closeTitle = conflict ? "请先确认正文修改"
    : paint.queue.length ? "关闭并清除待发送消息" : "关闭";
  const retry = (phase === "stopped" || phase === "error") && !paint.queue.length && paint.current === undefined && paint.prompt;
  const history = useMemo(() => paint.historyEnd > 0 && h(History, { paint, actions }), [id, paint.historyEnd]);
  const selector = useMemo(() => {
    const runtime = actions.runtimeFork(id);
    return runtime && h(RuntimeSelector, { runtime });
  }, [id, paint.selectedAgent, paint.model, paint.thinking]);
  const progress = useRef<HTMLDivElement>(null);
  const elapsed = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!progress.current) return;
    syncInlineProgress(progress.current, { ...paint, segments: actions.session(id)?.segments, hasDraft: paint.current !== undefined }, {
      toolbarElapsed: elapsed.current, setExpanded: expanded => actions.setExpanded(id, expanded), report: actions.report
    });
  }, [paint]);
  useLayoutEffect(() => {
    const host = progress.current;
    return () => destroyInlineProgress(host);
  }, [phase === "compose"]);
  return h(Fragment, null,
    h("div", { class: "miao-inline-bar miao-slash-toolbar" },
      running ? h(Fragment, null,
        h("span", { class: "miao-inline-agent" }, AGENT_LABELS[paint.agent]),
        h("span", { class: "miao-inline-clock" },
          phase === "writing" ? "写入中" : paint.waiting ? "仍在等待响应" : paint.retrying ? "重试中" : "生成中", " · ", h("span", { ref: elapsed, class: "miao-elapsed" })),
        h("button", { type: "button", class: "miao-inline-progress-toggle", "aria-expanded": paint.expanded,
          onClick: () => actions.setExpanded(id, !paint.expanded) }, paint.expanded ? "收起过程" : "查看过程"))
      : h(Fragment, null,
        conflict && h("span", { class: "miao-inline-agent" }, AGENT_LABELS[paint.agent]),
        h("button", { type: "button", class: "miao-inline-cancel", title: closeTitle,
          "aria-label": closeTitle, disabled: conflict, onClick: () => phase === "compose" ? actions.cancelCompose(id) : actions.dismiss(id) },
        h(Icon, { name: "close", size: 16 })))),
    history,
    phase !== "compose" && h("div", { class: "miao-inline-asked", hidden: running && !paint.expanded }, paint.asked),
    phase !== "compose" && h("div", { ref: progress, class: "miao-inline-progress miao-work" }),
    phase === "conflict" && h(Conflict, { paint, actions }),
    (paint.undoable || !!retry) && h("div", { class: "miao-inline-receipt" },
      paint.undoable && h("button", { type: "button", class: "miao-text-button miao-inline-undo",
        onClick: () => void Promise.resolve(actions.undo(id)).catch(actions.report) }, "撤销修改"),
      retry && h("button", { type: "button", class: "miao-text-button miao-inline-retry",
        onClick: () => void actions.send(id, paint.prompt).catch(actions.report) }, "重试")),
    h(InlineComposer, { paint, actions, selector }));
}

class InlineBlock extends WidgetType {
  constructor(
    private readonly paint: InlinePaint,
    private readonly actions: InlineActions
  ) { super(); }

  override eq(other: InlineBlock): boolean {
    const a = this.paint, b = other.paint;
    if (a.id !== b.id) return false;
    // CodeMirror skips updateDOM when eq() is true. Compare the paint fingerprint so
    // live segment/text changes still call updateDOM; updateDOM keeps inputs/IME mounted.
    return a.phase === b.phase && a.prompt === b.prompt && a.asked === b.asked &&
      a.historyEnd === b.historyEnd && a.durationMs === b.durationMs && a.undoable === b.undoable && a.liveText === b.liveText &&
      a.expanded === b.expanded && a.error === b.error && a.agent === b.agent &&
      a.selectedAgent === b.selectedAgent && a.supportsSteer === b.supportsSteer && a.model === b.model && a.thinking === b.thinking &&
      a.waiting === b.waiting && a.retrying === b.retrying && a.turnStartedAt === b.turnStartedAt &&
      a.segmentSig === b.segmentSig && a.editSig === b.editSig && a.current === b.current && a.proposed === b.proposed &&
      sameQueue(a.queue, b.queue);
  }

  override toDOM(): HTMLElement {
    const root = document.createElement("div");
    root.contentEditable = "false";
    this.render(root);
    return root;
  }

  override updateDOM(dom: HTMLElement, view: EditorView): boolean {
    if (dom.dataset.miaoInline !== this.paint.id) return false;
    // Progress panes lock min-height while running; only compensate real outer growth
    // (first expand / ratchet-up). Avoid scroll fights on every stream patch.
    const beforeH = dom.offsetHeight;
    const scrollBefore = view.scrollDOM.scrollTop;
    let caretBefore: number | null = null;
    try { caretBefore = view.coordsAtPos(view.state.selection.main.head)?.top ?? null; } catch { /* ignore */ }
    this.render(dom);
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
    render(null, dom);
  }

  override ignoreEvent(event: Event): boolean {
    const target = event.target;
    if (!(target instanceof Element)) return false;
    if (target.closest("textarea, input, button, details, summary, .miao-menu-host, .miao-runtime-selector")) return true;
    return false;
  }

  private render(root: HTMLElement): void {
    const paint = this.paint;
    root.className = "miao-inline-block phase-" + paint.phase;
    root.dataset.miaoAuthor = paint.phase === "compose" ? paint.selectedAgent : paint.agent;
    root.setAttribute("data-miao-inline", paint.id);

    render(h(InlinePanel, { paint, actions: this.actions }), root);
    if (focusOnce.has(paint.id)) {
      requestAnimationFrame(() => {
        if (!root.isConnected || !focusOnce.has(paint.id)) return;
        focusOnce.delete(paint.id);
        const input = root.querySelector("textarea");
        if (!input || document.activeElement === input) return;
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      });
    }
  }
}

function actionsFor(bridge: InlineBridge): InlineActions {
  return {
    stop: id => bridge.inline.stop(id),
    setExpanded: (id, expanded) => bridge.inline.setExpanded(id, expanded),
    resolve: (id, action, displayedCurrent) => bridge.inline.resolveConflict(id, action, displayedCurrent),
    cancelCompose: id => bridge.inline.cancelCompose(id),
    dismiss: id => bridge.inline.dismiss(id),
    session: id => bridge.inline.sessions.get(id),
    undo: id => bridge.inline.undo(id),
    send: (id, text) => bridge.inline.send(id, text, undefined, true),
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
          widget: new InlineBlock(paint, actions),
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
    const root = Array.from(document.querySelectorAll<HTMLElement>("[data-miao-inline]"))
      .find(block => block.dataset.miaoInline === id);
    const area = root?.querySelector("textarea");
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
        const paints = path ? paintsFor(bridge, path) : [];
        if (paints.length || view.state.field(inlineField).size) view.dispatch({ effects: syncInline.of(paints) });
      };
      const schedule = () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (view.dom.isConnected) paint();
        }, 48);
      };
      let mapping = false;
      const off = bridge.inline.subscribe(() => { if (!mapping) schedule(); });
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
          // The StateField already maps each block widget. Repaint only when
          // the change touches its anchor and CM may have removed the widget.
          mapping = !sessions.some(session => !session.quiet && update.changes.touchesRange(session.range.from));
          try { bridge.inline.mapNote(path, changes.reverse(), update.state.doc); }
          finally { mapping = false; }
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
