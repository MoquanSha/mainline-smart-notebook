import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const android = path.dirname(fileURLToPath(import.meta.url));
const source = process.argv[2];
const out = process.argv[3] || path.join(android, "HBuilder预览");
if (!source) throw Error("Pass the APK cloud asset directory");

const template = await fs.readFile(path.join(source, "index.html"), "utf8");
const entry = template.match(/src="\/android-notebook\/([^"]+\.js)"/)[1];
const cssMatches = [...template.matchAll(/href="\/android-notebook\/([^"]+\.css)"/g)].map(m => m[1]);
const [script, stylesList, demo] = await Promise.all([
  fs.readFile(path.join(source, entry), "utf8"),
  Promise.all(cssMatches.map(file => fs.readFile(path.join(source, file), "utf8"))),
  fs.readFile(path.join(android, "preview-fixture.js"), "utf8"),
]);
const styles = stylesList.join("\n");
await fs.mkdir(out, { recursive: true });
await fs.copyFile(path.join(source, "icon.png"), path.join(out, "icon.png"));
const esc = text => text.replace(/<\/script/gi, "<\\/script");
await fs.writeFile(
  path.join(out, "index.html"),
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'"><title>主线笔记 · 安卓预览</title><style>${styles}</style></head><body><div id="root">正在打开示例笔记…</div><script>${esc(demo)}</script><script type="module">${esc(script)}</script></body></html>`,
  "utf8",
);
console.log(path.join(out, "index.html"));
