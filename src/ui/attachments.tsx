import { createPortal } from "preact/compat";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Attachment } from "../core/types";
import { Icon, type UIActions } from "./shared";

type Props = {
  files: Attachment[];
  preview: UIActions["preview"];
  size?: "draft" | "queue" | "sent";
  remove?: (file: Attachment) => void;
};

export function Attachments({ files, preview, size = "sent", remove }: Props) {
  const [open, setOpen] = useState<{ index: number; doc: Document }>();
  const urls = useMemo(() => files.map(file => preview?.(file.path)), [files, preview]);
  const shown = size === "queue" ? files.slice(0, 1) : files;
  const extra = size === "queue" ? Math.max(0, files.length - 1) : 0;
  return <div class={"miao-thumbnails is-" + size}>
    {shown.map((file, i) => <div key={file.path}>
      {urls[i] ? <button type="button" class="miao-thumbnail"
        aria-label={"查看图片 " + (i + 1) + " · " + file.name}
        onClick={event => {
          event.stopPropagation();
          setOpen({ index: i, doc: event.currentTarget.ownerDocument });
        }}>
        <img loading="lazy" decoding="async" src={urls[i]} alt={file.name}
          onError={event => { event.currentTarget.hidden = true; }}
          onLoad={event => { event.currentTarget.hidden = false; }} />
        <span>{file.name}</span>
      </button> : <span aria-label={file.name}><Icon name="clip" /></span>}
      {extra > 0 && i === 0 && <span class="miao-thumb-more" aria-label={"还有 " + extra + " 张"}>+{extra}</span>}
      {remove && <button type="button" class="miao-remove-image" aria-label={"移除 " + file.name}
        onClick={() => remove(file)}>×</button>}
    </div>)}
    {open && files[open.index] && createPortal(<Viewer files={files} urls={urls} initial={open.index}
      close={() => setOpen(undefined)} />, open.doc.body)}
  </div>;
}

function Viewer({ files, urls, initial, close }: {
  files: Attachment[]; urls: (string | undefined)[]; initial: number; close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState(initial);
  const [zoom, setZoom] = useState(false);
  const [failed, setFailed] = useState(false);
  const file = files[index]!;
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.focus({ preventScroll: true });
    return () => dialog.close();
  }, []);
  const move = (delta: number) => {
    if (index + delta < 0 || index + delta >= files.length) return;
    ref.current?.focus({ preventScroll: true });
    setZoom(false);
    setFailed(false);
    setIndex(index + delta);
  };
  return <dialog class="miao-image-viewer" ref={ref} tabIndex={-1} aria-label="图片预览"
    onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === "Escape") { event.preventDefault(); close(); }
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        move(event.key === "ArrowLeft" ? -1 : 1);
      }
    }}>
    <div class="miao-viewer-bar">
      <span>{file.name}</span>
      {files.length > 1 && <>
        <button type="button" aria-label="上一张" disabled={!index} onClick={() => move(-1)}><Icon name="back" /></button>
        <small aria-live="polite">{index + 1} / {files.length}</small>
        <button type="button" aria-label="下一张" disabled={index === files.length - 1} onClick={() => move(1)}><Icon name="chevron" /></button>
      </>}
      <button type="button" aria-label="关闭预览" onClick={close}><Icon name="close" size={19} /></button>
    </div>
    <div key={file.path} class="miao-viewer-stage" onClick={event => { if (event.target === event.currentTarget) close(); }}>
      {failed || !urls[index] ? <p role="status">无法打开图片，附件可能已被移动或删除。</p> :
        <button type="button" class={zoom ? "is-zoomed" : ""} aria-label={zoom ? "适应窗口" : "查看原图"}
          onClick={() => setZoom(!zoom)}>
          <img src={urls[index]} alt={file.name} onError={() => setFailed(true)} />
        </button>}
    </div>
  </dialog>;
}
