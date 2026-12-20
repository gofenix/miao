import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { uid, type Attachment } from "../core/types";
import { AGENT_DISPLAY, AGENT_LABELS, mentionedAgent, mentionedAnyAgent, type AgentKind, type RuntimeChoice, type RuntimeSelection } from "../runtime/runtimeSelection";
import { choiceEquals, supportsSteer } from "../runtime/chatRuntimeBind";
import { AgentIcon } from "./agentIcon";
import { Queued, type ComposerQueue, type QueueRow } from "./queued";
import { RuntimeSelector } from "./runtimeSelector";
import { Draft, Icon, useObservable, type UIActions } from "./shared";

export function Composer({ draft, queue, scope, actions, runtime, submit, placeholder, steer: requestedSteer, comment, leading, disabled = false, autofocus = false, stop, allowQueue = false, preserveHeightOnSubmit = false }: {
  draft: Draft; queue?: ComposerQueue; scope?: string; actions: UIActions; runtime: RuntimeSelection; submit: (text: string, files: Attachment[]) => void | Promise<void>;
  steer?: { runtime: RuntimeChoice; send: (text: string) => Promise<void> };
  placeholder: string; comment?: { toAgent: boolean; set: (value: boolean) => void }; leading?: ComponentChildren;
  disabled?: boolean; autofocus?: boolean; stop?: () => void; allowQueue?: boolean; preserveHeightOnSubmit?: boolean;
}) {
  useObservable(draft);
  useObservable(runtime);
  const area = useRef<HTMLTextAreaElement>(null);
  const holdHeight = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<{ from: number; query: string }>();
  const [highlighted, setHighlighted] = useState(0);
  const [sending, setSending] = useState(false);
  // Never borrow the live draft or mutate the queued attachments while editing.
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  useLayoutEffect(() => { setEditing(undefined); }, [scope, draft, !!queue?.hidden]);
  const queued = editing && queue?.items.find(item => item.id === editing.id);
  const input = editing?.text ?? draft.text;
  const files = editing ? queued?.attachments ?? [] : draft.attachments;
  const editable = queued && queue?.action(queued.id) !== "busy" && (!!input.trim() || !!files.length);
  function edit(item: QueueRow) {
    if (item.correction || sending || editing || queue?.action(item.id) === "busy") return;
    setMenu(undefined);
    setEditing({ id: item.id, text: item.text });
    area.current?.focus({ preventScroll: true });
  }
  function finish(save: boolean) {
    if (save) {
      if (!editable || !queue) return;
      try { queue.edit(queued.id, input); }
      catch (failure) { actions.report(failure); return; }
    }
    setEditing(undefined);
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
  const targetLabelId = id + "-target-label";
  const mentioned = mentionedAgent(draft.text, runtime.agents);
  const target = mentionedAnyAgent(draft.text);
  const recipient = target && <span class="miao-recipient">
    <AgentIcon agent={target} size={14} />{runtime.agents.includes(target) ? "本条发送给 " + AGENT_LABELS[target] : AGENT_LABELS[target] + " 已停用"}
  </span>;
  const matches = menu ? runtime.agents.filter(agent => agent.startsWith(menu.query) ||
    AGENT_DISPLAY[agent].toLowerCase().startsWith(menu.query) || (agent === "claude" && menu.query === "cc")) : [];
  useLayoutEffect(() => {
    if (!autofocus || disabled || !area.current) return;
    area.current.focus({ preventScroll: true });
    area.current.setSelectionRange(draft.text.length, draft.text.length);
  }, [autofocus, draft, disabled]);
  useLayoutEffect(() => {
    if (!area.current || (holdHeight.current && !input)) return;
    holdHeight.current = false;
    // An empty placeholder may wrap before the rail has its final width. Let CSS size one row.
    area.current.style.height = "0px";
    if (input) area.current.style.height = area.current.scrollHeight + "px";
  }, [input]);
  useLayoutEffect(() => {
    if (!draft.focusQuote || disabled || !area.current) return;
    draft.focusQuote = false;
    area.current.focus({ preventScroll: true });
    area.current.setSelectionRange(draft.text.length, draft.text.length);
  });
  const canSend = (!stop || (allowQueue && (!comment || comment.toAgent || !!mentioned))) && !disabled && !draft.pending && !sending && (!!draft.quotes.length || !!draft.text.trim() || !!draft.attachments.length);
  const steer = requestedSteer && supportsSteer(requestedSteer.runtime.agent) ? requestedSteer : undefined;
  const canSteer = canSend && steer && !draft.attachments.length && mentionedAnyAgent(draft.text) === mentioned &&
    choiceEquals(mentioned ? runtime.choiceFor(mentioned) : runtime.value, steer.runtime);
  async function send(now = false) {
    if (!canSend) return;
    const text = draft.text, files = draft.attachments, quotes = draft.quotes, outgoing = draft.messageText();
    if (now && steer && canSteer) {
      setSending(true);
      try { await steer.send(outgoing); draft.clear(); setMenu(undefined); }
      catch (failure) { actions.report(failure); }
      finally { setSending(false); }
      return;
    }
    // Clearing a multiline draft and expanding happen together. Keep the same
    // bottom-anchored input rect until the next draft starts.
    holdHeight.current = preserveHeightOnSubmit;
    draft.clear();
    setMenu(undefined);
    setSending(true);
    try { await submit(outgoing, files); }
    catch (failure) {
      if (!draft.text && !draft.attachments.length && !draft.quotes.length) { draft.quotes = quotes; draft.attachments = files; draft.set(text); }
      actions.report(failure);
    } finally { setSending(false); }
  }
  function detect(el: HTMLTextAreaElement) {
    const start = el.selectionStart;
    const match = /(?:^|[^\p{L}\p{N}_@])(@([a-z]*))$/iu.exec(el.value.slice(0, start));
    setMenu(match?.[1] ? { from: start - match[1].length, query: (match[2] ?? "").toLowerCase() } : undefined);
    setHighlighted(0);
  }
  function insert(agent: AgentKind) {
    const el = area.current;
    if (!el || !menu) return;
    const token = "@" + AGENT_LABELS[agent] + " ", from = menu.from;
    draft.set(el.value.slice(0, from) + token + el.value.slice(el.selectionEnd));
    // @Agent is one-shot routing only — never mutate the session/settings selector.
    setMenu(undefined);
    el.focus();
    el.ownerDocument.defaultView?.requestAnimationFrame(() => el.setSelectionRange(from + token.length, from + token.length));
  }
  function add(files: File[]) {
    if (!editing && files.length) void draft.attach(files, actions);
  }
  return <>
    {queue && !queue.hidden && <Queued queue={queue} editing={!!editing} onEdit={edit} onPromote={promote} />}
    <div class={"miao-composer" + (comment ? " is-comment" : "")} onDragOver={event => {
    if (!disabled && event.dataTransfer?.types.includes("Files")) event.preventDefault();
  }} onDrop={event => {
    const images = Array.from(event.dataTransfer?.files ?? []).filter(file => file.type.startsWith("image/"));
    if (images.length) { event.preventDefault(); event.stopPropagation(); if (!disabled) add(images); }
  }}>
    {!editing && !!draft.quotes.length && <div class="miao-quotes">{draft.quotes.map((quote, i) =>
      <div class="miao-quote" key={i}>
        <Icon name="quote" size={14} /><span title={quote}>{quote}</span>
        <button class="miao-icon-button" type="button" aria-label="移除引用" onClick={() => draft.removeQuote(i)}>
          <Icon name="close" size={13} /></button>
      </div>)}</div>}
    {!!files.length && <div class="miao-thumbnails">{files.map(file => <div key={file.path}>
      {actions.preview?.(file.path) ? <img src={actions.preview(file.path)} alt={file.name} title={file.name} /> : <Icon name="clip" />}
      {!editing && <button type="button" aria-label={"移除 " + file.name} onClick={() => draft.remove(file, actions)}>×</button>}
    </div>)}</div>}
    <span id={inputLabelId} hidden>{placeholder}</span>
    <textarea aria-labelledby={inputLabelId} ref={area} rows={1} placeholder={editing ? "编辑待发送消息" : placeholder} value={input}
      disabled={disabled} readOnly={sending} aria-controls={matches.length ? menuId : undefined} aria-expanded={comment ? !!matches.length : undefined}
      onInput={event => {
        holdHeight.current = false;
        if (editing) setEditing({ ...editing, text: event.currentTarget.value });
        else { draft.set(event.currentTarget.value); detect(event.currentTarget); }
      }}
      onBlur={() => setMenu(undefined)}
      onPaste={event => {
        const images = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith("image/"));
        if (images.length) { event.preventDefault(); event.stopPropagation(); add(images); }
      }}
      onKeyDown={event => {
        if (event.isComposing || event.keyCode === 229) return;
        if (editing) {
          if (event.key === "Escape" || (event.key === "Enter" && !event.shiftKey)) {
            event.preventDefault(); event.stopPropagation(); finish(event.key === "Enter");
          }
          return;
        }
        if (queue && !queue.hidden && event.altKey && event.key === "ArrowUp" && event.currentTarget.selectionEnd === 0) {
          event.preventDefault(); edit(queue.items.at(-1)!); return;
        }
        if (queue && !queue.hidden && event.key === "Enter" && (event.metaKey || event.ctrlKey) &&
            (event.shiftKey || (event.ctrlKey && /Mac/.test(navigator.platform)) ||
              (!draft.text.trim() && !draft.attachments.length && !draft.quotes.length))) {
          event.preventDefault(); event.stopPropagation(); promote(queue.items[0]!); return;
        }
        if (matches.length && ["ArrowUp", "ArrowDown"].includes(event.key)) {
          event.preventDefault(); setHighlighted((highlighted + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length); return;
        }
        if (matches.length && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setMenu(undefined); return; }
        if (matches[highlighted] && event.key === "Enter" && !event.shiftKey) { event.preventDefault(); insert(matches[highlighted]!); return; }
        if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (canSend) void send(!!canSteer && (event.metaKey || event.ctrlKey)); }
      }} />
    {editing ? <div class="miao-composer-tools">
      <div class="miao-composer-leading"><small>{queued ? "编辑 · " + AGENT_LABELS[queued.runtime?.agent ?? "pi"] : "消息已离开队列"}</small></div>
      <button type="button" class="miao-text-button" title="取消编辑 (Esc)" onClick={() => finish(false)}>取消</button>
      <button type="button" class="miao-text-button" disabled={!editable} onClick={() => finish(true)}>更新 ↵</button>
      {stop && <button class="miao-stop" type="button" aria-label="停止生成" onClick={stop}><Icon name="square" size={15} /></button>}
    </div> : <>
    {!comment && recipient}
    {stop && comment && !comment.toAgent && !target && <small>本轮结束后可保存评论</small>}
    {stop && canSend && <div class="miao-follow-actions">
      {steer && <button type="button" class="miao-text-button" disabled={!canSteer}
        title={canSteer ? "⌘/Ctrl + Enter 立即发送给 " + AGENT_LABELS[steer.runtime.agent] : "切换引擎、模型、思考强度或附带图片时，请加入队列"}
        onClick={() => void send(true)}>{steer.runtime.agent === "claude" ? "停止并发送" : "补充"}</button>}
      <button type="button" class="miao-text-button" onClick={() => void send()}>排队 ↵</button>
    </div>}
    <div class="miao-composer-tools">
      <div class="miao-composer-leading">
        {comment && !target && <label class={"miao-comment-target" + (comment.toAgent ? "" : " is-personal")}
          title={comment.toAgent ? "点击切换为仅保存评论" : "点击切换为发送给 AI，也可用 @ 指定本条收件人"}>
          <span id={targetLabelId} hidden>发送给 AI</span>
          <input type="checkbox" aria-labelledby={targetLabelId} checked={comment.toAgent} onChange={event => comment.set(event.currentTarget.checked)} />
          {!comment.toAgent && <><Icon name="messageSquare" size={14} />仅保存评论</>}
        </label>}
        {comment && (recipient || (comment.toAgent && <RuntimeSelector runtime={runtime} comment />))}
        <button class="miao-icon-button miao-add-image" type="button" aria-label="添加图片" title="添加图片"
          onClick={() => picker.current?.click()} disabled={disabled || sending}><Icon name="plus" /></button>
        {leading}
      </div>
      <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden ref={picker}
        onChange={event => { add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ""; }} />
      {!comment && <RuntimeSelector runtime={runtime} />}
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
  </div></>;
}
