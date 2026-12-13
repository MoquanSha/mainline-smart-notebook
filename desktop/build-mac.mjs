import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withUpdateLock } from "../frontend/build-lock.mjs";

const here = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(here), "..");
const cliBinary = path.join(root, "mainline-notebook");
const appBundle = path.join(root, "主线笔记.app");

function findExecutable(envVar, candidates, fallback) {
  if (process.env[envVar] && existsSync(process.env[envVar])) return process.env[envVar];
  const found = candidates.find(existsSync);
  return found || fallback;
}

const goBin = findExecutable("MAINLINE_GO_TOOL", [
  path.join(root, ".toolchain", "go", "bin", "go"),
  "/opt/homebrew/bin/go",
  "/usr/local/go/bin/go",
], "go");

const nodeBin = findExecutable("MAINLINE_NODE", [
  path.join(root, ".toolchain", "node", "bin", "node"),
  "/opt/homebrew/bin/node",
  "/usr/local/bin/node",
  process.execPath,
], "node");

async function ensureMacIcon() {
  const icnsPath = path.join(root, "assets", "AppIcon.icns");
  const pngPath = path.join(root, "assets", "mainline-notes.png");
  if (!existsSync(pngPath)) return icnsPath;
  if (existsSync(icnsPath)) {
    const icnsStat = statSync(icnsPath);
    const scriptStat = statSync(here);
    if (icnsStat.mtimeMs >= scriptStat.mtimeMs) return icnsPath;
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "mainline-iconset-"));
  const iconsetDir = path.join(tmpDir, "AppIcon.iconset");
  const masterPng = path.join(tmpDir, "master_1024.png");
  try {
    await mkdir(iconsetDir, { recursive: true });
    // Render source artwork inside Apple's standard 824x824 squircle grid (100px inset on 1024x1024 canvas + subtle drop shadow)
    const swiftCode = `
import AppKit
let srcPath = CommandLine.arguments[1]
let outPath = CommandLine.arguments[2]
guard let srcImg = NSImage(contentsOfFile: srcPath) else { exit(1) }
let rep = NSBitmapImageRep(
  bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 1024,
  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
  colorSpaceName: .calibratedRGB, bytesPerRow: 0, bitsPerPixel: 0
)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
let bodyRect = NSRect(x: 100, y: 100, width: 824, height: 824)
let path = NSBezierPath(roundedRect: bodyRect, xRadius: 185.4, yRadius: 185.4)
NSGraphicsContext.saveGraphicsState()
let shadow = NSShadow()
shadow.shadowOffset = NSSize(width: 0, height: -10)
shadow.shadowBlurRadius = 22
shadow.shadowColor = NSColor(calibratedWhite: 0.0, alpha: 0.22)
shadow.set()
NSColor.white.setFill()
path.fill()
NSGraphicsContext.restoreGraphicsState()
path.addClip()
NSColor.white.setFill()
path.fill()
let insetRect = bodyRect.insetBy(dx: 28, dy: 28)
srcImg.draw(in: insetRect, from: .zero, operation: .sourceOver, fraction: 1.0)
NSGraphicsContext.restoreGraphicsState()
let pngData = rep.representation(using: .png, properties: [:])!
try! pngData.write(to: URL(fileURLWithPath: outPath))
`;
    execFileSync("/usr/bin/swift", ["-e", swiftCode, pngPath, masterPng], { stdio: "inherit" });
    const sizes = [16, 32, 128, 256, 512];
    for (const s of sizes) {
      execFileSync("/usr/bin/sips", ["-z", String(s), String(s), masterPng, "--out", path.join(iconsetDir, `icon_${s}x${s}.png`)], { stdio: "ignore" });
      execFileSync("/usr/bin/sips", ["-z", String(s * 2), String(s * 2), masterPng, "--out", path.join(iconsetDir, `icon_${s}x${s}@2x.png`)], { stdio: "ignore" });
    }
    execFileSync("/usr/bin/iconutil", ["-c", "icns", iconsetDir, "-o", icnsPath], { stdio: "inherit" });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
  return icnsPath;
}

function infoPlistXml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>主线笔记</string>
  <key>CFBundleExecutable</key>
  <string>mainline-notebook</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.shamoquan.mainline-smart-notebook.go</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>主线笔记</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.1.61</string>
  <key>CFBundleVersion</key>
  <string>1.1.61</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
    <key>NSExceptionDomains</key>
    <dict>
      <key>localhost</key>
      <dict>
        <key>NSIncludesSubdomains</key>
        <true/>
        <key>NSExceptionAllowsInsecureHTTPLoads</key>
        <true/>
      </dict>
    </dict>
  </dict>
