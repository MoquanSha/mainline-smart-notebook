const { EventEmitter } = require("node:events");
const { sign } = require("node:crypto");
const WebSocket = require("ws");

const WRITABLE_PATHS = new Set(["/api/home/rpc", "/api/home/comment-image"]);
const READABLE_IMAGE_PATH = /^\/api\/home\/comment-images\/todo-image-\d+-[a-z0-9]+\.(?:jpg|png|webp)$/i;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;

function allowedTarget(method, value) {
  let url;
  try { url = new URL(String(value || ""), "http://home.local"); } catch { return null; }
  if (method === "POST" && WRITABLE_PATHS.has(url.pathname) && !url.search) return `${url.pathname}`;
  if (method !== "GET" || !READABLE_IMAGE_PATH.test(url.pathname)) return null;
  const keys = [...url.searchParams.keys()];
  if (!url.searchParams.get("token") || keys.some((key) => key !== "token")) return null;
  return `${url.pathname}${url.search}`;
}

function websocketUrl(relayBaseUrl, homeId) {
  const url = new URL(relayBaseUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("中继地址必须使用 HTTPS");
  }
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `/tunnel/home/${encodeURIComponent(homeId)}`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

class HomeTunnelClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.localBaseUrl = options.localBaseUrl;
    this.WebSocket = options.WebSocket || WebSocket;
    this.fetch = options.fetch || globalThis.fetch;
    this.config = null;
    this.socket = null;
    this.timer = null;
    this.stopped = true;
    this.retryMs = 1000;
    this.snapshot = { configured: false, connected: false, state: "disabled" };
  }

  status() {
    return {
      ...this.snapshot,
      publicEndpoint: this.config
        ? `${this.config.relayBaseUrl.replace(/\/$/, "")}/h/${this.config.homeId}`
        : "",
      relayBaseUrl: this.config?.relayBaseUrl || "",
      homeId: this.config?.homeId || "",
    };
  }

  setStatus(patch) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.emit("status", this.status());
  }

  start(config) {
    this.stop(false);
    this.config = config;
    this.stopped = false;
    this.retryMs = 1000;
    this.setStatus({ configured: true, connected: false, state: "connecting", lastError: "" });
    this.connect();
  }

  stop(clearConfig = true) {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.close();
      this.socket = null;
    }
    if (clearConfig) this.config = null;
    this.setStatus({ configured: Boolean(this.config), connected: false, state: this.config ? "stopped" : "disabled" });
  }

  scheduleReconnect() {
    if (this.stopped || this.timer) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
    this.setStatus({ connected: false, state: "waiting" });
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }

  connect() {
    if (this.stopped || !this.config) return;
    let url;
    try {
      url = websocketUrl(this.config.relayBaseUrl, this.config.homeId);
    } catch (error) {
      this.setStatus({ connected: false, state: "error", lastError: error.message });
      return;
    }
    this.setStatus({ connected: false, state: "connecting", lastError: "" });
    const timestamp = String(Date.now());
    const keyAuth = String(this.config.tunnelToken || "").includes("BEGIN PRIVATE KEY");
    const headers = keyAuth
      ? {
          "X-Mainline-Timestamp": timestamp,
          "X-Mainline-Signature": sign(
            null,
            Buffer.from(`${this.config.homeId}:${timestamp}`),
            this.config.tunnelToken,
          ).toString("base64url"),
          "X-Mainline-Client": "desktop-home-tunnel/2",
        }
      : {
          Authorization: `Bearer ${this.config.tunnelToken}`,
          "X-Mainline-Client": "desktop-home-tunnel/1",
        };
    const socket = new this.WebSocket(url, {
      headers,
      handshakeTimeout: 12_000,
      maxPayload: 20 * 1024 * 1024,
    });
    this.socket = socket;
    socket.on("open", () => {
      this.retryMs = 1000;
      this.setStatus({ connected: true, state: "connected", lastConnectedAt: new Date().toISOString(), lastError: "" });
    });
    socket.on("message", (raw) => this.handleMessage(socket, raw));
    socket.on("error", (error) => {
      this.setStatus({ connected: false, state: "error", lastError: String(error?.message || error).slice(0, 300) });
    });
    socket.on("close", () => {
      if (this.socket === socket) this.socket = null;
      this.scheduleReconnect();
    });
  }

  async handleMessage(socket, raw) {
    let request;
    try { request = JSON.parse(String(raw)); } catch { return; }
    if (request?.type !== "request" || !request.id) return;
    const target = allowedTarget(request.method, request.path);
    if (!target) {
      socket.send(JSON.stringify({
        type: "response",
        id: request.id,
        statusCode: 403,
        contentType: "application/json; charset=utf-8",
        body: Buffer.from(JSON.stringify({ ok: false, error: { code: "FORBIDDEN", message: "不允许转发这个接口" } })).toString("base64"),
      }));
      return;
    }
    try {
      const body = Buffer.from(request.body || "", "base64");
      const fetchOptions = {
        method: request.method,
        headers: request.headers || {},
        signal: AbortSignal.timeout(20_000),
      };
      if (request.method === "POST") fetchOptions.body = body;
      const response = await this.fetch(`${this.localBaseUrl}${target}`, fetchOptions);
      const responseBody = Buffer.from(await response.arrayBuffer());
      if (responseBody.length > MAX_RESPONSE_BYTES) throw new Error("家庭服务器响应超过 12MB");
      socket.send(JSON.stringify({
        type: "response",
        id: request.id,
        statusCode: response.status,
        contentType: response.headers.get("content-type") || "application/json; charset=utf-8",
        cacheControl: response.headers.get("cache-control") || "no-store",
        body: responseBody.toString("base64"),
      }));
    } catch (error) {
      socket.send(JSON.stringify({
        type: "response",
        id: request.id,
        statusCode: 502,
        contentType: "application/json; charset=utf-8",
        body: Buffer.from(JSON.stringify({
          ok: false,
          error: { code: "HOME_FORWARD_FAILED", message: error?.message || "家庭服务器转发失败", retryable: true },
        })).toString("base64"),
      }));
    }
  }
}

module.exports = { HomeTunnelClient, websocketUrl };
