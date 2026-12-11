import type { Range } from "../core/types";
import { Icon } from "../ui/shared";
export type ToolbarPosition = { range: Range; top: number; left: number };
export function SelectionToolbar({ placement, onSelect }: {
  placement: ToolbarPosition; onSelect: (range: Range, ask: boolean) => void
}) {
  return <div class="miao-selection-toolbar" style={{ top: placement.top, left: placement.left }}
    role="toolbar" aria-label="选区操作" onMouseDown={event => event.preventDefault()}>
    <button type="button" onClick={() => onSelect(placement.range, false)}><Icon name="chat" size={14} />添加评论</button>
    <button type="button" onClick={() => onSelect(placement.range, true)}><Icon name="pi" size={14} />问 Pi</button>
  </div>;
}
