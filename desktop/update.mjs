import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { link, lstat, readFile, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withUpdateLock } from "../frontend/build-lock.mjs";

const here = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(here), "..");
const program = path.join(root, "主线笔记-Go.exe");
const previousName = path.join(root, "主线笔记-Go-彩色分栏.exe");
const go = process.env.MAINLINE_GO_TOOL
  || [path.join(root, ".toolchain", "go", "bin", "go.exe")].find(existsSync)
  || "go";

async function existing(file) {
  try { return await lstat(file, { bigint: true }); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

function checkClosed() {
  const query = "$names = [IO.Path]::GetFileNameWithoutExtension($env:MAINLINE_UPDATE_TARGET), [IO.Path]::GetFileNameWithoutExtension($env:MAINLINE_UPDATE_ALIAS); if (Get-Process -Name $names -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:MAINLINE_UPDATE_TARGET -or $_.Path -eq $env:MAINLINE_UPDATE_ALIAS }) { exit 32 }; exit 0";
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], {
      windowsHide: true, env: { ...process.env, MAINLINE_UPDATE_TARGET: program, MAINLINE_UPDATE_ALIAS: previousName }
    });
  } catch (error) {
    if (error.status === 32) throw new Error("请先正常退出主线笔记 Go 版，再运行更新。");
    throw error;
  }
}

async function updateDesktop() {
  checkClosed();
  const staging = program + ".updating";
  const aliasStaging = previousName + ".linking";
  try {
    execFileSync(go, ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -H=windowsgui", "-o", staging, "."], {
      cwd: root, stdio: "inherit", windowsHide: true, env: { ...process.env, GOOS: "windows", GOARCH: "amd64", CGO_ENABLED: "0" }
    });
    const installed = await existing(program);
    const oldAlias = await existing(previousName);
    const changed = !installed || !(await readFile(staging)).equals(await readFile(program));
    const sameFile = installed && oldAlias && installed.dev === oldAlias.dev && installed.ino === oldAlias.ino;
    const relink = oldAlias && (changed || !sameFile);
    if (relink) {
      await rm(aliasStaging, { force: true });
      await link(changed ? staging : program, aliasStaging);
    }
    checkClosed();
    const { buildFrontend } = await import("../frontend/build.mjs");
    await buildFrontend();
    // Each rename is on the install volume. A failed build leaves the existing exe in place.
    if (changed) await rename(staging, program);
    if (relink) await rename(aliasStaging, previousName);
    // Older Windows builds left ReplaceFile backups next to the running executable.
    for (const file of await readdir(root, { withFileTypes: true })) {
      if (!file.isFile() || !/^主线笔记-Go(?:-彩色分栏)?\.exe~RF[a-f0-9]+\.TMP$/i.test(file.name)) continue;
      const candidate = path.join(root, file.name);
      const info = execFileSync(go, ["version", "-m", candidate], { encoding: "utf8", windowsHide: true });
      if (/^\s*path\s+mainline-notebook\s*$/m.test(info)) await rm(candidate);
    }
    console.log("Go 版已就绪 · " + program);
  } finally {
    await rm(staging, { force: true });
    await rm(aliasStaging, { force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === here) {
  try { await withUpdateLock(updateDesktop); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
