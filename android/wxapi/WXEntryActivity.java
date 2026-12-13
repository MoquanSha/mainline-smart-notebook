package cn.mainlinenotes.preview.wxapi;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import cn.mainlinenotes.preview.NotebookActivity;
import cn.mainlinenotes.preview.WechatLogin;
import com.tencent.mm.opensdk.modelbase.BaseReq;
import com.tencent.mm.opensdk.modelbase.BaseResp;
import com.tencent.mm.opensdk.modelmsg.SendAuth;
import com.tencent.mm.opensdk.openapi.IWXAPI;
import com.tencent.mm.opensdk.openapi.IWXAPIEventHandler;
import com.tencent.mm.opensdk.openapi.WXAPIFactory;

public final class WXEntryActivity extends Activity implements IWXAPIEventHandler {
    @Override protected void onCreate(Bundle saved) { super.onCreate(saved); handle(getIntent()); }
    @Override protected void onNewIntent(Intent intent) { super.onNewIntent(intent); setIntent(intent); handle(intent); }
    private void handle(Intent intent) {
        String appId=WechatLogin.pendingAppId(this);
        if (!appId.isEmpty() && intent!=null) {
            IWXAPI api=WXAPIFactory.createWXAPI(this,appId,true);
            try { api.handleIntent(intent,this); }
            catch (RuntimeException ignored) { }
            finally { api.detach(); }
        }
        finish();
    }
    @Override public void onReq(BaseReq req) { }
    @Override public void onResp(BaseResp response) {
        if (response instanceof SendAuth.Resp && WechatLogin.saveResponse(this,(SendAuth.Resp)response)) {
            startActivity(new Intent(this,NotebookActivity.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP));
        }
    }
}
