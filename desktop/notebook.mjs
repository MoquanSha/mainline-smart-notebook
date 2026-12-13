import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";

export async function changeNote(state, body, fields, extra) {
  const child = spawn(process.env.MAINLINE_HOST, ["note"], {stdio:["pipe","pipe","pipe"],windowsHide:true});
  const closed = once(child,"close");
  let result="", message="";
  child.stderr.setEncoding("utf8").on("data",chunk=>message+=chunk);
  child.stdout.setEncoding("utf8").on("data",chunk=>result+=chunk);
  child.stdin.on("error",()=>{});
  child.stdin.end(JSON.stringify({state:Object.fromEntries(fields.map(k=>[k,state[k]])),body,extra}));
  const [code]=await closed;
  if(code!==0) throw Error(message.trim() || "笔记操作未完成");
  return JSON.parse(result);
}


export function noteOperation(action,state,fields,body={}) {
  const input=JSON.stringify({state:Object.fromEntries(fields.map(k=>[k,state[k]])),body:{...body,action}});
  const reply=execFileSync(process.env.MAINLINE_HOST,["note"],{input,encoding:"utf8",windowsHide:true,maxBuffer:Math.max(32*1024*1024,Buffer.byteLength(input)*3)});
  return JSON.parse(reply);
}
