import { changeNote, noteOperation } from "../../desktop/notebook.mjs";
import { recommendationContext, recommendationRevision } from "./ai/todo-recommendations.ts";
import { modelPicks, recommendationModelAvailable } from "./ai/todo-recommendation-model.mjs";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  createReadStream,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { createHomeSyncHandler } from "./home-sync.mjs";
import todoLineage from "./electron/todo-lineage.cjs";
const { todoLineageId, todayTodoCarryId, todoIsDeleted } = todoLineage;

const ROOT = dirname(fileURLToPath(import.meta.url));
const DIST = join(ROOT, "dist");
// Desktop builds keep mutable user data outside the installed application so an
// update never replaces the notebook. The existing web/local workflow keeps
// using the repository's data directory when this variable is not supplied.
const DATA_DIR = resolve(process.env.SMART_NOTEBOOK_DATA_DIR || join(ROOT, "data"));
const STORE_PATH = join(DATA_DIR, "notebook.json");
const RECOMMENDATIONS_CACHE_PATH = join(DATA_DIR, "recommendations-cache.json");
const HOOK_QUEUE = join(DATA_DIR, "codex-events.jsonl");
const AI_SCHEMA = join(ROOT, "ai", "organizer-schema.json");
const AI_PROMPT = join(ROOT, "ai", "organizer-prompt.md");
const DAILY_SYNTHESIS_SCHEMA = join(ROOT, "ai", "daily-synthesis-schema.json");
const DAILY_SYNTHESIS_PROMPT = join(ROOT, "ai", "daily-synthesis-prompt.md");
const AI_WORKSPACE = join(DATA_DIR, "ai-workspace");
const USER_HOOKS = join(homedir(), ".codex", "hooks.json");
const CODEX_SESSIONS_DIR = join(homedir(), ".codex", "sessions");
const CLEAN_TRANSCRIPTS_DIR = join(DATA_DIR, "codex-clean");
const CLEAN_TRANSCRIPTS_READABLE_DIR = join(CLEAN_TRANSCRIPTS_DIR, "readable");
const CLEAN_TRANSCRIPTS_STRUCTURED_DIR = join(CLEAN_TRANSCRIPTS_DIR, "structured");
const COMMENT_IMAGES_DIR = join(DATA_DIR, "comment-images");
const PENDING_COMMENT_IMAGES_DIR = join(DATA_DIR, "comment-images-pending");
const HOOK_SCRIPT = join(ROOT, "hooks", "codex-capture.mjs");
const PORT = Number(process.env.PORT || process.env.SMART_NOTEBOOK_PORT || 4317);
const HOST = process.env.SMART_NOTEBOOK_HOST || "127.0.0.1";
const DESKTOP_USER_DATA_DIR = resolve(process.env.SMART_NOTEBOOK_USER_DATA || dirname(DATA_DIR));
const HOME_SYNC_TOKEN = String(process.env.SMART_NOTEBOOK_HOME_TOKEN || "").trim();
const CLOUD_MODE = process.env.SMART_NOTEBOOK_CLOUD_MODE === "true";
// The interface exposes a single "undo last change" action. Keeping multiple
// full-state snapshots makes notebook.json grow by the size of the database on
// every action and can exhaust the desktop server heap once Codex history is
// large. Retain only the snapshot required by the visible one-step undo.
const UNDO_STACK_LIMIT = 1;
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || "";
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const CLOUD_ALLOWED_EMAILS = new Set(
  (process.env.CLOUD_ALLOWED_EMAILS || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean),
);
const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

let stateQueue = Promise.resolve();
let startupCycleQueued = false;
let cachedLocalState = null;
let cachedLocalStateSignature = "";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function assertCloudConfiguration() {
  if (!CLOUD_MODE) return;
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Cloud mode is missing Supabase configuration.");
  }
  if (!CLOUD_ALLOWED_EMAILS.size) {
    throw new Error("Cloud private beta needs CLOUD_ALLOWED_EMAILS.");
  }
}

function nowIso() {
  return new Date().toISOString();
}

function readDesktopRuntimeStatus() {
  const localOnly = existsSync(join(DESKTOP_USER_DATA_DIR, "cloud-sync.local-only"));
  const path = join(DESKTOP_USER_DATA_DIR, "cloud-sync.json");
  if (localOnly) {
    return {
      desktopOnline: true,
      cloudSync: { connected: false, disabled: true, localOnly: true },
    };
  }
  if (!existsSync(path) || existsSync(join(DESKTOP_USER_DATA_DIR,"cloud-sync.reauth"))) {
    return {
      desktopOnline: true,
      cloudSync: { connected: false },
    };
  }
  try {
    const config = JSON.parse(readFileSync(path, "utf8"));
    return {
      desktopOnline: true,
      cloudSync: {
        connected: Boolean(config.endpoint && config.encryptedToken),
        endpoint: String(config.endpoint || ""),
        pairedAt: String(config.pairedAt || ""),
        lastSyncAt: String(config.lastSyncAt || ""),
      },
    };
  } catch {
    return {
      desktopOnline: true,
      cloudSync: { connected: false, error: "同步配置无法读取" },
    };
  }
}

function dayKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function timestampFallsOnDate(value, date) {
  if (!value) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && dayKey(parsed) === date;
}

function dayOffset(offset) {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return dayKey(date);
}

function isoAt(dateKey, hour, minute = 0) {
  const date = new Date(`${dateKey}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00`);
  return date.toISOString();
}

function uid(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, Number(value) || 0));
}

function cleanText(value, max = 20000) {
  return String(value ?? "").replace(/\u0000/g, "").trim().slice(0, max);
}

const captureSources = new Set(["manual", "import", "codex", "wechat_official", "wecom"]);

const TRASH_RETENTION_MS = 15 * 24 * 60 * 60 * 1000;

function isStandaloneTodayTodo(item) {
  return Boolean(item?.entryKind === "today_todo");
}

function todayTodoSortValue(item) {
  const explicit = Number(item?.sortRank);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const created = Date.parse(item?.createdAt || "");
  return Number.isFinite(created) ? created : 0;
}

function todayTodoPinTier(item) {
  if (item?.pinned && item?.priorityPinned) return 0;
  if (item?.pinned) return 1;
  return 2;
}

function compareTodayTodos(left, right) {
  if (left.status === "planned" && right.status !== "planned") return -1;
  if (right.status === "planned" && left.status !== "planned") return 1;
  const pinTierDelta = todayTodoPinTier(left) - todayTodoPinTier(right);
  if (pinTierDelta) return pinTierDelta;
  const rankDelta = todayTodoSortValue(right) - todayTodoSortValue(left);
  if (rankDelta) return rankDelta;
  return String(right.createdAt || "").localeCompare(String(left.createdAt || ""))
    || String(left.id || "").localeCompare(String(right.id || ""));
}

function repairUnmarkedTodayTodoRollovers(state) {
  const result=noteOperation("todos.repair",state,["dailyTasks"],{date:dayKey()});
  state.dailyTasks=result.patch.dailyTasks;
  return result.value;
}



function reconcileDuplicateCarryOverTodayTodos(state, targetDate = dayKey()) {
  const result=noteOperation("todos.dedupe",state,["dailyTasks"],{date:targetDate});
  state.dailyTasks=result.patch.dailyTasks;
  return result.value;
}

