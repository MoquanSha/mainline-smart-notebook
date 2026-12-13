# CloudBase 自托管多端同步配置指南

主线笔记默认作为纯本地桌面/手机笔记本运行，无需配置任何云服务。只有当你需要「电脑端扫码登录 + 手机端跨设备云同步 / 语音转写上传」时，才需要按本指南接入自己的腾讯云开发（CloudBase）环境。

> 请始终使用你自己的 CloudBase 环境与微信 AppID，仓库源码不包含任何共享生产环境凭据。

---

## 快速配置速查

```bash
# 1. 复制本地私有配置模板（mainline.local.json 已被 .gitignore 自动忽略，不会提交到 Git）
cp mainline.local.example.json mainline.local.json

# 2. 编辑 mainline.local.json 填入你自己的 CloudBase 环境域名、存储桶与微信 AppID 后重新打包
./更新Mac版.command
bash android/build-mac.sh

# 3. 安装 CloudBase CLI 并部署安卓端微信登录辅助云函数（可选）
npm install -g @cloudbase/cli
tcb login
cd android
tcb fn deploy androidWechatCode --env-id YOUR_CLOUDBASE_ENV_ID --yes
```

---

## 1.1 填写本地环境覆盖文件 `mainline.local.json`

桌面打包脚本（`desktop/build-mac.mjs`）、扫码登录模块（`desktop/qr-login.cjs`）以及安卓构建脚本（`android/build-mac.sh`、`android/bundle.mjs`）均会自动读取仓库根目录下的 `mainline.local.json`，在构建产物中注入你的云端入口，同时保持 Git 跟踪源码干净无敏。

字段说明如下：

| 字段名 | 示例格式 | 用途 |
| :--- | :--- | :--- |
| `cloudEnvId` | `your-env-id` | CloudBase 环境 ID |
| `cloudDomain` | `your-env-id-1250000000.ap-shanghai.app.tcloudbase.com` | 静态托管 / HTTP 访问服务域名（不含 `https://`） |
| `cloudGatewayHost` | `your-env-id.api.tcloudbasegateway.com` | CloudBase Web SDK 网关域名 |
| `cosBucketHost` | `6d61-your-env-id-1250000000.cos.ap-shanghai.myqcloud.com` | 语音临时分块直传对象存储桶域名 |
| `wechatMiniAppId` | `wx0000000000000000` | 微信扫码辅助登录使用的小程序 AppID（可选） |
| `androidKeystore` | `.toolchain/my-release.keystore` | 自定义安卓签名证书路径（留空则使用默认调试证书） |

除 `mainline.local.json` 外，桌面端在运行期也支持直接通过环境变量 `MAINLINE_SYNC_ENDPOINT=https://你的域名/desktop-sync` 指定同步地址。

## 1.2 部署云函数与配置环境变量

如果需要在安卓云端视图中使用官方小程序码扫码登录，可在 `android/` 目录下将 `android/cloudbaserc.json` 中的 `envId` 替换为你的环境 ID（或直接通过 `--env-id` 传参），部署 `androidWechatCode` HTTP 云函数，并在 CloudBase 控制台为该函数配置以下环境变量：

- `MAINLINE_WEB_ORIGIN`：`https://你的静态托管或网关域名`
- `MAINLINE_MINI_APP_ID`：你的微信小程序 AppID
- `MAINLINE_MINI_APP_SECRET`：对应的小程序 AppSecret（仅存放在云函数服务端环境变量中，切勿写入客户端源码或 APK）
- `MAINLINE_MINI_VERSION`：`release` 或 `trial`

## 1.3 验收检查

1. 在电脑端启动主线笔记，发起扫码登录并确认能生成指向你自己 CloudBase 环境的会话二维码；
2. 登录成功后新增一条「今日待办」、一条「灵光一现」和一条「今日小记」，断网编辑后再恢复网络，确认离线队列自动重放且云端数据库仅写入你自己的环境；
3. 运行 `npm run test:js` 与 `go test -v .`，确认本地多账号隔离、断网重连与协议校验测试全部通过。
