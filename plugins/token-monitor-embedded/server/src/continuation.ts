import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {AppBridge} from './app-bridge.js';
import {BridgeUsage} from './bridge-usage.js';
import {capacity} from './resume.js';
export type ContinuationMode='off'|'current'|'all';
export type ContinuationView={available:boolean;threadId?:string;enabled:boolean;mode:ContinuationMode;offer:boolean;message:string};
type CachedView={value?:ContinuationView;account?:string;next:number;pending:boolean};
const unavailableView=(message:string,threadId?:string):ContinuationView=>({available:false,threadId,enabled:false,mode:'off',offer:false,message});
function usageInterrupted(turn:any){
 if(turn?.status!=='failed'||typeof turn.id!=='string'||!turn.id)return false;
 const {codexErrorInfo,message}=turn.error??{};
 if(codexErrorInfo!=null)return codexErrorInfo==='usageLimitExceeded';
 // Desktop read_thread can omit the code while retaining the Codex error message.
 if(typeof message!=='string')return false;
 const detail=/^(?:Error running remote compact task: )?You['’]ve hit your usage limit(.*)$/.exec(message.trim())?.[1];
 if(detail==null)return false;
 return detail==='.'||/^\. Try again (?:at .+|later)\.$/.test(detail)||
  /^(?: for [\w.-]+\. Switch to another model now|\. (?:Upgrade to (?:Plus|Pro) .+|Visit https:\/\/chatgpt\.com\/settings\/usage to purchase more credits)), or try again (?:at .+|later)\.$/.test(detail);
}
/** Preferences are standing authorization; claims are one attempt per interrupted turn. */
export class Continuation {
 private db:DatabaseSync;private timer:ReturnType<typeof setInterval>;private running=false;private stopped=false;
 private views=new Map<string,CachedView>();
 constructor(root:string,private usage:BridgeUsage,private bridge:Pick<AppBridge,'call'|'available'>=new AppBridge(),private now=()=>Date.now(),private archived:(id:string)=>boolean=()=>false,private targets:()=>string[]=()=>[]){
  mkdirSync(root,{recursive:true});this.db=new DatabaseSync(path.join(root,'continuation.sqlite'));this.db.exec(`PRAGMA busy_timeout=3000;
 CREATE TABLE IF NOT EXISTS preferences(account TEXT,host TEXT,thread TEXT,source TEXT,enabled INTEGER NOT NULL,dismissed TEXT,message TEXT NOT NULL,PRIMARY KEY(account,host,thread));
 CREATE TABLE IF NOT EXISTS contexts(source TEXT,thread TEXT,account TEXT NOT NULL,host TEXT NOT NULL,PRIMARY KEY(source,thread));
 CREATE TABLE IF NOT EXISTS episodes(account TEXT,host TEXT,thread TEXT,turn TEXT,phase TEXT NOT NULL,notBefore REAL NOT NULL,PRIMARY KEY(account,host,thread,turn));`);
  // An interrupted dispatch is never retried, even if the app did not acknowledge it.
  this.timer=setInterval(()=>void this.tick().catch(()=>{}),15000);this.timer.unref();void this.tick().catch(()=>{});
 }
 private key(p:any){return [p.account,p.host,p.thread];}
 private message(p:any,message:string){this.db.prepare('UPDATE preferences SET message=? WHERE account=? AND host=? AND thread=?').run(message,...this.key(p));}
 private transaction(work:()=>void){
  this.db.exec('BEGIN IMMEDIATE');try{work();this.db.exec('COMMIT');}catch(error){this.db.exec('ROLLBACK');throw error;}
 }
 private disable(account:string,host:string){
  this.db.prepare("UPDATE preferences SET enabled=0,message='Off' WHERE account=? AND host=?").run(account,host);
  this.db.prepare("UPDATE episodes SET phase='cancelled' WHERE account=? AND host=? AND phase='waiting'").run(account,host);
 }
 private preference(account:string,host:string,threadId:string){
  const p=this.db.prepare('SELECT * FROM preferences WHERE account=? AND host=? AND thread=?').get(account,host,threadId) as any;
  const all=!!this.db.prepare("SELECT 1 FROM preferences WHERE account=? AND host=? AND thread='*' AND enabled=1").get(account,host);
  const enabled=all||!!p?.enabled,mode:ContinuationMode=all?'all':enabled?'current':'off';
  return {p,all,enabled,mode};
 }
 cachedView(threadId:string,source:string):ContinuationView{
  const key=JSON.stringify([threadId,source]),account=this.usage.current?.accountId;
  const cached=this.views.get(key);
  if(!this.stopped&&!cached?.pending&&(!cached||this.now()>=cached.next||cached.account!==account)){
   if(!cached&&this.views.size>=32){
    const evict=[...this.views].find(([,entry])=>!entry.pending);
    if(!evict)return unavailableView('Checking app connection…',threadId);
    this.views.delete(evict[0]);
   }
   const entry:CachedView={...cached,next:0,pending:true};
   this.views.delete(key);
   this.views.set(key,entry);
   void this.view(threadId,source).catch(()=>unavailableView('Continuation settings unavailable for this chat.',threadId)).then(value=>{
    if(this.views.get(key)!==entry)return;
    entry.value=value;
    entry.account=this.usage.current?.accountId;
    entry.next=this.now()+15000;
    entry.pending=false;
   });
  }
  return cached?.account===account&&cached?.value?cached.value:unavailableView('Checking app connection…',threadId);
 }
 private saveChange(threadId:string,source:string,account:string,value:ContinuationView){
  this.views.clear();
  this.views.set(JSON.stringify([threadId,source]),{value,account,next:this.now()+15000,pending:false});
 }
 async view(threadId:string,source:string,action:'status'|'enable'|'enable_all'|'disable'|'dismiss'='status',selected=()=>true):Promise<ContinuationView>{
  this.usage.bind(source);
  let u:any,info:any;
  try{
   u=await this.usage.read();info=await this.bridge.call('read_thread',{threadId,includeTurns:false},source);
  }catch(error){
   const scope=this.db.prepare('SELECT account,host FROM contexts WHERE source=? AND thread=?').get(source,threadId) as {account:string;host:string}|undefined;
   if(action!=='status'){
    if(action!=='disable')throw error;
    if(!selected())throw Error('Selected chat changed; try again.');
    if(!scope)throw Error('App bridge unavailable; no validated account and host. The change cannot be confirmed.');
    this.transaction(()=>this.disable(scope.account,scope.host));
   }
   const saved=scope?this.preference(scope.account,scope.host,threadId):undefined;
   const result:ContinuationView={available:false,threadId,enabled:saved?.enabled??false,mode:saved?.mode??'off',offer:false,message:action==='disable'?'Off':scope?'App bridge unavailable; automatic continuation is paused.':'App bridge unavailable; continuation settings cannot be confirmed.'};
   if(action==='disable'&&scope)this.saveChange(threadId,source,scope.account,result);
   return result;
  }
  const t=info?.thread;
  if(t?.id!==threadId||t.kind!=='codex'||!t.hostId||t.archived||this.archived(threadId))throw Error('Choose an available local Codex chat.');
  this.db.prepare('INSERT INTO contexts VALUES(?,?,?,?) ON CONFLICT(source,thread) DO UPDATE SET account=excluded.account,host=excluded.host').run(source,threadId,u.accountId,t.hostId);
  const keys=[u.accountId,t.hostId,threadId],q=this.usage.snapshot().fiveHour;
  if(action!=='status'){
   if(!selected())throw Error('Selected chat changed; try again.');
   this.transaction(()=>{
    const previous=this.preference(u.accountId,t.hostId,threadId).p;
    if(action!=='dismiss'){
     this.db.prepare('UPDATE preferences SET enabled=0 WHERE account=? AND host=?').run(u.accountId,t.hostId);
     if(action!=='enable_all')this.db.prepare("UPDATE episodes SET phase='cancelled' WHERE account=? AND host=? AND phase='waiting' AND (?='disable' OR thread<>?)").run(u.accountId,t.hostId,action,threadId);
     if(action==='enable_all')this.db.prepare("INSERT INTO preferences VALUES(?,?,?, ?,1,NULL,'All threads') ON CONFLICT(account,host,thread) DO UPDATE SET source=excluded.source,enabled=1").run(u.accountId,t.hostId,'*',source);
    }
    const enabled=action==='enable'?1:action==='dismiss'?previous?.enabled??0:0;
    this.db.prepare("INSERT INTO preferences VALUES(?,?,?,?,?,?,?) ON CONFLICT(account,host,thread) DO UPDATE SET source=excluded.source,enabled=excluded.enabled,dismissed=excluded.dismissed,message=excluded.message").run(...keys,source,enabled,action==='dismiss'?q?.reset??null:previous?.dismissed??null,action==='dismiss'?previous?.message??'Off':enabled?'On: waiting for a confirmed usage-limit interruption.':'Off');
   });
  }
  const {p,all,enabled,mode}=this.preference(u.accountId,t.hostId,threadId);
  const fresh=this.now()-this.usage.observedAt<=30000;
  const result={available:this.usage.available,threadId,enabled,mode,message:!enabled?'Off':p?.message&&!['Off','On for all threads'].includes(p.message)?p.message:all?'All local threads: waiting for confirmed usage-limit interruptions.':p?.message??'Off',offer:!enabled&&fresh&&!!q&&q.used>=90&&!!q.reset&&Date.parse(q.reset)>this.now()&&p?.dismissed!==q.reset};
  if(action!=='status')this.saveChange(threadId,source,u.accountId,result);
  return result;
 }
 async tick(){
  if(this.running||this.stopped)return;this.running=true;
  try{
   let refreshed=false;
   const settings=this.db.prepare('SELECT * FROM preferences WHERE enabled=1').all() as any[];
   const prefs=settings.filter(p=>p.thread!=='*'&&!settings.some(g=>g.thread==='*'&&g.account===p.account&&g.host===p.host));
   for(const global of settings.filter(p=>p.thread==='*'))for(const thread of new Set(this.targets())){
    if(this.archived(thread))continue;
    this.db.prepare(`INSERT OR IGNORE INTO preferences VALUES(?,?,?,?,0,NULL,'On for all threads')`).run(global.account,global.host,thread,global.source);
    prefs.push({...global,thread});
   }
   for(const p of prefs){if(this.stopped)break;
    try{
     this.usage.bind(p.source);const u=await this.usage.read(!refreshed);refreshed=true;if(this.stopped)break;
     if(u.accountId!==p.account){this.message(p,'Paused: account changed.');continue;}
     const read=()=>this.bridge.call('read_thread',{threadId:p.thread,hostId:p.host,turnLimit:1,itemLimit:1,maxOutputCharsPerItem:1},p.source);
     const info=await read();if(this.stopped)break;
     const t=info?.thread,turn=info?.turns?.[0];
     if(t?.id!==p.thread||t.hostId!==p.host||t.kind!=='codex'||t.archived||this.archived(p.thread)) {this.message(p,'Paused: chat unavailable or archived.');continue;}
     this.db.prepare("UPDATE episodes SET phase='cancelled' WHERE account=? AND host=? AND thread=? AND turn<>? AND phase='waiting'").run(...this.key(p),turn?.id??'');
     if(!usageInterrupted(turn)){
      this.message(p,turn?.status==='failed'&&!turn.error?.codexErrorInfo?'Cannot confirm the failure reason; no continuation will be sent.':'On: waiting for a confirmed usage-limit interruption.');continue;
     }
     if(t.status?.activeFlags?.length)continue;
     const keys=[...this.key(p),turn.id];const c=capacity(u);
     const resets=c.blocked.map((w:any)=>w.resetsAt);
     if(resets.some((v:any)=>typeof v!=='number'||!Number.isFinite(v))){this.message(p,'Waiting for a known reset time.');continue;}
     const deadline=Math.max(this.now(),...resets.map((v:number)=>v*1000+5000));
     this.db.prepare("INSERT OR IGNORE INTO episodes VALUES(?,?,?,?,'waiting',?)").run(...keys,deadline);
     const episode=this.db.prepare('SELECT * FROM episodes WHERE account=? AND host=? AND thread=? AND turn=?').get(...keys) as any;
     if(episode.phase!=='waiting'){this.message(p,episode.phase==='sent'?'Continuation sent; still enabled for future limits.':`Previous episode ${episode.phase}; it will not be replayed.`);continue;}
     if(!c.ready||this.now()<episode.notBefore){this.message(p,'Waiting for reset and fresh available capacity.');continue;}
     const fresh=await this.usage.read(true);if(this.stopped)break;
     if(fresh.accountId!==p.account||!capacity(fresh).ready||this.usage.observedAt<episode.notBefore)continue;
     const latest=await read();if(this.stopped)break;
     if(latest.thread?.id!==p.thread||latest.thread?.hostId!==p.host||latest.thread?.archived||this.archived(p.thread)||latest.turns?.[0]?.id!==turn.id||!usageInterrupted(latest.turns[0])||latest.thread?.status?.activeFlags?.length)continue;
     const claimed=this.db.prepare(`UPDATE episodes SET phase='uncertain' WHERE account=? AND host=? AND thread=? AND turn=? AND phase='waiting' AND EXISTS(SELECT 1 FROM preferences p WHERE p.account=episodes.account AND p.host=episodes.host AND (p.thread=episodes.thread OR p.thread='*') AND p.enabled=1)`).run(...keys);
     if(claimed.changes!==1)continue;
     try{await this.bridge.call('send_message_to_thread',{threadId:p.thread,hostId:p.host,prompt:'Continue the task interrupted by the usage limit. Automatic continuation is enabled for this chat in Token Monitor.'},p.source);
      this.db.prepare("UPDATE episodes SET phase='sent' WHERE account=? AND host=? AND thread=? AND turn=?").run(...keys);this.message(p,'Continuation sent; still enabled for future limits.');
     }catch{this.message(p,'Delivery uncertain. Check this chat; this turn will not be retried.');}
    }catch{if(!this.stopped)this.message(p,'App check failed; continuation paused and will check again.');}
   }
  }finally{this.running=false;if(this.stopped)this.db.close();}
 }
 close(){if(this.stopped)return;this.stopped=true;this.views.clear();clearInterval(this.timer);if(!this.running)this.db.close();}
}
