package cn.mainlinenotes.preview;

import android.app.Activity;
import android.os.Build;
import android.os.Bundle;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.graphics.Color;
import android.net.Uri;
import android.view.View;
import android.view.WindowInsetsController;
import android.webkit.*;
import java.io.*;
import java.util.*;

public final class NotebookActivity extends Activity {
    private static final String HOST = "notes-preview.invalid";
    private static final String CLOUD = "YOUR_CLOUDBASE_DOMAIN";
    private static final String CLOUD_ENTRY = "https://" + CLOUD + "/android-notebook/index.html";
    private static final String LOCAL_ENTRY = "https://" + HOST + "/index.html";
    private static final int LIGHT_BAR_COLOR = Color.WHITE;
    private static final int DARK_BAR_COLOR = Color.parseColor("#14161F");

    private WebView notebook;
    private WechatLogin wechat;
    private VoiceObjectUpload voice;
    private WebMessagePort systemUiPort;
    private ValueCallback<Uri[]> picker;
    private PermissionRequest cameraRequest;
    private String pendingExport;
    private static final int CREATE_EXPORT = 18;

    private void applySystemBarAppearance(boolean dark) {
        int barColor = dark ? DARK_BAR_COLOR : LIGHT_BAR_COLOR;
        getWindow().setStatusBarColor(barColor);
        getWindow().setNavigationBarColor(barColor);
        if (notebook != null) {
            notebook.setBackgroundColor(barColor);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController ctrl = getWindow().getInsetsController();
            if (ctrl != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                ctrl.setSystemBarsAppearance(dark ? 0 : mask, mask);
            }
        } else {
            @SuppressWarnings("deprecation")
            int flags = dark ? 0 : (View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
            @SuppressWarnings("deprecation")
            View decor = getWindow().getDecorView();
            decor.setSystemUiVisibility(flags);
        }
    }

    private void detachSystemUiPort() {
        if (systemUiPort != null) {
            try { systemUiPort.close(); } catch (RuntimeException ignored) {}
            systemUiPort = null;
        }
    }

    private void attachSystemUiPort(String url) {
        detachSystemUiPort();
        if (!CLOUD_ENTRY.equals(url) && !LOCAL_ENTRY.equals(url)) return;
        try {
            WebMessagePort[] channel = notebook.createWebMessageChannel();
            systemUiPort = channel[0];
            systemUiPort.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                @Override public void onMessage(WebMessagePort port, WebMessage message) {
                    try {
                        String raw = message == null ? null : message.getData();
                        if (raw == null) return;
                        org.json.JSONObject obj = new org.json.JSONObject(raw);
                        if ("theme".equals(obj.optString("op"))) {
                            final boolean dark = obj.optBoolean("dark", false);
                            runOnUiThread(() -> applySystemBarAppearance(dark));
                        } else if ("flushCookies".equals(obj.optString("op"))) {
                            CookieManager.getInstance().flush();
                        }
                    } catch (org.json.JSONException | RuntimeException ignored) {}
                }
            });
            notebook.postWebMessage(
                new WebMessage("mainline.system.ui", new WebMessagePort[]{channel[1]}),
                Uri.parse(url)
            );
        } catch (RuntimeException ignored) {
            detachSystemUiPort();
        }
    }

    private boolean cameraOrigin(PermissionRequest request) {
        Uri origin = request.getOrigin();
        return CLOUD_ENTRY.equals(notebook.getUrl()) && "https".equals(origin.getScheme()) && CLOUD.equals(origin.getHost())
            && origin.getUserInfo() == null && (origin.getPort() == -1 || origin.getPort() == 443)
            && Arrays.equals(request.getResources(), new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != 19 || cameraRequest == null) return;
        PermissionRequest r = cameraRequest;
        cameraRequest = null;
        if (results.length == 1 && results[0] == android.content.pm.PackageManager.PERMISSION_GRANTED && cameraOrigin(r))
            r.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
        else r.deny();
    }

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        notebook = new WebView(this);
        applySystemBarAppearance(false);
        wechat = new WechatLogin(this, notebook, CLOUD_ENTRY);
        voice = new VoiceObjectUpload(notebook, CLOUD_ENTRY);
        setContentView(notebook);
        WebSettings settings = notebook.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setTextZoom(100);
        WebView.setWebContentsDebuggingEnabled((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0);
        notebook.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String target = request.getUrl().toString();
                if (request.isForMainFrame() && request.hasGesture() && CLOUD_ENTRY.equals(view.getUrl())
                        && "mainlinenotes://export/notebook".equals(target)) {
                    chooseExportFile();
                    return true;
                }
                if (request.isForMainFrame() && (target.equals(LOCAL_ENTRY) || target.equals(CLOUD_ENTRY))) {
                    getPreferences(MODE_PRIVATE).edit().putBoolean("cloudNotebook", target.equals(CLOUD_ENTRY)).apply();
                    view.loadUrl(target);
                }
                return true;
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                wechat.detach();
                voice.detach();
                detachSystemUiPort();
            }
            @Override public void onPageFinished(WebView view, String url) {
                view.clearHistory();
                CookieManager.getInstance().flush();
                wechat.attach(url);
                voice.attach(url);
                attachSystemUiPort(url);
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                String host = url.getHost(), path = url.getPath();
                if (!"https".equals(url.getScheme()) || host == null || path == null || url.getUserInfo() != null
                    || (url.getPort() != -1 && url.getPort() != 443) || path.contains("..")) return denied();
                boolean cloud = CLOUD.equals(host);
                if (cloud && (path.startsWith("/mainline-test/api/") || path.equals("/android-wechat-code"))) return null;
                if (host.equals("YOUR_CLOUDBASE_ENV_ID.api.tcloudbasegateway.com")) return null;
                if (VoiceObjectUpload.BUCKET.equals(host) && path.startsWith("/voice-transient/")) {
                    return VoiceObjectUpload.OBJECT.matcher(url.getEncodedPath()).matches() &&
                        ("PUT".equals(request.getMethod()) || "OPTIONS".equals(request.getMethod())) ? null : denied();
                }
                if ((host.endsWith(".tcb.qcloud.la") || host.endsWith(".myqcloud.com")) && request.getMethod().equals("GET")
                    && String.valueOf(request.getRequestHeaders().get("Accept")).startsWith("image/")) return null;
                if (!request.getMethod().equals("GET") || !path.matches("/[a-zA-Z0-9_./-]+")) return denied();
                String name;
                if (cloud && path.startsWith("/android-notebook/")) name = "cloud/" + path.substring("/android-notebook/".length());
                else if (HOST.equals(host) && !path.startsWith("/cloud/")) name = path.equals("/") ? "index.html" : path.substring(1);
                else return denied();
                try {
                    InputStream in = getAssets().open(name);
                    String ext = name.substring(name.lastIndexOf('.') + 1);
                    String type;
                    switch (ext) {
                        case "html": type = "text/html"; break;
                        case "js": type = "text/javascript"; break;
                        case "css": type = "text/css"; break;
                        case "wasm": type = "application/wasm"; break;
                        case "woff2": type = "font/woff2"; break;
                        case "png": type = "image/png"; break;
                        case "svg": type = "image/svg+xml"; break;
                        default: type = "application/octet-stream";
                    }
                    return new WebResourceResponse(type, type.startsWith("text/") ? "UTF-8" : null, in);
                } catch (IOException ignored) { return denied(); }
            }
        });
        notebook.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(PermissionRequest r) {
                if (!cameraOrigin(r) || cameraRequest != null) { r.deny(); return; }
                if (checkSelfPermission(android.Manifest.permission.CAMERA) == android.content.pm.PackageManager.PERMISSION_GRANTED)
                    r.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                else { cameraRequest = r; requestPermissions(new String[]{android.Manifest.permission.CAMERA}, 19); }
            }
            @Override public void onPermissionRequestCanceled(PermissionRequest r) { if (cameraRequest == r) cameraRequest = null; }
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> result, FileChooserParams params) {
                if (picker != null) picker.onReceiveValue(null);
                if (!CLOUD_ENTRY.equals(view.getUrl()) && !LOCAL_ENTRY.equals(view.getUrl())) {
                    picker = null;
                    result.onReceiveValue(null);
                    return true;
                }
                picker = result;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE);
                Set<String> types = new LinkedHashSet<>();
                for (String entry : params.getAcceptTypes()) {
                    for (String token : entry.toLowerCase(Locale.ROOT).split(",")) {
                        String mime = token.trim();
                        if (mime.startsWith(".")) {
                            mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(mime.substring(1));
                        }
                        if (mime != null && mime.contains("/")) types.add(mime);
                    }
                }
                if (types.contains("audio/*")) {
                    types.add("application/ogg");
                    types.add("application/octet-stream");
                }
                intent.setType(types.size() == 1 ? types.iterator().next() : "*/*");
                if (types.size() > 1) intent.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                intent.putExtra(Intent.EXTRA_LOCAL_ONLY, true);
                try { startActivityForResult(intent, 17); }
                catch (android.content.ActivityNotFoundException e) { picker.onReceiveValue(null); picker = null; }
                return true;
            }
        });
        CookieManager.getInstance().setAcceptThirdPartyCookies(notebook, false);
        notebook.loadUrl(getPreferences(MODE_PRIVATE).getBoolean("cloudNotebook", true) ? CLOUD_ENTRY : LOCAL_ENTRY);
    }

    private void chooseExportFile() {
        if (pendingExport != null) return;
        notebook.evaluateJavascript("window.takeNotebookExport ? window.takeNotebookExport() : null", reply -> {
            try {
                Object value = new org.json.JSONTokener(reply).nextValue();
                if (!(value instanceof String)) return;
                pendingExport = (String) value;
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("application/json");
                intent.putExtra(Intent.EXTRA_TITLE, "主线笔记-导出.json");
                startActivityForResult(intent, CREATE_EXPORT);
            } catch (RuntimeException | org.json.JSONException e) {
                pendingExport = null;
                android.widget.Toast.makeText(this, "暂时无法打开文件保存窗口。", android.widget.Toast.LENGTH_SHORT).show();
            }
        });
    }

    private void writeExport(Uri file, String contents) {
        new Thread(() -> {
            boolean saved = false;
            try (OutputStream stream = getContentResolver().openOutputStream(file, "wt")) {
                if (stream != null) {
                    OutputStreamWriter writer = new OutputStreamWriter(stream, java.nio.charset.StandardCharsets.UTF_8);
                    writer.write(contents);
                    writer.flush();
                    saved = true;
                }
            } catch (IOException | RuntimeException e) { saved = false; }
            final String message = saved ? "笔记已导出。" : "未能写入所选文件，请重新导出。";
            runOnUiThread(() -> android.widget.Toast.makeText(this, message, android.widget.Toast.LENGTH_SHORT).show());
        }, "notebook-export").start();
    }

    private static WebResourceResponse denied() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }

    @Override protected void onPause() {
        if (voice != null) voice.pause();
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override protected void onStop() {
        CookieManager.getInstance().flush();
        super.onStop();
    }

    @Override protected void onResume() {
        super.onResume();
        if (wechat != null) wechat.emitPending();
        if (notebook != null && CLOUD_ENTRY.equals(notebook.getUrl())) {
            notebook.evaluateJavascript("window.dispatchEvent(new Event('mainline-app-resume'));", null);
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (wechat != null) wechat.emitPending();
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == CREATE_EXPORT) {
            String contents = pendingExport;
            pendingExport = null;
            Uri file = data == null ? null : data.getData();
            if (result == RESULT_OK && file != null && "content".equals(file.getScheme()) && contents != null)
                writeExport(file, contents);
            return;
        }
        if (request != 17 || picker == null) return;
        List<Uri> files = new ArrayList<>();
        if (result == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                for (int i = 0; i < data.getClipData().getItemCount(); i++) files.add(data.getClipData().getItemAt(i).getUri());
            } else if (data.getData() != null) files.add(data.getData());
        }
        files.removeIf(uri -> uri == null || !"content".equals(uri.getScheme()));
        picker.onReceiveValue(files.isEmpty() ? null : files.toArray(new Uri[0]));
        picker = null;
    }

    @Override public void onBackPressed() {
        notebook.evaluateJavascript("window.backInNotebook ? window.backInNotebook() : false", handled -> {
            if (!"true".equals(handled)) super.onBackPressed();
        });
    }

    @Override protected void onDestroy() {
        if (picker != null) picker.onReceiveValue(null);
        detachSystemUiPort();
        wechat.detach();
        voice.destroy();
        notebook.destroy();
        super.onDestroy();
    }
}
