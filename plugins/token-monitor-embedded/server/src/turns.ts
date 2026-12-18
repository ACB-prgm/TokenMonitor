import {BoundedSet,date,nonnegative,type CompactionForecast,type RecordValue} from './metrics.js';

function nestedTurn(p:RecordValue){
  return typeof p.turn_id==='string'&&typeof p.root_turn_id==='string'&&p.root_turn_id&&p.root_turn_id!==p.turn_id;
}

export class TurnTiming {
  private start?: {id:string; at:number};
  private seen = new BoundedSet();
  totalMs?: number;

  consume(p:RecordValue, timestamp?:string) {
    const id = p.turn_id;
    if (typeof id !== 'string' || !id || nestedTurn(p)) return;
    if (p.type === 'task_started') {
      if (timestamp && this.seen.add(`start:${id}`)) this.start = {id, at:Date.parse(timestamp)};
      return;
    }
    if (p.type !== 'task_complete' && p.type !== 'task_aborted' && p.type !== 'turn_aborted') return;
    const started = this.start?.id === id ? this.start.at : undefined;
    if (started != null) this.start = undefined;
    const duration = nonnegative(p.duration_ms) ? p.duration_ms :
      timestamp && started != null ? Date.parse(timestamp) - started : undefined;
    if (!nonnegative(duration) || !this.seen.add(`end:${id}`)) return;
    const total = (this.totalMs ?? 0) + duration;
    if (nonnegative(total)) this.totalMs = total;
  }
}

