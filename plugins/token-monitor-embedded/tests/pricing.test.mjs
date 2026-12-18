import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {build} from 'esbuild';

const result=await build({logOverride:{'empty-import-meta':'silent'},stdin:{resolveDir:fileURLToPath(new URL('..',import.meta.url)),contents:`
 export {PricingCache,bundledSnapshot} from './server/src/pricing-cache';
 export {bundledCatalog,parseCatalog} from './server/src/pricing';
 export {price,inputCost,estimateCompactionValue} from './server/src/metrics';
 export {TelemetryStore,Collector} from './server/src/collector';
 export {EfficiencyStore} from './server/src/efficiency';
`},bundle:true,platform:'node',format:'cjs',write:false});
const mod={exports:{}};
new Function('require','module','exports',result.outputFiles[0].text)(createRequire(import.meta.url),mod,mod.exports);
const {PricingCache,bundledSnapshot,bundledCatalog,parseCatalog,price,inputCost,estimateCompactionValue,TelemetryStore,Collector,EfficiencyStore}=mod.exports;
const host='https://raw.githubusercontent.com/ACB-prgm/TokenMonitor/main/pricing.json';
const promotion='2027-03-01T08:00:00Z';
const stamp='2026-11-18T00:00:00Z';
const sample={timestamp:stamp,model:'gpt-6.2-astra',input:100000,cached:0,cacheWrite:0,output:0,cachedRecorded:true,cacheWriteRecorded:true,outputRecorded:true};
const catalogResponse=(catalog,etag='"example"')=>new Response(JSON.stringify(catalog),{headers:{etag}});
function fixture(t){
 const home=mkdtempSync(path.join(tmpdir(),'tm-pricing-'));
 t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
 return home;
}

test('catalog resolves recorded date, aliases, tiers, context, region and promotions',()=>{
 const {rates}=bundledSnapshot.pricing;
 assert.equal(rates('gpt-6.2-astra','ultrafast',272000,false,'2027-03-01T07:59:59Z').input,24);
 assert.equal(rates('gpt-6.2-astra','ultrafast',272001,false,promotion).input,96);
 assert.equal(rates('gpt-6.2-astra','flex',272000,false,stamp),undefined);
 assert.equal(rates('gpt-6.2-astra','priority',1,false,stamp).input,16);
 assert.equal(rates('gpt-5.5','fast',272001,false,stamp),undefined);
 assert.equal(rates('gpt-5.5','standard',272001,true,stamp).cached,1.1);
 assert.deepEqual(rates('gpt-5.6',undefined,272000,false,'2026-11-30T23:59:59.999Z'),{input:4,cached:.4,write:5,output:20});
 const solBaseline='2026-12-01T00:00:00Z';
 assert.deepEqual(rates('gpt-5.6',undefined,272000,false,solBaseline),{input:5,cached:.5,write:6.25,output:30});
 assert.deepEqual(rates('gpt-5.6-sol','standard',272001,false,solBaseline),{input:10,cached:1,write:12.5,output:45});
 assert.deepEqual(rates('gpt-5.6-sol','batch',272001,false,solBaseline),{input:5,cached:.5,write:6.25,output:22.5});
 assert.deepEqual(rates('gpt-5.6-sol','flex',272000,false,solBaseline),{input:2.5,cached:.25,write:3.125,output:15});
 assert.deepEqual(rates('gpt-5.6-sol','priority',272001,false,solBaseline),{input:20,cached:2,write:25,output:90});
 assert.equal(price({...sample,timestamp:'2026-11-16T23:59:59Z'}).total,undefined);
 assert.equal(price({...sample,model:'gpt-5.5-pro'}).total,3);
 assert.equal(price({...sample,model:'gpt-5.5-pro',cached:1}).total,undefined);
 assert.equal(inputCost({...sample,cached:10000,cacheWrite:10000}),.744);
 const forecast={model:sample.model,serviceTier:'ultrafast',currentInput:100000,growthPerCall:2000,typicalOutput:2000};
 const before=estimateCompactionValue(forecast,bundledSnapshot.pricing,Date.parse(promotion)-1);
 const after=estimateCompactionValue(forecast,bundledSnapshot.pricing,Date.parse(promotion));
 assert.equal(after.compactionOverheadUsd,before.compactionOverheadUsd*2);
});

