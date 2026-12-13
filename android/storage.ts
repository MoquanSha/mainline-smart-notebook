import type { NotebookState, TodoCommentAttachment } from "../frontend/types";

declare global {
  interface Window {
    mainlineNoteAction(state: string, action: string, images: string): string;
    Go: new () => { importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): Promise<void> };
  }
}
const engine = (async () => {
  const go = new window.Go();
  const response = await fetch("/engine.wasm");
  const instance = await WebAssembly.instantiateStreaming(response, go.importObject);
  void go.run(instance.instance);
})();

const database = new Promise<IDBDatabase>((resolve,reject) => {
  const request = indexedDB.open("mainline-android-preview", 1);
  request.onupgradeneeded = () => { request.result.createObjectStore("notes"); request.result.createObjectStore("images"); };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

const staged = new Map<string, {metadata: TodoCommentAttachment; file: File}>();
const urls = new Map<string,string>();
async function restoreImageUrls(state: NotebookState) {
  const images = state.dailyTasks.flatMap(task => (task.comments || []).flatMap(c => c.attachments || []));
  const db = await database;
  await Promise.all(images.map(async a => {
    if (!urls.has(a.id)) {
      const file = await new Promise<Blob | undefined>((resolve,reject) => {
        const req = db.transaction("images").objectStore("images").get(a.id);
        req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
      });
      if (file && !urls.has(a.id)) urls.set(a.id,URL.createObjectURL(file));
    }
    a.previewUrl = urls.get(a.id);
  }));
}

export async function uploadTodoCommentImage(file: File): Promise<TodoCommentAttachment> {
  const id = "todo-image-" + Date.now() + "-" + Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(36)).join("");
  const metadata = {id,fileName:file.name,mimeType:file.type as TodoCommentAttachment["mimeType"],size:file.size,createdAt:new Date().toISOString()};
  staged.set(id,{metadata,file});
  const url = URL.createObjectURL(file); urls.set(id,url);
  return {...metadata,previewUrl:url};
}

export async function applyLocal(action: string, payload: Record<string,unknown> = {}): Promise<NotebookState> {
  await engine;
  const db = await database;
  const ids = (payload.attachmentIds || []) as string[];
  const selected = ids.map(id => staged.get(id)).filter(item => item !== undefined);
  const state = await new Promise<NotebookState>((resolve,reject) => {
    const tx = db.transaction(["notes","images"],"readwrite");
    const store = tx.objectStore("notes");
    const read = store.get("book");
    let next: NotebookState;
    let failure: unknown;
    read.onsuccess = () => {
      try {
        const result = JSON.parse(window.mainlineNoteAction(JSON.stringify(read.result ?? null),
          JSON.stringify({...payload,action}),JSON.stringify(selected.map(item => item.metadata))));
        if (result.error) throw new Error(result.error);
        next = result.state;
        store.put(next,"book");
        for (const item of selected) tx.objectStore("images").put(item.file,item.metadata.id);
      } catch (error) {failure = error; tx.abort();}
    };
    tx.oncomplete = () => resolve(next);
    tx.onabort = () => reject(failure || tx.error || new Error("手机未能保存笔记"));
  });
  selected.forEach(item => staged.delete(item.metadata.id));
  await restoreImageUrls(state);
  for (const field of ["tasks","captures","proposals","dailyTasks","days"] as const) {
    const list: Array<{deletedAt?:string}> = state[field];
    Object.assign(state,{[field]:list.filter(entry => !entry.deletedAt)});
  }
  state.status = {serverOnline:true,hookInstalled:false,hookTrusted:null,codexCliAvailable:false,aiAvailable:true,
    deepseekConfigured:false,codexHistoryAvailable:false,lastHistoryScanAt:"",recentHistoryImported:0,queuedHookEvents:0,
    lastCaptureAt:"",dataPath:"此手机",cleanTranscriptPath:"",cleanTranscriptFiles:0,scannedFileCount:0,
    importErrorCount:0,lastAiRunAt:"",lastAiProcessedCount:0,nextRunAt:"",lastError:"",lastSyncAt:""};
  return state;
}
