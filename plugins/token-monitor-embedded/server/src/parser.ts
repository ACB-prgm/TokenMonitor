import {bundledPricing,type Pricing} from './pricing.js';
import {recordedCompaction,type CompactionDetail,type CompactionUsage} from './compaction.js';
import {HistoryBuilder,summarize} from './history-builder.js';
import {TurnCounter,TurnTiming,type TurnAggregate} from './turns.js';
import {normalizeAllowances} from './allowances.js';
import {ActivityCollector} from './activity.js';
import {createHash} from 'node:crypto';
import {AttributionEstimator,BoundedSet,ThreadUsage,COMPACTION_DEFAULTS,estimateCompactionValue,rollingContextGrowth,rollingTypicalOutput,bounded,cacheTemperature,cleanTitle,date,emptyAttribution,health,integer,nonnegative,price,type Attribution,type GrowthInterval,type PersonalGrowth,type RecordValue,type Sample} from './metrics.js';
const object=(x:any):x is RecordValue=>x!=null&&typeof x==='object'&&!Array.isArray(x);
// Walk iteratively so valid deeply nested JSON cannot exhaust the call stack.
// Hash bounded batches rather than one allocation or crypto call per JSON token.
function fingerprint(value:any) {
  const hash=createHash('sha256');let buffer='';
  const write=(text:string)=>{buffer+=text;if(buffer.length>=65536){hash.update(buffer);buffer='';}};
  const pending:({value:any}|{text:string})[]=[{value}];
  while(pending.length){
    const part=pending.pop()!;
    if('text' in part){write(part.text);continue;}
    const x=part.value;
    if(Array.isArray(x)){
      write('[');pending.push({text:']'});
      for(let i=x.length-1;i>=0;i--){pending.push({value:x[i]});if(i)pending.push({text:','});}
    }else if(object(x)){
      write('{');pending.push({text:'}'});const keys=Object.keys(x).sort();
      for(let i=keys.length-1;i>=0;i--)pending.push({value:x[keys[i]]},{text:(i?',':'')+JSON.stringify(keys[i])+':'});
    }else write(JSON.stringify(x)??'undefined');
  }
  return hash.update(buffer).digest('hex');
}
export type NumericEvent = {kind:"turn";turn:TurnAggregate;timestamp?:string}|{kind:"call";sample:Sample;contextLimit?:number}|{kind:"compaction";timestamp:string;usage?:CompactionUsage;callPosition:number;reason?:string}|{kind:"activity";timestamp:string}|{kind:"retained";tokens:number};
type CallContext={model?:string;effort?:string;serviceTier?:string;regionalProcessing?:boolean;contextLimit?:number;contextLimitModel?:string};
type SpeedMode='Standard'|'Fast'|'Ultrafast';
export type SpeedSetting={mode:SpeedMode;recordedAt:string};
function speedMode(tier:unknown):SpeedMode|undefined{
  if(tier==='priority'||tier==='fast')return 'Fast';
  if(tier==='default'||tier==='standard')return 'Standard';
  if(tier==='ultrafast')return 'Ultrafast';
}
export class TelemetryParser {
  readonly turns:TurnCounter;
  private readonly pricing:Pricing;
  private readonly turnTiming?:TurnTiming;
  readonly usage:ThreadUsage;
  constructor(private numericEvent?:(event:NumericEvent)=>void,private options:{numericOnly?:boolean;pricing?:Pricing;replay?:(group:string,key:string)=>boolean}={}){
    this.pricing=options.pricing??bundledPricing;
    this.usage=new ThreadUsage(this.pricing);
    if(!options.numericOnly){this.kpiHistory=new HistoryBuilder(this.pricing);this.turnTiming=new TurnTiming();}
    this.turns=new TurnCounter((turn,timestamp)=>this.numericEvent?.({kind:"turn",turn,timestamp}),options.replay);
  }
  private callContext():CallContext{return {model:this.model,effort:this.effort,serviceTier:this.serviceTier,regionalProcessing:this.regionalProcessing,contextLimit:this.contextLimit,contextLimitModel:this.contextLimitModel};}
  private restoreContext(s:CallContext){this.model=s.model;this.effort=s.effort;this.serviceTier=s.serviceTier;this.regionalProcessing=s.regionalProcessing;this.contextLimit=s.contextLimit;this.contextLimitModel=s.contextLimitModel;}
  numericCheckpoint(){return {...this.callContext(),enclosingContext:this.enclosingContext,awaitingPostCompactionCall:this.awaitingPostCompactionCall,compactedContext:this.compactedContext,compactions:this.compactions.slice(-1),lastCallModel:this.lastCallModel,callCount:this.callCount,turns:this.turns.checkpoint()};}
  restoreNumeric(s:ReturnType<TelemetryParser['numericCheckpoint']>){this.restoreContext(s);this.enclosingContext=s.enclosingContext;this.awaitingPostCompactionCall=s.awaitingPostCompactionCall;this.compactedContext=s.compactedContext;this.compactions=s.compactions;this.lastCallModel=s.lastCallModel;this.callCount=s.callCount;this.turns.restore(s.turns);}
  private accept(group:string,key:string,set:BoundedSet){return this.options.replay?this.options.replay(group,key):set.add(key);}
  awaitingPostCompactionCall=false; compactedContext?:number; compactions:CompactionDetail[]=[];
  samples:Sample[]=[]; contextLimit?:number; fiveHour?:{used:number;reset?:string}; weekly?:{used:number;reset?:string};
  model?:string; effort?:string; title?:string; lastCallModel?:string; lastCallEffort?:string; lastEvent?:string; callCount=0;
  private activity=new ActivityCollector();
  private kpiHistory?:HistoryBuilder;
  private contextSegment=0; private forecastSamples:(Sample & {segment:number})[]=[];
  readonly growthIntervals:GrowthInterval[]=[];
  private reportedOutput?:number; private reportedReasoning?:number; private summedOutput=0; private summedReasoning=0; private outputComplete=true;private reasoningComplete=true;
  readonly attribution=new AttributionEstimator(); contextAttribution=emptyAttribution(); private pendingAttribution?:Attribution;
  private serviceTier?:string;private regionalProcessing?:boolean;
  private enclosingContext?:CallContext;private contextLimitModel?:string;
  private sessionId?:string;
  private speed?:{mode?:SpeedMode;recordedAt:string};
  private seenIdentities=new BoundedSet();private seenRecords=new BoundedSet();private seenCumulativeCalls=new BoundedSet();
  get outputTotals(){return this.reportedOutput!=null?{total:this.reportedOutput,reasoning:this.reportedReasoning,source:'reported-cumulative'}:{total:this.callCount>0&&this.outputComplete?this.summedOutput:undefined,reasoning:this.callCount>0&&this.reasoningComplete?this.summedReasoning:undefined,source:'recorded-calls'};}
  consume(line:string|Buffer|RecordValue) {
    let r:RecordValue;try{r=typeof line==='string'||Buffer.isBuffer(line)?JSON.parse(line.toString()):line;}catch{return;}
    if(!object(r)||!object(r.payload))return;const p=r.payload,type=r.type,time=date(r.timestamp);
    if(time)this.numericEvent?.({kind:"activity",timestamp:time});
    if(!this.options.numericOnly)this.activity.consume(type,p);
    const newCompaction=type==='compacted'&&time&&(!this.compactions.length||time>this.compactions.at(-1)!.timestamp)&&this.accept('compaction',fingerprint(p.compaction_response_id??time),this.seenIdentities);
    const wasNested=this.turns.inNestedTurn;
    if(type!=='compacted'||newCompaction)this.turns.consume(type,p,time);
    if(!wasNested&&this.turns.inNestedTurn){
      this.enclosingContext=this.callContext();
      this.contextLimit=undefined;this.contextLimitModel=undefined;
      this.contextSegment++;
    }else if(wasNested&&!this.turns.inNestedTurn&&this.enclosingContext){
      this.restoreContext(this.enclosingContext);
      this.enclosingContext=undefined;
      this.contextSegment++;
    }
    if(newCompaction){
      const {usage,reason}=recordedCompaction(p,time,{model:this.model,effort:this.effort,serviceTier:this.serviceTier,regionalProcessing:this.regionalProcessing});
      const callPosition=this.callCount-.5;
      this.numericEvent?.({kind:'compaction',timestamp:time,usage,reason,callPosition});
      const detail=this.kpiHistory?.compact(time,usage,callPosition,reason);
      if(detail)this.compactions.push(detail);else this.compactions.push({timestamp:time,callPosition,usage,source:usage?'recorded':'estimated',reason,replacementTokens:40000,writeCredit:0,assumedMetadata:true});
      if(this.compactions.length>120)this.compactions.shift();
      this.contextSegment++;this.forecastSamples=[];this.awaitingPostCompactionCall=true;this.compactedContext=undefined;this.pendingAttribution=undefined;this.contextAttribution=emptyAttribution();
    }
    const response=['reasoning','function_call','custom_tool_call'].includes(p.type)||(p.type==='message'&&p.role==='assistant');
    if(!this.options.numericOnly&&type==='response_item'&&!this.pendingAttribution&&response)this.pendingAttribution=this.attribution.snapshot();
    if(!this.options.numericOnly)this.attribution.consume(type,p);if(time)this.lastEvent=time;
    if(type==='turn_context'){
      const next=typeof p.model==='string'?p.model:this.model;if(next!==this.model){this.contextSegment++;this.contextLimit=undefined;this.contextLimitModel=undefined;this.serviceTier=undefined;this.regionalProcessing=undefined;}
      this.model=next;this.serviceTier=typeof p.service_tier==='string'?p.service_tier:undefined;this.regionalProcessing=typeof p.regional_processing==='boolean'?p.regional_processing:undefined;
      this.effort=typeof p.effort==='string'?p.effort:typeof p.reasoning_effort==='string'?p.reasoning_effort:undefined;
    }
    if(!this.options.numericOnly){
      if(type==='session_meta'){
        if(typeof p.id==='string')this.sessionId??=p.id;
        if(typeof p.title==='string')this.title=p.title;
      }
      if(type==='event_msg'&&p.type==='thread_settings_applied'&&time&&this.sessionId&&p.thread_id===this.sessionId&&
        object(p.thread_settings)&&(!this.speed||time>=this.speed.recordedAt)){
        this.speed={mode:speedMode(p.thread_settings.service_tier),recordedAt:time};
      }
    }
    if(type!=='event_msg')return;
    this.turnTiming?.consume(p,time);
    if(!this.options.numericOnly&&p.type==='user_message'&&!this.title)this.title=cleanTitle(p.message);
    if(p.type!=='token_count')return;
    const allowances=normalizeAllowances(p.rate_limits,'catalogue',time??'');
    if(allowances.fiveHour)this.fiveHour={used:allowances.fiveHour.used,reset:allowances.fiveHour.reset};
    if(allowances.weekly)this.weekly={used:allowances.weekly.used,reset:allowances.weekly.reset};
    const info=p.info;if(!object(info))return;
    if(typeof r.timestamp==='string'&&!this.accept('record',fingerprint([r.timestamp,info]),this.seenRecords))return;
    const callModel=typeof info.model==='string'?info.model:this.model;
    const hasWindow=integer(info.model_context_window)&&info.model_context_window>0;
    if(hasWindow){this.contextLimit=info.model_context_window;this.contextLimitModel=callModel;}
    const cumulative=object(info.total_token_usage)?info.total_token_usage:undefined,u=object(info.last_token_usage)?info.last_token_usage:undefined;
    if(cumulative&&nonnegative(cumulative.input_tokens)&&nonnegative(cumulative.output_tokens)&&u&&integer(u.input_tokens)&&u.input_tokens>0&&nonnegative(u.cached_input_tokens)&&u.cached_input_tokens<=u.input_tokens&&!this.accept('cumulative',fingerprint(cumulative),this.seenCumulativeCalls))return;
    let reportedThisRecord=false;
    if(cumulative&&nonnegative(cumulative.output_tokens)){reportedThisRecord=true;this.reportedOutput=cumulative.output_tokens;this.reportedReasoning=nonnegative(cumulative.reasoning_output_tokens)&&cumulative.reasoning_output_tokens<=cumulative.output_tokens?cumulative.reasoning_output_tokens:undefined;}
    if(!u&&cumulative){if(integer(cumulative.input_tokens))this.usage.cumulativeMismatch=cumulative.input_tokens!==this.usage.input;if(integer(cumulative.output_tokens)&&cumulative.output_tokens!==this.usage.output)this.usage.cumulativeMismatch=true;}
    if(!u)return;
    if(!integer(u.input_tokens)||!time){this.contextSegment++;return;}const input=u.input_tokens;
    if(this.awaitingPostCompactionCall&&input===0&&(u.cached_input_tokens??0)===0&&(u.output_tokens??0)===0&&integer(u.total_tokens)&&u.total_tokens>0&&this.compactions.at(-1)&&time>=this.compactions.at(-1)!.timestamp){this.numericEvent?.({kind:"retained",tokens:u.total_tokens});this.kpiHistory?.retainedContext(u.total_tokens);this.compactedContext=u.total_tokens;this.contextAttribution=this.attribution.snapshot(u.total_tokens);return;}
    if(input<=0){this.contextSegment++;return;}const cached=integer(u.cached_input_tokens)?u.cached_input_tokens:0;if(cached<0||cached>input){this.contextSegment++;return;}
    const output=integer(u.output_tokens)?u.output_tokens:0,reasoning=integer(u.reasoning_output_tokens)?u.reasoning_output_tokens:0;
    const s:Sample={effort:this.effort,timestamp:time,input,cached,cacheWrite:integer(u.cache_write_input_tokens)?u.cache_write_input_tokens:0,output,reasoning,total:integer(u.total_tokens)?u.total_tokens:undefined,ordinal:integer(r.ordinal)?r.ordinal:undefined,
      outputRecorded:nonnegative(u.output_tokens),reasoningRecorded:nonnegative(u.reasoning_output_tokens)&&u.reasoning_output_tokens<=output,
      model:callModel,serviceTier:typeof p.service_tier==='string'?p.service_tier:typeof info.service_tier==='string'?info.service_tier:this.serviceTier,regionalProcessing:this.regionalProcessing,
      cachedRecorded:nonnegative(u.cached_input_tokens),cacheWriteRecorded:nonnegative(u.cache_write_input_tokens)&&u.cache_write_input_tokens<=input-cached};
    s.price=price(s,this.pricing);
    if(!this.accept('call',fingerprint([r.timestamp,s.input,s.cached,s.output,s.total??-1]),this.seenIdentities))return;
    const windowModel=this.contextLimitModel??this.lastCallModel;
    if(windowModel&&s.model!==windowModel&&!hasWindow){this.contextLimit=undefined;this.contextLimitModel=undefined;}
    const activity=this.activity.take();if(activity)s.activity=activity;
    this.awaitingPostCompactionCall=false;this.compactedContext=undefined;this.contextAttribution=bounded(this.pendingAttribution??this.attribution.snapshot(),input);this.pendingAttribution=undefined;
    this.turns.call(s.model);
    this.numericEvent?.({kind:"call",sample:{...s,activity:undefined},contextLimit:this.contextLimit});
    if(this.options.numericOnly){this.lastCallModel=s.model;this.callCount++;return;}
    this.kpiHistory!.call({...s},this.contextLimit);
    const kpis=summarize(this.kpiHistory!.data.buckets);
    if(kpis.contextPerCall!=null){s.contextPerCall=kpis.contextPerCall;s.contextPricedCalls=kpis.inputPriced;}
    if(kpis.costPerCall!=null){s.costPerCall=kpis.costPerCall;s.costPricedCalls=kpis.priced;}
    this.usage.add(s);if(cumulative){if(integer(cumulative.input_tokens))this.usage.cumulativeMismatch=cumulative.input_tokens!==this.usage.input;if(integer(cumulative.output_tokens)&&cumulative.output_tokens!==this.usage.output)this.usage.cumulativeMismatch=true;}
    this.lastCallModel=s.model;this.lastCallEffort=this.effort;this.callCount++;
    if(!reportedThisRecord&&this.reportedOutput!=null){this.reportedOutput=nonnegative(u.output_tokens)&&Number.isSafeInteger(this.reportedOutput+output)?this.reportedOutput+output:undefined;this.reportedReasoning=this.reportedReasoning!=null&&s.reasoningRecorded&&Number.isSafeInteger(this.reportedReasoning+reasoning)?this.reportedReasoning+reasoning:undefined;}
    if(s.outputRecorded&&Number.isSafeInteger(this.summedOutput+output))this.summedOutput+=output;else this.outputComplete=false;
    if(s.reasoningRecorded&&Number.isSafeInteger(this.summedReasoning+reasoning))this.summedReasoning+=reasoning;else this.reasoningComplete=false;
    const previous=this.forecastSamples.at(-1),delta=previous?s.input-previous.input:-1;
    if(previous&&previous.segment===this.contextSegment&&previous.model===s.model&&s.timestamp>=previous.timestamp&&delta>=0){
      this.growthIntervals.push({timestamp:s.timestamp,model:s.model,value:delta,identity:JSON.stringify([previous.timestamp,s.timestamp,previous.input,s.input,s.model])});
      if(this.growthIntervals.length>COMPACTION_DEFAULTS.PERSONAL_GROWTH_WINDOW)this.growthIntervals.shift();
    }
    this.forecastSamples.push({...s,segment:this.contextSegment});if(this.forecastSamples.length>120)this.forecastSamples.shift();
    this.samples.push(s);if(this.samples.length>120)this.samples.shift();
  }
  snapshot(task:{id:string;title:string;workspace?:string},session:RecordValue={},metadata:RecordValue={},available=true,now=Date.now(),personalGrowth?:PersonalGrowth) {
    const last=this.samples.at(-1),input=this.awaitingPostCompactionCall?this.compactedContext:last?.input,cached=this.awaitingPostCompactionCall||!last?.cachedRecorded?undefined:last.cached,fresh=cached!=null&&input!=null?input-cached:undefined;
    const contextPercent=input!=null&&this.contextLimit?input/this.contextLimit*100:undefined,started=date(session.updated_at),completed=this.compactions.at(-1)?.timestamp;
    const isCompacting=session.hook_event_name==='PreCompact'&&!!started&&!(completed&&completed>=started)&&!(last&&last.timestamp>started);
    const growth=rollingContextGrowth(this.forecastSamples.filter(s=>s.segment===this.contextSegment),personalGrowth),output=rollingTypicalOutput(this.samples,this.lastCallModel);
    const compactionValue=estimateCompactionValue({currentInput:isCompacting||this.awaitingPostCompactionCall?undefined:input,model:this.lastCallModel,
      serviceTier:last?.serviceTier,regionalProcessing:last?.regionalProcessing,growthPerCall:growth.effective,typicalOutput:output.effective,contextLimit:this.contextLimit},this.pricing,now);
    compactionValue.observedGrowthPerCall=growth.observed;
    compactionValue.assumptions.growth=growth;compactionValue.assumptions.output=output;
    if(isCompacting||this.awaitingPostCompactionCall)compactionValue.limitation='Waiting for a reliable post-compaction call';
    const speedSetting:SpeedSetting|undefined=available&&task.id===this.sessionId&&this.speed?.mode?
      {mode:this.speed.mode,recordedAt:this.speed.recordedAt}:undefined;
    return {version:1,task,turnStats:this.turns.snapshot(),turnTimeMs:available?this.turnTiming?.totalMs:undefined,sessionEnded:session.ended===true,status:!available?'Transcript unavailable · showing last recorded call':isCompacting?'Compacting…':session.ended===true?'Session ended · last recorded call':'Monitoring selected task',available,
      model:this.lastCallModel??session.model??metadata.model,effort:this.lastCallEffort??metadata.effort,speedSetting,input,cached,fresh,contextLimit:this.contextLimit,contextPercent,callCount:this.callCount,samples:this.samples,
      latestCompaction:completed,latestPayback:this.kpiHistory?.data.paybacks.at(-1),compactionCost:this.kpiHistory?summarize(this.kpiHistory.data.buckets).overhead:undefined,compactions:this.compactions.filter(c=>c.callPosition>=this.callCount-this.samples.length),isCompacting,awaitingPostCompactionCall:this.awaitingPostCompactionCall,fiveHour:this.fiveHour,weekly:this.weekly,
      attribution:this.contextAttribution,usage:this.usage,outputTotals:this.outputTotals,lastEvent:this.lastEvent,lastCall:last?.timestamp,
      cacheTemperature:cacheTemperature(last?.timestamp,now),contextHealth:health(contextPercent,[40,50,65,75]),freshHealth:fresh!=null&&fresh>=2000&&input&&fresh<=input?health(fresh/input*100,[10,25,37.5,50]):0,compactionValue};
  }
}
