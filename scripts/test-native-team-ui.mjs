// @desktop-test {"feature":[""]}
import assert from 'node:assert/strict';
import { build } from 'vite';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

const parent = resolve('tmp');
await mkdir(parent, { recursive: true });
const directory = await mkdtemp(join(parent, 'native-team-ui-'));
const local = path => resolve(path).replaceAll('\\', '/');
const source = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { TeamWorkspace } from '${local('src/features/team/TeamWorkspace.tsx')}';
import { AssistantStageButton } from '${local('src/features/desktop/AssistantStageButton.tsx')}';
import { WorkspaceChatNavigation } from '${local('src/features/sidebar/WorkspaceChatNavigation.tsx')}';
import { NativeTeamSidebar } from '${local('src/features/team/TeamSidebar.tsx')}';
import { takeBushItDocumentRequest } from '${local('src/features/mdPresentation/bushItDocuments.ts')}';
import * as pages from '${local('src/features/mdPresentation/bushItPageStore.ts')}';
import { publishFileEditEvent } from '${local('src/backend/fileEditEvents.ts')}';
import { useTeamWorkspace, useTeamChoices, refreshTeamWorkspace } from '${local('src/features/team/teamWorkspaceStore.ts')}';
import { setComposerStyle } from '${local('src/features/composer/composerStyle.ts')}';
import '${local('src/styles/theme.css')}';
import '${local('src/styles/app.css')}';
window.setComposerStyle=setComposerStyle; window.publishFileEditEvent=publishFileEditEvent; window.records = { agents: [], teams: [], runs: [] }; window.calls = []; window.sessionInputs=[];window.fixtureConversations={};window.workspaceCalls=[];
window.refreshTeamWorkspace=refreshTeamWorkspace;
const TeamChoiceProbe=React.memo(function TeamChoiceProbe(){window.teamChoiceState=useTeamChoices();window.teamChoiceRenders=(window.teamChoiceRenders||0)+1;return null;});
window.fileResult=null; window.fileCalls=[]; window.cardbushDesktop={ensureTaskWorkspace:async id=>{workspaceCalls.push(id);return 'D:/task-workspaces/'+id},markdownFile:async input=>{fileCalls.push(input);if(input.action==='save')return {path:'D:/workflow.md',text:input.text,revision:'file-v1'};return fileResult;}};
window.command = async ({kind,payload:input}) => {
  window.calls.push({kind, input:structuredClone(input)});
  const list = kind==='runtime.agent_registry' ? records.agents : records.teams;
  if(input.action==='list') return structuredClone(kind==='runtime.agent_registry' ? list : {teams:list,runs:records.runs});
  if(kind==='runtime.agent_registry' && input.action==='get') {
    const agent=list.find(record=>record.definition.id===input.agent_id);
    if(!agent) throw Error('Unavailable Agent');
    return structuredClone(agent);
  }
  if(input.action==='save') {
    if(window.deferSave) await new Promise(resolve=>window.finishSave=resolve);
    const prior=list.find(record=>record.definition.id===input.definition.id);
    if(kind==='runtime.team_workflow' && window.beforeTeamSave) {
      const edit = window.beforeTeamSave; delete window.beforeTeamSave;
      edit(prior);
    }
    if((prior?.revision??0)!==input.expected_revision) throw Error('Definition changed. Read its current revision before saving.');
    const receipt={revision:input.expected_revision+1,updatedAt:new Date().toISOString(),definition:structuredClone(input.definition)};
    if(prior) list.splice(list.indexOf(prior),1,receipt); else list.push(receipt);
    return structuredClone(receipt);
  }
  if(input.action==='delete') { const index=list.findIndex(record=>record.definition.id===(input.agent_id||input.team_id)); list.splice(index,1); return {deleted:true}; }
  if(input.action==='stop') { records.runs.find(run=>run.id===input.run_id).status='stopped'; return {stopped:true}; }
  throw Error('Unexpected command: '+JSON.stringify(input));
};
function Fixture(){ window.teamState=useTeamWorkspace();
  React.useEffect(()=>{const listener=event=>{ if(event.detail.id==='builtin:md-presentation')window.documentRequest=takeBushItDocumentRequest(); };window.addEventListener('cardbush-open-application',listener);return()=>window.removeEventListener('cardbush-open-application',listener);},[]);

  const [portal,setPortal]=React.useState(null);window.setCreationPortal=setPortal;
  const [inspector,setInspector]=React.useState(null);
  const inspectorContext=React.useCallback(value=>{window.creationInspector=value;setInspector(value);},[]);
  const changed=React.useCallback(()=>{window.conversationRefreshes=(window.conversationRefreshes||0)+1},[]);
  return <div className="app theme-dark" data-inspector-session={inspector?.sessionId} style={{display:'flex',height:'100vh',background:'var(--surface)',overflow:'hidden','--sidebar-width':'240px'}}><TeamChoiceProbe/><NativeTeamSidebar language="zh"
    assistantEntry={<AssistantStageButton language="zh" active={false} unread={2} onOpen={()=>{window.openedAssistant=true}}/>}
    workspaceNavigation={<WorkspaceChatNavigation language="zh" projectsActive={false} onProjects={()=>{}} onNewChat={()=>{}}/>}/><TeamWorkspace language="zh" chatOptions={{onInspectorContext:inspectorContext,composerPortalTarget:portal,onConversationChanged:changed}} onOpenConversation={id=>window.openedConversation=id}/></div>; }
