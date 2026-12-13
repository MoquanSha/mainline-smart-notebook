# 主线笔记 · 本地优先的低内存跨平台智能工作笔记本

主线笔记（Mainline Smart Notebook）是一款围绕「今日待办、灵光一现、今日小记、长期主线」设计的本地优先工作笔记本。新版已从早期 Electron 架构全面重构为 **Go 原生宿主 + 系统原生 WebView（macOS `WKWebView` / Windows `WebView2`）+ Android（原生壳 + `Go-WASM` 离线引擎）**，在保持完整多账号隔离与离线增量同步的同时，将桌面端常驻物理内存收敛至数十 MB 级别。

所有笔记数据、附件缓存与同步队列默认保存在本机用户目录，无需联网即可完整使用；需要多端同步时，可接入你自己部署的腾讯云开发（CloudBase）环境。

---

## 快速构建与验证速查

```bash
# 1. 安装运行时与前端打包依赖（Node.js 22.13+，Go 1.24+）
npm install
npm run setup

# 2. 重新编译前端静态资源（修改 frontend/ 后执行）
npm run build:frontend

# 3. 打包 macOS 原生应用（生成 ./主线笔记.app，自动完成本地签名）
./更新Mac版.command

# 4. 运行 Go 核心单元测试与全链路集成测试
go test -v .
npm run test:js
```

Windows PowerShell 构建入口：

```powershell
npm install
npm run setup
.\更新Go版.ps1
```

---

## 核心特性

- **四位一体的日常工作流闭环**
  - **今日待办**：支持自定义彩色分栏、基于历史习惯与语义规则的自动分栏归类、置顶与拖拽排序、多动作待办一键拆分、跨日顺延及下一步行动智能推荐。
  - **灵光一现**：随时记录碎片想法、清单与图文附件，支持卡片批注补充、收藏置顶、隐藏归档与回收站 15 天防误删恢复。
  - **今日小记**：按时间线汇总当日进展、手记输入与阶段成果，支持移动端语音片段分块上传转写与 AI 每日自动归纳。
  - **长期主线与 Codex 联动**：可关联长期目标轨道（Tracks），按每日可用时长生成待确认计划；支持可选扫描本地 Codex 会话记录提取待办提案，内置敏感凭据自动脱敏。
- **跨平台原生低内存架构**
  - **macOS 原生版（`darwin/arm64` & `amd64`）**：使用 Objective-C 桥接系统共享 `WKWebView`，内置标准 macOS 菜单栏快捷键（`Cmd+Z/X/C/V/A`、`Cmd+R`、`Cmd+M/H`、`Cmd+Q/W`）与原生 `NSOpenPanel` 文件选择面板；窗口最小化或隐藏时主动清理 `NSURLCache` 并触发 `debug.FreeOSMemory()` 归还物理内存（Go 宿主实测物理内存约 38 MB，后台协同进程约 29 MB）。
  - **Windows 原生版（`windows/amd64`）**：基于 `WebView2` 构建无 Chromium 冗余体积的原生桌面端，通过 Windows Job Object 绑定后台子进程生命周期，关闭窗口零残留。
  - **Android 原生 + 离线双模版**：同一套 Go 核心业务与分栏引擎直接交叉编译为 `engine.wasm`，在手机端无网络时即可流畅运行「本机笔记」；登录自托管云端后无缝切换多端同步视图。
- **多账号硬隔离与系统级凭据加密**
  - 每个账号拥有完全独立的本地工作区目录、附件存储与离线同步队列，切换账号时严格校验会话租约（Lease Token）与代数（Generation），杜绝跨账号串写。
  - 同步令牌与模型 API Key 绝不明文落盘：macOS 使用系统登录钥匙串（Keychain）配合 AES-256-GCM 认证加密；Windows 使用系统 DPAPI 保护。

---

## 架构概览

