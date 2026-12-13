import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowClockwise, ArrowCounterClockwise, ArrowRight, Check, Eye, EyeSlash, Target } from "@phosphor-icons/react";
import { todoScrollBehavior } from "./TodoScrollNavigation";
import type { NotebookState } from "./types";
import {
  formatRecommendationLine,
  localRecommendations,
  recommendationContext,
  recommendationRevision,
  resolveTimeSlot,
  type Recommendation,
  type TimeBucket,
} from "../runtime/app/ai/todo-recommendations";

type FetchPicks = (
  column: string,
  zone: string,
  revision: string,
  signal: AbortSignal,
  refresh: boolean,
  extra?: { timeBucket?: string; snoozedIds?: string[] },
) => Promise<{ revision?: string; picks: Recommendation[] | null }>;

type RecommendationProps = {
  state: NotebookState;
  day: string;
  column: string;
  fetchPicks?: FetchPicks;
  refreshRecords?: () => Promise<boolean>;
  refreshDisabled?: boolean;
  controlsTarget: HTMLElement | null;
  visibilityKey?: string;
  snoozeStorageKey?: string;
  onSaveFocus?: (focus: string) => Promise<unknown>;
  onOpenSettings?: () => void;
};

function readSnoozedSlot(storageKey: string, slotKey: string): string[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { slotKey?: string; ids?: unknown };
    if (parsed?.slotKey !== slotKey || !Array.isArray(parsed.ids)) return [];
    return parsed.ids.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

function writeSnoozedSlot(storageKey: string, slotKey: string, ids: string[]) {
  try {
    if (!ids.length) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, JSON.stringify({ slotKey, ids }));
  } catch { /* Ignore storage quota errors */ }
}

