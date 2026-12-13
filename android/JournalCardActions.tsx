import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowClockwise, BookOpenText, CaretLeft, Code, Copy, DotsThree, Eye, EyeSlash, MagicWand, NotePencil, Star, Trash, X } from "@phosphor-icons/react";
import "./journal-actions.css";

type Command = () => unknown;
type Panel = "original" | "more" | "source" | "trash";

export interface JournalCardActionsProps {
  title: string;
  original: string;
  markdown: string;
  busy: boolean;
  favorite: boolean;
  hidden: boolean;
  supplement?: ReactNode;
  onFavorite?: Command;
  onOrganize?: Command;
  onRefreshTitle?: Command;
  onVisibility?: Command;
  onTrash?: Command;
}

// The native Android Back button asks the web app which view should close.
export function dismissJournalSheet() {
  const dialog = document.querySelector<HTMLDialogElement>("dialog.journal-action-sheet[open]");
  if (!dialog) return false;
  dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
  return true;
}

export function JournalCardActions({
  title, original, markdown, busy, favorite, hidden, supplement,
  onFavorite, onOrganize, onRefreshTitle, onVisibility, onTrash,
}: JournalCardActionsProps) {
  const id = useId();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [editing, setEditing] = useState<boolean | null>(null);
  const [copyStatus, setCopyStatus] = useState("");
  const editor = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const dialog = sheet.current;
    if (!panel || !dialog) return;
    if (!dialog.open) dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-initial-focus]")?.focus({ preventScroll: true });
  }, [panel]);

  useEffect(() => {
    if (editing) editor.current?.querySelector("textarea")?.focus();
  }, [editing]);

  function open(panel: Panel, button: HTMLButtonElement) {
    opener.current = button;
    setCopyStatus("");
    setPanel(panel);
  }

  function back() {
    if (panel === "source" || panel === "trash") setPanel("more");
    else sheet.current?.close();
  }

  function execute(command: Command) {
    sheet.current?.close();
    // Both notebook adapters report mutation failures in the owning page.
    void Promise.resolve().then(command).catch(() => {});
  }

  async function copyOriginal() {
    try {
      await navigator.clipboard.writeText(original);
      setCopyStatus("已复制原文");
    } catch {
      setCopyStatus("未能复制，可长按原文选择文字。");
    }
  }

  const sheetTitle = panel === "original" ? "原文记录" : panel === "source" ? "Markdown 源码" : panel === "trash" ? "将笔记移到回收站？" : "笔记操作";
  return (
    <div className="journal-card-tools">
      <div className="journal-quick-actions" role="group" aria-label="笔记操作">
        <button type="button" aria-label="查看原文" onClick={e => open("original", e.currentTarget)}>
          <BookOpenText aria-hidden="true" /><span>原文</span>
        </button>
        {supplement && <button type="button" aria-expanded={!!editing} aria-controls={editing !== null ? id + "-editor" : undefined} onClick={() => setEditing(value => !value)}>
          <NotePencil aria-hidden="true" /><span>补充</span>
        </button>}
        {onFavorite && <button type="button" className="journal-quick-favorite" aria-label="收藏" aria-pressed={favorite} title={favorite ? "取消收藏" : "收藏"} disabled={busy} onClick={() => execute(onFavorite)}>
          <Star weight={favorite ? "fill" : "regular"} aria-hidden="true" /><span>{favorite ? "已收藏" : "收藏"}</span>
        </button>}
        <button type="button" className="journal-quick-more" aria-label="更多操作" aria-haspopup="dialog" aria-expanded={panel === "more" || panel === "source" || panel === "trash"} onClick={e => open("more", e.currentTarget)}>
          <DotsThree weight="bold" aria-hidden="true" /><span>更多</span>
        </button>
      </div>
      {supplement && editing !== null && <div className="journal-quick-editor" id={id + "-editor"} hidden={!editing} ref={editor}>{supplement}</div>}
      {panel && <dialog className="journal-action-sheet" aria-labelledby={id + "-title"} aria-describedby={title ? id + "-entry" : undefined} ref={sheet}
        onCancel={event => { event.preventDefault(); back(); }} onClose={() => { setPanel(null); opener.current?.focus({ preventScroll: true }); }}
        onClick={event => {
          if (event.target !== event.currentTarget) return;
          const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
          if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) event.currentTarget.close();
        }}>
        <header className="journal-sheet-header">
          {(panel === "source" || panel === "trash") && <button type="button" aria-label="返回更多操作" onClick={back}><CaretLeft aria-hidden="true" /></button>}
          <div><h2 id={id + "-title"} tabIndex={-1} data-initial-focus={panel !== "trash" || undefined}>{sheetTitle}</h2>
            {title && <p id={id + "-entry"}>{title}</p>}
          </div>
          <button type="button" aria-label="关闭" onClick={() => sheet.current?.close()}><X aria-hidden="true" /></button>
        </header>
        {panel === "more" && <div className="journal-sheet-options">
          {onOrganize && <button type="button" disabled={busy} onClick={() => execute(onOrganize)}><ArrowClockwise />重新整理</button>}
          {onRefreshTitle && <button type="button" disabled={busy} onClick={() => execute(onRefreshTitle)}><MagicWand />更新标题</button>}
          <button type="button" onClick={() => setPanel("source")}><Code />Markdown 源码</button>
          {onVisibility && <button type="button" disabled={busy} onClick={() => execute(onVisibility)}>{hidden ? <Eye /> : <EyeSlash />}{hidden ? "恢复显示" : "隐藏"}</button>}
          {onTrash && <div className="journal-sheet-danger"><button type="button" disabled={busy} onClick={() => setPanel("trash")}><Trash />移到回收站</button></div>}
        </div>}
        {(panel === "original" || panel === "source") && <div className="journal-sheet-reading">
          <pre className={panel === "source" ? "journal-source-text" : "journal-original-text"}>{panel === "source" ? markdown : original}</pre>
          {panel === "original" && <div className="journal-copy-row"><button type="button" onClick={() => void copyOriginal()}><Copy />复制原文</button><span role="status">{copyStatus}</span></div>}
        </div>}
        {panel === "trash" && <div className="journal-trash-confirm">
          <p>移入后可在 15 天内恢复。</p>
          <div><button type="button" data-initial-focus onClick={back}>取消</button><button type="button" className="confirm-trash" disabled={busy} onClick={() => { if (onTrash) execute(onTrash); }}>移到回收站</button></div>
        </div>}
      </dialog>}
    </div>
  );
}
