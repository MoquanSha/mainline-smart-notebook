import type { DailyTask, Task } from "../../../frontend/types";

export interface Recommendation {
  todoId: string;
  nextStep: string;
  reason: string;
}

export type TimeBucket = "morning" | "afternoon" | "evening" | "late_night";

export interface TimeSlotInfo {
  bucket: TimeBucket;
  label: string;
}

interface Candidate {
  id: string;
  title: string;
  detail: string;
  note: string;
  earlierNotes?: string;
  nextAction: string;
  dueOn: string;
  priority: string;
  pinned: boolean;
  activityAt: string;
  activityDay: string;
  columnName?: string;
  carryDays?: number;
  mainlineTitle?: string;
}

export interface MainlineBrief {
  title: string;
  priority?: string;
  dueDate?: string;
  nextAction?: string;
}

export interface RecommendationContext {
  day: string;
  candidates: Candidate[];
  viewScope?: "all" | "column";
  activeColumnName?: string;
  timeSlot?: TimeSlotInfo;
  focusHint?: string;
  completedToday?: string[];
  activeMainlines?: MainlineBrief[];
}

export interface ContextOptions {
  timeBucket?: TimeBucket;
  now?: Date;
  focusHint?: string;
  snoozedIds?: Iterable<string>;
}

const dayMs = 86_400_000;
const later = /不着急|不急|不用急|无须着急|不紧急|有空再|有时间再|暂缓|先搁置|以后再|暂不处理/;
const waiting = /等待(?:对方|导师|他人|审批|通知|反馈|回复)|等.{0,12}(?:回复|批复|反馈|通知|确认)(?:后|再|到了再|下来再|$)|目前被阻塞/;
const followUp = /跟进|催办|催一下|询问进度|发.{0,4}提醒/;
const broad = /学习|学一下|了解|研究一下|看一下.{0,25}原理|看看.{0,20}原理|找一下.{0,12}学校|怎么开始|长期目标|^主线\s*[:：]/;
const deliverable = /投稿|征稿|提交|交付|递交|申报|报名表|发给|回复|演示|汇报|整理.{1,16}(?:清单|笔记|对照表)|写.{0,10}(?:报告|邮件|提纲|摘要)|复现.{1,20}(?:实验|结果)/;
const pressure = /紧急|尽快|马上|务必|今天必须|今日必须|优先处理/;
// Outbound / daytime-dependent errands or live contact tasks that shouldn't top the list late at night unless due today.
const daytimeBound = /打电话|致电|去银行|去医院|就诊|挂号|取快递|取件|寄快递|寄出|盖章|签字|政务|物业|营业厅|报销单交到|送到.{0,8}(?:室|处|办|楼)|找.{0,6}(?:老师|行政|财务|秘书)(?:签|办|问)/;
// An ordinary action on an identifiable object can be useful without matching a special category.
const action = /核对|整理|预约|填写|打印|修复|寄出|发送|联系|检查|预订|完成|更新|确认|修改|准备|取件|签字|签收|上传|备份|购买|复现|跑通|测试|调试|下载|安装|归档|扫描|报销|取回|搬运|清洗|替换|归还|翻译|阅读|复习|取快递|打电话|(?:^|[，。\s])(?:把|将|给|去|买|寄|取|跑|修|换|填|订|发|写|读|打|测|借|领|交|画|剪|拿)(?=\S)|\b(?:send|fix|review|update|backup|back up|book|buy|check|run|write|prepare|upload|test)\s+\S/i;
const vagueAction = /^(?:准备|整理|研究|看看|看|复习|学习|了解|跟进|处理|完成|确认|检查|测试|更新)(?:一下|一下子|工作|事情|任务|这个|那个)?[。！!\s]*$/;
const boundedWork = /(?:整理|填写|打印|修复|寄出|上传|备份|调试|测试|翻译|归档|跑通|核对)\S{2,}|第[一二三四五六七八九十百\d]+(?:章|节|页|题)/;

