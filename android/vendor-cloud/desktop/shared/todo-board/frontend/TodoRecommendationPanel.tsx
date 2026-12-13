import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowClockwise, ArrowRight, CaretDown, CaretUp, Check, Eye, EyeSlash, Sparkle } from "@phosphor-icons/react";
import { todoScrollBehavior } from "./TodoScrollNavigation";
import type { NotebookState } from "./types";
import { localRecommendations, recommendationContext, recommendationRevision, type Recommendation } from "../runtime/app/ai/todo-recommendations";

type FetchPicks = (column: string, zone: string, revision: string, signal: AbortSignal, refresh: boolean) =>
  Promise<{ revision?: string; picks: Recommendation[] | null }>;

type RecommendationProps = {
  state: NotebookState; day: string; column: string; fetchPicks?: FetchPicks;
  refreshRecords?: () => Promise<boolean>; refreshDisabled?: boolean;
  controlsTarget: HTMLElement | null; visibilityKey?: string;
  defaultCollapsed?: boolean;
};

function currentTimeSlot(): { bucket: string; label: string } {
  const h = new Date().getHours();
  if (h >= 5 && h < 12) return { bucket: "morning", label: "上午" };
  if (h >= 12 && h < 18) return { bucket: "afternoon", label: "下午" };
  if (h >= 18 && h < 23) return { bucket: "evening", label: "晚上" };
  return { bucket: "late_night", label: "深夜" };
}

