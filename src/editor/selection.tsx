import { tr } from "../i18n";
import { Icon } from "../ui/shared";
export type ToolbarPosition = { top: number; left: number };
export function SelectionToolbar({ placement, onSelect, onQuote, onWrite, rebind = false }: {
  placement: ToolbarPosition; onSelect: () => void; onQuote: () => void; onWrite?: () => void; rebind?: boolean
}) {
  return <div class="miao-selection-toolbar" style={{ top: placement.top, left: placement.left }}
    role="toolbar" onMouseDown={event => event.preventDefault()}>
    {rebind
      ? <button type="button" onClick={onSelect}><Icon name="chat" size={14} />{tr("绑定到此处", "Attach here")}</button>
      : <>
        <button type="button" onClick={onQuote}><Icon name="quote" size={14} />{tr("引用到对话", "Quote in chat")}</button>
        <button type="button" onClick={onSelect}><Icon name="chat" size={14} />{tr("评论", "Comment")}</button>
        {onWrite && <button type="button" onClick={onWrite}><Icon name="spark" size={14} />{tr("一起写", "Write together")}</button>}
      </>}
  </div>;
}
