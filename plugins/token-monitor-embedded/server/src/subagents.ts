import {createHash} from 'node:crypto';
import {closeSync,existsSync,openSync,readSync,realpathSync,statSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {zstdDecompressSync} from 'node:zlib';
import {HistoryBuilder} from './history-builder.js';
import {date,integer,ThreadUsage} from './metrics.js';
import {TelemetryParser} from './parser.js';
import {contained,validID} from './platform.js';
import type {PricingSnapshot} from './pricing-cache.js';

const maximumBytes=16*1024*1024;
type Child={id:string;parent:string;file?:string};
type Totals={usage:ThreadUsage;calls:number;compactionCost:number;unknownCompaction:boolean};
type CachedChild={identity:string;signature:string;size:number;totals?:Totals;anchor?:string};
const anchorBytes=128;
const fingerprint=(head:Buffer,tail:Buffer)=>createHash('sha256').update(head).update(tail).digest('hex');

function stillGrowing(file:string,size:number,cached:CachedChild){
  if(!cached.anchor||size<=cached.size)return false;
  const length=Math.min(cached.size,anchorBytes),head=Buffer.alloc(length),tail=Buffer.alloc(length);
  const fd=openSync(file,'r');
  try{
    return readSync(fd,head,0,length,0)===length&&readSync(fd,tail,0,length,cached.size-length)===length&&
      fingerprint(head,tail)===cached.anchor;
  }finally{closeSync(fd);}
}

export class SubagentUsage {
  private cache=new Map<string,CachedChild>();
  private lastParsed=new Map<string,string>();
  constructor(private home:string){}

  read(parent:string, index:string, active:PricingSnapshot) {
    let db:DatabaseSync|undefined, rows:Child[], root:string;
    try{
      root=realpathSync(this.home);
      db=new DatabaseSync(index,{readOnly:true,allowExtension:false});
      rows=db.prepare(`WITH RECURSIVE descendants(id) AS (
        SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id=?
        UNION SELECT e.child_thread_id FROM thread_spawn_edges e JOIN descendants d ON e.parent_thread_id=d.id
        LIMIT 129
      ) SELECT d.id, e.parent_thread_id AS parent, t.rollout_path AS file
        FROM descendants d JOIN thread_spawn_edges e ON e.child_thread_id=d.id
        LEFT JOIN threads t ON t.id=d.id WHERE d.id<>? ORDER BY d.id`).all(parent,parent) as Child[];
    }catch{return;}finally{db?.close();}
    if(!rows.length)return;
    const usage=new ThreadUsage(active.pricing);
    let calls=0,agents=0,compactionCost=0,partial=rows.length>128,remaining=4;
    const children=rows.slice(0,128),last=this.lastParsed.get(parent);
    const start=(children.findIndex(row=>row.id===last)+1)%children.length;
    let lastAttempt:string|undefined;
    for(let i=0;i<children.length;i++){
      const row=children[(start+i)%children.length];
      let totals:Totals|undefined;
      try{
        if(!row.file||!path.isAbsolute(row.file)||!validID(row.id)||!validID(row.parent))throw Error();
        const archive=path.join(root,'archived_sessions',path.basename(row.file));
        const candidates=[row.file,archive].flatMap(file=>file.endsWith('.zst')?[file]:[file,file+'.zst']);
        const candidate=candidates.find(file=>(contained(this.home,file)||contained(root,file))&&existsSync(file));
        if(!candidate)throw Error();
        const file=realpathSync(candidate);
        if(!contained(root,file))throw Error();
        const stat=statSync(file);
        if(!stat.isFile()||stat.size>maximumBytes)throw Error();
        const identity=JSON.stringify([file,stat.dev,stat.ino,stat.birthtimeMs,active.basis,row.parent]);
        const signature=JSON.stringify([identity,stat.size,stat.mtimeMs,stat.ctimeMs]);
        const existing=this.cache.get(row.id);
        if(existing?.signature===signature)totals=existing.totals;
        else if(remaining>0){
          remaining--;
          lastAttempt=row.id;
          let parsed:ReturnType<SubagentUsage['parse']>|undefined;
          try{parsed=this.parse(file,stat.size,row,active);}catch{/* Retry when the source changes. */}
          totals=parsed?.totals;
          this.cache.delete(row.id);
          if(this.cache.size>=256)this.cache.delete(this.cache.keys().next().value!);
          this.cache.set(row.id,{identity,signature,size:stat.size,totals,anchor:parsed?.anchor});
        }else{
          partial=true;
          if(existing?.identity===identity&&stillGrowing(file,stat.size,existing))totals=existing.totals;
          else this.cache.delete(row.id);
        }
      }catch{this.cache.delete(row.id);/* A missing, oversized or unverified child leaves coverage partial. */}
      if(!totals){partial=true;continue;}
      if(totals.calls)agents++;
      calls+=totals.calls;
      compactionCost+=totals.compactionCost;
      partial||=totals.unknownCompaction;
      usage.include(totals.usage);
    }
    if(lastAttempt){
      this.lastParsed.delete(parent);
      this.lastParsed.set(parent,lastAttempt);
      if(this.lastParsed.size>64)this.lastParsed.delete(this.lastParsed.keys().next().value!);
    }
    return {usage,calls,agents,compactionCost,partial};
  }

  private parse(file:string,size:number,row:Child,active:PricingSnapshot) {
    // shortcut: retain bounded child snapshots in memory, use the durable importer when historical rollups are needed.
    const bytes=Buffer.alloc(size),fd=openSync(file,'r');
    try{
      let offset=0;
      while(offset<size){const count=readSync(fd,bytes,offset,size-offset,offset);if(!count)throw Error();offset+=count;}
    }finally{closeSync(fd);}
    const data=file.endsWith('.zst')?zstdDecompressSync(bytes,{maxOutputLength:maximumBytes}):bytes;
    if(data.length>maximumBytes)throw Error();
    const lines=data.toString('utf8').split('\n');
    lines.pop(); // Ignore an incomplete trailing record while a child is writing.
    const header=JSON.parse(lines[0]),meta=header?.payload;
    const birth=date(meta?.timestamp??header?.timestamp);
    const start=meta?.subagent_history_start_ordinal;
    if(header?.type!=='session_meta'||meta?.id!==row.id||meta.source?.subagent?.thread_spawn?.parent_thread_id!==row.parent||(!integer(start)&&!birth))throw Error();
    const usage=new ThreadUsage(active.pricing), history=new HistoryBuilder(active.pricing);
    const parser=new TelemetryParser(event=>{
      if(event.kind==='call'){usage.add(event.sample);history.call(event.sample,event.contextLimit);}
      if(event.kind==='compaction')history.compact(event.timestamp,event.usage,event.callPosition,event.reason);
      if(event.kind==='retained')history.retainedContext(event.tokens);
    },{numericOnly:true,pricing:active.pricing});
    for(let i=1;i<lines.length;i++){
      let record;try{record=JSON.parse(lines[i]);}catch{continue;}
      if(integer(start)&&integer(record?.ordinal)?record.ordinal>=start:!!birth&&(date(record?.timestamp)??'')>birth)parser.consume(record);
    }
    const details=history.data.compactions??[];
    const totals:Totals={usage,calls:parser.callCount,compactionCost:details.reduce((sum,c)=>sum+(c.totalCost??0),0),unknownCompaction:details.some(c=>c.totalCost==null)};
    const anchor=file.endsWith('.zst')?undefined:fingerprint(bytes.subarray(0,anchorBytes),bytes.subarray(-anchorBytes));
    return {totals,anchor};
  }
}