export function TodoRecommendationPanel({
  state, day, column, fetchPicks, refreshRecords, refreshDisabled, controlsTarget,
  visibilityKey = "mainline-notebook.todo-recommendations-visible",
  defaultCollapsed = false,
}: RecommendationProps) {
  const panelId = useId();
  const [visible, setVisible] = useState(() => {
    try { return localStorage.getItem(visibilityKey) !== "hidden"; }
    catch { return true; }
  });
  const [expanded, setExpanded] = useState(!defaultCollapsed);
  useEffect(() => {
    setExpanded(!defaultCollapsed);
  }, [defaultCollapsed]);

  const [interacted, setInteracted] = useState(false);
  const [refreshNumber, setRefreshNumber] = useState(0);
  const completedRefresh = useRef(0);
  const [readingRecords, setReadingRecords] = useState(false);
  const [cachedRecords, setCachedRecords] = useState(false);
  const [phase, setPhase] = useState<"idle" | "loading" | "updated" | "fallback">("idle");
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const slot = useMemo(() => currentTimeSlot(), [day, refreshNumber]);

  const snoozeKey = `${visibilityKey}:snooze:${day}:${slot.bucket}`;
  const [snoozedIds, setSnoozedIds] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(snoozeKey) || "[]");
      return Array.isArray(saved) ? saved : [];
    } catch { return []; }
  });
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(snoozeKey) || "[]");
      setSnoozedIds(Array.isArray(saved) ? saved : []);
    } catch { setSnoozedIds([]); }
  }, [snoozeKey]);

  const snoozeTodo = (id: string) => {
    setSnoozedIds(prev => {
      const next = prev.includes(id) ? prev : [...prev, id];
      try { localStorage.setItem(snoozeKey, JSON.stringify(next)); } catch {}
      return next;
    });
  };
  const restoreSnoozed = () => {
    setSnoozedIds([]);
    try { localStorage.removeItem(snoozeKey); } catch {}
  };

  const { dailyTasks, tasks } = state;
  const effectiveColumn = column === "__unassigned__" ? "*" : column;
  const filteredDaily = useMemo(() => {
    const snoozeSet = new Set(snoozedIds);
    return dailyTasks.filter(t => {
      if (snoozeSet.has(t.id)) return false;
      if (column === "__unassigned__") return !t.todoColumn?.id;
      return true;
    });
  }, [dailyTasks, snoozedIds, column]);

  const context = useMemo(
    () => (visible ? recommendationContext({ dailyTasks: filteredDaily, tasks }, day, effectiveColumn, zone) : null),
    [visible, filteredDaily, tasks, day, effectiveColumn, zone],
  );
  const local = useMemo(() => (context ? localRecommendations(context) : []), [context]);
  const snapshot = useMemo(() => (context ? JSON.stringify(context) : ""), [context]);
  const enabled = Boolean(fetchPicks && state.todoRecommendationModelAvailable && context?.candidates.length);
  const [model, setModel] = useState<{ snapshot: string; picks: Recommendation[] } | null>(null);

  function show(next: boolean) {
    setVisible(next);
    if (next) setExpanded(true);
    setInteracted(true);
    setPhase("idle");
    try { localStorage.setItem(visibilityKey, next ? "shown" : "hidden"); }
    catch { /* ignore */ }
  }
  async function refresh() {
    if (!visible) show(true);
    setExpanded(true);
    setInteracted(true);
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
        const result = await fetchPicks(effectiveColumn, zone, revision, controller.signal, manual);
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
    const timer = window.setTimeout(() => { void update(); }, manual ? 0 : 500);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [visible, readingRecords, refreshNumber, enabled, snapshot, effectiveColumn, zone, fetchPicks]);

  useEffect(() => {
    if (phase !== "updated" && phase !== "fallback") return;
    const timer = window.setTimeout(() => setPhase("idle"), 2400);
    return () => window.clearTimeout(timer);
  }, [phase, refreshNumber]);

  const modelReady = enabled && model?.snapshot === snapshot;
  const picks = modelReady ? model.picks : local;
  const byId = new Map(context?.candidates.map(t => [t.id, t]));
  const validPicks = picks.filter(p => byId.has(p.todoId));
  const topTodo = validPicks[0] ? byId.get(validPicks[0].todoId) : null;

  const locate = (id: string) => {
    const row = document.getElementById("today-todo-" + id);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "center", behavior: todoScrollBehavior() });
  };

  return <>
    {visible && !expanded && topTodo && (
      <button
        type="button"
        className="ai-compact-bar"
        aria-expanded="false"
        aria-controls={panelId}
        onClick={() => setExpanded(true)}
      >
        <span className="ai-compact-badge"><Sparkle size={13} weight="fill" />推荐先做</span>
        <span className="ai-compact-title">{topTodo.title}</span>
        {validPicks.length > 1 && <small className="ai-compact-count">等 {validPicks.length} 项</small>}
        <CaretDown size={15} className="ai-compact-caret" aria-hidden="true" />
      </button>
    )}

    <section id={panelId} className="todo-recommendations" aria-label="推荐先做" hidden={!visible || !expanded || (!validPicks.length && !interacted && !snoozedIds.length)}>
      <header>
        <div className="todo-rec-head-left">
          <h2><Sparkle size={14} weight="fill" aria-hidden="true" /> 推荐先做</h2>
          <small>{modelReady ? "AI 排序" : "智能建议"} · {slot.label}{cachedRecords ? " · 已保存" : ""}</small>
        </div>
        <div className="todo-rec-head-right">
          {snoozedIds.length > 0 && (
            <button type="button" className="todo-rec-restore" onClick={restoreSnoozed}>
              恢复 {snoozedIds.length} 项
            </button>
          )}
          <button
            type="button"
            className="todo-rec-icon-btn"
            aria-label="刷新推荐"
            disabled={refreshDisabled || readingRecords || (phase === "loading" && refreshNumber !== completedRefresh.current)}
            onClick={refresh}
          >
            {phase === "updated" ? <Check size={14} /> : <ArrowClockwise size={14} className={phase === "loading" ? "is-spinning" : ""} />}
          </button>
          <button type="button" className="todo-rec-collapse" aria-label="收起推荐" onClick={() => setExpanded(false)}>
            收起 <CaretUp size={13} aria-hidden="true" />
          </button>
        </div>
      </header>
      {validPicks.length > 0 ? <ol>{validPicks.map(pick => {
        const todo = byId.get(pick.todoId);
        if (!todo) return null;
        const cleanTitle = todo.title.trim();
        let summary = `${pick.nextStep.replace(/[。，；;]+$/, "")}。${pick.reason.replace(/[。]+$/, "")}。`;
        if (summary.startsWith(cleanTitle + "。")) {
          summary = summary.slice(cleanTitle.length + 1).trim();
        }
        return <li key={todo.id}>
          <button type="button" className="todo-rec-link" aria-label={`定位待办：${todo.title}`} onClick={() => locate(todo.id)}>
            <strong>{todo.title}</strong>
            {todo.todoColumn?.name && <span className="todo-rec-col">{todo.todoColumn.name}</span>}
          </button>
          {summary && <p>{summary}</p>}
          <div className="todo-rec-footer">
            <button type="button" className="todo-rec-go" onClick={() => locate(todo.id)}>去处理 <ArrowRight size={12} aria-hidden="true" /></button>
            <button type="button" className="todo-rec-snooze" onClick={() => snoozeTodo(todo.id)}>先不做</button>
          </div>
        </li>;
      })}</ol> : <p role="status">{phase === "loading" ? "正在查看当前待办…" : "当前列表暂无优先推荐的待办。"}</p>}
    </section>
  </>;
}
