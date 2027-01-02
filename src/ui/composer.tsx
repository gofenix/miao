import { tr } from "../i18n";
import { Attachments } from "./attachments";
import type { ComponentChildren } from "preact";
import { createPortal } from "preact/compat";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { uid, type Attachment, type Message } from "../core/types";
import { AGENT_LABELS, mentionedAnyAgent, type RuntimeChoice, type RuntimeSelection } from "../runtime/runtimeSelection";
import { CONTEXT_FILE_ACCEPT, isDocumentFile, readDocuments, splitFiles } from "./documentContext";
import { detectMention, useContextMentions, mentionToken, NoteMentionOption, type ContextMention } from "./noteMention";
import { useVoiceHelp, useVoiceInput, VoiceButton } from "./voiceInput";
import { choiceEquals, supportsSteer } from "../runtime/chatRuntimeBind";
import { AgentIcon } from "./agentIcon";
import { MenuItem, Popover } from "./popover";
import { QueueAttachButton, Queued, QueueMedia, useQueueMedia, type ComposerQueue, type QueueRow } from "./queued";
import { RuntimeSelector } from "./runtimeSelector";
import { caretOffset, editorAtEdge, insertPlain, paintEditor, readClip, readEditor, refreshCode, selectionRange, setCaret, writeClip } from "./quoteEditor";
import { compact, HistoryCursor, offsetText, partsLength, replaceRange, revealQuoteSource, serializeDraft, splitSent, type DraftPart, type QuoteChip } from "./quoteDraft";
import { Draft, Icon, useObservable, type UIActions } from "./shared";

type History = { parts: DraftPart[]; chips: QuoteChip[]; caret: number };
export type HistoryEntry = Pick<Message, "text" | "retryNote">;