function hasDuplicateCarryOverTodayTodos(state, targetDate = dayKey()) {
  const seen = new Set();
  for (const item of state.dailyTasks || []) {
    if (
      item?.entryKind !== "today_todo" ||
      item.status !== "planned" ||
      item.date !== targetDate ||
      item.source !== "carry_over" ||
      !item.carriedFromId ||
      item.deletedAt ||
      item.trashedAt
    ) continue;
    const identity = todoLineageId(item, state.dailyTasks);
    if (!identity) continue;
    const key = `${targetDate}|${identity}`;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

function polishTodayTodoTitle(value) {
  const raw = cleanText(value, 240)
    .replace(/^[\s•*#-]+/u, "")
    .replace(/^我\s*(?:今天|今日|现在|待会|一会)\s*(?:要|得|需要|想|打算|计划|准备|必须)?\s*/u, "")
    .replace(/^(?:今天|今日)\s*(?:我\s*)?(?:要|得|需要|想|必须)?\s*/u, "")
    .replace(/^(?:然后|接着|另外|还有|其次)\s*/u, "")
    .replace(/^(?:我\s*)?(?:还?要|得|需要|想|打算|计划|准备|必须)\s*/u, "")
    .replace(/[。！!；;]+$/u, "")
    .replace(/\s+/g, " ")
    .trim();
  return raw || cleanText(value, 240);
}

function splitTodayTodoInput(value) {
  const input = cleanText(value, 4000)
    .replace(/\r\n?/g, "\n")
    .replace(/(^|\s)(\d{1,2}[.、）)])\s*/gu, "$1\n")
    .replace(/([。！？；;])\s*/gu, "$1\n");
  const segments = input
    .split(/\n+/u)
    .flatMap((line) => line.split(/(?:，|,)?\s*(?:另外|还有|其次|接着|然后|我还要)\s*/u))
    .map((item) => item.replace(/^[\s•*#-]+/u, "").replace(/[。！!；;]+$/u, "").trim())
    .filter((item) => item.length >= 2)
    .slice(0, 20);
  const seen = new Set();
  return segments
    .map((segment) => ({ raw: segment, title: polishTodayTodoTitle(segment) }))
    .filter((item) => {
      const key = item.title.replace(/[\s，,。.!！]/gu, "").toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 12);
}

function buildTodayTodoSuggestions(state) {
  if (!state.captures.some(c=>c.source==="codex"&&c.kind==="user_prompt"&&c.actionable!==false)) return [];
  return noteOperation("todos.suggest",state,["captures","dailyTasks","meta"]).value;
}

function rollOverIncompleteTodayTodos(state, today = dayKey()) {
  const result=noteOperation("todos.roll",state,["dailyTasks"],{date:today});
  state.dailyTasks=result.patch.dailyTasks;
  return result.value;
}

function redactSecrets(value) {
  return cleanText(value)
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[已遮盖的 OpenAI 密钥]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[已遮盖的 GitHub 令牌]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi, "Bearer [已遮盖]")
    .replace(
      /((?:password|passwd|token|secret|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi,
      "$1[已遮盖]",
    );
}

function contentFingerprint(value) {
  return createHash("sha256").update(cleanText(value).replace(/\s+/g, " ")).digest("hex").slice(0, 24);
}



function createTaskStep(input, index = 0, current = false) {
  return {
    id: cleanText(input?.id, 160) || uid("step"),
    title: cleanText(input?.title, 240) || "明确这一步要完成的结果",
    owner: ["me", "ai", "both"].includes(input?.owner) ? input.owner : "me",
    status: input?.status === "done" ? "done" : current ? "current" : "pending",
    order: Number.isFinite(Number(input?.order)) ? Number(input.order) : index,
    startDate: cleanText(input?.startDate, 10),
    dueDate: cleanText(input?.dueDate, 10),
    estimatedMinutes: clamp(input?.estimatedMinutes || 0, 0, 1440),
    completedAt: cleanText(input?.completedAt, 40),
  };
}

function normalizeTask(task) {
  let steps = Array.isArray(task.steps)
    ? task.steps.map((step, index) => createTaskStep(step, index, step.status === "current"))
    : [];
  if (!steps.length && task.status !== "done") {
    steps = [
      createTaskStep(
        {
          title: task.nextAction || task.title,
          owner: task.owner,
          estimatedMinutes: task.estimatedMinutes,
          startDate: task.startDate,
          dueDate: task.dueDate,
        },
        0,
        true,
      ),
    ];
  }
  steps.sort((left, right) => left.order - right.order);
  steps.forEach((step, index) => {
    step.order = index;
  });

  if (task.status === "done") {
    for (const step of steps) {
      step.status = "done";
      step.completedAt ||= task.completedAt || task.updatedAt || nowIso();
    }
    task.currentStepId = "";
    task.nextAction = "";
    task.progress = 100;
  } else {
    let current = steps.find((step) => step.id === task.currentStepId && step.status !== "done");
    current ||= steps.find((step) => step.status === "current" && step.status !== "done");
    current ||= steps.find((step) => step.status !== "done");
    for (const step of steps) {
      if (step.status !== "done") step.status = step.id === current?.id ? "current" : "pending";
    }
    task.currentStepId = current?.id || "";
    task.nextAction = current?.title || task.nextAction || task.title;
    if (steps.length > 1) {
      task.progress = Math.round((steps.filter((step) => step.status === "done").length / steps.length) * 100);
    }
  }
  task.steps = steps;
  task.description = cleanText(task.description || task.why, 1200);
  task.progressType = ["percentage", "stage", "checklist"].includes(task.progressType)
    ? task.progressType
    : steps.length > 1
      ? "checklist"
      : "percentage";
  task.importance = task.importance === "not_important" ? "not_important" : "important";
  task.urgency = task.urgency === "urgent" ? "urgent" : "not_urgent";
  task.currentStage = ["planning", "preparing", "executing", "verifying", "stable"].includes(
    task.currentStage,
  )
    ? task.currentStage
    : task.status === "done"
      ? "stable"
      : task.status === "verifying"
        ? "verifying"
        : task.progress >= 50
          ? "executing"
          : task.progress > 0
            ? "preparing"
            : "planning";
  task.lastActivityAt = cleanText(task.lastActivityAt || task.updatedAt || task.createdAt, 40);
  task.completionCriteria = cleanText(
    task.completionCriteria || steps.at(-1)?.title || `完成“${task.title}”并确认结果可用`,
    500,
  );
  task.sourceCaptureIds = Array.isArray(task.sourceCaptureIds) ? task.sourceCaptureIds : [];
  task.version = Math.max(1, Number(task.version) || 1);
  return task;
}

function captureCanDriveTasks(capture) {
  if (capture?.hiddenAt || capture?.favoritedAt) return false;
  if (!["user_prompt", "note", "import"].includes(capture?.kind)) return false;
  const content = capture?.source === "codex" || capture?.kind === "user_prompt"
    ? stripCodexEnvelope(capture?.content)
    : cleanText(capture?.content);
  if (!content || /<heartbeat>|<automation_id>|<current_time>/i.test(content)) return false;
  return true;
}

function createDefaultPlanningProfile() {
  return {
    summary: "围绕具身智能与可靠机器人系统，持续推进研究学习、研究生申请准备和导师沟通。",
    updatedAt: nowIso(),
    tracks: [
      {
        id: "research-contact",
        title: "导师联络与研究申请",
        goal: "把研究匹配判断转成经过核对的联系与申请动作。",
        milestone: "本周完成一轮目标、材料与联系节奏核对。",
        nextAction: "从已确认的目标中选定一个可推进对象，并核对材料与研究匹配。",
        weeklyCadence: "每周 2 次",
        active: true,
        priority: 1,
        keywords: ["导师", "老师", "套词", "联系", "邮件", "申请", "研究计划", "推荐信"],
        sourceLabel: "个人长期主线",
        rationale: "这是长期申请路径的一部分，但只在目标和材料已核对时安排给你。",
        aiPreparation: "根据你确认的目标，整理研究方向、邮件要点和材料缺口。",
      },
      {
        id: "admission-opportunities",
        title: "推免与夏令营机会",
        goal: "持续追踪官方报名通道、截止日期和材料要求。",
        milestone: "维护一份仍有效、可行动的机会清单。",
        nextAction: "核对一所目标院校的官方报名信息与材料要求。",
        weeklyCadence: "每周 2–3 次",
        active: true,
        priority: 2,
        keywords: ["推免", "夏令营", "报名", "院校", "保研", "截止", "材料", "招生"],
        sourceLabel: "个人长期主线",
        rationale: "机会和截止日期会变化，只有来自官网的有效信息才会变成你的行动。",
        aiPreparation: "整理本周待核对的官网入口、截止日期与材料清单，不替你虚构机会。",
      },
      {
        id: "embodied-learning",
        title: "具身智能系统学习",
        goal: "以可输出的学习，推进具身智能、VLA 与闭环机器人系统能力。",
        milestone: "形成可复用的论文笔记、知识点或小型验证产出。",
        nextAction: "完成一个问题导向的阅读单元，并写下结论、疑问和下一步。",
        weeklyCadence: "每周 3 次",
        active: true,
        priority: 3,
        keywords: ["具身", "机器人", "VLA", "文献", "论文", "world model", "强化学习", "仿真", "复现"],
        sourceLabel: "个人长期主线",
        rationale: "这条主线按稳定节奏推进，不因为临时聊天而被完全挤掉。",
        aiPreparation: "先提取论文的问题、方法、证据和可复现点；阅读判断仍由你完成。",
      },
    ],
  };
}

function normalizeState(state) {
  return noteOperation("state.normalize",state,Object.keys(state),{defaults:createDefaultPlanningProfile(),defaultDir:CODEX_SESSIONS_DIR}).patch;
}

function createSeedState() {
  const today = dayOffset(0);
  const yesterday = dayOffset(-1);
  const beforeYesterday = dayOffset(-2);
  const createdAt = nowIso();

  const tasks = [
    {
      id: "task-smart-notebook",
      title: "把工作台升级成自跟随智能笔记本",
      project: "主线笔记",
      owner: "both",
      priority: "high",
      status: "active",
      progress: 92,
      startDate: beforeYesterday,
      dueDate: "",
      estimatedMinutes: 120,
      nextAction: "连续使用一周，检查记录与计划是否自然衔接",
      why: "减少每天维护计划的负担，让真实工作自动沉淀成可继续的主线。",
      createdAt: isoAt(beforeYesterday, 18, 20),
      updatedAt: isoAt(today, 10, 40),
      completedAt: "",
      sourceCaptureIds: ["seed-capture-1"],
    },
    {
      id: "task-codex-capture",
      title: "让 Codex 对话自动进入每日记录",
      project: "自动记录",
      owner: "ai",
      priority: "high",
      status: "active",
      progress: 90,
      startDate: yesterday,
      dueDate: "",
      estimatedMinutes: 60,
      nextAction: "在下一次 Codex 对话中确认本机允许这个记录 Hook",
      why: "只有对话能自动进入，网页才不需要成为一件额外维护的事情。",
      createdAt: isoAt(yesterday, 16, 25),
      updatedAt: isoAt(today, 11, 10),
      completedAt: "",
      sourceCaptureIds: ["seed-capture-2"],
    },
    {
      id: "task-planning-method",
      title: "形成适合自己的跨天任务规划方法",
      project: "个人方法",
      owner: "me",
      priority: "normal",
      status: "active",
      progress: 25,
      startDate: today,
      dueDate: "",
      estimatedMinutes: 45,
      nextAction: "用一项真实的长期学习任务测试拆分与顺延",
      why: "AI 可以提供方案，但学习内容和优先级判断仍需要自己检查。",
      createdAt: isoAt(today, 9, 35),
      updatedAt: isoAt(today, 9, 35),
      completedAt: "",
      sourceCaptureIds: ["seed-capture-3"],
    },
    {
      id: "task-motion-morgen",
      title: "拆解 Motion 与 Morgen 的计划交互",
      project: "竞品研究",
      owner: "ai",
      priority: "normal",
      status: "done",
      progress: 100,
      startDate: yesterday,
      dueDate: "",
      estimatedMinutes: 50,
      nextAction: "",
      why: "用真实产品的成熟设计修正原工作台的尺寸、层级和自动化方式。",
      createdAt: isoAt(yesterday, 9, 0),
      updatedAt: isoAt(yesterday, 18, 10),
      completedAt: isoAt(yesterday, 18, 10),
      sourceCaptureIds: ["seed-capture-4"],
    },
  ];

  const captures = [
    {
      id: "seed-capture-1",
      source: "codex",
      kind: "user_prompt",
      content: "我希望它不是需要我维护的任务管理器，而是能够跟着我工作的智能笔记本。",
      occurredAt: isoAt(today, 8, 42),
      sessionId: "current-product-thread",
      turnId: "positioning",
      cwd: ROOT,
      status: "processed",
    },
    {
      id: "seed-capture-2",
      source: "codex",
      kind: "user_prompt",
      content: "我想要实现我在 Codex 里聊天的东西，也能够自动接入网页。",
      occurredAt: isoAt(today, 9, 8),
      sessionId: "current-product-thread",
      turnId: "codex-capture",
      cwd: ROOT,
      status: "processed",
    },
    {
      id: "seed-capture-3",
      source: "manual",
      kind: "note",
      content: "长期任务每天只安排一部分，学习和判断必须自己做，AI 可以先准备资料。",
      occurredAt: isoAt(today, 9, 35),
      sessionId: "",
      turnId: "",
      cwd: ROOT,
      status: "processed",
    },
    {
      id: "seed-capture-4",
      source: "codex",
      kind: "assistant_result",
      content: "完成 Motion AI Agenda 与 Morgen AI Planner 的界面和交互研究，并形成融合方案。",
      occurredAt: isoAt(yesterday, 18, 10),
      sessionId: "current-product-thread",
      turnId: "research-result",
      cwd: ROOT,
      status: "processed",
    },
  ];

  const timeline = [
    {
      id: "event-today-1",
      kind: "decision",
      title: "产品定位改为“自跟随智能笔记本”",
      detail: "网页不再要求每天维护字段，只负责呈现从文字与对话中沉淀出的主线。",
      occurredAt: isoAt(today, 8, 42),
      source: "codex",
      taskId: "task-smart-notebook",
      captureId: "seed-capture-1",
    },
    {
      id: "event-today-2",
      kind: "plan",
      title: "确定 Codex 自动记录是必要入口",
      detail: "保存可见提问和最终回答，隐藏思考过程不进入笔记。",
      occurredAt: isoAt(today, 9, 8),
      source: "codex",
      taskId: "task-codex-capture",
      captureId: "seed-capture-2",
    },
    {
      id: "event-today-3",
      kind: "note",
      title: "明确 AI 与自己的分工边界",
      detail: "AI 先搜集、整理与准备；阅读、学习、判断和最终决定由自己完成。",
      occurredAt: isoAt(today, 9, 35),
      source: "manual",
      taskId: "task-planning-method",
      captureId: "seed-capture-3",
    },
    {
      id: "event-today-4",
      kind: "progress",
      title: "开始制作可运行的完整产品",
      detail: "重构白色文档流、日程预览、本地数据与自动记录层。",
      occurredAt: isoAt(today, 10, 40),
      source: "ai",
      taskId: "task-smart-notebook",
      captureId: "",
    },
    {
      id: "event-yesterday-1",
      kind: "result",
      title: "完成 Motion 与 Morgen 竞品拆解",
      detail: "采用 Motion 的每日文档层级，以及 Morgen 的先预览、再采用和直接拖动调整。",
      occurredAt: isoAt(yesterday, 18, 10),
      source: "codex",
      taskId: "task-motion-morgen",
      captureId: "seed-capture-4",
    },
    {
      id: "event-yesterday-2",
      kind: "decision",
      title: "放弃以任务卡片为中心的旧版结构",
      detail: "每日时间线成为主入口，长期任务退到背后持续维护。",
      occurredAt: isoAt(yesterday, 16, 20),
      source: "ai",
      taskId: "task-smart-notebook",
      captureId: "",
    },
    {
      id: "event-before-1",
      kind: "capture",
      title: "第一版工作台暴露出维护成本",
      detail: "页面需要反复手动输入、编辑和重新生成计划，无法真正跟随工作。",
      occurredAt: isoAt(beforeYesterday, 20, 10),
      source: "manual",
      taskId: "task-smart-notebook",
      captureId: "",
    },
  ];

  return normalizeState({
    meta: {
      schemaVersion: 4,
      createdAt,
      updatedAt: createdAt,
      lastOpenedDate: today,
    },
    tasks,
    captures,
    timeline,
    days: [
      {
        date: today,
        headline: "让记录跟上工作，而不是让工作迁就记录",
        summary: "今天集中完成产品重构、Codex 接入和第一轮真实审核。",
        planReason: "这三项都在同一条产品主线上，先完成可运行闭环，再用实际页面检查体验。",
        taskIds: ["task-smart-notebook", "task-codex-capture", "task-planning-method"],
        sessions: [
          {
            id: "session-today-1",
            taskId: "task-smart-notebook",
            title: "完成智能笔记本核心闭环",
            startMinutes: 9 * 60 + 30,
            durationMinutes: 120,
            owner: "both",
            status: "planned",
          },
          {
            id: "session-today-2",
            taskId: "task-codex-capture",
            title: "验证 Codex 自动记录",
            startMinutes: 14 * 60,
            durationMinutes: 60,
            owner: "ai",
            status: "planned",
          },
          {
            id: "session-today-3",
            taskId: "task-planning-method",
            title: "自己检查跨天任务拆分",
            startMinutes: 16 * 60,
            durationMinutes: 45,
            owner: "me",
            status: "planned",
          },
        ],
        eventIds: ["event-today-1", "event-today-2", "event-today-3", "event-today-4"],
        reflection: "",
        tomorrowNote: "完成技术接入后，用一周真实工作检验它是否真正减少了计划维护。",
        isClosed: false,
      },
      {
        date: yesterday,
        headline: "把成熟产品的经验转成自己的设计原则",
        summary: "完成竞品研究，并确定“文档主线＋可控日程”的融合方向。",
        planReason: "",
        taskIds: ["task-motion-morgen"],
        sessions: [],
        eventIds: ["event-yesterday-2", "event-yesterday-1"],
        reflection: "真正需要借鉴的不是更多功能，而是让重要信息更大、操作更直接、自动化始终可解释。",
        tomorrowNote: "",
        isClosed: true,
      },
      {
        date: beforeYesterday,
        headline: "发现旧版工作台仍然是一件需要维护的工具",
        summary: "明确问题不在功能数量，而在记录入口和每日连续性。",
        planReason: "",
        taskIds: ["task-smart-notebook"],
        sessions: [],
        eventIds: ["event-before-1"],
        reflection: "如果每天还要先整理格式、再维护任务，它就没有减少负担。",
        tomorrowNote: "",
        isClosed: true,
      },
    ],
    proposals: [],
    dailyTasks: [],
    sourceLinks: [],
    sourceFileStates: [],
    syncRuns: [],
    aiRuns: [],
    errors: [],
    pendingPlan: null,
    settings: {
      aiMode: "codex",
      aiModel: "gpt-5.6-luna",
      deepseekModel: "deepseek-v4-flash",
      autoOrganize: true,
      autoPinHighPriorityTodos: true,
      autoPlanOnFirstOpen: true,
      autoScanCodexHistory: true,
      codexHistoryLookbackDays: 3,
      codexHistoryLastScanAt: "",
      autoPlanGeneratedDates: [],
      captureCodex: true,
      redactSecrets: true,
      workdayStart: 8,
      workdayEnd: 20,
      dailyCapacityMinutes: 360,
      codexSessionsDir: CODEX_SESSIONS_DIR,
      autoUpdateEnabled: true,
      dailyRunTime: "00:00",
      providerApiBase: "https://api.deepseek.com",
      temperature: 0.2,
      maxTokens: 4000,
      timeoutSeconds: 120,
      retryCount: 1,
    },
    processedHookEventIds: [],
    processedCodexMessageIds: [],
    actionHistory: [],
    undoStack: [],
  });
}

async function ensureData() {
  await mkdir(DATA_DIR, { recursive: true });
  await mkdir(AI_WORKSPACE, { recursive: true });
  await mkdir(CLEAN_TRANSCRIPTS_READABLE_DIR, { recursive: true });
  await mkdir(CLEAN_TRANSCRIPTS_STRUCTURED_DIR, { recursive: true });
  await mkdir(COMMENT_IMAGES_DIR, { recursive: true });
  await mkdir(PENDING_COMMENT_IMAGES_DIR, { recursive: true });
  if (!existsSync(STORE_PATH)) {
    const initialState = process.env.SMART_NOTEBOOK_EMPTY_SEED === "true"
      ? createCloudInitialState()
      : createSeedState();
    await writeState(initialState);
  }
}

function createCloudInitialState() {
  // The local seed is intentionally useful for a first-run demo. A cloud user
  // must start with an empty private workspace instead of receiving its data.
  const state = createSeedState();
  const createdAt = nowIso();
  state.meta = {
    schemaVersion: 5,
    createdAt,
    updatedAt: createdAt,
    lastOpenedDate: "",
  };
  state.tasks = [];
  state.captures = [];
  state.timeline = [];
  state.days = [];
  state.proposals = [];
  state.dailyTasks = [];
  state.sourceLinks = [];
  state.sourceFileStates = [];
  state.syncRuns = [];
  state.aiRuns = [];
  state.errors = [];
  state.pendingPlan = null;
  state.processedHookEventIds = [];
  state.processedCodexMessageIds = [];
  state.actionHistory = [];
  state.undoStack = [];
  state.settings.aiMode = "deepseek";
  state.settings.captureCodex = false;
  state.settings.autoScanCodexHistory = false;
  state.settings.codexSessionsDir = "disabled-in-cloud";
  state.settings.autoUpdateEnabled = false;
  state.settings.autoPlanGeneratedDates = [];
  return normalizeState(state);
}

function localStateSignature() {
  if (!existsSync(STORE_PATH)) return "";
  const stats = statSync(STORE_PATH);
  return `${stats.size}:${stats.mtimeMs}`;
}

const revisions = new WeakMap();
async function readState(options = {}) {
  await ensureData();
  const signature = localStateSignature();
  if (!options.fresh && cachedLocalState && signature === cachedLocalStateSignature) {
    return cachedLocalState;
  }
  if (options.fresh && cachedLocalState && signature && signature === cachedLocalStateSignature) {
    const cloned = structuredClone(cachedLocalState);
    const rev = revisions.get(cachedLocalState);
    if (rev) revisions.set(cloned, rev);
    return cloned;
  }
  let raw;
  let lastReadError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      raw = await readFile(STORE_PATH, "utf8");
      break;
    } catch (error) {
      lastReadError = error;
      if (attempt < 2) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 150 * (attempt + 1)));
      }
    }
  }
  // A temporary lock, permission failure or rename race must never be treated
  // as corrupt user data. Keep the original file and surface the read error.
  if (raw === undefined) throw lastReadError;

  try {
    const state = JSON.parse(raw);
    if (!Array.isArray(state.tasks) || !Array.isArray(state.days)) {
      throw new Error("invalid state");
    }
    const normalized = normalizeState(state);
    const hash = createHash("sha256").update(raw).digest("hex");
    revisions.set(normalized, hash);
    if (options.fresh) {
      cachedLocalState = structuredClone(normalized);
      cachedLocalStateSignature = signature;
      revisions.set(cachedLocalState, hash);
    } else {
      cachedLocalState = normalized;
      cachedLocalStateSignature = signature;
    }
    return normalized;
  } catch {
    throw new Error("当前账号的笔记文件无法解析，已停止写入和同步，请先恢复此账号的备份");
  }
}

async function writeState(state) {
  await mkdir(DATA_DIR, { recursive: true });
  state.meta.updatedAt = nowIso();
  const revision = await new Promise((resolveSave, reject) => {
    const child = spawn(process.env.MAINLINE_HOST, ["save", revisions.get(state) || "missing"], {
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"]
    });
    let hash = "", message = "";
    child.stdout.on("data", bytes => { hash += bytes.toString(); });
    child.stderr.setEncoding("utf8").on("data", text => { message += text; });
    child.once("error", reject);
    child.stdin.on("error", reject);
    child.once("close", code => {
      if (code === 0 && /^[a-f0-9]{64}$/.test(hash)) resolveSave(hash);
      else reject(new Error(message.trim() || "笔记未写入磁盘"));
    });
    child.stdin.end(JSON.stringify(state));
  });
  revisions.set(state, revision);
  cachedLocalState = state;
  cachedLocalStateSignature = localStateSignature();
}

async function supabaseRequest(path, init = {}) {
  assertCloudConfiguration();
  const response = await fetch(`${SUPABASE_URL}${path}`, {
    ...init,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
  if (!response.ok) {
    throw new Error(`Cloud data request failed (${response.status}): ${cleanText(await response.text(), 500)}`);
  }
  return response.status === 204 ? null : response.json();
}

async function getCloudUser(request) {
  assertCloudConfiguration();
  const authorization = String(request.headers.authorization || "");
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token) throw new HttpError(401, "请先通过邮件链接登录。");
  const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) throw new HttpError(401, "登录链接已失效，请重新发送一封登录邮件。");
  const user = await response.json();
  const email = cleanText(user?.email, 320).toLowerCase();
  if (!email || !CLOUD_ALLOWED_EMAILS.has(email)) {
    throw new HttpError(403, "这个邮箱尚未被加入私测名单。");
  }
  return { id: cleanText(user.id, 80), email };
}

async function readCloudState(user) {
  const userId = encodeURIComponent(user.id);
  const records = await supabaseRequest(
    `/rest/v1/notebook_states?select=state&user_id=eq.${userId}&limit=1`,
  );
  if (Array.isArray(records) && records[0]?.state) return normalizeState(records[0].state);
  const initial = createCloudInitialState();
  await supabaseRequest("/rest/v1/notebook_states", {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
    body: JSON.stringify({ user_id: user.id, state: initial }),
  });
  const afterInsert = await supabaseRequest(
    `/rest/v1/notebook_states?select=state&user_id=eq.${userId}&limit=1`,
  );
  if (Array.isArray(afterInsert) && afterInsert[0]?.state) return normalizeState(afterInsert[0].state);
  return initial;
}

async function writeCloudState(user, state) {
  state.meta.updatedAt = nowIso();
  const userId = encodeURIComponent(user.id);
  await supabaseRequest(`/rest/v1/notebook_states?user_id=eq.${userId}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ state, updated_at: state.meta.updatedAt }),
  });
}

function decodeUndoSnapshot(undo) {
  if (undo?.snapshot && typeof undo.snapshot === "object") return undo.snapshot;
  if (undo?.snapshotEncoding !== "gzip-base64" || !undo.snapshotData) {
    throw new Error("撤销快照无法读取");
  }
  return JSON.parse(gunzipSync(Buffer.from(undo.snapshotData, "base64")).toString("utf8"));
}

function ensureDay(state, date = dayKey()) {
  let day = state.days.find((item) => item.date === date);
  if (!day) {
    day = {
      date,
      headline: "当天回顾",
      summary: "新出现的计划、进展和成果会自动沉淀在这里。",
      planReason: "根据长期任务和最近变化生成今天适合推进的部分。",
      taskIds: [],
      sessions: [],
      eventIds: [],
      reflection: "",
      tomorrowNote: "",
      isClosed: false,
      manualInputs: [],
    };
    state.days.push(day);
  }
  day.manualInputs = normalizeDailyManualInputs(day.manualInputs);
  return day;
}

function normalizeDailyManualInputs(value) {
  const byId = new Map();
  for (const raw of Array.isArray(value) ? value : []) {
    const content = cleanText(raw?.content, 6000);
    if (!content) continue;
    const createdAt = cleanText(raw?.createdAt, 40) || nowIso();
    const id = cleanText(raw?.id, 160) || `diary-input-${contentFingerprint(`${createdAt}|${content}`).slice(0, 24)}`;
    const item = {
      id,
      content,
      createdAt,
      source: ["desktop", "wechat", "mobile"].includes(raw?.source) ? raw.source : "desktop",
    };
    const previous = byId.get(id);
    if (!previous || Date.parse(item.createdAt) >= Date.parse(previous.createdAt)) byId.set(id, item);
  }
  return [...byId.values()]
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
    .slice(-100);
}

function collectDailyTodoFacts(state, date) {
  const visibleTodos = state.dailyTasks.filter(
    (task) => task.entryKind === "today_todo" && !task.trashedAt,
  );
  const completedTodos = visibleTodos.filter((task) => timestampFallsOnDate(task.completedAt, date));
  const proposedTodos = visibleTodos.filter(
    (task) => task.source !== "carry_over"
      && !task.carriedFromId
      && (timestampFallsOnDate(task.proposedAt, date) || timestampFallsOnDate(task.createdAt, date)),
  );
  const todoNotes = visibleTodos.flatMap((task) =>
    (task.comments || [])
      .filter((comment) => (
        comment
        && !comment.deletedAt
        && timestampFallsOnDate(comment.createdAt || comment.updatedAt, date)
        && (
          cleanText(comment.content || comment.rawContent, 600)
          || (comment.attachments || []).some((attachment) => attachment && !attachment.deletedAt)
        )
      ))
      .map((comment) => ({ task, comment })),
  );
  return { visibleTodos, completedTodos, proposedTodos, todoNotes };
}

function reconcileDailySummaryTodoFacts(summary, facts = {}) {
  const completedTodos = Array.isArray(facts.completedTodos) ? facts.completedTodos : [];
  const proposedTodos = Array.isArray(facts.proposedTodos) ? facts.proposedTodos : [];
  const todoNotes = Array.isArray(facts.todoNotes) ? facts.todoNotes : [];
  const sentences = cleanText(summary, 1200).match(/[^。！？!?；;]+[。！？!?；;]?/g) || [];
  const ungroundedTodoClaim = /(?:(?:新增|新记下|添加|记下|录入)[^。！？!?；;]{0,100}(?:待办|件事)|(?:给|为)[^。！？!?；;]{0,80}(?:补充|新增)[^。！？!?；;]{0,30}(?:待办)?笔记)/;
  const grounded = sentences
    .map((sentence) => sentence.trim())
    .filter(Boolean)
    .filter((sentence) => !ungroundedTodoClaim.test(sentence));
  if (completedTodos.length) {
    grounded.push(`今天实际完成的待办包括${completedTodos.slice(-3).map((task) => task.title).join("、")}${completedTodos.length > 3 ? `等 ${completedTodos.length} 项` : ""}。`);
  }
  if (proposedTodos.length) {
    grounded.push(`今天新记下了${proposedTodos.slice(-3).map((task) => task.title).join("、")}${proposedTodos.length > 3 ? `等 ${proposedTodos.length} 件事` : ""}。`);
  }
  if (todoNotes.length) {
    const notedTitles = [...new Set(todoNotes.map(({ task }) => task?.title).filter(Boolean))].slice(0, 2);
    grounded.push(`今天还给${notedTitles.join("、")}补充了 ${todoNotes.length} 条待办笔记。`);
  }
  return cleanText(grounded.join(""), 420);
}

function readHookEvents() {
  if (!existsSync(HOOK_QUEUE)) return [];
  try {
    return readFileSync(HOOK_QUEUE, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((event) => event.id && event.content);
  } catch {
    return [];
  }
}

function syncHookEvents(state) {
  const events = readHookEvents();
  const seen=new Set(state.processedHookEventIds||[]);
  if(!events.some(e=>!seen.has(e.id)))return 0;
  const fields=["processedHookEventIds","settings","captures","timeline","days"];
  Object.assign(state,noteOperation("codex.hooks",state,fields,{events}).patch);
  return Math.max(0,events.length-state.processedHookEventIds.length);
}

function stripCodexEnvelope(value) {
  let text = cleanText(value, 12000)
    .replace(/<in-app-browser-context[\s\S]*?<\/in-app-browser-context>/gi, "")
    .replace(/<recommended_plugins>[\s\S]*?<\/recommended_plugins>/gi, "")
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, "")
    .replace(/^\s*##\s*My request for Codex:\s*/i, "")
    .replace(/\[\]\s*/g, "")
    .trim();
  if (/<heartbeat>|<automation_id>|<current_time>/i.test(text)) return "";
  if (text.length % 2 === 0) {
    const midpoint = text.length / 2;
    if (text.slice(0, midpoint).trim() === text.slice(midpoint).trim()) {
      text = text.slice(0, midpoint).trim();
    }
  }
  return text;
}

function renderCleanTranscriptMarkdown(transcript) {
  const entries = Array.isArray(transcript?.entries) ? transcript.entries : [];
  const sections = entries.map((entry) => {
    const heading =
      entry.kind === "assistant_commentary"
        ? "Codex 可见进度"
        : entry.kind === "assistant_result" || entry.role === "assistant"
          ? "Codex 最终回答"
          : entry.kind === "task_started"
            ? "任务开始"
            : entry.kind === "task_complete"
              ? "任务结束"
              : "你说";
    return `## ${heading} · ${entry.occurredAt}\n\n${cleanText(entry.content, 20000)}`;
  });
  return [
    "# Codex 纯净对话",
    "",
    "> 自动生成的阅读副本。只保留用户提问、Codex 可见进度、最终回答和任务起止；原始会话文件未被修改。",
    "",
    `- 会话 ID：${transcript.sessionId}`,
    `- 原始来源：${transcript.sourcePath}`,
    `- 副本更新：${transcript.updatedAt}`,
    "",
    sections.join("\n\n---\n\n"),
    "",
  ].join("\n");
}

function countCleanTranscriptFiles() {
  if (!existsSync(CLEAN_TRANSCRIPTS_READABLE_DIR)) return 0;
  return readdirSync(CLEAN_TRANSCRIPTS_READABLE_DIR, { withFileTypes: true }).filter(
    (entry) => entry.isFile() && entry.name.endsWith(".md"),
  ).length;
}

function locateCodexCli() {
  const candidates = [
    process.env.CODEX_CLI_PATH,
    join(homedir(), "AppData", "Local", "OpenAI", "Codex", "codex.exe"),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep looking.
    }
  }

  const binRoot = join(homedir(), "AppData", "Local", "OpenAI", "Codex", "bin");
  if (existsSync(binRoot)) {
    const stack = [binRoot];
    const found = [];
    while (stack.length) {
      const current = stack.pop();
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.name.toLowerCase() === "codex.exe") found.push(full);
      }
    }
    found.sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
    if (found[0]) return found[0];
  }

  return "";
}

