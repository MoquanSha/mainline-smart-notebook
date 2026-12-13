import {noteOperation} from "../../desktop/notebook.mjs";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createHmac, timingSafeEqual } from "node:crypto";
import { extname, isAbsolute, relative, resolve } from "node:path";

const SHANGHAI_TIME_ZONE = "Asia/Shanghai";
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

const homeFields=["dailyTasks","tasks","captures","proposals","meta"];
function readAction(state,method,payload) {
  return noteOperation("home.read",state,homeFields,{method,payload}).value;
}
function todoBundle(state,historyDays) {return readAction(state,"todayTodo.list",{historyDays})}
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

export function createHomeSyncHandler(options) {
  const {
    token,
    readState,
    mutateState,
    homeTransaction,
    receiveTodoCommentImage,
    commentImagesDir,
  } = options;

  async function commit(operations,batch){
    let result;
    const state=await mutateState(async current=>{
      const response=await homeTransaction(current,operations,batch);
      if(response.error)throw Object.assign(new Error(response.error.message),response.error);
      result=response.data;
    });
    result.syncReceipt.revision=state.meta?.updatedAt||nowIso();
    return result;
  }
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

        const data=decorateAttachments(await commit(operations,true),request,token);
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

      const data=decorateAttachments(await commit([{action,payload,requestId}],false),request,token);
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
