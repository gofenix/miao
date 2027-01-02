import { tr } from "../i18n";
import { Attachments } from "../ui/attachments";
import { Facet, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import { Fragment, h, render } from "preact";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { QueueAttachButton, Queued, QueueMedia, useQueueMedia, type ComposerQueue } from "../ui/queued";
import { MenuItem, Popover } from "../ui/popover";
import type { InlineAgent, InlineFollowUp, InlinePhase, InlineSession } from "../core/inlineAgent";
import type { QueuedAction } from "../core/queuedTurn";
import { supportsSteer } from "../runtime/chatRuntimeBind";
import { resumableNativeSession } from "../core/nativeSession";
import { AGENT_LABELS, mentionedAnyAgent, type RuntimeSelection } from "../runtime/runtimeSelection";
import { CONTEXT_FILE_ACCEPT, isDocumentFile, readDocuments, splitFiles } from "../ui/documentContext";
import { detectMention, useContextMentions, mentionToken, NoteMentionOption, type ContextMention } from "../ui/noteMention";
import { useVoiceHelp, useVoiceInput, VoiceButton } from "../ui/voiceInput";
import { agentStatus, waitingForResponse, type LiveChatSegment } from "../core/types";
import { Draft, Icon, type UIActions, useObservable } from "../ui/shared";
import { AgentIcon } from "../ui/agentIcon";
import { useQuote } from "../ui/quote";
import { codeTokens, HistoryCursor, isLongPaste, pasteCount, pastePreview, quoteMarkdown, refoldText, unfoldText, type FoldedText } from "../ui/quoteDraft";
import { textareaAtEdge } from "../ui/quoteEditor";
import type { Attachment } from "../core/types";
import { RuntimeSelector } from "../ui/runtimeSelector";
import { copyText, destroyInlineProgress, processLength, replyProse, statusLabel, syncInlineProgress } from "./inlineProgress";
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
  nativeStatus?: string;
  retrying?: boolean;
  turnStartedAt?: number;
  agent: InlineSession["runtime"]["agent"];
  selectedAgent: InlineSession["runtime"]["agent"];
  supportsSteer: boolean;
  model: string;
  thinking: string;
  from: number;
  to: number;
  holds: boolean;
  queue: (InlineFollowUp & { action: QueuedAction })[];
  segmentSig: string;
  editSig: string;
  hasDraft: boolean;
  /** Quiet session kept at the original location so the user can reopen. */
  resume?: boolean;
};

type InlineActions = {
  ui?: UIActions;
  runtime?: RuntimeSelection;
  stop: (id: string) => void;
  setExpanded: (id: string, value: boolean) => void;
  cancelCompose: (id: string) => void;
  dismiss: (id: string) => void;
  resume: (id: string) => void;
  canResumeQueue: (id: string) => boolean;
  resumeQueue: (id: string) => void;
  session: (id: string) => InlineSession | undefined;
  undo: (id: string) => void | Promise<void>;
  send: (id: string, text: string, files?: Attachment[]) => Promise<void>;
  steer: (id: string, text: string) => Promise<void>;
  queue: (id: string, items: InlineFollowUp[]) => ComposerQueue;
  updatePrompt: (id: string, text: string) => void;
  report: (error: unknown) => void;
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
    nativeStatus: reply?.[agentStatus],
    retrying: session.retrying,
    turnStartedAt: session.turnStartedAt,
    agent: session.runningRuntime?.agent ?? reply?.agent ?? session.runtime.agent,
    selectedAgent: session.runtime.agent,
    supportsSteer: !!session.runningRuntime && supportsSteer(session.runningRuntime.agent, resumableNativeSession(session, session.runningRuntime.agent)),
    model: session.runtime.model,
    thinking: session.runtime.thinking,
    from: session.range.from,
    to: session.range.to,
    holds: inline.holdsDraft(session.id),
    queue: inline.queueOf(session.id).map(item => ({ ...item, action: inline.queuedAction(session.id, item) })),
    segmentSig: segmentSignature(session.segments),
    editSig: edit
      ? [edit.status, edit.reverted ? "1" : "0", edit.addedLines, edit.removedLines, edit.diffLines.length].join("/")
      : "",
    hasDraft: !!session.draft,
    resume: inline.resumeHint(session)
  };
}

function isIme(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function sameQueue(a: InlinePaint["queue"], b: InlinePaint["queue"]): boolean {
  return a.length === b.length && a.every((item, i) => item.id === b[i]?.id && item.text === b[i]?.text &&
    item.action === b[i]?.action && item.correction === b[i]?.correction && item.runtime.agent === b[i]?.runtime.agent &&
    item.attachments === b[i]?.attachments);
}

type PanelProps = { paint: InlinePaint; actions: InlineActions };

const macMod = typeof process !== "undefined" && process.platform === "darwin";
const steerHint = macMod ? "⌘↵" : "Ctrl+↵";

function copyMessage(text: string, report: InlineActions["report"]) {
  return text && h(CopyFlash, { text, report });
}

function CopyFlash({ text, report }: { text: string; report: InlineActions["report"] }) {
  const [copied, setCopied] = useState(false);
  return h("button", { type: "button", class: "miao-text-button miao-inline-copy",
    title: copied ? tr("已复制", "Copied") : tr("复制消息", "Copy message"), "aria-label": copied ? tr("已复制", "Copied") : tr("复制消息", "Copy message"),
    onClick: () => {
      void copyText(text, report).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      });
    } }, h(Icon, { name: copied ? "check" : "copy", size: 14 }));
}

