// Runs only the retained 1.1.61 services. Windows/macOS windows, credentials and UI routing belong to Go.
const { EventEmitter } = require("node:events");
const { createInterface } = require("node:readline");
const childProcess = require("node:child_process");
const { spawnSync } = childProcess;
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");

const root = process.env.MAINLINE_BASELINE;
const defaultAppData = process.env.APPDATA || (
  process.platform === "darwin"
    ? path.join(os.homedir(), "Library", "Application Support")
    : os.homedir()
);
let generation = 0;
let loginGeneration = 0;
let page = "";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const handlers = new Map();
const app = new EventEmitter();
Object.assign(app, {
  isPackaged: true,
  getAppPath: () => root,
  getPath: name => name === "appData" ? defaultAppData : process.env.MAINLINE_MULTI_USER_DATA_ROOT,
  setName() {}, setPath() {}, setAppUserModelId() {},
  requestSingleInstanceLock: () => true,
  whenReady: () => Promise.resolve(),
  quit() { app.emit("before-quit"); process.exit(0); },
});
process.resourcesPath = process.env.MAINLINE_RESOURCES;
function credential(mode, input) {
  const result = spawnSync(process.env.MAINLINE_HOST, [mode], {
    input, windowsHide: true, maxBuffer: 1024 * 1024
  });
  if (result.error || result.status !== 0) throw new Error("系统凭据存储不可用");
  return result.stdout;
}
class Window extends EventEmitter {
  constructor() {
    super();
    this.closed = false;
    this.webContents = { send: (channel, value) => send({ event: "remote", value }) };
  }
  setMenuBarVisibility() {}
  show() {} focus() {} restore() {}
  isMinimized() { return false; }
  isVisible() { return !this.closed; }
  isDestroyed() { return this.closed; }
  loadFile() { page = "account"; send({ event: page, generation: ++generation }); }
  loadURL(url, profileKey) { page = "notebook"; send({ event: page, url, profileKey, lease:process.env.MAINLINE_VIEW_TOKEN, generation: ++generation }); }
  reload() { send({ event: "reload" }); }
  close() { this.closed = true; this.emit("closed"); }
}
const decryptCache = new Map();
const platform = {
  app, BrowserWindow: Window,
  ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: text => credential("protect", Buffer.from(text)),
    decryptString: data => {
      const key = Buffer.isBuffer(data) ? data.toString("base64") : Buffer.from(data).toString("base64");
      if (decryptCache.has(key)) return decryptCache.get(key);
      const plaintext = credential("unprotect", data).toString("utf8");
      if (decryptCache.size >= 32) {
        const oldestKey = decryptCache.keys().next().value;
        if (oldestKey !== undefined) decryptCache.delete(oldestKey);
      }
      decryptCache.set(key, plaintext);
      return plaintext;
    }
  },
  dialog: { showErrorBox: (_, message) => send({ event: "error", message }) }
};
const patchedChildProcess = {
  ...childProcess,
  spawn(command, args, options) {
    if (options?.env?.NODE_OPTIONS?.includes("--max-old-space-size=768")) {
      const compactOpts = process.env.MAINLINE_SERVER_NODE_OPTIONS || "--max-old-space-size=128 --max-semi-space-size=2";
      options = {
        ...options,
        env: {
          ...options.env,
          NODE_OPTIONS: options.env.NODE_OPTIONS.replace("--max-old-space-size=768", compactOpts).trim(),
        },
      };
    }
    return childProcess.spawn(command, args, options);
  },
};
const originalLoad = Module._load;
Module._load = function(name, parent, main) {
  if (name === "electron") return platform;
  if (parent?.filename === path.join(root, "electron", "main.cjs")) {
    if (name === "./profile-manager.cjs") return require("./profiles.cjs");
    if (name === "node:child_process" || name === "child_process") return patchedChildProcess;
  }
  return originalLoad.call(this, name, parent, main);
};
const policies = {
  account: new Set(["profile:list","profile:current","profile:activate","profile:login-start","profile:login-complete","profile:login-cancel","profile:create-test"]),
  notebook: new Set(["profile:list","profile:current","profile:switch","profile:logout","cloud:pair","cloud:sync","cloud:status","cloud:disconnect","home:status","home:set-public-url","home:configure-tunnel","home:restart-tunnel","home:disconnect-tunnel"])
};
const lines = createInterface({ input: process.stdin });
lines.on("close", () => app.quit());
let queue = Promise.resolve();
lines.on("line", line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  const method = request.method;
  if (request.generation !== generation || !policies[page]?.has(method)) {
    send({id:request.id, error:"账号窗口已切换，请重新操作"}); return;
  }
  if (["profile:activate","profile:login-start","profile:login-cancel"].includes(method)) ++loginGeneration;
  const login = loginGeneration;
  queue = queue.then(async () => {
    const valid = () => request.generation === generation && login === loginGeneration;
    if (!valid()) throw new Error("账号状态已改变");
    const handler = handlers.get("mainline-" + method);
    const value = await handler({ valid }, ...(request.args || []));
    send({ id: request.id, value: value ?? null });
  }).catch(error => send({ id:request.id, error:String(error.message || error) }));
});
require(path.join(root, "electron", "main.cjs"));
