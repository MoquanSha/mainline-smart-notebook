import test from 'node:test';
import assert from 'node:assert/strict';
import {AccountGate, ownerOf, validatePage} from './cloud-session.mjs';
const account = (name,method='wechat') => ({status:'authenticated', userId:'user-'+name, workspaceId:'workspace-'+name,
  csrfToken:'csrf-'+name, expiresAt:new Date(Date.now()+86400000).toISOString(), authMethod:method});
const memory = () => {const m=new Map();return {getItem:k=>m.get(k)||null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k),values:()=>[...m.values()]};};
test('a bound WeChat and email identity share the workspace and cached records; a different member does not',async()=>{
  const store=memory(), gate=new AccountGate(store,async()=>{});
  const first=gate.activate(account('A')), email=gate.activate(account('A','email'));
  assert.equal(first.owner,email.owner);assert.equal(ownerOf(gate.offline()),first.owner);
  assert.equal(store.values().some(v=>v.includes('csrf-A')),false);
  assert.notEqual(ownerOf({...account('A'),userId:'another'}),first.owner);
});
test('pending A request cannot start or commit under B; rejected remotely changed sessions never replay',async()=>{
  let finish, server=account('A');const sent=[];
  const gate=new AccountGate(memory(),async(path,data,csrf)=>{
    if(path.endsWith('/session'))return server;
    sent.push(csrf);await new Promise(resolve=>{finish=resolve;});return {data:{}};
  });
  const a=gate.activate(server);const call=gate.action(a,'journal.create',{},'one');
  server=account('B');gate.activate(server);finish();await assert.rejects(call,{code:'ACCOUNT_CHANGED'});
  await assert.rejects(gate.action(a,'journal.create',{},'two'),{code:'ACCOUNT_CHANGED'});
  assert.deepEqual(sent,['csrf-A']);
  const b=gate.lease(); server=account('A');await assert.rejects(gate.verify(b),{code:'SESSION_INVALID'});
});
test('offline cold start and offline sign-out fence survive restart; old cookie must be revoked before B login',async()=>{
  let online=false, server=account('A');const store=memory(), paths=[];
  const transport=async(path,data,csrf)=>{
    if(!online)throw Object.assign(new Error('offline'),{code:'OFFLINE'});
    paths.push(path);if(path.endsWith('/session'))return server;
    if(path.endsWith('/logout')){assert.equal(csrf,'csrf-A');server={status:'anonymous'};return server;}
  };
  let gate=new AccountGate(store,transport);gate.activate(server);
  gate=new AccountGate(store,transport);
  const offlineLease=gate.activate(gate.offline(),false);
  await assert.rejects(gate.action(offlineLease,'journal.create'),{code:'OFFLINE'});
  gate.lock();await assert.rejects(gate.finishLogout(),{code:'OFFLINE'});
  gate=new AccountGate(store,transport);assert.equal(gate.offline(),null);
  assert.throws(()=>gate.activate(account('B')),{code:'ACCOUNT_CHANGED'});
  online=true;await gate.finishLogout();gate.activate(account('B'));
  assert.deepEqual(paths,['/api/auth/session','/api/auth/logout']);assert.equal(ownerOf(gate.offline()),ownerOf(account('B')));
});
test('reconnect and email sign-in share one pending revocation before opening the next account',async()=>{
  let finishSession;
  const paths=[];
  const gate=new AccountGate(memory(),async path=>{
    paths.push(path);
    if(path.endsWith('/session'))return new Promise(resolve=>{finishSession=resolve;});
    return {status:'anonymous'};
  });
  gate.activate(account('A'));
  gate.lock();
  const reconnect=gate.finishLogout(), login=gate.finishLogout();
  assert.equal(gate.isLocked(),true);
  finishSession(account('A'));
  await Promise.all([reconnect,login]);
  assert.deepEqual(paths,['/api/auth/session','/api/auth/logout']);
  assert.equal(gate.activate(account('B')).owner,ownerOf(account('B')));
});
test('workspace delimiters cannot collide; foreign rows and expired offline credentials are refused',()=>{
  assert.notEqual(ownerOf({...account('A'),userId:'a:b',workspaceId:'c'}),ownerOf({...account('B'),userId:'a',workspaceId:'b:c'}));
  assert.throws(()=>validatePage({records:[{document:{id:'x',workspaceId:'B'}}]},'A'));
  const gate=new AccountGate(memory(),async()=>{});gate.activate({...account('A'),expiresAt:new Date(0).toISOString()});
  assert.equal(gate.offline(),null);
});

