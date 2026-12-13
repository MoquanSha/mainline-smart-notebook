const {execFile, spawn} = require("node:child_process");
const {existsSync, readFileSync} = require("node:fs");
const path = require("node:path");

const SYNC_PLACEHOLDER = "https://YOUR_CLOUDBASE_DOMAIN/desktop-sync";

function loadLocalSyncEndpoint() {
  if (process.env.MAINLINE_SYNC_ENDPOINT && process.env.MAINLINE_SYNC_ENDPOINT.trim()) {
    return process.env.MAINLINE_SYNC_ENDPOINT.trim();
  }
  const candidates = [
    process.env.MAINLINE_LOCAL_CONFIG,
    path.resolve(__dirname, "..", "mainline.local.json"),
  ].filter(Boolean);
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const cfg = JSON.parse(readFileSync(file, "utf8"));
      if (typeof cfg.syncEndpoint === "string" && cfg.syncEndpoint.trim()) return cfg.syncEndpoint.trim();
      if (typeof cfg.cloudDomain === "string" && cfg.cloudDomain.trim() && cfg.cloudDomain !== "YOUR_CLOUDBASE_DOMAIN") {
        return `https://${cfg.cloudDomain.trim()}/desktop-sync`;
      }
    } catch {}
  }
  return SYNC_PLACEHOLDER;
}

async function openWechatPage(session) {
  const url = new URL(session.loginUrl);
  if (url.origin !== "https://open.weixin.qq.com" || url.pathname !== "/connect/qrconnect" ||
      url.username || url.password || url.searchParams.get("scope") !== "snsapi_login" ||
      url.searchParams.get("response_type") !== "code" || !url.searchParams.get("appid") ||
      !url.searchParams.get("state")?.startsWith(session.sessionId + ".")) {
    throw new Error("微信登录地址无效，请重新生成。");
  }
  if (process.platform === "darwin") {
    const macApp = ["/Applications/Google Chrome.app", "/Applications/Microsoft Edge.app"].find(existsSync);
    const openArgs = macApp ? ["-a", macApp, url.href] : [url.href];
    await new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/open", openArgs, {stdio:"ignore", detached:true});
      child.once("error", reject);
      child.once("spawn", () => { child.unref(); resolve(); });
    });
    return;
  }
  const dirs = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
  const browser = ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"]
    .flatMap(name => dirs.map(dir => path.join(dir, name))).find(existsSync);
  if (!browser) throw new Error("未找到 Chrome 或 Edge，无法打开微信授权页。");
  await new Promise((resolve, reject) => {
    const child = spawn(browser, [url.href], {stdio:"ignore", detached:true});
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}
function request(operation,input) {
  return new Promise((resolve,reject)=>{
    const child=execFile(process.env.MAINLINE_HOST,["qr",operation],{windowsHide:true,encoding:"utf8",maxBuffer:4*1024*1024},(err,stdout)=>{
      if(err)return reject(new Error("登录服务未完成操作"));
      try {
        const result=JSON.parse(stdout);
        if(result.error) throw Object.assign(new Error(result.error),{code:result.code});
        resolve(result.value);
      } catch(error){reject(error)}
    });
    child.stdin.end(JSON.stringify(input));
  });
}
const syncEndpoint = loadLocalSyncEndpoint();
const appEndpoint = new URL("/mainline-test/api/desktop-login", syncEndpoint).href;
function resolveEndpoint(raw) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || trimmed === SYNC_PLACEHOLDER) {
    if (syncEndpoint === SYNC_PLACEHOLDER) {
      throw new Error("请先在 mainline.local.json 或环境变量 MAINLINE_SYNC_ENDPOINT 中配置你自己的 CloudBase 同步地址。");
    }
    return syncEndpoint;
  }
  return trimmed;
}
async function startLogin(input) {
  const endpoint = resolveEndpoint(input.endpoint);
  const normalized = {...input, endpoint};
  if(normalized.mode!=="notebook_app") return request("begin",normalized);
  if(endpoint!==syncEndpoint) throw new Error("当前同步地址没有配置 App 扫码登录。");
  return request("begin",{...normalized,endpoint:appEndpoint});
}
async function exchangeLogin(input) {
  const pairing=await request("exchange",input);
  if(input.endpoint===appEndpoint) pairing.endpoint=syncEndpoint;
  return pairing;
}
module.exports={openWechatPage,startLogin,exchangeLogin,exchangePair:input=>request("pair",input),cancelLogin:input=>request("cancel",input)};

