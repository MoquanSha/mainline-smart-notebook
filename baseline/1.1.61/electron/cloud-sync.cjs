const { existsSync } = require("node:fs");
const { readFile, writeFile, mkdir, rm } = require("node:fs/promises");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const { safeStorage } = require("electron");
const cloudbase = require("@cloudbase/js-sdk");

const MAP = {
  tasks: "tasks",
  daily_tasks: "dailyTasks",
  captures: "captures",
  day_records: "days",
};
const PULL_CURSOR_VERSION = 5;
const PULL_CURSOR_REPAIR_VERSION = 2;
const PUSH_CONFIRMATION_REPAIR_VERSION = 2;
const MAX_COMMENT_IMAGE_BYTES = 10 * 1024 * 1024;

function currentShanghaiDateKey() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function isTodayTodo(task, dateKey = currentShanghaiDateKey()) {
  return task?.entryKind === "today_todo" && (
    task?.date === dateKey || (task?.status === "planned" && String(task?.date || "") > dateKey)
  );
}

function isTodayTodoRecord(task) {
  return task?.entryKind === "today_todo";
}

function localAttachmentPath(userData, attachment) {
  const relativePath = String(attachment?.relativePath || "");
  if (!/^todo-image-\d+-[a-z0-9]+\.(jpg|png|webp)$/i.test(relativePath)) return "";
  return join(userData, "data", "comment-images", relativePath);
}

function attachmentHasLocalFile(userData, attachment) {
  const path = localAttachmentPath(userData, attachment);
  return Boolean(path && existsSync(path));
}

function attachmentMaintenanceRequired(userData, state) {
  return (state?.dailyTasks || []).some((task) => (
    isTodayTodoRecord(task) && (task.comments || []).some((comment) => (
      (comment.attachments || []).some((attachment) => (
        !attachment.deletedAt && attachment.fileID && !attachmentHasLocalFile(userData, attachment)
      ))
    ))
  ));
}

function commentImageExtension(buffer) {
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("hex") === "89504e47") return ".png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return ".jpg";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return ".webp";
  return "";
}

function cloudAttachmentCacheName(fileID, extension) {
  const digest = createHash("sha256").update(String(fileID || "")).digest("hex").slice(0, 20);
  return `todo-image-0-${digest}${extension}`;
}

function configPath(userData) {
  return join(userData, "cloud-sync.json");
}

async function loadConfig(userData) {
  const path = configPath(userData);
  if (!existsSync(path)) return null;
  const stored = JSON.parse(await readFile(path, "utf8"));
  if (!stored.encryptedToken || !safeStorage.isEncryptionAvailable()) return null;
  return {
    ...stored,
    token: safeStorage.decryptString(Buffer.from(stored.encryptedToken, "base64")),
  };
}

async function saveConfig(userData, value) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("Windows 安全存储当前不可用");
  }
  await mkdir(userData, { recursive: true });
  const encryptedToken = safeStorage.encryptString(value.token).toString("base64");
  await writeFile(configPath(userData), JSON.stringify({
    endpoint: value.endpoint.replace(/\/$/, ""),
    encryptedToken,
    deviceId: value.deviceId || "",
    workspaceId: value.workspaceId || "",
    userId: value.userId || "",
    pairedAt: value.pairedAt || new Date().toISOString(),
    cursor: value.cursor || "",
    lastPushAt: value.lastPushAt || "",
    lastSyncAt: value.lastSyncAt || "",
    lastAppliedAt: value.lastAppliedAt || "",
    syncScopeVersion: Number(value.syncScopeVersion || 0),
    historyScopeVersion: Number(value.historyScopeVersion || 0),
    taskScopeVersion: Number(value.taskScopeVersion || 0),
    pullCursorRepairVersion: Number(value.pullCursorRepairVersion || 0),
    pushConfirmationRepairVersion: Number(value.pushConfirmationRepairVersion || 0),
    lastCloudRevision: value.lastCloudRevision || "",
    pushHashes: value.pushHashes && typeof value.pushHashes === "object" ? value.pushHashes : {},
  }, null, 2), "utf8");
}

async function cloudCall(endpoint, token, action, payload = {}) {
  const response = await fetch(endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ action, payload }),
  });
  const body = await response.json().catch(() => null);
  const result = body && body.ok !== undefined
    ? body
    : body && body.result && body.result.ok !== undefined
      ? body.result
      : body;
  if (!response.ok || !result || result.ok === false) {
    if (result && result.error) {
      const cloudError = new Error(result.error.message || `Cloud request failed (${response.status})`);
      cloudError.code = result.error.code || `HTTP_${response.status}`;
      throw cloudError;
    }
    throw new Error(result?.error?.message || `云端请求失败（${response.status}）`);
  }
  return result.data;
}

function sanitizeSettings(settings) {
  if (!settings) return null;
  const { codexSessionsDir, providerApiBase, ...safe } = settings;
  return safe;
}

function sanitizeDailyTask(task) {
  return {
    ...task,
    comments: (task.comments || []).map((comment) => ({
      ...comment,
      attachments: (comment.attachments || [])
        .filter((attachment) => attachment.fileID || attachment.deletedAt)
        .map(({ previewUrl, previewUrlFetchedAt, relativePath, ...attachment }) => attachment),
    })),
  };
}

function isJournalSyncCandidate(entry) {
  return Boolean(entry?.id && entry.entryKind === "journal_entry");
}

function cleanJournalSupplement(value, fallbackId = "") {
  // Supplements are written by the user as notes or evaluations. Keep the full
  // visible text; raw Codex transcripts are excluded by the journal whitelist
  // before this function is reached.
  const content = String(value?.content || "").trim();
  if (!content) return null;
  return {
    id: String(value?.id || fallbackId).slice(0, 160),
    kind: value?.kind === "evaluation" ? "evaluation" : "note",
    content,
    createdAt: String(value?.createdAt || "").slice(0, 40),
    source: ["codex", "deepseek", "rules", "wechat", "desktop"].includes(value?.source)
      ? value.source
      : "desktop",
    organizationStatus: value?.organizationStatus === "organized" ? "organized" : "fallback",
  };
}

function annotationsAsSupplements(annotations) {
  return (annotations || []).flatMap((annotation, index) => {
    const supplement = cleanJournalSupplement({
      id: annotation?.id,
      kind: annotation?.kind,
      content: annotation?.content,
      createdAt: annotation?.createdAt,
      source: annotation?.organizedBy || "desktop",
      organizationStatus: annotation?.organizationStatus,
    }, `annotation-${index + 1}`);
    return supplement ? [supplement] : [];
  });
}

function mergeJournalSupplements(...lists) {
  const byId = new Map();
  for (const [listIndex, list] of lists.entries()) {
    for (const [itemIndex, value] of (list || []).entries()) {
      const supplement = cleanJournalSupplement(value, `supplement-${listIndex + 1}-${itemIndex + 1}`);
      if (supplement) byId.set(supplement.id, supplement);
    }
  }
  return [...byId.values()]
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
    .slice(-60);
}

