import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { recordRouting } from './routing-trace.js';
import { acknowledgeStartup, startupState } from './startup.js';
import {installedVersion} from '../../shared/version.js';
import {pluginName,serverDisplayName,isDev} from '../../shared/identity.js';
import {analyticsGrains} from '../../shared/analytics-grain.js';
import {AutoUpdater} from './auto-update.js';
import {Updates, targets,compareVersions} from './updates.js';
import { Panels } from './panels.js';
import { Collector } from './collector.js';
import {Continuation} from './continuation.js';
import {stateRoot} from './platform.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const resourceUri = `ui://${pluginName}/panel-v${installedVersion}.html`;
const summaryUri = `ui://${pluginName}/turn-summary-v${installedVersion}.html`;
const server = new McpServer({ name: pluginName, version: installedVersion });
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const collector = new Collector();
collector.refreshPricing();
const panels = new Panels(collector);
let continuation:Continuation|undefined;
const continuations=()=>continuation??=new Continuation(stateRoot(),collector.account,undefined,undefined,id=>!!collector.store.metadata(id,true)[0]?.archived,()=>collector.store.continuationTargets());
try{continuations();}catch{/* Settings storage must not prevent local telemetry. */}
const resumeState=(panelId:string)=>{
  try{
    const {threadId,sourceThreadId}=panels.context(panelId);
    if(threadId&&sourceThreadId)return continuations().cachedView(threadId,sourceThreadId);
    return {available:false,enabled:false,mode:'off',offer:false,message:'Choose a chat.'};
  }catch{return {available:false,enabled:false,mode:'off',offer:false,message:'Continuation settings storage unavailable.'};}
};
process.on('exit',()=>continuation?.close());
process.stdin.on('end',()=>continuation?.close());
process.on('SIGTERM',()=>continuation?.close());
process.on('SIGINT',()=>continuation?.close());
const updates = new Updates(installedVersion);
const installer = new AutoUpdater();
const installationState = async()=>{const value=await installer.status();return value?.phase==='installed'&&compareVersions(installedVersion,value.version)>=0?undefined:value;};
const updateState = async()=>({...await updates.status(),installation:await installationState()});
process.on('exit', () => collector.close());
process.stdin.on('end', () => { collector.close(); void server.close(); });
process.on('SIGTERM', () => { collector.close(); process.exit(0); });
process.on('SIGINT', () => { collector.close(); process.exit(0); });
function hostID(extra: { _meta?: Record<string, unknown> }): string | undefined {
  return typeof extra._meta?.threadId === 'string' ? extra._meta.threadId : undefined;
}
// Normal UI results expose field shapes only. An explicitly armed local
// diagnostic can capture scoped routing values in recordRouting.
function metadataShape(value: unknown, depth = 0): unknown {
  if (depth > 3 || value === null || typeof value !== 'object') return typeof value;
  if (Array.isArray(value)) return 'array';
  return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [
    key.startsWith('/') || key.startsWith('file:') || /^[A-Za-z]:[\\/]/.test(key) ? '[path]' : key,
    metadataShape(item, depth + 1),
  ]));
}
function resource(name: string, uri: string, file: string, preferred: 'inline' | 'fullscreen') {
  server.registerResource(name, uri, {}, async () => ({ contents: [{
    uri, mimeType: 'text/html;profile=mcp-app',
    text: await readFile(path.join(root, 'ui/dist', file), 'utf8'),
    _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } },
      'openai/ui': { availableDisplayModes: preferred === 'inline' ? ['inline'] : ['inline', 'fullscreen'],
        preferredDisplayMode: preferred } },
  }] }));
}
resource('monitor-panel', resourceUri, 'panel.html', 'fullscreen');
resource('turn-summary', summaryUri, 'summary.html', 'inline');
const hookInput = {
  source: z.enum(['manual', 'hook']).optional(),
  sessionId: z.string().min(1).max(200).optional(),
  turnId: z.string().min(1).max(200).nullable().optional(),
};
server.registerTool('open_monitor', {
  title: serverDisplayName,
  description: isDev
    ? 'Open the local Token Monitor DEV panel when the user asks. The panel refreshes directly without further model calls.'
    : 'Open the expanded local TokenMonitor panel when requested by the user or by the enabled first-prompt startup instruction. Call once per chat for automatic startup; do not reopen on subsequent turns unless the user requests it. Attaching or mentioning the plugin alone does not open it. After opening, the panel refreshes directly without further model calls.',
  inputSchema: hookInput, annotations: {...annotations,openWorldHint:true},
  _meta: { ui: { resourceUri, visibility: ['model', 'app'] },
    'openai/ui': { entrypoints: [{ type: 'thread' }], preferredModelDisplayMode: isDev ? 'inline' : 'fullscreen' } },
}, async (args, extra) => {
  await recordRouting('open_monitor', args, extra);
  const firstOpen = await acknowledgeStartup(hostID(extra)).catch(() => false);
  if (isDev && args.source === 'hook' && !firstOpen) return { content: [] };
  collector.refreshPricing();
  const panelId = panels.create(hostID(extra));
  return { content: [], _meta: { monitor: { ...await panels.state(panelId), presentation: 'panel',
    startup: await startupState(hostID(extra)), metadataShape: metadataShape(extra._meta ?? {}) } } };
});
server.registerTool('get_monitor_state', {
  title: 'Refresh monitor', description: 'Refresh local token metrics and account allowances without a model turn. Account limits are read through the desktop app bridge. Task IDs must be discovered locally.',
  inputSchema: { panelId: z.string().uuid(), taskId: z.string().min(1).max(200).optional(),
    action: z.enum(['select','rescan']).optional(),query:z.string().max(200).optional(),includeArchived:z.boolean().optional(), revision: z.string().max(500).optional() },
  annotations: {...annotations,openWorldHint:true}, _meta: { ui: { visibility: ['app'] } },
}, async (args, extra) => {
  try { const monitor=await panels.state(args.panelId, args, hostID(extra));return { content: [], _meta: { monitor, updates: await updateState(),resume:resumeState(args.panelId) } }; }
  catch { return { isError: true, content: [], _meta: { error: 'Task unavailable. Refresh the local task list.' } }; }
});
server.registerTool('manage_continuation',{
  title:'Chat continuation settings',description:'Panel-only persistent permission to continue confirmed usage-interrupted work. Never retries an uncertain send.',
  inputSchema:{panelId:z.string().uuid(),threadId:z.string().min(1).max(200),action:z.enum(['status','enable','enable_all','disable','dismiss'])},
  annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:true},_meta:{ui:{visibility:['app']}},
},async(args,extra)=>{
  try{
    await panels.state(args.panelId,{},hostID(extra));
    const {sourceThreadId,threadId}=panels.context(args.panelId);
    if(!sourceThreadId||!threadId)throw Error('Open Token Monitor from a recognized chat and choose a local chat first.');
    if(threadId!==args.threadId)throw Error('The selected chat changed. Verify its title and try again.');
    const resume=await continuations().view(threadId,sourceThreadId,args.action,()=>panels.context(args.panelId).threadId===threadId);
    return {content:[],_meta:{resume}};
  }catch(error){return {isError:true,content:[],_meta:{error:error instanceof Error?error.message:'Unable to update continuation settings.'}};}
});
server.registerTool('get_history_storage', {
 title:'Inspect local history storage',description:'Read aggregate local storage diagnostics on demand.',
 inputSchema:{panelId:z.string().uuid()},annotations,_meta:{ui:{visibility:['app']}},
},async()=>{try{return {content:[],_meta:{storage:await collector.store.efficiency?.diagnostics()}};}catch{return {isError:true,content:[],_meta:{error:'Local history storage is temporarily unavailable.'}};}});
server.registerTool('get_history_analytics', {
 title:'Read local usage analytics',description:'Read aggregate spending and token usage from imported local history.',
 inputSchema:{period:z.enum(['all','7','30','90']),grain:z.enum(analyticsGrains).optional(),filters:z.object({model:z.string().max(512).optional(),effort:z.string().max(512).optional(),workspace:z.string().max(4096).optional()}).optional()},annotations,_meta:{ui:{visibility:['app']}},
},async({period,filters,grain})=>{
 try{
  if(!collector.store.efficiency)throw Error('History storage unavailable');
  if(filters||grain)return {content:[],_meta:{dashboard:await collector.store.efficiency.dashboard(period,filters??{},grain)}};
  return {content:[],_meta:{analytics:await collector.store.efficiency.analytics(period)}};
 }catch{return {isError:true,content:[],_meta:{error:'Local usage analytics are temporarily unavailable.'}};}
});
server.registerTool('open_usage_analytics', {
 title:`${serverDisplayName} Analytics`,
 description:'Open the standalone local usage dashboard.',
 inputSchema:{},annotations,
 _meta:{ui:{resourceUri,visibility:['app']},'openai/ui':{entrypoints:[{type:'global'}]}},
},async()=>{
 const panelId=panels.create();
 return {content:[],_meta:{monitor:await panels.state(panelId),analyticsHome:true}};
});
server.registerTool('manage_updates', {
  title: 'TokenMonitor updates', description: 'Panel-only release checks, preferences, and explicitly requested verified installation through Codex.',
  inputSchema: { action: z.enum(['opening','check','configure','dismiss','install']), automatic: z.boolean().optional(),
    target: z.enum(['auto',...targets]).optional(), version: z.string().max(200).optional() },
  annotations: {readOnlyHint:false, destructiveHint:true, openWorldHint:true}, _meta: { ui: { visibility: ['app'] } },
}, async args => {
  try {
    if(args.action==='install'){
      if(isDev)throw Error('DEV cannot replace the release installation.');
      await installer.start(await updates.status(),args.version??'');
      return {content:[],_meta:{updates:await updateState()}};
    }
    const status = args.action === 'opening' || args.action === 'check'
      ? await updates.check(args.action === 'opening')
      : await updates.configure(args.action === 'dismiss' ? {dismissVersion:args.version ?? ''} : {automatic:args.automatic,target:args.target});
    return {content:[],_meta:{updates:{...status,installation:await installationState()}}};
  } catch(error) { return {isError:true,content:[],_meta:{error:error instanceof Error?error.message:'Unable to access update settings.'}}; }
});
server.registerTool('list_tasks', {
  title: 'List monitored tasks', description: 'List recent local tasks for the panel picker.',
  inputSchema: { panelId: z.string().uuid(),query:z.string().max(200).optional(),includeArchived:z.boolean().optional() }, annotations, _meta: { ui: { visibility: ['app'] } },
}, async (args, extra) => {
  try { return { content: [], _meta: await panels.tasks(args.panelId, hostID(extra),args) }; }
  catch { return { isError: true, content: [], _meta: { error: 'Local tasks unavailable' } }; }
});

// Separate resource: rendering a turn-end card must not change the live panel's
// display mode or replace its session. Hook results may not render in all hosts.
server.registerTool('show_turn_summary', {
  title: 'Turn-end monitor summary',
  description: 'Show the separate inline TokenMonitor snapshot when the user requests the inline widget or an inline rendering test. This uses an inline-only resource and does not request expanded view. Do not call automatically at turn end.',
  inputSchema: hookInput, annotations: {...annotations,openWorldHint:true},
  _meta: { ui: { resourceUri: summaryUri, visibility: ['model', 'app'] },
    'openai/ui': { preferredModelDisplayMode: 'inline' } },
}, async (args, extra) => {
  await recordRouting('show_turn_summary', args, extra);
  const panelId = panels.create(hostID(extra));
  return { content: [], _meta: { monitor: { ...await panels.state(panelId), presentation: 'turn-summary',
    completedAt: new Date().toISOString(), metadataShape: metadataShape(extra._meta ?? {}) } } };
});

await server.connect(new StdioServerTransport());