export function resolveTimeSlot(zone: string, now = new Date(), overrideBucket?: TimeBucket): TimeSlotInfo {
  let bucket = overrideBucket;
  if (!bucket) {
    let hour = now.getHours();
    try {
      const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hour12: false }).formatToParts(now);
      const h = Number(parts.find(p => p.type === "hour")?.value);
      if (Number.isFinite(h)) hour = h % 24;
    } catch { /* Fall back to local system hour */ }
    if (hour >= 6 && hour < 12) bucket = "morning";
    else if (hour >= 12 && hour < 18) bucket = "afternoon";
    else if (hour >= 18 && hour < 22) bucket = "evening";
    else bucket = "late_night";
  }
  const labels: Record<TimeBucket, string> = {
    morning: "上午（06:00–12:00）",
    afternoon: "下午（12:00–18:00）",
    evening: "晚上（18:00–22:00）",
    late_night: "深夜（22:00–06:00）",
  };
  return { bucket, label: labels[bucket] };
}

function timestamp(value?: string): string {
  const ms = Date.parse(value || "");
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

function isoDay(year: number, month: number, day: number): string {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10) : "";
}
function dayDistance(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / dayMs;
}
const dateWord = "(?:\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}|(?:\\d{4}年)?\\d{1,2}月\\d{1,2}[日号]|今天|今日|今晚|明天|明晚|后天)";
const deadlineBefore = new RegExp("(?:截止(?:日期|时间)?|截稿(?:日期|时间)?|最晚|最迟|到期)(?:是|为|在|到)?[：:\\s]*(" + dateWord + ")");
const deadlineAfter = new RegExp("(" + dateWord + ")(?:上午|下午|晚上|中午|下班|\\s|\\d{1,2}[:点时]\\d{0,2}){0,5}(?:截止|截稿|到期|(?:之?前|必须)(?:要|需)?(?:交|提交|发|完成|递交))");

function writtenDeadline(text: string, writtenOn: string): string {
  const token = (deadlineBefore.exec(text) || deadlineAfter.exec(text))?.[1];
  if (!token) return "";
  const absolute = /^(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})/.exec(token);
  if (absolute) {
    if (!absolute[1] && !writtenOn) return "";
    let year = Number(absolute[1] || writtenOn.slice(0, 4));
    if (!absolute[1] && writtenOn.slice(5, 7) === "12" && absolute[2] === "1") year++;
    return isoDay(year, Number(absolute[2]), Number(absolute[3]));
  }
  if (!writtenOn) return "";
  const days = token.startsWith("明") ? 1 : token === "后天" ? 2 : 0;
  return new Date(Date.parse(writtenOn) + days * dayMs).toISOString().slice(0, 10);
}

function extractKeywords(text: string): string[] {
  const cleaned = (text || "").toLowerCase();
  const tokens: string[] = [];
  for (const m of cleaned.matchAll(/[a-z0-9]{2,}|[\u4e00-\u9fa5]{2,}/g)) {
    const word = m[0];
    if (word.length <= 4 || /^[a-z0-9]+$/.test(word)) {
      tokens.push(word);
    } else {
      for (let i = 0; i <= word.length - 2; i += 2) {
        tokens.push(word.slice(i, Math.min(word.length, i + 3)));
      }
    }
  }
  return tokens;
}

function overlapScore(source: string, target: string): number {
  if (!source || !target) return 0;
  const keys = extractKeywords(source);
  if (!keys.length) return 0;
  const hay = target.toLowerCase();
  let hits = 0;
  for (const k of keys) {
    if (k.length >= 2 && hay.includes(k)) hits++;
  }
  return hits;
}

