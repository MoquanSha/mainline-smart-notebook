import React, { useMemo } from "react";
import { ArrowRight, Check, Clock, Sparkle } from "@phosphor-icons/react";
import { recordDate } from "./vendor-cloud/web/record-presentation.mjs";
import "./diary-editorial.css";

const TOOL_TONE_RULES = [
  [/gemini|antigravity/i, "gemini"],
  [/claude/i, "claude"],
  [/codex|openai|gpt/i, "codex"],
  [/deepseek/i, "deepseek"],
];

function toolTone(label) {
  for (const [re, tone] of TOOL_TONE_RULES) {
    if (re.test(label)) return tone;
  }
  return "neutral";
}

function parseStructuredSummary(summary) {
  const raw = String(summary || "").trim();
  if (!raw) return { structured: [], plainParagraphs: [] };
  const paragraphs = raw
    .split(/\n+/)
    .map((line) => line.replace(/^[-*•]\s*/, "").trim())
    .filter(Boolean);

  const parsed = [];
  let explicitToolCount = 0;

  for (const p of paragraphs) {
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

  return useStructured
    ? { structured: parsed, plainParagraphs: [] }
    : { structured: [], plainParagraphs: paragraphs };
}

function isMeaningfulHeadline(headline) {
  const clean = String(headline || "").trim();
  return Boolean(clean && !["今日小记", "当天回顾", "今天的小记", "每日小记"].includes(clean));
}

function formatSourceMeta(day) {
  const stamp = day?.synthesisUpdatedAt || day?.updatedAt;
  if (!stamp) return "原文会一直保留";
  const dt = new Date(stamp);
  const hh = Number.isNaN(dt.getTime())
    ? ""
    : `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
  const isEvening = !Number.isNaN(dt.getTime()) && dt.getHours() >= 20;
  const src =
    day?.synthesisSource === "llm"
      ? isEvening
        ? "AI 晚间整理"
        : "AI 整理"
      : "AI 整理";
  return hh ? `${src} · ${hh}` : src;
}

function periodRange(p) {
  if (!p?.startTime && !p?.endTime) return "";
  if (!p.endTime || p.startTime === p.endTime) return p.startTime || p.endTime || "";
  return `${p.startTime} – ${p.endTime}`;
}

function statusInfo(status) {
  if (status === "completed") return { label: "已闭环", cls: "is-completed" };
  if (status === "blocked") return { label: "待解锁", cls: "is-blocked" };
  return { label: "推进中", cls: "is-progress" };
}

export function DiaryEditorialView({ day, date, todos = [], Markdown, setOriginal }) {
  const inputs = (day?.manualInputs || []).filter((row) => !row.deletedAt);
  const done = todos.filter((row) => row.status === "done" && recordDate(row.completedAt) === date);
  const added = todos.filter(
    (row) =>
      recordDate(row.proposedAt || row.createdAt) === date &&
      !row.carriedFromId &&
      row.source !== "carry_over",
  );
  const periods = Array.isArray(day?.periods) ? day.periods : [];
  const completedPeriods = periods.filter((p) => p.status === "completed").length;
  const progressPct = periods.length ? Math.round((completedPeriods / periods.length) * 100) : 0;

  const { structured, plainParagraphs } = useMemo(
    () => parseStructuredSummary(day?.summary),
    [day?.summary],
  );
  const showHeadline = isMeaningfulHeadline(day?.headline);

  return (
    <div className="m-diary-editorial">
      {/* Hero Daily Brief Card */}
      <section className="m-diary-hero" aria-label="今日小记总览">
        <div className="m-diary-hero-meta">
          <span className="m-diary-source">
            <Sparkle size={13} weight="fill" aria-hidden="true" />
            <span>{formatSourceMeta(day)}</span>
          </span>
          {periods.length > 0 && (
            <span
              className="m-diary-progress-pill"
              style={{ ["--m-diary-pct"]: `${progressPct}%` }}
              aria-label={`已完成 ${completedPeriods} 项，共 ${periods.length} 项`}
            >
              <span className="m-diary-progress-fill" aria-hidden="true" />
              <span className="m-diary-progress-text">
                {completedPeriods}/{periods.length} 已闭环
              </span>
            </span>
          )}
        </div>

        {showHeadline && <h2 className="m-diary-headline">{day.headline}</h2>}

        {structured.length > 0 ? (
          <div className="m-diary-digest-list">
            {structured.map((row, idx) => (
              <div className={`m-diary-digest-row accent-${row.accentIndex}`} key={`${row.topic}-${idx}`}>
                <span className="m-diary-digest-bar" aria-hidden="true" />
                <div className="m-diary-digest-body">
                  <div className="m-diary-digest-head">
                    <strong>{row.topic}</strong>
                    {row.tools.map((tool) => (
                      <span className={`m-diary-tool tone-${toolTone(tool)}`} key={tool}>
                        {tool}
                      </span>
                    ))}
                  </div>
                  <p>{row.body}</p>
                </div>
              </div>
            ))}
          </div>
        ) : day?.summary ? (
          <div className="m-diary-prose">
            {plainParagraphs.length > 1 ? (
              plainParagraphs.map((p, i) => <p key={i}>{p}</p>)
            ) : (
              <Markdown text={day.summary} />
            )}
          </div>
        ) : inputs.length > 0 ? (
          <div className="m-diary-prose">
            <Markdown text={inputs.map((x) => x.content).join("\n\n")} />
          </div>
        ) : (
          <p className="m-diary-empty">写下今天的感悟，或等待晚间 22:00 AI 自动整理生成小记。</p>
        )}

        <div className="m-diary-metric-rail" aria-label="今日统计">
          {periods.length > 0 ? (
            <>
              <div className="m-diary-metric">
                <strong>{periods.length}</strong>
                <span>主线</span>
              </div>
              <div className="m-diary-metric">
                <strong>{completedPeriods}</strong>
                <span>已闭环</span>
              </div>
              <div className="m-diary-metric">
                <strong>{done.length}</strong>
                <span>完成待办</span>
              </div>
            </>
          ) : (
            <>
              <div className="m-diary-metric">
                <strong>{inputs.length}</strong>
                <span>原始记录</span>
              </div>
              <div className="m-diary-metric">
                <strong>{added.length}</strong>
                <span>新待办</span>
              </div>
              <div className="m-diary-metric">
                <strong>{done.length}</strong>
                <span>完成待办</span>
              </div>
            </>
          )}
        </div>

        {day?.tomorrowNote?.trim() && (
          <div className="m-diary-tomorrow">
            <ArrowRight size={13} weight="bold" aria-hidden="true" />
            <span>明日衔接：{day.tomorrowNote.trim()}</span>
          </div>
        )}

        {!!inputs.length && (
          <div className="m-diary-hero-actions">
            <button
              type="button"
              className="m-diary-text-btn"
              onClick={() => setOriginal?.(inputs.map((x) => x.content).join("\n\n"))}
            >
              查看全部原文（{inputs.length}）
            </button>
          </div>
        )}

        {day?.organizationStatus === "failed" && (
          <p className="error">整理暂停，原文已保留，可以点击右上角重新整理。</p>
        )}
      </section>

      {/* Structured Workstream Timeline Cards */}
      {periods.length > 0 && (
        <section className="m-diary-timeline-sec" aria-label="主线脉络">
          <div className="m-diary-sec-head">
            <h3>主线脉络</h3>
            <span>{periods.length} 项</span>
          </div>
          <div className="m-diary-timeline">
            {periods.map((period) => {
              const st = statusInfo(period.status);
              const range = periodRange(period);
              return (
                <div className={`m-diary-tl-item ${st.cls}`} key={period.id}>
                  <div className="m-diary-tl-rail" aria-hidden="true">
                    <span className="m-diary-tl-dot" />
                    <span className="m-diary-tl-line" />
                  </div>
                  <article className="m-diary-tl-card">
                    <div className="m-diary-tl-top">
                      <span className="m-diary-tl-time">
                        {range ? (
                          <>
                            <Clock size={12} weight="bold" aria-hidden="true" />
                            <span>{range}</span>
                          </>
                        ) : (
                          <span>阶段进展</span>
                        )}
                      </span>
                      <span className={`m-diary-status ${st.cls}`}>{st.label}</span>
                    </div>

                    <h4 className="m-diary-tl-title">{period.title}</h4>
                    {period.summary && <p className="m-diary-tl-summary">{period.summary}</p>}

                    {!!period.outcomes?.length && (
                      <ul className="m-diary-tl-outcomes">
                        {period.outcomes.slice(0, 3).map((item) => (
                          <li key={item}>
                            <Check size={13} weight="bold" aria-hidden="true" />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    )}

                    {!!period.remaining?.length && (
                      <div className="m-diary-tl-remaining">
                        {period.remaining.slice(0, 2).map((item) => (
                          <div className="m-diary-tl-rem-pill" key={item}>
                            <ArrowRight size={13} weight="bold" aria-hidden="true" />
                            <span>{item}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </article>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
