import test from "node:test";
import assert from "node:assert/strict";
import { recommendationContext, localRecommendations, recommendationRevision, validateModelPicks } from "../runtime/app/ai/todo-recommendations.ts";
import { modelPicks } from "../runtime/app/ai/todo-recommendation-model.mjs";

const day = "2026-11-22";
const zone = "Asia/Shanghai";
const todo = (id,title,extra = {}) => ({
  id,title,entryKind:"today_todo",status:"planned",priority:"normal",date:day,
  proposedAt:day + "T03:00:00Z",comments:[],...extra,
});
const context = (dailyTasks, tasks = [], column = "*") => recommendationContext({dailyTasks,tasks},day,column,zone);
const ids = ctx => localRecommendations(ctx).map(p => p.todoId);

test("recommends an actionable first step without inventing a conference deadline or padding the list", () => {
  const ctx = context([todo("learn","有空再学习 AI",{pinned:true,priority:"high"}),
    todo("general","了解具身模型原理",{pinned:true}),todo("rss","摸透一下 RSS 怎么投稿"),todo("old","主线：完成论文 ABC")]);
  const [pick] = localRecommendations(ctx);
  assert.deepEqual(ids(ctx),["rss"]);
  assert.match(pick.nextStep,/核对投稿期限/);
  assert.doesNotMatch(pick.reason,/临近|快截止|明天/);
  assert.deepEqual(ids(context([todo("one","学习 AI")])),[]);
});

test("filters according to today's open tasks and the current column, excludes waiting tasks", () => {
  const base=todo("base","核对会议投稿要求",{todoColumn:{id:"paper"}});
  const ctx=context([base,{...base,id:"done",status:"done"},{...base,id:"future",date:"2026-11-23"},
    {...base,id:"trash",trashedAt:day},{...base,id:"deleted",deletedAt:day},{...base,id:"other",todoColumn:{id:"work"}},
    {...base,id:"waiting",title:"等待导师回复后再投稿"},{...base,id:"history",date:"2026-11-21"}],[],"paper");
  assert.deepEqual(ids(ctx),["base"]);
});

test("prioritizes known imminent deadlines and does not reinterpret relative dates on carry-over", () => {
  const ctx=context([
    todo("window","了解会议投稿流程",{pinned:true}),
    todo("deliver","今天截止提交 AI 实验报告"),
    todo("related","核对合同附件",{relatedTaskId:"contract"}),
    todo("old","明天截止提交报销表",{source:"carry_over",proposedAt:"2026-10-09T12:00:00Z"}),
    todo("scheduled","确认投稿格式",{scheduledFor:day}),
  ],[{id:"contract",dueDate:"2026-11-23"}]);
  assert.deepEqual(ids(ctx),["deliver","related"]);
  assert.equal(ctx.candidates.find(t=>t.id==="old").dueOn,"2026-10-10");
  assert.equal(ctx.candidates.find(t=>t.id==="scheduled").dueOn,"");
  assert.match(localRecommendations(ctx)[0].reason,/今天/);
  assert.equal(context([todo("note","核对证件",{comments:[{content:"明天截止",createdAt:"2026-11-21T16:30:00Z"}]})]).candidates[0].dueOn,"2026-11-23");
  assert.equal(context([todo("plan","明天提交一版初稿")]).candidates[0].dueOn,"");
});

test("varies the shortlist, deduplicates equivalent titles and considers items near the end of a long list", () => {
  const mixed=context([todo("rss","检查投稿要求"),todo("repeat","检查 投稿要求。"),todo("notice","收到申请通知"),todo("form","填写报名表")]);
  assert.equal(ids(mixed).length,3);
  const large=Array.from({length:160},(_,i)=>todo(String(i),"研究一下模型 "+i));
  const urgent=["甲","乙","丙","丁"].map((k,i)=>todo("submit"+i,"提交"+k+"项目材料，今天截止"));
  assert.equal(ids(context([...large,...urgent])).length,4);
  assert.deepEqual(ids(context(urgent.slice(0,2))),["submit0","submit1"]);
});

test("adding an ordinary action or a same-category task can change the shortlist without rotating an unchanged board", () => {
  const old = ["甲","乙","丙"].map((name, i) => todo(String(i), "核对" + name + "会议投稿要求", {proposedAt:day + "T00:15:00Z"}));
  const fresh = todo("z-last-id","把实验日志备份到移动硬盘",{proposedAt:day + "T04:10:00Z"});
  const broad = todo("z-later","学习 AI",{proposedAt:day + "T04:30:00Z",pinned:true});
  for (const title of [fresh.title,"核对丁会议投稿要求","把实验纸本送到档案室"]) {
    const records = [...old,{...fresh,title},broad];
    const shortlist = ids(context(records));
    assert.equal(shortlist[0],fresh.id);
    assert.equal(shortlist.length,3);
    assert.deepEqual(ids(context([...records].reverse())),shortlist);
  }
  const due = todo("hard","今天截止提交项目报告",{proposedAt:day + "T00:15:00Z"});
  assert.deepEqual(ids(context([...old,fresh,broad,due])),["hard",fresh.id]);
  const deferred = {...fresh,title:"不急，有空再备份实验日志",priority:"high"};
  assert.ok(!ids(context([...old,deferred])).includes(fresh.id));
});