export function recommendationContext(
  state: { dailyTasks: DailyTask[]; tasks: Task[]; settings?: { recommendationFocus?: string; todoColumns?: Array<{ id: string; name: string }> } },
  day: string,
  column: string,
  zone: string,
  options?: ContextOptions,
): RecommendationContext {
  const calendar = new Intl.DateTimeFormat("sv-SE", { timeZone: zone });
  const dateAt = (iso?: string) => iso && Number.isFinite(Date.parse(iso)) ? calendar.format(new Date(iso)) : "";
  const related = new Map(state.tasks.filter(t => !t.deletedAt).map(t => [t.id, t]));
  const snoozed = new Set(options?.snoozedIds || []);
  const candidates: Candidate[] = [];
  const completedToday: string[] = [];
  let activeColumnName = "";

  if (column !== "*" && state.settings?.todoColumns) {
    activeColumnName = state.settings.todoColumns.find(c => c.id === column)?.name || "";
  }

  for (const t of state.dailyTasks) {
    if (!t.id || t.entryKind !== "today_todo" || t.date !== day || t.deletedAt || t.trashedAt) continue;
    if (t.status === "done") {
      const doneTitle = (t.title || "").trim().slice(0, 80);
      if (doneTitle && completedToday.length < 6) {
        const colTag = t.todoColumn?.name ? `[${t.todoColumn.name}] ` : "";
        completedToday.push(colTag + doneTitle);
      }
      continue;
    }
    if (t.status !== "planned") continue;
    if (column !== "*" && t.todoColumn?.id !== column) continue;
    if (snoozed.has(t.id)) continue;
    if (column !== "*" && !activeColumnName && t.todoColumn?.name) {
      activeColumnName = t.todoColumn.name;
    }

    const title = (t.title || "").trim().slice(0, 240);
    const task = related.get(t.relatedTaskId);
    const detail = t.description && t.description !== title ? t.description.trim().slice(0, 320) : "";
    const sortedComments = (t.comments || [])
      .filter(item => (item.rawContent || item.content || "").trim())
      .slice()
      .sort((a, b) => timestamp(a.createdAt).localeCompare(timestamp(b.createdAt)));
    const lastNote = sortedComments.at(-1);
    const note = (lastNote?.rawContent || lastNote?.content || "").trim().slice(0, 240);
    const earlierNotes = sortedComments.length > 1
      ? sortedComments.slice(0, -1).map(c => (c.rawContent || c.content || "").trim()).filter(Boolean).join("；").slice(0, 240)
      : "";
    const text = [title, detail, note, earlierNotes].filter(Boolean).join(" ");
    if (!title || later.test(text) || /^(?:这项|这件事)?(?:已|已经)(?:完成|办完|办结|处理完)(?:了)?[。！!\s]*$/.test(note)) continue;
    if (!followUp.test(title) && (waiting.test(text) || task?.status === "blocked" || task?.status === "waiting")) continue;
    const nextAction = task?.nextAction?.trim().slice(0, 64) || "";
    const carry = t.source === "carry_over" || Boolean(t.carriedFromId);
    const origin = timestamp(t.proposedAt) || (!carry ? timestamp(t.createdAt) : "");
    const originDay = dateAt(origin);
    const linkedDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(task?.dueDate || "");
    const dueOn = writtenDeadline(note, dateAt(lastNote?.createdAt))
      || (earlierNotes ? writtenDeadline(earlierNotes, originDay) : "")
      || writtenDeadline(title + " " + detail, originDay)
      || (linkedDate ? isoDay(+linkedDate[1], +linkedDate[2], +linkedDate[3]) : "");

    const focusRaw = (options?.focusHint ?? state.settings?.recommendationFocus ?? "").trim();
    const matchesFocus = focusRaw ? overlapScore(focusRaw, text + " " + (t.todoColumn?.name || "")) > 0 : false;
    if (broad.test(title) && !dueOn && !nextAction && !deliverable.test(text) && !boundedWork.test(text) && !matchesFocus) continue;

    // Reorder and rollover rewrite row.updatedAt. Use the original input and actual notes;
    // old cloud rows may have only updatedAt, which is still useful when there is no origin.
    const recorded = origin || (!carry ? timestamp(t.updatedAt) : "");
    const noteTime = note ? timestamp(lastNote?.createdAt) : "";
    const activityAt = recorded > noteTime ? recorded : noteTime;

    const candidate: Candidate = {
      id: t.id,
      title,
      detail,
      note,
      nextAction,
      dueOn,
      priority: t.priority || "normal",
      pinned: Boolean(t.pinned),
      activityAt,
      activityDay: dateAt(activityAt),
    };
    if (earlierNotes) candidate.earlierNotes = earlierNotes;
    if (t.todoColumn?.name) candidate.columnName = t.todoColumn.name.trim().slice(0, 40);
    if (carry && originDay) {
      const days = Math.round(dayDistance(originDay, day));
      if (days > 0) candidate.carryDays = days;
    }
    if (task?.title) candidate.mainlineTitle = task.title.trim().slice(0, 80);
    candidates.push(candidate);
  }
  candidates.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  const result: RecommendationContext = { day, candidates };
  if (column !== "*") {
    result.viewScope = "column";
    if (activeColumnName) result.activeColumnName = activeColumnName;
  }
  if (options?.timeBucket || options?.now) {
    result.timeSlot = resolveTimeSlot(zone, options.now, options.timeBucket);
  }
  const focusClean = (options?.focusHint ?? state.settings?.recommendationFocus ?? "").trim().slice(0, 160);
  if (focusClean) result.focusHint = focusClean;
  if (completedToday.length) result.completedToday = completedToday;

  const activeMainlines = state.tasks
    .filter(t => !t.deletedAt && (t.status === "active" || !t.status) && t.title?.trim())
    .slice(0, 8)
    .map(t => {
      const brief: MainlineBrief = { title: t.title.trim().slice(0, 80) };
      if (t.priority && t.priority !== "normal") brief.priority = t.priority;
      if (t.dueDate) brief.dueDate = t.dueDate;
      if (t.nextAction?.trim()) brief.nextAction = t.nextAction.trim().slice(0, 64);
      return brief;
    });
  if (activeMainlines.length && (options?.timeBucket || options?.now || focusClean || completedToday.length)) {
    result.activeMainlines = activeMainlines;
  }
  return result;
}

