import { z } from 'zod';
import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { PERSONAL_ASSISTANT_SESSION, eventPredicateSchema, eventPresentationSchema, eventRecurrenceSchema, scheduledEventTargetSchema, type ToolDefinition, type ModelRequest } from '@cardbush/bush-protocol';
import { localEventOwner } from './eventOwner.js';
import { eventServiceSchema } from './agentThreadService.js';
import { eventTimingFields, hasTimingEdit } from './assistantEventTiming.js';
import { presentTool, type ToolDefinitionProjector } from './toolPresentation.js';

export const reminderTextSchema = z.string().min(1).max(8000).nullable().optional().describe('Exact local chat text, delivered without inference. Preserve user-specified wording. Otherwise use time-independent text and targetAt instead of a relative countdown. Omit on edits to keep, null for model execution.');
const actions = ['list', 'read', 'create', 'subscribe', 'continue', 'pause', 'resume', 'run', 'stop', 'results', 'delete'] as const;
type Action = typeof actions[number];
const paging = ['query', 'offset', 'limit'];
const singleRoute = eventServiceSchema.pick({ id: true, route_id: true, expected_revision: true });
const routeControl = { schema: singleRoute.required(), fields: ['action', 'service'] };
const sourceContracts = {
  list: { schema: eventServiceSchema.pick({ id: true }), fields: ['action', 'service', ...paging] },
  subscribe: { schema: eventServiceSchema.pick({ id: true, routes: true }).required(), fields: ['action', 'service'] },
  pause: routeControl, resume: routeControl,
  delete: { schema: singleRoute.required({ id: true }), fields: ['action', 'service'] },
};
function sourceContract(action: Action) {
  return action === 'list' || action === 'subscribe' || action === 'pause' || action === 'resume' || action === 'delete' ? sourceContracts[action] : undefined;
}

export const assistantEventInput = z.object({
  action: z.enum(actions),
  service: eventServiceSchema.optional(),
  event_target: scheduledEventTargetSchema.optional().describe(
    'Bind a timer or supported trigger to a local clean child, a registered agent (target=agent, agent_id), a saved Team or a Team member. Registered roles require team_event_eligible=true and user approval. Omit for the current owner.'),
  topic: z.string().trim().min(1).max(160).optional(), include_archived: z.boolean().optional(), eventId: z.string().min(1).optional(),
  text: z.string().trim().min(1).max(8000).optional().describe('Full event intent, including unchanged requirements during edits. Omit timing fields on a content-only edit to keep the schedule.'),
  run_ids: z.array(z.string().min(1)).min(1).max(20).optional().describe('Results only. Load the saved output for these exact execution IDs.'),
  offset: z.int().min(0).optional().describe('Continue a list or results page.'),
  query: z.string().trim().min(1).max(500).optional().describe('List only. Filter saved events or service sources.'),
  limit: z.int().min(1).max(50).optional().describe('List only. Set the number of events per page.'),
  expected_revision: z.int().min(1).optional().describe('Compare with the revision returned by read before changing a conversation event.'),
  time_zone: z.string().min(1).optional().describe('Optional display time zone on a conversation event edit.'),
  execution_mode: z.enum(['isolated', 'conversation']).optional().describe('On a conversation event edit, choose whether session hooks use a separate run or continue the conversation. Timers run in isolation.'),
  at: z.string().datetime({ offset: true }).optional(),
  ...eventTimingFields,
  recurrence: eventRecurrenceSchema.optional().describe('Fixed cadence for subscribe, or an explicitly requested schedule change with continue. Use instead of at. Runtime calculates each due time.'),
  session_hook: z.object({ event: z.enum(['Stop','PostToolUse','PostToolUseFailure']), tool: z.string().max(256).default(''), cooldownSeconds: z.int().min(60).max(86400).default(60) }).strict().optional().describe('Regular conversations only. Subscribe to an outcome of the originating conversation.'),
  trigger: eventPredicateSchema.optional().describe(renderPromptTemplate('assistant-event-trigger')),
  presentation: eventPresentationSchema.optional(),
  reminderText: reminderTextSchema,
  destination: z.enum(['here','external']).optional().describe('here means the originating conversation. Use external only for an explicitly requested bridge.'),
  source_ref: z.string().min(1).max(100).optional()}).strict().superRefine((input, ctx) => {
  const { action, service } = input;
  const issue = (field: string, message: string) => ctx.addIssue({ code: 'custom', path: [field], message });
  if (service) {
    const contract = sourceContract(action);
    if (!contract) return issue('action', 'External service actions are list, subscribe, pause, resume and delete. Received ' + action + '.');
    if ((service.route_id === undefined) !== (service.expected_revision === undefined))
      issue('service', 'A single route requires both route_id and expected_revision.');
    const extra = Object.keys(input).filter(key => !contract.fields.includes(key));
    if (extra.length) issue(extra[0]!, 'External service ' + action + ' rejects ' + extra.join(', ') + '. Allowed top-level fields: ' + contract.fields.join(', ') + '.');
    const parsed = contract.schema.safeParse(service);
    if (!parsed.success) for (const error of parsed.error.issues)
      ctx.addIssue({ code: 'custom', path: ['service', ...error.path], message: 'External service ' + action + ': ' + error.message });
    return;
  }
  const edit = action === 'continue';
  const registration = action === 'create' || action === 'subscribe';
  const triggers = (['at', 'recurrence', 'trigger', 'session_hook'] as const).filter(key => input[key] !== undefined);
  if (triggers.length > 1) issue(triggers[1]!, 'Mutually exclusive triggers: ' + triggers.join(', ') + '.');
  if (input.event_target && (!registration || !triggers.length || input.reminderText || input.source_ref || input.destination === 'external'))
    issue('event_target', 'A local event_target requires create or subscribe with at, recurrence, session_hook or trigger and no reminder or external delivery.');
  if (input.run_ids && action !== 'results') issue('run_ids', 'run_ids is only available for results.');
  if (input.offset !== undefined && action !== 'list' && action !== 'results') issue('offset', 'offset requires list or results.');
  for (const key of ['query', 'limit'] as const) if (input[key] !== undefined && action !== 'list') issue(key, key + ' requires list.');
  for (const key of ['time_zone', 'execution_mode'] as const) if (input[key] && !edit) issue(key, key + ' requires continue.');
  for (const key of ['recurrence', 'session_hook'] as const)
    if (input[key] && action !== 'subscribe' && !edit) issue(key, key + ' requires subscribe or continue.');
  if (!registration && !edit) {
    for (const key of ['trigger', 'at', 'presentation', 'reminderText'] as const)
      if (input[key]) issue(key, key + ' requires create, subscribe or continue.');
    if (hasTimingEdit(input)) issue(input.targetAt !== undefined ? 'targetAt' : 'expiresAt', 'Clock settings require create, subscribe or continue.');
  }
});

