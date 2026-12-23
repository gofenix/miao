import type { ComponentChildren } from "preact";
import { createPortal } from "preact/compat";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { uid, type Attachment } from "../core/types";
import { AGENT_DISPLAY, AGENT_LABELS, mentionText, mentionedAnyAgent, type AgentKind, type RuntimeChoice, type RuntimeSelection } from "../runtime/runtimeSelection";
import { choiceEquals, supportsSteer } from "../runtime/chatRuntimeBind";
import { AgentIcon } from "./agentIcon";
import { MenuItem, Popover } from "./popover";
import { Queued, type ComposerQueue, type QueueRow } from "./queued";
import { RuntimeSelector } from "./runtimeSelector";
import { caretOffset, insertPlain, paintEditor, readEditor, selectionRange, setCaret } from "./quoteEditor";
import { compact, partsLength, replaceRange, revealQuoteSource, serializeDraft, splitSent, type DraftPart, type QuoteChip } from "./quoteDraft";
import { Draft, Icon, useObservable, type UIActions } from "./shared";

type History = { parts: DraftPart[]; chips: QuoteChip[]; caret: number };

export function Composer({ draft, queue, scope, recall, actions, runtime, submit, placeholder, steer: requestedSteer, comment, leading, disabled = false, autofocus = false, stop, allowQueue = false, preserveHeightOnSubmit = false }: {
  draft: Draft; queue?: ComposerQueue; scope?: string; recall?: () => void; actions: UIActions; runtime: RuntimeSelection; submit: (text: string, files: Attachment[]) => void | Promise<void>;
  steer?: { runtime: RuntimeChoice; send: (text: string) => Promise<void> };
  placeholder: string; comment?: { toAgent: boolean; set: (value: boolean) => void }; leading?: ComponentChildren;
  disabled?: boolean; autofocus?: boolean; stop?: () => void; allowQueue?: boolean; preserveHeightOnSubmit?: boolean;
}) {
  useObservable(draft);
  useObservable(runtime);
  const area = useRef<HTMLDivElement>(null);
  const holdHeight = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const painted = useRef(-1);
  const openedComment = useRef<string>();
  const editPaint = useRef(0);
  const undo = useRef<History[]>([]);
  const redo = useRef<History[]>([]);
  const [menu, setMenu] = useState<{ from: number; query: string }>();
  const [highlighted, setHighlighted] = useState(0);
  const [sending, setSending] = useState(false);
  const [chip, setChip] = useState<{ id: string; top: number; bottom: number; left: number }>();
  const card = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState("");
  const [followOpen, setFollowOpen] = useState(false);
  const follow = useRef<HTMLButtonElement>(null);
  // Never borrow the live draft or mutate the queued attachments while editing.
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  useLayoutEffect(() => { setEditing(undefined); }, [scope, draft, !!queue?.hidden]);
  useLayoutEffect(() => {
    undo.current = [];
    redo.current = [];
    painted.current = -1;
    draft.beforeQuote = remember;
    return () => { draft.beforeQuote = undefined; };
  }, [draft, !!editing]);
  const queued = editing && queue?.items.find(item => item.id === editing.id);
  const files = editing ? queued?.attachments ?? [] : draft.attachments;
  const editable = queued && queue?.action(queued.id) !== "busy" && (!!editing?.text.trim() || !!files.length);
  function currentParts(): { parts: DraftPart[]; chips: QuoteChip[] } {
    if (!editing) return { parts: draft.parts, chips: draft.chips };
    const loaded = loadSent(editing.text);
    return loaded;
  }
  function edit(item: QueueRow) {
    if (item.correction || sending || editing || queue?.action(item.id) === "busy") return;
    setMenu(undefined);
    setEditing({ id: item.id, text: item.text });
    editPaint.current++;
    painted.current = -1;
    area.current?.focus({ preventScroll: true });
  }
  function finish(save: boolean) {
    if (save) {
      if (!editable || !queue || !editing) return;
      try { queue.edit(queued.id, editing.text); }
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
  const target = mentionedAnyAgent(draft.text);
  const mentioned = target && runtime.agents.includes(target) ? target : undefined;
  const recipient = target && <span class="miao-recipient">
    <AgentIcon agent={target} size={14} />{runtime.agents.includes(target) ? "本条发送给 " + AGENT_LABELS[target] : AGENT_LABELS[target] + " 已停用"}
  </span>;
  const matches = menu ? runtime.agents.filter(agent => agent.startsWith(menu.query) ||
    AGENT_DISPLAY[agent].toLowerCase().startsWith(menu.query) || (agent === "claude" && menu.query === "cc")) : [];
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
    if (comment && draft.commentChip && !editing && openedComment.current !== draft.commentChip) {
      openedComment.current = draft.commentChip;
      openChip(draft.commentChip);
    }
    if (!draft.commentChip) openedComment.current = undefined;
  });
  useLayoutEffect(() => {
    if (!autofocus || disabled || !area.current) return;
    area.current.focus({ preventScroll: true });
    setCaret(area.current, partsLength(draft.parts));
  }, [autofocus, draft, disabled]);
  useLayoutEffect(() => {
    if (!area.current || (holdHeight.current && empty)) return;
    holdHeight.current = false;
    if (area.current.closest(".miao-chat, .miao-comment-card, .miao-inline-block") && !preserveHeightOnSubmit && globalThis.CSS?.supports?.("field-sizing", "content")) {
      if (area.current.style.height) area.current.style.height = "";
      return;
    }
    if (empty) { area.current.style.height = "0px"; return; }
    const previous = area.current.style.height;
    area.current.style.height = "0px";
    const next = area.current.scrollHeight + "px";
    area.current.style.height = previous === next ? previous : next;
  }, [draft.epoch, draft.text, draft.chips.length, editing?.text, preserveHeightOnSubmit, empty]);
  const canSend = (!stop || (allowQueue && (!comment || comment.toAgent || !!mentioned))) && !disabled && !draft.pending && !sending && (!!draft.chips.length || !!draft.text.trim() || !!draft.attachments.length);
  const steer = requestedSteer && supportsSteer(requestedSteer.runtime.agent) ? requestedSteer : undefined;
  const canSteer = canSend && steer && !draft.attachments.length && target === mentioned &&
    choiceEquals(mentioned ? runtime.choiceFor(mentioned) : runtime.value, steer.runtime);
  function remember() {
    if (editing) return;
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
    if (record) remember();
    draft.applyEditor(next.parts, next.chips, caret);
    detect(el);
  }
  function restore(entry: History) {
    draft.restore({ ...entry, attachments: draft.attachments });
    painted.current = -1;
  }
  async function send(now = false) {
    if (!canSend) return;
    const saved = draft.snapshot(), outgoing = draft.messageText();
    if (now && steer && canSteer) {
      setSending(true);
      try { await steer.send(outgoing); undo.current = []; redo.current = []; draft.clear(); setMenu(undefined); painted.current = -1; }
      catch (failure) { actions.report(failure); }
      finally { setSending(false); }
      return;
    }
    holdHeight.current = preserveHeightOnSubmit;
    draft.clear();
    setMenu(undefined);
    painted.current = -1;
    setSending(true);
    try { await submit(outgoing, saved.attachments); undo.current = []; redo.current = []; }
    catch (failure) {
      if (!draft.text && !draft.attachments.length && !draft.chips.length) draft.restore(saved);
      actions.report(failure);
    } finally { setSending(false); }
  }
  function detect(el: HTMLElement) {
    const start = caretOffset(el);
    // Only user-authored text participates in mention detection.
    const before = mentionText(userBefore(el, start));
    const match = /(?:^|[^\p{L}\p{N}_@])(@([a-z]*))$/iu.exec(before);
    setMenu(match?.[1] ? { from: start - match[1].length, query: (match[2] ?? "").toLowerCase() } : undefined);
    setHighlighted(0);
  }
  function insert(agent: AgentKind) {
    const el = area.current;
    if (!el || !menu) return;
    const token = "@" + AGENT_LABELS[agent] + " ";
    const range = selectionRange(el);
    remember();
    const next = replaceRange(draft.parts, menu.from, range.to, [{ type: "text", value: token }]);
    draft.applyEditor(next.parts, draft.chips, next.caret);
    draft.epoch++;
    painted.current = -1;
    setMenu(undefined);
    el.focus();
    el.ownerDocument.defaultView?.requestAnimationFrame(() => setCaret(el, next.caret));
  }
  function add(next: File[]) {
    if (!editing && next.length) void draft.attach(next, actions);
  }
  function openChip(chipId: string, anchor?: HTMLElement) {
    const current = (editing ? currentParts().chips : draft.chips).find(item => item.id === chipId);
    if (!current) return;
    const node = anchor ?? [...(area.current?.querySelectorAll<HTMLElement>("[data-miao-quote-id]") ?? [])]
      .find(item => item.dataset.miaoQuoteId === chipId);
    const rect = node?.getBoundingClientRect();
    const win = (node ?? area.current)?.ownerDocument.defaultView;
    setNote(current.comment);
    setChip({
      id: chipId,
      top: rect?.top ?? 40, bottom: rect?.bottom ?? 40,
      left: Math.max(8, Math.min(rect?.left ?? 8, (win?.innerWidth ?? 400) - 280))
    });
  }
  function closeChip(save: boolean, focus = true) {
    if (!chip) return;
    if (save && !editing && activeChip && activeChip.comment !== note.trim()) {
      remember();
      draft.setComment(chip.id, note.trim());
    }
    setChip(undefined);
    draft.commentChip = undefined;
    openedComment.current = undefined;
    if (focus && area.current) {
      area.current.focus({ preventScroll: true });
      setCaret(area.current, draft.caret);
    }
  }
  useLayoutEffect(() => {
    const el = card.current;
    if (!el || !chip) return;
    const doc = el.ownerDocument, win = doc.defaultView!;
    const fit = () => {
      const { width, height } = el.getBoundingClientRect();
      const top = chip.top > height + 12 ? chip.top - height - 6 : chip.bottom + 6;
      el.style.top = Math.max(8, Math.min(top, win.innerHeight - height - 8)) + "px";
      el.style.left = Math.max(8, Math.min(chip.left, win.innerWidth - width - 8)) + "px";
    };
    fit();
    el.querySelector("textarea")?.focus({ preventScroll: true });
    const outside = (e: PointerEvent) => {
      if (!el.contains(e.target as Node)) closeChip(false, false);
    };
    doc.addEventListener("pointerdown", outside, true);
    win.addEventListener("resize", fit);
    return () => {
      doc.removeEventListener("pointerdown", outside, true);
      win.removeEventListener("resize", fit);
    };
  }, [chip]);
  const activeChip = chip && (editing ? currentParts().chips : draft.chips).find(item => item.id === chip.id);
  const personal = !!comment && !comment.toAgent && !target;
  const followLabel = steer?.runtime.agent === "claude" ? "停止并发送" : "补充";
  useLayoutEffect(() => { if (!canSend) setFollowOpen(false); }, [canSend]);
  return <>
    {queue && !queue.hidden && <Queued queue={queue} editing={!!editing} onEdit={edit} onPromote={promote} />}
    <div class={"miao-composer" + (comment ? " is-comment" : "")} onDragOver={event => {
    if (!disabled && event.dataTransfer?.types.includes("Files")) event.preventDefault();
  }} onDrop={event => {
    const images = Array.from(event.dataTransfer?.files ?? []).filter(file => file.type.startsWith("image/"));
    if (images.length) { event.preventDefault(); event.stopPropagation(); if (!disabled) add(images); }
  }}>
    {!!files.length && <div class="miao-thumbnails">{files.map(file => <div key={file.path}>
      {actions.preview?.(file.path) ? <img src={actions.preview(file.path)} alt={file.name} title={file.name} /> : <Icon name="clip" />}
      {!editing && <button type="button" aria-label={"移除 " + file.name} onClick={() => draft.remove(file, actions)}>×</button>}
    </div>)}</div>}
    <span id={inputLabelId} hidden>{placeholder}</span>
    <div aria-labelledby={inputLabelId} ref={area} className="miao-composer-input" role="textbox" aria-multiline="true"
      aria-placeholder={editing ? "编辑待发送消息" : placeholder} data-placeholder={editing ? "编辑待发送消息" : placeholder}
      data-empty={empty ? "true" : undefined} contentEditable={!disabled && !sending} aria-controls={matches.length ? menuId : undefined}
      aria-expanded={comment ? !!matches.length : undefined}
      onInput={() => { holdHeight.current = false; if (!composing.current) sync(); }}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; sync(); }}
      onKeyUp={() => { if (area.current && !editing) draft.caret = editorCaret(area.current, draft); }}
      onMouseUp={() => { if (area.current && !editing) draft.caret = editorCaret(area.current, draft); }}
      onBlur={() => { if (area.current && !editing) draft.caret = editorCaret(area.current, draft); setMenu(undefined); }}
      onClick={event => {
        const node = (event.target as HTMLElement).closest<HTMLElement>("[data-miao-quote-id]");
        if (!node) return;
        event.preventDefault();
        const source = node.dataset.quoteMessage ? {
          messageId: node.dataset.quoteMessage, threadId: node.dataset.quoteThread, excerpt: node.dataset.quoteExcerpt ?? ""
        } : undefined;
        const found = revealQuoteSource(node.ownerDocument, source, node.dataset.quoteText ?? "", node);
        if (comment) openChip(node.dataset.miaoQuoteId!, node);
        else if (!found) actions.report(new Error("找不到对应原文，已保留引用内容。"));
      }}
      onPaste={event => {
        const images = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith("image/"));
        if (images.length) { event.preventDefault(); event.stopPropagation(); add(images); return; }
        const text = event.clipboardData?.getData("text/plain");
        if (text == null) return;
        event.preventDefault();
        if (editing) { insertPlain(event.currentTarget, text); sync(false); return; }
        remember();
        const range = selectionRange(event.currentTarget);
        const loaded = /^> /m.test(text) ? loadSent(text) : { parts: [], chips: [] };
        const insert = loaded.parts.length ? loaded.parts : [{ type: "text" as const, value: text }];
        const next = replaceRange(draft.parts, range.from, range.to, insert);
        draft.chips = [...draft.chips.filter(item => next.parts.some(part => part.type === "quote" && part.id === item.id)), ...loaded.chips];
        draft.applyEditor(next.parts, draft.chips, next.caret);
        draft.epoch++;
        painted.current = -1;
      }}
      onCopy={event => {
        const el = event.currentTarget, range = selectionRange(el);
        if (range.from === range.to) return;
        const loaded = editing ? loadSent(editing.text) : { parts: draft.parts, chips: draft.chips };
        const slice = sliceText(loaded, range.from, range.to);
        if (!slice) return;
        event.preventDefault();
        event.clipboardData?.setData("text/plain", slice);
      }}
      onCut={event => {
        const el = event.currentTarget, range = selectionRange(el);
        if (range.from === range.to || editing) return;
        const slice = sliceText({ parts: draft.parts, chips: draft.chips }, range.from, range.to);
        event.preventDefault();
        event.clipboardData?.setData("text/plain", slice);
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
            event.preventDefault(); event.stopPropagation(); finish(event.key === "Enter");
          } else if (event.key === "Enter") { event.preventDefault(); insertPlain(el, "\n"); sync(false); }
          return;
        }
        if (recall && event.key === "ArrowUp" && !event.altKey && !event.shiftKey && !event.metaKey && !event.ctrlKey &&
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
        if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (!canSend) return;
          const immediate = event.metaKey || event.ctrlKey;
          if (stop && immediate && !canSteer) {
            actions.report(new Error("当前无法补充，请按回车加入队列。")); return;
          }
          void send(!!canSteer && immediate); }
      }} />
    {editing ? <div class="miao-composer-tools">
      <div class="miao-composer-leading"><small>{queued ? "编辑 · " + AGENT_LABELS[queued.runtime?.agent ?? "pi"] : "消息已离开队列"}</small></div>
      <button type="button" class="miao-text-button" title="取消编辑 (Esc)" onClick={() => finish(false)}>取消</button>
      <button type="button" class="miao-text-button" disabled={!editable} onClick={() => finish(true)}>更新 ↵</button>
      {stop && <button class="miao-stop" type="button" aria-label="停止生成" onClick={stop}><Icon name="square" size={15} /></button>}
    </div> : <>
    <div class="miao-composer-tools">
      <div class="miao-composer-leading">
        <button class="miao-icon-button miao-add-image" type="button" aria-label="添加图片" title="添加图片"
          onClick={() => picker.current?.click()} disabled={disabled || sending}><Icon name="plus" /></button>
        {leading}
        {recipient}
      </div>
      <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden ref={picker}
        onChange={event => { add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ""; }} />
      <RuntimeSelector runtime={runtime} personal={personal}
        onPersonal={comment ? value => comment.set(!value) : undefined} />
      {stop && canSend && <>
        <button class="miao-send" type="button" aria-label="排队发送" title="排队发送"
          onClick={() => { area.current?.focus({ preventScroll: true }); void send(); }}>
          <Icon name="send" size={15} />
        </button>
        <button ref={follow} class="miao-icon-button miao-follow-toggle" type="button" aria-label="发送方式"
          title="发送方式" aria-haspopup="menu" aria-expanded={followOpen}
          onClick={() => setFollowOpen(open => !open)}><Icon name="down" size={14} /></button>
        {followOpen && <Popover anchor={follow} close={() => setFollowOpen(false)} label="发送方式" width={168}>
          <MenuItem text="排队发送" hint="↵" title="排队发送" onClick={() => { setFollowOpen(false); void send(); }} />
          {steer && <MenuItem text={followLabel} hint="⌘↵" title={followLabel} disabled={!canSteer}
            onClick={() => { setFollowOpen(false); void send(true); }} />}
        </Popover>}
      </>}
      {stop && <button class={allowQueue ? "miao-stop" : "miao-send"} type="button" aria-label="停止生成"
        onClick={stop}><Icon name="square" size={15} /></button>}
      {!stop && <button class="miao-send" type="button"
        aria-label="发送" disabled={!canSend} onClick={() => {
          area.current?.focus({ preventScroll: true }); void send();
        }}><Icon name="send" size={15} /></button>}
    </div>
    {!!matches.length && <div class="miao-mention" id={menuId} role="listbox" aria-labelledby={menuId + "-label"}>
      <span id={menuId + "-label"} hidden>提及 Agent</span>
      {matches.map((agent, index) => <button key={agent} type="button" role="option" aria-selected={index === highlighted}
        onMouseDown={event => event.preventDefault()} onClick={() => insert(agent)}>
        <AgentIcon agent={agent} size={16} /><span>@{AGENT_LABELS[agent]}</span>
      </button>)}
    </div>}
    </>}
  </div>
    {chip && activeChip && createPortal(<div ref={card} class="miao-menu-host miao-quote-card" role="dialog" aria-label="编辑引用"
      onKeyDown={event => {
        event.stopPropagation();
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") { event.preventDefault(); closeChip(false); }
        if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); closeChip(true); }
      }}
      onMouseDown={event => event.stopPropagation()}>
      <strong>原文</strong>
      <pre class="miao-quote-full">{activeChip.text}</pre>
      <label>批注<textarea aria-label="引用批注" value={note} onInput={event => setNote(event.currentTarget.value)} /></label>
      <div class="miao-quote-card-actions">
        <button type="button" class="miao-text-button" onClick={() => {
          if (!revealQuoteSource(area.current?.ownerDocument ?? document, activeChip.source, activeChip.text, area.current))
            actions.report(new Error("找不到对应原文。"));
        }}>定位原文</button>
        <button type="button" class="miao-text-button" onClick={() => closeChip(false)}>取消</button>
        <button type="button" class="miao-text-button" onClick={() => closeChip(true)}>保存批注</button>
      </div>
    </div>, (area.current?.ownerDocument ?? document).body)}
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

function sliceText(loaded: { parts: DraftPart[]; chips: QuoteChip[] }, from: number, to: number): string {
  const chips = new Map(loaded.chips.map(chip => [chip.id, chip]));
  let seen = 0;
  const parts: DraftPart[] = [];
  for (const part of loaded.parts) {
    const size = part.type === "text" ? part.value.length : 1;
    const start = Math.max(from, seen), end = Math.min(to, seen + size);
    if (start < end) {
      if (part.type === "text") parts.push({ type: "text", value: part.value.slice(start - seen, end - seen) });
      else parts.push(part);
    }
    seen += size;
  }
  return serializeDraft(parts, chips);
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