export type TurnAggregate={model:string;turns:number;calls:number};
export type TurnStats={models:TurnAggregate[];epochCompleted:number};
/** Numeric lifecycle accounting; no prompt, response or tool content is retained. */
export class TurnCounter {
 private active?:{id?:string;started:string;user:boolean;calls:number;model?:string;invalid:boolean;spanning:boolean};
 private nestedIds=new Set<string>();
 private seen=new BoundedSet();private starts=new BoundedSet();private messages=new BoundedSet();
 private groups=new Map<string,TurnAggregate>();epochCompleted=0;
 constructor(private completed?:(turn:TurnAggregate,timestamp:string)=>void,private replay?:(group:string,key:string)=>boolean){}
 get inNestedTurn(){return this.nestedIds.size>0;}
 checkpoint(){return {active:this.active,epochCompleted:this.epochCompleted,nestedIds:this.inNestedTurn?[...this.nestedIds]:undefined};}
 restore(state:ReturnType<TurnCounter['checkpoint']>){this.active=state.active;this.epochCompleted=state.epochCompleted;this.nestedIds=new Set(state.nestedIds);}
 private accept(group:string,key:string,set:BoundedSet){return this.replay?this.replay(group,key):set.add(key);}
 consume(type:string,p:RecordValue,timestamp?:string){
  if(!timestamp)return;
  const id=typeof p.turn_id==='string'?p.turn_id:undefined;
  if(id&&(nestedTurn(p)||this.nestedIds.has(id))){
   if(type==='event_msg'){
    if(p.type==='task_started'&&p.root_turn_id===this.active?.id&&this.accept('turn-start',id,this.starts))this.nestedIds.add(id);
    if(p.type==='task_complete'||p.type==='task_aborted'||p.type==='turn_aborted')this.nestedIds.delete(id);
   }
   return;
  }
  if(type==='compacted'){this.epochCompleted=0;if(this.active)this.active.spanning=true;return;}
  if(this.inNestedTurn&&(!id||id!==this.active?.id)&&!(type==='event_msg'&&p.type==='task_started'))return;
  if(type==='turn_context'&&this.active&&id&&this.active.id&&id!==this.active.id)this.active.invalid=true;
  if(type==='response_item'&&p.type==='message'&&p.role==='user'){if(this.active)this.active.user=true;return;}
  if(type!=='event_msg')return;
  if(p.type==='task_started'){
   if(!id||!this.accept('turn-start',id,this.starts))return;
   const trigger=p.turn_attribution?.turn_trigger;
   this.nestedIds.clear();
   this.active={id,started:timestamp,user:trigger==='composer',calls:0,invalid:typeof trigger==='string'&&trigger!=='composer',spanning:false};return;
  }
  if(p.type==='user_message'){
   if(!this.accept('turn-message',JSON.stringify([id,timestamp]),this.messages))return;
   if(this.active&&(!id||id===this.active.id)){if(this.active.user&&this.active.calls>0)this.active.invalid=true;this.active.user=true;return;}
   this.active={id,started:timestamp,user:true,calls:0,invalid:false,spanning:false};return;
  }
  if(['task_aborted','turn_aborted'].includes(p.type)){if(!id||this.active?.id===id){this.active=undefined;this.nestedIds.clear();}return;}
  if(p.type!=='task_complete')return;
  const a=this.active;if(!a||id&&a.id!==id)return;
  this.active=undefined;this.nestedIds.clear();
  const key=a.id??JSON.stringify([a.started,timestamp]);if(!this.accept('turn-end',key,this.seen)||timestamp<a.started||!a.user||a.invalid||!a.calls||!a.model)return;
  if(!a.spanning)this.epochCompleted++;
  const turn={model:a.model,turns:1,calls:a.calls},old=this.groups.get(a.model);
  if(old){old.turns++;old.calls+=a.calls;}else this.groups.set(a.model,{...turn});
  this.completed?.(turn,timestamp);
 }
 call(model?:string){const a=this.active;if(!a||this.inNestedTurn)return;a.calls++;if(!model||a.model&&a.model!==model)a.invalid=true;else a.model=model;}
 snapshot():TurnStats{return {models:[...this.groups.values()].map(g=>({...g})),epochCompleted:this.epochCompleted};}
}
export type TurnPayback={status:'available'|'unavailable';reason?:string;turns?:number;calls?:number;epochCompleted:number;threadTurns:number;historyTurns:number;threadMean?:number;historyMean?:number;bufferedMean?:number;source?:'thread'|'history';buffer:number;netSavingsUsd?:number};
export function estimateTurnPayback(input:{forecast?:CompactionForecast;stats?:TurnStats;history?:TurnAggregate[];ready:boolean;available:boolean;lastCall?:string;now:number;isCompacting?:boolean;awaitingPostCompactionCall?:boolean;latestPayback?:{valid:boolean;breakEven:number|null;timestamp?:string};latestCompaction?:string}):TurnPayback {
 const f=input.forecast,model=f?.model,t=input.stats?.models.find(g=>g.model===model),h=input.history?.find(g=>g.model===model);
 const mean=(g?:TurnAggregate)=>g&&g.turns>0&&Number.isFinite(g.calls)&&g.calls>0?g.calls/g.turns:undefined;
 const result:TurnPayback={status:'unavailable',epochCompleted:input.stats?.epochCompleted??0,threadTurns:t?.turns??0,historyTurns:h?.turns??0,threadMean:mean(t),historyMean:mean(h),buffer:.75};
 const fail=(reason:string)=>({...result,reason});
 if(!input.available||!date(input.lastCall)||input.now<Date.parse(input.lastCall!))return fail('Current transcript or valid call unavailable');
 if(input.isCompacting||input.awaitingPostCompactionCall)return fail('Waiting for reliable post-compaction telemetry');
 if((input.latestCompaction||input.latestPayback)&&(!input.latestPayback?.valid||input.latestPayback.breakEven==null||input.latestCompaction&&input.latestPayback.timestamp!==input.latestCompaction))return fail('The latest compaction has not demonstrably reached break-even');
 if(!f||f.status!=='available'||!f.assumptions.pricingAvailable||!f.assumptions.contextLimitKnown||!f.assumptions.growth||!['thread','user'].includes(f.assumptions.growth.source)||f.assumptions.growth.fallback===true||!f.assumptions.output||f.assumptions.output.fallback!==false)return fail('Observed growth, output, context and pricing are required');
 if(f.breakEvenCalls==null||!Number.isFinite(f.breakEvenCalls)||f.breakEvenCalls<=0||f.breakEvenCalls>f.completedCalls||f.breakEvenCalls>f.horizonCalls||f.netSavingsUsd==null||!Number.isFinite(f.netSavingsUsd)||f.netSavingsUsd<.000001)return fail('No supported positive payback within the forecast horizon');
 const thread=!!t&&t.calls>=20&&result.threadMean!=null;
 if(!thread&&!input.ready)return fail('Historical turn import is incomplete');
 const history=!!h&&h.calls>=20&&result.historyMean!=null;
 if(!thread&&!history)return fail('Need 20 calls in completed same-model turns in this chat or other chats');
 const rate=(thread?result.threadMean!:result.historyMean!)*.75;
 if(!Number.isFinite(rate)||rate<=0)return fail('Calls per turn unavailable');
 return {...result,status:'available',turns:Math.ceil(f.breakEvenCalls/rate),calls:f.breakEvenCalls,bufferedMean:rate,source:thread?'thread':'history',netSavingsUsd:f.netSavingsUsd};
}
