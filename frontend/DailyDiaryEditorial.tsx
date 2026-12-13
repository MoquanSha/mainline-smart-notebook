import { useMemo, useState } from "react";
import {
  ArchiveBoxIcon as ArchiveBox,
  ArrowRight,
  CaretDown,
  Check,
  CheckCircle,
  Circle,
  CircleNotch,
  Clock,
  MagicWand,
  NotePencil,
  Plus,
  Sparkle,
  X,
} from "@phosphor-icons/react";
import type { DailyPeriodSummary, DayRecord } from "./types";
import "./diary-editorial.css";

export interface ParsedSummaryRow {
  topic: string;
  tools: string[];
  body: string;
  accentIndex: number;
}

const TOOL_TONE_RULES: Array<[RegExp, string]> = [
  [/gemini|antigravity/i, "gemini"],
  [/claude/i, "claude"],
  [/codex|openai|gpt/i, "codex"],
  [/deepseek/i, "deepseek"],
];

export function toolTone(label: string): string {
  for (const [re, tone] of TOOL_TONE_RULES) {
    if (re.test(label)) return tone;
  }
  return "neutral";
}

export function parseStructuredSummary(summary?: string): {
  structured: ParsedSummaryRow[];
  plainParagraphs: string[];
} {
  const raw = (summary || "").trim();
  if (!raw) return { structured: [], plainParagraphs: [] };
  const paragraphs = raw
    .split(/\n+/)
    .map((line) => line.replace(/^[-*•]\s*/, "").trim())
    .filter(Boolean);

  const parsed: ParsedSummaryRow[] = [];
  let explicitToolCount = 0;

  for (let i = 0; i < paragraphs.length; i++) {
    const p = paragraphs[i];
    const match = /^([^：:]{1,24}?)(?:[（(]([^）)]{1,36})[）)])?\s*[：:]\s*(.+)$/.exec(p);
    if (!match) continue;
    const topic = match[1].trim();
    const rawTools = (match[2] || "").trim();
    const body = match[3].trim();
    if (!topic || topic.length > 18 || !body) continue;
    const tools = rawTools
      ? rawTools
          .split(/[/、,+，]+/)
          .map((t) => t.trim())
          .filter(Boolean)
          .slice(0, 4)
      : [];
    if (tools.length) explicitToolCount++;
    parsed.push({ topic, tools, body, accentIndex: parsed.length % 6 });
  }

  const useStructured =
    parsed.length === paragraphs.length &&
    (parsed.length >= 2 || explicitToolCount >= 1);

  if (useStructured) {
    return { structured: parsed, plainParagraphs: [] };
  }
  return { structured: [], plainParagraphs: paragraphs };
}

export function isMeaningfulHeadline(headline?: string): boolean {
  const clean = (headline || "").trim();
  if (!clean) return false;
  return !["今日小记", "当天回顾", "今天的小记", "每日小记"].includes(clean);
}

function periodRange(p: DailyPeriodSummary): string {
  if (!p.startTime && !p.endTime) return "";
  if (!p.endTime || p.startTime === p.endTime) return p.startTime || p.endTime || "";
  return `${p.startTime} – ${p.endTime}`;
}

function statusMeta(status?: string): { label: string; cls: string } {
  if (status === "completed") return { label: "已闭环", cls: "is-completed" };
  if (status === "blocked") return { label: "待解锁", cls: "is-blocked" };
  return { label: "推进中", cls: "is-progress" };
}

