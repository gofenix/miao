import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { Attachment } from "../core/types";
import { Draft, Icon, PiBadge, useObservable, type PiState, type UIActions } from "./shared";
export function Composer({ draft, actions, submit, placeholder, piState, mention = false, disabled = false, autofocus = false, busy = false, retainFocus = false }: {
  draft: Draft; actions: UIActions; submit: (text: string, files: Attachment[]) => void | Promise<void>;
  placeholder: string; piState: PiState; mention?: boolean; disabled?: boolean; autofocus?: boolean; busy?: boolean; retainFocus?: boolean;
}) {
  useObservable(draft);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<number | undefined>();
  const [ highlighted, setHighlighted ] = useState(true);
  const [sending, setSending] = useState(false);
  const menuId = useId();
  useEffect(() => { if (autofocus) { area.current?.focus(); area.current?.setSelectionRange(draft.text.length, draft.text.length); } }, [autofocus, draft]);
  const enabled = !disabled && !draft.pending && !sending && (!!draft.text.trim() || !!draft.attachments.length);
  async function send() {
    if (!enabled) return;
    const text = draft.text, files = draft.attachments;
    draft.clear();
    setMenu(undefined);
    setSending(true);
    try { await submit(text, files); }
    catch (failure) {
      if (!draft.text && !draft.attachments.length) {
        draft.attachments = files;
        draft.set(text);
      }
      actions.report(failure);
    } finally { setSending(false); }
  }
  function detect(el: HTMLTextAreaElement) {
    if (!mention) return;
    const start = el.selectionStart;
    const match = /(?:^|[^\p{L}\p{N}_@])(@(?:p|pi)?)$/iu.exec(el.value.slice(0, start));
    setMenu(match?.[1] ? start - match[1].length : undefined);
    setHighlighted(true);
  }
  function insert() {
    const el = area.current;
    if (!el || menu == null) return;
    const from = menu;
    draft.set(el.value.slice(0, from) + "@Pi " + el.value.slice(el.selectionEnd));
    setMenu(undefined);
    el.focus();
    const win = el.ownerDocument.defaultView;
    win?.requestAnimationFrame(() => el.setSelectionRange(from + 4, from + 4));
  }
  function add(files: File[]) {
    if (files.length) void draft.attach(files, actions);
  }
  return <div class="miao-composer" onDragOver={event => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); }}
    onDrop={event => {
      const images = Array.from(event.dataTransfer?.files ?? []).filter(file => file.type.startsWith("image/"));
      if (images.length) { event.preventDefault(); event.stopPropagation(); add(images); }
    }}>
    {!!draft.attachments.length && <div class="miao-files">{draft.attachments.map(file => <span key={file.path}><Icon name="clip" size={13} />{file.name}
      <button type="button" aria-label={"移除 " + file.name} onClick={() => draft.remove(file, actions)}>×</button></span>)}</div>}
    <div class="miao-composer-row">
      <button type="button" class="miao-icon-button" title="添加图片" aria-label="添加图片" onClick={() => picker.current?.click()} disabled={disabled || sending}><Icon name="clip" /></button>
      <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden ref={picker}
        onChange={event => { add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ""; }} />
      <textarea aria-label={placeholder} ref={area} rows={1} placeholder={placeholder} value={draft.text}
        disabled={disabled || (sending && !retainFocus)} readOnly={sending && retainFocus}
        aria-controls={menu != null ? menuId : undefined} aria-expanded={mention ? menu != null : undefined}
        onInput={event => { draft.set(event.currentTarget.value); detect(event.currentTarget); }}
        onBlur={() => setMenu(undefined)}
        onPaste={event => {
          const images = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith("image/"));
          if (images.length) { event.preventDefault(); event.stopPropagation(); add(images); }
        }}
        onKeyDown={event => {
          if (event.isComposing || event.keyCode === 229) return;
          if (menu != null && ["ArrowUp", "ArrowDown"].includes(event.key)) { event.preventDefault(); setHighlighted(true); return; }
          if (menu != null && event.key === "Escape") { event.stopPropagation(); setMenu(undefined); return; }
          if (menu != null && highlighted && event.key === "Enter" && !event.shiftKey) { event.preventDefault(); insert(); return; }
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); }
        }} />
      <button class="miao-send" type="button" title={busy ? "排队发送" : "发送"} aria-label={busy ? "排队发送" : "发送"} disabled={!enabled} onClick={() => {
        if (retainFocus) area.current?.focus({ preventScroll: true });
        void send();
      }}><Icon name="send" /></button>
    </div>
    {menu != null && <div class="miao-mention" id={menuId} role="listbox" aria-label="提及 Agent">
      <button type="button" role="option" aria-selected={highlighted} onMouseDown={event => event.preventDefault()} onClick={insert}>
        <Icon name="pi" /><span>@Pi</span><PiBadge state={piState} />
      </button>
    </div>}
  </div>;
}