type Rule = { match: RegExp; score: number; step: string; why: string };
const submission = /投稿|征稿|截稿/;
const rules: Rule[] = [
  { match: submission, score: 78, step: "打开征稿页，核对投稿期限和材料要求", why: "确认投稿窗口后才能安排准备时间" },
  { match: /收到.{0,12}通知|下通知了|通知.{0,8}(?:处理|回复|确认)|待回复的通知/, score: 75, step: "打开通知原文，确认待办要求与回复时限", why: "先看清要求，免得错过需要回应的事项" },
  { match: /申报|报名表|申请表|提交.{0,20}(?:申请|材料)|递交/, score: 63, step: "对照办理要求，先清点还缺哪项材料", why: "缺件可能影响递交，先核清能留出准备时间" },
  { match: /汇报|演示|答辩|(?:ppt|幻灯片).{0,12}(?:讲|老师|准备)/i, score: 59, step: "先把核心结论和对应证据列成提纲", why: "先定讲述顺序，再补幻灯片更有方向" },
  { match: /套磁|陶瓷信|套.{0,4}老师/, score: 57, step: "结合导师近期研究方向整理首封联系信与简历附件", why: "尽早发出才能留出导师查看与沟通窗口" },
  { match: /回邮件|回复.{0,12}(?:邮件|老师|客户|同事)|发给|发送给|写邮件/, score: 56, step: "先写下核心结论与需对方确认的问题", why: "对方收到后才有机会反馈" },
  { match: /交付|交稿|提交|上交|交作业/, score: 59, step: "核对交付清单，检查当前待交版本", why: "先核清交付物，就能发现还缺哪一步" },
  { match: /跟进|催办|询问进度/, score: 55, step: "确认上次沟通节点，发一条简短跟进消息", why: "拿到反馈才能决定下一步" },
  { match: /挂号|预订|订票|改签|预约.{1,12}(?:面谈|面试|就诊|检查|维修)/, score: 54, step: "查看可选时段，先锁定合适的一档", why: "先确认可用时间，才能安排后续行程" },
  { match: /缴费|补缴|交.{0,2}(?:电费|水费|房租)|续费/, score: 53, step: "打开账单核对金额与截止日并完成支付", why: "先核清费用和期限，再决定何时支付" },
];