function updateSourceLabel(day?: DayRecord): string {
  if (!day?.synthesisUpdatedAt) return "等待晚间整理";
  const dt = new Date(day.synthesisUpdatedAt);
  const hh = Number.isNaN(dt.getTime()) ? "" : `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
  const isEvening = !Number.isNaN(dt.getTime()) && dt.getHours() >= 20;
  const tag = day.synthesisSource === "llm" ? (isEvening ? "AI 晚间整理" : "AI 整理") : "基础整理";
  return hh ? `${tag} · ${hh} 更新` : tag;
}

export interface DailyDiaryEditorialProps {
  today: string;
  todayLabel: { full: string; week: string };
  day?: DayRecord;
  newTodos: Array<{ id: string; title: string; date: string; todoColumn?: { name?: string; color?: string } }>;
  completedTodos: Array<{ id: string; title: string; completedAt?: string; todoColumn?: { name?: string; color?: string } }>;
  todoNotes: Array<{ todo: { id: string; title: string }; comment: { id: string; content: string; createdAt: string } }>;
  codexSessionCount: number;
  codexResults: string[];
  pastDiaryDays: DayRecord[];
  manualDiaryText: string;
  organizingManualDiary: boolean;
  onUpdateManualText: (value: string) => void;
  onOrganizeManual: () => void;
  onRebuild: () => void;
  formatDay: (date: string) => { monthDay: string; week: string; full: string };
  formatShortDate: (date: string) => string;
  formatTime: (iso: string) => string;
  formatDateTime: (iso: string) => string;
  compactExcerpt: (text: string, max: number) => string;
  legacyPlansSlot: React.ReactNode;
}

export function DailyDiaryEditorial({
  today,
  todayLabel,
  day,
  newTodos,
  completedTodos,
  todoNotes,
  codexSessionCount,
  codexResults,
  pastDiaryDays,
  manualDiaryText,
  organizingManualDiary,
  onUpdateManualText,
  onOrganizeManual,
  onRebuild,
  formatDay,
  formatShortDate,
  formatTime,
  formatDateTime,
  compactExcerpt,
  legacyPlansSlot,
}: DailyDiaryEditorialProps) {
  const [composerOpen, setComposerOpen] = useState(() => Boolean(manualDiaryText.trim()));
  const periods = day?.periods || [];
  const completedPeriods = periods.filter((p) => p.status === "completed").length;
  const progressPct = periods.length ? Math.round((completedPeriods / periods.length) * 100) : 0;

  const { structured, plainParagraphs } = useMemo(
    () => parseStructuredSummary(day?.summary),
    [day?.summary],
  );

  const showHeadline = isMeaningfulHeadline(day?.headline);
  const manualInputs = day?.manualInputs || [];

  return (
    <main className="wide-view tasks-view daily-diary-view diary-editorial-root">
      <header className="diary-ed-header">
        <div className="diary-ed-header-copy">
          <time className="diary-ed-date" dateTime={today}>
            {todayLabel.full} · {todayLabel.week}
          </time>
          <h1>今日小记</h1>
        </div>
        <div className="diary-ed-header-actions">
          <button
            type="button"
            className={"diary-ed-btn-ghost" + (composerOpen ? " is-active" : "")}
            onClick={() => setComposerOpen((v) => !v)}
          >
            {composerOpen ? <X size={15} weight="bold" /> : <Plus size={15} weight="bold" />}
            <span>{composerOpen ? "收起补写" : "补写一句"}</span>
          </button>
          <button type="button" className="diary-ed-btn-primary" onClick={onRebuild}>
            <Sparkle size={15} weight="fill" />
            <span>AI 更新小记</span>
          </button>
        </div>
      </header>

      {composerOpen && (
        <section className="diary-ed-composer" aria-label="补写今日小记">
          <div className="diary-ed-composer-head">
            <div className="diary-ed-composer-title">
              <NotePencil size={16} weight="duotone" />
              <strong>补充今天的一句感悟或进展</strong>
              <span>原文完整保留，AI 会融入今日总结</span>
            </div>
            {!!manualInputs.length && <small>今日已存 {manualInputs.length} 条原文</small>}
          </div>
          <div className="diary-ed-composer-body">
            <textarea
              value={manualDiaryText}
              maxLength={6000}
              rows={3}
              placeholder="例如：今天把链路彻底跑通了，顺便定好下周要推进的优先级……"
              onChange={(e) => onUpdateManualText(e.target.value)}
            />
            <div className="diary-ed-composer-foot">
              <button
                type="button"
                className="diary-ed-btn-primary"
                disabled={!manualDiaryText.trim() || organizingManualDiary}
                onClick={onOrganizeManual}
              >
                {organizingManualDiary ? <CircleNotch className="spin" size={15} /> : <MagicWand size={15} weight="bold" />}
                <span>{organizingManualDiary ? "正在整理…" : "AI 整理并写入"}</span>
              </button>
            </div>
          </div>
          {!!manualInputs.length && (
            <details className="diary-ed-manual-history">
              <summary>查看今日直接输入的原文（{manualInputs.length}）</summary>
              <div className="diary-ed-manual-list">
                {[...manualInputs].reverse().map((item) => (
                  <article key={item.id}>
                    <p>{item.content}</p>
                    <small>{formatDateTime(item.createdAt)} · 原文已保存</small>
                  </article>
                ))}
              </div>
            </details>
          )}
        </section>
      )}

      {/* Hero Editorial Daily Brief Card */}
      <section className="diary-ed-hero" aria-label="今日总览简报">
        <div className="diary-ed-hero-meta">
          <span className="diary-ed-source-badge">
            <Sparkle size={13} weight="fill" aria-hidden="true" />
            <span>{updateSourceLabel(day)}</span>
          </span>
          {periods.length > 0 && (
            <span
              className="diary-ed-progress-pill"
              style={{ ["--diary-pct" as string]: `${progressPct}%` }}
              aria-label={`已完成 ${completedPeriods} 项，共 ${periods.length} 项`}
            >
              <span className="diary-ed-progress-fill" aria-hidden="true" />
              <span className="diary-ed-progress-text">
                {completedPeriods} / {periods.length} 项已闭环
              </span>
            </span>
          )}
        </div>

        <h2 className="diary-ed-headline">
          {showHeadline ? day!.headline : "今天的工作与思考回顾"}
        </h2>

        {structured.length > 0 ? (
          <div className="diary-ed-digest-list">
            {structured.map((row, idx) => (
              <div className={`diary-ed-digest-row accent-${row.accentIndex}`} key={`${row.topic}-${idx}`}>
                <span className="diary-ed-digest-bar" aria-hidden="true" />
                <div className="diary-ed-digest-content">
                  <span className="diary-ed-digest-topic">{row.topic}</span>
                  {row.tools.map((tool) => (
                    <span className={`diary-ed-tool-pill tone-${toolTone(tool)}`} key={tool}>
                      {tool}
                    </span>
                  ))}
                  <span className="diary-ed-digest-sep" aria-hidden="true">—</span>
                  <span className="diary-ed-digest-text">{row.body}</span>
                </div>
              </div>
            ))}
          </div>
        ) : plainParagraphs.length > 0 ? (
          <div className="diary-ed-prose">
            {plainParagraphs.map((para, idx) => (
              <p key={idx}>{para}</p>
            ))}
          </div>
        ) : (
          <p className="diary-ed-empty-copy">
            今天的记录还没有汇总成小记。点右上角「AI 更新小记」，或等待晚间 22:00 自动整理生成。
          </p>
        )}

        <footer className="diary-ed-hero-footer">
          <div className="diary-ed-metrics">
            {periods.length > 0 && (
              <>
                <span><strong>{periods.length}</strong> 条主线阶段</span>
                <i className="diary-ed-dot" aria-hidden="true" />
                <span><strong>{completedPeriods}</strong> 项已闭环</span>
                <i className="diary-ed-dot" aria-hidden="true" />
              </>
            )}
            <span><strong>{completedTodos.length}</strong> 项待办完成</span>
            {newTodos.length > 0 && (
              <>
                <i className="diary-ed-dot" aria-hidden="true" />
                <span><strong>{newTodos.length}</strong> 条新待办</span>
              </>
            )}
            {codexSessionCount > 0 && (
              <>
                <i className="diary-ed-dot" aria-hidden="true" />
                <span><strong>{codexSessionCount}</strong> 段对话</span>
              </>
            )}
            {!composerOpen && manualInputs.length > 0 && (
              <>
                <i className="diary-ed-dot" aria-hidden="true" />
                <span><strong>{manualInputs.length}</strong> 条手记</span>
              </>
            )}
          </div>
          {day?.tomorrowNote?.trim() && (
            <div className="diary-ed-tomorrow-inline">
              <ArrowRight size={13} weight="bold" aria-hidden="true" />
              <span>明日衔接：{day.tomorrowNote.trim()}</span>
            </div>
          )}
        </footer>
      </section>

      {/* Main Asymmetric 2-Column Area: Workstream Cards (Left) + Todo Activity Rail (Right) */}
      <div className="diary-ed-grid">
        <section className="diary-ed-workstreams" aria-labelledby="diary-work-heading">
          <div className="diary-ed-section-head">
            <h3 id="diary-work-heading">今日主线脉络</h3>
            <span className="diary-ed-section-count">
              {periods.length ? `${periods.length} 项阶段` : codexResults.length ? `${codexResults.length} 条线索` : "暂无阶段"}
            </span>
          </div>

          {periods.length > 0 ? (
            <div className="diary-ed-period-grid">
              {periods.map((period) => {
                const st = statusMeta(period.status);
                const range = periodRange(period);
                return (
                  <article className={`diary-ed-period-card ${st.cls}`} key={period.id}>
                    <div className="diary-ed-period-top">
                      <span className="diary-ed-period-time">
                        {range ? (
                          <>
                            <Clock size={12} weight="bold" aria-hidden="true" />
                            <span>{range}</span>
                          </>
                        ) : (
                          <span>阶段记录</span>
                        )}
                      </span>
                      <span className={`diary-ed-status-pill ${st.cls}`}>{st.label}</span>
                    </div>

                    <h4 className="diary-ed-period-title">{period.title}</h4>
                    {period.summary && <p className="diary-ed-period-summary">{period.summary}</p>}

                    {!!period.outcomes?.length && (
                      <ul className="diary-ed-outcomes" aria-label="已达成成果">
                        {period.outcomes.slice(0, 3).map((item) => (
                          <li key={item}>
                            <Check size={13} weight="bold" aria-hidden="true" />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    )}

                    {!!period.remaining?.length && (
                      <div className="diary-ed-remaining" aria-label="待继续事项">
                        {period.remaining.slice(0, 2).map((item) => (
                          <div className="diary-ed-remaining-row" key={item}>
                            <ArrowRight size={13} weight="bold" aria-hidden="true" />
                            <span>待继续：{item}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          ) : codexResults.length > 0 ? (
            <div className="diary-ed-plain-card">
              <ul>
                {codexResults.map((res) => (
                  <li key={res}>{res}</li>
                ))}
              </ul>
            </div>
          ) : (
            <div className="diary-ed-empty-card">
              <strong>今天还没有形成分阶段工作脉络</strong>
              <span>点击右上角「AI 更新小记」或等 22:00 自动整理后，每条主线的成果与待续会在这里展开。</span>
            </div>
          )}

          {!!periods.length && !!codexResults.length && (
            <details className="diary-ed-subtle-details">
              <summary>查看对话实际结果线索 · {codexResults.length}</summary>
              <ul>
                {codexResults.map((result) => (
                  <li key={result}>{result}</li>
                ))}
              </ul>
            </details>
          )}
        </section>

        <aside className="diary-ed-rail" aria-labelledby="diary-todo-heading">
          <div className="diary-ed-section-head">
            <h3 id="diary-todo-heading">待办动态</h3>
            <span className="diary-ed-section-count">
              {completedTodos.length + newTodos.length + todoNotes.length} 条变化
            </span>
          </div>

          <div className="diary-ed-rail-card">
            <div className="diary-ed-rail-group">
              <div className="diary-ed-rail-label">
                <span>实际完成</span>
                <small>{completedTodos.length}</small>
              </div>
              {completedTodos.length > 0 ? (
                <ul className="diary-ed-todo-list">
                  {completedTodos.slice(0, 6).map((todo) => (
                    <li key={todo.id} className="is-done">
                      <CheckCircle size={16} weight="fill" className="icon-done" aria-hidden="true" />
                      <div className="diary-ed-todo-copy">
                        <span>{todo.title}</span>
                        {todo.completedAt && <time>{formatTime(todo.completedAt)}</time>}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="diary-ed-rail-empty">今天还没有标记完成的待办</p>
              )}
            </div>

            <div className="diary-ed-rail-divider" />

            <div className="diary-ed-rail-group">
              <div className="diary-ed-rail-label">
                <span>今日新增</span>
                <small>{newTodos.length}</small>
              </div>
              {newTodos.length > 0 ? (
                <ul className="diary-ed-todo-list">
                  {newTodos.slice(0, 6).map((todo) => (
                    <li key={todo.id}>
                      <Circle size={15} weight="bold" className="icon-open" aria-hidden="true" />
                      <div className="diary-ed-todo-copy">
                        <span>{todo.title}</span>
                        {todo.date !== today && <time>计划 {formatShortDate(todo.date)}</time>}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="diary-ed-rail-empty">今日暂无新增待办</p>
              )}
            </div>

            {todoNotes.length > 0 && (
              <>
                <div className="diary-ed-rail-divider" />
                <details className="diary-ed-rail-notes">
                  <summary>
                    <span>待办笔记补充</span>
                    <small>{todoNotes.length}</small>
                    <CaretDown size={13} aria-hidden="true" />
                  </summary>
                  <ul>
                    {todoNotes.map(({ todo, comment }) => (
                      <li key={comment.id}>
                        <strong>{todo.title}</strong>
                        <p>{compactExcerpt(comment.content, 100)}</p>
                        <time>{formatDateTime(comment.createdAt)}</time>
                      </li>
                    ))}
                  </ul>
                </details>
              </>
            )}
          </div>
        </aside>
      </div>

      {/* Editorial Past Diary Archive */}
      <details className="diary-ed-archive">
        <summary>
          <span className="diary-ed-archive-left">
            <ArchiveBox size={17} weight="duotone" aria-hidden="true" />
            <strong>往日小记</strong>
            <small>{pastDiaryDays.length} 天归档</small>
          </span>
          <CaretDown size={16} className="diary-ed-caret" aria-hidden="true" />
        </summary>
        <div className="diary-ed-archive-list">
          {pastDiaryDays.length > 0 ? (
            pastDiaryDays.map((savedDay) => {
              const d = formatDay(savedDay.date);
              const hasTitle = isMeaningfulHeadline(savedDay.headline);
              return (
                <article className="diary-ed-archive-row" key={savedDay.date}>
                  <div className="diary-ed-archive-date">
                    <strong>{d.monthDay}</strong>
                    <span>{d.week}</span>
                  </div>
                  <div className="diary-ed-archive-body">
                    {hasTitle && <h4>{savedDay.headline}</h4>}
                    <p>{savedDay.summary}</p>
                  </div>
                  <span className="diary-ed-archive-tag">
                    {savedDay.synthesisSource === "llm" ? "AI 整理" : "基础整理"}
                  </span>
                </article>
              );
            })
          ) : (
            <p className="diary-ed-rail-empty" style={{ padding: "12px 16px" }}>
              还没有往日小记，今天的内容会自动保留并在明天归档到这里。
            </p>
          )}
        </div>
      </details>

      {legacyPlansSlot}
    </main>
  );
}
