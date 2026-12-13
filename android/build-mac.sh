#!/usr/bin/env bash
set -euo pipefail

ANDROID_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$ANDROID_DIR/.." && pwd)"
TC="$PROJECT_DIR/.toolchain"

NODE="${NODE:-$TC/node/bin/node}"
if [ ! -x "$NODE" ]; then NODE="$(command -v node)"; fi
GO="${GO:-$TC/go/bin/go}"
if [ ! -x "$GO" ]; then GO="$(command -v go)"; fi
JAVA_HOME="${JAVA_HOME:-$TC/jdk/Contents/Home}"
ANDROID_HOME="${ANDROID_HOME:-$TC/android-sdk}"
TOOLS_DIR="${TOOLS_DIR:-$ANDROID_HOME/build-tools/35.0.0}"
PLATFORM="${PLATFORM:-$ANDROID_HOME/platforms/android-34/android.jar}"
LOCAL_KS="$("$NODE" -e '
  const fs = require("node:fs"), path = require("node:path");
  const p = process.env.MAINLINE_LOCAL_CONFIG || path.join(process.argv[1], "mainline.local.json");
  if (fs.existsSync(p)) {
    const ks = JSON.parse(fs.readFileSync(p, "utf8")).androidKeystore || "";
    if (ks) process.stdout.write(path.isAbsolute(ks) ? ks : path.join(process.argv[1], ks));
  }
' "$PROJECT_DIR" 2>/dev/null || true)"
KEYSTORE="${KEYSTORE:-${LOCAL_KS:-$TC/debug.keystore}}"
OUTPUT="${1:-$PROJECT_DIR/dist/主线笔记-安卓版-v1.1.64.apk}"

export JAVA_HOME
export PATH="$JAVA_HOME/bin:$PATH"

WECHAT_VERSION="6.8.40"
WECHAT_HASH="c3c3215f2bc7f6aad0454541f9bdd91878cdb15b64d35e194a6c9240000c5d48"
WECHAT_AAR="$TC/build-cache/wechat-sdk-android-$WECHAT_VERSION.aar"

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/mainline-apk-XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT

ASSETS="$STAGE/assets"
RES="$STAGE/res/drawable-nodpi"
CLASSES="$STAGE/classes"
DEX="$STAGE/dex"
mkdir -p "$ASSETS" "$RES" "$CLASSES" "$DEX" "$(dirname "$OUTPUT")"

echo "=== 1. Verify WeChat OpenSDK AAR ==="
if [ ! -f "$WECHAT_AAR" ] || [ "$(shasum -a 256 "$WECHAT_AAR" | awk '{print $1}')" != "$WECHAT_HASH" ]; then
  mkdir -p "$(dirname "$WECHAT_AAR")"
  curl -fL --retry 3 "https://repo.maven.apache.org/maven2/com/tencent/mm/opensdk/wechat-sdk-android/$WECHAT_VERSION/wechat-sdk-android-$WECHAT_VERSION.aar" -o "$WECHAT_AAR"
fi
[ "$(shasum -a 256 "$WECHAT_AAR" | awk '{print $1}')" = "$WECHAT_HASH" ] || { echo "WeChat OpenSDK checksum mismatch"; exit 1; }
WECHAT_JAR="$STAGE/wechat-opensdk.jar"
unzip -p "$WECHAT_AAR" classes.jar > "$WECHAT_JAR"

echo "=== 2. Render icons (108px header + 192px launcher) ==="
SRC_ICON="$PROJECT_DIR/assets/mainline-notes.png"
HEADER_ICON="$ASSETS/icon.png"
sips -z 108 108 "$SRC_ICON" --out "$HEADER_ICON" >/dev/null
sips -z 192 192 "$SRC_ICON" --out "$RES/notebook.png" >/dev/null

echo "=== 3. Bundle Android web & cloud UI ==="
"$NODE" "$ANDROID_DIR/bundle.mjs" "$ASSETS" "$HEADER_ICON"

echo "=== 4. Compile Go WASM engine ==="
(
  cd "$PROJECT_DIR"
  SOURCES=()
  for f in note_*.go sync_*.go records.go profiles.go todo_columns.go mobile_js.go; do
    [ -e "$f" ] || continue
    case "$f" in
      note_provider.go|*_test.go) continue ;;
      *) SOURCES+=("$f") ;;
    esac
  done
  GOOS=js GOARCH=wasm CGO_ENABLED=0 "$GO" build -trimpath -ldflags "-s -w" -o "$ASSETS/engine.wasm" "${SOURCES[@]}"
  GOROOT_DIR="$("$GO" env GOROOT)"
  if [ -f "$GOROOT_DIR/lib/wasm/wasm_exec.js" ]; then
    cp "$GOROOT_DIR/lib/wasm/wasm_exec.js" "$ASSETS/wasm_exec.js"
  else
    cp "$GOROOT_DIR/misc/wasm/wasm_exec.js" "$ASSETS/wasm_exec.js"
  fi
)

