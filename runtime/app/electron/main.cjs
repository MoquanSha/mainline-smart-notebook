const { app, BrowserWindow, dialog, ipcMain, safeStorage } = require("electron");
const { showOrCreateMainWindow } = require("./window-recovery.cjs");
const { randomBytes } = require("node:crypto");
const { createServer } = require("node:net");
let _qrCode;
function getQRCode() {
  return (_qrCode ||= require("qrcode"));
}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { copyFile, mkdir } = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { spawn } = require("node:child_process");
const cloudSync = require("./cloud-sync.cjs");
const login = require("../../../desktop/qr-login.cjs");
const { HomeTunnelClient } = require("./home-tunnel-client.cjs");
const { keepOrCreateHomeToken } = require("./home-credentials.cjs");
const { createProfileManager } = require("./profile-manager.cjs");

const MULTI_USER_APP_NAME = "主线随行笔记 多用户测试版";
const MULTI_USER_APP_ID = "com.shamoquan.mainline-smart-notebook.multi-user.preview";
const MULTI_USER_DATA_ROOT = resolve(
  process.env.MAINLINE_MULTI_USER_DATA_ROOT
    || join(app.getPath("appData"), "mainline-smart-notebook-multi-user"),
);
app.setName(MULTI_USER_APP_NAME);
app.setPath("userData", MULTI_USER_DATA_ROOT);

const isPackaged = app.isPackaged;
const appRoot = isPackaged ? app.getAppPath() : resolve(__dirname, "..");
const profileManager = createProfileManager(app.getPath("userData"));
let activeProfile = null;
let appDataDirectory = "";
const iconPath = join(appRoot, "public", "favicon.png");
// CloudBase is used only as a manual, compact transport between desktop and mini program.
const CLOUD_SYNC_ENABLED = true;
let mainWindow;
let accountWindow;
let notebookServer;
let serverUrl;
let homeServerConfig;
let homeTunnelClient;
let notebookServerPort = 4420;
let notebookServerRestartTimer;
let notebookServerRestartAttempts = 0;
let notebookServerRestartEnabled = false;
let applicationIsQuitting = false;
let cloudSyncPromise = null;
let cloudRetryController=null;
let syncGeneration=0;
let cloudRemoteWatchController = null;
let cloudRemoteWatchPromise = null;
let cloudRemoteSyncTimer = null;
let pendingDesktopLogin = null;

function activeProfileDirectory() {
  if (!activeProfile?.rootDir) throw new Error("请先登录微信账号");
  return activeProfile.rootDir;
}

function isLocalOnlyMode(userData) {
  return !CLOUD_SYNC_ENABLED || existsSync(join(userData, "cloud-sync.local-only"));
}

async function runCloudSync(userData, options = {}) {
  if (isLocalOnlyMode(userData)) return { connected: false, disabled: true, localOnly: true };
  if (!serverUrl) return { connected: false, unavailable: true };
  const generation=syncGeneration;
  if (cloudSyncPromise) {
    if (!options.afterChange) return cloudSyncPromise;
    await cloudSyncPromise;
    if (generation !== syncGeneration || userData !== activeProfile?.rootDir) return {connected:false};
    if (cloudSyncPromise) return cloudSyncPromise;
  }
  const syncJob = cloudSync.sync(userData, serverUrl);
  cloudSyncPromise = syncJob;
  try {
    const result=await syncJob;
    if(generation===syncGeneration&&!options.retry){cloudRetryController?.abort();cloudRetryController=null}
    return result;
  } catch (error) {
    // Keep a local diagnostic without exposing credentials so partial syncs can be repaired.
    try {
      appendFileSync(
        join(userData, "cloud-sync-errors.log"),
        `${new Date().toISOString()} ${String(error?.code || "SYNC_ERROR")} ${String(error?.message || error || "unknown").slice(0, 500)}\n`,
        "utf8",
      );
    } catch {}
    if (!options.retry && !cloudRetryController && generation===syncGeneration && userData===activeProfile?.rootDir
      && ["NETWORK","HTTP_408","HTTP_429","HTTP_500","HTTP_502","HTTP_503","HTTP_504","TIMEOUT","NETWORK_ERROR"].includes(error.code)) {
      const controller=new AbortController();cloudRetryController=controller;
      void cloudSync.retrySync(async()=>{
        if(controller.signal.aborted||generation!==syncGeneration||userData!==activeProfile?.rootDir)return;
        const result=await runCloudSync(userData,{retry:true});
        if(!controller.signal.aborted&&generation===syncGeneration)notifyRemoteCloudApplied(result);
      },controller.signal).catch(()=>{}).finally(()=>{if(cloudRetryController===controller)cloudRetryController=null});
    }
    if (!options.suppressErrors) throw error;
    return { connected: false, error: String(error?.message || error || "sync failed") };
  } finally {
    cloudSyncPromise = null;
  }
}

