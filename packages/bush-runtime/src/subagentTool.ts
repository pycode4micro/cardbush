import { resolveToolReferenceName } from './toolReferenceNames.js';
import { definitionActivity } from './toolActivity.js';
import { projectScope } from './eventOwner.js';
import { decodeRecoveryMode, freshChildInput, recoveryModeField } from './taskRecovery.js';
import { assistantDelegationOrigins } from './assistantDelegationOrigins.js';
import { taskReceiptDelivery, withTaskDelivery } from './taskResultDelivery.js';
import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { registeredAgentPreset, presetOptions, presetForProfile, assertPresetDispatch } from './registeredAgentPresets.js';
import { registerTeamSubmission } from './teamSubmission.js';
import { observeRemoteResult } from './remoteChildResult.js';
import { uiText, resolveUiLanguage } from '@cardbush/platform/i18n';
import { randomUUID, createHash } from "node:crypto";
import { withToolFailureFacts } from './toolFailureFacts.js';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

import {
  BUSH_ACTION_MANIFEST_PROTOCOL, BUSH_TOOL_CALL_PROTOCOL,
  PERSONAL_ASSISTANT_SESSION,
  assistantOriginMessageIdsSchema,
  isPluginAgentId, pluginAgentId, type AgentDirectoryRecord,
  applyAgentThreadTurnPolicy,
  capPermissionMode,
  REPORT_DELIVERY_INSTRUCTIONS,
  resolveSubagentName,
  SUBAGENT_NAME_MAX_LENGTH,
  type ModelRequest, type SessionSnapshot,
  type RemoteSubagentRequest,
  type RemoteSubagentAccepted,
  type RemoteSubagentResult,
  type RuntimeGuidanceRequest,
  type RegisteredAgent,
  type DefinitionReceipt,
  remoteResponseSchema, remoteObservationSchema, type RemoteControl, type RemoteObservation, type RemoteResponse,
  type SubagentTask, type SubagentInteractionCapabilities,
} from "@cardbush/bush-protocol";

import {
  buildChildTurnRequest,
  inheritedChildMessages,
  resolveSubagentPermissions,
  resolveChildTurn,
  type ChildTurnRunner,
  type SubagentPermissionPolicy,
} from "./childTurn.js";
import type { SubagentTaskStore } from "./subagentTaskStore.js";
import type { ParentWorkspaceAuthority, ToolRegistry, ToolHandlerContext, ToolAdmissionContext } from "./toolRegistry.js";
import { decodeSave, saveRegistrations, type Registration } from './agentRegistration.js';
import { REGISTERED_AGENT_SCHEMA, activeRegistration, validateRegisteredHooks } from './registeredAgents.js';
import { activePluginAgent, resolveAgent, remoteTargets, type AgentSources, type RemoteAgentDirectory } from './agentCatalog.js';
import { assertParentAgent, childAgentToolDenial, CHILD_DELEGATION_ACTION, nestedDelegationRestriction } from './childAgentPolicy.js';
import { pluginCommandDeniesTool } from './pluginCommandTools.js';
import { ForkContextPool } from './forkContext.js';
import { registerSubagentOptions } from './subagentOptions.js';
import { CLEAN_AGENT_SETTINGS_SCHEMA, decodeCleanAgentSettings, decodeToolOrSkillNames, prepareResumedChildModel, type CleanAgentSettings, type SubagentModelCatalog } from './cleanAgentSettings.js';
import { pluginAgentTools, validateAgentSkills } from './pluginExtensions.js';
import { childConversationPage, childConversationReadHint, continuedChildTools, type ChildConversationSource } from './subagentConversation.js';
import { boundModelTools, presentTool } from './toolPresentation.js';
import { onlySubagentArguments, SUBAGENT_ARGUMENTS, subagentDisclosureActions, subagentInputSchema } from './subagentContract.js';
import { childApprovalReceipt } from './childApproval.js';
import { SubagentInteractions, observationControl, queuedChild } from './subagentInteractions.js';
import { childTaskReceipt } from './childExecutionReceipt.js';

export const SUBAGENT_TOOL = "subagent" as const;

function interactionMessageId(context: ToolHandlerContext<unknown>): string {
  return 'child-message-' + createHash('sha256').update(JSON.stringify([context.sessionId, context.turnId, context.toolCall.id])).digest('hex');
}

function fallbackSubagentName(sessionId: string, language: unknown) {
  // The child session survives follow-ups; task IDs and assignment messages do not.
  return uiText(resolveUiLanguage(language))('runtime.subagentName', { id: sessionId.slice(-8) });
}

export interface RemoteSubagentBridge extends RemoteAgentDirectory {
  connection?(input: { action: import('@cardbush/bush-protocol').WorkerConnectionAction; connectionId: string }, signal?: AbortSignal): Promise<import('@cardbush/bush-protocol').WorkerConnectionSnapshot>;
  /** Acknowledge only after the remote service durably accepts this task. */
  run(input: RemoteSubagentRequest, signal?: AbortSignal, onAccepted?: RemoteSubagentAccepted): Promise<RemoteSubagentResult>;
  read?(input: { connectionId: string; agentId?: string; parentSessionId: string; sessionId: string }, signal?: AbortSignal): Promise<SessionSnapshot | undefined>;
  readReceipt?(input: { connectionId: string; agentId?: string; parentSessionId: string; sessionId: string; locator: string }, signal?: AbortSignal): Promise<{ text: string }>;
  guide?(input: { connectionId: string; agentId?: string; parentSessionId: string; sessionId: string; turnId: string; messageId: string; content: string }, signal?: AbortSignal): Promise<unknown>;
  control?(input: { connectionId: string; agentId?: string; parentSessionId: string; control: RemoteControl }, signal?: AbortSignal): Promise<unknown>;
}

export interface SubagentInput {
  prompt: string;
  files?: string[];
  name?: string;
  mode: 'fork' | 'clean';
  systemPrompt?: string;
  allowedTools?: string[];
  settings?: CleanAgentSettings;
  runInBackground?: boolean;
  taskId?: string;
  recoveryMode?: ReturnType<typeof decodeRecoveryMode>;
  originMessageIds?: string[];
  delivery?: 'queue' | 'insert';
  response?: RemoteResponse;
  reportApproval?: boolean;
  targetAgent?: string;
  agentId?: string;
  registration?: Registration;
}

export interface SubagentExecutionOptions {
  waitForResult?: boolean;
  onStarted?: (identity: { taskId: string; sessionId: string }) => Promise<void>;
  agent?: AgentDirectoryRecord;
  taskId?: string;
  eventTools?: string[];
  serviceThread?: { claim(): void; reads?: string[]; grant?: AbortSignal };
  team?: { id: string; nodeId: string; runId: string; originMessageIds?: string[]; eventTools?: string[] };
}
export interface SubagentDispatcher {
  dispatch(context: ToolHandlerContext<SubagentInput>, options?: SubagentExecutionOptions): Promise<unknown>;
  enqueueThread(parent: ModelRequest, anchor: string, taskId: string, text: string, claim: () => void, signal?: AbortSignal, reads?: string[]): Promise<unknown>;
  control(context: ToolHandlerContext<unknown>, control: RemoteControl): Promise<unknown>;
  reconcile(parentSessionId: string, taskId?: string): void;
  refreshResults(parentSessionId: string, signal?: AbortSignal): Promise<void>;
  closeObservations(): void;
  readConversation?(context: ToolHandlerContext<unknown>, taskId: string, cursor?: string): Promise<unknown>;
}

export interface JoinedSubagentResult {
  taskId: string;
  message: { role: "user"; name: "subagent_result" | "background_tool_result"; content: string };
}

export type SubagentChildRunner = (
  request: Parameters<ChildTurnRunner>[0], signal?: AbortSignal, parent?: ParentWorkspaceAuthority,
) => ReturnType<ChildTurnRunner>;

