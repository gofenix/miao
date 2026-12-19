import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { uid, type Attachment } from "../core/types";
import { AGENT_DISPLAY, AGENT_LABELS, mentionedAgent, mentionedAnyAgent, type AgentKind, type RuntimeChoice, type RuntimeSelection } from "../runtime/runtimeSelection";
import { choiceEquals } from "../runtime/chatRuntimeBind";
import { AgentIcon } from "./agentIcon";
import { RuntimeSelector } from "./runtimeSelector";
import { Draft, Icon, useObservable, type UIActions } from "./shared";

export function Composer({ draft, actions, runtime, submit, placeholder, steer: requestedSteer, comment, leading, disabled = false, autofocus = false, stop, allowQueue = false, preserveHeightOnSubmit = false }: {
  draft: Draft; actions: UIActions; runtime: RuntimeSelection; submit: (text: string, files: Attachment[]) => void | Promise<void>;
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
  const [id] = useState(uid);
  const menuId = id + "-mention";
  const inputLabelId = id + "-input-label";
  const targetLabelId = id + "-target-label";
  const mentioned = mentionedAgent(draft.text, runtime.agents);
  const matches = menu ? runtime.agents.filter(agent => agent.startsWith(menu.query) ||
    AGENT_DISPLAY[agent].toLowerCase().startsWith(menu.query) || (agent === "claude" && menu.query === "cc")) : [];
  useLayoutEffect(() => {
    if (!autofocus || disabled || !area.current) return;
    area.current.focus({ preventScroll: true });
    area.current.setSelectionRange(draft.text.length, draft.text.length);
  }, [autofocus, draft, disabled]);
  useLayoutEffect(() => {
    if (!area.current || (holdHeight.current && !draft.text)) return;
    holdHeight.current = false;
    // An empty placeholder may wrap before the rail has its final width. Let CSS size one row.
    area.current.style.height = "0px";
    if (draft.text) area.current.style.height = area.current.scrollHeight + "px";
  }, [draft.text]);
  useLayoutEffect(() => {
    if (!draft.focusQuote || disabled || !area.current) return;
    draft.focusQuote = false;
    area.current.focus({ preventScroll: true });
    area.current.setSelectionRange(draft.text.length, draft.text.length);
  });
  const canSend = (!stop || (allowQueue && (!comment || comment.toAgent || !!mentioned))) && !disabled && !draft.pending && !sending && (!!draft.quotes.length || !!draft.text.trim() || !!draft.attachments.length);
  const steer = requestedSteer?.runtime.agent === "agy" ? undefined : requestedSteer;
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
    if (files.length) void draft.attach(files, actions);
  }
  return <div class={"miao-composer" + (comment ? " is-comment" : "")} onDragOver={event => {
    if (!disabled && event.dataTransfer?.types.includes("Files")) event.preventDefault();
  }} onDrop={event => {
    const images = Array.from(event.dataTransfer?.files ?? []).filter(file => file.type.startsWith("image/"));
    if (images.length) { event.preventDefault(); event.stopPropagation(); if (!disabled) add(images); }
  }}>
    {!!draft.quotes.length && <div class="miao-quotes">{draft.quotes.map((quote, i) =>
      <div class="miao-quote" key={i}>
        <Icon name="quote" size={14} /><span title={quote}>{quote}</span>
        <button class="miao-icon-button" type="button" aria-label="移除引用" onClick={() => draft.removeQuote(i)}>
          <Icon name="close" size={13} /></button>
      </div>)}</div>}
    {!!draft.attachments.length && <div class="miao-thumbnails">{draft.attachments.map(file => <div key={file.path}>
      {actions.preview?.(file.path) ? <img src={actions.preview(file.path)} alt={file.name} title={file.name} /> : <Icon name="clip" />}
      <button type="button" aria-label={"移除 " + file.name} onClick={() => draft.remove(file, actions)}>×</button>
    </div>)}</div>}
    <span id={inputLabelId} hidden>{placeholder}</span>
    <textarea aria-labelledby={inputLabelId} ref={area} rows={1} placeholder={placeholder} value={draft.text}
      disabled={disabled} readOnly={sending} aria-controls={matches.length ? menuId : undefined} aria-expanded={comment ? !!matches.length : undefined}
      onInput={event => { holdHeight.current = false; draft.set(event.currentTarget.value); detect(event.currentTarget); }}
      onBlur={() => setMenu(undefined)}
      onPaste={event => {
        const images = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith("image/"));
        if (images.length) { event.preventDefault(); event.stopPropagation(); add(images); }
      }}
      onKeyDown={event => {
        if (event.isComposing || event.keyCode === 229) return;
        if (matches.length && ["ArrowUp", "ArrowDown"].includes(event.key)) {
          event.preventDefault(); setHighlighted((highlighted + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length); return;
        }
        if (matches.length && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setMenu(undefined); return; }
        if (matches[highlighted] && event.key === "Enter" && !event.shiftKey) { event.preventDefault(); insert(matches[highlighted]!); return; }
        if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (canSend) void send(!!canSteer && (event.metaKey || event.ctrlKey)); }
      }} />
    {stop && comment && !comment.toAgent && !mentioned && <small>本轮结束后可保存评论</small>}
    {stop && canSend && <div class="miao-follow-actions">
      {steer && <button type="button" class="miao-text-button" disabled={!canSteer}
        title={canSteer ? "⌘/Ctrl + Enter 立即发送给 " + AGENT_LABELS[steer.runtime.agent] : "切换引擎、模型、思考强度或附带图片时，请加入队列"}
        onClick={() => void send(true)}>{steer.runtime.agent === "claude" ? "停止并发送" : "补充"}</button>}
      <button type="button" class="miao-text-button" onClick={() => void send()}>排队 ↵</button>
    </div>}
    <div class="miao-composer-tools">
      <div class="miao-composer-leading">
        {comment && !mentioned && <label class="miao-comment-target" title="勾选后将发送给 AI；正文中使用 @ 提及也会发送给对应 Agent。">
          <span id={targetLabelId} hidden>发送给 AI</span>
          <input type="checkbox" aria-labelledby={targetLabelId} checked={comment.toAgent} onChange={event => comment.set(event.currentTarget.checked)} />
        </label>}
        {comment && (mentioned ? <small>本条发送给 {AGENT_LABELS[mentioned]}</small> :
          comment.toAgent ? <RuntimeSelector runtime={runtime} comment /> : <small>仅保存评论</small>)}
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
  </div>;
}