createRoot(document.getElementById('root')).render(<Fixture/>);
`;
try {
  const result = await build({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' }, plugins: [{
    name: 'native-team-fixture', enforce: 'pre',
    resolveId(id, importer) {
      if (id === 'fixture:creation-api') return '\0creation-api';
      if (id.endsWith('__native_team_fixture__.tsx')) return '\0native-team-fixture.tsx';
      if (id.includes('ElectronRuntimeSession') && importer?.endsWith('teamWorkspaceStore.ts')) return '\0native-team-transport';
      if (id === '../../backend/api' && importer?.endsWith('creationConversationBackend.ts')) return '\0creation-api';
      if (id === '../../backend/conversationBackend' && importer?.endsWith('creationConversationBackend.ts')) return '\0creation-local-backend';
      if (id === '../../backend/conversationRuntime' && (importer?.endsWith('creationConversationBackend.ts') || importer?.endsWith('AgentDefinitionInspector.tsx'))) return '\0creation-runtime';
      if (id === '../../backend/api' && importer?.endsWith('CreationConversation.tsx')) return '\0creation-chat-api';
      if (id === '../../hooks/useCardbushChat' && importer?.endsWith('CreationConversation.tsx')) return '\0creation-chat-hook';
      // The shared ChatPanel/runtime has its own tests. Keep file-to-conversation
      // integration deterministic without calling a paid provider here.
      if (id === '../mdPresentation/CreationConversation' && importer?.endsWith('TeamGraphWorkspace.tsx')) return '\0creation-chat';
    },
    load(id) {
      if (id === '\0native-team-fixture.tsx') return source;
      if (id === '\0native-team-transport') return 'export const createDesktopRuntimeSession=()=>({client:{command:async(input,decode)=>decode(await window.command(input))},dispose(){}});';
      if (id === '\0creation-api') return `export async function createConversation(input){ window.creationSessionInput=input; sessionInputs.push(input);const root=input.projectDir||await cardbushDesktop.ensureTaskWorkspace(input.sessionId); const conversation={id:input.sessionId,title:input.title,preview:'',updatedAt:new Date().toISOString(),projectDir:input.projectDir,metadata:{...input.metadata,workspace_mode:input.projectDir?'project':'task',...(input.projectDir?{project_dir:root}:{task_dir:root}),...(window.fixtureWorkspace?{runtimeWorkspace:{workspaceDir:window.fixtureWorkspace}}:{})}};fixtureConversations[input.sessionId]=conversation;return conversation;}export const runtimeConversation=value=>value;`;
      if (id === '\0creation-local-backend') return `import {createConversation} from 'fixture:creation-api';export const localConversationBackend={createConversation};`;
      if (id === '\0creation-runtime') return `export const conversationRuntime=()=>({client:{getSession:async id=>fixtureConversations[id],command:async(input,decode)=>decode(await window.command(input))},dispose(){}});`;
      if (id === '\0creation-chat') return `import React from 'react'; import {CreationConversation as View} from '${local('src/features/mdPresentation/CreationConversation.tsx')}'; export function CreationConversation(props){window.creationChatProps=props;return React.createElement(View,props);}`;
      if (id === '\0creation-chat-api') return `export async function fetchModelConfigs(){return {models:['test-model','test-other'].map(id=>({id,provider:'test',apiKey:'',baseUrl:'https://example.invalid/v1',modelName:id==='test-model'?'Test model':'Other model',apiProtocol:'openai_responses',maxContextTokens:400000,maxCompletionTokens:128000})),defaultModelId:'test-model'};}export async function saveModelReasoning(){}`;
      if (id === '\0creation-chat-hook') return `import {useRef,useState} from 'react'; import {readUserPrompt,promptContextMetadata} from '@cardbush/bush-protocol'; const noop=()=>{},asyncNoop=async()=>{};
        export function useCardbushChat(models,available,options,backend){const [messages,setMessages]=useState([]);const [model,setModel]=useState('test-model'),[permission,setPermission]=useState('ask_for_approval');window.creationControls={model,permission};const [conversation,setConversation]=useState(()=>options.initialPreparedConversation||fixtureConversations[options.activeConversationId]||{id:options.activeConversationId,title:'创作',preview:'',updatedAt:''});const current=useRef(conversation);current.current=conversation;return {
          activeMessages:messages,activeTurnId:'',loading:false,messagesLoading:false,sending:false,stopping:false,skills:[],activeConversation:conversation,
          selectedModel:model,setSelectedModel:setModel,permissionMode:permission,subagentPermissionRouting:'inherit',referencePlanMode:'off',reasoningLevel:'default',
          queuedMessageCount:0,queuedMessages:[],queuedMessagePreview:'',pendingInteraction:null,
          error:null,notice:null,clearError:noop,clearNotice:noop,refreshActiveSession:asyncNoop,setPermissionMode:value=>{(window.permissionChanges??=[]).push(value);setPermission(value);},setSubagentPermissionRouting:noop,setReferencePlanMode:noop,setReasoningLevel:noop,
          cancelSending:noop,retryFailedUserMessage:asyncNoop,regenerateAssistantMessage:asyncNoop,editUserMessageAndRegenerate:asyncNoop,
          sendTurnGuidance:asyncNoop,retryTurnGuidance:asyncNoop,sendQueuedMessageAsGuidance:asyncNoop,removeQueuedMessage:noop,reorderQueuedMessage:noop,
          replyToInteraction:asyncNoop,cancelPendingInteraction:noop,toggleQueueLock:noop,
          sendMessage:async(text,...args)=>{if(current.current.metadata?.ui_draft){const value=await backend.createConversation({sessionId:current.current.id,title:current.current.title,projectDir:current.current.projectDir});current.current=value;setConversation(value);}window.creationSubmitted=text;const prompt=readUserPrompt(text);args[5]?.();setMessages([{id:'writing-user',role:'user',content:prompt.text,metadata:promptContextMetadata(prompt),createdAt:new Date().toISOString(),conversationId:options.activeConversationId},{id:'writing-reply',role:'assistant',content:'已更新文档，可以在左侧继续编辑。',status:'completed',createdAt:new Date().toISOString(),conversationId:options.activeConversationId}]);}
        };}`;
    },
  }], build: { outDir: directory, emptyOutDir: true, minify: false, lib: { entry: resolve('__native_team_fixture__.tsx'), formats: ['iife'], name: 'NativeTeamFixture' } } });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap(item => item.output);
  const entry = outputs.find(item => item.type === 'chunk' && item.isEntry);
  const styles = outputs.filter(item => item.type === 'asset' && item.fileName.endsWith('.css'));
  await writeFile(join(directory, 'index.html'), `<!doctype html><html><head><meta charset="utf-8">${styles.map(item => `<link rel="stylesheet" href="${item.fileName}">`).join('')}</head><body><div id="root"></div><script src="${entry.fileName}"></script></body></html>`);
  const require = createRequire(import.meta.url), env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const run = spawnSync(require('electron'), ['scripts/test-native-team-ui-worker.cjs', directory], { env, windowsHide: true, stdio: 'inherit', timeout: 60000 });
  assert.equal(run.status, 0, String(run.error ?? 'Native Team UI failed'));
} finally {
  assert.ok(directory.startsWith(parent + sep + 'native-team-ui-'));
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