export function registerSubagentTool(
  registry: ToolRegistry,
  tasks: SubagentTaskStore,
  runChild: SubagentChildRunner,
  options: AgentSources & {
    createTaskId?: () => string;
    createRequestId?: () => string;
    createSessionId?: () => string;
    createTurnId?: () => string;
    createMessageId?: () => string;
    asyncDispatch?: boolean;
    /** Background execution and automatic delivery have independent owners. */
    watchBackground?: (sessionId: string, turnId: string) => boolean;
    /** The dispatch receipt must match the host's actual delivery scope. */
    onAsyncResult?: (input: {
      parentSessionId: string;
      parentTurnId: string;
      taskId: string;
      result: Promise<{ role: "user"; name: "subagent_result"; content: string } | null>;
    }) => boolean | 'active_turn';
    onInteraction?: (parentSessionId: string, taskId: string, observation: RemoteObservation, controlTool: 'subagent' | 'request_subagent') => void;
    permissionPolicy?: SubagentPermissionPolicy;
    models?: SubagentModelCatalog;
    remoteAgents?: RemoteSubagentBridge;
    inheritBrowserScope?: (parentSessionId: string, childSessionId: string, signal?: AbortSignal) => Promise<void>;
    guideChild?: (input: RuntimeGuidanceRequest) => Promise<unknown>;
    localControl?: (task: SubagentTask, control: RemoteControl, signal?: AbortSignal) => Promise<unknown>;
    reconcileChild?: (task: SubagentTask) => void;
    eventWorkSignal?: (request?: ModelRequest) => AbortSignal | undefined;
    runBackground?: <T>(session: string, turn: string, taskId: string, run: (signal: AbortSignal) => Promise<T>) => Promise<T>;
    saveChildRequest?: (request: Parameters<SubagentChildRunner>[0]) => Promise<void>;
    forkContexts?: ForkContextPool;
    loadChildRequest?: (sessionId: string) => Promise<Parameters<SubagentChildRunner>[0] | undefined>;
    readChildConversation?: (sessionId: string) => ChildConversationSource | undefined;
  } = {},
): SubagentDispatcher | undefined {
  // Task conversation reads retain the same ownership check,
  // remote bridge and privacy-preserving conversation projection.
  const readConversation = async (context: ToolHandlerContext<unknown>, taskId: string, cursor?: string) => {
    const nested = context.turn?.request.metadata.subagentDepth === 1 && context.turn.request.metadata.agentRole === 'child';
    if (nested) assertNestedOwner(context);
    else assertParentAgent(context.turn?.request);
    const task = tasks.get(context.sessionId, taskId);
    if (!task) throw new Error('This child task does not belong to the current parent conversation.');
    if (nested && task.remote) throw new Error('Nested child control is local.');
    if (context.turn?.request.metadata.toolExecutionPolicy === 'web_restricted' && !task.remote) throw new Error('Only remote child conversations are available.');
    const session = task.remote
      ? await options.remoteAgents?.read?.({ ...task.remote, parentSessionId: context.sessionId, sessionId: task.childSessionId }, context.signal)
      : options.readChildConversation?.(task.childSessionId);
    if (!session) throw new Error('The child conversation is not available yet.');
    return { taskId: task.taskId, turnId: task.childTurnId, ...(task.agentName ? { agentName: task.agentName } : {}), status: task.status, ...childConversationPage(session, cursor) };
  };
  registerTeamSubmission(registry);
  if (registry.resolve(SUBAGENT_TOOL)) return;
  const createTaskId = options.createTaskId ?? (() => `subagent_task_${randomUUID()}`);
  const createRequestId = options.createRequestId ?? (() => `subagent_request_${randomUUID()}`);
  const createSessionId = options.createSessionId ?? (() => `subagent_session_${randomUUID()}`);
  const createTurnId = options.createTurnId ?? (() => `subagent_turn_${randomUUID()}`);
  const createMessageId = options.createMessageId ?? (() => `subagent_message_${randomUUID()}`);
  const observationShutdown = new AbortController();
  const forks = options.forkContexts ?? new ForkContextPool();
  const localRuns = new Map<string, { controller: AbortController; request: Parameters<SubagentChildRunner>[0] }>();
  const reconciled = new Set<string>();
  const reconcile = (parent: string, taskId?: string) => {
    if (reconciled.has(parent)) return;
    for (const task of tasks.restoredLocalRuns(parent, taskId)) options.reconcileChild?.(task);
    if (!taskId) reconciled.add(parent);
  };
  const localCapabilities: SubagentInteractionCapabilities = { operations: [
    ...(options.localControl ? ['observe', 'respond', 'cancel'] as const : []),
    ...(options.guideChild ? ['insert'] as const : []), ...(options.loadChildRequest ? ['queue'] as const : []),
  ] };
  registerSubagentOptions(registry, { ...options, background: !!options.runBackground, localInteractions: localCapabilities });
  async function checkLiveRole(task: SubagentTask) {
    if (task.agentConfiguration) await activeRegistration(options.agents, task.agentConfiguration.id, task.agentConfiguration.revision);
    if (task.agentProfileId && isPluginAgentId(task.agentProfileId)) {
      const request = localRuns.get(task.taskId)?.request ?? await options.loadChildRequest?.(task.childSessionId);
      await activePluginAgent(options, task.agentProfileId, request?.metadata.pluginAgentFingerprint);
    }
  }
  const interactions: SubagentInteractions = new SubagentInteractions(tasks, task => task.remote ? {
    capabilities: { operations: options.remoteAgents?.control ? ['observe', 'queue', 'insert', 'respond', 'cancel'] : options.remoteAgents?.guide ? ['insert'] : [] },
    control: async (task, control, context) => {
      const binding = task.remote?.worker ?? task.agentConfiguration;
      if (binding && (control.operation === 'message' || control.operation === 'respond')) {
        await activeRegistration(options.agents, binding.id, binding.revision);
        context.signal?.throwIfAborted();
      }
      if (options.remoteAgents?.control) return options.remoteAgents.control({ ...task.remote!, parentSessionId: context.sessionId, control }, context.signal);
      if (control.operation === 'message' && control.delivery === 'insert' && options.remoteAgents?.guide)
        return options.remoteAgents.guide({ ...task.remote!, parentSessionId: context.sessionId, sessionId: task.childSessionId,
          turnId: task.childTurnId, messageId: control.messageId, content: control.text }, context.signal);
      throw new Error('unsupported_operation');
    },
  } : {
    capabilities: localCapabilities,
    control: async (task, control, context) => {
      if (control.operation === 'message') {
        if (task.status !== 'running' || queuedChild(task)) throw new Error('stale_target');
        await checkLiveRole(task);
        if (options.inheritBrowserScope) {
          await options.inheritBrowserScope(context.sessionId, task.childSessionId, context.signal);
          await checkLiveRole(task);
        }
        context.signal?.throwIfAborted();
        return options.guideChild!({ protocol: 'bush.runtime_guidance.v1', sessionId: task.childSessionId, turnId: task.childTurnId,
          messageId: control.messageId, content: control.text, createdAt: new Date().toISOString(), mode: 'interrupt_and_continue',
          metadata: { subagentAuthor: 'parent', realtimeParent: true, realtimeParentSessionId: context.sessionId, realtimeTaskId: task.taskId } });
      }
      if (control.operation === 'cancel') {
        if (task.status !== 'running') {
          if (!task.diagnostics?.receipt?.terminals.length || !options.localControl) return { status: task.status };
          const result = await options.localControl(task, control, context.signal) as { terminals?: unknown[] };
          return { status: task.status, terminals: result.terminals ?? [] };
        }
        const run = localRuns.get(task.taskId);
        if (run) {
          run.controller.abort(new DOMException('Child task stopped by its parent', 'AbortError'));
          const timeout = AbortSignal.timeout(5000);
          await tasks.waitForCompletion(context.sessionId, task.taskId, context.signal ? AbortSignal.any([context.signal, timeout]) : timeout);
          return { status: tasks.get(context.sessionId, task.taskId)!.status };
        }
      }
      if (control.operation === 'respond') {
        await checkLiveRole(task);
        context.signal?.throwIfAborted();
      }
      return options.localControl!(task, control, context.signal);
    },
  }, (task, text, context) => dispatch({ ...context, input: { mode: 'fork', prompt: text, taskId: task.taskId, delivery: 'queue',
    runInBackground: (context.input as SubagentInput | undefined)?.runInBackground } }, {}, true));

  registry.register<SubagentInput>({
    definition: {
      name: SUBAGENT_TOOL,
      description:
        "Delegate one assignment to one child per call. Select a local, plugin or built-in Agent by agent_id or create an ad-hoc child. Independent assignments can run concurrently in separate calls. Choose team when the host should schedule a saved dependency workflow and resume unfinished steps. Follow up on an owned child with task_id and prompt: running children receive guidance; finished children resume their thread and name. Give ad-hoc children short responsibility names. Fork continuations inherit the current parent model; configured clean children retain theirs. Use tasks to inspect, stop or read child threads when needed. Follow result_delivery in the receipt; when automatic, continue independent work and reconcile subagent_result on arrival, without polling. Independent peers use an available collaboration plugin. Host permissions and child restrictions remain enforced.",
      inputSchema: subagentInputSchema({
        type: "object",
        additionalProperties: false,
        properties: {
          ...(options.agents ? {
            action: { type: 'string', enum: ['run', 'save', 'delete'], default: 'run', description: 'run dispatches work. save creates or updates a reusable Agent configuration. delete removes the configuration and retains recorded threads.' },
            agent: REGISTERED_AGENT_SCHEMA,
            expected_revision: { type: 'integer', minimum: 0, description: 'Required for save/delete. 0 creates a new definition; otherwise use its observed revision.' },
          } : {}),
          ...(options.agents || options.loadPluginAgents ? {
            agent_id: { type: 'string', description: 'Exact ID from list_subagent_options.registered_agents or builtin_agents, including the plugin namespace when present. Starts a clean child. Use task_id for follow-ups.' },
          } : {}),
          prompt: { type: "string", minLength: 1, description: "Child assignment or follow-up text: necessary facts, original user's communication language, expected output and handoffs. Required for messages; omit when answering with response, whose text/decision is the complete reply. Distinguish pending dependencies from confirmed facts." },
          delivery: { type: 'string', enum: ['insert', 'queue'], description: 'Owned task_id follow-up, local or remote. For corrections or extra facts needed by the current task, omit delivery or use insert: the active turn receives guidance at its next safe boundary; dispatched tools finish first. Use queue only for separate work that should start after the current turn finishes. Queued work has not reached the active turn. An explicit insert requires an active target.' },
          response: { ...z.toJSONSchema(remoteResponseSchema), description: 'Answer a pending interaction from an owned child task. For awaiting_solution, use kind: answer, its interactionId and the answer as text. Omit prompt and delivery. Confirm the answer to the user only after this call succeeds. Permissions need their exact actionDigest and a structured decision. Human-required approval cannot be granted by a parent model. Use tasks inspect if the pending interaction is unknown.' },
          report_approval: { type: 'boolean', description: 'With a permission response, set true only when the user explicitly asked to be told about this approval. Omit for routine approvals. This does not grant permissions or change who decides.' },
          name: { type: 'string', minLength: 1, maxLength: SUBAGENT_NAME_MAX_LENGTH, description: renderPromptTemplate('subagent-name-description') },
          ...(options.remoteAgents ? { target_agent: { type: 'string', description: 'Saved HTTP Agent ID from list_subagent_options.remote_agents. Supply prompt, target_agent and optional name/run_in_background; follow up with task_id. Uses its own workspace, model, tools and instructions; parent history, credentials and local paths are not copied. Results arrive as subagent_result.' } } : {}),
          ...(options.loadChildRequest || options.guideChild || options.remoteAgents ? { recovery_mode: recoveryModeField, task_id: { type: 'string', minLength: 1, description: 'Owned child taskId from a subagent result, or task_id with kind=subagent from tasks list. Never substitute agent_id, childSessionId, team run_id or a workflow node ID. Supply task_id and prompt, with optional run_in_background; default resume retains history and host. Fresh recovery modes require a settled task and a new prompt without delivery or response.' } } : {}),
          mode: { type: 'string', enum: ['fork', 'clean'], default: 'fork', description: 'fork starts from a snapshot of the parent conversation. clean starts an independent thread using agent_id or an explicit system_prompt and settings. Discover saved configurations with list_subagent_options. Use task_id to continue an existing thread.' },
          system_prompt: { type: 'string', minLength: 1, description: 'Required for an unregistered clean Agent; omit when using agent_id or fork. Sets the actual system message. Host permissions cannot be overridden.' },
          allowed_tools: { type: 'array', uniqueItems: true, items: { type: 'string', minLength: 1 }, description: 'Clean mode only. Exact work tool names from your exposed catalog; omitted keeps the parent catalog, [] permits no work tools. Team assignments retain team_submit unless explicitly disabled. Intersects with any plugin Agent role and host restrictions. Enforced at execution, not just a prompt suggestion.' },
          settings: CLEAN_AGENT_SETTINGS_SCHEMA,
          ...(options.runBackground ? { run_in_background: { type: 'boolean', description: 'True runs a local child in the background. Text Assistant dispatches local work in the background by default. Remote targets return after service acceptance.' } } : {}),
          origin_message_ids: structuredClone(z.toJSONSchema(assistantOriginMessageIdsSchema, { io: 'input' })),
        },
      }),
    },
    disclosureActions: options.agents ? subagentDisclosureActions : undefined,
    projectModelDefinition: (definition, scope, request) => {
      const builtins = request && options.agents ? presetOptions(request) : [];
      const hints = builtins.map(agent => `agent_id="${agent.id}": ${agent.description}`).join(' ');
      const description = scope.canRecall
        ? 'Dispatch one child per call; independent assignments can run concurrently. Select local and plugin Agents by their exact agent_id. Follow result_delivery for the returned taskId. Automatic results arrive separately without polling. Use tasks inspect for progress or stored results. Use task_id and prompt to continue, or task_id and response to answer an interaction. Omitted delivery guides an active task or resumes a finished task on its original host; queue schedules later work. Use team for saved dependency workflows. For explicit clean configuration, load get_tool_schema with name=subagent. Saved configurations: get_tool_schema with name=subagent and action=save (one or batch) or delete.'
        : definition.description;
      const fields = scope.canRecall ? ['action', 'name', 'prompt', 'agent_id', 'task_id', 'recovery_mode', 'target_agent', 'run_in_background',
        'delivery', 'response', 'report_approval', 'origin_message_ids'] : Object.keys(definition.inputSchema.properties as object);
      return presentTool(definition, {
        fields, ...(scope.canRecall ? { actions: ['run'] } : {}),
        description: hints ? `Dispatch these built-in Agents directly with agent_id and prompt. ${hints} ${description ?? ''}` : description,
        properties: {
          ...(scope.canRecall && options.agents ? { action: { type: 'string', enum: ['run'], default: 'run', description: 'Dispatch or continue a child thread.' } } : {}),
          ...(hints ? { agent_id: { type: 'string', minLength: 1, description: `Exact registered Agent ID. ${hints} Use list_subagent_options for other Agents.` } } : {}),
        },
      });
    },
    manifest: {
      effect_kind: "delegation",
      operation: "agent.delegate",
      risk: "low",
      owner: "runtime_subagent",
      dispatch_scope: "child_session",
      mutating: true,
    },
    parallelSafe: true,
    visibleToChild: true,
    childDispatchRecovery: (request, identity) => {
      const name = 'request_subagent';
      const nested = registry.resolve(name);
      if (request.metadata.pluginAgentDontAsk === true)
        return 'This role disallows the required approval request. Report the dependency to your parent Agent.';
      if (nested?.manifest.operation !== CHILD_DELEGATION_ACTION ||
          !request.tools.some(tool => tool.name === name) || !boundModelTools(request).some(tool => tool.name === name) ||
          nested.modelAvailable?.(request) === false || childAgentToolDenial(request, nested) || pluginCommandDeniesTool(request, name))
        return 'Nested delegation is unavailable under the current tool policy. Report the dependency to your parent Agent.';
      const owner = nestedOwner(request.metadata, identity);
      if (!owner) return 'There is no matching active parent-owned assignment. Report the dependency to your parent Agent.';
      return nestedCapacityRestriction(owner) ??
        'For a new local child, use request_subagent with a prompt. Your parent Agent must approve this assignment once. Do not resubmit denied work.';
    },
    decodeInput: decodeInput,
    activity: (input, value) => input.registration?.action === 'save' ? definitionActivity(value, 'agent_id') : undefined,
    execute: context => dispatch(context),
  });
  if (options.localControl) {
    const definition = registry.resolve(SUBAGENT_TOOL)!.definition;
    const fields = ['prompt', 'name', 'mode', 'system_prompt', 'allowed_tools', 'settings',
      'agent_id', 'task_id', 'response', 'report_approval'];
    registry.register<SubagentInput>({
      definition: { ...presentTool(definition, { fields, description:
        'Request one additional local child for the current assignment. Both fork (the current context cut) and clean (an explicit system prompt or a saved local Agent configuration) are supported. The owning parent receives a one-time approval before launch. Use task_id with response for an owned pending interaction. Results return to this conversation.' }),
        name: 'request_subagent' },
      manifest: { effect_kind: 'delegation', operation: CHILD_DELEGATION_ACTION, risk: 'low', owner: 'runtime_subagent', dispatch_scope: 'child_session', mutating: true },
      visibleToChild: true,
      nestedCallable: false,
      modelAvailable: request => !nestedDelegationRestriction(request.metadata),
      decodeInput: value => {
        if (!value || typeof value !== 'object' || Object.keys(value).some(key => !fields.includes(key))) {
          throw new Error('Nested delegation only accepts local fork or clean assignments and interactions with their owned tasks.');
        }
        const input = decodeInput(value);
        if (input.taskId && !input.response) throw new Error('Use task_id here only to answer an owned pending interaction.');
        return input;
      },
      authorize: async context => {
        assertNestedOwner(context);
        const { binding, employee } = await resolveAgent(options, context.input.agentId);
        if (context.input.agentId && (!binding?.definition.enabled || employee?.definition.remote)) {
          return { kind: 'deny', code: 'nested_agent_unavailable', message: 'Select an enabled local Agent configuration.' };
        }
        if (context.input.response) return { kind: 'allow' };
        checkNestedCapacity(context);
        return { kind: 'ask', request: {
          reason: `Approve one local child execution for this assignment. Mode: ${context.input.mode}. Assignment: ${context.input.prompt}`,
          actions: [CHILD_DELEGATION_ACTION],
          targets: [{ kind: 'opaque', value: context.input.taskId ?? context.input.agentId ?? context.input.name ?? context.input.mode }],
          capabilityIds: [nestedCapability(context, binding)],
        } };
      },
      execute: context => dispatch(context, {}, false, true),
    });
  }
  return { dispatch, reconcile, refreshResults, closeObservations: () => observationShutdown.abort(),
    enqueueThread: (parent, anchor, taskId, text, claim, signal, reads) => {
      const request = { ...parent, requestId: taskId, turnId: `turn-${taskId}` };
      const registration = registry.resolve(SUBAGENT_TOOL)!;
      return dispatch({ requestId: taskId, sessionId: request.sessionId, turnId: request.turnId,
        toolCall: { protocol: BUSH_TOOL_CALL_PROTOCOL, id: taskId, name: SUBAGENT_TOOL, argumentsText: '{}' },
        actionManifest: { protocol: BUSH_ACTION_MANIFEST_PROTOCOL, manifest_id: taskId, ...registration.manifest },
        input: { taskId: anchor, mode: 'fork', prompt: text, delivery: 'queue', allowedTools: parent.tools.map(tool => tool.name) }, capabilityIds: [],
        // MCP actions already in a running turn return an explicit denial after
        // revocation. Local reads terminate immediately. Never start a queued successor.
        signal: reads ? signal : undefined, turn: { request, contextMessages: [] }, invokeTool: async () => { throw Error('Thread delivery does not invoke parent tools.'); },
        recordWorkspaceChange: () => {},
      }, { taskId, serviceThread: { claim, reads, grant: signal } }, true);
    },
    control: (context, control) => {
      if (context.turn?.request.metadata.agentRole === 'child') {
        assertNestedOwner(context);
        if (tasks.get(context.sessionId, control.taskId)?.remote) throw new Error('Nested child control is local.');
      }
      reconcile(context.sessionId);
      return interactions.control(context, control, context.turn?.request.metadata.agentRole === 'child');
    },
    ...(options.readChildConversation || options.remoteAgents?.read ? { readConversation } : {}) };

  async function refreshResults(parentSessionId: string, signal?: AbortSignal) {
    reconcile(parentSessionId);
    if (!options.remoteAgents?.control || !options.remoteAgents.read) return;
    for (const task of tasks.list(parentSessionId)) {
      if (!task.resultWatched || !task.remote || task.status !== 'running' || tasks.startedHere(parentSessionId, task.taskId)) continue;
      try {
        const result = await observeRemoteResult(tasks, options.remoteAgents, task, signal);
        if (result) tasks.finish({ parentSessionId, taskId: task.taskId, ...result });
      } catch (error) {
        signal?.throwIfAborted();
        tasks.observe(parentSessionId, task.taskId, tasks.get(parentSessionId, task.taskId)?.observation,
          error instanceof Error ? error.message : String(error));
      }
    }
  }

  function nestedOwner(metadata: ModelRequest['metadata'], identity: Pick<ModelRequest, 'sessionId' | 'turnId'>) {
    const parent = metadata.parentSessionId, id = metadata.subagentTaskId;
    const owner = typeof parent === 'string' && typeof id === 'string' ? tasks.get(parent, id) : undefined;
    if (owner && !owner.remote && owner.status === 'running' && owner.childSessionId === identity.sessionId &&
        owner.childTurnId === identity.turnId) return owner;
  }

  function assertNestedOwner(context: ToolAdmissionContext) {
    const metadata = context.turn?.request.metadata;
    const restriction = metadata && nestedDelegationRestriction(metadata);
    const owner = metadata && !restriction && nestedOwner(metadata, context);
    if (!owner) {
      throw Object.assign(new Error((restriction ?? 'Nested delegation requires a running, parent-owned local assignment.') +
        ' Report any unmet dependency to your parent Agent.'), { code: 'nested_delegation_unavailable' });
    }
    return owner;
  }

  function nestedCapability(context: ToolAdmissionContext<SubagentInput>, binding?: AgentDirectoryRecord) {
    const assignment = [context.sessionId, context.turnId, context.toolCall.id, context.input, binding];
    return `${CHILD_DELEGATION_ACTION}:${createHash('sha256').update(JSON.stringify(assignment)).digest('hex')}`;
  }

  function nestedCapacityRestriction(owner: SubagentTask) {
    const owned = tasks.list(owner.parentSessionId, owner.parentTurnId).filter(task => !task.remote)
      .flatMap(task => tasks.list(task.childSessionId, task.childTurnId));
    if (owned.length >= 4) return 'This root turn has used all four nested executions. Report the dependency to your parent Agent.';
    if (owned.filter(task => task.status === 'running').length >= 2)
      return 'Both concurrent nested executions are in use. Continue independent work or report the dependency to your parent Agent.';
  }

  function checkNestedCapacity(context: ToolAdmissionContext<SubagentInput>) {
    const restriction = nestedCapacityRestriction(assertNestedOwner(context));
    if (restriction) throw Object.assign(new Error(restriction), { code: 'nested_delegation_limit' });
  }

  async function dispatch(caller: ToolHandlerContext<SubagentInput>, execution: SubagentExecutionOptions = {}, queued = false, nested = false): Promise<unknown> {
      const eventWork = options.eventWorkSignal?.(caller.turn?.request);
      eventWork?.throwIfAborted();
      let context = { ...caller, signal: eventWork && caller.signal ? AbortSignal.any([caller.signal, eventWork]) : eventWork ?? caller.signal };
      if (!context.turn) throw new Error("Subagent dispatch requires the parent Turn context.");
      if (context.input.allowedTools) context.input = { ...context.input,
        allowedTools: context.input.allowedTools.map(name => registry.hostToolName(resolveToolReferenceName(name, context.turn))) };
      if (nested) assertNestedOwner(context);
      else assertParentAgent(context.turn.request);
      reconcile(context.sessionId);
      const selected = context.input.taskId ? tasks.get(context.sessionId, context.input.taskId) : undefined;
      const mode = context.input.recoveryMode ?? 'resume';
      const source = mode !== 'resume' ? selected : undefined;
      const lineage = !source ? {} : mode === 'rebase'
        ? { recoveredFromTaskId: source.taskId } : { restartedFromTaskId: source.taskId };
      if (mode !== 'resume') {
        if (!source || nested || queued || execution.team || execution.serviceThread || execution.agent)
          throw Error('Fresh recovery requires an owned standalone child in its parent conversation.');
        if (tasks.runningForChild(context.sessionId, source.childSessionId).length)
          throw Error('This child session is still running.');
        context.input = freshChildInput(source, context.input);
      }
      if (context.turn.request.metadata.toolExecutionPolicy === 'web_restricted' &&
          (context.input.registration || context.input.agentId || context.input.systemPrompt || context.input.settings || context.input.allowedTools || context.input.runInBackground || execution.team || execution.agent))
        throw new Error('This deployment only permits administrator-registered remote Agents.');
      if (context.input.registration) {
        if (!options.agents) throw new Error('Registered Agents are unavailable in this host.');
        const input = context.input.registration;
        if (input.action === 'delete') { await options.agents.remove(input.id, input.revision, context.signal); return { deleted: true, agent_id: input.id }; }
        return saveRegistrations(options.agents, input, options, context.turn.request, context.signal);
      }
      const previous = source ? undefined : selected;
      const selection = await resolveAgent(options, context.input.agentId, execution.agent);
      const { employee, binding } = selection;
      if (source && !!source.remote !== !!(context.input.targetAgent || employee?.definition.remote))
        throw Error('The execution host changed. Start a new task after verifying the connection.');
      try {
        assertPresetDispatch(context.turn.request, presetForProfile(selected?.agentProfileId));
        assertPresetDispatch(context.turn.request, registeredAgentPreset(employee?.definition.id));
      } catch (error) {
        throw withToolFailureFacts(error as Error, { dispatch: 'not_started', effects: 'none', result: 'known' });
      }
      if (nested && !context.input.response && !context.capabilityIds.includes(nestedCapability(context, binding))) {
        const changed = context.capabilityIds.some(id => id.startsWith(CHILD_DELEGATION_ACTION + ':'));
        throw withToolFailureFacts(Object.assign(new Error(changed
          ? 'The nested assignment changed after its approval was requested.'
          : 'The owning parent has not approved this nested execution.'), { code: changed ? 'nested_delegation_changed' : 'parent_approval_required' }),
        { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'correct_input' });
      }
      if (context.input.agentId && !binding) throw new Error('The registered Agent does not exist. Use agent_id from list_subagent_options.registered_agents[].id to start a new child, or task_id from a subagent result to continue an existing child.');
      if (nested && (context.input.targetAgent || previous?.remote || employee?.definition.remote)) {
        throw new Error('Nested delegation is limited to local children.');
      }
      if (context.turn.request.metadata.toolExecutionPolicy === 'web_restricted' &&
          (!context.input.targetAgent && !previous?.remote || previous && !previous.remote))
        throw new Error('Local subagent execution is forbidden in this deployment.');
      if (context.input.taskId && !previous) throw new Error('Only a subagent task owned by this parent conversation can receive a follow-up. Use taskId from the subagent result or task_id with kind=subagent from tasks list; Agent configuration IDs, childSessionId and Team run IDs are not child task IDs.');
      if (previous && previous.origin !== 'subagent' && !context.input.response && context.input.delivery !== 'insert' && (!execution.team || previous.teamId !== execution.team.id)) throw new Error('This task belongs to a Team workflow node. Use team resume with the workflow run_id for unfinished steps, or tasks to inspect/stop the workflow run.');
      const origins = execution.team ? { originMessageIds: execution.team.originMessageIds } :
        assistantDelegationOrigins(context.turn.request, context.input.originMessageIds,
          context.turn.request.metadata.assistantReportId ? selected?.originMessageIds : previous?.originMessageIds);
      if (!queued && (context.input.delivery === 'queue' || context.input.response)) {
        if (!previous) throw new Error('Interaction requires an owned task_id.');
        const receipt = await interactions.control(context, { profile: 'subagent-remote-proton', version: '0.1',
            contextId: previous.childSessionId, taskId: previous.taskId, messageId: interactionMessageId(context),
            ...(context.input.response ? { operation: 'respond', response: context.input.response } : { operation: 'message', delivery: context.input.delivery!, text: context.input.prompt }) }, nested);
        return context.input.response ? childApprovalReceipt(receipt, context.input.response, context.input.reportApproval === true) : receipt;
      }
      // An older task ID addresses the same child even after a later continuation.
      const running = previous && tasks.runningForChild(context.sessionId, previous.childSessionId).find(task => !queuedChild(task));
      if (running && context.input.delivery !== 'queue') {
        try {
          const messageId = interactionMessageId(context);
          const receipt = await interactions.control(context, { profile: 'subagent-remote-proton', version: '0.1',
            operation: 'message', delivery: 'insert', contextId: running.childSessionId, taskId: running.taskId, messageId, text: context.input.prompt });
          if (receipt && typeof receipt === 'object' && 'pendingSolutionId' in receipt && typeof receipt.pendingSolutionId === 'string')
            return { status: 'awaiting_solution', taskId: running.taskId, interactionId: receipt.pendingSolutionId,
              instructions: 'The child is waiting for a solution answer. The guidance was not queued. If the user has answered, call subagent with this task_id and response: {kind: "answer", interactionId, text}. Confirm delivery only after that call succeeds.' };
          const rejected = receipt && typeof receipt === 'object' && 'accepted' in receipt && receipt.accepted === false;
          return { status: rejected ? 'not_delivered' : 'message_queued', delivery: 'insert', taskId: running.taskId,
            ...(running.agentName ? { agentName: running.agentName } : {}), childSessionId: running.childSessionId, receipt };
        } catch (error) {
          if (context.input.delivery === 'insert' || tasks.get(context.sessionId, running.taskId)?.status === 'running') throw error;
          // If completion raced guidance, continue in the original session below.
        }
      }
      if (context.input.delivery === 'insert') throw new Error('stale_target');
      const taskId = execution.taskId ?? createTaskId();
      if (context.input.targetAgent || previous?.remote || employee?.definition.remote) {
        if (!options.remoteAgents) throw new Error('Remote Agent delegation is unavailable in this host.');
        const worker = previous?.remote?.worker ?? (employee ? { id: employee.definition.id, revision: employee.revision,
          name: employee.definition.name, instructions: employee.definition.system_prompt } : undefined);
        if (employee && !employee.definition.enabled) throw new Error('The registered remote subagent is unavailable or disabled.');
        if (previous && worker) await activeRegistration(options.agents, worker.id, worker.revision);
        const targetId = previous?.remote?.connectionId ?? employee?.definition.remote?.connection_id ?? context.input.targetAgent!;
        const target = (await remoteTargets(options, context.signal)).get(targetId);
        if (!target) throw new Error('The selected Agent connection is unavailable.');
        if (source?.remote && (!source.remote.agentId || source.remote.connectionId !== targetId || source.remote.agentId !== target.agentId))
          throw Error('The remote Agent identity changed. Start a new task after verifying the connection.');
        if (previous?.remote?.agentId && target.agentId !== previous.remote.agentId) throw new Error('The remote Agent identity changed. Start a new task after verifying the connection.');
        if (worker) await activeRegistration(options.agents, worker.id, worker.revision);
        context.signal?.throwIfAborted();
        if (previous && context.input.delivery !== 'queue' && tasks.runningForChild(context.sessionId, previous.childSessionId).length) throw new Error('This child session is still running.');
        const agentId = previous?.remote?.agentId ?? employee?.definition.remote?.agent_id ?? target.agentId;
        if (!agentId || target.agentId !== agentId) throw new Error('The remote worker identity is not verified or has changed. Revalidate the connection before dispatch.');
        const remote = { connectionId: targetId, agentId, ...(worker ? { worker } : {}) };
        const parent = context.turn.request;
        const { permissionRouting, permissionCeiling } = resolveSubagentPermissions(parent, options.permissionPolicy);
        const childSessionId = previous?.childSessionId ?? `delegated-${taskId}`;
        const childTurnId = `turn-${taskId}`;
        const preceding = previous && context.input.delivery === 'queue'
          ? tasks.runningForChild(context.sessionId, childSessionId).at(-1) : undefined;
        execution.serviceThread?.claim();
        tasks.start({ taskId, ...origins, ...lineage, parentSessionId: context.sessionId, parentTurnId: context.turnId, childSessionId, childTurnId,
          agentName: previous?.agentName ?? worker?.name ?? resolveSubagentName({ name: context.input.name ?? target.name }) ?? fallbackSubagentName(childSessionId, parent.metadata.uiLanguage),
          prompt: context.input.prompt, inheritContext: false, inheritedMessageCount: 0, remote,
          ...(execution.team ? { origin: 'team', teamId: execution.team.id, teamMemberId: execution.team.nodeId } : {}),
          ...(worker ? { agentProfileId: worker.id, agentConfiguration: { id: worker.id, name: worker.name, revision: worker.revision } } : {}),
          ...(previous ? { resumedFromTaskId: previous.taskId } : {}),
          ...(preceding ? { queuedAfterTaskId: preceding.taskId } : {}) });
        const observer = new AbortController();
        const observationSignal = context.signal ? AbortSignal.any([observer.signal, context.signal]) : observer.signal;
        let accept!: () => void;
        const accepted = new Promise<void>(resolve => { accept = resolve; });
        const completion = (async () => {
          // Persist the owning Team node identity before a remote worker can start.
          // Callback failures use the same terminal settlement as transport failures.
          if (execution.onStarted) {
            await execution.onStarted({ taskId, sessionId: childSessionId });
            if (worker) await activeRegistration(options.agents, worker.id, worker.revision);
          }
          context.signal?.throwIfAborted();
          return options.remoteAgents!.run({ ...remote, taskId, parentSessionId: context.sessionId, parentTurnId: context.turnId,
            sessionId: childSessionId, turnId: childTurnId, prompt: execution.serviceThread ? context.input.prompt : `${REPORT_DELIVERY_INSTRUCTIONS}\n\n${context.input.prompt}`,
            ...(execution.serviceThread ? { outputOnly: true as const } : {}),
            ...(context.input.delivery === 'queue' ? { queue: true } : {}),
            ...(Array.isArray(context.input.files) && context.input.files.length ? { files: z.array(z.string().min(1).max(4000)).max(32).parse(context.input.files) } : {}),
            permissionMode: permissionCeiling, permissionRouting, language: resolveUiLanguage(parent.metadata.uiLanguage),
          }, context.signal, acceptance => {
            if (tasks.get(context.sessionId, taskId)?.remoteAcceptedAt) return;
            tasks.acceptRemote(context.sessionId, taskId, acceptance?.roomRelayIssue);
            accept();
            if (options.remoteAgents!.control && !execution.serviceThread) void watchChild(context, taskId, observationSignal);
          });
        })().catch(error => ({
            status: execution.team && tasks.get(context.sessionId, taskId)?.remoteAcceptedAt ? 'unavailable' as const
              : error instanceof Error && error.name === 'AbortError' ? 'stopped' as const : 'failed' as const,
            finalResponse: '', errorMessage: error instanceof Error ? error.message : String(error), usage: {},
          }))
          .then(result => tasks.finish({ parentSessionId: context.sessionId, taskId, ...result })).finally(() => observer.abort());
        if (options.asyncDispatch && !execution.waitForResult) {
          // Await admission, never the work itself. A rejected submission is a
          // direct failed receipt, not a successful dispatch plus a later error.
          await Promise.race([accepted, completion]);
          const current = tasks.get(context.sessionId, taskId)!;
          if (current.status !== 'running') return taskResult(current, tasks, context.signal);
          const delivery = !execution.serviceThread && options.onAsyncResult?.({ parentSessionId: context.sessionId, parentTurnId: context.turnId, taskId, result: completion.then(asyncResultMessage) });
          const receipt = { ...submittedResult(current), remote };
          return delivery ? withTaskDelivery(receipt, delivery === true ? 'automatic' : delivery) : receipt;
        }
        return taskResult(await completion, tasks, context.signal);
      }
      const saved = previous ? localRuns.get(running?.taskId ?? previous.taskId)?.request ?? await options.loadChildRequest?.(previous.childSessionId) : undefined;
      if (previous && (!saved || saved.metadata.parentSessionId !== context.sessionId)) throw new Error('The original child execution configuration is unavailable. Start a new subagent with the needed context.');
      if (saved && execution.serviceThread) {
        const { workspaceDir, projectDir, sessionWorkspaceDir, taskRoots, userRoots } = saved.metadata;
        const turn = context.turn!;
        if (context.sessionId !== PERSONAL_ASSISTANT_SESSION && turn.request.metadata.desktopConversation &&
            projectScope(saved.metadata) !== projectScope(turn.request.metadata)) throw Error('event_target_changed');
        context = { ...context, turn: { ...turn, request: { ...turn.request,
          metadata: { ...turn.request.metadata, workspaceDir, projectDir, sessionWorkspaceDir, taskRoots, userRoots } } } };
      }
      // Recheck after asynchronous loading; simultaneous resume calls must not fork the same identity.
      if (previous && !queued && tasks.runningForChild(context.sessionId, previous.childSessionId).length) throw new Error('This child session is still running.');
      const childSessionId = previous?.childSessionId ?? createSessionId();
      const childTurnId = createTurnId();
      const eventTools = execution.team?.eventTools ?? execution.eventTools;
      const registered = saved?.metadata.registeredAgent as DefinitionReceipt<RegisteredAgent> | undefined
        ?? employee;
      const hostRole = registeredAgentPreset(registered?.definition.id);
      if (saved) assertPresetDispatch(context.turn!.request, hostRole);
      if (registered) {
        const current = await activeRegistration(options.agents, registered.definition.id, registered.revision);
        if (!registered.definition.enabled) throw new Error('The registered Agent is unavailable or disabled.');
        if (!execution.serviceThread && registered.definition.hooks.length) validateRegisteredHooks(registered.definition, await options.loadHooks?.() ?? []);
        const allowedTools = registered.definition.allowed_tools?.map(name => registry.hostToolName(name));
        const currentTools = current.definition.allowed_tools?.map(name => registry.hostToolName(name));
        const availableTools = hostRole && allowedTools
          ? allowedTools.filter(name => {
              const tool = registry.resolve(name);
              return tool?.visibleToChild && !tool.sessionScope && currentTools?.includes(name) &&
                context.turn!.request.tools.some(definition => definition.name === name);
            })
          : allowedTools;
        context = { ...context, input: { ...context.input, mode: 'clean', systemPrompt: registered.definition.system_prompt,
          allowedTools: eventTools?.filter(name => !availableTools || availableTools.includes(name)) ??
            (execution.serviceThread ? context.input.allowedTools?.filter(name =>
            !currentTools || currentTools.includes(name)) : availableTools), settings: decodeCleanAgentSettings((hostRole
            ? current.definition.settings : registered.definition.settings) ?? {}) } };
      }
      const inheritContext = previous?.inheritContext ?? context.input.mode === 'fork';
      const inherited = previous ? [] : inheritedChildMessages(context, inheritContext, forks);
      const previousPlugin = previous?.agentProfileId && isPluginAgentId(previous.agentProfileId) ? previous.agentProfileId : undefined;
      const { profile, binding: roleBinding } = previousPlugin ? await resolveAgent(options, previousPlugin) : selection;
      const fingerprint = roleBinding && 'source' in roleBinding ? roleBinding.fingerprint : undefined;
      if (saved && (saved.metadata.pluginAgentId !== profile?.id ||
          (fingerprint && saved.metadata.pluginAgentFingerprint !== fingerprint))) {
        throw new Error('The plugin Agent changed. Start a new assignment.');
      }
      const agentName = previous?.agentName ?? registered?.definition.name ?? resolveSubagentName({
        name: context.input.name ?? profile?.name, systemPrompt: context.input.systemPrompt,
      }) ?? fallbackSubagentName(childSessionId, context.turn?.request.metadata.uiLanguage);
      const background = !execution.serviceThread && !execution.waitForResult && (previous?.background === true || context.input.runInBackground === true || profile?.background === true);
      if (background && !options.runBackground) throw new Error('Background Agent execution is unavailable in this host.');
      if (context.input.settings?.model_id && !options.models) throw new Error('This host cannot select a configured clean Agent model.');
      const selectedModel = context.input.settings?.model_id ? await options.models!.resolve(context.input.settings.model_id, context.signal) : undefined;

      let childRequest = buildChildTurnRequest({
        context,
        registry,
        ids: {
          requestId: createRequestId(),
          sessionId: childSessionId,
          turnId: childTurnId,
          messageId: createMessageId(),
        },
        prompt: context.input.prompt,
        cleanSystemPrompt: context.input.systemPrompt,
        toolAllowlist: context.input.allowedTools,
        cleanSettings: context.input.settings,
        cleanModel: selectedModel,
        inherited,
        metadata: { subagentTaskId: taskId, subagentName: agentName, subagentMode: context.input.mode, pluginBackground: background,
          ...(execution.team ? { teamId: execution.team.id, teamRunId: execution.team.runId, teamMemberId: execution.team.nodeId } : {}),
          ...(registered ? { registeredAgent: registered, registeredAgentId: registered.definition.id, registeredAgentHooks: registered.definition.hooks,
            registeredAgentReadOnly: registered.definition.guards.includes('read_only'), individuation: { habits: false, predictions: false } } : {}),
          ...(profile ? { pluginAgentId: profile.id, pluginAgentFingerprint: fingerprint, pluginAgentMaxTurns: profile.maxTurns } : {}) },
        ...(profile ? {
          additionalPrefixMessages: [{ role: 'developer' as const, name: 'plugin_agent_role', content: `Plugin Agent: ${profile.id}\nPlugin directory: ${profile.root}\n${profile.prompt}\n${(profile.skills ?? []).map(skill => `\nPreloaded Skill ${skill.name} (${skill.path}):\n${skill.prompt}`).join('\n')}\n\nUse CardBush tool names; CardBush's configured child model and permission policies apply.` }],
          allowedToolNames: execution.serviceThread ? [] : pluginAgentTools(profile, context.turn!.request.tools.map(tool => tool.name).filter(name => registry.childDefinitions().some(tool => tool.name === name))),
        } : {}),
        permissionPolicy: options.permissionPolicy,
        ...(nested ? { nested: true } : {}),
      });
      if (inheritContext && !previous) childRequest.prefixMessages = forks.share(childRequest.prefixMessages);
      if (nested) {
        for (const key of ['teamId', 'teamRunId', 'teamMemberId', 'teamTaskId', 'teamCanvas']) delete childRequest.metadata[key];
      }
      if (registered) {
        delete childRequest.metadata.pluginAgentId;
        childRequest.metadata.pluginScopedSkillIds = [];
      } else {
        for (const key of ['registeredAgent', 'registeredAgentId', 'registeredAgentHooks']) delete childRequest.metadata[key];
      }
      if (saved) {
        if (saved.metadata.workspaceDir !== childRequest.metadata.workspaceDir || saved.metadata.projectDir !== childRequest.metadata.projectDir)
          throw new Error('The parent workspace changed. Start a new child for that workspace instead of moving an existing child implicitly.');
        const continuingTools = continuedChildTools(saved, childRequest.tools);
        const selectedRouting = context.turn?.request.metadata.subagentPermissionRouting;
        const routing = selectedRouting === 'parent' || selectedRouting === 'user' ? selectedRouting
          : saved.metadata.permissionRouting ?? childRequest.metadata.permissionRouting;
        const disabled = [...new Set([...(saved.metadata.disabledTools as string[] ?? []), ...(childRequest.metadata.disabledTools as string[] ?? [])])];
        const turnLimits = [saved.metadata.pluginAgentMaxTurns, childRequest.metadata.pluginAgentMaxTurns]
          .filter((value): value is number => typeof value === 'number');
        // Keep the child's history and restrictions, but resolve inherited model
        // settings again for this dispatch. Only explicit clean configuration is pinned.
        const modelSource = saved.metadata.subagentMode === 'clean' ? saved : childRequest;
        childRequest = { ...saved, requestId: childRequest.requestId, turnId: childTurnId,
          model: modelSource.model, providerBinding: modelSource.providerBinding,
          maxOutputTokens: modelSource.maxOutputTokens, reasoningEffort: modelSource.reasoningEffort,
          temperature: modelSource.temperature, topP: modelSource.topP, requestCapabilities: modelSource.requestCapabilities,
          inputMessages: childRequest.inputMessages, sessionMetadata: childRequest.sessionMetadata,
          tools: continuingTools,
          permissionMode: capPermissionMode(childRequest.permissionMode, saved.permissionMode),
          metadata: { ...saved.metadata, ...childRequest.metadata, disabledTools: disabled,
            subagentMode: saved.metadata.subagentMode,
            contextWindowTokens: modelSource.metadata.contextWindowTokens,
            childAgentModelMode: modelSource.metadata.childAgentModelMode,
            childAgentModelId: modelSource.metadata.childAgentModelId,
            ...(turnLimits.length ? { pluginAgentMaxTurns: Math.min(...turnLimits) } : {}),
            permissionRouting: routing, permissionScopeSessionId: routing === 'parent' ? childSessionId : context.sessionId,
            childToolAllowlist: continuingTools.map(tool => tool.name),
            ...(saved.metadata.allowedSkills ? { allowedSkills: (saved.metadata.allowedSkills as string[]).filter(name => !Array.isArray(childRequest.metadata.allowedSkills) || childRequest.metadata.allowedSkills.includes(name)) } : {}),
            disabledSkills: [...new Set([...(saved.metadata.disabledSkills as string[] ?? []), ...(childRequest.metadata.disabledSkills as string[] ?? [])])],
          } };
      }
      // Host adapters validate dependencies after acquiring Agent-local MCP connections.
      if (execution.serviceThread) {
        // Only the intersection of the saved child catalog and the approved service's actions survives.
        if (inheritContext || saved?.metadata.subagentMode === 'fork') throw Error('event_fork_not_allowed');
        const policy = saved?.metadata.toolExecutionPolicy;
        const actions = saved && policy !== 'none' && policy !== 'web_restricted'
          ? childRequest.tools.filter(tool => context.input.allowedTools?.includes(tool.name)) : [];
        if (execution.serviceThread.reads?.some(name => !actions.some(t => t.name === name))) throw Error('event_tool_not_allowed');
        applyAgentThreadTurnPolicy(childRequest, actions);
        if (execution.serviceThread.reads) childRequest.metadata.eventChildReadTurn = true;
      }
      else if (eventTools) {
        applyAgentThreadTurnPolicy(childRequest, childRequest.tools.filter(tool =>
          (execution.team && tool.name === 'team_submit') || eventTools.includes(tool.name)));
        if (execution.team) childRequest.metadata.teamEventTurn = true;
        else childRequest.metadata.eventChildReadTurn = true;
      }
      else if (!profile?.mcpServers?.some(server => typeof server !== 'string')) validateAgentSkills(profile, childRequest, registry);

      // Copy host-authorized grants before execution, keeping the child's scope
      // independent. Model-supplied URLs or page IDs never grant browser access.
      if (!hostRole && !execution.serviceThread && !eventTools) await options.inheritBrowserScope?.(context.sessionId, childSessionId, context.signal);
      if (profile && options.inheritBrowserScope && !execution.serviceThread) await activePluginAgent(options, pluginAgentId(profile.id), fingerprint);
      if (registered) await activeRegistration(options.agents, registered.definition.id, registered.revision);
      context.signal?.throwIfAborted();
      const preceding = previous && tasks.runningForChild(context.sessionId, previous.childSessionId).at(-1);
      if (preceding && !queued) throw new Error('This child session is still running.');
      if (nested) checkNestedCapacity(context);

      const parent = context.turn!.request;
      execution.serviceThread?.claim();
      tasks.start({ taskId, ...origins, ...lineage, parentSessionId: context.sessionId, parentTurnId: context.turnId,
        agentName,
        childSessionId, childTurnId, background, agentProfileId: registered ? `registered:${registered.definition.id}` : profile && pluginAgentId(profile.id), prompt: context.input.prompt, inheritContext, inheritedMessageCount: saved?.prefixMessages.length ?? inherited.length,
        ...(registered ? { agentConfiguration: { id: registered.definition.id, name: registered.definition.name, revision: registered.revision } } : {}),
        ...(execution.team ? { origin: 'team', teamId: execution.team.id, teamMemberId: execution.team.nodeId } : {}),
        ...(previous ? { resumedFromTaskId: previous.taskId } : {}), ...(preceding ? { queuedAfterTaskId: preceding.taskId } : {}) });

      const controller = new AbortController();
      const parentAuthority = parent.sessionId === PERSONAL_ASSISTANT_SESSION && childRequest.metadata.permissionRouting === 'parent'
        ? { sessionId: parent.sessionId, permissionMode: parent.permissionMode, metadata: structuredClone({
          workspaceDir: parent.metadata.workspaceDir, projectDir: parent.metadata.projectDir, sessionWorkspaceDir: parent.metadata.sessionWorkspaceDir,
          taskRoots: parent.metadata.taskRoots, userRoots: parent.metadata.userRoots,
        }) } : undefined;
      localRuns.set(taskId, { controller, request: execution.serviceThread ? saved! : childRequest });
      const observer = new AbortController();
      if (options.localControl && !execution.serviceThread) void watchChild(context, taskId, observer.signal);
      const run = (signal = context.signal) => finishTask({
        runChild: async (request, childSignal) => {
          // A canceled queued predecessor must not let its successor overtake an earlier active turn.
          let dependency: SubagentTask | undefined = preceding || undefined;
          while (dependency) {
            await tasks.waitForCompletion(context.sessionId, dependency.taskId, childSignal!);
            dependency = dependency.queuedAfterTaskId ? tasks.get(context.sessionId, dependency.queuedAfterTaskId) : undefined;
          }
          if (profile && (preceding || background)) await activePluginAgent(options, pluginAgentId(profile.id), fingerprint);
          if (registered && (preceding || background)) await activeRegistration(options.agents, registered.definition.id, registered.revision);
          childSignal?.throwIfAborted();
          execution.serviceThread?.grant?.throwIfAborted();
          tasks.beginExecution(context.sessionId, taskId);
          if (execution.serviceThread || saved?.metadata.subagentMode === 'clean') {
            request = await prepareResumedChildModel(request, options.models, childSignal);
            childSignal?.throwIfAborted();
          }
          if (!execution.serviceThread) await options.saveChildRequest?.(request);
          await execution.onStarted?.({ taskId, sessionId: request.sessionId });
          childSignal?.throwIfAborted();
          return runChild(request, childSignal, parentAuthority);
        },
        childRequest,
        signal: AbortSignal.any([controller.signal, ...(signal ? [signal] : []), ...(eventWork ? [eventWork] : [])]),
        childTurnId,
        tasks,
        parentSessionId: context.sessionId,
        taskId,
      });
      const completion = Promise.resolve().then(() => background ? options.runBackground!(context.sessionId, context.turnId, taskId, run) : run())
        .finally(() => { observer.abort(); localRuns.delete(taskId); });
      // Background admission can fail before run() owns terminal settlement.
      void completion.catch(() => {});
      if (background && !options.watchBackground?.(context.sessionId, context.turnId)) {
        const task = tasks.get(context.sessionId, taskId)!;
        return { ...submittedResult(task), background: true,
          ...(!queuedChild(task) ? { instructions: 'Background task started. Continue independent work; use tasks when its result is needed.' } : {}) };
      }
      if (options.asyncDispatch && !execution.waitForResult) {
        const delivery = !execution.serviceThread && options.onAsyncResult?.({
          parentSessionId: context.sessionId,
          parentTurnId: context.turnId,
          taskId,
          result: completion.then(asyncResultMessage),
        });
        const receipt = { ...submittedResult(tasks.get(context.sessionId, taskId)!), ...(background && { background: true }) };
        return delivery ? withTaskDelivery(receipt, delivery === true ? 'automatic' : delivery) : receipt;
      }
      return taskResult(await completion, tasks, context.signal);
  }

  async function watchChild(context: ToolHandlerContext<unknown>, taskId: string, executionSignal: AbortSignal) {
    const signal = AbortSignal.any([executionSignal, observationShutdown.signal]);
    let after: number | undefined, failures = 0;
    const seen = new Set<string>();
    try {
      // Submission owns the durable job; this observer may attach just after its acknowledgement.
      await delay(250, undefined, { signal });
      while (!signal.aborted) {
        try {
          const task = tasks.get(context.sessionId, taskId);
          if (task?.status !== 'running') return;
          const observation = remoteObservationSchema.parse(await interactions.control({ ...context, signal },
            observationControl(task, after, 30_000), context.toolCall.name === 'request_subagent'));
          if (signal.aborted || tasks.get(context.sessionId, taskId)?.status !== 'running') return;
          after = observation.cursor; failures = 0;
          const fresh = observation.interactions.filter(item => !seen.has(item.interactionId));
          if (fresh.length) options.onInteraction?.(context.sessionId, taskId, { ...observation, interactions: fresh },
            context.toolCall.name === 'request_subagent' ? 'request_subagent' : 'subagent');
          fresh.forEach(item => seen.add(item.interactionId));
          if (!['queued', 'working', 'input_required'].includes(observation.state)) return;
          // Coalesce bursty execution events and guard against a server returning
          // unchanged observations immediately instead of honoring long polling.
          await delay(250, undefined, { signal });
        } catch (error) {
          const task = tasks.get(context.sessionId, taskId);
          if (signal.aborted || task?.status !== 'running') return;
          // Record the outage once. Observation is read-only and must resume on
          // the already admitted task, retaining its cursor and notice identities.
          if (++failures === 3) tasks.observe(context.sessionId, taskId, task.observation,
            error instanceof Error ? error.message : String(error));
          await delay(Math.min(15_000, 500 * 2 ** Math.min(failures - 1, 5)), undefined, { signal });
        }
      }
    } catch { /* The owning task stopped; observation cancellation never creates work. */ }
  }
}

