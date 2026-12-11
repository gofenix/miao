import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { uid, type Attachment } from "../core/types";
import { AGENT_LABELS, type AgentKind, type RuntimeSelection } from "../runtime/runtimeSelection";
import { RuntimeSelector } from "./runtimeSelector";
import { Draft, Icon, useObservable, type UIActions } from "./shared";

export function Composer({ draft, actions, runtime, submit, placeholder, comment, leading, disabled = false, autofocus = false, stop, allowQueue = false, preserveHeightOnSubmit = false }: {
  draft: Draft; actions: UIActions; runtime: RuntimeSelection; submit: (text: string, files: Attachment[]) => void | Promise<void>;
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
  const matches = menu ? runtime.agents.filter(agent => agent.startsWith(menu.query)) : [];
  useLayoutEffect(() => { if (autofocus) { area.current?.focus({ preventScroll: true }); area.current?.setSelectionRange(draft.text.length, draft.text.length); } }, [autofocus, draft]);
  useLayoutEffect(() => {
    if (!area.current || (holdHeight.current && !draft.text)) return;
    holdHeight.current = false;
    area.current.style.height = "auto";
    area.current.style.height = area.current.scrollHeight + "px";
  }, [draft.text]);
  const canSend = (!stop || allowQueue) && !disabled && !draft.pending && !sending && (!!draft.text.trim() || !!draft.attachments.length);
  async function send() {
    if (!canSend) return;
    const text = draft.text, files = draft.attachments;
    // Clearing a multiline draft and expanding happen together. Keep the same
    // bottom-anchored input rect until the next draft starts.
    holdHeight.current = preserveHeightOnSubmit;
    draft.clear();
    setMenu(undefined);
    setSending(true);
    try { await submit(text, files); }
    catch (failure) {
      if (!draft.text && !draft.attachments.length) { draft.attachments = files; draft.set(text); }
      actions.report(failure);
    } finally { setSending(false); }
  }
  function detect(el: HTMLTextAreaElement) {
    if (!comment) return;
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
    runtime.select({ agent });
    comment?.set(true);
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
        if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (canSend) void send(); }
      }} />
    <div class="miao-composer-tools">
      <div class="miao-composer-leading">
        {comment && <label class="miao-comment-target" title="勾选后发给 AI。正文中的 @ 提及也会发送。">
          <span id={targetLabelId} hidden>发给 AI</span>
          <input type="checkbox" aria-labelledby={targetLabelId} checked={comment.toAgent} onChange={event => comment.set(event.currentTarget.checked)} />
        </label>}
        {comment && <RuntimeSelector runtime={runtime} comment />}
        <button class={comment ? "miao-icon-button" : "miao-pill"} type="button" aria-label="添加图片"
          onClick={() => picker.current?.click()} disabled={disabled || sending}><Icon name="plus" size={14} />{!comment && <span>加图</span>}</button>
        {leading}
      </div>
      <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden ref={picker}
        onChange={event => { add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ""; }} />
      {!comment && <RuntimeSelector runtime={runtime} />}
      {stop && <button class={allowQueue ? "miao-stop" : "miao-send"} type="button" aria-label="停止生成"
        onClick={stop}><Icon name="square" size={15} /></button>}
      {(!stop || canSend) && <button class="miao-send" type="button"
        aria-label={stop ? "加入发送队列" : "发送"} disabled={!canSend} onClick={() => {
          area.current?.focus({ preventScroll: true }); void send();
        }}><Icon name="send" size={15} /></button>}
    </div>
    {!!matches.length && <div class="miao-mention" id={menuId} role="listbox" aria-labelledby={menuId + "-label"}>
      <span id={menuId + "-label"} hidden>提及 Harness</span>
      {matches.map((agent, index) => <button key={agent} type="button" role="option" aria-selected={index === highlighted}
        onMouseDown={event => event.preventDefault()} onClick={() => insert(agent)}>
        <Icon name="spark" /><span>@{AGENT_LABELS[agent]}</span>
      </button>)}
    </div>}
  </div>;
}
