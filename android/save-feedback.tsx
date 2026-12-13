import React, { useCallback, useEffect, useState } from "react";

type Notice = { text: string } | null;
type SyncSummary = {
  initial: boolean;
  added: number;
  updated: number;
  removed: number;
  columnsChanged: boolean;
  addedByCollection: Record<string, number>;
};

export function useSaveNotice() {
  const [notice, setNotice] = useState<Notice>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 3800);
    return () => clearTimeout(timer);
  }, [notice]);
  const notify = useCallback((text: string) => setNotice(text ? { text } : null), []);
  return [notice, notify] as const;
}

export function SaveNotice({ notice, onUndo }: { notice: Notice; onUndo?: (() => void) | null }) {
  if (!notice?.text) return <div className="phone-save-notice" role="status" aria-live="polite" aria-atomic="true" />;
  return (
    <div className="phone-save-notice is-visible" role="status" aria-live="polite" aria-atomic="true">
      <span>{notice.text}</span>
      {onUndo && (
        <button type="button" className="notice-undo-btn" onClick={onUndo}>
          撤销
        </button>
      )}
    </div>
  );
}

export function syncMessage(summary: SyncSummary, uploaded = 0) {
  const parts = [];
  if (uploaded) parts.push("已上传 " + uploaded + " 项修改");
  if (summary.added) {
    const labels = { daily_tasks: "项待办", captures: "条记录", day_records: "篇小记", tasks: "项任务" };
    const additions = Object.entries(labels)
      .filter(([key]) => summary.addedByCollection[key])
      .map(([key, label]) => summary.addedByCollection[key] + " " + label);
    parts.push((summary.initial ? "已载入 " : "新增 ") + additions.join("、"));
  }
  if (summary.updated) parts.push("更新 " + summary.updated + " 条");
  if (summary.removed) parts.push("移除 " + summary.removed + " 条");
  if (summary.columnsChanged) parts.push("分栏已更新");
  return parts.join(" · ") || "已同步，没有新变化";
}

export function savedMessage(
  action: string,
  result?: { created?: unknown[] } | null,
  payload: Record<string, unknown> = {},
  autoMatchedColumn = "",
) {
  if (action === "todayTodo.add") {
    const count = result?.created?.length;
    const base = Number.isInteger(count) ? "已加入 " + count + " 项待办" : "待办已保存";
    return autoMatchedColumn ? `${base} · 自动归入「${autoMatchedColumn}」` : base;
  }
  const labels: Record<string, string> = {
    "journal.create": "灵感已保存",
    "capture.add": "灵感已保存",
    "journal.append": "补充已保存",
    "diary.appendInput": "已写入小记",
    "diary.organizeInput": "已写入小记",
    "todayTodo.complete": "已完成一项待办",
    "todayTodo.reopen": "待办已重新打开",
    "todayTodo.setPin": payload.pinned ? "已置顶" : "已取消置顶",
    "todayTodo.defer": "已推迟到明天",
    "todayTodo.delete": "已移到回收站",
    "todayTodo.assignColumn": (payload.todoColumn as { name?: string } | null)?.name
      ? `已移入「${(payload.todoColumn as { name: string }).name}」`
      : "已设为无分栏",
    "todayTodo.reorder": "顺序已调整",
    "todayTodo.commentAdd": "待办笔记已保存",
    "capture.setFavorite": payload.favorited ? "已收藏" : "已取消收藏",
    "capture.hide": "已隐藏，可在隐藏记录里查看",
    "capture.restoreHidden": "已恢复显示",
    "capture.delete": "已移到回收站",
    "capture.trash": "已移到回收站",
  };
  return labels[action] || "修改已保存";
}