export function asyncResultMessage(
  task: ReturnType<SubagentTaskStore["finish"]>,
): { role: "user"; name: "subagent_result"; content: string } {
  const body = task.finalResponse.trim()
    ? task.finalResponse
    : task.errorMessage.trim()
      ? task.errorMessage
      : "No terminal response was produced.";
  return {
    role: "user",
    name: "subagent_result",
    content: `<subagent_result task_id="${task.taskId}"${task.agentName ? ` agent_name="${task.agentName.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}"` : ''} status="${task.status}">\n${body}${task.diagnostics?.receipt || task.roomRelayIssue ? `\n${JSON.stringify(childTaskReceipt(task))}` : ''}\n${childConversationReadHint(task.taskId)}\n</subagent_result>`,
  };
}

async function finishTask(input: {
  runChild: SubagentChildRunner;
  childRequest: Parameters<SubagentChildRunner>[0];
  signal?: AbortSignal;
  childTurnId: string;
  tasks: SubagentTaskStore;
  parentSessionId: string;
  taskId: string;
}) {
  let status: "completed" | "failed" | "stopped" = "failed";
  let finalResponse = "";
  let errorMessage = "";
  let usage: SessionSnapshot["turns"][number]["usage"] = {};
  let submission: ReturnType<typeof resolveChildTurn>['submission'], diagnostics: ReturnType<typeof resolveChildTurn>['diagnostics'];
  try {
    const child = await input.runChild(input.childRequest, input.signal);
    ({ status, finalResponse, errorMessage, usage, submission, diagnostics } = resolveChildTurn(child, input.childTurnId));
  } catch (error) {
    status = input.signal?.aborted ? "stopped" : "failed";
    errorMessage = error instanceof Error ? error.message : String(error);
  }
  return input.tasks.finish({
    parentSessionId: input.parentSessionId,
    taskId: input.taskId,
    status,
    finalResponse,
    errorMessage,
    usage,
    submission, diagnostics,
  });
}

