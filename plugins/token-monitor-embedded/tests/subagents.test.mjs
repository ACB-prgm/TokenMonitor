import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,appendFileSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {zstdCompressSync} from 'node:zlib';
import {Collector} from '../server/dist/collector.mjs';

test('selected chat rolls up nested and compressed subagent usage without inherited or unrelated calls',async()=>{
 const home=mkdtempSync(path.join(tmpdir(),'tm-subagents-'));
 const index=new DatabaseSync(path.join(home,'state_5.sqlite'));
 const collector=new Collector(home);
 try{
  index.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,title TEXT,rollout_path TEXT); CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT PRIMARY KEY)');
  const stamp='2026-11-21T12:00:00Z';
  const line=(ordinal,type,payload)=>JSON.stringify({ordinal,type,timestamp:stamp,payload})+'\n';
  const call=(ordinal,input)=>line(ordinal,'event_msg',{type:'token_count',info:{last_token_usage:{input_tokens:input,cached_input_tokens:0,cache_write_input_tokens:0,output_tokens:10,reasoning_output_tokens:0}}});
  const context=line(4,'turn_context',{model:'gpt-6.1-sol',service_tier:'standard'});
  const fixture=(id,parent,input,compression=false,headerParent=parent)=>{
   const file=path.join(home,id+'.jsonl');
   const source=parent?{subagent:{thread_spawn:{parent_thread_id:headerParent}}}:'cli';
   const records=line(0,'session_meta',{id,source,subagent_history_start_ordinal:4})+call(2,9999)+context+call(6,input)+call(6,input);
   writeFileSync(compression?file+'.zst':file,compression?zstdCompressSync(records):records);
   index.prepare('INSERT INTO threads VALUES (?,?,?)').run(id,id,file);
   if(parent)index.prepare('INSERT INTO thread_spawn_edges VALUES (?,?)').run(parent,id);
   return file;
  };
  fixture('root',null,100);
  const child=fixture('child','root',300);
  fixture('nested','child',600,true);
  fixture('spoof','root',800,false,'wrong');
  fixture('other','unrelated',999);
  const {state}=await collector.request('state',{taskId:'root'});
  assert.equal(state.callCount,2);
  assert.equal(state.threadCallCount,4);
  assert.equal(state.usage.input,10999);
  assert.equal(state.usage.output,40);
  assert.equal(state.usage.models.includes('gpt-6.1-sol'),true);
  assert.deepEqual(state.delegated,{calls:2,agents:2,input:900,partial:true});
  assert.equal(collector.store.resolve('child'),undefined);
  appendFileSync(child,call(7,150));
  const changed=await collector.request('state',{taskId:'root'});
  assert.equal(changed.state.usage.input,11149);
  assert.equal(changed.state.delegated.calls,3);
 }finally{collector.close();index.close();rmSync(home,{recursive:true,force:true});}
});

test('the parse budget rotates under steady appends and drops replaced deferred transcripts',async()=>{
 const home=mkdtempSync(path.join(tmpdir(),'tm-subagent-rotation-'));
 const index=new DatabaseSync(path.join(home,'state_5.sqlite'));
 const collector=new Collector(home);
 try{
  index.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,title TEXT,rollout_path TEXT); CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT PRIMARY KEY)');
  const parent='root',children=['a','b','c','d','e'];
  const file=id=>path.join(home,id+'.jsonl');
  const line=(ordinal,type,payload)=>JSON.stringify({ordinal,type,timestamp:new Date(1795250000000+ordinal*1000).toISOString(),payload})+'\n';
  const header=(id,owner)=>line(0,'session_meta',{id,source:owner?{subagent:{thread_spawn:{parent_thread_id:owner}}}:'cli',subagent_history_start_ordinal:1});
  const call=ordinal=>line(ordinal,'event_msg',{type:'token_count',info:{last_token_usage:{input_tokens:100,cached_input_tokens:0,cache_write_input_tokens:0,output_tokens:1}}});
  writeFileSync(file(parent),header(parent));
  index.prepare('INSERT INTO threads VALUES (?,?,?)').run(parent,parent,file(parent));
  for(const id of children){
   writeFileSync(file(id),header(id,parent)+line(1,'turn_context',{model:'gpt-6.1-sol'})+call(2));
   index.prepare('INSERT INTO threads VALUES (?,?,?)').run(id,id,file(id));
   index.prepare('INSERT INTO thread_spawn_edges VALUES (?,?)').run(parent,id);
  }
  const poll=async()=>(await collector.request('state',{taskId:parent})).state.delegated;
  assert.deepEqual(await poll(),{calls:4,agents:4,input:400,partial:true});
  for(const id of children.slice(0,4))appendFileSync(file(id),call(3));
  assert.deepEqual(await poll(),{calls:8,agents:5,input:800,partial:true});
  // Four growing children use the next budget. The deferred fifth child's replacement is unverified.
  for(const id of ['d','e','a','b'])appendFileSync(file(id),call(4));
  writeFileSync(file('replacement'),header('c','other')+call(2)+call(3)+call(4));
  renameSync(file('replacement'),file('c'));
  assert.deepEqual(await poll(),{calls:11,agents:4,input:1100,partial:true});
  assert.deepEqual(await poll(),{calls:11,agents:4,input:1100,partial:true});
 }finally{collector.close();index.close();rmSync(home,{recursive:true,force:true});}
});