echo "=== 5. Compile resources & Java shell ==="
MANIFEST="$STAGE/AndroidManifest.xml"
cp "$ANDROID_DIR/AndroidManifest.xml" "$MANIFEST"

"$TOOLS_DIR/aapt2" compile --dir "$STAGE/res" -o "$STAGE/res.zip"
UNSIGNED="$STAGE/unsigned.apk"
"$TOOLS_DIR/aapt2" link -I "$PLATFORM" --manifest "$MANIFEST" -o "$UNSIGNED" "$STAGE/res.zip"

JAVA_STAGE="$STAGE/java"
"$NODE" -e '
  const fs = require("node:fs"), path = require("node:path");
  const [root, androidDir, stageJava] = process.argv.slice(1);
  const cfgPath = process.env.MAINLINE_LOCAL_CONFIG || path.join(root, "mainline.local.json");
  const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
  const domain = process.env.MAINLINE_CLOUD_DOMAIN || cfg.cloudDomain || "YOUR_CLOUDBASE_DOMAIN";
  const envId = process.env.MAINLINE_CLOUD_ENV_ID || cfg.cloudEnvId || "YOUR_CLOUDBASE_ENV_ID";
  const gateway = process.env.MAINLINE_CLOUD_GATEWAY_HOST || cfg.cloudGatewayHost || `${envId}.api.tcloudbasegateway.com`;
  const bucket = process.env.MAINLINE_COS_BUCKET_HOST || cfg.cosBucketHost || "YOUR_CLOUDBASE_COS_BUCKET_HOST";
  for (const rel of ["NotebookActivity.java", "VoiceObjectUpload.java", "WechatLogin.java", "wxapi/WXEntryActivity.java"]) {
    const dst = path.join(stageJava, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const src = fs.readFileSync(path.join(androidDir, rel), "utf8")
      .replaceAll("YOUR_CLOUDBASE_DOMAIN", domain)
      .replaceAll("YOUR_CLOUDBASE_ENV_ID.api.tcloudbasegateway.com", gateway)
      .replaceAll("YOUR_CLOUDBASE_COS_BUCKET_HOST", bucket);
    fs.writeFileSync(dst, src, "utf8");
  }
' "$PROJECT_DIR" "$ANDROID_DIR" "$JAVA_STAGE"

javac --release 8 -encoding UTF-8 -classpath "$PLATFORM:$WECHAT_JAR" -d "$CLASSES" \
  "$JAVA_STAGE/NotebookActivity.java" \
  "$JAVA_STAGE/VoiceObjectUpload.java" \
  "$JAVA_STAGE/WechatLogin.java" \
  "$JAVA_STAGE/wxapi/WXEntryActivity.java"

CLASS_JAR="$STAGE/classes.jar"
jar --create --file "$CLASS_JAR" -C "$CLASSES" .
"$TOOLS_DIR/d8" --min-api 28 --lib "$PLATFORM" --output "$DEX" "$CLASS_JAR" "$WECHAT_JAR"

echo "=== 6. Package, zipalign & sign APK ==="
jar --update --file "$UNSIGNED" -C "$DEX" classes.dex -C "$STAGE" assets

ALIGNED="$STAGE/aligned.apk"
"$TOOLS_DIR/zipalign" -p -f 4 "$UNSIGNED" "$ALIGNED"

if [ ! -f "$KEYSTORE" ]; then
  if [ -f "$HOME/.android/debug.keystore" ]; then
    KEYSTORE="$HOME/.android/debug.keystore"
  else
    echo "Generating local debug.keystore at $KEYSTORE"
    keytool -genkeypair -v -keystore "$KEYSTORE" -storepass android -alias androiddebugkey \
      -keypass android -keyalg RSA -keysize 2048 -validity 10000 \
      -dname "CN=Android Debug,O=Android,C=US"
  fi
fi

SIGNED="$STAGE/signed.apk"
"$TOOLS_DIR/apksigner" sign \
  --ks "$KEYSTORE" \
  --ks-key-alias androiddebugkey \
  --ks-pass pass:android \
  --v4-signing-enabled false \
  --out "$SIGNED" \
  "$ALIGNED"

echo "=== 7. Verify APK signature ==="
"$TOOLS_DIR/apksigner" verify --verbose --print-certs "$SIGNED"

cp -f "$SIGNED" "$OUTPUT"
ls -lh "$OUTPUT"
shasum -a 256 "$OUTPUT"
echo "APK_BUILD_SUCCESS=$OUTPUT"