function hookInstalled() {
  if (!existsSync(USER_HOOKS)) return false;
  try {
    return readFileSync(USER_HOOKS, "utf8").includes("codex-capture.mjs");
  } catch {
    return false;
  }
}

function nextScheduledRun(settings, from = new Date()) {
  if (!settings.autoUpdateEnabled) return "";
  const [hour, minute] = cleanText(settings.dailyRunTime || "00:00", 5)
    .split(":")
    .map((value) => Number(value));
  const next = new Date(from);
  next.setHours(clamp(hour, 0, 23), clamp(minute, 0, 59), 0, 0);
  if (next <= from) next.setDate(next.getDate() + 1);
  return next.toISOString();
}

function clientCaptures(captures) {
  // The full transcript stays in notebook.json and codex-clean.  Sending every
  // long Codex response on every page load can make the desktop shell appear
  // frozen, so the working UI receives a readable preview instead.
  return (captures || []).map((capture) => {
    const content = String(capture.content || "");
    if (content.length <= 3200) return capture;
    return {
      ...capture,
      content: `${content.slice(0, 3200)}\n\n[原始记录已保留在本地，当前仅显示预览]`,
    };
  });
}

const PROVIDER_KEY_CACHE_TTL_MS = 60_000;
let cachedProviderKeyInfo = null;
let cachedProviderKeyAt = 0;