const sourceHelp = 'External services: list with service={} or {id}, optional query/offset/limit. Subscribe {id,routes} adds approved routes. Use only the requested scope. Pause, resume or delete a route with {id,route_id,expected_revision} from list. Delete {id} revokes the entire source. No topic, text, event_target or scheduling fields.';
const scheduleHelp = 'Scheduled events omit service. Create with at, subscribe with a stable topic and recurrence or trigger, continue to edit. Pause or resume scheduling. For conversation events, run queues one execution and stop also pauses scheduling. Delete only on explicit request. Delivery inherits the current route or a verified source_ref.';
export const assistantEventDefinition = {
  name: 'assistant_event',
  description: sourceHelp + ' ' + scheduleHelp + ' Session hooks apply to regular conversations. Results return local scheduled summaries or full output by run_ids without marking them read. Runs inherit the originating project, model and permissions.',
  inputSchema: z.toJSONSchema(assistantEventInput),
};

const projectFields = ['action', 'eventId', 'topic', 'text', 'at', 'recurrence', 'include_archived', ...paging, 'expected_revision'];
const projectHelp = 'Schedule work in the current project. Create with text and a future at. Subscribe with topic, text and either recurrence or session_hook. Continue edits a job using the observed revision. Run queues one execution. Stop also pauses scheduling.';

const projectEvents = ' Local MCP Events: list with service={}, subscribe with service={id,routes}. Use target=conversation for an isolated run here. Use target=agent with agent_id for an eligible registered role. Timers and hooks use event_target. Recall assistant_event by action for the full schema.';

function forSession(definition: ToolDefinition, sessionId: string, request?: ModelRequest) {
  if (sessionId === PERSONAL_ASSISTANT_SESSION) return definition;
  const events = request && localEventOwner(request);
  return presentTool(definition, {
    fields: [...projectFields, ...(events ? ['service', 'event_target'] : []), 'session_hook', 'run_ids', 'time_zone', 'execution_mode'],
    description: projectHelp + (events ? projectEvents : '') + ' The results action reads local execution history, optionally by run_ids.',
  });
}