</dict>
</plist>
`;
}

export async function buildMacDesktop({ rebuildFrontend = false } = {}) {
  if (rebuildFrontend) {
    const { buildFrontend } = await import("../frontend/build.mjs");
    await buildFrontend();
  }

  const stagingBin = cliBinary + ".updating";
  const stagingApp = appBundle + ".updating";
  try {
    console.log("正在编译 macOS 原生 Go + WKWebView 宿主二进制...");
    execFileSync(
      goBin,
      ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", stagingBin, "."],
      {
        cwd: root,
        stdio: "inherit",
        env: {
          ...process.env,
          GOOS: "darwin",
          GOARCH: process.arch === "x64" ? "amd64" : "arm64",
          CGO_ENABLED: "1",
        },
      },
    );
    await chmod(stagingBin, 0o755);
    await rename(stagingBin, cliBinary);

    const icnsPath = await ensureMacIcon();

    await rm(stagingApp, { recursive: true, force: true });
    const contentsDir = path.join(stagingApp, "Contents");
    const macosDir = path.join(contentsDir, "MacOS");
    const resourcesDir = path.join(contentsDir, "Resources");
    const bundledNodeDir = path.join(resourcesDir, "node", "bin");
    await mkdir(macosDir, { recursive: true });
    await mkdir(bundledNodeDir, { recursive: true });

    await writeFile(path.join(contentsDir, "Info.plist"), infoPlistXml(), "utf8");

    // Use APFS Copy-on-Write (-c) so packaging takes ~50ms and zero extra disk blocks on the same APFS volume.
    execFileSync("/bin/cp", ["-c", cliBinary, path.join(macosDir, "mainline-notebook")]);
    if (existsSync(icnsPath)) {
      execFileSync("/bin/cp", ["-c", icnsPath, path.join(resourcesDir, "AppIcon.icns")]);
    }
    execFileSync("/bin/cp", ["-Rc", path.join(root, "desktop"), path.join(resourcesDir, "desktop")]);
    execFileSync("/bin/cp", ["-Rc", path.join(root, "runtime"), path.join(resourcesDir, "runtime")]);
    const localConfig = path.join(root, "mainline.local.json");
    if (existsSync(localConfig)) {
      execFileSync("/bin/cp", ["-c", localConfig, path.join(resourcesDir, "mainline.local.json")]);
    }
    const bundledRuntimeNodeModules = path.join(resourcesDir, "runtime", "node_modules");
    for (const pkg of ["@phosphor-icons", "react", "react-dom", "@fontsource-variable", "scheduler", "csstype"]) {
      await rm(path.join(bundledRuntimeNodeModules, pkg), { recursive: true, force: true });
    }
    const bundledDistAssets = path.join(resourcesDir, "runtime", "app", "dist", "assets");
    if (existsSync(bundledDistAssets)) {
      for (const entry of await readdir(bundledDistAssets, { withFileTypes: true })) {
        if (entry.isFile() && /^index-.*\.js$/.test(entry.name)) {
          await rm(path.join(bundledDistAssets, entry.name), { force: true });
        }
      }
    }
    execFileSync("/bin/cp", ["-c", nodeBin, path.join(bundledNodeDir, "node")]);
    await chmod(path.join(bundledNodeDir, "node"), 0o755);

    // Ad-hoc sign inner binaries and outer bundle for Apple Silicon Gatekeeper compatibility.
    execFileSync("/usr/bin/codesign", ["--force", "-s", "-", path.join(bundledNodeDir, "node")], { stdio: "ignore" });
    execFileSync("/usr/bin/codesign", ["--force", "-s", "-", path.join(macosDir, "mainline-notebook")], { stdio: "ignore" });
    execFileSync("/usr/bin/codesign", ["--force", "-s", "-", stagingApp], { stdio: "ignore" });

    await rm(appBundle, { recursive: true, force: true });
    await rename(stagingApp, appBundle);
    console.log("macOS 版已就绪 · " + appBundle);
  } finally {
    await rm(stagingBin, { force: true });
    await rm(stagingApp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === here) {
  const rebuildFrontend = process.argv.includes("--with-frontend");
  try {
    await withUpdateLock(() => buildMacDesktop({ rebuildFrontend }));
  } catch (error) {
    console.error(error.message || error);
    process.exitCode = 1;
  }
}