function journalDocumentForDesktop(document, localEntry = null) {
  const supplements = mergeJournalSupplements(
    localEntry?.journalSupplements,
    annotationsAsSupplements(localEntry?.annotations),
    document?.journalSupplements,
  );
  return {
    ...document,
    entryKind: "journal_entry",
    journalSupplements: supplements,
    annotations: supplements.map((supplement) => ({
      id: supplement.id,
      kind: supplement.kind,
      content: supplement.content,
      organizedBy: supplement.source,
      organizationStatus: supplement.organizationStatus,
      createdAt: supplement.createdAt,
    })),
  };
}

function sanitizeJournalEntry(entry) {
  const fields = [
    "id", "entryKind", "source", "kind", "intent", "status",
    "occurredAt", "createdAt", "updatedAt", "version", "cloudVersion", "deletedAt",
    "journalTitle", "journalSummary", "journalType", "markdown",
    "organizedContent", "organizationSummary", "organizationStatus",
    "checklistItems", "journalSupplements", "journalDate",
    "journalArchived", "archivedAt", "favoritedAt", "hiddenAt",
    "trashedAt", "purgeAt", "trashOrigin",
  ];
  const clean = {};
  for (const field of fields) {
    if (entry?.[field] !== undefined) clean[field] = entry[field];
  }
  // User-authored journal text is primary data. Keep it in sync even when it is
  // long, while still excluding raw Codex sessions and other internal records.
  if (["manual", "wechat", "mobile", "home"].includes(String(entry?.source || "").toLowerCase())) {
    if (entry?.rawContent !== undefined) clean.rawContent = entry.rawContent;
    if (entry?.content !== undefined) clean.content = entry.content;
  }
  clean.id = String(clean.id || entry?._id || "");
  clean.entryKind = "journal_entry";
  clean.journalDate = String(
    clean.journalDate || clean.occurredAt || clean.createdAt || "",
  ).slice(0, 10);
  clean.journalSupplements = mergeJournalSupplements(
    entry?.journalSupplements,
    annotationsAsSupplements(entry?.annotations),
  );
  return clean;
}

function sanitizeDayRecord(day) {
  if (!day?.date || !String(day.summary || "").trim()) return null;
  const id = String(day.id || `day_records_${day.date}`);
  return {
    id,
    date: String(day.date).slice(0, 10),
    headline: String(day.headline || "今日小记").slice(0, 120),
    summary: String(day.summary || "").trim().slice(0, 2000),
    periods: (day.periods || []).slice(0, 24).map((period, index) => ({
      id: String(period?.id || `period-${index + 1}`).slice(0, 160),
      date: String(period?.date || day.date).slice(0, 10),
      startTime: String(period?.startTime || "").slice(0, 5),
      endTime: String(period?.endTime || "").slice(0, 5),
      title: String(period?.title || "").trim().slice(0, 160),
      summary: String(period?.summary || "").trim().slice(0, 1200),
      status: ["completed", "in_progress", "blocked"].includes(period?.status)
        ? period.status
        : "completed",
      outcomes: (period?.outcomes || []).map((item) => String(item).trim().slice(0, 300)).filter(Boolean).slice(0, 20),
      remaining: (period?.remaining || []).map((item) => String(item).trim().slice(0, 300)).filter(Boolean).slice(0, 20),
    })).filter((period) => period.title || period.summary),
    synthesisSource: day.synthesisSource === "llm" ? "llm" : "rules",
    synthesisUpdatedAt: String(day.synthesisUpdatedAt || day.updatedAt || "").slice(0, 40),
    organizedBy: ["deepseek", "codex", "rules"].includes(day.organizedBy) ? day.organizedBy : undefined,
    organizationStatus: day.organizationStatus === "organized" ? "organized" : undefined,
    manualInputs: mergeDailyManualInputs(day.manualInputs),
    updatedAt: String(day.updatedAt || day.synthesisUpdatedAt || "").slice(0, 40),
  };
}

function mergeDailyManualInputs(localInputs, cloudInputs = []) {
  const byId = new Map();
  for (const raw of [...(cloudInputs || []), ...(localInputs || [])]) {
    const content = String(raw?.content || "").trim().slice(0, 6000);
    if (!content) continue;
    const createdAt = String(raw?.createdAt || "").slice(0, 40);
    const id = String(raw?.id || `diary-input-${createHash("sha256").update(`${createdAt}|${content}`).digest("hex").slice(0, 24)}`).slice(0, 160);
    const item = {
      id,
      content,
      createdAt,
      source: ["desktop", "wechat", "mobile"].includes(raw?.source) ? raw.source : "desktop",
    };
    const previous = byId.get(id);
    if (!previous || String(item.createdAt).localeCompare(String(previous.createdAt)) >= 0) byId.set(id, item);
  }
  return [...byId.values()]
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
    .slice(-100);
}

function dayRecordPreference(row) {
  const date = String(row?.date || "").slice(0, 10);
  const id = String(row?.id || row?._id || "");
  return {
    hasSummary: Boolean(String(row?.summary || "").trim()),
    canonical: Boolean(date && id === `day_records_${date}`),
    synthesisAt: String(row?.synthesisUpdatedAt || ""),
    updatedAt: String(row?.updatedAt || row?.createdAt || ""),
    id,
  };
}

function preferDayRecord(left, right) {
  const leftRank = dayRecordPreference(left);
  const rightRank = dayRecordPreference(right);
  if (leftRank.hasSummary !== rightRank.hasSummary) return rightRank.hasSummary ? right : left;
  if (leftRank.canonical !== rightRank.canonical) return rightRank.canonical ? right : left;
  const synthesisOrder = rightRank.synthesisAt.localeCompare(leftRank.synthesisAt);
  if (synthesisOrder) return synthesisOrder > 0 ? right : left;
  const updateOrder = rightRank.updatedAt.localeCompare(leftRank.updatedAt);
  if (updateOrder) return updateOrder > 0 ? right : left;
  return rightRank.id.localeCompare(leftRank.id) > 0 ? right : left;
}