test('GPT-6.3 Astra prices recorded calls from launch in its published tiers',()=>{
 const {rates,hasModel}=bundledSnapshot.pricing;
 const model='gpt-6.3-astra',timestamp='2026-12-11T00:00:00Z';
 assert.equal(hasModel(model),true);
 assert.equal(rates(model,'standard',272000,false,'2026-12-10T23:59:59.999Z'),undefined);
 const expected={
  standard:[{input:8,cached:.4,write:10,output:40},{input:16,cached:.8,write:20,output:60}],
  batch:[{input:4,cached:.2,write:5,output:20},{input:8,cached:.4,write:10,output:30}],
  fast:[{input:16,cached:.8,write:20,output:80},{input:32,cached:1.6,write:40,output:120}],
 };
 for(const [tier,[short,long]] of Object.entries(expected)){
  assert.deepEqual(rates(model,tier,272000,false,timestamp),short);
  assert.deepEqual(rates(model,tier,272001,false,timestamp),long);
 }
 assert.deepEqual(rates(model,'priority',272000,false,timestamp),expected.fast[0]);
 for(const tier of ['flex','ultrafast'])assert.equal(rates(model,tier,272000,false,timestamp),undefined);
 const regional=rates(model,'standard',272000,true,timestamp);
 assert.equal(regional.input,8.8);
 assert.equal(regional.output,44);
 const usage={...sample,model,timestamp,input:10000,cached:2000,cacheWrite:1000,output:1000};
 assert.ok(Math.abs(price(usage).total-.1068)<1e-12);
 assert.ok(Math.abs(price({...usage,serviceTier:'fast'}).total-.2136)<1e-12);
 assert.ok(Math.abs(price({...usage,serviceTier:'batch'}).total-.0534)<1e-12);
 const [schedule]=bundledCatalog.models[model];
 for(const [tier,[short,long]] of Object.entries({standard:[20,40],batch:[10,20],fast:[40,80]})){
  assert.equal(schedule.tiers[tier].base.cacheWrite12h,short);
  assert.equal(schedule.tiers[tier].longContext.rates.cacheWrite12h,long);
 }
 assert.deepEqual(schedule.backgroundCompletionWindowMultipliers,{'2h':.7,'8h':.6});
});

test('cache validates and atomically publishes one conditional request per cooldown',async t=>{
 const home=fixture(t);let time=0,respond;
 const cache=new PricingCache(home,async (url,options)=>{
  assert.equal(url,host);assert.equal(options.redirect,'error');assert.ok(options.signal);
  throw Error('offline');
 },()=>time);
 assert.equal(cache.snapshot().origin,'bundled');
 await cache.refresh();assert.equal(cache.snapshot().origin,'bundled');
 time+=300000;
 // The first successful fetch still has no validator.
 const ready=new PricingCache(home,async (url,opts)=>{
  assert.equal(url,host);assert.deepEqual(opts.headers,{});
  return new Promise(resolve=>{respond=resolve;});
 },()=>time);
 const catalog=structuredClone(bundledCatalog);
 catalog.models['gpt-6.2-astra'][0].tiers.standard.base.input=7;
 const pending=ready.refresh();assert.equal(ready.refresh(),pending);
 let otherRequests=0;
 const other=new PricingCache(home,async()=>{otherRequests++;return new Response(null,{status:304});},()=>time);
 await other.refresh();assert.equal(otherRequests,0);
 assert.equal(ready.snapshot().origin,'bundled');
 respond(catalogResponse(catalog));await pending;
 const committed=ready.snapshot();assert.equal(committed.origin,'cached');
 assert.notEqual(committed.basis,bundledSnapshot.basis);
 await ready.refresh();assert.equal(ready.snapshot(),committed);
 let conditionalRequests=0;
 let next=(url,opts)=>{
  conditionalRequests++;
  assert.equal(url,host);assert.deepEqual(opts.headers,{'If-None-Match':'"example"'});
  return new Response(null,{status:304});
 };
 const restarted=new PricingCache(home,(...args)=>next(...args),()=>time);
 assert.equal(restarted.snapshot().basis,committed.basis);
 time+=300000;await restarted.refresh();assert.equal(conditionalRequests,1);
 const validFile=path.join(home,'token-monitor-embedded','pricing','catalog.json');
 const original=readFileSync(validFile,'utf8');
 for(const malformed of [
  {schemaVersion:2},
  {...catalog,aliases:{broken:'unknown'}},
  {...catalog,models:{test:[...catalog.models['gpt-6.2-astra']].reverse()}},
  {...catalog,models:{test:[{...catalog.models['gpt-6.2-astra'][0],tiers:{standard:{base:{input:-1,output:2}}}}]}},
 ]){
  assert.throws(()=>parseCatalog(malformed));
  time+=300000;next=()=>catalogResponse(malformed);await restarted.refresh();
  assert.equal(restarted.snapshot().basis,committed.basis);
 }
 time+=300000;next=()=>new Response('x'.repeat(256*1024+1));await restarted.refresh();
 assert.equal(readFileSync(validFile,'utf8'),original);
 time+=300000;catalog.verifiedAt='2026-11-19';next=()=>catalogResponse(catalog);await restarted.refresh();
 assert.equal(restarted.snapshot().basis,committed.basis);
 assert.equal(restarted.snapshot().pricing.verifiedAt,'2026-11-19');
});

