package cn.mainlinenotes.preview;

import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;
import java.io.IOException;
import java.io.OutputStream;
import java.net.URI;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The private COS bucket rejects browser CORS uploads. Send one signed PUT
 * with bounded chunks from the selected Blob in IndexedDB. This port cannot
 * open a device URI or a file and never stores audio or signed credentials.
 */
final class VoiceObjectUpload {
    static final String BUCKET = "YOUR_CLOUDBASE_COS_BUCKET_HOST";
    static final Pattern OBJECT = Pattern.compile("/voice-transient/[0-9a-f]{64}\\.(?:ogg|mp3|wav|m4a|aac|amr|spx)");
    private static final int MAX_BYTES = 100 * 1024 * 1024;
    private static final int CHUNK_BYTES = 96 * 1024;
    private final WebView view;
    private final String entry;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private WebMessagePort port;
    // Main-thread state, cleared when navigation, cancellation or a response finishes.
    private String activeId = "";
    private boolean waiting;
    private final Runnable idleTimeout=this::cancel;
    // A blocked network write can be disconnected from a cancellation thread.
    private volatile Transfer transfer;
    private volatile long generation;

    VoiceObjectUpload(WebView view, String entry) { this.view=view; this.entry=entry; }

    static boolean accepts(URI url) {
        return "https".equals(url.getScheme()) && BUCKET.equals(url.getHost()) && url.getRawUserInfo()==null
            && (url.getPort()==-1 || url.getPort()==443) && url.getRawFragment()==null
            && url.getRawPath()!=null && OBJECT.matcher(url.getRawPath()).matches();
    }
    void attach(String url) {
        detach();
        if (!entry.equals(url)) return;
        WebMessagePort[] pair=view.createWebMessageChannel();
        port=pair[0];
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort sender, WebMessage message) {
                if (sender!=port || !entry.equals(view.getUrl())) return;
                String raw=message.getData();
                if (raw==null || raw.length()>CHUNK_BYTES*4/3+16384) return;
                try { accept(sender,new JSONObject(raw)); }
                catch (JSONException | IllegalArgumentException ignored) { /* malformed message */ }
            }
        });
        Uri origin=Uri.parse(entry).buildUpon().path("").build();
        view.postWebMessage(new WebMessage("mainline.voice.upload",new WebMessagePort[]{pair[1]}),origin);
    }
    private void accept(WebMessagePort sender, JSONObject data) throws JSONException {
        String id=data.getString("id"), op=data.getString("op");
        if (!id.matches("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")) return;
        if ("abort".equals(op)) { if (id.equals(activeId)) cancel(); return; }
        int sequence=data.getInt("sequence");
        boolean start="start".equals(op), finish="finish".equals(op);
        if ((!start && !finish && !"write".equals(op)) || waiting ||
            (start ? !activeId.isEmpty() || sequence!=0 : !id.equals(activeId))) {
            reply(sender,id,sequence,false); return;
        }
        if (start) activeId=id;
        ui.removeCallbacks(idleTimeout);
        waiting=true;
        long epoch=generation;
        worker.execute(()->{
            boolean ok=false;
            try {
                if (epoch!=generation) return;
                if (start) {
                    Transfer next=new Transfer(id,data);
                    transfer=next;
                    if (epoch!=generation) { next.close(); transfer=null; return; }
                    next.open();
                } else {
                    Transfer current=transfer;
                    if (current==null || !id.equals(current.id) || sequence!=++current.sequence) throw new IOException();
                    if (finish) current.finish();
                    else current.write(data.getString("bytes"));
                }
                ok=true;
            } catch (Exception ignored) {
                // Responses can contain storage credentials. Return only success/failure.
            } finally {
                if (finish || !ok) {
                    Transfer current=transfer;
                    if (current!=null && current.id.equals(id)) { current.close(); transfer=null; }
                }
                final boolean success=ok;
                ui.post(()->{
                    if (epoch!=generation || sender!=port || !id.equals(activeId)) return;
                    waiting=false;
                    if (!success || finish) activeId="";
                    else ui.postDelayed(idleTimeout,45000);
                    reply(sender,id,sequence,success);
                });
            }
        });
    }
    private void reply(WebMessagePort sender,String id,int sequence,boolean ok) {
        if (sender!=port || !entry.equals(view.getUrl())) return;
        try {
            sender.postMessage(new WebMessage(new JSONObject().put("id",id).put("sequence",sequence).put("ok",ok).toString()));
        } catch (JSONException | IllegalStateException ignored) { /* document was closed */ }
    }
    private void cancel() {
        ui.removeCallbacks(idleTimeout);
        generation++;
        activeId=""; waiting=false;
        final Transfer current=transfer;
        if (current!=null) {
            transfer=null;
            Thread stop=new Thread(current::close,"voice-upload-cancel");
            stop.setDaemon(true); stop.start();
        }
    }
    void detach() {
        if (port!=null) {port.close();port=null;}
        cancel();
    }
    void pause() { if (!activeId.isEmpty()) cancel(); }
    void destroy() {detach();worker.shutdownNow();}

    private static final class Transfer {
        final String id;
        final int size;
        final HttpsURLConnection connection;
        OutputStream output;
        int sequence, written;
        Transfer(String id, JSONObject grant) throws Exception {
            this.id=id;
            long length=grant.getLong("size");
            if (length<1 || length>MAX_BYTES) throw new IOException();
            size=(int)length;
            URI target=URI.create(grant.getString("url"));
            if (!accepts(target)) throw new IOException();
            JSONObject headers=grant.getJSONObject("headers");
            if (headers.length()!=3) throw new IOException();
            connection=(HttpsURLConnection)target.toURL().openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setRequestMethod("PUT");
            connection.setDoOutput(true);
            connection.setFixedLengthStreamingMode(size);
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(30000);
            for (String name:new String[]{"Authorization","x-cos-security-token","x-cos-meta-fileid"}) {
                String value=headers.getString(name);
                if (value.isEmpty() || value.length()>8192 || !value.matches("[\\x20-\\x7E]+")) throw new IOException();
                connection.setRequestProperty(name,value);
            }
        }
        void open() throws IOException { output=connection.getOutputStream(); }
        void write(String encoded) throws IOException {
            if (encoded.isEmpty() || encoded.length()>4*CHUNK_BYTES/3) throw new IOException();
            byte[] bytes=Base64.decode(encoded,Base64.NO_WRAP);
            if (bytes.length==0 || bytes.length>CHUNK_BYTES || bytes.length>size-written) throw new IOException();
            output.write(bytes);
            written+=bytes.length;
        }
        void finish() throws IOException {
            if (written!=size) throw new IOException();
            output.close();
            int status=connection.getResponseCode();
            if (status<200 || status>=300) throw new IOException();
        }
        void close() { connection.disconnect(); }
    }
}