function dedupeDayRecordRows(rows = []) {
  const grouped = new Map();
  for (const row of rows || []) {
    const date = String(row?.date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const group = grouped.get(date) || [];
    group.push(row);
    grouped.set(date, group);
  }
  return [...grouped.values()].map((group) => {
    const selected = group.slice(1).reduce(preferDayRecord, group[0]);
    return {
      ...selected,
      manualInputs: mergeDailyManualInputs(group.flatMap((row) => row?.manualInputs || [])),
    };
  });
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function operationHash(collection, id, data) {
  const comparable = { ...data };
  delete comparable.cloudVersion;
  delete comparable.version;
  delete comparable.updatedAt;
  return createHash("sha256")
    // Bump this namespace whenever the user-visible sync schema changes.
    // This safely rechecks the small scoped dataset once without ever
    // uploading the large Codex/archive collections.
    .update(`user-content-v6:${stableJson({ collection, id, data: comparable })}`)
    .digest("hex");
}

function operationKey(operation) {
  return `${operation.collection}:${operation.id}`;
}

function stateToOperations(state, since = "", dateKey = currentShanghaiDateKey(), options = {}) {
  const pairs = [
    ["tasks", state.tasks, (row) => row],
    ["daily_tasks", (state.dailyTasks || []).filter(isTodayTodoRecord), sanitizeDailyTask],
    ["captures", (state.captures || []).filter(isJournalSyncCandidate), sanitizeJournalEntry],
    ["day_records", dedupeDayRecordRows(state.days || []), sanitizeDayRecord],
  ];
  const operations = [];
  for (const [collection, rows, sanitizeRow] of pairs) {
    for (const sourceRow of rows || []) {
      const row = sanitizeRow(sourceRow);
      if (!row) continue;
      const changedAt = row.updatedAt || row.occurredAt || row.createdAt || "";
      const collectionSince = (
        (collection === "daily_tasks" && options.includeAllDailyTasks) ||
        (collection === "captures" && options.includeAllJournals) ||
        (collection === "day_records" && options.includeAllDayRecords)
      ) ? "" : since;
      const id = collection === "day_records" ? `day_${row.date}` : row.id || `${collection}_${row.date}`;
      const contentHash = operationHash(collection, id, row);
      const hashKey = `${collection}:${id}`;
      const hasHashManifest = options.pushHashes && Object.keys(options.pushHashes).length > 0;
      const previousHash = hasHashManifest ? options.pushHashes[hashKey] : undefined;
      if (previousHash === contentHash) continue;
      // Only an acknowledged content hash can skip a record. A sync end time
      // does not acknowledge mutations created while a pull was in flight.
      operations.push({
        collection,
        id,
        baseVersion: sourceRow.cloudVersion,
        contentHash,
        // Preserve legacy hashes; omit the reserved key only from the write payload.
        data: Object.fromEntries(Object.entries(row).filter(([key]) => key !== "_id")),
      });
    }
  }
  return operations;
}

function buildPushHashes(state, dateKey = currentShanghaiDateKey()) {
  return Object.fromEntries(stateToOperations(state, "", dateKey, {
    includeAllJournals: true,
    includeAllDayRecords: true,
  }).map((operation) => [operationKey(operation), operation.contentHash]));
}

function freshPullCursor() {
  return {
    v: PULL_CURSOR_VERSION,
    positions: Object.fromEntries(Object.keys(MAP).map((collection) => [collection, {
      at: "",
      seen: {},
    }])),
  };
}

function cursorAfterTaskBaseline(cursor, taskCursor = {}) {
  const legacyAt = typeof cursor === "string" ? cursor : "";
  const rawPositions = cursor && typeof cursor === "object" ? cursor.positions || {} : {};
  const positions = Object.fromEntries(Object.keys(MAP).map((collection) => {
    const position = rawPositions[collection] || {};
    return [collection, {
      at: String(position.at || legacyAt),
      seen: Number(cursor?.v) === PULL_CURSOR_VERSION && position.seen && typeof position.seen === "object"
        ? { ...position.seen }
        : {},
    }];
  }));
  positions.tasks = {
    at: String(taskCursor.at || ""),
    // Replaying the one-time task baseline boundary is safe and avoids carrying
    // the mutable numeric offset that caused phone status updates to be skipped.
    seen: {},
  };
  return { v: PULL_CURSOR_VERSION, positions };
}

function groupChanges(changes) {
  const grouped = {};
  for (const change of changes || []) {
    const target = MAP[change.collection];
    if (!target) continue;
    if (target === "planningProfile") grouped[target] = change.document;
    else if (target === "captures") (grouped[target] ||= []).push(journalDocumentForDesktop(change.document));
    else (grouped[target] ||= []).push(change.document);
  }
  return grouped;
}

function preserveLocalAttachmentPaths(incomingTasks, currentTasks) {
  const localById = new Map();
  for (const task of currentTasks || []) {
    for (const comment of task.comments || []) {
      for (const attachment of comment.attachments || []) {
        if (attachment.id) localById.set(attachment.id, attachment);
      }
    }
  }
  return (incomingTasks || []).map((task) => ({
    ...task,
    comments: (task.comments || []).map((comment) => ({
      ...comment,
      attachments: (comment.attachments || []).map((attachment) => {
        const local = localById.get(attachment.id);
        if (!local) return attachment;
        return {
          ...attachment,
          ...(local.relativePath ? { relativePath: local.relativePath } : {}),
          ...(local.previewUrl ? { previewUrl: local.previewUrl } : {}),
          ...(local.previewUrlFetchedAt ? { previewUrlFetchedAt: local.previewUrlFetchedAt } : {}),
        };
      }),
    })),
  }));
}

async function localJson(serverUrl, path, init) {
  const response = await fetch(`${serverUrl}${path}`, init);
  if (!response.ok) throw new Error(`本地同步接口失败（${response.status}）`);
  return response.json();
}

async function mergeLocal(serverUrl, collections) {
  if (!collections || !Object.keys(collections).length) return null;
  return localJson(serverUrl, "/api/action", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "cloud.merge", collections }),
  });
}

function groupPushChangesForLocal(changes, currentState) {
  const grouped = groupChanges(changes);
  if (grouped.dailyTasks) {
    // Cloud payloads intentionally omit desktop-only file paths and temporary
    // preview URLs. A successful push must not overwrite those local fields,
    // otherwise an AI-organized note keeps its text but loses its images.
    grouped.dailyTasks = preserveLocalAttachmentPaths(
      grouped.dailyTasks,
      currentState?.dailyTasks || [],
    );
    const localTaskById = new Map((currentState?.dailyTasks || []).map((task) => [task.id, task]));
    grouped.dailyTasks = grouped.dailyTasks.map((task) => {
      const localTask = localTaskById.get(task.id);
      const localCommentById = new Map((localTask?.comments || []).map((comment) => [comment.id, comment]));
      return {
        ...task,
        comments: (task.comments || []).map((comment) => {
          const attachmentIds = new Set((comment.attachments || []).map((attachment) => attachment.id));
          const pendingLocal = (localCommentById.get(comment.id)?.attachments || []).filter((attachment) => (
            attachment.id && attachment.relativePath && !attachment.deletedAt && !attachmentIds.has(attachment.id)
          ));
          return pendingLocal.length
            ? { ...comment, attachments: [...(comment.attachments || []), ...pendingLocal] }
            : comment;
        }),
      };
    });
  }
  return grouped;
}

