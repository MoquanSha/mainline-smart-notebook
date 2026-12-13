import { createReadStream, existsSync, statSync } from "node:fs";
import { createHmac, timingSafeEqual } from "node:crypto";
import { extname, isAbsolute, relative, resolve } from "node:path";

const SHANGHAI_TIME_ZONE = "Asia/Shanghai";
const MAX_RECEIPTS = 800;
const MAX_BATCH_OPERATIONS = 50;
const IMAGE_ACCESS_TTL_MS = 30 * 60 * 1000;

function nowIso() {
  return new Date().toISOString();
}

function dayKey(value = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: SHANGHAI_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(value);
}

function dayOffset(offset) {
  const value = new Date(`${dayKey()}T12:00:00+08:00`);
  value.setUTCDate(value.getUTCDate() + Number(offset || 0));
  return dayKey(value);
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

async function readJson(request, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) {
      const error = new Error("请求内容过大");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
  } catch {
    const error = new Error("请求不是有效的 JSON");
    error.status = 400;
    throw error;
  }
}

function tokenFromRequest(request, url) {
  const authorization = String(request.headers.authorization || "");
  if (/^Bearer\s+/i.test(authorization)) return authorization.replace(/^Bearer\s+/i, "").trim();
  return String(request.headers["x-mainline-token"] || url.searchParams.get("token") || "").trim();
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left || ""));
  const rightBuffer = Buffer.from(String(right || ""));
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function imageAccessToken(secret, fileName, expiresAt = Date.now() + IMAGE_ACCESS_TTL_MS) {
  const expiry = Math.floor(Number(expiresAt));
  const signature = createHmac("sha256", String(secret || ""))
    .update(`${fileName}\n${expiry}`)
    .digest("base64url");
  return `v1.${expiry}.${signature}`;
}

function verifyImageAccessToken(candidate, secret, fileName, now = Date.now()) {
  const match = /^v1\.(\d{13})\.([A-Za-z0-9_-]{40,50})$/.exec(String(candidate || ""));
  if (!match) return false;
  const expiresAt = Number(match[1]);
  if (!Number.isFinite(expiresAt) || expiresAt < now || expiresAt > now + IMAGE_ACCESS_TTL_MS + 60_000) return false;
  return safeEqual(candidate, imageAccessToken(secret, fileName, expiresAt));
}

function assertAuthorized(request, url, token) {
  const candidate = tokenFromRequest(request, url);
  let imageFileName = "";
  if (request.method === "GET" && url.pathname.startsWith("/api/home/comment-images/")) {
    try { imageFileName = decodeURIComponent(url.pathname.slice("/api/home/comment-images/".length)); } catch { imageFileName = ""; }
  }
  const authorized = Boolean(token) && (
    safeEqual(candidate, token)
    || (imageFileName && verifyImageAccessToken(candidate, token, imageFileName))
  );
  if (!authorized) {
    const error = new Error("家庭服务器连接凭证无效");
    error.status = 401;
    error.code = "UNAUTHORIZED";
    throw error;
  }
}

function isTodayTodo(item) {
  return Boolean(item && (item.entryKind === "today_todo" || String(item.id || "").startsWith("today-todo-")));
}

function todoSortValue(item) {
  const explicit = Number(item?.sortRank);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const created = Date.parse(item?.createdAt || "");
  return Number.isFinite(created) ? created : 0;
}

function todoPinTier(item) {
  if (item?.pinned && item?.priorityPinned) return 0;
  if (item?.pinned) return 1;
  return 2;
}

function compareTodos(left, right) {
  if (left?.status === "planned" && right?.status !== "planned") return -1;
  if (right?.status === "planned" && left?.status !== "planned") return 1;
  const pinTierDelta = todoPinTier(left) - todoPinTier(right);
  if (pinTierDelta) return pinTierDelta;
  return todoSortValue(right) - todoSortValue(left)
    || String(right?.createdAt || "").localeCompare(String(left?.createdAt || ""))
    || String(left?.id || "").localeCompare(String(right?.id || ""));
}

function withVersion(item) {
  if (!item) return item;
  return { ...item, version: Math.max(1, Number(item.version) || 1) };
}