function buildNonParrotingStep(c: Candidate): string {
  if (c.nextAction && c.nextAction !== c.title) return c.nextAction;
  if (c.note && c.note.length <= 36 && c.note !== c.title) return "结合最新备注切入：" + c.note;
  if (/实验|跑通|复现|调试|代码|测试|bug|修复/i.test(c.title)) return "打开对应工程或环境，先跑通最小验证步骤";
  if (/论文|初稿|修改|润色|章节|摘要|引言|写作/.test(c.title)) return "打开文档定位到当前最卡的一小节先动笔";
  if (/备份|归档|整理|扫描|上传|导出/.test(c.title)) return "归拢相关文件目录，一次处理完并核对结果";
  if (/取快递|取件|购买|买|寄/.test(c.title)) return "确认单号或清单，顺路集中一趟办完";
  return "先花 10 分钟处理其中最核心的一小步";
}

function assess(c: Candidate, context: RecommendationContext) {
  const { day, focusHint, timeSlot, completedToday, activeMainlines } = context;
  const text = [c.title, c.detail, c.note, c.earlierNotes].filter(Boolean).join(" ");
  const rule = rules.find(r => r.match.test(c.title + " " + c.detail));
  const distance = c.dueOn ? dayDistance(day, c.dueOn) : Infinity;
  const urgent = pressure.test(text) || c.priority === "high";
  const concrete = !vagueAction.test(c.title) && action.test(c.title + " " + c.detail);

  const focusHits = focusHint ? overlapScore(focusHint, text + " " + (c.columnName || "") + " " + (c.mainlineTitle || "")) : 0;
  const mainlineHits = c.mainlineTitle
    ? 2
    : (activeMainlines || []).reduce((best, m) => Math.max(best, overlapScore(m.title, text)), 0);
  const momentumHits = (completedToday || []).reduce(
    (best, done) => Math.max(best, (c.columnName && done.startsWith(`[${c.columnName}]`)) ? 2 : overlapScore(done, c.title)),
    0,
  );

  if (!rule && !c.nextAction && !c.dueOn && !concrete && !focusHits) return null;

  let score = rule ? 62 + (rule.score - 53) / 3 : c.nextAction ? 62 : 58;
  let nextStep = rule?.step || buildNonParrotingStep(c);
  let reason = rule?.why || (c.nextAction ? "已有明确的推进切口" : "目标明确、单次可闭环推进");

  const imminent = distance >= 0 && distance <= 2;
  if (distance < 0) {
    if (distance < -7) return null;
    score = 87;
    nextStep = "先核实现在是否还能办理，以及是否需要补交";
    reason = "记录的期限已过，先确认当前状态";
  } else if (imminent) {
    score = 180 - distance * 24 + score / 12;
    if (!c.nextAction && submission.test(c.title + " " + c.detail)) nextStep = "对照投稿要求，检查稿件和附件是否齐全";
    reason = distance === 0 ? "记录的期限就在今天" : "记录的期限是 " + c.dueOn.slice(5).replace("-", "/") + "，准备时间有限";
  } else {
    if (urgent) {
      score += 30;
      reason = pressure.test(text) ? "待办里明确写了需要优先处理" : "已标为高优先级事项";
    }
    if (focusHits > 0) {
      score += 26 + Math.min(10, focusHits * 3);
      reason = "直接命中你设定的当前重心";
    } else if (mainlineHits > 0) {
      score += 10;
      if (!rule && !urgent) reason = c.mainlineTitle ? `关联主线「${c.mainlineTitle.slice(0, 14)}」` : "契合当前活跃的长期主线";
    }
    if (c.carryDays && c.carryDays >= 2) {
      score += Math.min(12, c.carryDays * 2);
      if (!urgent && !focusHits && !rule) reason = `已连续顺延 ${c.carryDays} 天，适合先破冰清掉`;
    }
    if (momentumHits >= 2) {
      score += 6;
      if (!urgent && !focusHits && !rule) reason = c.columnName ? `刚推进过「${c.columnName}」同类事项，顺手收尾` : "与今天刚完成的事项同脉络，趁热推进";
    }
    if (timeSlot?.bucket === "late_night" && daytimeBound.test(text) && distance !== 0) {
      score -= 38;
    }
  }
  if (c.pinned) score += 5;
  return {
    todoId: c.id,
    nextStep,
    reason,
    score,
    imminent,
    title: c.title,
    note: c.note,
    columnName: c.columnName,
    carryDays: c.carryDays,
    activityAt: c.activityAt,
    recent: c.activityDay === day && Boolean(rule || c.nextAction || concrete || focusHits),
  };
}