async function mergePulledChanges(serverUrl, changes, localBeforePull) {
  const todayKey = currentShanghaiDateKey();
  const relevant = (changes || []).filter((change) => (
    change.collection === "tasks" ||
    (change.collection === "daily_tasks" && isTodayTodoRecord(change.document)) ||
    (change.collection === "captures" && change.document?.entryKind === "journal_entry") ||
    change.collection === "day_records"
  ));
  const maxBatchBytes = 350_000;
  const localCaptureById = new Map((localBeforePull.captures || []).map((entry) => [entry.id, entry]));
  let batch = [];
  let batchBytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    const grouped = groupChanges(batch);
    if (grouped.dailyTasks) {
      grouped.dailyTasks = preserveLocalAttachmentPaths(grouped.dailyTasks, localBeforePull.dailyTasks);
    }
    await mergeLocal(serverUrl, grouped);
    batch = [];
    batchBytes = 0;
  };
  for (const change of relevant) {
    const mergedChange = change.collection === "captures"
      ? {
          ...change,
          document: journalDocumentForDesktop(
            change.document,
            localCaptureById.get(change.document?.id || change.document?._id),
          ),
        }
      : change;
    const bytes = Buffer.byteLength(JSON.stringify(mergedChange), "utf8");
    if (batch.length && (batch.length >= 100 || batchBytes + bytes > maxBatchBytes)) await flush();
    batch.push(mergedChange);
    batchBytes += bytes;
  }
  await flush();
}

function rebasePendingOperations(pendingOperations, latestState) {
  const latestOperations = new Map(
    stateToOperations(latestState).map((operation) => [operationKey(operation), operation]),
  );
  return (pendingOperations || []).map((operation) => {
    // A freshly generated diary summary is a pending local edit. Pulling the
    // older cloud row must not replace its body before the push has a chance
    // to send it. Version conflicts are still handled by the push endpoint.
    if (operation.collection === "day_records") return operation;
    const latest = latestOperations.get(operationKey(operation));
    return latest
      ? { ...latest, baseVersion: operation.baseVersion ?? latest.baseVersion }
      : operation;
  });
}

function operationChangedAt(operation) {
  return String(operation?.data?.updatedAt || operation?.data?.occurredAt || operation?.data?.createdAt || "");
}

function mergeComments(localComments, cloudComments) {
  const byId = new Map();
  for (const comment of cloudComments || []) {
    if (comment?.id) byId.set(comment.id, comment);
  }
  for (const comment of localComments || []) {
    if (!comment?.id) continue;
    const cloud = byId.get(comment.id);
    const localTime = new Date(comment.updatedAt || comment.createdAt || 0).getTime();
    const cloudTime = new Date(cloud?.updatedAt || cloud?.createdAt || 0).getTime();
    if (!cloud || localTime >= cloudTime) byId.set(comment.id, { ...cloud, ...comment });
  }
  return [...byId.values()];
}

function mergeConflictOperation(operation, latest) {
  if (operation.collection === "day_records") {
    return {
      ...operation,
      data: {
        ...latest,
        ...operation.data,
        manualInputs: mergeDailyManualInputs(operation.data?.manualInputs, latest?.manualInputs),
      },
    };
  }
  if (operation.collection !== "daily_tasks") return operation;
  return {
    ...operation,
    data: {
      ...latest,
      ...operation.data,
      comments: mergeComments(operation.data?.comments, latest?.comments),
    },
  };
}

async function pullAllChanges(config) {
  let cursor = config.cursor || "";
  const changes = [];
  for (let page = 0; page < 120; page += 1) {
    const previousCursor = JSON.stringify(cursor);
    const pulled = await cloudCall(config.endpoint, config.token, "sync.pull", {
      cursor,
      limit: 1000,
    });
    const pageChanges = pulled.changes || [];
    changes.push(...pageChanges);
    cursor = pulled.nextCursor || cursor;
    if (!pulled.hasMore) return { changes, nextCursor: cursor };
    if (!pageChanges.length && JSON.stringify(cursor) === previousCursor) {
      return { changes, nextCursor: cursor };
    }
  }
  throw new Error("云端改动过多，分页同步未能在安全上限内完成");
}

async function pushOperationBatches(config, operations) {
  const applied = [];
  const unchanged = [];
  const conflicts = [];
  let syncReceipt = null;
  for (let index = 0; index < operations.length; index += 200) {
    const result = await cloudCall(config.endpoint, config.token, "sync.push", {
      operations: operations.slice(index, index + 200),
    });
    applied.push(...(result.applied || []));
    unchanged.push(...(result.unchanged || []));
    conflicts.push(...(result.conflicts || []));
    if (result.syncReceipt) syncReceipt = result.syncReceipt;
  }
  return { applied, unchanged, conflicts, syncReceipt };
}

async function pushWithConflictResolution(config, operations) {
  const byKey = new Map(operations.map((operation) => [operationKey(operation), operation]));
  const first = await pushOperationBatches(config, operations);
  const retry = [];
  const cloudWins = [];
  for (const conflict of first.conflicts) {
    const operation = byKey.get(operationKey(conflict));
    if (!operation || !conflict.latest) continue;
    const localTime = new Date(operationChangedAt(operation) || 0).getTime();
    const cloudTime = new Date(conflict.latest.updatedAt || conflict.latest.occurredAt || 0).getTime();
    if (localTime >= cloudTime) {
      const merged = mergeConflictOperation(operation, conflict.latest);
      retry.push({ ...merged, baseVersion: conflict.latest.version });
    } else {
      cloudWins.push({ collection: conflict.collection, document: conflict.latest });
    }
  }
  const second = retry.length ? await pushOperationBatches(config, retry) : { applied: [], unchanged: [], conflicts: [], syncReceipt: null };
  for (const conflict of second.conflicts) {
    if (conflict.latest) cloudWins.push({ collection: conflict.collection, document: conflict.latest });
  }
  const retriedByKey = new Map(retry.map((operation) => [operationKey(operation), operation]));
  const receipts = [...first.applied, ...first.unchanged, ...second.applied, ...second.unchanged]
    .filter((item) => !item.excluded);
  const confirmedKeys = new Set(receipts.map(operationKey));
  const localChanges = receipts.flatMap((item) => {
    const operation = retriedByKey.get(operationKey(item)) || byKey.get(operationKey(item));
    if (!operation) return [];
    return [{ collection: item.collection, document: {
      ...(item.document || operation.data),
      id: item.document?.id || operation.data?.id || operation.id,
      version: item.version, cloudVersion: item.version,
    } }];
  });
  const confirmedHashes = Object.fromEntries(receipts.flatMap((item) => {
    const operation = retriedByKey.get(operationKey(item)) || byKey.get(operationKey(item));
    if (!operation) return [];
    if (!item.document) return operation.contentHash ? [[operationKey(item), operation.contentHash]] : [];
    const document = { ...item.document, id: item.document.id || operation.data?.id || operation.id };
    // The server intentionally excludes desktop source links from storage and
    // receipts. Local merge retains them; compare the receipt in that same
    // representation without acknowledging any other omitted content fields.
    for (const field of ["sourceIds", "sourceCaptureIds"]) {
      if (document[field] === undefined && operation.data?.[field] !== undefined) document[field] = operation.data[field];
    }
    const sanitize = item.collection === "daily_tasks" ? sanitizeDailyTask
      : item.collection === "captures" ? sanitizeJournalEntry
      : item.collection === "day_records" ? sanitizeDayRecord : (row) => row;
    const visible = sanitize(document);
    return visible ? [[operationKey(item), operationHash(item.collection, operation.id, visible)]] : [];
  }));
  return {
    applied: first.applied.length + second.applied.length,
    unchanged: first.unchanged.length + second.unchanged.length,
    unresolved: second.conflicts.length,
    localChanges,
    cloudWins,
    confirmedKeys: [...confirmedKeys],
    confirmedHashes,
    syncReceipt: second.syncReceipt || first.syncReceipt || null,
  };
}

