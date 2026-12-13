import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { copyFile, readFile, writeFile, mkdir } from "node:fs/promises";
import { voiceUploadOrigin as defaultVoiceOrigin } from "./voice-target.mjs";

const android = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(android);
const out = process.argv[2];
if (!out) throw new Error("Pass output asset directory");

function loadLocalCloudConfig() {
  const cfgPath = process.env.MAINLINE_LOCAL_CONFIG || path.join(root, "mainline.local.json");
  let local = {};
  if (existsSync(cfgPath)) {
    try { local = JSON.parse(readFileSync(cfgPath, "utf8")); } catch {}
  }
  const cloudDomain = process.env.MAINLINE_CLOUD_DOMAIN || local.cloudDomain || "YOUR_CLOUDBASE_DOMAIN";
  const cloudEnvId = process.env.MAINLINE_CLOUD_ENV_ID || local.cloudEnvId || "YOUR_CLOUDBASE_ENV_ID";
  const cloudGatewayHost = process.env.MAINLINE_CLOUD_GATEWAY_HOST || local.cloudGatewayHost || `${cloudEnvId}.api.tcloudbasegateway.com`;
  const cosBucketHost = process.env.MAINLINE_COS_BUCKET_HOST || local.cosBucketHost || "YOUR_CLOUDBASE_COS_BUCKET_HOST";
  return { cloudDomain, cloudGatewayHost, cosBucketHost };
}

const localCloud = loadLocalCloudConfig();
const voiceUploadOrigin = localCloud.cosBucketHost !== "YOUR_CLOUDBASE_COS_BUCKET_HOST"
  ? `https://${localCloud.cosBucketHost}`
  : defaultVoiceOrigin;

const cloudReplacePlugin = {
  name: "mainline-local-cloud-config",
  transform(code, id) {
    if (!/\.(?:[cm]?[jt]sx?)$/.test(id)) return null;
    if (!code.includes("YOUR_CLOUDBASE_")) return null;
    return code
      .replaceAll("YOUR_CLOUDBASE_DOMAIN", localCloud.cloudDomain)
      .replaceAll("YOUR_CLOUDBASE_COS_BUCKET_HOST", localCloud.cosBucketHost);
  },
};

const vitePkgPath = [
  path.join(root, ".toolchain/frontend-deps/package.json"),
  path.join(root, "package.json"),
  path.join(root, "runtime/app/package.json"),
].find(existsSync);
if (!vitePkgPath) throw new Error("Unable to locate Vite package.json");
const viteRequire = createRequire(vitePkgPath);
const { build } = await import(pathToFileURL(viteRequire.resolve("vite")));

const runtimeRequire = createRequire(path.join(root, "runtime/node_modules/react/package.json"));
const dist = path.join(root, "runtime/app/dist");

const resolveRuntimePkg = (pkgName) => {
  const candidates = [
    path.join(root, "runtime/node_modules", pkgName),
    path.join(android, "node_modules", pkgName),
  ];
  const direct = candidates.find(existsSync);
  if (direct) return direct;
  return path.dirname(runtimeRequire.resolve(pkgName + "/package.json"));
};

const result = await build({
  root: android,
  configFile: false,
  publicDir: false,
  resolve: {
    alias: ["react", "react-dom", "@phosphor-icons/react"].map(find => ({
      find,
      replacement: resolveRuntimePkg(find),
    })),
  },
  plugins: [
    cloudReplacePlugin,
    {
      name: "android-image-storage",
      enforce: "pre",
      resolveId(id, source) {
        if (id === "./api" && source?.replaceAll("\\", "/").endsWith("/frontend/App.tsx")) {
          return path.join(android, "api.ts");
        }
      },
    },
  ],
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    target: "es2020",
    outDir: out,
    emptyOutDir: false,
    rolldownOptions: { input: path.join(android, "mobile.tsx") },
  },
});

const entry = result.output.find(file => file.isEntry);
const localCssTags = result.output
  .filter(file => file.fileName.endsWith(".css"))
  .map(file => `<link rel="stylesheet" href="/${file.fileName}">`)
  .join("");
const base = (await readFile(path.join(dist, "index.html"), "utf8")).match(/href="(\/assets\/index-[^"]+\.css)"/)[1].slice(1);
await mkdir(path.join(out, "assets"), { recursive: true });
await copyFile(path.join(dist, base), path.join(out, base));
const styles = await readFile(path.join(dist, base), "utf8");
for (const match of styles.matchAll(/url\((?:["']?)(?:\/assets\/|\.\/)?([^/"')]+\.woff2)/g)) {
  const fontSrc = path.join(dist, "assets", match[1]);
  if (existsSync(fontSrc)) {
    await copyFile(fontSrc, path.join(out, "assets", match[1]));
  }
}
await writeFile(
  path.join(out, "index.html"),
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'"><title>主线笔记 · 本机模式</title><link rel="stylesheet" href="/${base}">${localCssTags}<script src="/wasm_exec.js"></script><script type="module" src="/${entry.fileName}"></script></head><body><div id="root">正在打开本机笔记…</div></body></html>`,
  "utf8",
);

const vendorCloud = path.join(android, "vendor-cloud");
const externalCloudSource = process.env.MAINLINE_WEB_SOURCE
  ? path.resolve(process.env.MAINLINE_WEB_SOURCE)
  : null;
const useVendorCloud = existsSync(path.join(vendorCloud, "desktop/src/web-todo-board.jsx")) && !externalCloudSource;
const uiRoot = useVendorCloud
  ? path.join(vendorCloud, "desktop/src")
  : path.join(externalCloudSource, "personal-task-workbench-4320-wechat-login-test/src");
const sharedRoot = useVendorCloud
  ? path.join(vendorCloud, "desktop/shared")
  : path.join(externalCloudSource, "personal-task-workbench-4320-wechat-login-test/shared");
const cloudRoot = useVendorCloud
  ? path.join(vendorCloud, "web")
  : path.join(externalCloudSource, "web");

const cloudOut = path.join(out, "cloud");
const prefix = "/android-notebook/";
const cloudResult = await build({
  root: android,
  configFile: false,
  publicDir: false,
  base: prefix,
  plugins: [cloudReplacePlugin],
  resolve: {
    alias: [
      { find: "@notebook-ui", replacement: uiRoot },
      { find: "@notebook-shared", replacement: sharedRoot },
      { find: "@notebook-cloud", replacement: cloudRoot },
      ...["react", "react-dom", "@phosphor-icons/react", "qrcode", "@cloudbase/js-sdk"].map(find => ({
        find,
        replacement: resolveRuntimePkg(find),
      })),
    ],
  },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    target: "es2020",
    outDir: cloudOut,
    emptyOutDir: false,
    rolldownOptions: { input: path.join(android, "cloud-notebook.jsx") },
  },
});

const cloudEntry = cloudResult.output.find(file => file.isEntry);
const cloudCss = cloudResult.output
  .filter(file => file.fileName.endsWith(".css"))
  .map(file => `<link rel="stylesheet" href="${prefix}${file.fileName}">`)
  .join("");
await copyFile(process.argv[3] || path.join(root, "assets/mainline-notes.png"), path.join(cloudOut, "icon.png"));
await writeFile(
  path.join(cloudOut, "index.html"),
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' https://${localCloud.cloudGatewayHost} ${voiceUploadOrigin}; object-src 'none'; frame-src 'none'; base-uri 'none'"><title>主线笔记</title>${cloudCss}<script type="module" src="${prefix}${cloudEntry.fileName}"></script></head><body><div id="root">正在打开笔记…</div></body></html>`,
  "utf8",
);