export function Composer({ draft, queue, scope, recall, history, actions, runtime, submit, placeholder, steer: requestedSteer, comment, leading, disabled = false, autofocus = false, stop, allowQueue = false, preserveHeightOnSubmit = false }: {
  draft: Draft; queue?: ComposerQueue; scope?: string; recall?: () => void; history?: () => readonly HistoryEntry[]; actions: UIActions; runtime: RuntimeSelection; submit: (text: string, files: Attachment[]) => void | Promise<void>;
  steer?: { runtime: RuntimeChoice; send: (text: string) => Promise<void> };
  placeholder: string; comment?: { toAgent: boolean; set: (value: boolean) => void; sendHint?: string }; leading?: ComponentChildren;
  disabled?: boolean; autofocus?: boolean; stop?: () => void; allowQueue?: boolean; preserveHeightOnSubmit?: boolean;
}) {
  const localText = useRef(false);
  const [, refresh] = useState(0);
  useLayoutEffect(() => draft.subscribe(() => {
    if (localText.current) localText.current = false;
    else refresh(i => i + 1);
  }), [draft]);
  useObservable(runtime);
  const area = useRef<HTMLDivElement>(null);
  const holdHeight = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const painted = useRef(-1);
  const keepFocus = useRef(false);
  const editPaint = useRef(0);
  const undo = useRef<History[]>([]);
  const redo = useRef<History[]>([]);
  const [menu, setMenu] = useState<{ from: number; query: string }>();
  const [highlighted, setHighlighted] = useState(0);
  const [sending, setSending] = useState(false);
  const [followOpen, setFollowOpen] = useState(false);
  const [quoteHint, setQuoteHint] = useState("");
  const follow = useRef<HTMLButtonElement>(null);
  const mentionMenu = useRef<HTMLDivElement>(null);
  // Never borrow the live draft or mutate the queued attachments while editing.
  const [editing, setEditing] = useState<{ id: string; text: string; media?: QueueMedia }>();
  const editingRef = useRef(editing);
  editingRef.current = editing;
  useLayoutEffect(() => { setEditing(undefined); }, [scope, draft, !!queue?.hidden]);
  const staged = editing?.media;
  useLayoutEffect(() => () => staged?.discard(), [staged]);
  const queueMedia = useQueueMedia(staged);
  const [cursor] = useState(() => new HistoryCursor<HistoryEntry, ReturnType<Draft["snapshot"]>>());
  const restoredOnSend = useRef(false);
  function leaveHistory() {
    cursor.reset();
    draft.parkBrowsing();
  }
  useLayoutEffect(() => {
    undo.current = [];
    redo.current = [];
    painted.current = -1;
    draft.beforeQuote = remember;
    return () => {
      pendingVoice.current = undefined;
      draft.beforeQuote = undefined;
      cursor.reset();
      draft.restoreBrowsing();
    };
  }, [draft, scope, !!editing]);
  function browse(el: HTMLElement, up: boolean): boolean {
    if (!history || draft.pending || sending) return false;
    if (cursor.active && !draft.browsing) cursor.reset();
    if (!cursor.active && (!up || draft.chips.length || draft.attachments.length)) return false;
    const range = selectionRange(el);
    const caret = editorCaret(el, draft);
    const repeat = cursor.active && caret === cursor.anchor && range.from === range.to;
    if (!repeat && !editorAtEdge(el, draft.parts, up, caret)) { cursor.anchor = -1; return false; }
    const step = cursor.step(up, () => history().filter(entry => entry.text.trim()), () => ({ ...draft.snapshot(), caret }));
    if (!step) return false;
    if (step === "stay") return true;
    setMenu(undefined);
    if ("restore" in step) draft.restoreBrowsing();
    else draft.browse(draft.browsing ?? cursor.saved!, step.entry);
    cursor.anchor = cursor.active ? draft.caret : -1;
    painted.current = -1;
    return true;
  }
  const queued = editing && queue?.items.find(item => item.id === editing.id);
  useLayoutEffect(() => { if (!queued) staged?.discard(); }, [staged, !!queued]);
  const files = editing ? queueMedia?.files ?? queued?.attachments ?? [] : draft.attachments;
  function currentParts(): { parts: DraftPart[]; chips: QuoteChip[] } {
    if (!editing) return { parts: draft.parts, chips: draft.chips };
    const loaded = loadSent(editing.text);
    return loaded;
  }
  function edit(item: QueueRow) {
    if (item.correction || sending || editing || queue?.action(item.id) === "busy") return;
    setMenu(undefined);
    setEditing({ id: item.id, text: item.text, media: queue?.editableMedia ? new QueueMedia(item.id, item.attachments, actions) : undefined });
    editPaint.current++;
    painted.current = -1;
    area.current?.focus({ preventScroll: true });
  }
  function finish(save: boolean) {
    const current = editingRef.current;
    if (save) {
      const item = current && queue?.items.find(row => row.id === current.id);
      const media = current?.media;
      const attached = media?.files ?? item?.attachments ?? [];
      if (!item || !queue || !current || queue.action(item.id) === "busy" || media?.pending) return;
      if (!current.text.trim() && !attached.length) return;
      try {
        if (media) { queue.edit(item.id, current.text, media.files); media.commit(); }
        else queue.edit(item.id, current.text);
      }
      catch (failure) { actions.report(failure); return; }
    }
    setEditing(undefined);
    editPaint.current++;
    painted.current = -1;
    area.current?.focus({ preventScroll: true });
  }
  function promote(item: QueueRow) {
    const action = queue?.action(item.id);
    if (!queue || !action || action === "busy" || editing) return;
    void queue.promote(item.id).catch(actions.report);
  }
  const [id] = useState(uid);
  const menuId = id + "-mention";
  const inputLabelId = id + "-input-label";
  const matches = useContextMentions(runtime.agents, menu, actions.notes);
  // While a note search is open, its unfinished query must not pick an agent.
  const searching = menu && actions.notes ? offsetText(draft.parts) : "";
  const target = mentionedAnyAgent(searching && menu
    ? searching.slice(0, menu.from) + searching.slice(menu.from + 1 + menu.query.length) : draft.text);
  const mentioned = target && runtime.agents.includes(target) ? target : undefined;
  const recipient = target && !comment && <span class="miao-recipient">
    <AgentIcon agent={target} size={14} />{runtime.agents.includes(target) ? tr("本条发送给 ", "To ") + AGENT_LABELS[target] : AGENT_LABELS[target] + tr(" 已停用", " is disabled")}
  </span>;
  useLayoutEffect(() => {
    if (!comment || !mentioned) return;
    if (!comment.toAgent) comment.set(true);
    if (runtime.value.agent !== mentioned) runtime.select({ agent: mentioned });
  }, [comment, mentioned, runtime]);
  const empty = editing ? !editing.text && !files.length : !draft.text && !draft.chips.length;
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    if (composing.current) return;
    const epoch = editing ? editPaint.current + 100000 : draft.epoch;
    if (painted.current !== epoch || !el.childNodes.length) {
      const loaded = currentParts();
      paintEditor(el, loaded.parts, new Map(loaded.chips.map(item => [item.id, item])));
      painted.current = epoch;
      if (!editing && el.ownerDocument.activeElement === el && !draft.focusQuote) setCaret(el, draft.caret);
    }
    if (draft.focusQuote && !disabled && !editing) {
      draft.focusQuote = false;
      try { el.focus({ preventScroll: true }); setCaret(el, draft.caret); } catch { /* happy-dom selection */ }
    }
  });
  useLayoutEffect(() => {
    if (!autofocus || disabled || !area.current) return;
    area.current.focus({ preventScroll: true });
    setCaret(area.current, partsLength(draft.parts));
  }, [autofocus, draft, disabled]);
  useLayoutEffect(() => {
    if (!area.current || (holdHeight.current && empty)) return;
    holdHeight.current = false;
    if (area.current.closest(".miao-chat, .miao-comment-card, .miao-inline-block") && globalThis.CSS?.supports?.("field-sizing", "content")) {
      if (area.current.style.height) area.current.style.removeProperty("height");
      return;
    }
    const reset = "0px";
    if (empty) { area.current.style.height = reset; return; }
    const previous = area.current.style.height;
    area.current.style.height = reset;
    const next = area.current.scrollHeight + "px";
    area.current.style.height = previous === next ? previous : next;
  }, [draft.epoch, draft.text, draft.chips.length, editing?.text, preserveHeightOnSubmit, empty]);
  const canSend = (!stop || (allowQueue && (!comment || comment.toAgent || !!mentioned))) && !disabled && !draft.pending && !sending && (!!draft.chips.length || !!draft.text.trim() || !!draft.attachments.length);
  const steer = requestedSteer && supportsSteer(requestedSteer.runtime.agent) ? requestedSteer : undefined;
  function remember() {
    if (editing) return;
    leaveHistory();
    undo.current.push({ parts: draft.parts.map(part => ({ ...part })), chips: draft.chips.map(item => ({ ...item })), caret: draft.caret });
    if (undo.current.length > 80) undo.current.shift();
    redo.current = [];
  }
  function sync(record = true) {
    const el = area.current;
    if (!el || composing.current) return;
    const next = readEditor(el);
    const caret = caretOffset(el);
    if (editing) {
      setEditing({ ...editing, text: serializeDraft(next.parts, new Map(next.chips.map(item => [item.id, item]))) });
      return;
    }
    // The browser already updated the text node. With CSS sizing and unchanged
    // controls, skip this composer's render but still notify every subscriber.
    const text = next.parts.length === 1 && next.parts[0]?.type === "text" ? next.parts[0].value : "";
    const local = !comment && !preserveHeightOnSubmit && !draft.browsing && !menu && !draft.chips.length &&
      !!draft.text.trim() && !draft.text.includes("@") && !!text.trim() && !/[@`~]/.test(text) &&
      el.childNodes.length === 1 && el.firstChild?.nodeType === Node.TEXT_NODE &&
      el.closest(".miao-chat") && globalThis.CSS?.supports?.("field-sizing", "content");
    if (record) remember(); else leaveHistory();
    if (local) {
      localText.current = true;
      try { draft.applyEditor(next.parts, next.chips, caret); }
      finally { localText.current = false; }
      return;
    }
    draft.applyEditor(next.parts, next.chips, caret);
    refreshCode(el, draft.parts, draft.chips);
    detect(el);
  }
  function restore(entry: History) {
    leaveHistory();
    draft.restore({ ...entry, attachments: draft.attachments });
    painted.current = -1;
  }
  function holdComposerFocus() {
    const el = area.current;
    keepFocus.current = !!el && (el.ownerDocument.activeElement === el || keepFocus.current);
  }
  async function send(now = false) {
    if (composing.current) return;
    const filledNow = !!draft.chips.length || !!draft.text.trim() || !!draft.attachments.length;
    if (!filledNow || disabled || draft.pending || sending) return;
    if (stop && !(allowQueue && (!comment || comment.toAgent || !!mentioned))) return;
    const el = area.current;
    keepFocus.current = !!el && (el.ownerDocument.activeElement === el || keepFocus.current);
    cursor.reset();
    const original = draft.takeBrowsing();
    const saved = draft.snapshot(), outgoing = draft.messageText();
    const immediate = now && canSteer ? steer : undefined;
    undo.current = []; redo.current = [];
    holdHeight.current = preserveHeightOnSubmit;
    if (preserveHeightOnSubmit && el && !el.style.height) el.style.height = el.scrollHeight + "px";
    draft.clear();
    restoredOnSend.current = !!original;
    if (original) draft.recover(original);
    setMenu(undefined);
    painted.current = -1;
    setSending(true);
    restoreComposerFocus();
    try {
      if (immediate) await immediate.send(outgoing);
      else await submit(outgoing, saved.attachments);
    }
    catch (failure) {
      draft.recover(saved);
      actions.report(failure);
    } finally { setSending(false); }
  }
  function restoreComposerFocus() {
    const el = area.current;
    if (!keepFocus.current || !el) { keepFocus.current = false; return; }
    const active = el.ownerDocument.activeElement;
    if (active && active !== el && active !== el.ownerDocument.body && !el.closest(".miao-composer")?.contains(active)) {
      keepFocus.current = false;
      return;
    }
    try { el.focus({ preventScroll: true }); setCaret(el, draft.caret); } catch { /* happy-dom selection */ }
    keepFocus.current = false;
  }
  function detect(el: HTMLElement) {
    const start = caretOffset(el);
    // Only user-authored text participates in mention detection.
    setMenu(detectMention(userBefore(el, start), start, !!actions.notes));
    setHighlighted(0);
  }
  function insert(item: ContextMention) {
    const el = area.current;
    if (!el || !menu) return;
    const token = mentionToken(item);
    const range = selectionRange(el);
    remember();
    const next = replaceRange(draft.parts, menu.from, range.to, [{ type: "text", value: token }]);
    draft.applyEditor(next.parts, draft.chips, next.caret);
    draft.epoch++;
    painted.current = -1;
    setMenu(undefined);
    el.focus({ preventScroll: true });
    el.ownerDocument.defaultView?.requestAnimationFrame(() => setCaret(el, next.caret));
  }
  function add(next: File[]) {
    const { images, documents } = splitFiles(next);
    if (editing) {
      if (queued && images.length) void queueMedia?.attach(images);
      if (documents.length) actions.report(new Error(tr("编辑待发送消息时只能添加图片。", "Only images can be added while editing a queued message.")));
      return;
    }
    if (!next.length) return;
    leaveHistory();
    if (images.length) void draft.attach(images, actions);
    if (documents.length) void draft.loadPastes(() => readDocuments(documents, draft.chips.filter(chip => chip.pasted).map(chip => chip.text), actions.report));
  }
  const { agent, model, thinking } = runtime.value;
  const voiceHelp = useVoiceHelp([scope, draft, draft.parts, draft.attachments, draft.pending, sending, disabled, editing?.id,
    agent, model, thinking, comment?.toAgent]);
  const voiceRange = useRef({ from: 0, to: 0 });
  const voiceSnap = useRef("");
  const voiceDraft = useRef(draft);
  const voiceEdit = useRef(editing?.id);
  const pendingVoice = useRef<{ text: string; draft: Draft; edit?: string }>();
  const voiceWait = useRef<(() => void)[]>([]);
  const restoreVoiceFocus = (el: HTMLElement, caret: number) => {
    const active = el.ownerDocument.activeElement;
    if (active && active !== el && active !== el.ownerDocument.body && !el.closest(".miao-composer")?.contains(active)) return;
    try { el.focus({ preventScroll: true }); setCaret(el, caret); } catch { /* happy-dom selection */ }
  };
  const applyVoice = (text: string) => {
    if (voiceDraft.current !== draft || voiceEdit.current !== editing?.id) return;
    const el = area.current;
    const loaded = el && editing ? readEditor(el) : { parts: draft.parts, chips: draft.chips };
    const same = offsetText(loaded.parts) === voiceSnap.current;
    let { from, to } = voiceRange.current;
    if (!same) {
      from = to = editing && el ? caretOffset(el) : draft.caret;
      try {
        const sel = el?.ownerDocument.getSelection();
        if (el && sel?.rangeCount && el.contains(sel.anchorNode) && el.contains(sel.focusNode)) from = selectionRange(el).from;
      } catch { /* happy-dom selection */ }
      to = from;
    }
    if (editing) {
      if (!el) return;
      const next = replaceRange(loaded.parts, from, to, [{ type: "text", value: text }]);
      paintEditor(el, next.parts, new Map(loaded.chips.map(item => [item.id, item])));
      const nextEdit = { ...editing, text: serializeDraft(next.parts, new Map(loaded.chips.map(item => [item.id, item]))) };
      editingRef.current = nextEdit;
      setEditing(nextEdit);
      restoreVoiceFocus(el, next.caret);
      return;
    }
    remember();
    const next = replaceRange(draft.parts, from, to, [{ type: "text", value: text }]);
    draft.applyEditor(next.parts, draft.chips, next.caret);
    draft.epoch++;
    painted.current = -1;
    if (el) restoreVoiceFocus(el, next.caret);
  };
  const flushVoiceWait = () => {
    if (composing.current || pendingVoice.current) return;
    const waiting = voiceWait.current;
    voiceWait.current = [];
    for (const resume of waiting) resume();
  };
  const speech = useVoiceInput({
    owner: editing ? "edit:" + editing.id : draft,
    disabled: disabled || sending,
    help: voiceHelp.show,
    waitUntilReady: () => composing.current || pendingVoice.current
      ? new Promise<void>(resolve => { voiceWait.current.push(resolve); })
      : undefined,
    insert: text => {
      if (voiceDraft.current !== draft || voiceEdit.current !== editing?.id) return false;
      if (composing.current) { pendingVoice.current = { text, draft, edit: editing?.id }; return true; }
      applyVoice(text);
      flushVoiceWait();
      return true;
    },
    focus: () => {
      const el = area.current;
      voiceDraft.current = draft;
      voiceEdit.current = editing?.id;
      const fallback = { from: editing ? partsLength(el ? readEditor(el).parts : draft.parts) : draft.caret, to: 0 };
      fallback.to = fallback.from;
      voiceRange.current = fallback;
      if (!el) {
        voiceSnap.current = offsetText(draft.parts);
        return;
      }
      try {
        const sel = el.ownerDocument.getSelection();
        if (sel?.rangeCount && el.contains(sel.anchorNode) && el.contains(sel.focusNode)) voiceRange.current = selectionRange(el);
        else if (!editing) {
          try { el.focus({ preventScroll: true }); setCaret(el, draft.caret); } catch { /* happy-dom selection */ }
        } else try { el.focus({ preventScroll: true }); } catch { /* happy-dom selection */ }
      } catch { /* happy-dom selection */ }
      voiceSnap.current = offsetText((editing ? readEditor(el) : { parts: draft.parts }).parts);
    }
  });
  const afterVoice = (run: () => void | Promise<void>) => {
    if (speech.preparing || speech.sendPending) return;
    if (speech.submitAfterDictation(run)) return;
    void run();
  };
  const filled = editing ? !!editing.text.trim() || !!files.length : !!draft.chips.length || !!draft.text.trim() || !!draft.attachments.length;
  const editable = queued && queue?.action(queued.id) !== "busy" && !queueMedia?.pending && !speech.preparing && (filled || speech.blocksSubmission);
  const readyToSend = !speech.preparing && !speech.sendPending && (canSend || (speech.blocksSubmission && (!stop || (allowQueue && (!comment || comment.toAgent || !!mentioned))) && !disabled && !draft.pending && !sending));
  const canSteer = readyToSend && !!steer && !draft.attachments.length && target === mentioned &&
    choiceEquals(mentioned ? runtime.choiceFor(mentioned) : runtime.value, steer.runtime);
  const voice = <VoiceButton key={scope} token={editing ? "edit:" + editing.id : draft} session={speech} disabled={disabled || sending} />;
  const personal = !!comment && !comment.toAgent && !target;
  const followLabel = steer?.runtime.agent === "claude" ? tr("先停下，改说这条", "Stop and send this instead") : tr("现在插话补充", "Send follow-up now");
  const steerReason = !readyToSend ? ""
    : draft.attachments.length ? tr("含图片时请按回车加入队列", "Press Enter to queue a message with images")
    : target && target !== mentioned ? AGENT_LABELS[target] + tr(" 已停用", " is disabled")
    : !steer ? tr("这位伙伴这轮没法中途补充", "This agent can’t take follow-ups during this turn")
    : !choiceEquals(mentioned ? runtime.choiceFor(mentioned) : runtime.value, steer.runtime) ? tr("发送设置和当前回复不同，请按回车加入队列", "Your settings differ from this turn. Press Enter to queue the message.")
    : "";
  useLayoutEffect(() => { if (!readyToSend) setFollowOpen(false); }, [readyToSend]);
  useLayoutEffect(() => {
    const el = mentionMenu.current, input = area.current, win = input?.ownerDocument.defaultView;
    if (!el || !input || !win || !matches.length) return;
    const rect = input.getBoundingClientRect();
    el.style.left = Math.max(8, rect.left) + "px";
    el.style.width = Math.max(160, Math.min(240, rect.width)) + "px";
    el.style.bottom = win.innerHeight - rect.top + 6 + "px";
    el.style.removeProperty("top");
  }, [matches.length, highlighted, menu?.query]);
  // Lowercase names bind the native events even where the DOM lacks ondrop.
  const dropHandlers = {
    ondragover: (event: DragEvent) => {
      if (!disabled && event.dataTransfer?.types.includes("Files")) event.preventDefault();
    },
    ondrop: (event: DragEvent) => {
      const dropped = Array.from(event.dataTransfer?.files ?? []);
      if (dropped.length) { event.preventDefault(); event.stopPropagation(); if (!disabled) add(dropped); }
    }
  };
  return <>
    {!!draft.failed.length && <div class="miao-failed-draft">
      <button type="button" class="miao-text-button"
        disabled={!empty || !!files.length || !!draft.pending || sending || !!editing}
        aria-label={!empty || !!files.length || !!draft.pending || sending || !!editing ? tr("先清空输入框再取回未发送的消息", "Clear the composer before restoring unsent messages") : tr("取回未发送的消息", "Restore unsent messages")}
        onClick={() => { draft.focusQuote = true; draft.recover(draft.failed.shift()!); }}>
        {tr("取回未发送的消息 · ", "Restore unsent messages · ")}{draft.failed.length}
      </button>
      <button type="button" class="miao-text-button" aria-label={tr("丢弃未发送的消息", "Discard unsent messages")}
        onClick={() => draft.discardFailed(actions)}>{tr("丢弃", "Discard")}</button>
    </div>}
    {queue && !queue.hidden && <Queued preview={actions.preview} queue={queue} editing={!!editing} onEdit={edit} onPromote={promote} />}
    <div class={"miao-composer" + (comment ? " is-comment" : "")} {...dropHandlers}>
    {!!files.length && <Attachments size="draft" files={files} preview={actions.preview}
      remove={editing ? (queued && queueMedia ? file => queueMedia.remove(file) : undefined) : file => draft.remove(file, actions)} />}
    <span id={inputLabelId} hidden>{placeholder}</span>
    <div aria-labelledby={inputLabelId} ref={area} className="miao-composer-input" role="textbox" aria-multiline="true"
      aria-placeholder={editing ? tr("编辑待发送消息", "Edit queued message") : placeholder} data-placeholder={editing ? tr("编辑待发送消息", "Edit queued message") : placeholder}
      data-empty={empty ? "true" : undefined} contentEditable={!disabled && !speech.freezesEditor} aria-busy={sending || speech.sendPending || undefined} aria-controls={matches.length ? menuId : undefined}
      aria-expanded={comment ? !!matches.length : undefined}
      onInput={() => { holdHeight.current = false; voiceHelp.hide(); if (!composing.current) sync(); }}
      onCompositionStart={event => {
        composing.current = true;
        voiceHelp.hide();
        event.currentTarget.setAttribute("data-composing", "");
        event.currentTarget.removeAttribute("data-empty");
      }}
      onCompositionEnd={event => {
        composing.current = false;
        const el = event.currentTarget;
        el.removeAttribute("data-composing");
        if (empty) el.setAttribute("data-empty", "true");
        sync();
        const pending = pendingVoice.current;
        pendingVoice.current = undefined;
        if (pending && pending.draft === draft && pending.edit === editing?.id) applyVoice(pending.text);
        flushVoiceWait();
      }}
      onKeyUp={() => { if (area.current && !editing) draft.caret = editorCaret(area.current, draft); }}
      onMouseUp={() => { cursor.anchor = -1; if (area.current && !editing) draft.caret = editorCaret(area.current, draft); }}
      onBlur={event => {
        if (area.current && !editing) draft.caret = editorCaret(area.current, draft);
        setMenu(undefined);
        const next = event.relatedTarget as Node | null;
        if (next && !event.currentTarget.closest(".miao-composer")?.contains(next)) voiceHelp.hide();
      }}
      onClick={event => {
        const removeQuote = (event.target as HTMLElement).closest<HTMLElement>("[data-miao-quote-remove]");
        if (removeQuote) {
          event.preventDefault();
          const id = removeQuote.dataset.miaoQuoteRemove;
          const index = draft.chips.findIndex(item => item.id === id);
          if (index >= 0 && !editing) {
            if (draft.chips[index]!.pasted) remember(); else leaveHistory();
            draft.removeQuote(index);
          }
          return;
        }
        const node = (event.target as HTMLElement).closest<HTMLElement>("[data-miao-quote-id]");
        if (!node) return;
        event.preventDefault();
        if (node.dataset.miaoPasted) {
          if (editing || disabled) return;
          remember();
          draft.focusQuote = true;
          draft.expandPaste(node.dataset.miaoQuoteId!);
          return;
        }
        const source = node.dataset.quoteMessage ? {
          messageId: node.dataset.quoteMessage, threadId: node.dataset.quoteThread, excerpt: node.dataset.quoteExcerpt ?? ""
        } : undefined;
        const found = revealQuoteSource(node.ownerDocument, source, node.dataset.quoteText ?? "", node);
        setQuoteHint(found ? "" : tr("原文还在，只是暂时对不上位置。", "The passage is still there, but its location couldn’t be matched."));
      }}
      onPaste={event => {
        const pasted = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith("image/") || (!editing && isDocumentFile(file)));
        if (pasted.length) { event.preventDefault(); event.stopPropagation(); add(pasted); return; }
        const text = event.clipboardData?.getData("text/plain");
        if (text == null) return;
        event.preventDefault();
        if (editing) { insertPlain(event.currentTarget, text); sync(false); return; }
        remember();
        const range = selectionRange(event.currentTarget);
        const loaded = readClip(event.clipboardData, text);
        const next = replaceRange(draft.parts, range.from, range.to, loaded.parts);
        draft.chips = [...draft.chips.filter(item => next.parts.some(part => part.type === "quote" && part.id === item.id)), ...loaded.chips];
        draft.applyEditor(next.parts, draft.chips, next.caret);
        draft.epoch++;
        painted.current = -1;
      }}
      onCopy={event => {
        const el = event.currentTarget, range = selectionRange(el);
        if (range.from === range.to) return;
        const loaded = editing ? readEditor(el) : { parts: draft.parts, chips: draft.chips };
        if (writeClip(event.clipboardData, loaded.parts, loaded.chips, range.from, range.to)) event.preventDefault();
      }}
      onCut={event => {
        const el = event.currentTarget, range = selectionRange(el);
        if (range.from === range.to || editing) return;
        event.preventDefault();
        writeClip(event.clipboardData, draft.parts, draft.chips, range.from, range.to);
        remember();
        const next = replaceRange(draft.parts, range.from, range.to, []);
        draft.applyEditor(next.parts, draft.chips.filter(item => next.parts.some(part => part.type === "quote" && part.id === item.id)), next.caret);
        draft.epoch++;
        painted.current = -1;
      }}
      onKeyDown={event => {
        if (event.isComposing || event.keyCode === 229 || composing.current) return;
        const el = event.currentTarget;
        if (!editing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
          event.preventDefault();
          if (event.shiftKey) { const next = redo.current.pop(); if (next) { undo.current.push(historyOf(draft)); restore(next); } }
          else { const prev = undo.current.pop(); if (prev) { redo.current.push(historyOf(draft)); restore(prev); } }
          return;
        }
        if (editing) {
          if (event.key === "Escape" || (event.key === "Enter" && !event.shiftKey)) {
            event.preventDefault(); event.stopPropagation();
            if (event.key === "Enter") afterVoice(() => finish(true));
            else finish(false);
          } else if (event.key === "Enter") { event.preventDefault(); insertPlain(el, "\n"); sync(false); }
          return;
        }
        if (history && !matches.length && (event.key === "ArrowUp" || event.key === "ArrowDown") &&
            !event.altKey && !event.shiftKey && !event.metaKey && !event.ctrlKey && browse(el, event.key === "ArrowUp")) {
          event.preventDefault(); event.stopPropagation(); return;
        }
        if (cursor.active && /^(ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)$/.test(event.key)) cursor.anchor = -1;
        if (!history && recall && event.key === "ArrowUp" && !event.altKey && !event.shiftKey && !event.metaKey && !event.ctrlKey &&
            !draft.text && !files.length && !draft.chips.length && !draft.pending) {
          event.preventDefault(); event.stopPropagation(); recall(); return;
        }
        if (queue && !queue.hidden && event.altKey && event.key === "ArrowUp" && editorCaret(el, draft) === 0) {
          event.preventDefault(); edit(queue.items.at(-1)!); return;
        }
        if (queue && !queue.hidden && event.key === "Enter" && (event.metaKey || event.ctrlKey) &&
            (event.shiftKey ||
              (!draft.text.trim() && !draft.attachments.length && !draft.chips.length))) {
          event.preventDefault(); event.stopPropagation(); promote(queue.items[0]!); return;
        }
        if (matches.length && ["ArrowUp", "ArrowDown"].includes(event.key)) {
          event.preventDefault(); setHighlighted((highlighted + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length); return;
        }
        if (matches.length && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setMenu(undefined); return; }
        if (comment && event.key === "Escape") {
          event.preventDefault();
          return;
        }
        if (matches[highlighted] && event.key === "Enter" && !event.shiftKey) { event.preventDefault(); insert(matches[highlighted]!); return; }
        if (event.key === "Enter" && event.shiftKey) { event.preventDefault(); remember(); insertPlain(el, "\n"); sync(false); return; }
        if (event.key === "Backspace" || event.key === "Delete") {
          const range = selectionRange(el);
          if (range.from !== range.to || chipBeside(draft.parts, range.from, event.key === "Backspace")) {
            event.preventDefault();
            remember();
            const from = range.from !== range.to ? range.from : event.key === "Backspace" ? range.from - 1 : range.from;
            const to = range.from !== range.to ? range.to : event.key === "Backspace" ? range.from : range.from + 1;
            const next = replaceRange(draft.parts, from, to, []);
            draft.applyEditor(next.parts, draft.chips.filter(item => next.parts.some(part => part.type === "quote" && part.id === item.id)), next.caret);
            draft.epoch++;
            painted.current = -1;
            return;
          }
        }
        if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (!readyToSend || (event.repeat && restoredOnSend.current)) return;
          const immediate = event.metaKey || event.ctrlKey;
          if (stop && immediate && !canSteer) {
            actions.report(new Error(steerReason || tr("当前无法插话，请按回车加入队列", "Can’t interrupt now. Press Enter to queue your message."))); return;
          }
          afterVoice(() => send(!!canSteer && immediate)); }
      }} />
    {editing ? <div class="miao-composer-tools">
      <div class="miao-composer-leading">{queued && queueMedia && <QueueAttachButton media={queueMedia} disabled={disabled} />}<small>{queued ? tr("编辑 · ", "Editing · ") + AGENT_LABELS[queued.runtime?.agent ?? "pi"] : tr("消息已离开队列", "Message no longer queued")}</small></div>
      {!queued && editing && <button type="button" class="miao-text-button" aria-label={tr("转存为草稿", "Save as draft")} onClick={() => {
        if (!draft.text && !draft.chips.length && !draft.attachments.length) {
          draft.load(editing.text);
          setEditing(undefined);
          painted.current = -1;
        } else actions.report(new Error(tr("请先处理输入框中的草稿。", "Send or clear your current draft first.")));
      }}>{tr("转存为草稿", "Save as draft")}</button>}
      <button type="button" class="miao-text-button" aria-label={tr("取消编辑", "Cancel edit")} onClick={() => finish(false)}>{tr("取消", "Cancel")}</button>
      <button type="button" class="miao-text-button" disabled={!editable} aria-label={!editable ? tr("这条已经发出或内容为空，无法更新", "This message is empty or already sent and can’t be updated.") : tr("更新待发送消息", "Update queued message")} onClick={() => afterVoice(() => finish(true))}>{tr("更新 ↵", "Update ↵")}</button>
      {voice}
      {stop && <button class="miao-stop" type="button" aria-label={tr("停止生成", "Stop generating")} onClick={stop}><Icon name="square" size={15} /></button>}
    </div> : <>
    <div class="miao-composer-tools">
      <div class="miao-composer-leading">
        {!comment && <button class="miao-icon-button miao-add-image" type="button" aria-label={tr("添加图片或文档", "Add image or document")} title={tr("添加图片或文档", "Add image or document")}
          onClick={() => picker.current?.click()} disabled={disabled || sending}><Icon name="image" /></button>}
        {!comment && voice}
        {leading}
        {recipient}
        {comment && <div class="miao-comment-target">
          <label class="miao-comment-send">
            <input type="checkbox" checked={comment.toAgent || !!mentioned}
              aria-label={tr("发给 ", "Send to ") + AGENT_LABELS[mentioned ?? runtime.value.agent]}
              onChange={event => comment.set(event.currentTarget.checked)} />
            <span>{tr("发给", "To")}</span>
          </label>
          <RuntimeSelector runtime={runtime} persist={false} brief />
        </div>}
      </div>
      <input type="file" accept={CONTEXT_FILE_ACCEPT} multiple hidden ref={picker}
        onChange={event => { add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ""; }} />
      {!comment && <RuntimeSelector runtime={runtime} personal={personal} />}
      {comment && <button class="miao-icon-button miao-add-image" type="button" aria-label={tr("添加图片或文档", "Add image or document")} title={tr("添加图片或文档", "Add image or document")}
        onClick={() => picker.current?.click()} disabled={disabled || sending}><Icon name="image" /></button>}
      {comment && voice}
      {stop && readyToSend && <>
        <button class="miao-send" type="button" aria-label={tr("排队发送", "Queue message")}
          onMouseDown={event => event.preventDefault()}
          onClick={() => { holdComposerFocus(); afterVoice(() => send()); }}>
          <Icon name="send" size={15} />
        </button>
        {steer && <>
          <button ref={follow} class="miao-icon-button miao-follow-toggle" type="button" aria-label={tr("发送方式", "Send options")}
            aria-haspopup="menu" aria-expanded={followOpen}
            onClick={() => setFollowOpen(open => !open)}><Icon name="down" size={14} /></button>
          {followOpen && <Popover anchor={follow} close={() => setFollowOpen(false)} label={tr("发送方式", "Send options")} width={followLabel.length > 12 ? 224 : 168}>
            <MenuItem text={tr("排队发送", "Queue message")} hint="↵" onClick={() => { setFollowOpen(false); area.current?.focus({ preventScroll: true }); afterVoice(() => send()); }} />
            <MenuItem text={followLabel} hint="⌘↵" disabled={!canSteer} title={steerReason || followLabel}
              onClick={() => { setFollowOpen(false); area.current?.focus({ preventScroll: true }); afterVoice(() => send(true)); }} />
          </Popover>}
        </>}
      </>}
      {stop && <button class={allowQueue ? "miao-stop" : "miao-send"} type="button" aria-label={tr("停止生成", "Stop generating")}
        onClick={stop}><Icon name="square" size={15} /></button>}
      {!stop && <button class="miao-send" type="button"
        aria-label={comment?.sendHint ?? tr("发送", "Send")} title={comment?.sendHint}
        disabled={!readyToSend}
        onMouseDown={event => event.preventDefault()}
        onClick={() => { holdComposerFocus(); afterVoice(() => send()); }}><Icon name="send" size={15} /></button>}
    </div>
    {!!matches.length && area.current && createPortal(<div ref={mentionMenu} class={"miao-mention is-portal" + (actions.notes ? " miao-context-mention" : "")} id={menuId} role="listbox" aria-labelledby={menuId + "-label"}>
      <span id={menuId + "-label"} hidden>{actions.notes ? tr("提及伙伴或笔记", "Mention an agent or note") : tr("提及伙伴", "Mention an agent")}</span>
      {matches.map((item, index) => "agent" in item ? <button key={item.agent} type="button" role="option" aria-selected={index === highlighted}
        onMouseDown={event => event.preventDefault()} onClick={() => insert(item)}>
        <AgentIcon agent={item.agent} size={16} /><span>@{AGENT_LABELS[item.agent]}</span>
      </button> : <NoteMentionOption key={"note:" + item.note.path} note={item.note} selected={index === highlighted} onSelect={() => insert(item)} />)}
    </div>, area.current.ownerDocument.body)}
    {quoteHint && <small class="miao-quote-hint">{quoteHint}</small>}
    {voiceHelp.text && <small class="miao-quote-hint miao-voice-help" role="status" onClick={voiceHelp.hide}>{voiceHelp.text}</small>}
    </>}
    {editing && voiceHelp.text && <small class="miao-quote-hint miao-voice-help" role="status" onClick={voiceHelp.hide}>{voiceHelp.text}</small>}
  </div>
  </>;
}

function historyOf(draft: Draft): History {
  return { parts: draft.parts.map(part => ({ ...part })), chips: draft.chips.map(item => ({ ...item })), caret: draft.caret };
}

function loadSent(text: string): { parts: DraftPart[]; chips: QuoteChip[] } {
  const chips: QuoteChip[] = [];
  const parts: DraftPart[] = [];
  for (const block of splitSent(text)) {
    if (block.type === "text") parts.push({ type: "text", value: block.text });
    else {
      const chip = { id: uid(), text: block.text, comment: "" };
      chips.push(chip);
      parts.push({ type: "quote", id: chip.id });
    }
  }
  return { parts: compact(parts), chips };
}

function chipBeside(parts: DraftPart[], caret: number, back: boolean): boolean {
  let seen = 0;
  for (const part of parts) {
    const size = part.type === "text" ? part.value.length : 1;
    if (part.type === "quote" && (back ? seen + size === caret : seen === caret)) return true;
    seen += size;
  }
  return false;
}

function editorCaret(el: HTMLElement, draft: Draft): number {
  const node = el.ownerDocument.getSelection()?.anchorNode;
  return node && el.contains(node) ? caretOffset(el) : draft.caret;
}

function userBefore(el: HTMLElement, caret: number): string {
  const loaded = readEditor(el);
  let seen = 0, text = "";
  for (const part of loaded.parts) {
    if (seen >= caret) break;
    if (part.type === "text") {
      const take = Math.min(part.value.length, caret - seen);
      text += part.value.slice(0, take);
      seen += part.value.length;
    } else seen += 1;
  }
  return text;
}