test('live and saved costs adopt a new pricing basis with staged replay',async t=>{
 const home=fixture(t),dir=path.join(home,'sessions'),file=path.join(dir,'chat.jsonl');
 mkdirSync(dir);
 const serialize=x=>JSON.stringify(x);
 writeFileSync(file,[
  {type:'session_meta',payload:{id:'chat',source:'cli'}},
  {type:'turn_context',timestamp:stamp,payload:{model:sample.model}},
  {type:'event_msg',timestamp:stamp,payload:{type:'token_count',info:{last_token_usage:{input_tokens:sample.input,cached_input_tokens:0,cache_write_input_tokens:0,output_tokens:0}}}},
 ].map(serialize).join('\n')+'\n');
 const store=new TelemetryStore(home),history=new EfficiencyStore(home);
 try {
  assert.equal(await store.record({session_id:'chat',transcript_path:file,hook_event_name:'Stop'}),true);
  const now=Date.parse(stamp)+1000,records=[{id:'chat',file}];
  await history.scan(home,records,true,now);
  assert.equal(store.snapshot('chat',now).usage.cost,.8);
  assert.equal(history.snapshot('chat',now).thread.cost,.8);
  const catalog=structuredClone(bundledCatalog);
  catalog.models[sample.model][0].tiers.standard.base.input=7;
  let tick=0;
  const cache=new PricingCache(home,async()=>catalogResponse(catalog),()=>tick);
  await cache.refresh();
  assert.equal(await cache.write(bundledSnapshot,()=>assert.fail('stale basis write')),undefined);
  assert.equal(history.snapshot('chat',now).comparisonReady,false);
  assert.equal(store.snapshot('chat',now).usage.cost,.7);
  await history.scan(home,records,true,now+1000);
  assert.equal(history.snapshot('chat',now+1000).thread.cost,.7);
  assert.equal(history.snapshot('chat',now+1000).comparisonReady,true);

  rmSync(file);
  // An orphaned summary without retained numeric detail keeps its committed value.
  history.storage.statement("DELETE FROM history_samples WHERE source='chat'").run();
  catalog.models[sample.model][0].tiers.standard.base.input=6;
  tick+=300000;await cache.refresh();
  await history.scan(home,[],true,now+2000);
  const frozen=history.snapshot('chat',now+2000);
  assert.equal(frozen.thread.cost,.7);
  assert.equal(frozen.threadPricingCurrent,false);
  assert.equal(frozen.comparisonReady,false);
 }finally{store.close();history.close();}
});


test('selected unknown models trigger a retry after the startup cooldown',async t=>{
 const home=fixture(t);
 const collector=new Collector(home,{touch(){},snapshot(){return {};},close(){}});
 try {
  collector.store.allowanceFiles=()=>[];
  let model='gpt-6.2-astra',tick=0,checks=0;
  collector.store.snapshot=()=>({available:true,model});
  collector.store.pricing=new PricingCache(home,async()=>{checks++;return new Response(null,{status:304});},()=>tick);
  collector.refreshPricing();
  await collector.store.pricing.refresh();
  assert.equal(checks,1);
  tick+=300000;
  await collector.request('state',{taskId:'chat'});
  assert.equal(checks,1);
  model='new-unlisted-model';
  await collector.request('state',{taskId:'chat'});
  await collector.store.pricing.refresh();
  assert.equal(checks,2);
  await collector.request('state',{taskId:'chat'});
  assert.equal(checks,2);
 }finally{collector.close();}
});