function buildConfirmedPushHashes(
  finalState,
  pendingOperations,
  confirmedKeysOrHashes,
  dateKey = currentShanghaiDateKey(),
  previousHashes = {},
) {
  const hashes = buildPushHashes(finalState, dateKey);
  const confirmedHashes = !Array.isArray(confirmedKeysOrHashes) && confirmedKeysOrHashes && typeof confirmedKeysOrHashes === "object"
    ? confirmedKeysOrHashes
    : Object.fromEntries((pendingOperations || []).flatMap((operation) => (
        (confirmedKeysOrHashes || []).includes(operationKey(operation)) && operation.contentHash
          ? [[operationKey(operation), operation.contentHash]]
          : []
      )));
  const pendingKeys = new Set((pendingOperations || []).map(operationKey));
  for (const [key, contentHash] of Object.entries(hashes)) {
    if (!pendingKeys.has(key)) {
      // A record can be created or refreshed while pull/push is in flight.
      // It was not part of this round, so only an identical prior manifest
      // may carry its confirmation forward.
      if (previousHashes[key] !== contentHash) delete hashes[key];
      continue;
    }
    // A conflict resolved by temporarily accepting the cloud document is not
    // proof that every locally preserved field reached the cloud. Likewise,
    // a later local refresh must not inherit confirmation for an older body.
    // Leaving the hash unset retries just that record next time.
    if (!confirmedHashes[key] || contentHash !== confirmedHashes[key]) delete hashes[key];
  }
  return hashes;
}

function adjacentDayKeys(dateKey = currentShanghaiDateKey()) {
  const [year, month, day] = String(dateKey).split("-").map(Number);
  const previous = new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
  return [dateKey, previous];
}

function fileExtension(attachment) {
  const fromName = String(attachment.fileName || attachment.relativePath || "")
    .split(".")
    .pop()
    .toLowerCase();
  if (["jpg", "jpeg", "png", "webp"].includes(fromName)) return fromName;
  const mime = String(attachment.mimeType || "").toLowerCase();
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  return "jpg";
}

async function uploadAttachment(config, serverUrl, todo, attachment) {
  const localUrl = `${serverUrl}/api/comment-images/${encodeURIComponent(attachment.relativePath)}`;
  const localResponse = await fetch(localUrl);
  if (!localResponse.ok) throw new Error(`无法读取评论图片：${attachment.fileName || attachment.id}`);
  const content = Buffer.from(await localResponse.arrayBuffer());
  if (content.length > 10 * 1024 * 1024) throw new Error("评论图片超过 10MB");
  const info = await cloudCall(config.endpoint, config.token, "attachment.uploadInfo", {
    todoId: todo.id,
    attachmentId: attachment.id,
    extension: fileExtension(attachment),
  });
  if (!info.uploadUrl || !info.fileID) throw new Error("云存储未返回有效上传信息");
  const headers = Object.fromEntries(
    Object.entries(info.headers || {}).filter(([, value]) => Boolean(value)),
  );
  const uploadResponse = await fetch(info.uploadUrl, {
    method: "PUT",
    headers,
    body: content,
  });
  if (!uploadResponse.ok) throw new Error(`评论图片上传失败（${uploadResponse.status}）`);
  return { fileID: info.fileID, cloudPath: info.cloudPath };
}

async function prepareLocalAttachments(config, serverUrl, state) {
  const changed = [];
  for (const task of (state.dailyTasks || []).filter((item) => isTodayTodo(item))) {
    let taskChanged = false;
    const nextTask = structuredClone(task);
    for (const comment of nextTask.comments || []) {
      for (const attachment of comment.attachments || []) {
        if (attachment.deletedAt || attachment.fileID || !attachment.relativePath) continue;
        try {
          Object.assign(attachment, await uploadAttachment(config, serverUrl, nextTask, attachment));
          taskChanged = true;
        } catch (error) {
          console.warn("Comment image sync deferred:", error.message || error);
        }
      }
    }
    if (taskChanged) {
      nextTask.updatedAt = new Date().toISOString();
      changed.push(nextTask);
    }
  }
  if (!changed.length) return state;
  return mergeLocal(serverUrl, { dailyTasks: changed });
}

async function hydrateAttachmentUrls(config, userData, serverUrl, state) {
  const now = Date.now();
  const refreshBefore = now - 30 * 60 * 1000;
  const fileIDs = [];
  for (const task of (state.dailyTasks || []).filter(isTodayTodoRecord)) {
    for (const comment of task.comments || []) {
      for (const attachment of comment.attachments || []) {
        const fetchedAt = Date.parse(attachment.previewUrlFetchedAt || "") || 0;
        if (
          !attachment.deletedAt &&
          attachment.fileID &&
          !attachmentHasLocalFile(userData, attachment) &&
          (!attachment.previewUrl || fetchedAt < refreshBefore)
        ) {
          fileIDs.push(attachment.fileID);
        }
      }
    }
  }
  if (!fileIDs.length) return { state, functionCalls: 0, requested: 0 };
  const urlById = new Map();
  const unique = [...new Set(fileIDs)];
  let functionCalls = 0;
  for (let index = 0; index < unique.length; index += 50) {
    const result = await cloudCall(config.endpoint, config.token, "attachment.tempUrls", {
      fileIDs: unique.slice(index, index + 50),
    });
    functionCalls += 1;
    for (const file of result.files || []) urlById.set(file.fileID, file.url);
  }
  const changed = [];
  const fetchedAt = new Date(now).toISOString();
  for (const task of (state.dailyTasks || []).filter(isTodayTodoRecord)) {
    let taskChanged = false;
    const nextTask = structuredClone(task);
    for (const comment of nextTask.comments || []) {
      for (const attachment of comment.attachments || []) {
        const previewUrl = urlById.get(attachment.fileID) || "";
        if (previewUrl && previewUrl !== attachment.previewUrl) {
          attachment.previewUrl = previewUrl;
          attachment.previewUrlFetchedAt = fetchedAt;
          taskChanged = true;
        } else if (previewUrl && attachment.previewUrlFetchedAt !== fetchedAt) {
          attachment.previewUrlFetchedAt = fetchedAt;
          taskChanged = true;
        }
      }
    }
    if (taskChanged) changed.push(nextTask);
  }
  if (!changed.length) return { state, functionCalls, requested: unique.length };
  return {
    state: await mergeLocal(serverUrl, { dailyTasks: changed }),
    functionCalls,
    requested: unique.length,
  };
}