test("freshness follows the original or latest written note, including legacy timestamps and carried rows", async () => {
  const yesterday = "2026-11-21T07:00:00Z", entered = day + "T01:00:00Z", edited = day + "T05:00:00Z";
  const legacy = todo("new","扫一扫合同并归档",{proposedAt:"invalid",createdAt:"",updatedAt:entered});
  const carry = todo("carry","整理材料清单",{source:"carry_over",proposedAt:yesterday,createdAt:edited,updatedAt:edited});
  const existing = todo("existing","核对学习用书清单",{proposedAt:yesterday,createdAt:yesterday,updatedAt:edited});
  const before = context([legacy,carry,existing]);
  assert.equal(before.candidates.find(c=>c.id==="carry").activityDay,"2026-11-21");
  assert.equal(before.candidates.find(c=>c.id==="existing").activityDay,"2026-11-21");
  assert.equal(ids(before)[0],"new");
  const after = context([legacy,{...carry,comments:[
    {content:"档案室通知，先核对纸本清单",createdAt:edited},
    {content:"旧笔记",createdAt:yesterday}
  ]},existing]);
  assert.equal(after.candidates.find(c=>c.id==="carry").note,"档案室通知，先核对纸本清单");
  assert.equal(ids(after)[0],"carry");
  const hash = ctx => recommendationRevision(JSON.stringify(ctx));
  assert.notEqual(await hash(before),await hash(after));
  assert.equal(await hash(before),await hash(context([existing,carry,legacy])));
  const noOrigin = context([{...carry,proposedAt:"",title:"明天截止提交材料"}]).candidates[0];
  assert.equal(noOrigin.activityAt,"");
  assert.equal(noOrigin.dueOn,"");
});

test("model gets only the current candidates and returns short, grounded advice; bad replies trigger local fallback", async () => {
  const ctx=context([todo("rss","摸透 RSS 怎么投稿",{sourceCaptureIds:["private-id"]}),todo("learn","学习 AI")]);
  const pick={todoId:"rss",nextStep:"到征稿页查投稿时间",reason:"先弄清时间窗口",evidence:"RSS 怎么投稿"};
  const reply=await modelPicks(ctx,{aiMode:"deepseek"},async (state,body) => {
    assert.deepEqual(Object.keys(state),["settings"]); assert.match(body.system,/JSON Schema/);
    assert.equal(JSON.parse(body.prompt).candidates.length,1);
    assert.doesNotMatch(body.prompt,/private-id|学习 AI|附件|workspaceId/);
    return {value:JSON.stringify({picks:[pick]})};
  });
  assert.deepEqual(reply,[{todoId:"rss",nextStep:pick.nextStep,reason:pick.reason}]);
  assert.deepEqual(validateModelPicks({picks:[]},ctx),[]);
  for(const patch of [{todoId:"learn"},{nextStep:"a\nb"},{evidence:"别的事项"},{reason:"12月5日截止"},{reason:"截稿在即"}]) {
    assert.equal(validateModelPicks({picks:[{...pick,...patch}]},ctx),null);
  }
  assert.equal(validateModelPicks({picks:[pick,pick]},ctx),null);
  const timed = context([todo("rss","摸透 RSS 怎么投稿"),todo("deadline","今天截止提交项目报告")]);
  assert.equal(validateModelPicks({picks:[pick]},timed),null);
  const deadlinePick = {todoId:"deadline",nextStep:"检查报告并提交",reason:"期限就在今天",evidence:"今天截止"};
  assert.equal(validateModelPicks({picks:[pick,deadlinePick]},timed),null);
  assert.deepEqual(validateModelPicks({picks:[deadlinePick,pick]},timed).map(item=>item.todoId),["deadline","rss"]);
  assert.equal(await modelPicks(ctx,{},async()=>({value:"broken JSON"})),null);
  const changed=context([todo("rss","摸透 RSS 怎么投稿",{comments:[{content:"今天截止",createdAt:day}]})]);
  assert.notEqual(await recommendationRevision(JSON.stringify(ctx)),await recommendationRevision(JSON.stringify(changed)));
});

test("model considers the full board in bounded requests and ranks batch winners together", async () => {
  const ctx=context(Array.from({length:89},(_,i)=>todo(String(i).padStart(2,"0"),"核对包裹 "+i)));
  const lengths=[];
  const picks=await modelPicks(ctx,{},async (_settings,body)=>{
    const batch=JSON.parse(body.prompt).candidates;
    lengths.push(batch.length);
    const last=batch.at(-1);
    return {value:JSON.stringify({picks:[{todoId:last.id,nextStep:"核对发货信息",reason:"有具体的核对事项",evidence:last.title}]})};
  });
  assert.deepEqual(lengths,[40,40,9,3]);
  assert.equal(picks[0].todoId,"88");
});
