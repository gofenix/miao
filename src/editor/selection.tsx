import { Icon } from "../ui/shared";
export type ToolbarPosition = { top: number; left: number };
export function SelectionToolbar({ placement, onSelect, onQuote, onWrite, selectLabel = "评论" }: {
  placement: ToolbarPosition; onSelect: () => void; onQuote: () => void; onWrite?: () => void; selectLabel?: string
}) {
  const rebind = selectLabel === "绑定到此处" || selectLabel === "重新绑定";
  return <div class="miao-selection-toolbar" style={{ top: placement.top, left: placement.left }}
    role="toolbar" onMouseDown={event => event.preventDefault()}>
    {rebind
      ? <button type="button" onClick={onSelect}><Icon name="chat" size={14} />绑定到此处</button>
      : <>
        <button type="button" onClick={onQuote}><Icon name="quote" size={14} />引用到对话</button>
        <button type="button" onClick={onSelect}><Icon name="chat" size={14} />{selectLabel}</button>
        {onWrite && <button type="button" onClick={onWrite}><Icon name="spark" size={14} />一起写</button>}
      </>}
  </div>;
}