async function cacheCloudAttachmentsLocally(userData, serverUrl, state) {
  const localByFileID = new Map();
  const missingByFileID = new Map();
  for (const task of (state.dailyTasks || []).filter(isTodayTodoRecord)) {
    for (const comment of task.comments || []) {
      for (const attachment of comment.attachments || []) {
        if (attachment.deletedAt || !attachment.fileID) continue;
        if (attachmentHasLocalFile(userData, attachment)) {
          localByFileID.set(attachment.fileID, attachment.relativePath);
        } else if (!missingByFileID.has(attachment.fileID)) {
          missingByFileID.set(attachment.fileID, attachment);
        }
      }
    }
  }

  let downloaded = 0;
  let bytes = 0;
  let failed = 0;
  const imageDirectory = join(userData, "data", "comment-images");
  await mkdir(imageDirectory, { recursive: true });
  for (const [fileID, attachment] of missingByFileID) {
    if (localByFileID.has(fileID)) continue;
    const previewUrl = String(attachment.previewUrl || "");
    if (!/^https:\/\//i.test(previewUrl)) {
      failed += 1;
      continue;
    }
    try {
      const response = await fetch(previewUrl, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`图片下载失败（${response.status}）`);
      const declaredLength = Number(response.headers.get("content-length") || 0);
      if (declaredLength > MAX_COMMENT_IMAGE_BYTES) throw new Error("图片超过 10 MB");
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length || buffer.length > MAX_COMMENT_IMAGE_BYTES) throw new Error("图片大小无效");
      const extension = commentImageExtension(buffer);
      if (!extension) throw new Error("图片格式无法识别");
      const relativePath = cloudAttachmentCacheName(fileID, extension);
      await writeFile(join(imageDirectory, relativePath), buffer);
      localByFileID.set(fileID, relativePath);
      downloaded += 1;
      bytes += buffer.length;
    } catch (error) {
      failed += 1;
      console.warn("Cloud comment image cache deferred:", error.message || error);
    }
  }

  const changed = [];
  let relinked = 0;
  for (const task of (state.dailyTasks || []).filter(isTodayTodoRecord)) {
    let taskChanged = false;
    const nextTask = structuredClone(task);
    for (const comment of nextTask.comments || []) {
      for (const attachment of comment.attachments || []) {
        if (attachment.deletedAt || !attachment.fileID) continue;
        const relativePath = localByFileID.get(attachment.fileID) || "";
        if (relativePath && attachment.relativePath !== relativePath) {
          attachment.relativePath = relativePath;
          taskChanged = true;
          relinked += 1;
        }
      }
    }
    if (taskChanged) changed.push(nextTask);
  }
  const nextState = changed.length
    ? await mergeLocal(serverUrl, { dailyTasks: changed })
    : state;
  return { state: nextState, downloaded, bytes, failed, relinked };
}

