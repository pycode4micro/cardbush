/** Wire-facing types shared by the renderer and service. No host imports. */
import type { RuntimeEvent, ReasoningEffort, RuntimePermissionMode, RuntimeSessionTurnRequest, IndividuationSettings, WorkerConnectionSnapshot, RoomRelayAvailability } from '@cardbush/bush-protocol' with { 'resolution-mode': 'import' };
export const agentApiPath = '/api/agent/v1';
export type AgentEventRequest = { sessionId: string; turnId: string; afterSequence?: number };
export type AgentEventFrame = { type: 'ready'; agentId: string } | { type: 'event'; event: RuntimeEvent }
  | { type: 'heartbeat' } | { type: 'end'; afterSequence: number | null } | { type: 'error'; error: string };
export type AgentSendInput = { individuation?: IndividuationSettings; queueOnly?: boolean; sourceEnabled?: boolean; conversationStyle?: import('@cardbush/bush-product-agent', { with: { 'resolution-mode': 'import' } }).ConversationStyleSettings; visionEnabled?: boolean; supersession?: RuntimeSessionTurnRequest['supersession']; turnId?: string; files?: string[]; images?: string[]; goalObjective?: string; userMessageMetadata?: Record<string, unknown>; requestId: string; sessionId: string; text: string; modelId: string; permissionMode: RuntimePermissionMode; language: string; reasoningEffort?: ReasoningEffort | null; planEnabled?: boolean; disabledSkills?: string[]; subagentPermissionRouting?: 'user' | 'parent' };
export type AgentProject = { id: string; name: string; path: string };
export type AgentSessionItem = { sessionId: string; metadata?: Record<string, unknown>; updatedAt?: string };
export type AgentJob = {
  /** Host-created source, never accepted from chat.send or external message text. */
  botSourceRef?: string;
  id: string; sessionId: string; turnId: string; createdAt: string; startedAt?: string; completedAt?: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted'; error?: string; input: AgentSendInput;
  goalContinuation?: boolean;
  goalSource?: { goalId: string; afterTurnId: string };
  manualRelease?: boolean;
  guidance?: { turnId: string; messageId: string; createdAt: string; applied?: boolean; mode?: 'append_context' | 'interrupt_and_continue' };
  delegation?: { parentSessionId: string; parentTurnId: string; permissionRouting?: 'user' | 'parent'; queue?: boolean; outputOnly?: true; worker?: import('@cardbush/bush-protocol', { with: { 'resolution-mode': 'import' } }).RemoteSubagentRequest['worker'] };
};
export type AgentInfo = { protocol: 'cardbush.agent.v1'; apiVersion: 1; eventStreams: ['sse', 'ndjson']; id: string; name: string; platform: string; desktopSetup?: import('./agentDesktopTypes.js').AgentDesktopSetup; roomRelay?: RoomRelayAvailability; capabilities: {
  workerInteraction?: { profile: 'subagent-remote-proton'; version: '0.1'; binding: 'cardbush-http'; permissions: 'parent_delegate' | 'human_required'; permissionRouting?: true; outputOnly?: true; operations?: import('@cardbush/bush-protocol', { with: { 'resolution-mode': 'import' } }).SubagentInteractionCapabilities['operations'] };
  fileTransfer?: number; roomRelay?: 1; sessionHistoryPaging?: boolean; webRestricted?: boolean; webRemoteAgents?: boolean; desktop: boolean; computerUse: boolean; browserUi: boolean; durableQueue: true; eventReplay: true; projects: true; models: true; plugins: boolean; tools?: boolean; delegation?: boolean; conversationUi?: boolean; conversationManagement?: boolean; sharedConversation?: boolean; sharedSettings?: boolean; sharedConfiguration?: boolean; sharedConfigurationVersion?: number; sandboxSettings?: boolean; pluginMarketplace?: boolean;
} };
export type AgentReadiness = {
  protocol: 'cardbush.agent_readiness.v1';
  roomRelay: RoomRelayAvailability;
  defaultModel: { status: 'configured' } | { status: 'blocked'; code: string };
};
export const agentOperations = ['webhooks.command', 'workers.command', 'devices.command', 'web.configure', 'web.files', 'web.layers', 'web.activity', 'info', 'desktop.status', 'desktop.frame', 'desktop.take', 'desktop.release', 'desktop.input', 'projects.list', 'projects.save', 'projects.remove', 'projects.default',
  'sessions.list', 'sessions.create', 'sessions.get', 'sessions.page', 'sessions.rename', 'sessions.update', 'sessions.fork', 'sessions.delete', 'sessions.bind',
  'chat.send', 'chat.queue', 'chat.jobs', 'chat.stop', 'chat.events', 'delegation.submit', 'delegation.prepare', 'delegation.control', 'delegation.room_relay', 'conversation.catalog', 'conversation.extracts', 'files.read', 'files.list', 'files.upload', 'files.pasted-text', 'runtime.command', 'product.command',
  'plugins.install', 'plugins.uninstall', 'plugins.connections', 'plugins.connections.save', 'plugins.configure', 'plugins.marketplace',
  'configuration.sync', 'browser.connector', 'mcp.list', 'mcp.configure', 'mcp.remove', 'mcp.reconnect', 'instructions.get', 'instructions.save'] as const;
export type AgentOperation = typeof agentOperations[number];
export type AgentSshTunnel = { connectionId: string; remoteHost: string; remotePort: number };
export type AgentConnection = {
  id: string; name: string; transport: 'http'; url: string; migrationIssue?: string;
  hasToken: boolean; agentId?: string; connected: boolean; info?: AgentInfo;
  sshTunnel?: AgentSshTunnel;
  connectionState?: WorkerConnectionSnapshot['connectionState'];
  connectionError?: string;
  connectionErrorCode?: WorkerConnectionSnapshot['connectionErrorCode'];
  lastCheckedAt?: string;
  verifiedAt?: string;
  configurationError?: string;
  configurationWarnings?: string[];
};
export type AgentConnectionInput = { id?: string; name: string; transport: 'http'; url?: string; token?: string; sshTunnel?: AgentSshTunnel | null };
export interface AgentDesktopApi {
  list(): Promise<AgentConnection[]>;
  save(input: AgentConnectionInput): Promise<AgentConnection[]>;
  remove(id: string): Promise<AgentConnection[]>;
  connect(id: string): Promise<AgentInfo>;
  disconnect(id: string): Promise<void>;
  call(id: string, operation: AgentOperation, input?: Record<string, unknown>): Promise<unknown>;
  watchEvents(id: string, input: AgentEventRequest, listener: (frame: AgentEventFrame) => void): () => void;
  filePreview(id: string, sessionId: string, path: string): Promise<{ id: string; url: string }>;
  releaseFilePreview(id: string): Promise<void>;
}