```text
mainline-smart-notebook/
├── main_darwin.go / webview_darwin.*   # macOS 原生宿主入口、Cocoa 菜单栏与 WKWebView 桥接
├── main_windows.go                     # Windows WebView2 原生宿主与 Job Object 进程管理
├── storage_darwin.go / storage_windows.go # 系统钥匙串 (Keychain / DPAPI) 凭据保护与文件锁
├── note_*.go / todo_columns.go         # 待办分栏、小记、主线规划、AI 归纳与提案核心引擎
├── sync_*.go / login.go / profiles.go  # 离线增量同步状态机、冲突校验、扫码配对与多账号隔离
├── mobile_js.go                        # Android 本机模式 Go -> WebAssembly 导出桥接
├── frontend/                           # React 19 + TypeScript 桌面与移动端共享视图组件
├── desktop/                            # 桌面进程协同脚本与 macOS/Windows 打包工具
├── runtime/                            # 本地服务运行时、AI 提示词 Schema 与初始化种子模板
├── android/                            # Android 原生 WebView 宿主、语音分块上传与 APK 构建脚本
├── tests/                              # 1.1.61 行为对等回归、离线重放与多账号切换集成测试
└── mainline.local.example.json         # 自托管 CloudBase 与微信登录本地覆盖配置模板
```

---

## 各平台构建指南

### 1.1 macOS 桌面端

需安装 Xcode Command Line Tools（提供 `clang`、`swift`、`sips`、`iconutil`、`codesign`）、Go 1.24+ 与 Node.js 22.13+。

```bash
# 仅重编 Go 原生宿主并快速重打包 主线笔记.app（APFS 写时复制，耗时约数秒）
./更新Mac版.command

# 连同 frontend/ 前端资源一并重新编译打包
./更新Mac版.command --with-frontend
```

生成的 `主线笔记.app` 位于仓库根目录，可直接双击运行或拖入 `/Applications`。

### 1.2 Windows 桌面端

需安装 Windows 10/11（自带 Edge WebView2 Runtime）、Go 1.24+ 与 Node.js 22.13+。

```powershell
.\更新Go版.ps1
```

脚本会检查正在运行的实例，完成无控制台窗口（`windowsgui`）编译、前端构建与原子替换，在根目录生成 `主线笔记-Go.exe`。

### 1.3 Android 移动端

需准备 JDK 17+、Android SDK（`platforms/android-34` 与 `build-tools/35.0.0+`）、Go 1.24+ 与 Node.js 22.13+。

```bash
# macOS / Linux 下编译 Go-WASM 引擎、前端包与 Java 壳并签名输出 APK
JAVA_HOME=/path/to/jdk ANDROID_HOME=/path/to/android-sdk bash android/build-mac.sh
```

Windows 下可使用 `powershell -ExecutionPolicy Bypass -File .\android\build.ps1`。默认使用 `~/.android/debug.keystore` 或自动生成本地开发签名证书。

---

## 本地数据与自托管云同步

### 本地存储位置

运行期产生的个人笔记与登录态均存储在操作系统用户目录，与源码仓库完全分离：

| 平台 | 本地数据目录 | 凭据安全存储 |
| :--- | :--- | :--- |
| macOS | `~/Library/Application Support/mainline-smart-notebook-go` | macOS 登录钥匙串 + AES-256-GCM |
| Windows | `%APPDATA%\mainline-smart-notebook-go` | Windows DPAPI |
| Android | 应用私有沙盒存储（`IndexedDB` / 内部目录） | Android 系统应用沙盒隔离 |

可通过环境变量 `MAINLINE_GO_DATA` 指定自定义的独立桌面数据目录。

### 自托管多端同步（可选）

开源仓库已移除维护者个人的生产环境域名与 AppID。若只需本机使用，直接编译打开即可；若需启用桌面与手机跨端云同步，请复制 `mainline.local.example.json` 为 `mainline.local.json`（已被 `.gitignore` 忽略），并按 [CLOUD_BASE_SETUP.md](./CLOUD_BASE_SETUP.md) 部署你自己的腾讯云开发环境。

---

## License

[MIT](./LICENSE) © 2026 MoquanSha