function submittedResult(task: ReturnType<SubagentTaskStore["start"]>): Record<string, unknown> {
  return {
    ...(task.agentProfileId ? { agentProfileId: task.agentProfileId } : {}),
    ...(task.agentConfiguration ? { agentConfiguration: task.agentConfiguration } : {}),
    ...(task.agentName ? { agentName: task.agentName } : {}),
    ...(task.recoveredFromTaskId && { recoveredFromTaskId: task.recoveredFromTaskId }),
    taskId: task.taskId,
    status: queuedChild(task) ? 'queued' : task.status,
    ...(queuedChild(task) ? { delivery: 'queue', queuedAfterTaskId: task.queuedAfterTaskId, executionStarted: false } : {}),
    childSessionId: task.childSessionId,
    childTurnId: task.childTurnId,
    mode: task.inheritContext ? 'fork' : 'clean',
    inheritedMessageCount: task.inheritedMessageCount,
    ...(task.roomRelayIssue ? { roomRelayIssue: task.roomRelayIssue } : {}),
    ...(task.remote ? { remote: task.remote } : {}),
  };
}

function taskResult(task: ReturnType<SubagentTaskStore["finish"]>, tasks: SubagentTaskStore, signal?: AbortSignal): Record<string, unknown> {
  const result = {
    ...(task.agentProfileId ? { agentProfileId: task.agentProfileId } : {}),
    ...(task.agentConfiguration ? { agentConfiguration: task.agentConfiguration } : {}),
    ...(task.agentName ? { agentName: task.agentName } : {}),
    ...(task.recoveredFromTaskId && { recoveredFromTaskId: task.recoveredFromTaskId }),
    taskId: task.taskId,
    status: task.status,
    childSessionId: task.childSessionId,
    childTurnId: task.childTurnId,
    mode: task.inheritContext ? 'fork' : 'clean',
    inheritedMessageCount: task.inheritedMessageCount,
    finalResponse: task.finalResponse,
    ...childTaskReceipt(task),
    ...(task.submission ? { submission: task.submission } : {}), ...(task.diagnostics ? { diagnostics: task.diagnostics } : {}),
    ...(task.remote ? { remote: task.remote } : {}),
    errorMessage: task.errorMessage,
    usage: task.usage,
  };
  const lease = tasks.delivery.reserve(task.parentSessionId, task);
  return taskReceiptDelivery(result, lease ? [{ lease, value: result }] : [], signal);
}

