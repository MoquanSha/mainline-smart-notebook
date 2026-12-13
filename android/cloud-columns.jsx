import {useState} from 'react';
import {collectColumns} from '../frontend/TodoColumns';

// Older notebooks only expose the column on each task. Keep their phone-only preferences scoped to the same owner.
const blank=()=>({columns:[],assignments:{},order:[],grouped:false});
function read(owner){
  if(!owner)return blank();
  try{return {...blank(),...JSON.parse(localStorage.getItem('android.columns.'+owner)||'{}')};}
  catch{return blank();}
}
export function assignCreatedColumn(owner,ids,column){
  const prefs=read(owner);for(const id of ids)if(id)prefs.assignments[id]=column;
  localStorage.setItem('android.columns.'+owner,JSON.stringify(prefs));
}
export function useCloudColumns(owner,remote,catalog){
  const [,render]=useState(0),[selection,setSelection]=useState({owner:'',id:'*'});
  const prefs=read(owner);
  const columns=collectColumns({settings:{todoColumns:[...prefs.columns,...(catalog||[])]},dailyTasks:remote});
  const ranks=new Map(prefs.order.map((id,i)=>[id,i]));
  columns.sort((a,b)=>(ranks.get(a.id)??columns.length)-(ranks.get(b.id)??columns.length));
  const byId=new Map(columns.map(c=>[c.id,c]));
  const filter=selection.owner===owner&&byId.has(selection.id)?selection.id:'*';
  function save(change){
    const state=read(owner);
    if(!owner)throw Error('请先登录');
    change(state);
    localStorage.setItem('android.columns.'+owner,JSON.stringify(state));render(v=>v+1);
  }
  function apply(task){
    const local=Object.hasOwn(prefs.assignments,task.id) && (!catalog || (!task.todoColumn && !task.columnAssignedAt));
    const assigned=local?prefs.assignments[task.id]:task.todoColumn?.id;
    return {...task,todoColumn:byId.get(assigned)||null};
  }
  function assign(ids,column){save(p=>{for(const id of ids){if(id)p.assignments[id]=column;}});}
  function select(id){setSelection({owner,id});}
  function moveColumn(id,target){
    const ids=columns.map(x=>x.id), from=ids.indexOf(id),to=ids.indexOf(target);
    if(from<0||to<0||from===to)return;ids.splice(from,1);ids.splice(to,0,id);save(p=>{p.order=ids;});
  }
  async function edit(action,{columnId,name,color}){
    if(action!=='todayTodo.saveColumn'||!name?.trim()||name.trim().length>32||!/^#[a-f0-9]{6}$/i.test(color))throw Error('请填写栏名并选择颜色');
    if(columns.some(c=>c.id!==columnId&&c.name===name.trim()))throw Error('已有同名分栏');
    const c={id:columnId||'todo-column-'+crypto.randomUUID(),name:name.trim(),color,updatedAt:new Date().toISOString()};
    const all=[...columns.filter(x=>x.id!==c.id),c];save(p=>{p.columns=all;});
    return {settings:{todoColumns:all},dailyTasks:[]};
  }
  const all=remote.map(apply);
  const ordered=(filter==='*'?all:all.filter(t=>t.todoColumn?.id===filter));
  if(filter==='*'&&prefs.grouped){
    const idx=new Map(columns.map((c,i)=>[c.id,i]));
    ordered.sort((a,b)=>(idx.get(a.todoColumn?.id)??columns.length)-(idx.get(b.todoColumn?.id)??columns.length));
  }
  return {all,ordered,columns,filter,assign,select,moveColumn,edit,grouped:prefs.grouped,chooseOrder:value=>save(p=>{p.grouped=value;})};
}
