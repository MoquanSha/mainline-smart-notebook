// Build the recovered 1.1.61 React entry against the desktop project's pinned dependencies.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withUpdateLock } from "./build-lock.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const runtimeRequire = createRequire(path.resolve(root, "../runtime/node_modules/react/package.json"));
const viteBase = [
  path.resolve(root, "../.toolchain/frontend-deps/package.json"),
  path.resolve(root, "../package.json"),
].find(existsSync) || path.resolve(root, "../runtime/app/package.json");
const viteRequire = createRequire(viteBase);
const { build } = await import(pathToFileURL(viteRequire.resolve("vite")));
const dist = path.resolve(root, "../runtime/app/dist");
export async function buildFrontend() {
  const result = await build({
    root, configFile: false, publicDir: false,
    resolve: { alias: ["react-dom", "react", "@phosphor-icons/react"].map(name => ({
      find: name, replacement: path.dirname(runtimeRequire.resolve(name + "/package.json")),
    })) },
    oxc: { jsx: { runtime: "automatic" } },
    build: { outDir: dist, emptyOutDir: false, rolldownOptions: {
      input: path.join(root, "main.tsx"), output: { entryFileNames: "assets/todo-board-[hash].js", assetFileNames: "assets/todo-board-[hash][extname]" },
    } },
  });
  const entry = result.output.find(file => file.type === "chunk" && file.isEntry);
  const css = result.output.find(file => file.fileName.endsWith(".css"));
  const icon = result.output.find(file => file.fileName.endsWith(".ico"));
  const original = await readFile(path.resolve(root, "../baseline/1.1.61/dist/index.html"), "utf8");
  const html = original
    .replace(/src="\/assets\/index-[^"]+\.js"/, 'src="/' + entry.fileName + '"')
    .replace("</head>", '<link rel="icon" href="/' + icon.fileName + '">\n    <link rel="stylesheet" href="/' + css.fileName + '">\n  </head>');
  for (const name of ["index.html", "todo-board.html"]) {
    const dest = path.join(dist, name);
    const previous = await readFile(dest, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; });
    if (previous === html) continue;
    const temporary = dest + ".updating";
    try {
      await writeFile(temporary, html, "utf8");
      await rename(temporary, dest);
    } finally { await rm(temporary, { force: true }); }
  }
  // Both launchers now point at the new bundle. Only prune this build's generated assets.
  const current = new Set(result.output.map(file => file.fileName));
  const assets = path.join(dist, "assets");
  for (const file of await readdir(assets, { withFileTypes: true })) {
    if (file.isFile() && /^todo-board-[\w-]+\.(js|css|ico)$/.test(file.name) && !current.has("assets/" + file.name)) {
      await rm(path.join(assets, file.name));
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await withUpdateLock(buildFrontend);
}
