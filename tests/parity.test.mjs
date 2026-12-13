import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {fileURLToPath} from "node:url";
import * as original from "../baseline/1.1.61/server.mjs";
import * as migrated from "../runtime/app/server.mjs";
process.env.MAINLINE_HOST ||= fileURLToPath(new URL(process.platform === "win32" ? "../主线笔记-Go.exe" : "../mainline-notebook", import.meta.url));
const localDate=new Date().toLocaleDateString("sv-SE");
function stable(v,key=""){
 if(Array.isArray(v))return v.map(item=>stable(item));
 if(v&&typeof v==="object"){
   const o={};for(const [k,x] of Object.entries(v))if(x!==undefined&&k!=="snapshotData")o[k]=stable(x,k);
   return o;
 }
 if(typeof v==="string"){
   if(/^\d{4}-\d\d-\d\dT\d\d:\d\d:/.test(v))return v.slice(0,10);
   if(key==="cwd")return "<application root>";
   return v.replace(/(capture|proposal|undo|journal-annotation|event|step|action|session|daily-task|source-link|task|plan|sync-run|today-todo|diary-input)-\d{12,}-[a-z0-9]+/g,"$1-<generated>");
 }
 if(key==="sortRank"&&typeof v==="number"&&v>1e12)return "clock-rank";
 return v;
}
test("1.1.61 操作结果、撤销记录和错误分支对照",async()=>{
 const state=original.createCloudInitialState();
 assert.deepEqual(stable(migrated.createCloudInitialState()),stable(state));
 state.settings.aiMode="rules";
 state.captures=[{id:"c",entryKind:"journal_entry",kind:"note",source:"manual",content:"测试记录",occurredAt:"2026-01-02T06:00:00Z",status:"processed",version:1,checklistItems:[{id:"q",text:"test"}],annotations:[]}];
 let left=structuredClone(state),right=structuredClone(state);
 const actions=[
 {action:"todayTodo.add",content:"1. 今天要写邮件；然后去图书馆",clientItems:[{id:"t1"},{id:"t2"}]},
 {action:"todayTodo.add",content:"今天要写邮件"},{action:"todayTodo.add",content:"过去日期",date:"2000-01-01"},
 {action:"todayTodo.togglePin",todoId:"t2"},{action:"todayTodo.reorder",orderedIds:["t2","t1"]},
 {action:"todayTodo.reorder",orderedIds:["t1"]},
 {action:"todayTodo.commentAdd",todoId:"t1",content:"记录",commentId:"todo_comment_client_100_a"},
 {action:"todayTodo.commentDelete",todoId:"t1",commentId:"todo_comment_client_100_a"},
 {action:"todayTodo.complete",todoId:"t2"},{action:"todayTodo.reopen",todoId:"t2"},
 {action:"todayTodo.defer",todoId:"t1"},{action:"todayTodo.defer",todoId:"t1"},
 {action:"todayTodo.delete",todoId:"t2"},{action:"trash.restore",entityType:"today_todo",entityId:"t2"},
 {action:"capture.hide",captureId:"c"},{action:"capture.restoreHidden",captureId:"c"},
 {action:"capture.setFavorite",captureId:"c",favorited:true},{action:"capture.toggleChecklistItem",captureId:"c",itemId:"q"},
 {action:"capture.annotationAdd",captureId:"c",content:"一行\n二行"},{action:"capture.refreshTitle",captureId:"c"},
 {action:"capture.delete",captureId:"c"},{action:"trash.restore",entityType:"capture",entityId:"c"},
 {action:"settings.update",patch:{aiMode:"rules",maxTokens:999999,dailyRunTime:"33:33"}},
 {action:"task.createEmpty"},{action:"task.update",patch:{title:"task",progress:22},logProgress:true},
 {action:"task.stepsReplace",steps:[{id:"a",title:"start",status:"current"},{id:"b",title:"finish"}]},
 {action:"task.stepComplete",stepId:"a"},{action:"task.stepComplete",stepId:"b"},
 {action:"task.toggleDone",done:false},{action:"task.toggleDone",done:true},
 {action:"capture.add",id:"manual-list",content:"购物清单：苹果、香蕉和梨",intent:"favorite"},
 {action:"capture.add",id:"manual-codex",source:"codex",content:"1. 读论文\n2. 修改报告",intent:"defer"},
 {action:"capture.add",id:"personal",content:"明天联系老师。记下会面时间",intent:"today"},
 {action:"capture.add",id:"long",content:"联系导师参与会议",intent:"long_term"},
 {action:"capture.add",id:"long-update",content:"联系导师参与会议",intent:"long_term"},
 {action:"proposal.applyAll"},
 {action:"data.import",text:"文本导入",filename:"记录"},
 {action:"data.import",text:JSON.stringify({tasks:[{id:"import-1",title:"导入内容",progress:30},{id:"import-1",title:"重复"}]})},
 {action:"calendar.add",eventDate:localDate,eventTime:"19:35",departureTime:"19:00",preparationMinutes:20,title:"茶话会",captureIds:["long"]},
 {action:"plan.preview"},{action:"plan.confirm"},{action:"planning-profile.toggle",trackId:"embodied-learning"},
 {action:"cloud.merge",collections:{days:[{date:localDate,summary:"测试",updatedAt:"2030-01-01T00:00:00Z"}]}},
 {action:"undo"}
 ];
 for(const b of actions){
   const results=await Promise.all([ [original,left],[migrated,right] ].map(async([engine,state])=>{
     const body={...b};
     if(body.action.startsWith("task.")&&state.tasks[0])body.taskId=state.tasks[0].id;
     try{await engine.handleAction(state,body);return ""}catch(e){return e.message}
   }));
   assert.equal(results[1],results[0],b.action+" error");
   assert.deepEqual(stable(right),stable(left),b.action);
   if(left.undoStack.length)assert.deepEqual(stable(original.decodeUndoSnapshot(right.undoStack.at(-1))),stable(original.decodeUndoSnapshot(left.undoStack.at(-1))),b.action+" undo snapshot");
 }
});