export function localRecommendations(context: RecommendationContext): Recommendation[] {
  const ranked = context.candidates.map(c => assess(c, context)).filter(c => c !== null);
  const newest = ranked.reduce((stamp, c) => c.recent && c.activityAt > stamp ? c.activityAt : stamp, "");
  for (const item of ranked) {
    if (item.recent && !item.imminent) item.score += item.activityAt === newest ? 16 : 3;
  }
  ranked.sort((a, b) => b.score - a.score || b.activityAt.localeCompare(a.activityAt)
    || a.title.localeCompare(b.title, "zh-CN") || a.todoId.localeCompare(b.todoId));
  const maxOrdinary = context.viewScope === "column" ? 2 : 3;
  const seen = new Set<string>();
  const seenSubtext = new Set<string>();
  const chosen: Recommendation[] = [];
  for (const item of ranked) {
    if (item.score < 40) continue;
    const key = item.title.replace(/[\s\p{P}]/gu, "").toLowerCase();
    if (seen.has(key)) continue;
    const newlyActionable = item.recent && item.activityAt === newest && item.activityAt > ranked[0].activityAt;
    if (!item.imminent && !newlyActionable && item.score < ranked[0].score - 30) continue;
    if (chosen.length >= maxOrdinary && !item.imminent) break;
    let { nextStep, reason } = item;
    const subtextKey = `${reason}|${nextStep}`;
    if (seenSubtext.has(subtextKey)) {
      if (item.note && item.note.length <= 28 && item.note !== item.title) {
        nextStep = `结合备注「${item.note}」先完成这一项`;
      } else if (item.carryDays && item.carryDays >= 2) {
        reason = `已顺延 ${item.carryDays} 天，适合趁同批工作一起收尾`;
      } else if (item.columnName) {
        reason = `归在「${item.columnName}」栏，可与同类任务顺手一并处理`;
      }
    }
    chosen.push({ todoId: item.todoId, nextStep, reason });
    seen.add(key);
    seenSubtext.add(`${reason}|${nextStep}`);
    if (chosen.length === 4) break;
  }
  return chosen;
}

export async function recommendationRevision(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
}