function maskProviderKey(raw) {
  const k = String(raw || "").trim();
  if (!k) return "";
  return k.length <= 8 ? "••••••••" : `${k.slice(0, 3)}••••${k.slice(-4)}`;
}

function getProviderKeyStatus(forceRefresh = false) {
  const envKey = String(process.env.DEEPSEEK_API_KEY || "").trim();
  if (envKey) {
    return { configured: true, source: "env", masked: maskProviderKey(envKey) };
  }
  const now = Date.now();
  if (!forceRefresh && cachedProviderKeyInfo && now - cachedProviderKeyAt < PROVIDER_KEY_CACHE_TTL_MS) {
    return cachedProviderKeyInfo;
  }
  if (!process.env.MAINLINE_HOST || !existsSync(process.env.MAINLINE_HOST)) {
    cachedProviderKeyInfo = { configured: false, source: "none", masked: "" };
    cachedProviderKeyAt = now;
    return cachedProviderKeyInfo;
  }
  try {
    const raw = execFileSync(process.env.MAINLINE_HOST, ["apikey", "status"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    const parsed = JSON.parse(raw);
    cachedProviderKeyInfo = {
      configured: Boolean(parsed?.configured),
      source: String(parsed?.source || "none"),
      masked: String(parsed?.masked || ""),
    };
  } catch {
    cachedProviderKeyInfo = { configured: false, source: "none", masked: "" };
  }
  cachedProviderKeyAt = Date.now();
  return cachedProviderKeyInfo;
}

function mutateProviderKey(action, apiKey = "") {
  cachedProviderKeyInfo = null;
  cachedProviderKeyAt = 0;
  if (!process.env.MAINLINE_HOST || !existsSync(process.env.MAINLINE_HOST)) {
    throw new HttpError(500, "未找到本地凭据宿主服务");
  }
  const raw = execFileSync(process.env.MAINLINE_HOST, ["apikey", action], {
    input: action === "set" ? String(apiKey || "") : undefined,
    encoding: "utf8",
    windowsHide: true,
    timeout: 8000,
  });
  const parsed = JSON.parse(raw);
  cachedProviderKeyInfo = {
    configured: Boolean(parsed?.configured),
    source: String(parsed?.source || "none"),
    masked: String(parsed?.masked || ""),
  };
  cachedProviderKeyAt = Date.now();
  return cachedProviderKeyInfo;
}

function publicState(state) {
  const captures = clientCaptures(state.captures);
  const keyInfo = getProviderKeyStatus();
  if (CLOUD_MODE) {
    const lastCapture = [...state.captures].sort(
      (left, right) => new Date(right.occurredAt).getTime() - new Date(left.occurredAt).getTime(),
    )[0];
    const deepseekConfigured = keyInfo.configured;
    return {
      ...state,
      captures,
      todoRecommendationModelAvailable: recommendationModelAvailable(state.settings, deepseekConfigured),
      todoSuggestions: buildTodayTodoSuggestions(state),
      undoStack: undefined,
      status: {
        serverOnline: true,
        hookInstalled: false,
        hookTrusted: null,
        codexCliAvailable: false,
        aiAvailable: state.settings.aiMode === "rules" || (state.settings.aiMode === "deepseek" && deepseekConfigured),
        deepseekConfigured,
        apiKeyMasked: keyInfo.masked,
        apiKeySource: keyInfo.source,
        codexHistoryAvailable: false,
        lastHistoryScanAt: "",
        recentHistoryImported: 0,
        queuedHookEvents: 0,
        lastCaptureAt: lastCapture?.occurredAt || "",
        dataPath: "云端私有工作区",
        cleanTranscriptPath: "未启用；云端不会读取本机 Codex 聊天目录",
        cleanTranscriptFiles: 0,
        scannedFileCount: 0,
        importErrorCount: state.meta.importErrorCount || 0,
        lastAiRunAt: state.meta.lastSuccessfulAiRunAt || state.aiRuns[0]?.finishedAt || "",
        lastAiProcessedCount: state.aiRuns[0]?.inputCount || 0,
        nextRunAt: "",
        lastError: state.errors.find((error) => !error.resolved)?.message || "",
        lastSyncAt: state.meta.lastSyncAt || "",
      },
    };
  }
  const codexCli = locateCodexCli();
  const deepseekConfigured = keyInfo.configured;
  const hookEvents = readHookEvents();
  const processed = new Set(state.processedHookEventIds || []);
  const lastCapture = [...state.captures].sort(
    (left, right) =>
      new Date(right.occurredAt).getTime() - new Date(left.occurredAt).getTime(),
  )[0];
  return {
    ...state,
    captures,
    todoRecommendationModelAvailable: recommendationModelAvailable(state.settings, deepseekConfigured),
    todoSuggestions: buildTodayTodoSuggestions(state),
    undoStack: undefined,
    status: {
      serverOnline: true,
      hookInstalled: hookInstalled(),
      hookTrusted: null,
      codexCliAvailable: Boolean(codexCli),
      aiAvailable:
        state.settings.aiMode === "rules" ||
        (state.settings.aiMode === "codex" && Boolean(codexCli)) ||
        (state.settings.aiMode === "deepseek" && deepseekConfigured),
      deepseekConfigured,
      apiKeyMasked: keyInfo.masked,
      apiKeySource: keyInfo.source,
      codexHistoryAvailable: existsSync(state.settings.codexSessionsDir || CODEX_SESSIONS_DIR),
      lastHistoryScanAt: state.settings.codexHistoryLastScanAt || "",
      recentHistoryImported: state.meta.recentHistoryImported || 0,
      queuedHookEvents: hookEvents.filter((event) => !processed.has(event.id)).length,
      lastCaptureAt: lastCapture?.occurredAt || "",
      dataPath: STORE_PATH,
      cleanTranscriptPath: CLEAN_TRANSCRIPTS_DIR,
      cleanTranscriptFiles: countCleanTranscriptFiles(),
      scannedFileCount: state.meta.scannedFileCount || 0,
      importErrorCount: state.meta.importErrorCount || 0,
      lastAiRunAt: state.meta.lastSuccessfulAiRunAt || state.aiRuns[0]?.finishedAt || "",
      lastAiProcessedCount: state.aiRuns[0]?.inputCount || 0,
      nextRunAt: nextScheduledRun(state.settings),
      lastError: state.errors.find((error) => !error.resolved)?.message || "",
      lastSyncAt: state.meta.lastSyncAt || "",
    },
  };
}

function queueStartupDailyCycle() {
  if (CLOUD_MODE || startupCycleQueued) return;
  startupCycleQueued = true;
  const timer = setTimeout(() => {
    // Read before entering mutateState. mutateState always persists and emits a
    // local change event, so using it as a no-op check caused an unnecessary
    // cloud sync on every startup.
    void readState()
      .then((snapshot) => {
        if (!dailyCycleDue(snapshot, false)) return null;
        return mutateState(async (current) => {
          if (!dailyCycleDue(current, false)) return;
          await runDailyCycle(current, current.meta.lastDailyRunDate ? "backfill" : "startup");
        });
      })
      .catch((error) => {
        console.error("Background daily cycle failed:", error);
      })
      .finally(() => {
        startupCycleQueued = false;
      });
  }, 10000);
  timer.unref?.();
}

function dailyCycleDue(state, respectScheduledTime = true, now = new Date()) {
  if (!state?.settings?.autoUpdateEnabled || state?.meta?.lastDailyRunDate === dayKey(now)) return false;
  if (!respectScheduledTime) return true;
  const [hour, minute] = cleanText(state.settings.dailyRunTime || "00:00", 5)
    .split(":")
    .map((value) => Number(value));
  return now.getHours() * 60 + now.getMinutes() >= clamp(hour, 0, 23) * 60 + clamp(minute, 0, 59);
}

const localChangeClients = new Set();

function notifyLocalChange() {
  const changedAt = new Date().toISOString();
  const message = `data: ${JSON.stringify({ type: "changed", changedAt })}\n\n`;
  for (const client of localChangeClients) {
    try {
      client.write(message);
    } catch {
      localChangeClients.delete(client);
    }
  }
  homeSyncHandler?.notifyChange?.(changedAt);
}

async function mutateState(mutator, user = null, options = {}) {
  const operation = stateQueue.then(async () => {
    // Mutations always start from a fresh isolated disk snapshot. Read-only
    // requests may reuse the validated cache, but must never observe a state
    // object while an asynchronous mutation is still in progress.
    const state = CLOUD_MODE ? await readCloudState(user) : await readState({ fresh: true });
    if (!CLOUD_MODE) syncHookEvents(state);
    await mutator(state);
    if (CLOUD_MODE) await writeCloudState(user, state);
    else await writeState(state);
    if (options.notify !== false) notifyLocalChange();
    return options.syncSnapshot ? syncSnapshot(state) : publicState(state);
  });
  stateQueue = operation.catch(() => {});
  return operation;
}

function taskScore(task) {
  let score = task.priority === "high" ? 80 : task.priority === "normal" ? 45 : 20;
  const currentStep = task.steps?.find((step) => step.id === task.currentStepId);
  const dueDate = currentStep?.dueDate || task.dueDate;
  const startDate = currentStep?.startDate || task.startDate;
  if (dueDate) {
    const days = Math.ceil(
      (new Date(`${dueDate}T12:00:00`) - new Date(`${dayKey()}T12:00:00`)) /
        86400000,
    );
    if (days <= 0) score += 100;
    else if (days <= 2) score += 70;
    else if (days <= 7) score += 35;
  }
  if (task.progress > 0 && task.progress < 100) score += 30 + task.progress / 5;
  if (startDate && startDate > dayKey()) score -= 200;
  return score;
}

function taskQuadrant(task) {
  const important = task.importance !== "not_important";
  const urgent = task.urgency === "urgent" || Boolean(task.dueDate && task.dueDate <= dayOffset(2));
  if (important && urgent) return 0;
  if (important) return 1;
  if (urgent) return 2;
  return 3;
}

function taskOwnerRank(task) {
  const owner = task.steps?.find((step) => step.id === task.currentStepId)?.owner || task.owner;
  return owner === "me" ? 0 : owner === "both" ? 1 : 2;
}

function compareTasks(left, right) {
  return (
    taskOwnerRank(left) - taskOwnerRank(right) ||
    taskQuadrant(left) - taskQuadrant(right) ||
    taskScore(right) - taskScore(left) ||
    new Date(right.lastActivityAt || right.updatedAt || 0) -
      new Date(left.lastActivityAt || left.updatedAt || 0)
  );
}

function textBigrams(value) {
  const text = cleanText(value, 300).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  if (text.length < 2) return new Set(text ? [text] : []);
  return new Set([...Array(text.length - 1)].map((_, index) => text.slice(index, index + 2)));
}

function taskSimilarity(left, right) {
  const a = textBigrams(left);
  const b = textBigrams(right);
  if (!a.size || !b.size) return 0;
  const overlap = [...a].filter((item) => b.has(item)).length;
  return (2 * overlap) / (a.size + b.size);
}

function buildPlanPreview(state) {
  ensureDay(state);
  return noteOperation("plan.preview",state,["days","tasks","dailyTasks","planningProfile","settings","pendingPlan"]).patch.pendingPlan;
}

function timeResult(method,content,baseDate) {
  return noteOperation(method,{},[],{content,base:baseDate.toISOString()}).value;
}
function parseTemporalEvent(content,baseDate=new Date()){return timeResult("time.one",content,baseDate)}
function parseTemporalEvents(content,baseDate=new Date()){return timeResult("time.all",content,baseDate)}
function localOrganize(captures,state){return noteOperation("organizer.local",state,["tasks"],{captures}).value}

function validateDailySynthesis(result, date, existingPeriods = [], dailyTodoFacts = null) {
  if (!result || typeof result !== "object" || !Array.isArray(result.periods)) {
    throw new Error("每日总结缺少 periods");
  }
  const validTime = (value) => /^([01]\d|2[0-3]):[0-5]\d$/.test(cleanText(value, 5));
  const periods = result.periods.slice(0, 6).map((period, index) => {
    const existingPeriod = existingPeriods[index] || {};
    const startTime = validTime(period.startTime)
      ? cleanText(period.startTime, 5)
      : validTime(existingPeriod.startTime)
        ? cleanText(existingPeriod.startTime, 5)
        : "00:00";
    const endTime = validTime(period.endTime)
      ? cleanText(period.endTime, 5)
      : validTime(existingPeriod.endTime)
        ? cleanText(existingPeriod.endTime, 5)
        : startTime;
    if (!["completed", "in_progress", "blocked"].includes(period.status)) {
      throw new Error("每日总结包含未知状态");
    }
    return {
      id: `period-${date}-llm-${index}-${contentFingerprint(`${period.startTime}|${period.title}`).slice(0, 10)}`,
      date,
      startTime,
      endTime,
      title: cleanText(period.title, 120),
      summary: cleanText(period.summary, 420),
      status: period.status,
      outcomes: Array.isArray(period.outcomes) ? period.outcomes.map((item) => cleanText(item, 180)).filter(Boolean).slice(0, 5) : [],
      remaining: Array.isArray(period.remaining) ? period.remaining.map((item) => cleanText(item, 180)).filter(Boolean).slice(0, 4) : [],
      sourceEventIds: Array.isArray(period.sourceEventIds) ? period.sourceEventIds.filter((id) => typeof id === "string") : [],
      sourceCaptureIds: Array.isArray(period.sourceCaptureIds) ? period.sourceCaptureIds.filter((id) => typeof id === "string") : [],
    };
  }).filter((period) => period.title && period.summary);
  return {
    date,
    daySummary: dailyTodoFacts
      ? reconcileDailySummaryTodoFacts(result.daySummary, dailyTodoFacts)
      : cleanText(result.daySummary, 360),
    periods,
  };
}

async function synthesizeDay(state, date = dayKey()) {
  return desktopWorkflow(state,"desktop.synthesize",{date});
}

const organizerUserIntents = new Set([
  "explicit_action", "explicit_update", "fixed_event", "completed_result", "decision",
  "blocker", "background", "question", "product_instruction", "cancelled",
]);
const organizerHandlings = new Set(["ask_user", "auto_apply", "record_only", "ignore"]);
const personalActionPattern = /(?:我|本人|自己)(?:今天|明天|这周|之后|接下来|最近)?(?:要|得|需要|计划|打算|准备|会|必须|应该)(?:亲自|自己)?|(?:报名|提交|联系|发送|阅读|学习|核对|整理|完成|复习|练习|参加)/u;
const questionPattern = /[？?]|(?:怎么|如何|为什么|是什么|能不能|可不可以|有没有|是否可以)/u;
const productInstructionPattern = /(?:网页|页面|网站|按钮|界面|UI|代码|接口|部署|版本|小程序|软件|提示词|时间线|排版|功能|测试|同步)/iu;
const delegatedInstructionPattern = /(?:你|Codex|AI)(?:可以|能|先|继续|帮我|给我|去|来)?(?:改|做|加|写|实现|部署|检查|测试|隐藏|删除|更新)/iu;
const cancelledPattern = /(?:不用|不需要|取消|先不|暂时不|不要再|已经放弃|移除)/u;

function inferOrganizerIntent(action, captures = []) {
  if (organizerUserIntents.has(action.userIntent)) return action.userIntent;
  const text = cleanText(`${action.title || ""} ${action.detail || ""} ${captures.map((capture) => capture.content || "").join(" ")}`, 5000);
  if (cancelledPattern.test(text)) return "cancelled";
  if (questionPattern.test(text) && !personalActionPattern.test(text)) return "question";
  if (productInstructionPattern.test(text) && delegatedInstructionPattern.test(text) && !personalActionPattern.test(text)) return "product_instruction";
  if (action.type === "calendar_event") return "fixed_event";
  if (action.type === "task_update") return Number(action.progress) >= 100 ? "completed_result" : "explicit_update";
  if (action.type === "task_create") return "explicit_action";
  if (action.type === "achievement") return "completed_result";
  if (action.type === "decision") return "decision";
  if (action.type === "blocker") return "blocker";
  return "background";
}

function reviewDecisionForAction(action, captures = []) {
  const text = cleanText(`${action.title || ""} ${action.detail || ""} ${captures.map((capture) => capture.content || "").join(" ")}`, 5000);
  const codexOnly = captures.length > 0 && captures.every((capture) => capture.source === "codex");
  const userIntent = inferOrganizerIntent(action, captures);
  let usefulness = Number.isFinite(Number(action.usefulness))
    ? clamp(action.usefulness, 0, 1)
    : ["task_create", "task_update"].includes(action.type)
      ? 0.72
      : action.type === "calendar_event"
        ? 0.82
        : 0.55;
  if (personalActionPattern.test(text)) usefulness += 0.12;
  if (action.dueDate || action.eventDate || action.eventTime) usefulness += 0.08;
  if (action.nextAction && cleanText(action.nextAction).length >= 6) usefulness += 0.05;
  if (questionPattern.test(text) && !personalActionPattern.test(text)) usefulness -= 0.45;
  if (codexOnly && productInstructionPattern.test(text) && delegatedInstructionPattern.test(text) && !personalActionPattern.test(text)) usefulness -= 0.6;
  usefulness = clamp(usefulness, 0, 1);

  let suggestedHandling = organizerHandlings.has(action.suggestedHandling) ? action.suggestedHandling : "";
  let filterReason = "";
  if (["question", "product_instruction", "cancelled"].includes(userIntent)) {
    suggestedHandling = "ignore";
    filterReason = userIntent === "question"
      ? "这是问题，不是用户承诺执行的任务"
      : userIntent === "product_instruction"
        ? "这是给 AI 或产品的工作指令，不是个人任务"
        : "原文表达了取消或暂不处理";
  } else if (["decision", "achievement", "blocker", "note"].includes(action.type)) {
    suggestedHandling = usefulness >= 0.4 ? "record_only" : "ignore";
    filterReason = suggestedHandling === "ignore" ? "记录价值不足，原文已保留" : "明确事实自动进入历史，不需要审批";
  } else if (action.type === "calendar_event") {
    const exactEnough = Boolean(action.eventDate && action.eventTime) && !action.needsConfirmation && Number(action.confidence) >= 0.88;
    suggestedHandling = exactEnough ? "auto_apply" : usefulness >= 0.65 ? "ask_user" : "ignore";
    filterReason = suggestedHandling === "ignore" ? "活动信息不足以形成可靠安排" : "";
  } else if (["task_create", "task_update"].includes(action.type)) {
    suggestedHandling = usefulness >= 0.65 && Number(action.confidence) >= 0.5 ? "ask_user" : "ignore";
    filterReason = suggestedHandling === "ignore" ? "不像值得写入正式任务系统的明确行动" : "";
  } else {
    suggestedHandling = "ignore";
    filterReason = "未识别为可用的工作信息";
  }

  const confirmationQuestion = suggestedHandling === "ask_user"
    ? cleanText(action.confirmationQuestion, 240) || cleanText(action.uncertaintyReason, 240) || "是否把这项高价值变化写入正式任务？"
    : "";
  return { userIntent, suggestedHandling, usefulness, confirmationQuestion, filterReason };
}

function proposalNeedsUserDecision(proposal) {
  if (!proposal || proposal.status !== "pending" || proposal.supersededBy) return false;
  if (proposal.suggestedHandling) return proposal.suggestedHandling === "ask_user";
  const text = cleanText(`${proposal.title || ""} ${proposal.detail || ""}`, 2000);
  if (questionPattern.test(text) && !personalActionPattern.test(text)) return false;
  if (productInstructionPattern.test(text) && delegatedInstructionPattern.test(text) && !personalActionPattern.test(text)) return false;
  return ["task_create", "task_update", "calendar_event", "today_todo"].includes(proposal.type);
}

function archiveMisparsedSequentialActivityTasks(state, proposal) {
  if (!/连续活动(?:链)?/.test(proposal.why || "")) return;
  const date = proposal.eventDate || dayKey();
  const rawActivityPattern = /剧本杀|密室|桌游|吃饭|晚饭|午饭|KTV|唱K|唱歌|三四个小时|两三个小时/i;
  for (const task of state.tasks) {
    const createdOnDate = String(task.createdAt || "").slice(0, 10) === date;
    const wasRawFallback = /原文明确表达了接下来需要推进的事情/.test(task.description || "");
    if (task.status !== "active" || !createdOnDate || !wasRawFallback || !rawActivityPattern.test(task.title || "")) continue;
    task.status = "archived";
    task.updatedAt = nowIso();
    task.lastActivityAt = task.updatedAt;
  }
}

async function organizeSelected(state, captureIds) {
  return desktopWorkflow(state,"desktop.organize",{ids:captureIds});
}

async function runDailyCycle(state, trigger = "manual", { forcePlanPreview = false } = {}) {
  return desktopWorkflow(state,"desktop.cycle",{trigger,forcePlanPreview});
}

async function desktopWorkflow(state,action,input) {
  const extra={root:ROOT,defaultDir:CODEX_SESSIONS_DIR,cloudMode:CLOUD_MODE,defaults:createDefaultPlanningProfile()};
  if(state.settings.aiMode==="codex") extra.bin=locateCodexCli();
  const result=await changeNote(state,{action,...input},Object.keys(state),extra);
  Object.assign(state,result.patch);
  return result.value;
}

function homeTransaction(state,operations,batch) {
  return desktopWorkflow(state,"desktop.home",{operations,batch});
}

async function handleAction(state, body) {
  return desktopWorkflow(state,"desktop.action",{input:body});
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

async function readBody(request) {
  let raw = "";
  request.setEncoding("utf8");
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 2_000_000) throw new Error("内容太大，单次最多导入 2 MB");
  }
  return raw ? JSON.parse(raw) : {};
}

async function readBinaryBody(request, maxBytes) {
  const declaredLength = Number(request.headers["content-length"] || 0);
  if (declaredLength > maxBytes) throw new HttpError(413, "单张图片不能超过 10 MB");
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) throw new HttpError(413, "单张图片不能超过 10 MB");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

async function receiveTodoCommentImage(request) {
  if (CLOUD_MODE) throw new HttpError(501, "云端版本暂未启用评论图片存储");
  const mimeType=String(request.headers["content-type"]||"").split(";")[0].trim();
  if (!["image/jpeg","image/png","image/webp"].includes(mimeType)) throw new HttpError(415,"只支持 JPG、PNG 或 WebP 图片");
  const buffer=await readBinaryBody(request,10*1024*1024);
  if(!buffer.length) throw new HttpError(400,"没有收到图片内容");
  try {
    const result=await changeNote({},{action:"attachment.stage",data:buffer.toString("base64"),mimeType,fileName:request.headers["x-file-name"]},[],{});
    return result.value;
  } catch(error) {
    if(error.message==="图片内容与文件格式不一致") throw new HttpError(415,error.message);
    throw error;
  }
}

function serveFile(response, path) {
  const extension = extname(path).toLowerCase();
  response.writeHead(200, {
    "Content-Type": mimeTypes[extension] || "application/octet-stream",
    "Cache-Control": extension === ".html" ? "no-cache" : "public, max-age=3600",
  });
  createReadStream(path).pipe(response);
}

const homeSyncHandler = createHomeSyncHandler({
  token: HOME_SYNC_TOKEN,
  readState,
  mutateState,
  homeTransaction,
  receiveTodoCommentImage,
  commentImagesDir: COMMENT_IMAGES_DIR,
});

function syncSnapshot(state) {
  return {tasks:state.tasks,dailyTasks:state.dailyTasks,captures:state.captures.filter(c=>c.entryKind==="journal_entry"),days:state.days,
    columnOrder:state.meta.todoColumnOrder, pendingColumnOrder:state.meta.pendingTodoColumnOrder, status:{dataPath:STORE_PATH}};
}
const pendingRecommendations = new Map();
const recentRecommendations = new Map();
let diskRecommendationsLoaded = false;

function ensureRecommendationsDiskCacheLoaded() {
  if (diskRecommendationsLoaded || CLOUD_MODE) return;
  diskRecommendationsLoaded = true;
  try {
    if (!existsSync(RECOMMENDATIONS_CACHE_PATH)) return;
    const entries = JSON.parse(readFileSync(RECOMMENDATIONS_CACHE_PATH, "utf8"));
    if (Array.isArray(entries)) {
      for (const pair of entries.slice(-24)) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && Array.isArray(pair[1])) {
          recentRecommendations.set(pair[0], pair[1]);
        }
      }
    }
  } catch { /* Ignore corrupt cache */ }
}

