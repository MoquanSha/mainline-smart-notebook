// Only the HBuilder preview includes this file. It contains synthetic notes.
(() => {
  const dt=new Date();
  const day=`${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`;
  const tmr=new Date(dt.getFullYear(),dt.getMonth(),dt.getDate()+1);
  const tomorrow=`${tmr.getFullYear()}-${String(tmr.getMonth()+1).padStart(2,'0')}-${String(tmr.getDate()).padStart(2,'0')}`;
  const stamp=new Date().toISOString();
  const cols=[
    {id:'todo-column-research',name:'技术阅读',color:'#5267c5',updatedAt:stamp},
    {id:'todo-column-plan',name:'长期目标',color:'#25866c',updatedAt:stamp},
    {id:'todo-column-dev',name:'项目开发',color:'#267f9c',updatedAt:stamp},
    {id:'todo-column-life',name:'生活与日程',color:'#b35475',updatedAt:stamp},
  ];
  const start=[
    ['整理分布式同步一致性读物笔记',0,true,true,[{id:'c1',content:'重点核对离线增量重放与冲突合并边界。',createdAt:stamp}]],
    ['跟进本周开源仓库里程碑与文档评审',1,true,false,[]],
    ['主线笔记安卓端体验打磨与打包',2,false,false,[]],
    ['核对周末出行车次与行李清单',3,false,true,[]],
    ['留十分钟复盘今天主线进度',-1,false,false,[]],
    ['整理下周技术分享的三张架构示意图',0,false,false,[]],
    ['买一份新的咖啡豆与滤纸',3,false,false,[]],
    ['随手记下的灵感待整理',-1,false,false,[]],
  ].map(([title,c,pinned,carried,comments],i)=>({collection:'daily_tasks',document:{id:'preview-todo-'+i,entryKind:'today_todo',title,date:day,status:'planned',sortRank:100-i,pinned,carriedFromId:carried?'prev-'+i:'',version:1,createdAt:stamp,updatedAt:stamp,comments,...(cols[c]?{todoColumn:cols[c]}:{})}}));
  start.push({collection:'daily_tasks',document:{id:'preview-sched-1',entryKind:'today_todo',title:'预约：提交阶段性项目复盘总结',date:tomorrow,status:'planned',sortRank:50,pinned:false,version:1,createdAt:stamp,updatedAt:stamp,comments:[],todoColumn:cols[0]}});
  start.push({collection:'daily_tasks',document:{id:'preview-done-1',entryKind:'today_todo',title:'把快递寄走并核对单号',date:day,status:'done',completedAt:stamp,sortRank:10,pinned:false,version:2,createdAt:stamp,updatedAt:stamp,comments:[],todoColumn:cols[3]}});
  start.push({collection:'captures',document:{id:'preview-journal',entryKind:'journal_entry',source:'manual',journalDate:day,occurredAt:stamp,createdAt:stamp,updatedAt:stamp,journalTitle:'手机端单手操作的三个关键点',rawContent:'大拇指自然覆盖屏幕下半区，高频新增和确认动作放在底部抽屉会顺手很多，顶栏只保留状态与低频入口。',version:1}});
  const yst=new Date(dt.getFullYear(),dt.getMonth(),dt.getDate()-1);
  const yesterday=`${yst.getFullYear()}-${String(yst.getMonth()+1).padStart(2,'0')}-${String(yst.getDate()).padStart(2,'0')}`;
  start.push({collection:'day_records',document:{
    id:'day_'+day,
    date:day,
    headline:'多端同步联调、低内存收敛与文档整理',
    synthesisSource:'llm',
    synthesisUpdatedAt:stamp,
    summary:'桌面原生宿主：用系统原生 WebView 替代内嵌浏览器内核，收敛前后台常驻内存占用并补齐离线同步回归测试。\n\n移动端体验：打磨单手输入抽屉、分栏自动归类与深浅色状态栏联动，确保离线与云端双模式切换顺畅。\n\n日常事务：完成阶段性文档归档与环境依赖清理，确认各项自动化测试通过。',
    tomorrowNote:'推进正式版安装包构建与发布说明核对',
    periods:[
      {id:'p1',date:day,startTime:'10:15',endTime:'12:30',status:'completed',title:'桌面端离线同步回归测试',summary:'覆盖多账号隔离、断网重连重放与凭据失效保护分支。',outcomes:['完成同步引擎与多账号切换集成测试','收敛后台进程堆内存上限'],remaining:[]},
      {id:'p2',date:day,startTime:'14:00',endTime:'16:40',status:'in_progress',title:'移动端交互与分栏打磨',summary:'优化底部抽屉输入手势、自动分栏匹配与语音导入状态提示。',outcomes:['补齐分栏排序同步与无分栏筛选'],remaining:['在真机上复核弱网重连提示']},
      {id:'p3',date:day,startTime:'16:50',endTime:'17:45',status:'completed',title:'开源版配置脱敏与文档梳理',summary:'抽离云环境本地覆盖配置，整理跨平台构建与自托管部署说明。',outcomes:['提供本地配置示例模板与构建脚本自检'],remaining:[]}
    ],
    updatedAt:stamp,
    version:1,
    manualInputs:[]
  }});
  start.push({collection:'day_records',document:{
    id:'day_'+yesterday,
    date:yesterday,
    headline:'主线笔记安卓版重构与签名发包',
    synthesisSource:'llm',
    synthesisUpdatedAt:stamp,
    summary:'安卓端重构（Gemini）：补齐自动分栏匹配、无分栏筛选、底部抽屉与深色主题，完成五轮盲审打磨并本地签名打包。',
    periods:[],
    updatedAt:stamp,
    version:1,
    manualInputs:[]
  }});
  const dbkey='mainline.hbuilder.fixture.v6.'+day;
  let changes=JSON.parse(localStorage.getItem(dbkey)||'null')||start;
  const workspaceId='hbuilder-sample', demo={status:'authenticated',userId:'hbuilder-sample-user',workspaceId,csrfToken:'hbuilder-local',
    authMethod:'wechat',expiresAt:new Date(Date.now()+86400000).toISOString(),capabilities:{email:false,wechat:true}};
  let catalog=JSON.parse(localStorage.getItem(dbkey+'.columns')||'null')||cols;
  let columnOrder=JSON.parse(localStorage.getItem(dbkey+'.order')||'null')||{userId:demo.userId,workspaceId,version:1,columns:cols};
  let authenticated=true, pending=false;
  const json=(data,status=200)=>Promise.resolve(new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}}));
  const append=(collection,doc)=>{const document={...doc,updatedAt:new Date().toISOString(),version:changes.length+1};
    changes.push({collection,document});localStorage.setItem(dbkey,JSON.stringify(changes));return document;};
  const latest=(c,id)=>changes.filter(x=>x.collection===c&&x.document.id===id).at(-1)?.document;
  const uid=()=>crypto.randomUUID();
  const original=window.fetch.bind(window);
  window.fetch=async(input,options={})=>{
    const u=new URL(typeof input==='string'?input:input.url,location.href);
    if(!u.pathname.includes('/api/')&&!u.pathname.endsWith('/android-wechat-code')){
      if(u.origin===location.origin)return original(input,options);
      throw Error('HBuilder preview is local');
    }
    if(u.pathname.endsWith('/auth/session'))return json(authenticated?demo:{status:'anonymous',capabilities:demo.capabilities});
    if(u.pathname.endsWith('/auth/logout')){authenticated=false;return json({status:'anonymous'});}
    if(u.pathname.endsWith('/android-wechat-code')||u.pathname.endsWith('/auth/qr')){pending=true;return json({status:'waiting',loginMode:'open_platform',loginUrl:'https://example.invalid/preview',expiresAt:demo.expiresAt,retryAfterMs:100});}
    if(u.pathname.endsWith('/auth/qr/poll')&&pending){authenticated=true;pending=false;return json(demo);}
    if(!authenticated)return json({error:'SESSION_INVALID'},401);
    const {action,payload:p={}}=JSON.parse(options.body||'{}');let data={};
    if(action==='sync.snapshot')data={streamProtocol:2,syncWorkspaceId:workspaceId,date:day,sequence:changes.length,todoColumns:catalog,columnOrder};
    else if(action==='sync.historyPage'||action==='sync.changes'){const head=action==='sync.historyPage';data={records:head?changes:changes.slice(p.after||0),nextCursor:{workspaceId,[head?'changeAfter':'through']:changes.length},hasMore:false};}
    else if(action==='todayTodo.saveColumn'){catalog=[...catalog.filter(c=>c.id!==p.columnId),{id:p.columnId,name:p.name,color:p.color,updatedAt:new Date().toISOString()}];localStorage.setItem(dbkey+'.columns',JSON.stringify(catalog));data={columns:catalog};}
    else if(action==='todayTodo.reorderColumns'){columnOrder={...columnOrder,version:columnOrder.version+1,columns:p.columns};localStorage.setItem(dbkey+'.order',JSON.stringify(columnOrder));data={columnOrder};}
    else if(action==='todayTodo.add'){const titles=p.splitMode==='single'?[String(p.content||'').trim()].filter(Boolean):String(p.content||'').split(/\n+/).map(t=>t.trim()).filter(Boolean);const created=titles.map(title=>append('daily_tasks',{id:uid(),entryKind:'today_todo',date:p.date||day,title,status:'planned',comments:[],sortRank:Date.now(),todoColumn:p.todoColumn||null}));data={created};}
    else if(action==='todayTodo.reorder' && Array.isArray(p.orderedIds)){
      const total = p.orderedIds.length;
      p.orderedIds.forEach((id, idx) => {
        const cur = latest('daily_tasks', id);
        if (cur) append('daily_tasks', { ...cur, sortRank: (total - idx) * 10 });
      });
      data={ok:true};
    }
    else if(p.todoId&&action?.startsWith('todayTodo.')){const t={...latest('daily_tasks',p.todoId)};switch(action){
      case 'todayTodo.complete':t.status='done';t.completedAt=stamp;break;case 'todayTodo.reopen':t.status='planned';break;case 'todayTodo.setPin':t.pinned=p.pinned;break;
      case 'todayTodo.delete':t.trashedAt=stamp;break;case 'todayTodo.defer':t.date=new Date(Date.now()+115200000).toISOString().slice(0,10);break;
      case 'todayTodo.assignColumn':t.todoColumn=p.todoColumn;t.columnAssignedAt=new Date().toISOString();break;
      case 'todayTodo.commentAdd':t.comments=[...(t.comments||[]),{id:uid(),content:p.content,createdAt:stamp}];break;
      case 'todayTodo.commentDelete':t.comments=(t.comments||[]).filter(c=>c.id!==p.commentId);break;
      default:return json({error:'PREVIEW_ONLY'},400);}
      append('daily_tasks',t);}
    else if(action==='journal.create'){const doc=append('captures',{id:uid(),entryKind:'journal_entry',source:'manual',createdAt:stamp,occurredAt:stamp,journalDate:p.date||day,rawContent:p.content,journalTitle:p.content.slice(0,22),...(p.favorite?{favoritedAt:stamp}:{})});data={id:doc.id};}
    else if(['capture.setFavorite','capture.hide','capture.restoreHidden','journal.append','journal.delete'].includes(action)){
      const current=latest('captures',p.entryId||p.id);
      if(!current||current.trashedAt)return json({error:'NOT_FOUND'},404);
      if(p.baseVersion!==undefined && p.baseVersion!==current.version)return json({error:'SYNC_CONFLICT'},409);
      const note={...current}, now=new Date().toISOString();
      switch(action){
        case 'capture.setFavorite':note.favoritedAt=p.favorited?now:null;if(p.favorited)note.hiddenAt=null;break;
        case 'capture.hide':if(!note.favoritedAt)note.hiddenAt=now;break;
        case 'capture.restoreHidden':note.hiddenAt=null;break;
        case 'journal.append':{
          const notes=note.journalSupplements||[];
          if(!notes.some(row=>row.id===p.supplementId))note.journalSupplements=[...notes,{id:p.supplementId,content:p.content,createdAt:now}];
          break;
        }
        case 'journal.delete':note.trashedAt=now;note.purgeAt=new Date(Date.now()+15*86400000).toISOString();break;
      }
      data=append('captures',note);
    }
    else if(action==='diary.appendInput'){const id='day_'+(p.date||day),prev=latest('day_records',id)||{id,date:p.date||day};append('day_records',{...prev,summary:p.content,manualInputs:[...(prev.manualInputs||[]),{id:uid(),content:p.content,createdAt:stamp}]});}
    else if(action==='trash.list'){
      const captures=new Map(changes.filter(row=>row.collection==='captures').map(row=>[row.document.id,row.document]));
      data={items:[...captures.values()].filter(note=>note.trashedAt && (!note.purgeAt||Date.parse(note.purgeAt)>Date.now()))
        .map(note=>({...note,entityType:'journal_entry',title:note.journalTitle||note.rawContent}))};
    }
    else if(action==='trash.restore'&&p.entityType==='journal_entry'){
      const note=latest('captures',p.id);
      if(!note?.trashedAt||note.trashedAt!==p.expectedTrashedAt||note.version!==p.baseVersion||Date.parse(note.purgeAt)<=Date.now())return json({error:'RESTORE_CONFLICT'},409);
      data=append('captures',{...note,trashedAt:null,purgeAt:null});
    }
    else if(['organization.review','proposal.list','journal.overview'].includes(action))data={items:[],proposals:[]};
    else if(action?.endsWith('.organizationStep'))data={organizationPending:false};
    else return json({error:'PREVIEW_ONLY'},400);
    return json({ok:true,data});
  };
})();
