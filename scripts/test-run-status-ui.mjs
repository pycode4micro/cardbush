// @desktop-test {"feature":[""]}
import assert from 'node:assert/strict';
import { build } from 'vite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

const parent = resolve('tmp');
await mkdir(parent, { recursive: true });
const directory = await mkdtemp(join(parent, 'run-status-ui-'));
const source = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { McpActivationStatus } from '${resolve('src/features/chatMessages/McpActivationStatus.tsx').replaceAll('\\', '/')}';
import { MessageBubble } from '${resolve('src/features/chatMessages/MessageBubble.tsx').replaceAll('\\', '/')}';
import { publishModelActivity } from '${resolve('src/runtime-client/modelActivity.ts').replaceAll('\\', '/')}';
import { projectRuntimeTurnMessages } from '${resolve('src/backend/runtimeSessionMessageProjection.ts').replaceAll('\\', '/')}';
import { applyTurnTerminalSnapshot } from '${resolve('src/features/chatMessages/transcript/liveMessageUpdates.ts').replaceAll('\\', '/')}';
import { normalizeChatMessagesForDisplay } from '${resolve('src/features/chatMessages/transcript/messageProjection.ts').replaceAll('\\', '/')}';
import '${resolve('src/styles/theme.css').replaceAll('\\', '/')}';
import '${resolve('src/styles/app.css').replaceAll('\\', '/')}';
import '${resolve('src/styles/appearance.css').replaceAll('\\', '/')}';
const initial = {protocol:'bush.mcp_snapshot_result.v1',snapshotId:'fixture',revision:1,pendingRevision:2,applicationState:'pending',servers:[]};
const target = {serverId:'blender',snapshotId:'fixture',revision:2,initial};
window.checks=0; window.aborts=0;
window.fixtureSnapshot = () => window.checks < 2 ? initial : {...initial,revision:2,pendingRevision:undefined,applicationState:'applied',servers:[{id:'blender',health:'ready',tools:[]}]};
const root = createRoot(document.getElementById('root'));
const executions = [
 {id:'download', name:'terminal_exec', state:'completed',summary:'下载素材',createdAt:'2026-09-08T13:01:30Z',metadata:{nativeResult:{terminalSessionId:'terminal',state:'running'}}},
 {id:'permission',name:'configure_mcp_server',state:'awaiting_permission',summary:'配置 Blender MCP',createdAt:'2026-09-08T13:01:31Z',metadata:{}},
 {id:'verify',name:'terminal_exec',state:'running',summary:'检查已下载文件',createdAt:'2026-09-08T13:01:32Z',metadata:{}}
];
const no = async () => {};
const startedAt = new Date(Date.now() - 125000).toISOString();
window.fixtureNarration = '正文位置保持稳定。';
window.renderFixture = (active, phase = 'mixed', language = 'zh') => {
 const selected = phase === 'idle' ? [] : phase === 'running' ? [executions[2]] :
  phase === 'waiting' ? [executions[1]] : phase === 'background' ? [executions[0]] :
  phase === 'settled' ? executions.map(item => ({...item,state:'completed',metadata:{}})) : executions;
 const toolExecutions = selected.map(item => ({...item,output:'',contentOffset:window.fixtureNarration.length,contentOffsetExplicit:true}));
 root.render(<div className="app theme-dark" data-phase={phase} data-language={language} style={{minWidth:0,width:'100%'}}><main style={{padding:32,width:'100%',maxWidth:760,boxSizing:'border-box'}}>
  <MessageBubble message={{id:'progress',turnId:'fixture-turn',role:'assistant',content:window.fixtureNarration,status:active?'running':'completed',
    toolExecutions,metadata:{cardbush_turn_started_at:startedAt}}}
   language={language} sending={active} activeTurnId={active?'fixture-turn':''} activeAssistantMessageId={active?'progress':''}
   onRegenerate={no} onEditUserMessage={no} onRetryGuidance={no} onRevertChangeReport={no}/>
  <McpActivationStatus target={target} isActive={active} language={language}/>
 </main></div>);
};
window.unmountFixture = () => root.unmount();
let failureRoot;
window.renderFailure = (language, { readOnlyActions = false, sending = false } = {}) => {
 failureRoot ??= createRoot(document.getElementById('root'));
 const no = async () => {};
 failureRoot.render(<div className="app theme-dark" style={{minWidth:0,width:'100%',padding:24,boxSizing:'border-box'}}>
  <MessageBubble message={{id:'failure',turnId:'retry-turn',role:'assistant',content:'',status:'failed',metadata:{stop_reason:'invalid_request_error',stop_details:{status:400,message:'400 Tool names must be unique.'}}}}
   language={language} readOnlyActions={readOnlyActions} sending={sending} activeTurnId="" activeAssistantMessageId="" onRegenerate={async message => {window.retryTurn=message.turnId}} onEditUserMessage={no} onRetryGuidance={no} onRevertChangeReport={no}/>
 </div>);
};
window.renderStopped = (language, reason, history, empty = false) => {
 const sessionId = 'stop-session', turnId = 'stop-turn', createdAt = '2026-12-20T10:14:49Z', completedAt = '2026-12-20T10:15:11Z';
 const messages = empty ? [] : ['First step', 'Last step'].map((content, index) => ({
   messageId: 'step-' + index, turnId, createdAt, turnSequence: 2, messageIndex: index, message: {role:'assistant',content}
 }));
 const projected = history
   ? projectRuntimeTurnMessages({messages,turnId,createdAt,completedAt,turnSequence:2,status:'stopped',reason},sessionId)
   : applyTurnTerminalSnapshot({[sessionId]:messages.map(({messageId,message}) => ({...message,id:messageId,turnId,createdAt,status:'streaming'}))},
       sessionId,'step-1',{turnId,status:'stopped',stopped:true,stopReason:reason,completedAt})[sessionId];
 const rows = normalizeChatMessagesForDisplay(projected);
 const no = async () => {};
 failureRoot.render(<div className="app theme-dark" data-fixture={reason} data-history={String(history)}>
   {rows.map(message => <MessageBubble key={message.id} message={message} language={language} sending={false} activeTurnId=""
    activeAssistantMessageId="" onRegenerate={no} onEditUserMessage={no} onRetryGuidance={no} onRevertChangeReport={no}/>)}
 </div>);
};
window.renderPlan = (reason, status = 'completed', theme = 'theme-dark') => {
 failureRoot ??= createRoot(document.getElementById('root'));
 const nodes = [{id:'auth',step:'提交生成',status:'waiting',waitingKind:'user',waitingFor:'生成设置'},
  {id:'receive',step:'接收成片',status:'waiting',waitingKind:'background',waitingFor:'生成任务'},
  {id:'verify',step:'核对成片',status:'waiting',waitingKind:'dependency',waitingFor:'成片文件'}];
 failureRoot.render(<div className={'app ' + theme} data-plan-reason={reason} style={{minWidth:0,width:'100%',padding:24,boxSizing:'border-box'}}>
  <MessageBubble message={{id:'plan',role:'assistant',content:'准备成果已保存。',status,
   taskPlan:{protocol:'bush.task_plan.v1',planId:'plan',sessionId:'session',nodes,active:true,explanation:''},
   metadata:{stop_reason:reason}}}
   language="zh" sending={false} activeTurnId="" activeAssistantMessageId="" onRegenerate={no} onEditUserMessage={no} onRetryGuidance={no} onRevertChangeReport={no}/>
 </div>);
};
const clockStart = Date.UTC(2026, 10, 9, 8, 10, 21);
window.clockEvent = (kind, seconds) => {
 const time = new Date(clockStart + seconds * 1000).toISOString();
 const payload = kind === 'turn_terminal' ? {completedAt:time} : {startedAt:time};
 publishModelActivity({kind,turnId:'clock-turn',payload,createdAt:new Date(clockStart + (seconds + 4) * 1000).toISOString()});
};
window.renderClock = (phase, seconds) => {
 const start = clockStart;
 window.clockSeconds = seconds;
 Date.now = () => start + window.clockSeconds * 1000;
 const active = phase !== 'done';
 const turnId = phase === 'pending' ? undefined : 'clock-turn';
 const final = phase === 'final' || phase === 'done';
 const metadata = turnId ? {} : {optimistic_request_id:'clock-user'};
 if (final) metadata.transcript_kind = 'assistant_final';
 if (!active) {
   metadata.cardbush_turn_started_at = new Date(start).toISOString();
   metadata.cardbush_turn_completed_at = new Date(start + 28000).toISOString();
 }
 const prior = {id:'tool-owner',role:'assistant',turnId,content:'Checking files'};
 const message = {id:'clock-reply',role:'assistant',turnId,createdAt:new Date(start - 38000).toISOString(),
   content:final?'Reply':'',status:active?'streaming':'completed',metadata,loopHistory:final?[prior]:undefined};
 failureRoot.render(<MessageBubble message={message} language="zh" sending={active} activeTurnId={active && turnId || ''}
   activeAssistantMessageId={active?message.id:''}
   onRegenerate={no} onEditUserMessage={no} onRetryGuidance={no} onRevertChangeReport={no}/>);
};
window.renderFixture(true);
`;
try {
  const result = await build({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' }, plugins: [{
    name: 'run-status-fixture',
    enforce: 'pre',
    resolveId(id) {
      if (id.endsWith('__run_status_fixture__.tsx')) return '\0run-status-fixture.tsx';
      if (id.endsWith('runtime-client/ElectronRuntimeSession')) return '\0run-status-runtime';
    },
    load(id) {
      if (id === '\0run-status-fixture.tsx') return source;
      if (id === '\0run-status-runtime') return `export function createDesktopRuntimeSession(){return {dispose(){},client:{getMcpSnapshot(signal){window.checks++; signal.addEventListener('abort',()=>window.aborts++,{once:true}); return Promise.resolve(window.fixtureSnapshot());}}};}`;
    },
  }], build: { outDir: directory, emptyOutDir: true, minify: false,
    lib: { entry: resolve('__run_status_fixture__.tsx'), formats: ['es'] } } });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap(item => item.output);
  const entry = outputs.find(item => item.type === 'chunk' && item.isEntry);
  assert.ok(entry);
  const css = outputs.filter(item => item.type === 'asset' && item.fileName.endsWith('.css'));
  await writeFile(join(directory, 'index.html'), `<!doctype html><html><head><meta charset="utf-8">${css.map(item => `<link rel="stylesheet" href="${item.fileName}">`).join('')}</head><body><div id="root"></div><script type="module" src="${entry.fileName}"></script></body></html>`);
  const require = createRequire(import.meta.url);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const run = spawnSync(require('electron'), ['scripts/test-run-status-ui-worker.cjs', directory], {
    env, windowsHide: true, stdio: 'inherit', timeout: 25_000,
  });
  assert.equal(run.status, 0, String(run.error ?? 'UI fixture failed'));
} finally {
  assert.ok(directory.startsWith(parent + sep + 'run-status-ui-'));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