async function persistRecommendationsDiskCache() {
  if (CLOUD_MODE) return;
  try {
    await mkdir(DATA_DIR, { recursive: true });
    const entries = Array.from(recentRecommendations.entries()).slice(-24);
    const tmp = `${RECOMMENDATIONS_CACHE_PATH}.tmp`;
    await writeFile(tmp, JSON.stringify(entries), { encoding: "utf8", mode: 0o600 });
    await rename(tmp, RECOMMENDATIONS_CACHE_PATH);
  } catch { /* Best-effort cache write */ }
}
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", `http://${request.headers.host || `${HOST}:${PORT}`}`);
    if (await homeSyncHandler(request, response, url)) return;
    if (!process.env.MAINLINE_VIEW_TOKEN || request.headers["x-mainline-view"] !== process.env.MAINLINE_VIEW_TOKEN)
      return sendJson(response, 403, {error:"当前窗口未连接此账号"});

    if (request.method === "GET" && url.pathname === "/api/health") {
      return sendJson(response, 200, {
        ok: true,
        version: 7,
        mode: CLOUD_MODE ? "cloud" : "local",
        homeSyncEnabled: Boolean(HOME_SYNC_TOKEN),
        homeSyncPort: PORT,
        pid: process.pid,
      });
    }
    if (request.method === "GET" && url.pathname === "/api/client-config") {
      return sendJson(response, 200, {
        cloudMode: CLOUD_MODE,
        supabaseUrl: CLOUD_MODE ? SUPABASE_URL : "",
        supabasePublishableKey: CLOUD_MODE ? SUPABASE_ANON_KEY : "",
      });
    }
    if (request.method === "GET" && url.pathname === "/api/runtime-status") {
      return sendJson(response, 200, readDesktopRuntimeStatus());
    }
    if (request.method === "GET" && url.pathname === "/api/events") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      response.write(
        `data: ${JSON.stringify({ type: "connected", connectedAt: new Date().toISOString() })}\n\n`,
      );
      localChangeClients.add(response);
      const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 25000);
      request.on("close", () => {
        clearInterval(heartbeat);
        localChangeClients.delete(response);
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/todo-comment-image") {
      const attachment = await receiveTodoCommentImage(request);
      return sendJson(response, 201, { attachment });
    }
    if (request.method === "GET" && url.pathname.startsWith("/api/comment-images/")) {
      const requestedName = decodeURIComponent(url.pathname.slice("/api/comment-images/".length));
      if (!/^todo-image-\d+-[a-z0-9]+\.(jpg|png|webp)$/i.test(requestedName)) {
        return sendJson(response, 404, { error: "图片不存在" });
      }
      const filePath = resolve(COMMENT_IMAGES_DIR, requestedName);
      const relativePath = relative(COMMENT_IMAGES_DIR, filePath);
      if (relativePath.startsWith("..") || isAbsolute(relativePath) || !existsSync(filePath) || !statSync(filePath).isFile()) {
        return sendJson(response, 404, { error: "图片不存在" });
      }
      return serveFile(response, filePath);
    }
    if (request.method === "GET" && ["/api/state","/api/sync-state"].includes(url.pathname)) {
      const internalSync=url.pathname==="/api/sync-state"&&!CLOUD_MODE;
      const user = CLOUD_MODE ? await getCloudUser(request) : null;
      // Opening the notebook must remain responsive even if a multi-day Codex
      // history scan is pending.  The daily cycle is queued after the first
      // screen renders; explicit "重新规划今天" still runs immediately.
      let state = CLOUD_MODE ? await readCloudState(user) : await readState();
      const needsTodoMaintenance =
        !CLOUD_MODE &&
        state.dailyTasks.some(
          (item) =>
            (!item.entryKind && item.id?.startsWith("today-todo-") && item.carriedFromId) ||
            (isStandaloneTodayTodo(item) && item.status === "planned" && item.date < dayKey()),
        );
      const hasCurrentDuplicateCarryOvers = !CLOUD_MODE && hasDuplicateCarryOverTodayTodos(state);
      if (needsTodoMaintenance || hasCurrentDuplicateCarryOvers) {
        state = await mutateState((current) => {
          Object.assign(current,noteOperation("todos.maintain",current,["dailyTasks"]).patch);
        }, user,{syncSnapshot:internalSync});
        if (!internalSync&&state.settings.autoUpdateEnabled && state.meta.lastDailyRunDate !== dayKey()) {
          queueStartupDailyCycle();
        }
        return sendJson(response, 200, state);
      }
      if (!internalSync && !CLOUD_MODE && state.settings.autoUpdateEnabled && state.meta.lastDailyRunDate !== dayKey()) {
        queueStartupDailyCycle();
      }
      return sendJson(response, 200, internalSync ? syncSnapshot(state) : publicState(state));
    }
    if (request.method === "POST" && url.pathname === "/api/ai-key") {
      if (CLOUD_MODE) return sendJson(response, 501, { error: "云端模式不支持写入本机钥匙串" });
      const body = await readBody(request);
      if (body.clear === true) {
        mutateProviderKey("clear");
      } else {
        const trimmed = String(body.apiKey || "").trim();
        if (!trimmed || trimmed.length > 512 || /\s/.test(trimmed)) {
          return sendJson(response, 400, { error: "请输入有效的 API Key（不含空格）" });
        }
        mutateProviderKey("set", trimmed);
      }
      recentRecommendations.clear();
      await rm(RECOMMENDATIONS_CACHE_PATH, { force: true }).catch(() => {});
      const state = await mutateState(async (current) => {
        if (body.clear !== true) {
          const patch = { aiMode: "deepseek" };
          if (!current.settings.deepseekModel || current.settings.deepseekModel === "deepseek-v4-flash") {
            patch.deepseekModel = "deepseek-chat";
          }
          await handleAction(current, { action: "settings.update", patch });
        }
      }, null);
      return sendJson(response, 200, state);
    }
    if (request.method === "POST" && url.pathname === "/api/todo-recommendations") {
      const user = CLOUD_MODE ? await getCloudUser(request) : null;
      const input = await readBody(request);
      if (typeof input.zone !== "string" || input.zone.length > 80 || typeof input.column !== "string" || input.column.length > 160)
        return sendJson(response, 400, { error: "推荐视图无效" });
      let day;
      try { day = new Intl.DateTimeFormat("sv-SE", { timeZone: input.zone }).format(new Date()); }
      catch { return sendJson(response, 400, { error: "推荐日期无效" }); }
      const state = CLOUD_MODE ? await readCloudState(user) : await readState();
      const keyInfo = getProviderKeyStatus();
      if (!recommendationModelAvailable(state.settings, keyInfo.configured)) return sendJson(response, 200, { picks: null });

      const validBuckets = new Set(["morning", "afternoon", "evening", "late_night"]);
      const ctxOptions = {};
      if (typeof input.timeBucket === "string" && validBuckets.has(input.timeBucket)) {
        ctxOptions.timeBucket = input.timeBucket;
      }
      if (Array.isArray(input.snoozedIds) && input.snoozedIds.length) {
        ctxOptions.snoozedIds = input.snoozedIds.filter(id => typeof id === "string" && id.length <= 160).slice(0, 64);
      }
      const context = recommendationContext(state, day, input.column, input.zone, Object.keys(ctxOptions).length ? ctxOptions : undefined);
      const revision = await recommendationRevision(JSON.stringify(context));
      if (revision !== input.revision || !context.candidates.length) return sendJson(response, 200, { revision, picks: null });

      ensureRecommendationsDiskCacheLoaded();
      const key = JSON.stringify([user?.id || DATA_DIR, revision, state.settings.providerApiBase, state.settings.deepseekModel, state.settings.redactSecrets !== false, keyInfo.masked]);
      let job = pendingRecommendations.get(key);
      if (!job) {
        if (input.refresh !== true && recentRecommendations.has(key)) {
          return sendJson(response, 200, { revision, picks: recentRecommendations.get(key) });
        }
        if (state.settings.redactSecrets !== false) {
          if (context.focusHint) context.focusHint = redactSecrets(context.focusHint);
          if (context.completedToday) context.completedToday = context.completedToday.map(s => redactSecrets(s));
          if (context.activeMainlines) {
            for (const m of context.activeMainlines) {
              m.title = redactSecrets(m.title);
              if (m.nextAction) m.nextAction = redactSecrets(m.nextAction);
            }
          }
          for (const item of context.candidates) {
            for (const field of ["title", "detail", "note", "earlierNotes", "nextAction"]) {
              if (item[field]) item[field] = redactSecrets(item[field]);
            }
          }
        }
        job = modelPicks(context, state.settings).then(async picks => {
          if (picks) {
            if (recentRecommendations.size >= 24) recentRecommendations.delete(recentRecommendations.keys().next().value);
            recentRecommendations.set(key, picks);
            await persistRecommendationsDiskCache();
          }
          return picks;
        }).catch(() => null).finally(() => pendingRecommendations.delete(key));
        pendingRecommendations.set(key, job);
      }
      return sendJson(response, 200, { revision, picks: await job });
    }
    if (request.method === "POST" && url.pathname === "/api/action") {
      const body = await readBody(request);
      const user = CLOUD_MODE ? await getCloudUser(request) : null;
      const internalSync = request.headers["x-mainline-sync"] === "1";
      if (body.action === "cloud.applyColumnOrder" && !internalSync) return sendJson(response, 403, { error: "需要当前账号的同步会话" });
      const fromCloud = body.action === "cloud.merge" || body.action === "cloud.applyColumnOrder";
      const state = await mutateState(
        (current) => handleAction(current, body),
        user,
        { notify: !fromCloud, syncSnapshot: fromCloud && internalSync },
      );
      return sendJson(response, 200, state);
    }
    if (request.method === "POST" && url.pathname === "/api/organize") {
      const body = await readBody(request);
      const captureIds = Array.isArray(body.captureIds) ? body.captureIds : [];
      const user = CLOUD_MODE ? await getCloudUser(request) : null;
      const state = await mutateState((current) => organizeSelected(current, captureIds), user);
      return sendJson(response, 200, state);
    }
    if (request.method === "GET" && url.pathname === "/api/export") {
      const user = CLOUD_MODE ? await getCloudUser(request) : null;
      const state = CLOUD_MODE ? await readCloudState(user) : await readState();
      response.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="mainline-notebook-${dayKey()}.json"`,
        "Cache-Control": "no-store",
      });
      return response.end(`${JSON.stringify(state, null, 2)}\n`);
    }

    if (!["GET", "HEAD"].includes(request.method || "")) {
      return sendJson(response, 405, { error: "这个请求方式不受支持" });
    }

    let requestedPath = decodeURIComponent(url.pathname);
    const entryPage = "/index.html";
    if (requestedPath === "/" || requestedPath === "/todo-board.html") requestedPath = entryPage;
    const filePath = resolve(DIST, `.${requestedPath}`);
    const relativePath = relative(DIST, filePath);
    if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
      return sendJson(response, 403, { error: "禁止访问这个位置" });
    }
    if (existsSync(filePath) && statSync(filePath).isFile()) {
      return serveFile(response, filePath);
    }
    const indexPath = join(DIST, entryPage);
    if (existsSync(indexPath)) return serveFile(response, indexPath);
    return sendJson(response, 503, {
      error: "页面尚未构建，请先运行构建命令。",
    });
  } catch (error) {
    return sendJson(response, error instanceof HttpError ? error.status : 500, {
      error: error instanceof Error ? error.message : "本地服务出现异常",
    });
  }
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (CLOUD_MODE) assertCloudConfiguration();
  else await ensureData();
  const scheduler = !CLOUD_MODE && setInterval(() => {
    // The scheduler is a read-only check while idle. The old implementation
    // entered mutateState every 30 seconds, rewrote notebook.json, emitted a
    // false local-change event and therefore started a full cloud sync.
    void readState()
      .then((snapshot) => {
        if (!dailyCycleDue(snapshot, true)) return null;
        return mutateState(async (current) => {
          if (!dailyCycleDue(current, true)) return;
          await runDailyCycle(current, "scheduled");
        });
      })
      .catch(() => {});
  }, 30000);
  scheduler?.unref();
  server.listen(PORT, HOST, () => {
    console.log(`Mainline Smart Notebook: http://${HOST}:${PORT}`);
  });
}

export {
  archiveMisparsedSequentialActivityTasks,
  CLEAN_TRANSCRIPTS_DIR,
  HOOK_QUEUE,
  STORE_PATH,
  createCloudInitialState,
  buildPlanPreview,
  buildTodayTodoSuggestions,
  captureCanDriveTasks,
  compareTasks,
  compareTodayTodos,
  collectDailyTodoFacts,
  dailyCycleDue,
  decodeUndoSnapshot,
  createSeedState,
  handleAction,
  homeTransaction,
  localOrganize,
  normalizeTask,
  parseTemporalEvent,
  parseTemporalEvents,
  polishTodayTodoTitle,
  proposalNeedsUserDecision,
  repairUnmarkedTodayTodoRollovers,
  reviewDecisionForAction,
  reconcileDuplicateCarryOverTodayTodos,
  todayTodoSortValue,
  todayTodoCarryId,
  splitTodayTodoInput,
  synthesizeDay,
  validateDailySynthesis,
  renderCleanTranscriptMarkdown,
  reconcileDailySummaryTodoFacts,
  rollOverIncompleteTodayTodos,
  server,
  stripCodexEnvelope,
  taskSimilarity,
};