export function decodeSubagentInput(input: unknown): SubagentInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("subagent input must be an object.");
  }
  const object = input as Record<string, unknown>;
  if (object.action === 'save') return { prompt: '', mode: 'clean', registration: decodeSave(object) };
  const unexpected = Object.keys(object).filter(
    (key) => !['prompt', 'name', 'mode', 'system_prompt', 'allowed_tools', 'settings', 'run_in_background', 'task_id', 'target_agent', 'action', 'agent_id', 'agent', 'expected_revision', 'delivery', 'response', 'report_approval', 'origin_message_ids', 'recovery_mode'].includes(key),
  );
  if (unexpected.length > 0) throw new Error(`unsupported subagent arguments: ${unexpected.join(", ")}`);
  if (object.action !== undefined && !['run', 'save', 'delete'].includes(String(object.action))) throw new Error('Invalid subagent action.');
  if (object.action === 'delete') {
    if (!onlySubagentArguments(object, 'delete')) throw new Error('Registration delete accepts only ' + SUBAGENT_ARGUMENTS.delete.join(', ') + '. No prompt. No child was started.');
    if (!Number.isSafeInteger(object.expected_revision) || Number(object.expected_revision) < 0)
      throw new Error('Registration expected_revision must be a nonnegative integer.');
    if (typeof object.agent_id !== 'string' || !object.agent_id.trim()) throw new Error('agent_id is required.');
    return { prompt: '', mode: 'clean', registration: { action: 'delete', id: object.agent_id, revision: Number(object.expected_revision) } };
  }
  if (object.agent !== undefined || object.expected_revision !== undefined) throw new Error('agent and expected_revision require a registration action.');
  const recoveryMode = decodeRecoveryMode(object.recovery_mode);
  if (recoveryMode && (!object.task_id || object.delivery !== undefined || object.response !== undefined))
    throw Error('recovery_mode requires task_id and prompt without delivery or response.');
  const origins = object.origin_message_ids === undefined ? {} : { originMessageIds: assistantOriginMessageIdsSchema.parse(object.origin_message_ids) };
  if ((object.delivery !== undefined || object.response !== undefined) && !object.task_id) throw new Error('delivery and response require an owned task_id.');
  if (object.report_approval !== undefined && (typeof object.report_approval !== 'boolean' || (object.response as RemoteResponse | undefined)?.kind !== 'permission'))
    throw new Error('report_approval must be a boolean and requires a permission response.');
  if (object.delivery !== undefined && !['queue', 'insert'].includes(String(object.delivery))) throw new Error('delivery must be queue or insert.');
  if (object.delivery !== undefined && object.response !== undefined) throw new Error('Do not combine a response with another message delivery.');
  if (object.run_in_background !== undefined && typeof object.run_in_background !== 'boolean') throw new Error('run_in_background must be a boolean.');
  const scheduling = { runInBackground: object.run_in_background as boolean | undefined };
  if (['agent_id', 'task_id', 'target_agent'].filter(key => object[key] !== undefined).length > 1) throw new Error('Choose one target: agent_id starts a thread from a saved configuration, target_agent starts one on a saved remote Agent, or task_id continues an owned thread. Do not combine these IDs.');
  const prompt = typeof object.prompt === "string" ? object.prompt.trim() : "";
  if (!prompt && object.response === undefined) throw new Error("prompt is required for an assignment or message.");
  if (object.response !== undefined && object.prompt !== undefined && !prompt) throw new Error('Omit prompt when replying with response; an explicitly supplied prompt must be non-empty.');
  if (object.name !== undefined && (typeof object.name !== 'string' || !object.name.trim() || object.name.length > SUBAGENT_NAME_MAX_LENGTH || /[\r\n]/.test(object.name))) {
    throw new Error(`name must be a non-empty single-line label of at most ${SUBAGENT_NAME_MAX_LENGTH} characters.`);
  }
  const name = typeof object.name === 'string' ? object.name.trim() : undefined;
  if (object.agent_id !== undefined) {
    if (typeof object.agent_id !== 'string' || !object.agent_id.trim() || object.mode !== undefined && object.mode !== 'clean' ||
        !onlySubagentArguments(object, 'employee')) throw new Error('A saved Agent configuration accepts agent_id, prompt, clean mode, name and dispatch options. The selected Agent name and configuration apply.');
    return { prompt, ...origins, ...scheduling, mode: 'clean', agentId: object.agent_id.trim() };
  }
  if (object.target_agent !== undefined) {
    if (typeof object.target_agent !== 'string' || !object.target_agent.trim()) throw new Error('target_agent must be a saved Agent connection ID.');
    if (!onlySubagentArguments(object, 'remote')) throw new Error('Remote delegation accepts prompt, target_agent, an optional name and dispatch options. The server owns its configuration.');
    return { prompt, ...origins, ...scheduling, name, mode: 'clean', targetAgent: object.target_agent.trim(),
      ...(object.files !== undefined ? { files: z.array(z.string().min(1).max(4000)).max(32).parse(object.files) } : {}) };
  }
  if (object.task_id !== undefined) {
    if (typeof object.task_id !== 'string' || !object.task_id.trim()) throw new Error('task_id must be non-empty.');
    if (!onlySubagentArguments(object, 'followup')) throw new Error('Follow-up accepts task_id with prompt and optional delivery or recovery_mode, optional run_in_background, or response (action may be run). Remove name, mode and configuration fields; the existing child keeps its name and configuration. This call has not started or guided any child.');
    return { prompt, ...origins, ...scheduling, mode: 'fork', taskId: object.task_id.trim(), ...(recoveryMode && { recoveryMode }),
      delivery: object.delivery as 'queue' | 'insert' | undefined, response: object.response === undefined ? undefined : remoteResponseSchema.parse(object.response),
      reportApproval: object.report_approval === true };
  }
  if (object.mode !== undefined && object.mode !== 'fork' && object.mode !== 'clean') throw new Error('mode must be fork or clean.');
  const mode = object.mode ?? 'fork';
  if (mode === 'fork' && (object.system_prompt !== undefined || object.allowed_tools !== undefined || object.settings !== undefined)) throw new Error('system_prompt, allowed_tools and settings require clean mode; fork preserves the parent prefix.');
  if ((object.mode === 'clean' || object.system_prompt !== undefined) && (typeof object.system_prompt !== 'string' || !object.system_prompt.trim())) throw new Error('clean mode requires a non-empty system_prompt.');
  const allowedTools = object.allowed_tools === undefined ? undefined : decodeToolOrSkillNames(object.allowed_tools, 'allowed_tools');
  const settings = object.settings === undefined ? undefined : decodeCleanAgentSettings(object.settings);
  return { prompt, ...origins, ...scheduling, name, mode, systemPrompt: object.system_prompt as string | undefined, allowedTools, settings };
}

const decodeInput = decodeSubagentInput;