function notifyRemoteCloudApplied(result) {
  if (!result?.connected || !mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("mainline-cloud:remote-applied", {
    pulled: Number(result.pulled || 0),
    pushed: Number(result.pushed || 0),
    conflicts: Number(result.conflicts || 0),
    lastSyncAt: result.lastSyncAt || new Date().toISOString(),
  });
}

function scheduleRemoteCloudPull(userData) {
  if (applicationIsQuitting || userData !== activeProfile?.rootDir || isLocalOnlyMode(userData)) return;
  if (cloudRemoteSyncTimer) clearTimeout(cloudRemoteSyncTimer);
  // A phone mutation can update both the record and its sync signal. Coalesce
  // a short burst into one pull; this is event-driven and never polls.
  cloudRemoteSyncTimer = setTimeout(() => {
    cloudRemoteSyncTimer = null;
    if (userData !== activeProfile?.rootDir || !cloudRemoteWatchController || cloudRemoteWatchController.signal.aborted) return;
    void runCloudSync(userData, { suppressErrors: true }).then(result => { if (userData === activeProfile?.rootDir) notifyRemoteCloudApplied(result); });
  }, 450);
}

function stopRemoteCloudWatch() {
  ++syncGeneration;
  cloudRetryController?.abort();cloudRetryController=null;
  if (cloudRemoteSyncTimer) clearTimeout(cloudRemoteSyncTimer);
  cloudRemoteSyncTimer = null;
  cloudRemoteWatchController?.abort();
  cloudRemoteWatchController = null;
  cloudRemoteWatchPromise = null;
}

function startRemoteCloudWatch(userData) {
  if (applicationIsQuitting || isLocalOnlyMode(userData) || cloudRemoteWatchPromise) return;
  const controller = new AbortController();
  cloudRemoteWatchController = controller;
  cloudRemoteWatchPromise = cloudSync.watchRemote(
    userData,
    () => { if (!controller.signal.aborted) scheduleRemoteCloudPull(userData); },
    controller.signal,
  ).catch(() => {
    // Manual refresh remains available if the realtime channel is unavailable.
  }).finally(() => {
    if (cloudRemoteWatchController === controller) {
      cloudRemoteWatchController = null;
      cloudRemoteWatchPromise = null;
    }
  });
}

function probePort(port) {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(port, "127.0.0.1", () => {
      const address = probe.address();
      const port = address && typeof address === "object" ? address.port : 0;
      probe.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

async function findAvailablePort() {
  // The preview app has its own fixed port so it can run beside the current
  // production desktop app without receiving or serving the other app's data.
  return probePort(0);
}

async function seedNotebookIfNeeded() {
  if (!isPackaged) return;

  const destination = join(appDataDirectory, "notebook.json");
  if (existsSync(destination)) return;

  const seed = join(process.resourcesPath, "seed", "notebook.json");
  if (!existsSync(seed)) return;

  await mkdir(appDataDirectory, { recursive: true });
  await copyFile(seed, destination);
}

function homeServerConfigPath() {
  return join(activeProfileDirectory(), "home-server.json");
}

function decryptHomeToken(value) {
  if (!value || !safeStorage.isEncryptionAvailable()) return "";
  try {
    return safeStorage.decryptString(Buffer.from(value, "base64"));
  } catch {
    return "";
  }
}

function ensureHomeServerConfig() {
  const configPath = homeServerConfigPath();
  let current = {};
  if (existsSync(configPath)) {
    try { current = JSON.parse(readFileSync(configPath, "utf8")); } catch {}
  }
  const previousToken = decryptHomeToken(current.tokenEncrypted) || String(current.token || "").trim();
  // randomBytes(32).toString("base64url") is 43 characters. Treat that full
  // 256-bit value as valid so restarting the desktop app does not silently
  // rotate the phone credential and disconnect an already paired device.
  const token = keepOrCreateHomeToken(previousToken, () => randomBytes(32).toString("base64url"));
  const publicUrl = String(current.publicUrl || "").trim().replace(/\/$/, "");
  if (
    current
    && current.version === 2
    && current.enabled === true
    && previousToken
    && previousToken === token
    && String(current.publicUrl || "").trim().replace(/\/$/, "") === publicUrl
    && (safeStorage.isEncryptionAvailable()
      ? Boolean(current.tokenEncrypted)
      : (Boolean(current.token) && !current.tokenEncrypted))
  ) {
    return { token, publicUrl, configPath };
  }
  const stored = {
    version: 2,
    enabled: true,
    publicUrl,
    updatedAt: new Date().toISOString(),
  };
  if (safeStorage.isEncryptionAvailable()) {
    stored.tokenEncrypted = safeStorage.encryptString(token).toString("base64");
  } else {
    stored.token = token;
  }
  writeFileSync(configPath, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
  return { token, publicUrl, configPath };
}

function saveHomePublicUrl(value) {
  const publicUrl = String(value || "").trim().replace(/\/$/, "");
  if (publicUrl) {
    const parsed = new URL(publicUrl);
    if (parsed.protocol !== "https:") throw new Error("家庭同步地址必须使用 HTTPS");
  }
  homeServerConfig = { ...ensureHomeServerConfig(), publicUrl };
  const configPath = homeServerConfigPath();
  const stored = JSON.parse(readFileSync(configPath, "utf8"));
  stored.publicUrl = publicUrl;
  stored.updatedAt = new Date().toISOString();
  writeFileSync(configPath, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
  return homeServerConfig;
}

function homeTunnelConfigPath() {
  return join(activeProfileDirectory(), "home-tunnel.json");
}

function decryptTunnelToken(value) {
  if (!value || !safeStorage.isEncryptionAvailable()) return "";
  try {
    return safeStorage.decryptString(Buffer.from(value, "base64"));
  } catch {
    return "";
  }
}

function readHomeTunnelConfig() {
  const configPath = homeTunnelConfigPath();
  if (!existsSync(configPath)) return null;
  try {
    const current = JSON.parse(readFileSync(configPath, "utf8"));
    const tunnelToken = decryptTunnelToken(current.tunnelTokenEncrypted);
    if (!current.relayBaseUrl || !current.homeId || !tunnelToken) return null;
    return {
      relayBaseUrl: String(current.relayBaseUrl).trim().replace(/\/$/, ""),
      homeId: String(current.homeId).trim(),
      tunnelToken,
      configuredAt: current.configuredAt,
    };
  } catch {
    return null;
  }
}

function validateHomeTunnelConfig(input, previous = {}) {
  const relayBaseUrl = String(input?.relayBaseUrl || previous?.relayBaseUrl || "").trim().replace(/\/$/, "");
  const homeId = String(input?.homeId || previous?.homeId || "").trim();
  const tunnelToken = String(input?.tunnelToken || previous?.tunnelToken || "").trim();
  const url = new URL(relayBaseUrl);
  const localTest = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(localTest && url.protocol === "http:")) {
    throw new Error("固定中继地址必须使用 HTTPS");
  }
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(homeId)) throw new Error("家庭服务器 ID 格式不正确");
  if (tunnelToken.length < 32) throw new Error("隧道令牌至少需要 32 个字符");
  return { relayBaseUrl, homeId, tunnelToken, configuredAt: new Date().toISOString() };
}

function saveHomeTunnelConfig(config) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("Windows 安全存储当前不可用，未保存隧道令牌");
  }
  const stored = {
    relayBaseUrl: config.relayBaseUrl,
    homeId: config.homeId,
    tunnelTokenEncrypted: safeStorage.encryptString(config.tunnelToken).toString("base64"),
    configuredAt: config.configuredAt,
  };
  writeFileSync(homeTunnelConfigPath(), `${JSON.stringify(stored, null, 2)}\n`, "utf8");
}

function ensureHomeTunnelClient() {
  if (!homeTunnelClient) homeTunnelClient = new HomeTunnelClient({ localBaseUrl: serverUrl || "http://127.0.0.1:4420" });
  homeTunnelClient.localBaseUrl = serverUrl || "http://127.0.0.1:4420";
  return homeTunnelClient;
}

function publicTunnelStatus() {
  const status = ensureHomeTunnelClient().status();
  return { ...status, tokenStored: Boolean(readHomeTunnelConfig()) };
}

function startSavedHomeTunnel() {
  const config = readHomeTunnelConfig();
  if (!config) return publicTunnelStatus();
  ensureHomeTunnelClient().start(config);
  return publicTunnelStatus();
}

function publicHomeServerStatus() {
  const config = homeServerConfig || ensureHomeServerConfig();
  const tunnel = publicTunnelStatus();
  return {
    enabled: true,
    port: serverUrl ? Number(new URL(serverUrl).port) : 4420,
    localUrl: serverUrl || "http://127.0.0.1:4420",
    publicUrl: tunnel.publicEndpoint || config.publicUrl,
    token: config.token,
    configPath: config.configPath,
    tunnel,
  };
}

function waitForHealth(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;

  return new Promise((resolveHealth, reject) => {
    let delay = 25;
    const poll = async () => {
      try {
        const response = await fetch(`${url}/api/health`, {headers:{"X-Mainline-View":process.env.MAINLINE_VIEW_TOKEN}});
        if (response.ok && (await response.json()).pid === notebookServer?.pid) return resolveHealth();
      } catch {
        // The local server is still starting.
      }

      if (Date.now() >= deadline) {
        return reject(new Error("主线笔记的本地服务未能在 15 秒内启动。"));
      }
      setTimeout(poll, delay);
      delay = Math.min(200, delay * 2);
    };
    poll();
  });
}

function appendServerRuntimeLog(message) {
  try {
    appendFileSync(
      join(activeProfile?.rootDir || app.getPath("userData"), "server-runtime.log"),
      `${new Date().toISOString()} ${String(message || "").slice(0, 4000)}\n`,
      "utf8",
    );
  } catch {}
}

function scheduleNotebookServerRestart() {
  if (applicationIsQuitting || !notebookServerRestartEnabled || notebookServerRestartTimer) return;
  const delay = Math.min(30_000, 800 * (2 ** Math.min(5, notebookServerRestartAttempts)));
  notebookServerRestartTimer = setTimeout(async () => {
    notebookServerRestartTimer = null;
    notebookServerRestartAttempts += 1;
    try {
      await launchNotebookServer(notebookServerPort);
      await waitForHealth(serverUrl, 20_000);
      notebookServerRestartAttempts = 0;
      appendServerRuntimeLog(`server recovered on ${serverUrl}`);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
    } catch (error) {
      appendServerRuntimeLog(`server restart failed: ${error?.stack || error}`);
      if (notebookServer && !notebookServer.killed) notebookServer.kill();
      scheduleNotebookServerRestart();
    }
  }, delay);
}

async function launchNotebookServer(port) {
  serverUrl = `http://127.0.0.1:${port}`;
  const serverScript = join(appRoot, "server.mjs");
  homeServerConfig = ensureHomeServerConfig();

  const child = spawn(process.execPath, [serverScript], {
    cwd: appRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --max-old-space-size=768`.trim(),
      SMART_NOTEBOOK_PORT: String(port),
      SMART_NOTEBOOK_HOST: "127.0.0.1",
      SMART_NOTEBOOK_DATA_DIR: appDataDirectory,
      SMART_NOTEBOOK_USER_DATA: activeProfileDirectory(),
      SMART_NOTEBOOK_HOME_TOKEN: homeServerConfig.token,
      SMART_NOTEBOOK_WORKSPACE_ID: activeProfile.workspaceId,
      SMART_NOTEBOOK_EMPTY_SEED: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  notebookServer = child;
  child.stdout?.on("data", (chunk) => appendServerRuntimeLog(`stdout: ${chunk.toString("utf8").trim()}`));
  child.stderr?.on("data", (chunk) => appendServerRuntimeLog(`stderr: ${chunk.toString("utf8").trim()}`));

  child.once("error", (error) => {
    appendServerRuntimeLog(`spawn error: ${error?.stack || error}`);
    console.error("Unable to start the notebook server", error);
  });
  child.once("exit", (code, signal) => {
    if (notebookServer !== child) return;
    notebookServer = null;
    appendServerRuntimeLog(`server exited code=${code ?? ""} signal=${signal ?? ""}`);
    scheduleNotebookServerRestart();
  });
}

async function startNotebookServer() {
  process.env.MAINLINE_VIEW_TOKEN = randomBytes(32).toString("hex");
  const port = await findAvailablePort();
  notebookServerPort = port;
  await launchNotebookServer(port);
  await waitForHealth(serverUrl);
  notebookServerRestartEnabled = true;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    title: MULTI_USER_APP_NAME,
    icon: existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: "#f8f7f2",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(__dirname, "preload.cjs"),
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.once("closed", () => {
    mainWindow = null;
  });
  mainWindow.loadURL(serverUrl, activeProfile.profileKey);
  return mainWindow;
}

function publicProfile(profile) {
  if (!profile) return null;
  return {
    profileKey: profile.profileKey,
    loginMethods: profile.loginMethods || ["wechat"],
    userId: profile.userId,
    workspaceId: profile.workspaceId,
    displayName: profile.displayName,
    deviceId: profile.deviceId || "",
    lastUsedAt: profile.lastUsedAt || "",
  };
}

async function profilesForRenderer() {
  const profiles = await profileManager.listProfiles();
  return Promise.all(profiles.map(async (profile) => {
    const stored = await profileManager.getProfile(profile.profileKey);
    const status = stored ? await cloudSync.status(stored.rootDir).catch(() => ({ connected: false })) : { connected: false };
    return { ...publicProfile(profile), active: profile.active, connected: status.connected === true };
  }));
}

function createAccountWindow() {
  if (accountWindow && !accountWindow.isDestroyed()) {
    accountWindow.show();
    accountWindow.focus();
    return accountWindow;
  }
  accountWindow = new BrowserWindow({
    width: 920,
    height: 720,
    minWidth: 760,
    minHeight: 620,
    show: false,
    title: `${MULTI_USER_APP_NAME} · 登录`,
    icon: existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: "#f4f5f8",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(__dirname, "account-preload.cjs"),
    },
  });
  accountWindow.setMenuBarVisibility(false);
  accountWindow.once("ready-to-show", () => accountWindow.show());
  accountWindow.once("closed", () => {
    const abandoned = pendingDesktopLogin;
    pendingDesktopLogin = null;
    if (abandoned) void login.cancelLogin(abandoned).catch(() => {});
    accountWindow = null;
  });
  accountWindow.loadFile(join(__dirname, "account.html"));
  return accountWindow;
}

async function stopNotebookServer() {
  stopRemoteCloudWatch();
  await cloudSyncPromise?.catch(() => {});
  notebookServerRestartEnabled = false;
  if (notebookServerRestartTimer) clearTimeout(notebookServerRestartTimer);
  notebookServerRestartTimer = null;
  homeTunnelClient?.stop(false);
  homeTunnelClient = null;
  homeServerConfig = null;
  const child = notebookServer;
  notebookServer = null;
  serverUrl = "";
  if (child && !child.killed) {
    await new Promise((resolveStop) => {
      const timeout = setTimeout(resolveStop, 2500);
      child.once("exit", () => {
        clearTimeout(timeout);
        resolveStop();
      });
      child.kill();
    });
  }
}

async function activateProfile(profileKey, options = {}) {
  if (activeProfile?.profileKey === profileKey && serverUrl) {
    mainWindow = showOrCreateMainWindow({ mainWindow, serverUrl, createWindow });
    return publicProfile(activeProfile);
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  await stopNotebookServer();
  activeProfile = await profileManager.setActive(profileKey);
  appDataDirectory = activeProfile.dataDir;
  const hasLocalNotebook = Boolean(appDataDirectory && existsSync(join(appDataDirectory, "notebook.json")));
  // New paired accounts start empty and pull their own cloud state.
  await startNotebookServer();
  startSavedHomeTunnel();
  const userData = activeProfileDirectory();
  if (options.backgroundInitialSync === true && hasLocalNotebook) {
    createWindow();
    if (accountWindow && !accountWindow.isDestroyed()) accountWindow.close();
    void (async () => {
      const status = await cloudSync.status(userData).catch(() => ({ connected: false }));
      if (activeProfile?.profileKey !== profileKey) return;
      if (status.connected && !isLocalOnlyMode(userData)) {
        const result = await runCloudSync(userData, { suppressErrors: true });
        if (activeProfile?.profileKey === profileKey) {
          notifyRemoteCloudApplied(result);
          startRemoteCloudWatch(userData);
        }
      }
    })();
    return publicProfile(activeProfile);
  }
  const status = await cloudSync.status(userData).catch(() => ({ connected: false }));
  if (status.connected && !isLocalOnlyMode(userData)) {
    await runCloudSync(userData, { suppressErrors: true });
    startRemoteCloudWatch(userData);
  }
  createWindow();
  if (accountWindow && !accountWindow.isDestroyed()) accountWindow.close();
  return publicProfile(activeProfile);
}

async function leaveActiveProfile({ disconnect = false } = {}) {
  const current = activeProfile;
  // Keep the account window alive before closing the notebook window. This
  // prevents Windows/Electron and automation hosts from treating a deliberate
  // account switch as an application exit.
  createAccountWindow();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  await stopNotebookServer();
  if (disconnect && current?.rootDir) await cloudSync.disconnect(current.rootDir);
  await profileManager.clearActive();
  activeProfile = null;
  appDataDirectory = "";
  return { active: false, disconnected: disconnect };
}

function registerIpcHandlers() {
  ipcMain.handle("mainline-profile:list", () => profilesForRenderer());
  ipcMain.handle("mainline-profile:current", () => publicProfile(activeProfile));
  ipcMain.handle("mainline-profile:activate", (_event, profileKey) => activateProfile(String(profileKey || "")));
  ipcMain.handle("mainline-profile:switch", () => leaveActiveProfile({ disconnect: false }));
  ipcMain.handle("mainline-profile:logout", () => leaveActiveProfile({ disconnect: true }));
  ipcMain.handle("mainline-profile:login-start", async (_event, options) => {
    const previous = pendingDesktopLogin;
    pendingDesktopLogin = null;
    if (previous) await login.cancelLogin(previous).catch(() => {});
    const session = await login.startLogin(options);
    pendingDesktopLogin = session;
    if (session.loginMode === "open_platform") {
      try {
        await login.openWechatPage(session);
      } catch (error) {
        pendingDesktopLogin = null;
        await login.cancelLogin(session).catch(() => {});
        throw error;
      }
      return {sessionId: session.sessionId, expiresAt: session.expiresAt, loginMode: session.loginMode};
    }
    const qrDataUrl = session.qrDataUrl || await getQRCode().toDataURL(session.loginUrl, {
      width: 360,
      margin: 2,
      errorCorrectionLevel: "M",
      color: { dark: "#1f2533", light: "#ffffff" },
    });
    return {
      sessionId: session.sessionId,
      qrDataUrl,
      loginMode: session.loginMode || "mini_program_scanner",
      expiresAt: session.expiresAt,
      deviceName: session.deviceName,
    };
  });
  ipcMain.handle("mainline-profile:login-complete", async (_event, sessionId) => {
    const session = pendingDesktopLogin;
    if (!session || session.sessionId !== String(sessionId || "")) {
      throw new Error("扫码登录会话已失效，请重新生成二维码");
    }
    if (!Number.isFinite(Date.parse(session.expiresAt)) || Date.parse(session.expiresAt) <= Date.now()) { pendingDesktopLogin = null; throw new Error('二维码已过期，请重新生成'); }
    let pairing;
    try {
      pairing = await login.exchangeLogin(session);
    } catch (error) {
      if (error?.code === "LOGIN_WAITING") return { status: "waiting" };
      if (["LOGIN_EXPIRED", "LOGIN_USED", "NOT_FOUND"].includes(error?.code)) pendingDesktopLogin = null;
      throw error;
    }
    if (pendingDesktopLogin !== session || Date.parse(session.expiresAt) <= Date.now() || !_event.valid()) throw new Error('扫码登录会话已失效');
    pendingDesktopLogin = null;
    const profile = await profileManager.registerProfile({
      loginMethods: pairing.loginMethods || ["wechat"],
      userId: pairing.userId,
      workspaceId: pairing.workspaceId,
      deviceId: pairing.deviceId,
      displayName: pairing.displayName || "微信用户",
    });
    await cloudSync.savePairing(profile.rootDir, pairing);
    await activateProfile(profile.profileKey);
    return { status: "connected", profile: publicProfile(profile) };
  });
  ipcMain.handle("mainline-profile:login-cancel", async (_event, sessionId) => {
    const session = pendingDesktopLogin;
    if (!session || session.sessionId !== String(sessionId || "")) return { cancelled: false };
    pendingDesktopLogin = null;
    return login.cancelLogin(session).catch(() => ({ cancelled: false }));
  });
  ipcMain.handle("mainline-profile:create-test", async (_event, suffix) => {
    if (app.isPackaged || process.env.MAINLINE_ALLOW_TEST_PROFILES !== "true") {
      throw new Error("测试账号功能未启用");
    }
    const safe = String(suffix || "A").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "A";
    const profile = await profileManager.registerProfile({
      userId: `local_test_user_${safe}`,
      workspaceId: `local_test_workspace_${safe}`,
      displayName: `本地测试账号 ${safe}`,
    });
    await activateProfile(profile.profileKey);
    return publicProfile(profile);
  });

  ipcMain.handle("mainline-cloud:pair", async (_event, options) => {
    const userData = activeProfileDirectory();
    if (isLocalOnlyMode(userData)) {
      throw new Error("当前已锁定为仅本地模式，请先解除本地模式后再连接云端");
    }
    await cloudSyncPromise?.catch(() => {});
    const pairing = await login.exchangePair(options);
    if (pairing.userId !== activeProfile.userId || pairing.workspaceId !== activeProfile.workspaceId) {
      throw new Error("扫码身份与当前电脑资料不一致，请先切换账号");
    }
    const result = await cloudSync.savePairing(userData, pairing);
    await runCloudSync(userData);
    startRemoteCloudWatch(userData);
    return result;
  });
  ipcMain.handle("mainline-cloud:sync", () => {
    const userData = activeProfileDirectory();
    return isLocalOnlyMode(userData)
      ? { connected: false, disabled: true, localOnly: true }
      : runCloudSync(userData, { afterChange: true });
  });
  ipcMain.handle("mainline-cloud:status", async () => {
    const userData = activeProfileDirectory();
    return isLocalOnlyMode(userData)
      ? { connected: false, disabled: true, localOnly: true }
      : cloudSync.status(userData);
  });
  ipcMain.handle("mainline-cloud:disconnect", async () => {
    const userData = activeProfileDirectory();
    if (isLocalOnlyMode(userData)) return { connected: false, disabled: true, localOnly: true };
    stopRemoteCloudWatch();
    await cloudSyncPromise?.catch(() => {});
    return cloudSync.disconnect(userData);
  });
  ipcMain.handle("mainline-home:status", () => publicHomeServerStatus());
  ipcMain.handle("mainline-home:set-public-url", (_event, publicUrl) => {
    saveHomePublicUrl(publicUrl);
    return publicHomeServerStatus();
  });
  ipcMain.handle("mainline-home:configure-tunnel", (_event, input) => {
    const config = validateHomeTunnelConfig(input, readHomeTunnelConfig() || {});
    saveHomeTunnelConfig(config);
    ensureHomeTunnelClient().start(config);
    return publicHomeServerStatus();
  });
  ipcMain.handle("mainline-home:restart-tunnel", () => {
    startSavedHomeTunnel();
    return publicHomeServerStatus();
  });
  ipcMain.handle("mainline-home:disconnect-tunnel", () => {
    ensureHomeTunnelClient().stop(false);
    return publicHomeServerStatus();
  });
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (activeProfile && serverUrl) {
      mainWindow = showOrCreateMainWindow({ mainWindow, serverUrl, createWindow });
    } else {
      createAccountWindow();
    }
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId(MULTI_USER_APP_ID);
    try {
      registerIpcHandlers();
      const storedProfile = await profileManager.getActive();
      if (storedProfile) await activateProfile(storedProfile.profileKey, { backgroundInitialSync: true });
      else createAccountWindow();
    } catch (error) {
      dialog.showErrorBox(`${MULTI_USER_APP_NAME}无法启动`, error.message || String(error));
      app.quit();
    }
  });

  app.on("activate", () => {
    if (activeProfile && serverUrl) {
      mainWindow = showOrCreateMainWindow({ mainWindow, serverUrl, createWindow });
    } else {
      createAccountWindow();
    }
  });

  app.on("before-quit", () => {
    applicationIsQuitting = true;
    stopRemoteCloudWatch();
    notebookServerRestartEnabled = false;
    if (notebookServerRestartTimer) clearTimeout(notebookServerRestartTimer);
    homeTunnelClient?.stop(false);
    if (notebookServer && !notebookServer.killed) notebookServer.kill();
  });
}
