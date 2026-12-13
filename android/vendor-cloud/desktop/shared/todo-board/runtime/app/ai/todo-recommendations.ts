import type { DailyTask, Task } from "../../../frontend/types";

export interface Recommendation {
  todoId: string;
  nextStep: string;
  reason: string;
}

interface Candidate {
  id: string;
  title: string;
  detail: string;
  note: string;
  nextAction: string;
  dueOn: string;
  priority: string;
  pinned: boolean;
  activityAt: string;
  activityDay: string;
}

export interface RecommendationContext { day: string; candidates: Candidate[] }

const dayMs = 86_400_000;
const later = /不着急|不急|不用急|无须着急|不紧急|有空再|有时间再|暂缓|先搁置|以后再|暂不处理/;
const waiting = /等待(?:对方|导师|他人|审批|通知|反馈|回复)|等.{0,12}(?:回复|批复|反馈|通知|确认)(?:后|再|到了再|下来再|$)|目前被阻塞/;
const followUp = /跟进|催办|催一下|询问进度|发.{0,4}提醒/;
const broad = /学习|学一下|了解|研究一下|看一下.{0,25}原理|看看.{0,20}原理|找一下.{0,12}学校|怎么开始|长期目标|^主线\s*[:：]/;
const deliverable = /投稿|征稿|提交|交付|递交|申报|报名表|发给|回复|演示|汇报|整理.{1,16}(?:清单|笔记|对照表)|写.{0,10}(?:报告|邮件|提纲|摘要)|复现.{1,20}(?:实验|结果)/;
const pressure = /紧急|尽快|马上|务必|今天必须|今日必须|优先处理/;
// An ordinary action on an identifiable object can be useful without matching a special category.
const action = /核对|整理|预约|填写|打印|修复|寄出|发送|联系|检查|预订|完成|更新|确认|修改|准备|取件|签字|签收|上传|备份|购买|复现|跑通|测试|调试|下载|安装|归档|扫描|报销|取回|搬运|清洗|替换|归还|翻译|阅读|复习|取快递|打电话|(?:^|[，。\s])(?:把|将|给|去|买|寄|取|跑|修|换|填|订|发|写|读|打|测|借|领|交|画|剪|拿)(?=\S)|\b(?:send|fix|review|update|backup|back up|book|buy|check|run|write|prepare|upload|test)\s+\S/i;
const vagueAction = /^(?:准备|整理|研究|看看|看|复习|学习|了解|跟进|处理|完成|确认|检查|测试|更新)(?:一下|一下子|工作|事情|任务|这个|那个)?[。！!\s]*$/;
const boundedWork = /(?:整理|填写|打印|修复|寄出|上传|备份|调试|测试|翻译|归档|跑通|核对)\S{2,}|第[一二三四五六七八九十百\d]+(?:章|节|页|题)/;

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

export function recommendationContext(state: {dailyTasks: DailyTask[]; tasks: Task[]}, day: string, column: string, zone: string): RecommendationContext {
  const calendar = new Intl.DateTimeFormat("sv-SE", {timeZone: zone});
  const dateAt = (iso?: string) => iso && Number.isFinite(Date.parse(iso)) ? calendar.format(new Date(iso)) : "";
  const related = new Map(state.tasks.filter(t => !t.deletedAt).map(t => [t.id, t]));
  const candidates: Candidate[] = [];
  for (const t of state.dailyTasks) {
    if (!t.id || t.entryKind !== "today_todo" || t.date !== day || t.status !== "planned" || t.deletedAt || t.trashedAt) continue;
    if (column !== "*" && t.todoColumn?.id !== column) continue;
    const title = (t.title || "").trim().slice(0, 240);
    const task = related.get(t.relatedTaskId);
    const detail = t.description && t.description !== title ? t.description.trim().slice(0, 320) : "";
    const lastNote = t.comments?.reduce((latest, item) =>
      timestamp(item.createdAt) >= timestamp(latest.createdAt) ? item : latest, t.comments[0]);
    const note = (lastNote?.rawContent || lastNote?.content || "").trim().slice(0, 240);
    const text = [title, detail, note].filter(Boolean).join(" ");
    if (!title || later.test(text) || /^(?:这项|这件事)?(?:已|已经)(?:完成|办完|办结|处理完)(?:了)?[。！!\s]*$/.test(note)) continue;
    if (!followUp.test(title) && (waiting.test(text) || task?.status === "blocked" || task?.status === "waiting")) continue;
    const nextAction = task?.nextAction?.trim().slice(0, 64) || "";
    const carry = t.source === "carry_over" || Boolean(t.carriedFromId);
    const origin = timestamp(t.proposedAt) || (!carry ? timestamp(t.createdAt) : "");
    const originDay = dateAt(origin);
    const linkedDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(task?.dueDate || "");
    const dueOn = writtenDeadline(note, dateAt(lastNote?.createdAt)) || writtenDeadline(title + " " + detail, originDay)
      || (linkedDate ? isoDay(+linkedDate[1], +linkedDate[2], +linkedDate[3]) : "");
    if (broad.test(title) && !dueOn && !nextAction && !deliverable.test(text) && !boundedWork.test(text)) continue;
    // Reorder and rollover rewrite row.updatedAt. Use the original input and actual notes;
    // old cloud rows may have only updatedAt, which is still useful when there is no origin.
    const recorded = origin || (!carry ? timestamp(t.updatedAt) : "");
    const noteTime = note ? timestamp(lastNote?.createdAt) : "";
    const activityAt = recorded > noteTime ? recorded : noteTime;
    candidates.push({id:t.id,title,detail,note,nextAction,dueOn,priority:t.priority || "normal",
      pinned:Boolean(t.pinned),activityAt,activityDay:dateAt(activityAt)});
  }
  candidates.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return {day,candidates};
}