async function qrLoginStart(options) {
  const endpoint = String(options?.endpoint || '').trim();
  if (!/^https:\/\//i.test(endpoint)) throw new Error('请输入 CloudBase HTTPS 同步地址');
  return cloudCall(endpoint, '', 'login.qr.create', { deviceName: '主线笔记 Windows' });
}

async function qrLoginPoll(userData, options) {
  const endpoint = String(options?.endpoint || '').trim();
  const sessionId = String(options?.sessionId || '').trim();
  if (!/^https:\/\//i.test(endpoint) || !sessionId) throw new Error('微信扫码登录会话无效');
  const pollToken = String(options?.pollToken || '').trim();
  const result = await cloudCall(endpoint, '', 'login.qr.poll', { sessionId, pollToken });
  if (result.status !== 'authorized') return result;
  await saveConfig(userData, {
    endpoint,
    token: result.token,
    deviceId: result.deviceId,
    workspaceId: result.workspaceId || '',
    userId: result.userId || '',
    pairedAt: result.pairedAt,
  });
  return { ...result, connected: true };
}

async function startLogin(options) {
  const endpoint = String(options?.endpoint || '').trim().replace(/\/$/, '');
  if (!/^https:\/\//i.test(endpoint)) throw new Error('请输入 CloudBase HTTPS 同步地址');
  const result = await cloudCall(endpoint, '', 'login.qr.create', {
    deviceName: String(options?.deviceName || '主线笔记登录测试版 Windows').slice(0, 80),
  });
  if (!result?.sessionId || !result?.pollToken || !result?.expiresAt || (!result?.qrDataUrl && !result?.loginUrl)) {
    throw new Error('云端没有返回完整的扫码登录会话');
  }
  return { ...result, endpoint };
}

async function exchangeLogin(session) {
  const endpoint = String(session?.endpoint || '').trim().replace(/\/$/, '');
  if (!/^https:\/\//i.test(endpoint) || !session?.sessionId || !session?.pollToken) {
    throw new Error('扫码登录会话不完整，请重新生成二维码');
  }
  const result = await cloudCall(endpoint, '', 'login.qr.poll', {
    sessionId: session.sessionId,
    pollToken: session.pollToken,
  });
  if (result?.status === 'waiting') {
    throw Object.assign(new Error('等待手机确认'), { code: 'LOGIN_WAITING' });
  }
  if (result?.status === 'expired') {
    throw Object.assign(new Error('二维码已过期，请重新生成'), { code: 'LOGIN_EXPIRED' });
  }
  if (result?.status !== 'authorized') {
    throw Object.assign(new Error('扫码登录会话已失效，请重新生成'), { code: 'LOGIN_USED' });
  }
  if (!result?.token || !result?.userId || !result?.workspaceId || !result?.deviceId) {
    throw new Error('云端没有返回完整的用户与工作区身份，未保存登录信息');
  }
  return { ...result, endpoint };
}

async function cancelLogin(session) {
  const endpoint = String(session?.endpoint || '').trim().replace(/\/$/, '');
  if (!/^https:\/\//i.test(endpoint) || !session?.sessionId || !session?.pollToken) {
    return { cancelled: false };
  }
  return cloudCall(endpoint, '', 'login.qr.cancel', {
    sessionId: session.sessionId,
    pollToken: session.pollToken,
  });
}

async function savePairing(userData, result) {
  const endpoint = String(result?.endpoint || '').trim().replace(/\/$/, '');
  if (!/^https:\/\//i.test(endpoint) || !result?.token || !result?.userId || !result?.workspaceId) {
    throw new Error('登录身份不完整，未保存到电脑');
  }
  await saveConfig(userData, {
    endpoint,
    token: result.token,
    deviceId: result.deviceId || '',
    workspaceId: result.workspaceId,
    userId: result.userId,
    pairedAt: result.pairedAt,
  });
  return { connected: true, endpoint, deviceId: result.deviceId, workspaceId: result.workspaceId, userId: result.userId };
}

async function sync(userData, serverUrl) {
  const config = await loadConfig(userData);
  if (!config) throw new Error("电脑尚未完成微信扫码登录");

  const localBeforePull = await localJson(serverUrl, "/api/state");
  // A brand-new QR-login profile starts with an intentionally empty local
  // notebook. Never treat that empty shell as an authoritative task baseline,
  // otherwise the first sync would tombstone tasks already in the workspace.
  const localHasUserData = (localBeforePull.tasks || []).length
    || (localBeforePull.dailyTasks || []).length
    || (localBeforePull.captures || []).length
    || (localBeforePull.days || []).length;
  const taskBaselineRequired = Number(config.taskScopeVersion || 0) < 1 && Boolean(localHasUserData);
  let taskBaseline = null;
  let activeConfig = config;
  if (taskBaselineRequired) {
    taskBaseline = await cloudCall(config.endpoint, config.token, "sync.replaceTasks", {
      baselineId: "desktop-task-scope-v1",
      tasks: localBeforePull.tasks || [],
    });
    activeConfig = {
      ...config,
      cursor: cursorAfterTaskBaseline(config.cursor, taskBaseline.taskCursor),
      taskScopeVersion: 1,
    };
    // Save immediately so a later collection failure cannot repeat the same
    // baseline and waste another batch of CloudBase reads and writes.
    await saveConfig(userData, { ...activeConfig, token: config.token });
  }
  const cursorRepairRequired = Number(activeConfig.pullCursorRepairVersion || 0) < PULL_CURSOR_REPAIR_VERSION;
  if (cursorRepairRequired) {
    // One bounded replay repairs records skipped by the old mutable offset.
    // The cloud endpoint limits this to the three user-visible sync collections
    // and to today's daily todos, so Codex history and archives are never read.
    activeConfig = { ...activeConfig, cursor: freshPullCursor() };
  }
  const includeAllJournals = Number(activeConfig.syncScopeVersion || 0) < 4;
  const includeAllDayRecords = Number(activeConfig.syncScopeVersion || 0) < 6;
  const includeAllDailyTasks = Number(activeConfig.historyScopeVersion || 0) < 1;
  const confirmationRepairRequired = Number(activeConfig.pushConfirmationRepairVersion || 0) < PUSH_CONFIRMATION_REPAIR_VERSION;
  const pushHashesForPending = { ...(activeConfig.pushHashes || {}) };
  if (confirmationRepairRequired) {
    for (const repairDate of adjacentDayKeys()) delete pushHashesForPending[`day_records:day_${repairDate}`];
  }
  const pendingOperations = stateToOperations(
    localBeforePull,
    activeConfig.lastPushAt || "",
    currentShanghaiDateKey(),
    { includeAllDailyTasks, includeAllJournals, includeAllDayRecords, pushHashes: pushHashesForPending },
  ).filter((operation) => !(taskBaselineRequired && operation.collection === "tasks"));
  const head = await cloudCall(activeConfig.endpoint, activeConfig.token, "sync.head");
  if (!cursorRepairRequired && !includeAllDailyTasks && !pendingOperations.length && head.revision && head.revision === activeConfig.lastCloudRevision) {
    let maintainedState = localBeforePull;
    let attachmentUrlCalls = 0;
    let attachmentUrlRequests = 0;
    let attachmentCache = { downloaded: 0, bytes: 0, failed: 0, relinked: 0 };
    if (attachmentMaintenanceRequired(userData, maintainedState)) {
      const hydrated = await hydrateAttachmentUrls(activeConfig, userData, serverUrl, maintainedState);
      maintainedState = hydrated.state;
      attachmentUrlCalls = hydrated.functionCalls;
      attachmentUrlRequests = hydrated.requested;
      attachmentCache = await cacheCloudAttachmentsLocally(userData, serverUrl, maintainedState);
      maintainedState = attachmentCache.state;
    }
    const syncedAt = new Date().toISOString();
    const pushHashes = buildConfirmedPushHashes(maintainedState, [], {}, currentShanghaiDateKey(), activeConfig.pushHashes || {});
    const headQuota = head.quota || { functionCalls: 1, metadataReads: 1, businessReadQueries: 0, writes: 0 };
    await saveConfig(userData, {
      ...activeConfig,
      token: activeConfig.token,
      lastSyncAt: syncedAt,
      syncScopeVersion: 6,
      historyScopeVersion: 1,
      taskScopeVersion: 1,
      pullCursorRepairVersion: PULL_CURSOR_REPAIR_VERSION,
      pushConfirmationRepairVersion: PUSH_CONFIRMATION_REPAIR_VERSION,
      lastCloudRevision: head.revision,
      pushHashes,
    });
    return {
      connected: true,
      pulled: 0,
      pushed: 0,
      conflicts: 0,
      lastSyncAt: syncedAt,
      desktopAppliedAt: syncedAt,
      journalsIncluded: false,
      skippedUnchanged: Object.keys(pushHashes).length,
      fastPath: true,
      quota: {
        ...headQuota,
        functionCalls: Number(headQuota.functionCalls || 1) + attachmentUrlCalls,
        objectDownloads: attachmentCache.downloaded,
        objectDownloadBytes: attachmentCache.bytes,
      },
      attachmentMaintenance: {
        tempUrlCalls: attachmentUrlCalls,
        tempUrlRequests: attachmentUrlRequests,
        downloaded: attachmentCache.downloaded,
        bytes: attachmentCache.bytes,
        failed: attachmentCache.failed,
        relinked: attachmentCache.relinked,
      },
      taskBaseline: null,
    };
  }
  const pulled = await pullAllChanges(activeConfig);
  if (pulled.changes?.length) {
    await mergePulledChanges(serverUrl, pulled.changes, localBeforePull);
  }

  let state = await localJson(serverUrl, "/api/state");
  state = await prepareLocalAttachments(activeConfig, serverUrl, state);
  const hydratedAttachments = await hydrateAttachmentUrls(activeConfig, userData, serverUrl, state);
  state = hydratedAttachments.state;
  const attachmentCache = await cacheCloudAttachmentsLocally(userData, serverUrl, state);
  state = attachmentCache.state;
  const operations = rebasePendingOperations(pendingOperations, state);
  const pushed = await pushWithConflictResolution(activeConfig, operations);
  const mergedPushChanges = [...pushed.localChanges, ...pushed.cloudWins];
  if (mergedPushChanges.length) {
    await mergeLocal(serverUrl, groupPushChangesForLocal(mergedPushChanges, state));
  }
  const finalState = await localJson(serverUrl, "/api/state");
  const finalPushHashes = buildConfirmedPushHashes(
    finalState,
    operations,
    pushed.confirmedHashes,
    currentShanghaiDateKey(),
    activeConfig.pushHashes || {},
  );
  const scopedBeforeCount = Object.keys(buildPushHashes(localBeforePull)).length;
  const syncedAt = new Date().toISOString();
  await saveConfig(userData, {
    ...activeConfig,
    token: activeConfig.token,
    cursor: pulled.nextCursor || syncedAt,
    lastPushAt: syncedAt,
    lastSyncAt: syncedAt,
    lastAppliedAt: activeConfig.lastAppliedAt || "",
    syncScopeVersion: 6,
    historyScopeVersion: 1,
    taskScopeVersion: 1,
    pullCursorRepairVersion: PULL_CURSOR_REPAIR_VERSION,
    pushConfirmationRepairVersion: PUSH_CONFIRMATION_REPAIR_VERSION,
    lastCloudRevision: pushed.syncReceipt?.revision || head.revision || activeConfig.lastCloudRevision || "",
    pushHashes: finalPushHashes,
  });
  return {
    connected: true,
    pulled: pulled.changes.length,
    pushed: pushed.applied,
    conflicts: pushed.unresolved,
    lastSyncAt: syncedAt,
    desktopAppliedAt: syncedAt,
    journalsIncluded: includeAllJournals,
    skippedUnchanged: Math.max(0, scopedBeforeCount - pendingOperations.length),
    fastPath: false,
    cursorRepair: cursorRepairRequired,
    taskBaseline: taskBaseline ? {
      localCount: taskBaseline.localCount,
      cloudBefore: taskBaseline.cloudBefore,
      upserted: taskBaseline.upserted,
      removed: taskBaseline.removed,
    } : null,
    attachmentMaintenance: {
      tempUrlCalls: hydratedAttachments.functionCalls,
      tempUrlRequests: hydratedAttachments.requested,
      downloaded: attachmentCache.downloaded,
      bytes: attachmentCache.bytes,
      failed: attachmentCache.failed,
      relinked: attachmentCache.relinked,
    },
  };
}

async function status(userData) {
  const config = await loadConfig(userData);
  if (!config) return { connected: false };
  return {
    connected: true,
    endpoint: config.endpoint,
    pairedAt: config.pairedAt,
    lastSyncAt: config.lastSyncAt || "",
  };
}

async function disconnect(userData) {
  await rm(configPath(userData), { force: true });
  return { connected: false };
}

async function watchEventStream(url, headers, onChange, signal) {
  const response = await fetch(url, { headers, signal });
  if (!response.ok || !response.body) {
    throw new Error(`实时同步连接失败（${response.status}）`);
  }
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = block.split("\n").find((line) => line.startsWith("data:"));
      if (data) {
        const event = JSON.parse(data.slice(5).trim());
        if (event.type === "changed") onChange(event);
      }
      boundary = buffer.indexOf("\n\n");
    }
  }
  if (!signal.aborted) throw new Error("实时同步连接已断开");
}

async function watchLocal(serverUrl, onChange, signal) {
  return watchEventStream(`${serverUrl}/api/events`, {}, onChange, signal);
}

async function watchRemote(userData, onChange, signal, onReady = () => {}) {
  const config = await loadConfig(userData);
  if (!config) {
    const error = new Error("电脑尚未完成微信扫码登录");
    error.code = "UNPAIRED";
    throw error;
  }
  const realtime = await cloudCall(config.endpoint, config.token, "realtime.ticket");
  if (!realtime?.available) {
    const error = new Error("CloudBase custom login is not configured yet");
    error.code = "REALTIME_NOT_CONFIGURED";
    throw error;
  }

  const cloudApp = cloudbase.init({ env: realtime.envId, timeout: 20000 });
  const auth = cloudApp.auth({ persistence: "none" });
  await auth.signInWithCustomTicket(() => Promise.resolve(realtime.ticket));
  const user = await auth.getCurrentUser();
  const uid = user && user.uid;
  if (!uid) {
    const error = new Error("CloudBase custom login did not return a user identity");
    error.code = "REALTIME_AUTH_FAILED";
    throw error;
  }
  await cloudCall(config.endpoint, config.token, "realtime.bind", { uid });

  const database = cloudApp.database();
  return new Promise((resolveWatch, rejectWatch) => {
    let settled = false;
    let watcher = null;
    const close = () => {
      if (settled) return;
      settled = true;
      try { watcher?.close(); } catch {}
      resolveWatch();
    };
    signal.addEventListener("abort", close, { once: true });
    watcher = database.collection("sync_signals").where({
      _id: realtime.signalId,
      kind: "sync_signal",
      workspaceId: realtime.workspaceId,
    }).watch({
      onChange(snapshot) {
        const signalDocument = snapshot?.docs?.[0] || {};
        if (!settled && signalDocument.sourceDeviceId !== config.deviceId) {
          onChange({
            type: "changed",
            revision: signalDocument.revision || "",
          });
        }
      },
      onError(error) {
        if (settled) return;
        settled = true;
        try { watcher?.close(); } catch {}
        rejectWatch(error);
      },
    });
    onReady();
    if (signal.aborted) close();
  });
}

module.exports = {
  qrLoginStart,
  qrLoginPoll,
  startLogin,
  exchangeLogin,
  cancelLogin,
  savePairing,
  sync,
  status,
  disconnect,
  stateToOperations,
  groupChanges,
  watchLocal,
  watchRemote,
  watchEventStream,
  preserveLocalAttachmentPaths,
  groupPushChangesForLocal,
  sanitizeDailyTask,
  sanitizeJournalEntry,
  sanitizeDayRecord,
  isJournalSyncCandidate,
  operationHash,
  buildPushHashes,
  buildConfirmedPushHashes,
  annotationsAsSupplements,
  mergeJournalSupplements,
  journalDocumentForDesktop,
  mergeComments,
  mergeDailyManualInputs,
  dedupeDayRecordRows,
  mergeConflictOperation,
  rebasePendingOperations,
  cursorAfterTaskBaseline,
  freshPullCursor,
  attachmentHasLocalFile,
  attachmentMaintenanceRequired,
  cacheCloudAttachmentsLocally,
  cloudAttachmentCacheName,
};