export const projectAssistantEvent: ToolDefinitionProjector = (definition, scope, request) => {
  if (request && request.sessionId !== PERSONAL_ASSISTANT_SESSION) {
    return scope.canRecall ? presentTool(definition, {
      actions: actions.filter(action => action !== 'results'), fields: projectFields,
      description: projectHelp + (localEventOwner(request) ? projectEvents : '') + ' Results, session hooks and advanced edits are available through get_tool_schema by name and action.',
    }) : forSession(definition, request.sessionId, request);
  }
  return !scope.canRecall ? definition : presentTool(definition, {
    actions: actions.filter(action => action !== 'results'),
    fields: ['action', 'eventId', 'topic', 'text', 'at', 'recurrence', 'targetAt', 'expiresAt', 'reminderText', 'destination', 'source_ref',
      'include_archived', ...paging, 'expected_revision'],
    description: scheduleHelp + ' External services list with service={} or {id}, subscribe with service={id,routes}. For service routes, event_target, results, conditions and presentation, load get_tool_schema with name="assistant_event" and action. Invoke through call_tool.',
  });
};

const delivery = ['destination', 'source_ref'];
const byId = ['eventId', ...delivery];
const lifecycle = [...byId, 'expected_revision'];
const content = ['topic', 'text', 'at', 'targetAt', 'expiresAt', 'trigger', 'presentation', 'reminderText'];
const scheduled: Record<Action, string[]> = {
  list: ['include_archived', ...paging, ...delivery], results: ['run_ids', 'offset'], read: byId,
  create: [...content, ...delivery, 'event_target'],
  subscribe: [...content, ...delivery, 'event_target', 'recurrence', 'session_hook'],
  continue: [...content, ...lifecycle, 'recurrence', 'session_hook', 'time_zone', 'execution_mode'],
  pause: lifecycle, resume: lifecycle, run: lifecycle, stop: lifecycle, delete: lifecycle,
};

// Only recalled schemas contain alternatives. The provider's frozen declaration stays a plain object.
function actionDefinition(definition: ToolDefinition, action: Action): ToolDefinition {
  const base = presentTool(definition, { actions: [action], fields: ['action', ...scheduled[action]] });
  const source = sourceContract(action);
  if (!source || !Object.hasOwn(definition.inputSchema.properties as object, 'service')) return base;
  const external = presentTool(definition, { actions: [action], fields: source.fields,
    properties: { service: structuredClone(z.toJSONSchema(source.schema)) } });
  return { ...base, inputSchema: { type: 'object', oneOf: [
    { ...external.inputSchema, required: ['action', 'service'], title: 'External service' },
    { ...base.inputSchema, title: 'Scheduled event' },
  ] } };
}

// Repeated routing and timing fields share a single definition in the
// recalled JSON schema. Scope and action projection must happen first.
function eventSchemaReceipt(definition: ToolDefinition, shareTimestamps = true): ToolDefinition {
  const inputSchema = structuredClone(definition.inputSchema);
  if (inputSchema.$defs) return definition;
  type Fields = Record<string, unknown>;
  type Replace = (ref: Fields) => void;
  const occurrences = new Map<string, { name: string; original: unknown; replace: Replace[] }>();
  function collect(field: string, child: unknown, replace: Replace) {
    if (!child || typeof child !== 'object') return;
    const schema = child as Fields;
    // Only a bare format can be shared between differently named arguments.
    // In particular, IDs with identical syntax are still different roles.
    const timestamp = shareTimestamps && schema.type === 'string' && schema.format === 'date-time' &&
      Object.keys(schema).every(key => ['type', 'format', 'pattern'].includes(key));
    const name = timestamp ? 'dateTime' : field;
    if (name) {
      const serialized = JSON.stringify(child);
      if (serialized.length >= 96) {
        const key = name + ':' + serialized;
        const found = occurrences.get(key);
        if (found) { found.replace.push(replace); return; }
        occurrences.set(key, { name, original: child, replace: [replace] });
      }
    }
    visit(schema);
  }
  function visit(schema: Fields) {
    if (schema.properties && typeof schema.properties === 'object') {
      const fields = schema.properties as Fields;
      for (const [name, child] of Object.entries(fields)) collect(name, child, ref => { fields[name] = ref; });
    }
    for (const key of ['oneOf', 'anyOf', 'allOf']) {
      const options = schema[key];
      if (Array.isArray(options)) options.forEach((child, i) => collect('', child, ref => { options[i] = ref; }));
    }
    collect('', schema.items, ref => { schema.items = ref; });
  }
  visit(inputSchema);
  const shared: Fields = {};
  for (const { name, original, replace } of occurrences.values()) {
    if (replace.length < 2 || Object.hasOwn(shared, name)) continue;
    shared[name] = original;
    for (const set of replace) set({ $ref: '#/$defs/' + name });
  }
  if (!Object.keys(shared).length) return definition;
  inputSchema.$defs = shared;
  return { ...definition, inputSchema };
}

export const assistantEventDisclosure = {
  projectReceipt: eventSchemaReceipt,
  previousReceipt: (definition: ToolDefinition) => eventSchemaReceipt(definition, false),
  forSession,
  project: Object.fromEntries(actions.map(action => [action, (definition: ToolDefinition) => actionDefinition(definition, action)])),
};