function evidenceGrounded(evidence: string, c: Candidate): boolean {
  const fields = [c.title, c.detail, c.note, c.earlierNotes || "", c.dueOn, c.nextAction, c.columnName || "", c.mainlineTitle || ""];
  if (fields.some(s => s && s.includes(evidence))) return true;
  const norm = (s: string) => s.replace(/[\s\p{P}]/gu, "").toLowerCase();
  const normEv = norm(evidence);
  if (normEv.length < 2) return false;
  const combined = norm(fields.join(" "));
  if (combined.includes(normEv)) return true;
  // Allow slight phrasing variance only if >=75% of 2-char bigrams in evidence appear in the candidate fields.
  if (normEv.length >= 4) {
    let total = 0;
    let matched = 0;
    for (let i = 0; i < normEv.length - 1; i++) {
      total++;
      if (combined.includes(normEv.slice(i, i + 2))) matched++;
    }
    return total > 0 && matched / total >= 0.75;
  }
  return false;
}

// Model evidence must be grounded in the candidate's own fields, never fabricated or borrowed from another item.
export function validateModelPicks(value: unknown, context: RecommendationContext): Recommendation[] | null {
  const items = (value as { picks?: unknown } | null)?.picks;
  if (!Array.isArray(items) || items.length > 4) return null;
  const maxOrdinary = context.viewScope === "column" ? 2 : 3;
  const byId = new Map(context.candidates.map(c => [c.id, c]));
  const seen = new Set<string>();
  const result: Recommendation[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") return null;
    const { todoId, nextStep, reason, evidence } = raw as Record<string, unknown>;
    if (typeof todoId !== "string") return null;
    const c = byId.get(todoId);
    if (!c || seen.has(todoId) || ![nextStep, reason, evidence].every(s => typeof s === "string" && s.trim() && !/[\r\n]/.test(s))) return null;
    const stepStr = (nextStep as string).trim();
    const reasonStr = (reason as string).trim();
    const evStr = (evidence as string).trim();
    if (stepStr.length > 72 || reasonStr.length > 72 || evStr.length < 2 || evStr.length > 96) return null;
    if (!evidenceGrounded(evStr, c)) return null;
    const advice = stepStr + "。" + reasonStr;
    const claimedDate = writtenDeadline(advice, context.day);
    if (claimedDate && claimedDate !== c.dueOn) return null;
    const distance = c.dueOn ? dayDistance(context.day, c.dueOn) : Infinity;
    const near = distance >= 0 && distance <= 2;
    if (items.length > maxOrdinary && !near) return null;
    if (!near && /(?:马上|即将|快要|临近|快).{0,3}(?:截止|截稿|到期)|(?:截止|期限|截稿)(?:将至|临近|在即)|只剩.{0,4}天/.test(advice)) return null;
    seen.add(todoId);
    result.push({ todoId, nextStep: stepStr, reason: reasonStr });
  }
  // Respect explicit imminent deadlines (due today / within 2 days) at the top unless none of the candidates are due soon.
  const closest = context.candidates.reduce((best, c) => {
    const distance = dayDistance(context.day, c.dueOn);
    return distance >= 0 && distance <= 2 ? Math.min(best, distance) : best;
  }, Infinity);
  if (Number.isFinite(closest) && result.length > 0 && dayDistance(context.day, byId.get(result[0]?.todoId)?.dueOn || "") !== closest) return null;
  return result;
}

// Formats reason + nextStep into one natural, non-redundant sentence without repeating the task title.
export function formatRecommendationLine(title: string, pick: Recommendation): string {
  const cleanTitle = title.trim().replace(/[。！!？?]+$/, "");
  let reason = pick.reason.trim().replace(/[。，,；;]+$/, "");
  let step = pick.nextStep.trim().replace(/[。，,；;]+$/, "");
  if (step === cleanTitle) {
    step = "";
  } else if (cleanTitle.length >= 6 && step.startsWith(cleanTitle)) {
    step = step.slice(cleanTitle.length).replace(/^[\s，,：:、-]+/, "");
  }
  if (!step) return reason + "。";
  if (!reason) return step + "。";
  if (reason.includes(step)) return reason + "。";
  if (step.includes(reason)) return step + "。";
  return `${reason}，${step}。`;
}