function History({ paint, actions }: PanelProps) {
  const [loaded, setLoaded] = useState(false);
  const entries = useMemo(() => {
    if (!loaded) return null;
    return actions.session(paint.id)?.messages.slice(0, paint.historyEnd).map(item => {
      const text = item.role === "user" ? item.text : replyProse(item.segments, item.text);
      return (!!text.trim() || !!item.attachments?.length) && h("div", { class: "miao-inline-history-entry", key: item.id },
        h("strong", null, item.role === "user" ? tr("我", "Me") : item.agent ? AGENT_LABELS[item.agent] : "AI"),
        text && h("div", null, text), item.attachments?.length ? h(Attachments, { files: item.attachments, preview: actions.ui?.preview }) : null, copyMessage(item.text, actions.report));
    });
  }, [loaded, paint.id, paint.historyEnd]);
  return h("details", { class: "miao-inline-history", onToggle: event => {
    if ((event.currentTarget as HTMLDetailsElement).open) setLoaded(true);
  } }, h("summary", null, tr("之前的对话", "Previous conversation")), loaded && h("div", { class: "miao-inline-history-content", tabIndex: -1 }, entries));
}

function growInlineInput(input: HTMLTextAreaElement) {
  if (!input.value) {
    if (input.style.height) input.style.removeProperty("height");
    return;
  }
  if (input.closest(".miao-inline-block") && globalThis.CSS?.supports?.("field-sizing", "content")) {
    if (input.style.height) input.style.removeProperty("height");
    return;
  }
  const previous = input.style.height;
  const reset = "0px";
  input.style.height = reset;
  const next = Math.min(144, input.scrollHeight) + "px";
  input.style.height = previous === next ? previous : next;
}

// CM can unmount an offscreen widget while a paste is still being saved.
const mediaDrafts = new WeakMap<InlineSession, Draft>();
const queueEdits = new WeakMap<InlineSession, QueueMedia>();
function dropQueueEdit(session: InlineSession) {
  queueEdits.get(session)?.discard();
  queueEdits.delete(session);
}
function mediaFor(session?: InlineSession, ui?: UIActions) {
  if (!session || !ui) return new Draft();
  const previous = mediaDrafts.get(session);
  if (previous) return previous;
  const draft = new Draft();
  mediaDrafts.set(session, draft);
  session.media = {
    hasInput: () => !!(draft.pending || draft.attachments.length),
    take: files => { if (files === draft.attachments) draft.clear(); },
    release: files => {
      for (const file of files ?? []) void ui.remove(file.path).catch(ui.report);
    },
    dispose: () => { dropQueueEdit(session); mediaDrafts.delete(session); draft.dispose(ui); }
  };
  return draft;
}

// Folded pastes stay out of the textarea while the session keeps the full text.
const inlineFolds = new WeakMap<InlineSession, FoldedText>();
type InlineRecall = { cursor: HistoryCursor<string, FoldedText & { caret: number }>; shown: string };
const inlineHistory = new WeakMap<InlineSession, InlineRecall>();
let foldSeq = 0;

function InlineCode({ text }: { text: string }) {
  const tokens = useMemo(() => codeTokens(text), [text]);
  if (!tokens.length) return null;
  const nodes: import("preact").ComponentChildren[] = [];
  let at = 0;
  for (const token of tokens) {
    if (token.from > at) nodes.push(text.slice(at, token.from));
    nodes.push(h("span", { class: "miao-input-code is-" + token.kind }, text.slice(token.from, token.to)));
    at = token.to;
  }
  nodes.push(text.slice(at) + "\u200b");
  return h("div", { class: "miao-inline-code", "aria-hidden": "true", style: { display: "none" } }, nodes);
}