function publicBaseUrl(request) {
  const tunneledBase = String(request.headers["x-mainline-public-base"] || "").trim();
  if (tunneledBase) {
    try {
      const parsed = new URL(tunneledBase);
      if (["http:", "https:"].includes(parsed.protocol)) return parsed.toString().replace(/\/$/, "");
    } catch {}
  }
  const forwardedProto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const forwardedHost = String(request.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const protocol = forwardedProto || "http";
  const host = forwardedHost || request.headers.host || "127.0.0.1";
  return `${protocol}://${host}`.replace(/\/$/, "");
}

function decorateAttachments(value, request, token) {
  if (Array.isArray(value)) return value.map((item) => decorateAttachments(item, request, token));
  if (!value || typeof value !== "object") return value;
  const output = {};
  for (const [key, entry] of Object.entries(value)) output[key] = decorateAttachments(entry, request, token);
  if (output.relativePath && !output.previewUrl && /\.(jpg|png|webp)$/i.test(String(output.relativePath))) {
    const accessToken = imageAccessToken(token, String(output.relativePath));
    output.previewUrl = `${publicBaseUrl(request)}/api/home/comment-images/${encodeURIComponent(output.relativePath)}?token=${encodeURIComponent(accessToken)}`;
  }
  return output;
}

function todoBundle(state, historyDays = 14) {
  const today = dayKey();
  const rows = (state.dailyTasks || []).filter(isTodayTodo).filter((item) => !item.trashedAt);
  const todos = rows
    .filter((item) => item.date === today && ["planned", "done"].includes(item.status))
    .map(withVersion)
    .sort(compareTodos);
  const scheduled = rows
    .filter((item) => item.date > today && item.status === "planned")
    .map(withVersion)
    .sort((left, right) => String(left.date || "").localeCompare(String(right.date || "")) || compareTodos(left, right));
  const completedHistory = rows
    .filter((item) => item.status === "done" && item.completedAt)
    .map(withVersion)
    .sort((left, right) => String(right.completedAt || "").localeCompare(String(left.completedAt || "")));
  const history = [];
  for (let offset = 1; offset <= Math.max(1, Math.min(60, Number(historyDays) || 14)); offset += 1) {
    const date = dayOffset(-offset);
    const dayRows = rows.filter((item) => item.date === date).map(withVersion).sort(compareTodos);
    if (dayRows.length) history.push({ date, todos: dayRows });
  }
  return { date: today, todos, scheduled, completedHistory, history };
}

function completedTodoBundle(state, date = dayKey()) {
  const rows = (state.dailyTasks || [])
    .filter((item) => isTodayTodo(item) && !item.trashedAt && item.status === "done")
    .filter((item) => dayKey(new Date(item.completedAt || 0)) === date)
    .map(withVersion)
    .sort((left, right) => String(right.completedAt || "").localeCompare(String(left.completedAt || "")));
  return { date, todos: rows };
}

function captureDate(capture) {
  return dayKey(new Date(capture.occurredAt || capture.createdAt || Date.now()));
}

function presentCapture(capture) {
  const rawContent = String(capture.content || capture.rawContent || "");
  return withVersion({
    ...capture,
    entryKind: "journal_entry",
    rawContent,
    journalDate: capture.journalDate || captureDate(capture),
    journalSummary: capture.journalSummary || capture.organizedContent || capture.organizationSummary || rawContent,
    checklistItems: (capture.checklistItems || []).map((item) => ({ ...item, done: Boolean(item.done ?? item.checked) })),
    journalSupplements: (capture.journalSupplements || capture.annotations || []).map((item) => ({ ...item })),
  });
}

const journalCaptureSources = new Set([
  "manual",
  "import",
  "wechat_official",
  "wecom",
  "wechat",
  "mobile",
  "home",
]);

function isCanonicalJournalCapture(capture) {
  if (!capture?.id || capture.trashedAt || capture.status === "ignored") return false;
  if (capture.entryKind === "journal_entry") return true;
  if (!journalCaptureSources.has(String(capture.source || "").toLowerCase())) return false;
  return ["note", "import", "journal_entry"].includes(String(capture.kind || ""));
}

function journalOverview(state, historyDays = 14) {
  const today = dayKey();
  const captures = (state.captures || []).filter(isCanonicalJournalCapture).map(presentCapture);
  const entries = captures.filter((item) => captureDate(item) === today && !item.hiddenAt);
  const favorites = captures.filter((item) => item.favoritedAt && !item.hiddenAt);
  const hidden = captures.filter((item) => item.hiddenAt);
  const history = [];
  for (let offset = 1; offset <= Math.max(1, Math.min(60, Number(historyDays) || 14)); offset += 1) {
    const date = dayOffset(-offset);
    const dayEntries = captures.filter((item) => captureDate(item) === date && !item.hiddenAt);
    if (dayEntries.length) history.push({ date, entries: dayEntries });
  }
  const sortNewest = (left, right) => String(right.occurredAt || right.createdAt || "").localeCompare(String(left.occurredAt || left.createdAt || ""));
  entries.sort(sortNewest);
  favorites.sort(sortNewest);
  hidden.sort(sortNewest);
  return { entries, favorites, hidden, history };
}

function archiveEntries(state) {
  return (state.captures || [])
    .filter((item) => !item.trashedAt && item.archivedAt)
    .map(presentCapture)
    .sort((left, right) => String(right.archivedAt || "").localeCompare(String(left.archivedAt || "")));
}

function remainingDays(purgeAt) {
  if (!purgeAt) return 15;
  return Math.max(1, Math.ceil((new Date(purgeAt).getTime() - Date.now()) / 86400000));
}

function trashItems(state) {
  const captures = (state.captures || []).filter((item) => item.trashedAt).map((item) => ({
    ...presentCapture(item),
    entityType: "capture",
    displayTitle: item.journalTitle || String(item.content || "").slice(0, 48) || "灵光一现",
    remainingDays: remainingDays(item.purgeAt),
  }));
  const todos = (state.dailyTasks || []).filter((item) => isTodayTodo(item) && item.trashedAt).map((item) => ({
    ...withVersion(item),
    entityType: "today_todo",
    displayTitle: item.title || "今日待办",
    remainingDays: remainingDays(item.purgeAt),
  }));
  return [...captures, ...todos].sort((left, right) => String(right.trashedAt || "").localeCompare(String(left.trashedAt || "")));
}

function activeProposals(state) {
  return (state.proposals || []).filter((item) => !item.deletedAt && ["pending", "deferred"].includes(item.status)).map(withVersion);
}

function activeTasks(state) {
  return (state.tasks || []).filter((item) => !item.deletedAt).map(withVersion);
}

function mergeNestedRows(localRows = [], cloudRows = []) {
  const merged = new Map((localRows || []).filter((item) => item?.id).map((item) => [item.id, { ...item }]));
  for (const cloudRow of cloudRows || []) {
    if (!cloudRow?.id) continue;
    const localRow = merged.get(cloudRow.id) || {};
    const next = { ...localRow, ...cloudRow };
    if (Array.isArray(cloudRow.attachments)) {
      next.attachments = mergeNestedRows(localRow.attachments || [], cloudRow.attachments);
    }
    merged.set(cloudRow.id, next);
  }
  return [...merged.values()];
}

function mergeEntities(localRows = [], cloudRows = []) {
  const merged = new Map((localRows || []).filter((item) => item?.id).map((item) => [item.id, { ...item }]));
  for (const cloudRow of cloudRows || []) {
    if (!cloudRow?.id) continue;
    const localRow = merged.get(cloudRow.id) || {};
    const next = { ...localRow, ...cloudRow };
    if (Array.isArray(cloudRow.comments)) {
      next.comments = mergeNestedRows(localRow.comments || [], cloudRow.comments);
    }
    if (Array.isArray(cloudRow.checklistItems)) {
      next.checklistItems = mergeNestedRows(localRow.checklistItems || [], cloudRow.checklistItems);
    }
    if (Array.isArray(cloudRow.journalSupplements)) {
      next.journalSupplements = mergeNestedRows(localRow.journalSupplements || [], cloudRow.journalSupplements);
    }
    merged.set(cloudRow.id, next);
  }
  return [...merged.values()];
}

function flattenHistoryRows(groups = [], key) {
  return (groups || []).flatMap((group) => Array.isArray(group?.[key]) ? group[key] : []);
}

function mergeCloudReadIntoState(state, payload = {}) {
  const action = String(payload.sourceAction || "");
  const data = payload.data && typeof payload.data === "object" ? payload.data : {};
  if (action === "todayTodo.list" || action === "todayTodo.history") {
    const rows = [...(data.todos || []), ...flattenHistoryRows(data.history, "todos")];
    state.dailyTasks = mergeEntities(state.dailyTasks, rows);
  } else if (action === "journal.overview") {
    const rows = [
      ...(data.entries || []),
      ...(data.favorites || []),
      ...(data.hidden || []),
      ...flattenHistoryRows(data.history, "entries"),
    ];
    state.captures = mergeEntities(state.captures, rows);
  } else if (action === "journal.listArchive") {
    state.captures = mergeEntities(state.captures, data.entries || []);
  } else if (action === "proposal.list") {
    state.proposals = mergeEntities(state.proposals, data.proposals || []);
  } else if (action === "task.list") {
    state.tasks = mergeEntities(state.tasks, data.tasks || []);
  } else if (action === "trash.list") {
    const items = data.items || [];
    state.dailyTasks = mergeEntities(state.dailyTasks, items.filter((item) => item.entityType === "today_todo"));
    state.captures = mergeEntities(state.captures, items.filter((item) => item.entityType === "capture"));
  } else {
    const error = new Error(`家庭服务器无法接收云端快照 ${action}`);
    error.status = 400;
    error.code = "VALIDATION";
    throw error;
  }
  state.meta ||= {};
  state.meta.lastCloudWarmAt = nowIso();
  state.meta.lastCloudWarmAction = action;
}

function sourceRows(state, payload) {
  const ids = new Set(Array.isArray(payload.sourceIds) ? payload.sourceIds : []);
  if (payload.taskId) {
    const task = (state.tasks || []).find((item) => item.id === payload.taskId);
    for (const id of task?.sourceCaptureIds || task?.sourceIds || []) ids.add(id);
  }
  return (state.captures || []).filter((item) => ids.has(item.id)).map(presentCapture);
}

function bootstrapData(state) {
  const pending = activeProposals(state).filter((item) => item.status === "pending").length;
  return {
    onboardingRequired: false,
    mode: "home-server",
    counts: { proposals: pending, tasks: activeTasks(state).length },
    storagePrefix: "",
    account: {
      user: { id: "home-owner", displayName: "家庭服务器" },
      role: "owner",
      workspaces: [{ id: "home", name: "家庭服务器版", role: "owner", plan: "本地", active: true }],
    },
  };
}

function readAction(state, action, payload) {
  if (action === "bootstrap") return bootstrapData(state);
  if (action === "todayTodo.list") return todoBundle(state, payload.historyDays);
  if (action === "todayTodo.completedByDate") return completedTodoBundle(state, payload.date);
  if (action === "journal.overview") return journalOverview(state, payload.historyDays);
  if (action === "journal.listArchive") return { entries: archiveEntries(state) };
  if (action === "trash.list") return { items: trashItems(state) };
  if (action === "proposal.list") return { proposals: activeProposals(state) };
  if (action === "task.list") return { tasks: activeTasks(state) };
  if (action === "source.list") return { sources: sourceRows(state, payload) };
  if (action === "device.status") return {
    paired: true,
    connected: true,
    deviceCount: 1,
    lastSyncStatus: "applied",
    lastSyncAt: state.meta?.lastHomeSyncAt || "",
    desktopAppliedAt: state.meta?.lastHomeSyncAt || "",
  };
  return null;
}

const READ_ACTIONS = new Set([
  "bootstrap",
  "todayTodo.list",
  "todayTodo.completedByDate",
  "journal.overview",
  "journal.listArchive",
  "trash.list",
  "proposal.list",
  "task.list",
  "source.list",
  "device.status",
]);

function targetForAction(state, action, payload) {
  if (action.startsWith("todayTodo.")) return (state.dailyTasks || []).find((item) => item.id === payload.todoId);
  if (action.startsWith("journal.") || action.startsWith("capture.")) {
    return (state.captures || []).find((item) => item.id === (payload.entryId || payload.id || payload.captureId));
  }
  if (action.startsWith("proposal.")) return (state.proposals || []).find((item) => item.id === payload.id);
  if (action.startsWith("task.")) return (state.tasks || []).find((item) => item.id === (payload.taskId || payload.id));
  if (action === "trash.restore") {
    const list = payload.entityType === "today_todo" ? state.dailyTasks : state.captures;
    return (list || []).find((item) => item.id === payload.id);
  }
  return null;
}

function assertVersion(state, action, payload) {
  if (payload.baseVersion === undefined || payload.baseVersion === null || payload.baseVersion === "") return;
  const target = targetForAction(state, action, payload);
  if (!target) return;
  const actual = Math.max(1, Number(target.version) || 1);
  if (Number(payload.baseVersion) === actual) return;
  const error = new Error("内容已在另一端更新，请重新同步后再操作");
  error.status = 409;
  error.code = "CONFLICT";
  error.latest = withVersion(target);
  throw error;
}

function touchVersion(target) {
  if (!target) return;
  target.version = Math.max(1, Number(target.version) || 1) + 1;
  target.updatedAt = nowIso();
}

async function applyWrite(state, action, payload, handleAction) {
  assertVersion(state, action, payload);
  if (action === "hybrid.mergeCloudRead") {
    mergeCloudReadIntoState(state, payload);
    return;
  }
  if (action === "todayTodo.setPin") {
    const todo = targetForAction(state, action, payload);
    if (!todo || Boolean(todo.pinned) === Boolean(payload.pinned)) return;
    await handleAction(state, { action: "todayTodo.togglePin", todoId: payload.todoId });
    touchVersion(todo);
    return;
  }
  if (action.startsWith("todayTodo.")) {
    const before = targetForAction(state, action, payload);
    const normalizedPayload = action === "todayTodo.commentAdd"
      ? {
          ...payload,
          attachmentIds: (Array.isArray(payload.attachments) ? payload.attachments : [])
            .map((item) => item?.id || item?.attachmentId)
            .filter(Boolean),
        }
      : payload;
    await handleAction(state, { action, ...normalizedPayload });
    if (action === "todayTodo.reorder") {
      for (const id of payload.orderedIds || []) touchVersion((state.dailyTasks || []).find((item) => item.id === id));
    } else if (before) touchVersion(before);
    else {
      for (const todo of (state.dailyTasks || []).filter(isTodayTodo)) if (!todo.version) todo.version = 1;
    }
    return;
  }
  if (action === "journal.create") {
    const known = new Set((state.captures || []).map((item) => item.id));
    await handleAction(state, {
      action: "capture.add",
      id: payload.id,
      content: payload.content,
      source: payload.source || "manual",
      intent: payload.favorite ? "favorite" : "note",
    });
    const created = (state.captures || []).find((item) => !known.has(item.id));
    if (created) created.version = 1;
    return;
  }
  if (action === "journal.toggleItem") {
    await handleAction(state, { action: "capture.toggleChecklistItem", captureId: payload.entryId, itemId: payload.itemId, checked: payload.done });
    return;
  }
  if (action === "journal.append") {
    await handleAction(state, { action: "capture.annotationAdd", captureId: payload.entryId, content: payload.content });
    return;
  }
  if (action === "journal.restore") {
    const capture = (state.captures || []).find((item) => item.id === payload.entryId);
    if (capture) {
      delete capture.archivedAt;
      delete capture.hiddenAt;
      delete capture.trashedAt;
      delete capture.purgeAt;
      touchVersion(capture);
    }
    return;
  }
  if (action === "journal.delete") {
    await handleAction(state, { action: "capture.delete", captureId: payload.entryId });
    return;
  }
  if (["capture.hide", "capture.setFavorite", "capture.restoreHidden"].includes(action)) {
    await handleAction(state, { action, ...payload, captureId: payload.id || payload.captureId });
    return;
  }
  if (action === "trash.restore") {
    await handleAction(state, { action, entityId: payload.id, entityType: payload.entityType });
    touchVersion(targetForAction(state, action, payload));
    return;
  }
  if (action === "proposal.refreshCodexCandidates") {
    await handleAction(state, { action: "codex.scanRecent" });
    return;
  }
  if (action === "proposal.applyAll") {
    payload.__appliedCount = activeProposals(state).filter((item) => item.status === "pending").length;
    await handleAction(state, { action });
    return;
  }
  if (["proposal.apply", "proposal.reject", "proposal.defer"].includes(action)) {
    const proposal = (state.proposals || []).find((item) => item.id === payload.id);
    await handleAction(state, { action, proposalId: payload.id });
    touchVersion(proposal);
    return;
  }
  if (action === "proposal.restore") {
    const proposal = (state.proposals || []).find((item) => item.id === payload.id && !item.deletedAt);
    if (proposal && proposal.status === "deferred") {
      proposal.status = "pending";
      touchVersion(proposal);
    }
    return;
  }
  if (action === "proposal.delete") {
    const proposal = (state.proposals || []).find((item) => item.id === payload.id);
    if (proposal) {
      proposal.status = "rejected";
      proposal.deletedAt = nowIso();
      touchVersion(proposal);
    }
    return;
  }
  if (action === "proposal.update") {
    const proposal = (state.proposals || []).find((item) => item.id === payload.id);
    if (proposal) {
      for (const key of ["title", "detail", "nextAction", "eventDate", "eventTime", "eventEndTime"]) {
        if (payload.patch && Object.hasOwn(payload.patch, key)) proposal[key] = payload.patch[key];
      }
      touchVersion(proposal);
    }
    return;
  }
  if (action === "task.update") {
    await handleAction(state, { action, taskId: payload.id, patch: payload.patch });
    return;
  }
  if (action === "task.completeStep") {
    await handleAction(state, { action: "task.stepComplete", taskId: payload.taskId, stepId: payload.stepId });
    touchVersion((state.tasks || []).find((item) => item.id === payload.taskId));
    return;
  }
  if (action === "task.reanalyze") {
    await handleAction(state, { action, taskId: payload.id });
    return;
  }
  if (action === "task.archive") {
    const task = (state.tasks || []).find((item) => item.id === payload.id);
    if (task) {
      task.status = "archived";
      task.archivedAt = nowIso();
      if (payload.deletePermanently) task.deletedAt = nowIso();
      touchVersion(task);
    }
    return;
  }
  if (action === "device.requestSync") return;
  const error = new Error(`家庭服务器版暂不支持操作 ${action}`);
  error.status = 400;
  error.code = "VALIDATION";
  throw error;
}

function writeActionResponse(state, action, payload) {
  if (action === "hybrid.mergeCloudRead") return {
    merged: true,
    sourceAction: payload.sourceAction,
    mergedAt: state.meta?.lastCloudWarmAt || nowIso(),
  };
  if (action.startsWith("todayTodo.")) return todoBundle(state, 14);
  if (action === "journal.create") {
    const wanted = payload.content;
    const created = [...(state.captures || [])]
      .filter((item) => String(item.content || "") === String(wanted || ""))
      .sort((left, right) => String(right.occurredAt || "").localeCompare(String(left.occurredAt || "")))[0];
    return created ? presentCapture(created) : {};
  }
  if (["journal.toggleItem", "journal.append"].includes(action)) {
    const capture = (state.captures || []).find((item) => item.id === payload.entryId);
    return capture ? presentCapture(capture) : {};
  }
  if (action === "trash.restore") return { items: trashItems(state) };
  if (action.startsWith("proposal.")) return action === "proposal.applyAll"
    ? { proposals: activeProposals(state), applied: Number(payload.__appliedCount || 0) }
    : { proposals: activeProposals(state) };
  if (action.startsWith("task.")) return { tasks: activeTasks(state) };
  if (action.startsWith("capture.") || action.startsWith("journal.")) return journalOverview(state, 14);
  if (action === "device.requestSync") return { requestedAt: nowIso() };
  return {};
}

export function createHomeSyncHandler(options) {
  const {
    token,
    readState,
    mutateState,
    handleAction,
    receiveTodoCommentImage,
    commentImagesDir,
  } = options;

  const eventClients = new Set();
  const changeWaiters = new Set();
  let currentRevision = nowIso();
  const notifyChange = (revision = nowIso()) => {
    currentRevision = String(revision || nowIso());
    const changedAt = nowIso();
    const event = { type: "changed", revision: currentRevision, changedAt };
    const message = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of eventClients) {
      try { client.write(message); } catch { eventClients.delete(client); }
    }
    for (const waiter of [...changeWaiters]) waiter.finish(event);
  };

  const homeSyncHandler = async function homeSyncHandler(request, response, url) {
    if (!url.pathname.startsWith("/api/home/")) return false;
    try {
      if (request.method === "GET" && url.pathname === "/api/home/health") {
        return sendJson(response, 200, { ok: true, data: { mode: "home-server", version: 2, time: nowIso() } }), true;
      }
      assertAuthorized(request, url, token);

      // Connection checks must stay independent from notebook.json.  The old
      // client used bootstrap here, which parsed the entire notebook merely to
      // tell the user whether the computer was reachable.
      if (request.method === "GET" && url.pathname === "/api/home/ping") {
        return sendJson(response, 200, {
          ok: true,
          data: {
            connected: true,
            protocolVersion: 2,
            revision: currentRevision,
            time: nowIso(),
          },
        }), true;
      }

      if (request.method === "GET" && url.pathname === "/api/home/events") {
        response.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        response.write(`data: ${JSON.stringify({ type: "connected", connectedAt: nowIso() })}\n\n`);
        eventClients.add(response);
        const heartbeat = setInterval(() => {
          try { response.write(`: heartbeat ${Date.now()}\n\n`); } catch {}
        }, 25_000);
        request.on("close", () => {
          clearInterval(heartbeat);
          eventClients.delete(response);
        });
        return true;
      }

      if (request.method === "GET" && url.pathname === "/api/home/changes") {
        const since = String(url.searchParams.get("since") || "");
        if (!since) {
          return sendJson(response, 200, {
            ok: true,
            data: { type: "connected", revision: currentRevision, changed: false, checkedAt: nowIso() },
          }), true;
        }
        if (since !== currentRevision) {
          return sendJson(response, 200, {
            ok: true,
            data: { type: "changed", revision: currentRevision, changed: true, changedAt: nowIso() },
          }), true;
        }
        return await new Promise((resolveRequest) => {
          let settled = false;
          let timer;
          const waiter = {
            finish(event) {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              changeWaiters.delete(waiter);
              if (!response.writableEnded && !response.destroyed) {
                sendJson(response, 200, {
                  ok: true,
                  data: {
                    ...event,
                    changed: event.type === "changed",
                    revision: event.revision || currentRevision,
                  },
                });
              }
              resolveRequest(true);
            },
          };
          changeWaiters.add(waiter);
          timer = setTimeout(() => waiter.finish({
            type: "heartbeat",
            revision: currentRevision,
            checkedAt: nowIso(),
          }), 25_000);
          response.once("close", () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            changeWaiters.delete(waiter);
            resolveRequest(true);
          });
          if (since !== currentRevision) waiter.finish({
            type: "changed",
            revision: currentRevision,
            changedAt: nowIso(),
          });
        });
      }

      if (request.method === "POST" && url.pathname === "/api/home/comment-image") {
        const attachment = await receiveTodoCommentImage(request);
        return sendJson(response, 201, { ok: true, data: { attachment } }), true;
      }

      if (request.method === "GET" && url.pathname.startsWith("/api/home/comment-images/")) {
        const requestedName = decodeURIComponent(url.pathname.slice("/api/home/comment-images/".length));
        if (!/^todo-image-\d+-[a-z0-9]+\.(jpg|png|webp)$/i.test(requestedName)) {
          return sendJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "图片不存在" } }), true;
        }
        const filePath = resolve(commentImagesDir, requestedName);
        const relativePath = relative(commentImagesDir, filePath);
        if (relativePath.startsWith("..") || isAbsolute(relativePath) || !existsSync(filePath) || !statSync(filePath).isFile()) {
          return sendJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "图片不存在" } }), true;
        }
        const mimeType = extname(filePath).toLowerCase() === ".png"
          ? "image/png"
          : extname(filePath).toLowerCase() === ".webp"
            ? "image/webp"
            : "image/jpeg";
        response.writeHead(200, { "Content-Type": mimeType, "Cache-Control": "private, max-age=300" });
        createReadStream(filePath).pipe(response);
        return true;
      }

      if (request.method === "POST" && url.pathname === "/api/home/batch") {
        const body = await readJson(request, 2 * 1024 * 1024);
        const operations = Array.isArray(body.operations) ? body.operations.slice(0, MAX_BATCH_OPERATIONS) : [];
        if (!operations.length) {
          const error = new Error("批量同步中没有可处理的操作");
          error.status = 400;
          error.code = "VALIDATION";
          throw error;
        }
        if (operations.length !== body.operations.length) {
          const error = new Error(`一次最多补传 ${MAX_BATCH_OPERATIONS} 条操作`);
          error.status = 413;
          error.code = "BATCH_TOO_LARGE";
          throw error;
        }

        const results = [];
        const state = await mutateState(async (current) => {
          current.meta ||= {};
          current.meta.homeSyncReceipts = Array.isArray(current.meta.homeSyncReceipts)
            ? current.meta.homeSyncReceipts
            : [];
          for (const operation of operations) {
            const action = String(operation?.action || "");
            const payload = operation?.payload && typeof operation.payload === "object" ? operation.payload : {};
            const requestId = String(operation?.requestId || payload.requestId || "").slice(0, 180);
            if (!action || READ_ACTIONS.has(action)) {
              results.push({
                requestId,
                action,
                ok: false,
                error: { code: "VALIDATION", message: "批量同步只接受数据修改操作" },
              });
              continue;
            }
            const previousReceipt = requestId
              ? current.meta.homeSyncReceipts.find((item) => item.id === requestId)
              : null;
            if (previousReceipt) {
              results.push({ requestId, action, ok: true, duplicate: true, appliedAt: previousReceipt.appliedAt });
              continue;
            }
            try {
              await applyWrite(current, action, payload, handleAction);
              const appliedAt = nowIso();
              current.meta.lastHomeSyncAt = appliedAt;
              if (requestId) {
                current.meta.homeSyncReceipts.push({ id: requestId, action, appliedAt });
                current.meta.homeSyncReceipts = current.meta.homeSyncReceipts.slice(-MAX_RECEIPTS);
              }
              results.push({ requestId, action, ok: true, duplicate: false, appliedAt });
            } catch (error) {
              results.push({
                requestId,
                action,
                ok: false,
                error: {
                  code: error.code || (error.status === 409 ? "CONFLICT" : "SERVER_ERROR"),
                  message: error instanceof Error ? error.message : "操作没有完成",
                  latest: error.latest,
                },
              });
            }
          }
        });
        const data = decorateAttachments(todoBundle(state, 14), request, token);
        data.results = results;
        data.syncReceipt = {
          batch: true,
          applied: results.filter((item) => item.ok).length,
          failed: results.filter((item) => !item.ok).length,
          revision: state.meta?.updatedAt || nowIso(),
        };
        return sendJson(response, 200, { ok: true, data }), true;
      }

      if (request.method !== "POST" || url.pathname !== "/api/home/rpc") {
        return sendJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "接口不存在" } }), true;
      }

      const body = await readJson(request);
      const action = String(body.action || "");
      const payload = body.payload && typeof body.payload === "object" ? body.payload : {};
      const requestId = String(body.requestId || payload.requestId || "").slice(0, 180);
      if (!action) {
        const error = new Error("缺少操作名称");
        error.status = 400;
        error.code = "VALIDATION";
        throw error;
      }

      if (READ_ACTIONS.has(action)) {
        const state = await readState();
        const data = decorateAttachments(readAction(state, action, payload), request, token);
        return sendJson(response, 200, { ok: true, data }), true;
      }

      let duplicate = false;
      const state = await mutateState(async (current) => {
        current.meta ||= {};
        current.meta.homeSyncReceipts = Array.isArray(current.meta.homeSyncReceipts) ? current.meta.homeSyncReceipts : [];
        if (requestId && current.meta.homeSyncReceipts.some((item) => item.id === requestId)) {
          duplicate = true;
          return;
        }
        await applyWrite(current, action, payload, handleAction);
        const appliedAt = nowIso();
        current.meta.lastHomeSyncAt = appliedAt;
        if (requestId) {
          current.meta.homeSyncReceipts.push({ id: requestId, action, appliedAt });
          current.meta.homeSyncReceipts = current.meta.homeSyncReceipts.slice(-MAX_RECEIPTS);
        }
      });
      const data = decorateAttachments(writeActionResponse(state, action, payload), request, token);
      data.syncReceipt = {
        requestId,
        duplicate,
        appliedAt: state.meta?.lastHomeSyncAt || nowIso(),
        revision: state.meta?.updatedAt || nowIso(),
      };
      return sendJson(response, 200, { ok: true, data }), true;
    } catch (error) {
      return sendJson(response, Number(error.status) || 500, {
        ok: false,
        error: {
          code: error.code || (error.status === 401 ? "UNAUTHORIZED" : "SERVER_ERROR"),
          message: error instanceof Error ? error.message : "家庭服务器暂时不可用",
          latest: error.latest,
        },
      }), true;
    }
  };
  homeSyncHandler.notifyChange = notifyChange;
  homeSyncHandler.closeEventStreams = () => {
    for (const client of eventClients) {
      try { client.end(); } catch {}
    }
    eventClients.clear();
    for (const waiter of [...changeWaiters]) waiter.finish({
      type: "closed",
      revision: currentRevision,
      checkedAt: nowIso(),
    });
    changeWaiters.clear();
  };
  return homeSyncHandler;
}
