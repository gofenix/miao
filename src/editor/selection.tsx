import { Icon } from "../ui/shared";
export type ToolbarPosition = { top: number; left: number };
export function SelectionToolbar({ placement, onSelect }: {
  placement: ToolbarPosition; onSelect: () => void
}) {
  return <div class="miao-selection-toolbar" style={{ top: placement.top, left: placement.left }}
    role="toolbar" onMouseDown={event => event.preventDefault()}>
    <button type="button" onClick={onSelect}><Icon name="chat" size={14} />评论</button>
  </div>;
}
