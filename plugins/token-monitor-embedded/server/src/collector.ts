import {BridgeUsage} from './bridge-usage.js';
import {estimateTurnPayback} from './turns.js';
import {CatalogueAllowances,chooseAllowances} from './allowances.js';
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync,readdirSync,lstatSync,existsSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {acceptedTranscript,atomicJSON,codexHome,stateRoot,validID,withStateLock} from './platform.js';
import {cleanTitle,price,ThreadUsage,type RecordValue} from './metrics.js';
import {TelemetryParser} from './parser.js';
import {ThreadDiscovery} from './discovery.js';
import {JSONLTail} from './tail.js';
import {HistoryClient} from './history-client.js';
import {HistoryDatabase} from './history-database.js';
import {importHistory,type HistoryFile} from './history-import.js';
import type {Efficiency} from './efficiency.js';
import {PricingCache,type PricingSnapshot} from './pricing-cache.js';
import {performance} from 'node:perf_hooks';
import {PersonalGrowthHistory} from './growth-history.js';
import {SubagentUsage} from './subagents.js';
type Session={session_id:string;transcript_path:string;title?:string;cwd?:string;model?:string;turn_id?:string;hook_event_name?:string;ended?:boolean;updated_at?:string};
type Hook={sequence:string;session:Session};
type Entry={pricingBasis:string;parser:TelemetryParser;tail:JSONLTail;path:string;session:Session;touched:number};
const events=new Set(['SessionStart','UserPromptSubmit','Stop','SessionEnd','PreCompact','PostCompact']);
export class TelemetryStore {
  private scannedPricingBasis?:string;
  readonly pricing:PricingCache;
  private entries=new Map<string,Entry>();
  private growthHistory:PersonalGrowthHistory;
  private indexFile?:string;
  private subagents:SubagentUsage;
  efficiency?:HistoryClient;
  readonly discovery:ThreadDiscovery;
  indexStatus="unavailable";
  private catalogueRows?:RecordValue[];
  private catalogueCache?:{key:string;rowsById:Map<any,RecordValue>;items:Map<string,{id:string;title:string;workspace?:string;archived?:boolean;updated:number}>};
  private saved=new Map<string,{id:string;title:string;workspace?:string}>();
  private indexed=new Map<string,RecordValue>();
  constructor(readonly home=codexHome()){this.pricing=new PricingCache(home);this.growthHistory=new PersonalGrowthHistory(home);this.discovery=new ThreadDiscovery(home);this.subagents=new SubagentUsage(home);}
  private hookFile(id?:string){return id?path.join(stateRoot(this.home),'tasks',id+'.json'):path.join(stateRoot(this.home),'latest-hook.json');}
  hook(id?:string):Hook|undefined {if(id!=null&&!validID(id))return;try{
    const file=this.hookFile(id),s=lstatSync(file);if(!s.isFile()||s.size>=65536)return;
    const record=JSON.parse(readFileSync(file,'utf8'));
    if(typeof record.sequence==='string'&&record.sequence.length<=100&&record.session&&(!id||record.session.session_id===id)&&acceptedTranscript(record.session.transcript_path,record.session.session_id,this.home))return record;
  }catch{} }
  metadata(id?:string,includeArchived=false,unlimited=false):RecordValue[] {
    if(id!=null&&!validID(id))return [];
    this.indexStatus='unavailable';
    if(unlimited){this.discovery.status.missing=0;this.indexed.clear();}
    let files:string[];try{files=readdirSync(this.home).filter(f=>/^state_\d+\.sqlite$/.test(f)).sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}));}catch{return [];}
    for(const file of files){let db:DatabaseSync|undefined;try{
      db=new DatabaseSync(path.join(this.home,file),{readOnly:true,allowExtension:false});db.exec('PRAGMA busy_timeout=100');
      const columns=new Set((db.prepare('PRAGMA table_info(threads)').all() as RecordValue[]).map(c=>c.name));
      if(!['id','title','rollout_path'].every(c=>columns.has(c)))continue;
      const title=columns.has('name')?"COALESCE(NULLIF(name, ''), title)":'title';
      this.indexStatus='available';this.indexFile=path.join(this.home,file);
      const optional=(name:string)=>columns.has(name)?name:'NULL';
      const where=id?'WHERE id = ?':!includeArchived&&columns.has('archived')?'WHERE archived = 0':'';
      const order=columns.has('updated_at')?'updated_at DESC, id':'id';
      const statement=db.prepare(`SELECT id, ${title} AS title, rollout_path, ${optional('cwd')} AS cwd, ${optional('model')} AS model, ${optional('reasoning_effort')} AS effort, ${optional('archived')} AS archived, ${optional('updated_at')} AS updated_at FROM threads ${where} ORDER BY ${order}`);
      const result:RecordValue[]=[];
      // Iterate without materializing an unbounded threads table.
      for(const row of statement.iterate(...(id?[id]:[])) as Iterable<RecordValue>){if(unlimited){this.indexed.set(row.id,row);if(typeof row.rollout_path==='string'&&!existsSync(row.rollout_path))this.discovery.status.missing++;}if(acceptedTranscript(row.rollout_path,row.id,this.home))result.push(row);if(!unlimited&&result.length>=100)break;}
      return result;
    }catch{}finally{db?.close();}}
    return [];
  }
  resolve(id:string):Session|undefined {
    if(!validID(id))return;const hook=this.hook(id);if(hook)return hook.session;
    const row=this.metadata(id)[0];if(row)return {session_id:row.id,transcript_path:row.rollout_path,cwd:row.cwd??undefined,title:cleanTitle(row.title)};
    const e=this.discovery.entries.get(id);if(e&&acceptedTranscript(e.file,id,this.home))return {session_id:id,transcript_path:e.file,cwd:e.cwd,title:e.title};
  }
  private task(session:Session,title?:string) {const workspace=typeof session.cwd==='string'&&session.cwd?path.basename(session.cwd):undefined;return {id:session.session_id,title:cleanTitle(title??session.title)??`${workspace??'Task'} · ${session.session_id.slice(-8)}`,workspace};}
  tasks(){const sessions:Session[]=this.metadata().map(row=>({session_id:row.id,transcript_path:row.rollout_path,cwd:row.cwd??undefined,title:row.title}));const latest=this.hook()?.session;if(latest&&!sessions.some(s=>s.session_id===latest.session_id))sessions.unshift(latest);return sessions.map(s=>this.task(s));}
  async catalogue(options:{hostId?:string;selectedId?:string;query?:string;includeArchived?:boolean;rescan?:boolean}={}){
    await this.discovery.start(options.rescan);
    if(!this.efficiency)try{this.efficiency=new HistoryClient(this.home);}catch{/* Analytics storage must never prevent telemetry or hooks. */}
    const hook=this.hook();
    for(const id of new Set([options.hostId,hook?.session.session_id].filter((id):id is string=>!!id))){
      if(!this.resolve(id))void this.discovery.target(id).catch(()=>{});
      else if(hook?.session.session_id===id)await this.discovery.target(id,hook.session.transcript_path);
    }
    const cacheKey=JSON.stringify([this.discovery.entries.size,this.discovery.status.state,this.discovery.status.lastCompleted]);
    const pricingBasis=this.pricing.snapshot().basis;
    const rebuild=this.scannedPricingBasis!==pricingBasis||!!options.rescan||!this.catalogueCache||this.catalogueCache.key!==cacheKey;
    if(rebuild){
     const rows=options.rescan||!this.catalogueRows?(this.catalogueRows=this.metadata(undefined,true,true)):this.catalogueRows,rowsById=new Map(rows.map(r=>[r.id,r])),items=new Map<string,{id:string;title:string;workspace?:string;archived?:boolean;updated:number}>();
     for(const e of this.discovery.entries.values())if(existsSync(e.file))items.set(e.id,{...this.task({session_id:e.id,transcript_path:e.file,cwd:e.cwd,title:e.title}),archived:e.archived,updated:e.updated});
     for(const row of rows)if(existsSync(row.rollout_path))items.set(row.id,{...this.task({session_id:row.id,transcript_path:row.rollout_path,cwd:row.cwd,title:row.title}),archived:!!row.archived,updated:Number(row.updated_at??0)*1000});
     for(const [id,row]of this.indexed){const e=items.get(id);if(e){e.archived=!!row.archived;e.title=cleanTitle(row.title)??e.title;}}
     this.catalogueCache={key:cacheKey,rowsById,items};
    }
    const {rowsById,items}=this.catalogueCache!;
    if(hook){const e=items.get(hook.session.session_id);items.set(hook.session.session_id,{...this.task(hook.session,e?.title),archived:e?.archived??false,updated:Date.parse(hook.session.updated_at??'')||e?.updated||0});}
    if(options.hostId&&!items.has(options.hostId)){const session=this.resolve(options.hostId);if(session)items.set(options.hostId,{...this.task(session),updated:Date.now()});}
    const ids=rebuild?[...items.keys()]:[...new Set([options.selectedId,options.hostId,hook?.session.session_id].filter((id):id is string=>!!id))];
    const files:HistoryFile[]=ids.flatMap(id=>{const row=rowsById.get(id),entry=this.discovery.entries.get(id),session=hook?.session.session_id===id?hook.session:undefined;const file=session?.transcript_path??row?.rollout_path??entry?.file??this.resolve(id)?.transcript_path;const item=items.get(id);return typeof file==='string'?[{id,file,end:session?.ended?session.updated_at:undefined,title:cleanTitle(row?.title)??cleanTitle(entry?.title)??cleanTitle(session?.title),workspace:item?.workspace,archived:item?.archived}]:[]});
    this.scannedPricingBasis=pricingBasis;
    void this.efficiency?.scan(this.home,files,['complete','partial'].includes(this.discovery.status.state),rebuild).catch(()=>{
      if(this.scannedPricingBasis===pricingBasis)this.scannedPricingBasis=undefined;
    });
    try{for(const task of await this.efficiency?.savedTasks(options.query,options.includeArchived)??[]){const path=rowsById.get(task.id)?.rollout_path??this.discovery.entries.get(task.id)?.file;if(path&&!existsSync(path))task.sourceAvailable=false;this.saved.set(task.id,task);items.set(task.id,{...items.get(task.id),...task,updated:items.get(task.id)?.updated??0});}while(this.saved.size>200)this.saved.delete(this.saved.keys().next().value!);}catch{/* Live catalogue remains available. */}
    const query=(options.query??'').trim().toLowerCase();
    const matches=[...items.values()].filter(t=>(options.includeArchived||!t.archived)&&(!query||[t.title,t.workspace,t.id].some(v=>v?.toLowerCase().includes(query)))).sort((a,b)=>b.updated-a.updated||a.id.localeCompare(b.id));
    const tasks=matches.slice(0,100);
    for(const id of [options.selectedId,options.hostId]){const e=id?items.get(id):undefined;if(e&&!tasks.some(t=>t.id===id))tasks.push(e);}
    return {tasks:tasks.map(({updated,...task})=>task),matchCount:matches.length,shownCount:Math.min(matches.length,100),discovery:{...this.discovery.status,targeting:this.discovery.targeting,index:this.indexStatus,readable:[...items.values()].filter(t=>(t as any).sourceAvailable!==false).length},hostMatched:!!options.hostId&&!!this.resolve(options.hostId),...(hook?{latestHook:{id:hook.session.session_id,sequence:hook.sequence,event:hook.session.hook_event_name??''}}:{})};
  }
  continuationTargets(){return [...new Set([...this.metadata(undefined,true,true).filter(r=>!r.archived).map(r=>String(r.id)),...Array.from(this.discovery.entries.values()).filter(e=>!e.archived).map(e=>e.id)])];}
  taskMetadata(id:string){const s=this.resolve(id);return s?this.task(s,s.title??this.metadata(id)[0]?.title):this.saved.get(id);}
  async record(payload:unknown):Promise<boolean> {
    if(!payload||typeof payload!=='object')return false;const p=payload as RecordValue;
    if(!validID(p.session_id)||!events.has(p.hook_event_name)||p.agent_id)return false;
    const initial=p.transcript_path??this.hook(p.session_id)?.session.transcript_path??this.metadata(p.session_id)[0]?.rollout_path;
    if(!acceptedTranscript(initial,p.session_id,this.home))return false;
    const saved=(await withStateLock(stateRoot(this.home),()=>{
      const prior=this.hook(p.session_id)?.session,candidate=p.transcript_path??prior?.transcript_path??this.metadata(p.session_id)[0]?.rollout_path;
      if(!acceptedTranscript(candidate,p.session_id,this.home))return false;
      const string=(value:any,fallback?:string)=>typeof value==='string'?value.slice(0,16384):fallback;
      const session:Session={session_id:p.session_id,transcript_path:candidate,cwd:string(p.cwd,prior?.cwd),model:string(p.model,prior?.model),title:cleanTitle(p.title)??prior?.title,turn_id:string(p.turn_id),hook_event_name:p.hook_event_name,ended:p.hook_event_name==='SessionEnd',updated_at:new Date().toISOString()};
      const hook={sequence:randomUUID(),session};if(Buffer.byteLength(JSON.stringify(hook))>=65536)return false;
      atomicJSON(this.hookFile(p.session_id),hook);atomicJSON(this.hookFile(),hook);return true;
    }))??false;
    if(saved){const started=performance.now();let history:HistoryDatabase|undefined;try{const session=this.hook(p.session_id)?.session;if(session){history=new HistoryDatabase(path.join(stateRoot(this.home),'efficiency.sqlite'),{migrate:false});const active=this.pricing.snapshot(),db=history;await this.pricing.write(active,()=>{const remaining=500-(performance.now()-started);if(remaining>0)importHistory(db,this.home,{id:p.session_id,file:session.transcript_path,end:session.ended?session.updated_at:undefined,title:session.title,workspace:session.cwd?path.basename(session.cwd):undefined},active.basis,{pricing:active.pricing,maxMs:remaining,maxBytes:4*1024*1024});});}}catch{/* Collection is best effort and must not block the user's task. */}finally{history?.close();}}
    return saved;
  }
  prune(now=Date.now()){for(const [id,e]of this.entries)if(now-e.touched>=60000)this.entries.delete(id);}
  get activeCollectorCount(){return this.entries.size;}
  snapshot(id:string,now=Date.now(),active:PricingSnapshot=this.pricing.snapshot()) {
    this.prune(now);const session=this.resolve(id),source=session?.transcript_path??this.entries.get(id)?.path;if(!source)return;
    let entry=this.entries.get(id);if(!entry||entry.path!==source){if(this.entries.size>=64)this.entries.delete(this.entries.keys().next().value!);entry={pricingBasis:active.basis,parser:new TelemetryParser(undefined,{pricing:active.pricing}),tail:new JSONLTail(),path:source,session:session!,touched:now};this.entries.set(id,entry);}
    if(session)entry.session=session;entry.touched=now;let available=!!session;
    try{if(session){
      if(entry.pricingBasis!==active.basis){
        const parser=new TelemetryParser(undefined,{pricing:active.pricing}),tail=new JSONLTail();
        tail.read(source,()=>{},line=>parser.consume(line));
        Object.assign(entry,{parser,tail,pricingBasis:active.basis});
      }else entry.tail.read(source,()=>entry!.parser=new TelemetryParser(undefined,{pricing:active.pricing}),line=>entry!.parser.consume(line));
    }}catch{available=false;}
    const metadata=this.metadata(id)[0]??{},s=entry.session,p=entry.parser;
    const local=p.snapshot(this.task(s,cleanTitle(s.title)??cleanTitle(metadata.title)??p.title),s,metadata,available,now);
    if(entry.pricingBasis===active.basis){local.usage.source=active.pricing.source;local.usage.verifiedAt=active.pricing.verifiedAt;}
    if(local.compactionValue.assumptions.growth?.source==='thread')return local;
    const personal=this.growthHistory.read(()=>[{id,file:source},...this.metadata(undefined,true).filter(row=>row.id!==id).map(row=>({id:row.id,file:row.rollout_path}))],p.lastCallModel,p.growthIntervals,now);
    return p.snapshot(this.task(s,cleanTitle(s.title)??cleanTitle(metadata.title)??p.title),s,metadata,available,now,personal);
  }
  delegatedUsage(id:string,active:PricingSnapshot){return this.indexFile?this.subagents.read(id,this.indexFile,active):undefined;}
  allowanceFiles(id:string){
    const sessions=[this.resolve(id),this.hook()?.session,...this.metadata().map(row=>({session_id:row.id,transcript_path:row.rollout_path}))];
    return sessions.flatMap(s=>s&&acceptedTranscript(s.transcript_path,s.session_id,this.home)?[s.transcript_path]:[]);
  }
  close(){this.pricing.close();this.efficiency?.close();this.entries.clear();this.discovery.close();this.growthHistory.close();}
}
// In-process replacement for the former subprocess bridge. The request shape
// stays stable so panel selection and revision handling do not change.
export class Collector {
  readonly store:TelemetryStore;private lastHistory?:{id:string;value:Efficiency};private catalogue=new CatalogueAllowances();
  readonly account:BridgeUsage;constructor(home=codexHome(),account?:BridgeUsage){this.store=new TelemetryStore(home);this.account=account??new BridgeUsage();}
  private pricingRefreshEnabled=false;
  refreshPricing(){this.pricingRefreshEnabled=true;void this.store.pricing.refresh();}
  async request(method:'catalog'|'state',params:Record<string,unknown>={}):Promise<any> {
    if(method==='catalog')return this.store.catalogue(params as any);
    if(typeof params.taskId!=='string'||!validID(params.taskId))return {unavailable:true};
    this.account.touch();
    const local=this.catalogue.read(()=>this.store.allowanceFiles(params.taskId as string));
    const active=this.store.pricing.snapshot(),snapshot=this.store.snapshot(params.taskId,Date.now(),active);
    if(this.pricingRefreshEnabled&&snapshot?.available&&snapshot.model&&!active.pricing.hasModel(snapshot.model))this.refreshPricing();let efficiency:Efficiency|undefined,historyError:string|undefined;try{efficiency=await this.store.efficiency?.snapshot(params.taskId);if(efficiency)this.lastHistory={id:params.taskId,value:efficiency};}catch{historyError='Historical storage is temporarily unavailable. Showing committed data where available; collection will retry automatically.';if(this.lastHistory?.id===params.taskId)efficiency=this.lastHistory.value;}
    if(efficiency&&efficiency.pricingRevision!==active.basis)efficiency={...efficiency,comparisonReady:false,threadPricingCurrent:false};
    const fallback=!snapshot&&efficiency?{task:this.store.taskMetadata(params.taskId),callCount:efficiency.thread.calls,compactions:efficiency.threadCompactions?.filter(c=>c.callPosition>=efficiency.thread.calls-(efficiency.threadSamples?.length??0)),samples:efficiency.threadSamples?.map(s=>({...s,price:efficiency?.threadPricingCurrent?price(s,active.pricing):undefined})),lastCall:efficiency.threadSamples?.at(-1)?.timestamp,status:'Saved history · source transcript unavailable',available:false}:undefined;
    const state={...fallback,...snapshot,efficiency,historyError,compactionTurnPayback:estimateTurnPayback({forecast:snapshot?.compactionValue,stats:snapshot?.turnStats,history:efficiency?.turns?.other,ready:!historyError&&efficiency?.turns?.ready===true,available:snapshot?.available===true,lastCall:snapshot?.lastCall,now:Date.now(),isCompacting:snapshot?.isCompacting,awaitingPostCompactionCall:snapshot?.awaitingPostCompactionCall,latestPayback:snapshot?.latestPayback,latestCompaction:snapshot?.latestCompaction})};
    const delegated=snapshot&&this.store.delegatedUsage(params.taskId,active);
    if(snapshot&&delegated){
      const usage=new ThreadUsage(active.pricing);usage.include(snapshot.usage);usage.include(delegated.usage);
      Object.assign(state,{usage,threadCallCount:snapshot.callCount+delegated.calls,threadCompactionCost:(snapshot.compactionCost??0)+delegated.compactionCost,delegated:{calls:delegated.calls,agents:delegated.agents,input:delegated.usage.input,partial:delegated.partial}});
    }
    const allowances=chooseAllowances(this.account.snapshot(),local);
    state.fiveHour=allowances.fiveHour;state.weekly=allowances.weekly;
    const revision=createHash('sha256').update(JSON.stringify(state)).digest('hex');return params.revision===revision?{revision,unchanged:true}:{revision,state};
  }
  close(){this.account.close();this.catalogue.close();this.store.close();}
}