type Rule = { match: RegExp; score: number; step: string; why: string };
const submission = /投稿|征稿|截稿/;
const rules: Rule[] = [
  {match: submission, score: 78, step: "打开征稿页，核对投稿期限和材料要求", why: "确认投稿窗口后才能安排准备时间"},
  {match: /收到.{0,12}通知|下通知了|通知.{0,8}(?:处理|回复|确认)|待回复的通知/, score: 75, step: "打开通知，确认要办什么、何时回复", why: "先看清要求，免得错过需要回应的事项"},
  {match: /申报|报名表|申请表|提交.{0,20}(?:申请|材料)|递交/, score: 63, step: "对照办理要求，找出还缺的材料", why: "缺件可能影响递交，先核清能留出准备时间"},
  {match: /汇报|演示|答辩|(?:ppt|幻灯片).{0,12}(?:讲|老师|准备)/i, score: 59, step: "把要讲的结论和对应证据列成提纲", why: "先定讲述顺序，再补幻灯片更有方向"},
  {match: /回邮件|回复.{0,12}(?:邮件|老师|客户|同事)|发给|发送给|套磁|陶瓷信|写邮件/, score: 56, step: "写下对方需要知道的结论和你要确认的问题", why: "对方收到后才有机会反馈"},
  {match: /交付|交稿|提交|上交|交作业/, score: 59, step: "核对交付要求，检查要提交的版本", why: "先核清交付物，就能发现还缺哪一步"},
  {match: /跟进|催办|询问进度/, score: 55, step: "确认上次进度，发一条具体的跟进消息", why: "拿到反馈才能决定下一步"},
  {match: /挂号|预订|订票|改签|预约.{1,12}(?:面谈|面试|就诊|检查|维修)/, score: 54, step: "核对可选时段，确定合适的一档", why: "先确认可用时间，才能安排后续行程"},
  {match: /缴费|补缴|交.{0,2}(?:电费|水费|房租)|续费/, score: 53, step: "打开账单，核对金额和缴费日", why: "先核清费用和期限，再决定何时支付"},
];
function assess(c: Candidate, day: string) {
  const text = c.title + " " + c.detail;
  const rule = rules.find(r => r.match.test(text));
  const distance = c.dueOn ? dayDistance(day, c.dueOn) : Infinity;
  const urgent = pressure.test(text + " " + c.note) || c.priority === "high";
  const concrete = !vagueAction.test(c.title) && action.test(text);
  if (!rule && !c.nextAction && !c.dueOn && !concrete) return null;
  // Keep category differences smaller than explicit urgency and a genuinely new actionable item.
  let score = rule ? 62 + (rule.score - 53) / 3 : c.nextAction ? 62 : 58;
  let nextStep = c.nextAction || rule?.step || c.title;
  let reason = rule?.why || (c.nextAction ? "已有明确的下一步，可以直接开始" : "要做的动作和对象都已写明，可以直接开始");
  const imminent = distance >= 0 && distance <= 2;
  if (distance < 0) {
    if (distance < -7) return null;
    score = 87; nextStep = "先核实现在是否还能办理，以及是否需要补交";
    reason = "记录的期限已过，先确认当前状态";
  } else if (imminent) {
    score = 180 - distance * 24 + score / 12;
    if (!c.nextAction && submission.test(text)) nextStep = "对照投稿要求，检查稿件和附件是否齐全";
    reason = distance === 0 ? "记录的期限就在今天" : "记录的期限是 " + c.dueOn.slice(5).replace("-", "/") + "，准备时间有限";
  } else if (urgent) {
    score += 30;
    reason = pressure.test(text + " " + c.note) ? "待办里明确写了需要优先处理" : "这项待办已标为高优先级";
  } else if (!rule && !c.nextAction && !concrete) return null;
  if (c.pinned) {
    score += 18;
    if (!rule && !c.nextAction) reason = "已置顶为重点事项，可以直接着手推进";
  }
  return {todoId:c.id,nextStep,reason,score,imminent,title:c.title,activityAt:c.activityAt,
    recent:c.activityDay === day && Boolean(rule || c.nextAction || concrete)};
}

