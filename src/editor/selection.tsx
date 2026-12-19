import { Icon } from "../ui/shared";
export type ToolbarPosition = { top: number; left: number };
export function SelectionToolbar({ placement, onSelect, onQuote, selectLabel = "评论" }: {
  placement: ToolbarPosition; onSelect: () => void; onQuote: () => void; selectLabel?: string
}) {
  return <div class="miao-selection-toolbar" style={{ top: placement.top, left: placement.left }}
    role="toolbar" onMouseDown={event => event.preventDefault()}>
    <button type="button" onClick={onQuote}><Icon name="quote" size={14} />引用</button>
    <button type="button" onClick={onSelect}><Icon name="chat" size={14} />{selectLabel}</button>
  </div>;
}