export function TodoRecommendationPanel({
  state,
  day,
  column,
  fetchPicks,
  refreshRecords,
  refreshDisabled,
  controlsTarget,
  visibilityKey = "mainline-notebook.todo-recommendations-visible",
  snoozeStorageKey = "mainline-notebook.todo-recommendations-snoozed",
  onSaveFocus,
  onOpenSettings,
}: RecommendationProps) {
  const panelId = useId();
  const [visible, setVisible] = useState(() => {
    try { return localStorage.getItem(visibilityKey) !== "hidden"; }
    catch { return true; }
  });
  const [interacted, setInteracted] = useState(false);
  const [refreshNumber, setRefreshNumber] = useState(0);
  const completedRefresh = useRef(0);
  const [readingRecords, setReadingRecords] = useState(false);
  const [cachedRecords, setCachedRecords] = useState(false);
  const [phase, setPhase] = useState<"idle" | "loading" | "updated" | "fallback">("idle");

  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [timeSlot, setTimeSlot] = useState(() => resolveTimeSlot(zone));

  useEffect(() => {
    const timer = window.setInterval(() => {
      const next = resolveTimeSlot(zone);
      setTimeSlot(prev => prev.bucket === next.bucket ? prev : next);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [zone]);

  const slotKey = `${day}:${timeSlot.bucket}`;
  const [snoozedState, setSnoozedState] = useState<{ slotKey: string; ids: string[] }>(() => ({
    slotKey,
    ids: readSnoozedSlot(snoozeStorageKey, slotKey),
  }));

  useEffect(() => {
    setSnoozedState(prev => prev.slotKey === slotKey ? prev : { slotKey, ids: readSnoozedSlot(snoozeStorageKey, slotKey) });
  }, [slotKey, snoozeStorageKey]);

  const snoozedIds = useMemo(() => {
    const rawIds = snoozedState.slotKey === slotKey ? snoozedState.ids : [];
    if (!rawIds.length) return [];
    const activeTodoIds = new Set(
      state.dailyTasks
        .filter(t => t.entryKind === "today_todo" && t.date === day && t.status === "planned" && !t.deletedAt && !t.trashedAt && (column === "*" || t.todoColumn?.id === column))
        .map(t => t.id),
    );
    return rawIds.filter(id => activeTodoIds.has(id));
  }, [snoozedState, slotKey, state.dailyTasks, day, column]);

  const snoozeItem = (todoId: string) => {
    setInteracted(true);
    setSnoozedState(prev => {
      const current = prev.slotKey === slotKey ? prev.ids : [];
      const next = current.includes(todoId) ? current : [...current, todoId];
      writeSnoozedSlot(snoozeStorageKey, slotKey, next);
      return { slotKey, ids: next };
    });
  };

  const restoreSnoozed = () => {
    setInteracted(true);
    writeSnoozedSlot(snoozeStorageKey, slotKey, []);
    setSnoozedState({ slotKey, ids: [] });
  };

  const savedFocus = state.settings.recommendationFocus || "";
  const [editingFocus, setEditingFocus] = useState(false);
  const [focusDraft, setFocusDraft] = useState(savedFocus);
  const [savingFocus, setSavingFocus] = useState(false);

  useEffect(() => {
    if (!editingFocus) setFocusDraft(savedFocus);
  }, [savedFocus, editingFocus]);

  async function commitFocus(nextFocus: string) {
    const cleaned = nextFocus.trim().slice(0, 160);
    setEditingFocus(false);
    if (!onSaveFocus || cleaned === savedFocus) return;
    setSavingFocus(true);
    try {
      await onSaveFocus(cleaned);
    } finally {
      setSavingFocus(false);
    }
  }

  const { dailyTasks, tasks, settings } = state;
  const timeBucket: TimeBucket = timeSlot.bucket;
  const context = useMemo(
    () => visible ? recommendationContext({ dailyTasks, tasks, settings }, day, column, zone, { timeBucket, snoozedIds }) : null,
    [visible, dailyTasks, tasks, settings, day, column, zone, timeBucket, snoozedIds],
  );
  const local = useMemo(() => context ? localRecommendations(context) : [], [context]);
  const snapshot = useMemo(() => context ? JSON.stringify(context) : "", [context]);
  const enabled = Boolean(fetchPicks && state.todoRecommendationModelAvailable && context?.candidates.length);
  const [model, setModel] = useState<{ snapshot: string; picks: Recommendation[] } | null>(null);

  function show(next: boolean) {
    setVisible(next);
    setInteracted(true);
    setPhase("idle");
    try { localStorage.setItem(visibilityKey, next ? "shown" : "hidden"); }
    catch { /* The toggle still works when storage is unavailable. */ }
  }

  async function refresh() {
    if (!visible) show(true);
    setInteracted(true);
    if (snoozedIds.length) {
      writeSnoozedSlot(snoozeStorageKey, slotKey, []);
      setSnoozedState({ slotKey, ids: [] });
    }
    setPhase("loading");
    if (refreshRecords) {
      setReadingRecords(true);
      try { setCachedRecords(!await refreshRecords()); }
      catch { setCachedRecords(true); }
      finally { setReadingRecords(false); }
    }
    setRefreshNumber(n => n + 1);
  }

  useEffect(() => {
    if (!visible || readingRecords) return;
    const manual = refreshNumber !== completedRefresh.current;
    if (!enabled || !fetchPicks) {
      completedRefresh.current = refreshNumber;
      setPhase(manual ? "updated" : "idle");
      return;
    }
    const controller = new AbortController();
    const update = async () => {
      setPhase("loading");
      try {
        const revision = await recommendationRevision(snapshot);
        if (controller.signal.aborted) return;
        const result = await fetchPicks(
          column,
          zone,
          revision,
          controller.signal,
          manual,
          { timeBucket, ...(snoozedIds.length ? { snoozedIds } : {}) },
        );
        if (controller.signal.aborted) return;
        if (result.revision === revision && Array.isArray(result.picks)) {
          setModel({ snapshot, picks: result.picks });
          completedRefresh.current = refreshNumber;
          setPhase(manual ? "updated" : "idle");
          return;
        }
      } catch {
        if (controller.signal.aborted) return;
      }
      setModel(null);
      completedRefresh.current = refreshNumber;
      setPhase(manual ? "fallback" : "idle");
    };
    const timer = window.setTimeout(() => { void update(); }, manual ? 0 : 350);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [visible, readingRecords, refreshNumber, enabled, snapshot, column, zone, timeBucket, snoozedIds, fetchPicks]);

  useEffect(() => {
    if (phase !== "updated" && phase !== "fallback") return;
    const timer = window.setTimeout(() => setPhase("idle"), 2400);
    return () => window.clearTimeout(timer);
  }, [phase, refreshNumber]);

  const modelReady = enabled && model?.snapshot === snapshot;
  const picks = modelReady ? model.picks : local;
  const byId = new Map(context?.candidates.map(t => [t.id, t]));
  const locate = (id: string) => {
    const row = document.getElementById("today-todo-" + id);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "center", behavior: todoScrollBehavior() });
  };

  const hasVisibleContent = picks.length > 0 || snoozedIds.length > 0 || interacted || Boolean(savedFocus) || editingFocus;

  return <>
    {controlsTarget && createPortal(<span className="todo-recommend-tools" role="group" aria-label="推荐设置">
      <button type="button" aria-pressed={visible} aria-controls={panelId} title={visible ? "隐藏 AI 推荐" : "显示 AI 推荐"} onClick={() => show(!visible)}>
        {visible ? <Eye size={14} aria-hidden="true" /> : <EyeSlash size={14} aria-hidden="true" />}AI 推荐
      </button>
      <button type="button" className="todo-recommend-refresh" aria-label="刷新推荐" aria-controls={panelId}
        title={visible ? "读取最新待办并重新推荐（同时恢复暂缓项）" : "显示并刷新推荐"} disabled={refreshDisabled || readingRecords || (phase === "loading" && refreshNumber !== completedRefresh.current)} onClick={refresh}>
        {phase === "updated" ? <Check size={14} aria-hidden="true" /> : <ArrowClockwise size={14} aria-hidden="true" />}
        <span aria-live="polite">{phase === "loading" ? "排序中" : phase === "updated" ? "已刷新" : "刷新推荐"}</span>
      </button>
    </span>, controlsTarget)}
    <section id={panelId} className="todo-recommendations" aria-label="推荐先做" hidden={!visible || !hasVisibleContent}>
      <header className="todo-recommendations-header">
        <div className="todo-recommendations-title-group">
          <h2>推荐先做</h2>
          <small>
            {modelReady
              ? `AI 排序 · ${timeSlot.label.slice(0, 2)}`
              : phase === "loading" && enabled
                ? "AI 正在排优先级…"
                : phase === "fallback"
                  ? "AI 暂不可用 · 本地排序"
                  : `本地排序 · ${timeSlot.label.slice(0, 2)}`}
            {cachedRecords ? " · 按已保存待办" : ""}
          </small>
          {!state.status.deepseekConfigured && onOpenSettings && (
            <button type="button" className="todo-recommend-inline-link" onClick={onOpenSettings}>
              去配 API Key
            </button>
          )}
        </div>
        <div className="todo-recommendations-actions">
          {snoozedIds.length > 0 && (
            <button
              type="button"
              className="todo-recommend-restore"
              title="恢复当前时段所有点过「先不做」的事项"
              onClick={restoreSnoozed}
            >
              <ArrowCounterClockwise size={12} aria-hidden="true" />
              已暂缓 {snoozedIds.length} 项 · 恢复
            </button>
          )}
          {onSaveFocus && (
            <button
              type="button"
              className={`todo-recommend-focus-pill ${savedFocus ? "has-focus" : ""}`}
              title="告诉 AI 你当下的核心重心（如：这周保论文初稿）"
              disabled={savingFocus}
              onClick={() => {
                setFocusDraft(savedFocus);
                setEditingFocus(v => !v);
              }}
            >
              <Target size={12} aria-hidden="true" />
              <span>{savedFocus ? `重心：${savedFocus}` : "当前重心"}</span>
            </button>
          )}
        </div>
      </header>

      {editingFocus && onSaveFocus && (
        <form
          className="todo-recommend-focus-bar"
          onSubmit={e => {
            e.preventDefault();
            void commitFocus(focusDraft);
          }}
        >
          <input
            type="text"
            value={focusDraft}
            maxLength={160}
            autoFocus
            placeholder="一句话告诉 AI 近期主线重心，如：这周全力保论文初稿，琐事靠后"
            onChange={e => setFocusDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Escape") setEditingFocus(false);
            }}
          />
          <button type="submit" className="todo-recommend-focus-save">保存</button>
          {savedFocus && (
            <button type="button" className="todo-recommend-focus-clear" onClick={() => void commitFocus("")}>
              清空
            </button>
          )}
          <button type="button" className="todo-recommend-focus-cancel" onClick={() => setEditingFocus(false)}>
            取消
          </button>
        </form>
      )}

      {picks.length > 0 ? <ol>{picks.map(pick => {
        const todo = byId.get(pick.todoId);
        if (!todo) return null;
        return <li key={todo.id}>
          <div className="todo-recommend-item-head">
            <button type="button" className="todo-recommend-locate" aria-label={`定位待办：${todo.title}`} onClick={() => locate(todo.id)}>
              <strong>{todo.title}</strong>
              {todo.columnName && column === "*" && <em className="todo-recommend-col-tag">{todo.columnName}</em>}
              <ArrowRight size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="todo-recommend-snooze"
              title={`当前${timeSlot.label.slice(0, 2)}暂时跳过，换下一件顶上（不改动原待办，随时可点上方恢复）`}
              onClick={() => snoozeItem(todo.id)}
            >
              先不做
            </button>
          </div>
          <p className="todo-recommend-subtext">{formatRecommendationLine(todo.title, pick)}</p>
        </li>;
      })}</ol> : <p className="todo-recommend-empty" role="status">
        {phase === "loading"
          ? "正在分析当前待办优先级…"
          : snoozedIds.length > 0
            ? "其余候选暂无紧迫重点，可点击右上角「恢复」查看刚才暂缓的事项。"
            : "当前列表暂无需要优先突出的紧迫事项，可按自己的节奏推进。"}
      </p>}
    </section>
  </>;
}
