package cn.mainlinenotes.preview;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;
import com.tencent.mm.opensdk.modelbase.BaseResp;
import com.tencent.mm.opensdk.modelmsg.SendAuth;
import com.tencent.mm.opensdk.openapi.IWXAPI;
import com.tencent.mm.opensdk.openapi.WXAPIFactory;
import org.json.JSONException;
import org.json.JSONObject;

/** Only the bundled main frame gets this port. No JavaScript interface is
 * injected into frames, local guest notes or remote documents. */
public final class WechatLogin {
    private final Context app;
    private final WebView view;
    private final String entry;
    private WebMessagePort port;

    WechatLogin(Context context, WebView view, String entry) {
        this.app=context.getApplicationContext();
        this.view=view;
        this.entry=entry;
    }
    private static SharedPreferences prefs(Context c) {
        SharedPreferences p=c.getSharedPreferences("wechat-mobile-auth",Context.MODE_PRIVATE);
        if (p.contains("state") && p.getLong("expires",0)<=System.currentTimeMillis()) p.edit().clear().commit();
        return p;
    }
    public static String pendingAppId(Context c) { return prefs(c).getString("appId",""); }

    public static boolean saveResponse(Context c, SendAuth.Resp response) {
        SharedPreferences p=prefs(c);
        if (response.state==null || !response.state.equals(p.getString("state","")) || response.state.isEmpty() || p.contains("result")) return false;
        SharedPreferences.Editor editor=p.edit();
        if (response.errCode==BaseResp.ErrCode.ERR_OK && response.code!=null && response.code.matches("[A-Za-z0-9_-]{1,256}")) {
            editor.putString("result","ok").putString("code",response.code);
        } else {
            String reason=response.errCode==BaseResp.ErrCode.ERR_USER_CANCEL ? "WX_MOBILE_CANCELLED" :
                response.errCode==BaseResp.ErrCode.ERR_AUTH_DENIED ? "WX_MOBILE_DENIED" : "WX_MOBILE_EXCHANGE_FAILED";
            editor.putString("result",reason);
        }
        return editor.commit();
    }
    void detach() {
        if (port!=null) { port.close(); port=null; }
    }
    void attach(String url) {
        detach();
        if (!entry.equals(url)) return;
        WebMessagePort[] pair=view.createWebMessageChannel();
        port=pair[0];
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort sender,WebMessage message) {
                if (sender!=port || !entry.equals(view.getUrl())) return;
                try {
                    JSONObject data=new JSONObject(message.getData());
                    String op=data.optString("op"), state=data.optString("state");
                    if ("ready".equals(op)) { emitPending(); return; }
                    if (!state.matches("[a-f0-9]{48}")) return;
                    if ("start".equals(op)) launch(data.optString("appId"),state,data.optLong("expiresAt"));
                    else if ("clear".equals(op) && state.equals(prefs(app).getString("state",""))) prefs(app).edit().clear().commit();
                } catch (JSONException | IllegalArgumentException ignored) { }
            }
        });
        Uri origin=Uri.parse(entry).buildUpon().path("").build();
        view.postWebMessage(new WebMessage("mainline.wechat.mobile",new WebMessagePort[]{pair[1]}),origin);
    }
    private void launch(String appId,String state,long expiresAt) {
        long now=System.currentTimeMillis();
        if (!appId.matches("wx[a-f0-9]{16}") || expiresAt<=now) { send(state,"WX_MOBILE_LAUNCH_FAILED",""); return; }
        SharedPreferences p=prefs(app);
        if (!p.edit().clear().putString("appId",appId).putString("state",state).putLong("expires",Math.min(expiresAt,now+600000)).commit()) {
            send(state,"WX_MOBILE_LAUNCH_FAILED",""); return;
        }
        IWXAPI api=WXAPIFactory.createWXAPI(app,appId,true);
        String error=null;
        try {
            if (!api.isWXAppInstalled()) error="WX_MOBILE_NOT_INSTALLED";
            else {
                SendAuth.Req req=new SendAuth.Req();
                req.scope="snsapi_userinfo";
                req.state=state;
                if (!api.registerApp(appId) || !api.sendReq(req)) error="WX_MOBILE_LAUNCH_FAILED";
            }
        } catch (RuntimeException ignored) { error="WX_MOBILE_LAUNCH_FAILED"; }
        finally { api.detach(); }
        if (error!=null) { p.edit().putString("result",error).commit(); emitPending(); }
    }
    private void send(String state,String result,String code) {
        if (port==null || !entry.equals(view.getUrl())) return;
        try {
            JSONObject out=new JSONObject().put("state",state).put("result",result);
            if (!code.isEmpty()) out.put("code",code);
            port.postMessage(new WebMessage(out.toString()));
        } catch (JSONException | IllegalStateException ignored) { }
    }
    void emitPending() {
        SharedPreferences p=prefs(app);
        if (p.contains("result")) send(p.getString("state",""),p.getString("result",""),p.getString("code",""));
    }
}