test("中文时间、连续活动与规则整理与原版逐字段一致",()=>{
  const base=new Date("2026-11-04T13:00:00+08:00");
  const samples=["明天上午九点到十一点开会，提前20分钟出发","今天14:30去看电影","一点剧本杀三四个小时，之后吃饭，吃完饭之后去KTV两个小时","下午两点开会，五点要去学校","没有约定时间","11月13日下午三点半面试","明天我需要提交材料","我决定采用新方法","已经完成测试任务 50%"];
  const state=original.createCloudInitialState();
  state.tasks=[{id:"fixture-task",title:"测试任务",status:"active",project:"p",owner:"me",priority:"high",estimatedMinutes:60,nextAction:"收尾"}];
  for(const content of samples){
    assert.deepEqual(migrated.parseTemporalEvent(content,base),original.parseTemporalEvent(content,base),content);
    assert.deepEqual(migrated.parseTemporalEvents(content,base),original.parseTemporalEvents(content,base),content);
    const captures=[{id:"capture",occurredAt:base.toISOString(),content}];
    assert.deepEqual(migrated.localOrganize(captures,state),original.localOrganize(captures,state),content);
  }
});

test("1.1.61 时间块、候选、建议、重算和每日小记逐操作对照",async()=>{
  const now=new Date().toISOString(),base=original.createCloudInitialState();
  base.settings.aiMode="rules";
  base.settings.codexSessionsDir=path.join(path.dirname(process.env.MAINLINE_HOST),"tests","nonexistent-fixture");
  base.captures=[{id:"cap",source:"codex",occurredAt:now,kind:"user_prompt",content:"我今天必须提交测试报告",actionable:true,status:"unprocessed",annotations:[{id:"annotation",content:"测试注释"}]}];
  base.tasks=[original.normalizeTask({id:"task",title:"测试任务",status:"active",owner:"me",sourceCaptureIds:["cap"],steps:[],createdAt:now,updatedAt:now})];
  base.days=[{date:localDate,headline:"测试",eventIds:[],sessions:[{id:"block",title:"预留活动",owner:"me",status:"planned",taskId:"",durationMinutes:30,startMinutes:1440}],updatedAt:now}];
  base.dailyTasks=[{id:"schedule-item",relatedTaskId:"",date:localDate,title:"预留活动",status:"planned",estimatedMinutes:30}];
  base.proposals=[{id:"prop",type:"task_create",status:"pending",title:"提交测试材料",detail:"测试说明",why:"根据测试记录",nextAction:"整理测试内容",owner:"me",captureIds:[],estimatedMinutes:40,steps:[],createdAt:now,requiresConfirmation:true}];
  const suggestions=original.buildTodayTodoSuggestions(base);
  assert(suggestions.length);
  const actions=[
    ...["complete","move","resize","postpone","removeToday","skip","delete","convert"].map(k=>({action:"schedule."+k,sessionId:"block",startMinutes:1410,durationMinutes:50,to:"tomorrow"})),
    ...["adoptSuggestion","dismissSuggestion"].map(k=>({action:"todayTodo."+k,suggestionId:suggestions[0].id})),
    ...["apply","defer","reject","editApply"].map(k=>({action:"proposal."+k,proposalId:"prop",patch:{title:"测试修改"}})),
    {action:"capture.annotationDelete",captureId:"cap",annotationId:"annotation"},
    {action:"capture.reanalyze",captureId:"cap"},{action:"task.reanalyze",taskId:"task"},
    {action:"plan.cancel"},{action:"timeline.rebuild"},{action:"diary.organizeInput",inputId:"diary",content:"补写合成材料"},
    {action:"codex.scanRecent"},{action:"daily.replan"},{action:"daily.runNow"}
  ];
  for(const b of actions){
    const copies=[structuredClone(base),structuredClone(base)];
    const results=await Promise.all([original,migrated].map(async(engine,i)=>{
      try {await engine.handleAction(copies[i],b);return ""}catch(e){return e.message}
    }));
    assert.equal(results[0],"",b.action+" fixture");assert.equal(results[1],"",b.action+" "+results[1]);
    assert.deepEqual(stable(copies[1]),stable(copies[0]),b.action);
  }
});