export function localRecommendations(context: RecommendationContext): Recommendation[] {
  const ranked = context.candidates.map(c => assess(c, context.day)).filter(c => c !== null);
  const newest = ranked.reduce((stamp, c) => c.recent && c.activityAt > stamp ? c.activityAt : stamp, "");
  for (const item of ranked) {
    if (item.recent && !item.imminent) item.score += item.activityAt === newest ? 16 : 3;
  }
  ranked.sort((a,b) => b.score - a.score || b.activityAt.localeCompare(a.activityAt)
    || a.title.localeCompare(b.title, "zh-CN") || a.todoId.localeCompare(b.todoId));
  const seen = new Set<string>();
  const chosen: Recommendation[] = [];
  for (const item of ranked) {
    const key = item.title.replace(/[\s\p{P}]/gu, "").toLowerCase();
    if (seen.has(key)) continue;
    const newlyActionable = item.recent && item.activityAt === newest && item.activityAt > ranked[0].activityAt;
    if (!item.imminent && !newlyActionable && item.score < ranked[0].score - 30) continue;
    if (chosen.length >= 3 && !item.imminent) break;
    chosen.push({todoId:item.todoId,nextStep:item.nextStep,reason:item.reason});
    seen.add(key);
    if (chosen.length === 4) break;
  }
  return chosen;
}

export async function recommendationRevision(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
}

// Model evidence is a verbatim fragment of the associated candidate, never an instruction.
export function validateModelPicks(value: unknown, context: RecommendationContext): Recommendation[] | null {
  const items = (value as {picks?:unknown} | null)?.picks;
  if (!Array.isArray(items) || items.length > 4) return null;
  const byId = new Map(context.candidates.map(c => [c.id,c]));
  const seen = new Set<string>();
  const result: Recommendation[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") return null;
    const {todoId,nextStep,reason,evidence} = raw;
    const c = byId.get(todoId);
    if (!c || seen.has(todoId) || ![nextStep,reason,evidence].every(s => typeof s === "string" && s.trim() && !/[\r\n]/.test(s))) return null;
    if (nextStep.length > 64 || reason.length > 64 || evidence.length < 2 || evidence.length > 96) return null;
    if (![c.title,c.detail,c.note,c.dueOn,c.nextAction].some(s => s.includes(evidence))) return null;
    const advice = nextStep + "。" + reason;
    const claimedDate = writtenDeadline(advice,context.day);
    if (claimedDate && claimedDate !== c.dueOn) return null;
    const distance = c.dueOn ? dayDistance(context.day,c.dueOn) : Infinity;
    const near = distance >= 0 && distance <= 2;
    if (items.length === 4 && !near) return null;
    if (!near && /(?:马上|即将|快要|临近|快).{0,3}(?:截止|截稿|到期)|(?:截止|期限|截稿)(?:将至|临近|在即)|只剩.{0,4}天/.test(advice)) return null;
    seen.add(todoId);
    result.push({todoId,nextStep:nextStep.trim(),reason:reason.trim()});
  }
  // A model can explain and personalize the picks, but must respect known imminent deadlines.
  const closest = context.candidates.reduce((best, c) => {
    const distance = dayDistance(context.day, c.dueOn);
    return distance >= 0 && distance <= 2 ? Math.min(best,distance) : best;
  }, Infinity);
  if (Number.isFinite(closest) && dayDistance(context.day, byId.get(result[0]?.todoId)?.dueOn || "") !== closest) return null;
  return result;
}
