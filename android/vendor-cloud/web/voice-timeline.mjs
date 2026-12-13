// The diary uses Asia/Shanghai. A file modification date can be its export date.
const localParts = /^(\d{4})[-_.年]?(\d{2})[-_.月]?(\d{2})[日 T_-]+(\d{2})[:._时-]?(\d{2})(?:[:._分-]?(\d{2}))?/;
export function localRecordingTime(value) {
  const m = String(value).match(localParts);
  if (!m) return '';
  const text = m[1]+'-'+m[2]+'-'+m[3]+'T'+m[4]+':'+m[5]+':'+(m[6]||'00');
  const ms = Date.parse(text+'+08:00');
  return Number.isFinite(ms) && shanghaiTime(ms) === text ? text : '';
}
const shanghaiTime = ms => new Date(ms+28800000).toISOString().slice(0,19);
export async function recordingTime(file) {
  // Prefer explicit recording tags; browser lastModified is often an export or copy time.
  const bytes = new Uint8Array(await file.slice(0,262144).arrayBuffer());
  const tags = new TextDecoder('latin1').decode(bytes);
  const tagged = tags.match(/(?:creation_time=|DATE=|ICRD[\s\S]{4})(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?)/i);
  if (tagged) {
    const time = tagged[1], zoned = /(?:Z|[+-]\d\d:\d\d)$/i.test(time);
    const start = zoned && Number.isFinite(Date.parse(time)) ? shanghaiTime(Date.parse(time)) : localRecordingTime(time);
    if (start) return {start, source:'录音标签'};
  }
  // Broadcast Wave bext has separate YYYY-MM-DD and HH:MM:SS fields at offsets 320 and 330.
  if (tags.startsWith('RIFF') && tags.slice(8,12)==='WAVE') {
    const view=new DataView(bytes.buffer);
    for(let i=12;i+8<=bytes.length;) {
      const size=view.getUint32(i+4,true);
      if(tags.slice(i,i+4)==='bext' && size>=338 && i+346<=bytes.length) {
        const start=localRecordingTime(tags.slice(i+328,i+338)+' '+tags.slice(i+338,i+346));
        if(start)return {start,source:'录音标签'};
      }
      i+=8+size+(size%2);
    }
  }
  const match = file.name.match(/(?:19|20)\d{2}[-_.年]?\d{2}[-_.月]?\d{2}[日 T_-]+\d{2}[:._时-]?\d{2}(?:[:._分-]?\d{2})?/);
  const start = match && localRecordingTime(match[0]);
  return start ? {start, source:'文件名'} : {start:'', source:'时间待确认'};
}
export function sortClips(clips) {
  return [...clips].sort((a,b)=>(Boolean(b.start)-Boolean(a.start)) || (a.start || '').localeCompare(b.start || '') || a.name.localeCompare(b.name) || a.digest.localeCompare(b.digest));
}
export function timedTranscript(clip, result) {
  const stamp = clip.start ? clip.start.replace('T',' ') : '时间待确认';
  const lines = (result.utterances || []).map((u,index)=>({...u,index})).sort((a,b)=>(a.offset ?? Infinity)-(b.offset ?? Infinity)||a.index-b.index).map(u=>{
    if (!Number.isSafeInteger(u.offset) || u.offset < 0) return u.text;
    const seconds=Math.floor(u.offset/1000);
    const label=clip.start ? shanghaiTime(Date.parse(clip.start+'+08:00')+u.offset).replace('T',' ') :
      '+'+[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(x=>String(x).padStart(2,'0')).join(':');
    return '['+label+'] '+u.text;
  });
  return '录音时间：'+stamp+(clip.start?'（'+clip.source+'）':'')+'\n文件：'+clip.name+'\n'+(lines.length ? lines.join('\n') : result.text);
}
