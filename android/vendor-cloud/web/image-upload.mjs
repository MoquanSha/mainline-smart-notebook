import { createHash } from 'node:crypto';
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = code => { throw Object.assign(new Error(code), { code }); };
export function createImageUpload({ db, app }) {
  return async (payload, principal) => {
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(payload.todoId || '') || typeof payload.base64 !== 'string' || payload.base64.length > 740000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload.base64)) fail('VALIDATION');
    const bytes = Buffer.from(payload.base64, 'base64');
    const png = bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    const webp = bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP';
    const mimeType = png ? 'image/png' : jpeg ? 'image/jpeg' : webp ? 'image/webp' : '';
    if (!mimeType || mimeType !== payload.mimeType || !bytes.length || bytes.length > 550000) fail('VALIDATION');
    const result = await db.collection('daily_tasks').doc(payload.todoId).get();
    const row = Array.isArray(result.data) ? result.data[0] : result.data;
    if (!row || row.ownerOpenId !== principal.workspaceId || row.entryKind !== 'today_todo') fail('FORBIDDEN');
    if (row.deletedAt || row.trashedAt || row.permanentlyPurgedAt) fail('RECORD_DELETED');
    const id = 'web_image_' + hash(bytes).slice(0,32), extension = png ? 'png' : jpeg ? 'jpg' : 'webp';
    // Identity and path always come from the verified session. Replays upload
    // the same bytes to the same content-addressed object, never a chosen path.
    const cloudPath = `todo-comments/${hash(principal.workspaceId).slice(0,24)}/${row.id}/${id}.${extension}`;
    const file = await app.uploadFile({ cloudPath, fileContent: bytes });
    if (!file.fileID) fail('SERVICE_UNAVAILABLE');
    return { id, cloudPath, fileID:file.fileID, mimeType, size:bytes.length,
      fileName:String(payload.fileName || '笔记图片').replace(/[\\/:*?"<>|]/g,'_').slice(0,120), createdAt:new Date().toISOString() };
  };
}