function InlineComposer({ paint, actions, selector, area }: PanelProps & { area: import("preact").RefObject<HTMLTextAreaElement>; selector?: ReturnType<typeof RuntimeSelector> | null }) {
  const { id, phase } = paint;
  const running = phase === "running" || phase === "writing";
  const queue = actions.queue(id, paint.queue);
  const picker = useRef<HTMLInputElement>(null);
  const follow = useRef<HTMLButtonElement>(null);
  const composing = useRef(false);
  const session = actions.session(id);
  const editing = session?.editingDraft;
  const [steering, setSteering] = useState(false);
  const [followOpen, setFollowOpen] = useState(false);
  const [, refresh] = useState(0);
  // The session owns unsent text. A pending queue edit must never replace that draft.
  const full = editing?.text ?? (session?.phase === "compose" ? session.prompt : session?.inputDraft ?? "");
  let folded = !editing && session ? inlineFolds.get(session) : undefined;
  if (folded && session && unfoldText(folded) !== full) { inlineFolds.delete(session); folded = undefined; }
  const value = folded?.visible ?? full;
  const [draft, setDraft] = useState(value);
  const folds = folded?.folds ?? [];
  const fullText = () => {
    const visible = area.current?.value ?? draft;
    const state = !editing && session ? inlineFolds.get(session) : undefined;
    return state ? unfoldText(state.visible === visible ? state : refoldText(state, visible)) : visible;
  };
  const recall = useMemo<InlineRecall>(() => {
    const found = session && inlineHistory.get(session);
    if (found) return found;
    const next: InlineRecall = { cursor: new HistoryCursor(), shown: "" };
    if (session) inlineHistory.set(session, next);
    return next;
  }, [session]);
  const present = editing && queue.items.some(item => item.id === editing.id);
  const text = (folded ? full : draft).trim();
  const codeOnly = useMemo(() => /^ {0,3}(`{3,}|~{3,})/.test(draft) && (codeTokens(draft).at(-1)?.to ?? -1) >= draft.trimEnd().length, [draft]);
  const ui = actions.ui;
  const media = useMemo(() => mediaFor(session, ui), [session, ui]);
  useObservable(media);
  const staged = session && queueEdits.get(session);
  const queueMedia = useQueueMedia(editing && staged?.id === editing.id ? staged : undefined);
  useLayoutEffect(() => { if (session && staged && !present) dropQueueEdit(session); }, [session, staged, present]);
  const files = editing ? queueMedia?.files ?? queue.items.find(row => row.id === editing.id)?.attachments ?? [] : media.attachments;
  const add = (list?: FileList | null, event?: Event) => {
    if (!ui || (editing && !(present && queueMedia))) return;
    const { images, documents } = splitFiles(list);
    const docs = editing || !session ? [] : event?.type === "paste" ? documents.filter(isDocumentFile) : documents;
    if (!images.length && !docs.length) return;
    event?.preventDefault();
    event?.stopPropagation();
    if (editing) { void queueMedia?.attach(images); return; }
    if (images.length) void media.attach(images, ui);
    if (docs.length && session) void media.loadPastes(
      () => readDocuments(docs, inlineFolds.get(session)?.folds.map(fold => fold.text) ?? [], actions.report),
      blocks => {
        const now = actions.session(id);
        if (!now || now.editingDraft) return;
        recall.cursor.reset();
        const stored = now.phase === "compose" ? now.prompt : now.inputDraft ?? "";
        const previous = inlineFolds.get(now);
        const state = previous && unfoldText(previous) === stored ? previous : { visible: stored, folds: [] };
        const input = area.current?.isConnected ? area.current : null;
        const at = Math.min(input ? input.selectionEnd : state.visible.length, state.visible.length);
        const index = state.folds.findIndex(item => item.at > at);
        const next = [...state.folds];
        next.splice(index < 0 ? next.length : index, 0, ...blocks.map(text => ({ id: "paste-" + ++foldSeq, at, text })));
        const result = { visible: state.visible, folds: next };
        if (input) show(result, at);
        else { inlineFolds.set(now, result); actions.updatePrompt(id, unfoldText(result)); }
      });
  };
  const [menu, setMenu] = useState<{ from: number; query: string }>();
  const [highlighted, setHighlighted] = useState(0);
  const agents = actions.runtime?.agents ?? [];
  const visibleSource = menu && ui?.notes ? draft.slice(0, menu.from) + draft.slice(menu.from + 1 + menu.query.length) : draft;
  const mentionSource = folded ? (visibleSource === draft ? full : unfoldText(refoldText(folded, visibleSource))) : visibleSource;
  const target = useMemo(() => !editing && mentionedAnyAgent(mentionSource), [editing, mentionSource]);
  const matches = useContextMentions(agents, menu, ui?.notes);
  const voiceHelp = useVoiceHelp([id, session, phase, full, draft, media.attachments, media.pending, editing?.id, steering,
    paint.selectedAgent, paint.model, paint.thinking]);
  const voiceAt = useRef({ from: 0, to: 0, text: "" });
  const pendingVoice = useRef<{ text: string; edit?: string }>();
  const voiceWait = useRef<(() => void)[]>([]);
  const flushVoiceWait = () => {
    if (composing.current || pendingVoice.current) return;
    const waiting = voiceWait.current;
    voiceWait.current = [];
    for (const resume of waiting) resume();
  };
  const changed = () => {
    if (composing.current) return;
    voiceHelp.hide();
    const input = area.current!;
    setDraft(input.value);
    if (editing) {
      if (session) session.editingDraft = { ...editing, text: input.value };
    } else {
      recall.cursor.reset();
      const state = session && inlineFolds.get(session);
      if (session && state) {
        const next = refoldText(state, input.value);
        inlineFolds.set(session, next);
        actions.updatePrompt(id, unfoldText(next));
      } else actions.updatePrompt(id, input.value);
      const start = input.selectionStart;
      setMenu(detectMention(input.value.slice(0, start), start, !!ui?.notes, true));
      setHighlighted(0);
    }
    growInlineInput(input);
  };
  const insert = (item: ContextMention) => {
    const input = area.current;
    if (!menu || !input) return;
    input.setRangeText(mentionToken(item), menu.from, input.selectionEnd, "end");
    changed();
    input.focus({ preventScroll: true });
  };
  const filled = !!text || !!files.length;
  const steerLabel = paint.agent === "claude" ? tr("停止并发送", "Stop and send") : tr("补充", "Steer");
  const sendLabel = running || (!paint.hasDraft && queue.items.length) ? tr("排队发送", "Add to queue") : tr("发送", "Send");
  const placeholder = running || queue.items.length ? tr("接着说，或补充一句…", "Continue or add a detail…")
    : phase === "compose" ? tr(`和 ${AGENT_LABELS[paint.selectedAgent]} 一起写点什么…`, `Write with ${AGENT_LABELS[paint.selectedAgent]}…`) : tr("接着说，或补充一句…", "Continue or add a detail…");
  useLayoutEffect(() => {
    const input = area.current;
    if (!input || composing.current) return;
    if (draft !== value) setDraft(value);
    if (input.value !== value) input.value = value;
    growInlineInput(input);
  }, [value, editing?.id, phase]);
  const setEditing = (next?: InlineSession["editingDraft"]) => {
    if (!session) return;
    if (next?.id !== session.editingDraft?.id) area.current?.focus();
    dropQueueEdit(session);
    if (next && ui && queue.editableMedia)
      queueEdits.set(session, new QueueMedia(next.id, queue.items.find(row => row.id === next.id)?.attachments, ui));
    session.editingDraft = next;
    refresh(n => n + 1);
  };
  const show = (state: FoldedText, caret: number) => {
    const input = area.current;
    if (!input) return;
    if (session) {
      if (state.folds.length) inlineFolds.set(session, state);
      else inlineFolds.delete(session);
    }
    input.value = state.visible;
    setDraft(state.visible);
    refresh(n => n + 1);
    actions.updatePrompt(id, unfoldText(state));
    growInlineInput(input);
    input.setSelectionRange(caret, caret);
  };
  const submit = async (immediate = false) => {
    voiceHelp.hide();
    const content = fullText().trim();
    if (!editing) recall.cursor.reset();
    if ((!content && !files.length) || media.pending || (!editing && files !== media.attachments)) return;
    setMenu(undefined);
    try {
      if (editing) {
        if (!present || queueMedia?.pending) return;
        if (queueMedia) { queue.edit(editing.id, content, queueMedia.files); queueMedia.commit(); }
        else queue.edit(editing.id, content);
        setEditing();
      } else if (!steering) {
        if (immediate) {
          if (files.length || !(phase === "running" && actions.canSteerLive(id, content))) {
            actions.report(new Error(tr("当前无法补充，请按回车加入队列。", "Can’t steer right now. Press Enter to queue your message.")));
            return;
          }
          setSteering(true);
          try { await actions.steer(id, content); }
          finally { setSteering(false); }
        } else {
          await actions.send(id, content, files.length ? files : undefined);
        }
        if (area.current) {
          const sessionNow = actions.session(id);
          const kept = sessionNow?.phase === "compose" ? sessionNow.prompt : sessionNow?.inputDraft ?? "";
          const state = sessionNow && inlineFolds.get(sessionNow);
          const next = state && unfoldText(state) === kept ? state.visible : kept;
          if (state && sessionNow && next === kept && state.visible !== kept) inlineFolds.delete(sessionNow);
          area.current.value = next;
          setDraft(next);
          growInlineInput(area.current);
        }
      }
    } catch (error) { actions.report(error); }
  };
  const promote = (key: string) => {
    const action = queue.action(key);
    if (!editing && !steering && action && action !== "busy")
      void queue.promote(key).catch(actions.report);
  };
  const browse = (input: HTMLTextAreaElement, up: boolean): boolean => {
    const { cursor } = recall;
    const current = fullText();
    if (cursor.active && (current !== recall.shown || files.length || media.pending)) cursor.reset();
    // Inline has no recoverable-draft list, so recall only starts from an empty input.
    if (!cursor.active && (!up || current || files.length || media.pending || steering)) return false;
    const caret = input.selectionStart;
    const repeat = cursor.active && caret === cursor.anchor && caret === input.selectionEnd;
    if (!repeat && !textareaAtEdge(input, up)) { cursor.anchor = -1; return false; }
    const step = cursor.step(up,
      () => (actions.session(id)?.messages ?? []).filter(item => item.role === "user" && item.text.trim()).map(item => item.text),
      () => ({ visible: input.value, folds: (session && inlineFolds.get(session)?.folds) ?? [], caret }));
    if (!step) return false;
    if (step === "stay") return true;
    setMenu(undefined);
    if ("restore" in step) show(step.restore, step.restore.caret);
    else {
      recall.shown = step.entry;
      show({ visible: step.entry, folds: [] }, step.entry.length);
      cursor.anchor = step.entry.length;
    }
    return true;
  };
  const paste = (event: ClipboardEvent) => {
    add(event.clipboardData?.files, event);
    const input = area.current;
    if (event.defaultPrevented || editing || !input || !session) return;
    const pasted = event.clipboardData?.getData?.("text/plain")?.replace(/\r\n?/g, "\n");
    if (!pasted || !isLongPaste(pasted)) return;
    event.preventDefault();
    recall.cursor.reset();
    const from = input.selectionStart, to = input.selectionEnd;
    const state = refoldText(inlineFolds.get(session) ?? { visible: input.value, folds: [] }, input.value.slice(0, from) + input.value.slice(to));
    const fold = { id: "paste-" + ++foldSeq, at: from, text: pasted };
    const index = state.folds.findIndex(item => item.at > from);
    state.folds.splice(index < 0 ? state.folds.length : index, 0, fold);
    show(state, from);
  };
  const changeFold = (foldId: string, expand: boolean) => {
    const state = session && inlineFolds.get(session);
    const fold = state?.folds.find(item => item.id === foldId);
    if (!state || !fold) return;
    recall.cursor.reset();
    const rest = state.folds.filter(item => item !== fold);
    if (!expand) show({ visible: state.visible, folds: rest }, fold.at);
    else show({
      visible: state.visible.slice(0, fold.at) + fold.text + state.visible.slice(fold.at),
      folds: rest.map(item => state.folds.indexOf(item) > state.folds.indexOf(fold) ? { ...item, at: item.at + fold.text.length } : item)
    }, fold.at + fold.text.length);
    area.current?.focus({ preventScroll: true });
  };
  const keydown = (event: KeyboardEvent) => {
    if (isIme(event) || composing.current) return;
    const input = area.current!;
    const modifier = event.metaKey || event.ctrlKey;
    if (matches.length && ["ArrowUp", "ArrowDown", "Escape", "Enter", "Tab"].includes(event.key) && !event.shiftKey && !modifier) {
      if (event.key === "Escape") setMenu(undefined);
      else if (event.key === "ArrowUp" || event.key === "ArrowDown")
        setHighlighted((highlighted + (event.key === "ArrowUp" ? -1 : 1) + matches.length) % matches.length);
      else insert(matches[highlighted] ?? matches[0]!);
    } else if (editing && event.key === "Escape") setEditing();
    else if (event.key === "Escape" && !editing && !media.pending && (phase === "running" || phase === "writing") && !fullText().trim() && !files.length) {
      const view = EditorView.findFromDOM(input);
      if (view) restoreEditorFocus(view);
    } else if (event.key === "Escape" && !editing && !media.pending && phase !== "running" && phase !== "writing") {
      const view = EditorView.findFromDOM(input);
      if (phase === "compose") actions.cancelCompose(id);
      else actions.dismiss(id);
      if (view) restoreEditorFocus(view);
    } else if (!editing && (event.key === "ArrowUp" || event.key === "ArrowDown") && !event.altKey && !event.shiftKey && !modifier &&
        browse(input, event.key === "ArrowUp")) {
      // browse handled the key
    } else if (!editing && event.key === "ArrowUp" && event.altKey && !input.selectionStart && !input.selectionEnd) {
      const last = queue.items.at(-1);
      if (!last || last.correction || queue.action(last.id) === "busy") return;
      setEditing({ id: last.id, text: last.text });
    } else if (event.key === "Enter") {
      const first = queue.items[0];
      if (!editing && first && modifier && (event.shiftKey || (!files.length && !media.pending && !fullText().trim())))
        promote(first.id);
      else if (event.shiftKey) return;
      else if (editing) afterVoice(() => submit());
      else if (modifier && running) afterVoice(() => submit(true));
      else afterVoice(() => submit());
    } else {
      if (["ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(event.key)) recall.cursor.anchor = -1;
      if (menu && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) setMenu(undefined);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };
  const insertVoice = (text: string) => {
    const input = area.current;
    if (!input) return false;
    if (composing.current) { pendingVoice.current = { text, edit: editing?.id }; return true; }
    const same = input.value === voiceAt.current.text;
    const from = same ? voiceAt.current.from : input.selectionStart;
    const to = same ? voiceAt.current.to : input.selectionStart;
    const start = Math.max(0, Math.min(from, input.value.length));
    const end = Math.max(start, Math.min(to, input.value.length));
    input.setRangeText(text, start, end, "end");
    changed();
    const active = input.ownerDocument.activeElement;
    if (!active || active === input || active === input.ownerDocument.body || input.closest(".miao-inline-block")?.contains(active))
      input.focus({ preventScroll: true });
    flushVoiceWait();
    return true;
  };
  const speech = useVoiceInput({
    owner: editing ? id + ":edit:" + editing.id : id,
    disabled: !ui,
    help: voiceHelp.show,
    waitUntilReady: () => composing.current || pendingVoice.current
      ? new Promise<void>(resolve => { voiceWait.current.push(resolve); })
      : undefined,
    insert: insertVoice,
    focus: () => {
      const input = area.current;
      if (!input) return;
      voiceAt.current = { from: input.selectionStart, to: input.selectionEnd, text: input.value };
      input.focus({ preventScroll: true });
    }
  });
  const afterVoice = (run: () => void | Promise<void>) => {
    if (speech.preparing || speech.sendPending) return;
    if (speech.submitAfterDictation(run)) return;
    void run();
  };
  const canSend = !steering && !media.pending && !queueMedia?.pending && !speech.preparing && !speech.sendPending && (filled || speech.blocksSubmission) && (!editing || !!present);
  useLayoutEffect(() => { if (!filled && !speech.blocksSubmission) setFollowOpen(false); }, [filled, speech.blocksSubmission]);
  const canSteer = running && canSend && !files.length && paint.supportsSteer && actions.canSteerLive(id, text);
  const voice = ui && h(VoiceButton, { token: editing ? id + ":edit:" + editing.id : id, session: speech });
  useLayoutEffect(() => () => { pendingVoice.current = undefined; }, [id, editing?.id]);
  return h(Fragment, null,
    queue.items.length > 0 && h("div", { class: "miao-inline-queue" }, h(Queued, {
      preview: ui?.preview, queue, editing: !!editing || steering, onPromote: row => promote(row.id),
      onEdit: row => setEditing({ id: row.id, text: row.text })
    })),
    h("div", { class: "miao-composer miao-inline-body",
      ondragover: (event: DragEvent) => { if (ui && (!editing || (present && queueMedia)) && event.dataTransfer?.types.includes("Files")) event.preventDefault(); },
      ondrop: (event: DragEvent) => add(event.dataTransfer?.files, event) },
      !!files.length && h(Attachments, { files, size: "draft", preview: ui?.preview,
        remove: editing ? (present && queueMedia ? file => queueMedia.remove(file) : undefined) : ui ? file => media.remove(file, ui) : undefined }),
      !!matches.length && h("div", { class: "miao-mention" + (ui?.notes ? " miao-context-mention" : ""), id: id + "-mentions", role: "listbox",
        "aria-label": ui?.notes ? tr("提及 Agent 或笔记", "Mention an agent or note") : tr("提及 Agent", "Mention an agent") },
        matches.map((item, index) => "agent" in item ? h("button", { key: item.agent, type: "button", role: "option",
          id: id + "-mention-" + index, "aria-selected": index === highlighted,
          onMouseDown: (event: MouseEvent) => event.preventDefault(), onClick: () => insert(item) },
          h(AgentIcon, { agent: item.agent, size: 16 }), h("span", null, "@" + AGENT_LABELS[item.agent]))
          : h(NoteMentionOption, { key: "note:" + item.note.path, note: item.note, id: id + "-mention-" + index,
            selected: index === highlighted, onSelect: () => insert(item) }))),
      !!folds.length && h("div", { class: "miao-inline-pastes" }, folds.map(fold => h("span", {
        key: fold.id, class: "miao-quote-chip miao-paste-chip", role: "button", tabIndex: 0,
        title: tr("展开粘贴内容", "Expand pasted text"), "aria-label": tr("展开粘贴内容：", "Expand pasted text: ") + pasteCount(fold.text),
        onMouseDown: (event: MouseEvent) => event.preventDefault(),
        onClick: () => changeFold(fold.id, true),
        onKeyDown: (event: KeyboardEvent) => {
          if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault(); event.stopPropagation(); changeFold(fold.id, true);
        } },
        h("span", { class: "miao-paste-count" }, pasteCount(fold.text)),
        h("span", { class: "miao-quote-chip-label" }, pastePreview(fold.text)),
        h("button", { type: "button", class: "miao-quote-chip-remove", "aria-label": tr("删除粘贴内容", "Remove pasted text"),
          onClick: (event: MouseEvent) => { event.stopPropagation(); changeFold(fold.id, false); } }, "×")))),
      h("div", { class: "miao-inline-field" + (codeOnly ? " is-code" : "") },
      h(InlineCode, { text: draft }),
      h("textarea", {
        ref: area, class: "miao-inline-input miao-composer-input", rows: 1, value: draft,
        placeholder: folds.length ? "" : placeholder, "aria-label": editing ? tr("编辑待发送消息，回车更新，Esc 取消", "Edit queued message. Press Enter to update or Esc to cancel.") : tr("行内 AI 输入", "Inline AI prompt"),
        onKeyDown: keydown, readOnly: speech.freezesEditor,
        "aria-controls": matches.length ? id + "-mentions" : undefined,
        "aria-activedescendant": matches.length ? id + "-mention-" + highlighted : undefined,
        onPaste: paste,
        onBlur: (event: FocusEvent) => {
          setMenu(undefined);
          const next = event.relatedTarget as Node | null;
          if (next && !(event.currentTarget as HTMLElement).closest(".miao-inline-block")?.contains(next)) voiceHelp.hide();
        },
        onClick: () => { recall.cursor.anchor = -1; setMenu(undefined); },
        onScroll: (event: Event) => {
          const input = event.currentTarget as HTMLTextAreaElement;
          const mirror = input.previousElementSibling as HTMLElement | null;
          if (mirror) mirror.scrollTop = input.scrollTop;
        },
        onCompositionStart: () => { composing.current = true; voiceHelp.hide(); setMenu(undefined); area.current?.parentElement?.setAttribute("data-composing", ""); },
        onCompositionEnd: () => {
          composing.current = false;
          area.current?.parentElement?.removeAttribute("data-composing");
          changed();
          const pending = pendingVoice.current;
          pendingVoice.current = undefined;
          if (pending && pending.edit === editing?.id) insertVoice(pending.text);
          flushVoiceWait();
        },
        onInput: changed
      })),
      editing ? h("div", { class: "miao-composer-tools miao-inline-actions" },
        h("div", { class: "miao-composer-leading" },
          present && queueMedia && h(QueueAttachButton, { media: queueMedia }),
          h("small", null, present ? tr("编辑待发送消息", "Editing queued message") : tr("消息已离开队列", "Message is no longer queued"))),
        h("button", { type: "button", class: "miao-text-button miao-inline-edit-cancel", onClick: () => setEditing() }, tr("取消", "Cancel")),
        h("button", { type: "button", class: "miao-text-button miao-inline-edit-save",
          disabled: !canSend, onClick: () => afterVoice(() => submit()) }, tr("更新 ↵", "Update ↵")),
        voice,
        running && h("button", { type: "button", class: "miao-stop miao-inline-stop", title: tr("停止", "Stop"), "aria-label": tr("停止", "Stop"),
          onClick: () => actions.stop(id) }, h(Icon, { name: "square", size: 15 })))
      : h("div", { class: "miao-composer-tools miao-inline-actions" },
        h("div", { class: "miao-composer-leading" },
          ui && h("button", { type: "button", class: "miao-icon-button miao-add-image", "aria-label": tr("添加图片或文档", "Add image or document"), title: tr("添加图片或文档", "Add image or document"),
            onClick: () => picker.current?.click() }, h(Icon, { name: "image" })),
          voice,
          target && h("span", { class: "miao-recipient" }, h(AgentIcon, { agent: target, size: 14 }),
            agents.includes(target) ? tr("本条发送给 ", "Send this message to ") + AGENT_LABELS[target] : AGENT_LABELS[target] + tr(" 已停用", " is disabled"))),
        ui && h("input", { type: "file", ref: picker, multiple: true, hidden: true, accept: CONTEXT_FILE_ACCEPT,
          onChange: event => { add(event.currentTarget.files); event.currentTarget.value = ""; } }),
        selector && h("div", { class: "miao-inline-runtime-host" }, selector),
        running && canSend && h("button", { type: "button", class: "miao-inline-send miao-send",
          title: tr("排队发送", "Add to queue"), "aria-label": tr("排队发送", "Add to queue"), disabled: !canSend,
          onClick: () => afterVoice(() => submit()) }, h(Icon, { name: "send", size: 15 })),
        running && (filled || speech.blocksSubmission) && paint.supportsSteer && !files.length && h("button", { ref: follow, type: "button", class: "miao-icon-button miao-follow-toggle",
          "aria-label": tr("发送方式", "Send options"), title: tr("发送方式", "Send options"), "aria-haspopup": "menu", "aria-expanded": followOpen,
          onClick: () => setFollowOpen(open => !open) }, h(Icon, { name: "down", size: 14 })),
        followOpen && running && paint.supportsSteer && !files.length && h(Popover, { anchor: follow, close: () => setFollowOpen(false), label: tr("发送方式", "Send options"), width: 168,
          children: [
            h(MenuItem, { text: tr("排队发送", "Add to queue"), hint: "↵", title: tr("排队发送", "Add to queue"), onClick: () => { setFollowOpen(false); afterVoice(() => submit()); } }),
            paint.supportsSteer && h(MenuItem, { text: steerLabel, hint: steerHint, title: steerLabel, disabled: !canSteer,
              onClick: () => { setFollowOpen(false); afterVoice(() => submit(true)); } })
          ] }),
        running && h("button", { type: "button", class: "miao-stop miao-inline-stop", title: tr("停止", "Stop"), "aria-label": tr("停止", "Stop"),
          onClick: () => actions.stop(id) }, h(Icon, { name: "square", size: 15 })),
        !running && h("button", { type: "button", class: "miao-inline-send miao-send",
          title: sendLabel, "aria-label": sendLabel, disabled: !canSend,
          onClick: () => afterVoice(() => submit()) }, h(Icon, { name: "send", size: 15 }))),
      !!voiceHelp.text && h("small", { class: "miao-quote-hint miao-voice-help", role: "status", onClick: voiceHelp.hide }, voiceHelp.text)));
}

function InlinePanel({ paint, actions }: PanelProps) {
  const { id, phase } = paint;
  const running = phase === "running" || phase === "writing";
  const conflict = phase === "conflict" || paint.hasDraft;
  const closeTitle = paint.holds ? (conflict || paint.queue.length ? tr("收起写作", "Collapse writing panel") : tr("收起", "Collapse")) : tr("关闭", "Close");
  const area = useRef<HTMLTextAreaElement>(null);
  const quote = useQuote(text => {
    const input = area.current;
    if (!input) return;
    const at = input.selectionEnd;
    const prefix = at && input.value[at - 1] !== "\n" ? "\n" : "";
    input.setRangeText(prefix + quoteMarkdown(text) + "\n\n", at, at, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus({ preventScroll: true });
  });
  const sent = actions.session(id)?.messages[paint.historyEnd]?.attachments;
  const retry = (phase === "stopped" || phase === "error") && !paint.queue.length && !paint.hasDraft && (paint.prompt || !!sent?.length);
  const resumeQueue = actions.canResumeQueue(id);
  const history = useMemo(() => paint.historyEnd > 0 && h(History, { paint, actions }), [id, paint.historyEnd]);
  const selector = useMemo(() => {
    const runtime = actions.runtimeFork(id);
    return runtime && h(RuntimeSelector, { runtime });
  }, [id, paint.selectedAgent, paint.model, paint.thinking]);
  const segments = actions.session(id)?.segments;
  const progressLabel = running ? statusLabel({ ...paint, segments }) : "";
  const progress = useRef<HTMLDivElement>(null);
  const elapsed = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!progress.current) return;
    syncInlineProgress(progress.current, { ...paint, segments }, {
      toolbarElapsed: elapsed.current, setExpanded: expanded => actions.setExpanded(id, expanded), report: actions.report,
      ui: actions.ui, source: actions.session(id)?.notePath ?? ""
    });
  }, [paint]);
  useLayoutEffect(() => {
    const host = progress.current;
    return () => destroyInlineProgress(host);
  }, [phase === "compose"]);
  return h(Fragment, null,
    h("div", { class: "miao-inline-bar miao-slash-toolbar" },
      h("span", { class: "miao-inline-agent" }, AGENT_LABELS[phase === "compose" ? paint.selectedAgent : paint.agent]),
      running ? h(Fragment, null,
        h("span", { class: "miao-inline-clock" },
          progressLabel && h("span", { class: "miao-progress-name", title: progressLabel }, progressLabel), progressLabel && " · ",
          h("span", { key: "elapsed", ref: elapsed, class: "miao-elapsed" })),
        processLength(segments ?? []) > 0 && h("button", { type: "button", class: "miao-inline-progress-toggle", "aria-expanded": paint.expanded,
          onClick: () => actions.setExpanded(id, !paint.expanded) }, paint.expanded ? tr("收起过程", "Hide steps") : tr("查看过程", "Show steps")))
      : h("button", { type: "button", class: "miao-inline-cancel", title: closeTitle,
          "aria-label": closeTitle, onClick: () => phase === "compose" ? actions.cancelCompose(id) : actions.dismiss(id) },
        h(Icon, { name: "close", size: 16 }))),
    history,
    phase !== "compose" && h("div", { class: "miao-inline-question", hidden: running && !paint.expanded && !sent?.length },
      paint.asked && h("div", { class: "miao-inline-asked", tabIndex: -1, hidden: running && !paint.expanded }, paint.asked),
      sent?.length ? h(Attachments, { files: sent, preview: actions.ui?.preview }) : null,
      copyMessage(paint.asked, actions.report)),
    phase !== "compose" && h("div", { ref: progress, class: "miao-inline-progress miao-work", tabIndex: -1, onMouseUp: quote.onMouseUp, onKeyUp: quote.onKeyUp }),
    (paint.undoable || !!retry || resumeQueue) && h("div", { class: "miao-inline-receipt" },
      paint.undoable && h("button", { type: "button", class: "miao-text-button miao-inline-undo",
        onClick: () => void Promise.resolve(actions.undo(id)).catch(actions.report) }, tr("撤销修改", "Undo changes")),
      retry && h("button", { type: "button", class: "miao-text-button miao-inline-retry",
        onClick: () => void actions.send(id, paint.prompt, sent).catch(actions.report) }, tr("重试", "Retry")),
      resumeQueue && h("button", { type: "button", class: "miao-text-button miao-inline-resume-queue",
        onClick: () => actions.resumeQueue(id) }, tr("继续队列", "Resume queue"))),
    h(InlineComposer, { paint, actions, selector, area }), quote.popup);
}

class InlineResumeChip extends WidgetType {
  constructor(
    private readonly id: string,
    private readonly label: string,
    private readonly actions: InlineActions
  ) { super(); }

  override eq(other: InlineResumeChip): boolean {
    return other.id === this.id && other.label === this.label;
  }

  override toDOM(): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "miao-inline-resume-wrap";
    wrap.dataset.miaoInline = this.id;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "miao-inline-resume";
    button.textContent = this.label;
    button.title = this.label;
    button.setAttribute("aria-label", this.label);
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      this.actions.resume(this.id);
    };
    const discard = document.createElement("button");
    discard.type = "button";
    discard.className = "miao-inline-resume-discard";
    discard.textContent = "×";
    discard.title = tr("放下这次写作", "Dismiss writing session");
    discard.setAttribute("aria-label", tr("放下这次写作", "Dismiss writing session"));
    discard.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      this.actions.dismiss(this.id);
    };
    wrap.append(button, discard);
    return wrap;
  }

  override ignoreEvent(): boolean {
    return true;
  }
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
      a.waiting === b.waiting && a.nativeStatus === b.nativeStatus && a.retrying === b.retrying && a.turnStartedAt === b.turnStartedAt &&
      a.segmentSig === b.segmentSig && a.editSig === b.editSig && a.hasDraft === b.hasDraft &&
      a.holds === b.holds && a.to === b.to && a.resume === b.resume && sameQueue(a.queue, b.queue);
  }

  override toDOM(): HTMLElement {
    const root = document.createElement("div");
    root.contentEditable = "false";
    this.render(root);
    return root;
  }

  override updateDOM(dom: HTMLElement, view: EditorView): boolean {
    if (dom.dataset.miaoInline !== this.paint.id) return false;
    const holdsCaret = () => {
      const active = view.dom.ownerDocument.activeElement;
      return view.hasFocus && !(active instanceof Node && dom.contains(active));
    };
    // Layout reads are only for caret-preserving scroll compensation.
    if (!holdsCaret()) {
      this.render(dom);
      return true;
    }
    // Progress panes lock min-height while running; only compensate real outer growth
    // (first expand / ratchet-up). Avoid scroll fights on every stream patch.
    const beforeH = dom.offsetHeight;
    const scrollBefore = view.scrollDOM.scrollTop;
    let caretBefore: number | null = null;
    try { caretBefore = view.coordsAtPos(view.state.selection.main.head)?.top ?? null; } catch { /* ignore */ }
    this.render(dom);
    const delta = dom.offsetHeight - beforeH;
    if (delta && holdsCaret()) {
      // Compensate only when the editor itself still owns the caret.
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

  override ignoreEvent(): boolean {
    // Leave selection and native scrollbar drags anywhere in the card to the browser.
    return true;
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
    cancelCompose: id => bridge.inline.cancelCompose(id),
    dismiss: id => bridge.inline.dismiss(id),
    resume: id => {
      bridge.inline.resumeCompose(id);
      focusInlineCompose(id);
    },
    canResumeQueue: id => bridge.inline.canResumeQueue(id),
    resumeQueue: id => bridge.inline.resumeQueue(id),
    session: id => bridge.inline.sessions.get(id),
    undo: id => bridge.inline.undo(id),
    ui: bridge.ui,
    runtime: bridge.runtime,
    send: (id, text, files) => bridge.inline.send(id, text, undefined, true, files),
    steer: (id, text) => bridge.inline.steer(id, text),
    queue: (id, items) => ({
      items,
      action: key => bridge.inline.queuedAction(id, key),
      promote: key => bridge.inline.promoteQueued(id, key),
      edit: (key, text, files) => bridge.inline.editQueued(id, key, text, files),
      move: (key, target) => bridge.inline.moveQueued(id, key, target),
      editableMedia: !!bridge.ui,
      remove: key => bridge.inline.cancelQueued(id, key)
    }),
    updatePrompt: (id, text) => bridge.inline.updateCompose(id, text),
    report: error => bridge.report(error),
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
  update(value, transaction) {
    value = value.map(transaction.changes);
    for (const effect of transaction.effects) if (effect.is(syncInline)) {
      const bridge = transaction.state.facet(inlineBridgeFacet);
      if (!bridge) { value = Decoration.none; continue; }
      const actions = actionsFor(bridge);
      const widgets = [];
      for (const paint of effect.value) {
        const from = Math.max(0, Math.min(paint.from, transaction.state.doc.length));
        const to = Math.max(from, Math.min(paint.to, transaction.state.doc.length));
        if (to > from) {
          widgets.push(Decoration.mark({
            class: "miao-inline-target",
            attributes: { "data-miao-inline-target": paint.id }
          }).range(from, to));
        }
        widgets.push(Decoration.widget({
          widget: paint.resume
            ? new InlineResumeChip(paint.id, AGENT_LABELS[paint.agent] + (paint.hasDraft ? tr(" · 继续讨论", " · Resume discussion") : tr(" · 继续写作", " · Resume writing")), actions)
            : new InlineBlock(paint, actions),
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
  ui?: UIActions;
  inline: InlineAgent;
  path: (view: EditorView) => string | undefined;
  report: (error: unknown) => void;
  runtime?: RuntimeSelection;
};

function paintsFor(bridge: InlineBridge, path: string): InlinePaint[] {
  const paints: InlinePaint[] = [];
  for (const session of bridge.inline.list(path)) {
    if (!session.quiet) paints.push(paintOf(session, bridge.inline));
    else if (bridge.inline.resumeHint(session)) {
      paints.push({ ...paintOf(session, bridge.inline), resume: true });
    }
  }
  return paints;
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
