import { catalogActivity, observationActivity } from './toolActivity.js';
import type { AgentThreadService } from './agentThreadService.js';
import { localEventOwner, projectScope } from './eventOwner.js';
import { assistantEventDefinition, assistantEventDisclosure, assistantEventInput, projectAssistantEvent, reminderTextSchema } from './assistantEventContract.js';
import { AutomationClock } from './automationClock.js';
import type { AutomationScheduler } from './automationScheduler.js';
import { conversationEventResults, conversationEventSnapshot, conversationJobId, manageConversationEvent } from './conversationEvents.js';
import { catalogPage, projectCatalogPage } from './catalogPage.js';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { PERSONAL_ASSISTANT_SESSION, FRIENDS_SESSION, eventPresentationSchema, friendsCommandSchema, eventPredicateSchema, eventRecurrenceSchema, applyWebhookTurnPolicy, type AssistantEventExecution, type EventPredicate, type EventRecurrence, type BotContext, type FriendInput, type FriendsSnapshot, type FriendsWorkEvent,
  type FriendsConnectionStatus, type ModelRequest, type RuntimeEvent, type RuntimeSessionTurnRequest, type ToolDefinition } from '@cardbush/bush-protocol';
import { AssistantEventStore, settleFriendsWebhook, type FriendsState } from './assistantEventStore.js';
import type { ToolRegistry } from './toolRegistry.js';
import { latestDueOccurrence, nextEventOccurrence } from './eventRecurrence.js';
import { configureEventWindow, eventTimingFields, expired, hasTimingEdit, occurrenceWindow, recordReceipt, type TimingEdit } from './assistantEventTiming.js';
import type { ScheduledTargetGrant, EventReceipt } from '@cardbush/bush-protocol';
import { eventHash, isEventRead } from './teamEvent.js';
import { predicateEngine, evaluatePredicate, type PredicateObservation, type CollectorMatch } from './eventPredicate.js';
import { CollectorReadError, type CollectorRule, type CollectorSource, type EventCollector } from './eventCollector.js';
import { resolveUiLanguage, uiText } from '@cardbush/platform/i18n';

const text = z.string().trim().min(1).max(4000);
const decisionSchema = z.object({ disposition: z.enum(['completed', 'watching', 'waiting_user']), basis: text, presentation: eventPresentationSchema.optional(), notifyUser: z.boolean().optional(), endSubscription: z.boolean().optional(),
  habitRefs: z.array(z.object({ id: z.string().min(1), revision: z.number().int().positive() }).strict()).max(20) }).strict();
const createSchema = z.object({ logicalKey: z.string().trim().min(1).max(160), title: text.max(160), intent: text, subscription: z.boolean().optional() }).strict();
const watchSchema = z.object({ eventId: z.string().min(1), at: z.string().datetime({ offset: true }).optional(), ...eventTimingFields,
  recurrence: eventRecurrenceSchema.optional(), trigger: eventPredicateSchema.optional(), reminderText: reminderTextSchema })
  .strict().refine(watch => [watch.at, watch.recurrence, watch.trigger].filter(Boolean).length === 1, 'Provide one of at, recurrence or trigger.');
const emptyInteractions = () => ({ permissions: [], solutions: [] });
type Delivery = TimingEdit & { presentation?: FriendsWorkEvent['presentation']; route?: FriendsWorkEvent['deliveryRoute']; scopedRoute?: boolean; here?: boolean; reminderText?: string | null; title?: string; trigger?: EventPredicate; at?: string; recurrence?: EventRecurrence; fromAssistant?: boolean; sourceMessageId?: string; subscriptionTopic?: string };
type Runner = (request: ModelRequest, signal: AbortSignal) => Promise<{ terminal: RuntimeEvent; text: string }>;
type VerifiedCollector = { version: string; matched: boolean; toolCallId: string; key?: string };

/** Event state and dispatch only. Tools, model execution and permissions belong to Runtime. */
export class AssistantEvents {
  readonly store: AssistantEventStore;
  private scheduler: AutomationClock;
  private wake = () => this.kick();
  private execution?: Promise<void>;
  private controller?: AbortController;
  private readonly eventWork = new Map<string, AbortController>();
  private probes = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private closed = false;
  private configured = false;
  private configurationRevision = 0;
  private stagedDecision?: z.infer<typeof decisionSchema>;
  private activationEventIds = new Set<string>();
  private automaticActivation = false;
  private clock: () => number;
  constructor(path: string, private deps: {
    services?: AgentThreadService;
    conversationScheduler?: AutomationScheduler;
    preferredName?: (signal: AbortSignal) => Promise<string | undefined>;
    tools: ToolRegistry; run: Runner; now?: () => number; clock?: AutomationClock; collector?: Pick<EventCollector, 'resolve'>;
    botContext?: (ref?: string) => Promise<BotContext>;
    publish?: (notice: NonNullable<FriendsState['notifications']>[number]) => void;
    deliveredAt?: (turnId: string) => string | undefined;
    interactions?: () => Pick<FriendsSnapshot, 'permissions' | 'solutions'>;
    onError?: (error: unknown) => void;
  }) {
    this.scheduler = deps.clock ?? new AutomationClock();
    this.store = new AssistantEventStore(path); this.clock = deps.now ?? Date.now;
    if (deps.services) deps.conversationScheduler?.bindEventService?.(deps.services);
    this.registerAssistantTool();
    this.registerTools();
    // A fresh host must receive current model bindings and permission configuration
    // before resuming persisted detections. Reading status never starts execution.
  }
  get activeAssistantEvent(): Omit<AssistantEventExecution, 'status'> | undefined {
    if (!this.controller || this.controller.signal.aborted) return undefined;
    return this.store.select(state => {
      const active = state.active;
      if (!active || !state.configuration?.assistant) return undefined;
      const event = state.events.find(candidate => candidate.id === active.eventId);
      return event && { eventId: active.eventId, turnId: active.turnId, title: event.title };
    });
  }
  environment(): FriendsConnectionStatus {
    return this.store.select(state => ({ configured: this.configured,
      pending: state.signals.filter(signal => state.events.some(event => event.id === signal.eventId && !['paused', 'failed'].includes(event.status))).length,
      watching: this.configured ? state.detections.filter(d => state.events.some(event => event.id === d.eventId && !['paused', 'failed'].includes(event.status))).length +
        state.events.filter(event => event.status === 'watching' && event.trigger?.source === 'runtime').length : 0,
      active: state.active ? { eventId: state.active.eventId, turnId: state.active.turnId } : null }));
  }
  async restoreAssistant(prepare: (parent: RuntimeSessionTurnRequest) => Promise<RuntimeSessionTurnRequest>, signal: AbortSignal) {
    const revision = this.configurationRevision;
    await this.store.ready;
    const saved = this.store.select(state => state.configuration?.assistant ? state.configuration.parent : undefined);
    if (!saved || this.closed || this.configured) return false;
    const parent = await prepare(saved);
    signal.throwIfAborted();
    const current = () => !this.closed && !this.configured && !signal.aborted && this.configurationRevision === revision;
    const restored = await this.store.change(state => {
      if (!current() || !state.configuration?.assistant) return false;
      state.configuration.parent = { ...parent, inputMessages: [] };
      return true;
    });
    if (!restored || !current()) return false;
    this.configured = true;
    await this.publishNotifications(); this.kick(); return true;
  }
  async command(value: unknown, delivery?: Delivery) {
    const command = friendsCommandSchema.parse(value);
    if (command.action === 'read') return this.snapshot();
    if (command.action === 'status') { await this.store.ready; return this.environment(); }
    if (command.action === 'preferences') {
      await this.store.ready;
      return this.store.select(state => {
        const config = state.configuration;
        if (!config || config.assistant) return config?.assistant?.proactive ?? null;
        return { recognition: config.profile.recognition, confirmedAt: config.profile.confirmedAt,
          beforeExecution: config.profile.interactionPreferences?.beforeExecution ?? 'ask', report: config.profile.interactionPreferences?.report ?? 'important' };
      });
    }
    if (command.action === 'targets') {
      const bots = await this.deps.botContext?.();
      return (bots?.targets ?? []).filter(target => target.available).map(({ sourceRef, botName, senderId, conversationId }) =>
        ({ sourceRef, botName, senderId, conversationId }));
    }
    if (command.action === 'binding') {
      await this.store.ready;
      return this.store.select(state => {
        const config = state.configuration;
        if (!this.configured || !config?.assistant) return null;
        return { profile: config.assistant, parent: { ...config.parent, sessionId: PERSONAL_ASSISTANT_SESSION,
          inputMessages: [{ messageId: 'binding', message: { role: 'user', content: 'Webhook binding' } }] } };
      });
    }
    if (command.action === 'read_webhook') {
      await this.store.ready;
      return this.store.select(state => state.webhookReceipts?.[`webhook-input-${command.receiptId}`] ?? null);
    }
    if (this.closed) throw Error('FRIENDS_CLOSED');
    const jobId = 'eventId' in command ? conversationJobId(command.eventId) : undefined;
    if (jobId && 'eventId' in command) {
      if (delivery || !this.deps.conversationScheduler) throw Error('FRIENDS_EVENT_NOT_FOUND');
      await this.deps.conversationScheduler.manage({ action: command.action, id: jobId }, undefined, { cancelOnDelete: true });
      return this.snapshot();
    }
    if (command.action === 'run' || command.action === 'stop') throw Error('FRIENDS_EVENT_ACTION_UNAVAILABLE');
    if (command.action === 'receive_webhook') {
      const id = `webhook-input-${command.receiptId}`, sourceRef = `webhook:${command.receiptId}`;
      const receipt = await this.store.change(state => {
        const receipts = state.webhookReceipts ??= {};
        if (receipts[id]) return receipts[id];
        if (!state.configuration) throw Error('FRIENDS_NOT_CONFIGURED');
        if (state.signals.length >= 100) throw Error('FRIENDS_QUEUE_FULL');
        if (state.events.some(event => event.id === id || event.inputs.some(input => input.id === id))) throw Error('FRIENDS_INPUT_ID_CONFLICT');
        const matches = command.recipientKey ? state.events.filter(event => !event.archived && event.status === 'waiting_user' &&
          event.deliveryRoute?.recipientKey === command.recipientKey) : [];
        let event = matches.length === 1 ? matches[0] : undefined;
        const relatesTo = event?.id;
        if (!event) {
          this.capacity(state);
          event = this.newEvent(id, command.text.slice(0, 160), command.text, 'user', id); state.events.push(event);
        }
        if (event.inputs.length >= 100) throw Error('FRIENDS_EVENT_INPUT_LIMIT');
        event.inputs.push({ id, text: command.text, createdAt: command.createdAt, botSourceRef: sourceRef, ...(relatesTo ? { relatesTo } : {}) });
        event.deliveryRoute = { sourceRef, recipientKey: command.recipientKey };
        event.status = 'queued'; delete event.error; this.touch(event); this.enqueue(state, event.id, 'input', id);
        return receipts[id] = { status: 'pending', reply: '' };
      });
      this.kick(); return receipt;
    }
    if (command.action === 'configure') {
      this.configurationRevision++;
      if (command.parent.sessionId !== (command.assistant ? PERSONAL_ASSISTANT_SESSION : FRIENDS_SESSION)) throw Error('FRIENDS_IDENTITY_REQUIRED');
      new Intl.DateTimeFormat('en', { timeZone: command.profile.timeZone });
      const preferred = command.assistant?.proactive?.notificationSourceRef;
      const defaultRoute = preferred ? (await this.resolveRoute(preferred) ?? { sourceRef: preferred }) : undefined;
      await this.store.change(state => {
        const discover = !command.assistant || Boolean(command.assistant.proactive?.confirmedAt);
        const first = !state.configuration || (!state.discoveryStarted && !state.events.length);
        // Retain infrastructure and explicit user instructions, never the last chat input.
        const parent = { ...command.parent, inputMessages: [] };
        state.configuration = { parent, profile: command.profile, assistant: command.assistant, defaultRoute };
        if (discover && first) {
          const event = this.newEvent('startup', command.profile.name || FRIENDS_SESSION, renderPromptTemplate('friends-startup'), 'system');
          if (defaultRoute) event.deliveryRoute = defaultRoute;
          state.events.push(event); this.enqueue(state, event.id, 'startup', 'startup');
        } else if (discover && !state.discoveryStarted && !state.active && !state.signals.length && !state.detections.length &&
          state.events.length === 1 && state.events[0].logicalKey === 'startup' && !state.events[0].inputs.length && !state.events[0].archived && state.events[0].status === 'completed') {
          // One upgrade activation for an old setup that finished without starting
          // any work. Never replay failed/paused work or pending questions.
          const event = this.newEvent('recognition-discovery', command.profile.name || FRIENDS_SESSION, renderPromptTemplate('friends-startup'), 'system');
          if (defaultRoute) event.deliveryRoute = defaultRoute;
          state.events.push(event); this.enqueue(state, event.id, 'startup', 'recognition-discovery');
        }
        if (discover) state.discoveryStarted = true;
      });
      await this.publishNotifications();
      for (const probe of this.probes.values()) probe.controller.abort();
      this.configured = true;
    } else if (command.action === 'submit') {
      if (conversationJobId(command.input.id)) throw Error('FRIENDS_INPUT_ID_CONFLICT');
      const related = conversationJobId(command.input.relatesTo);
      if (related) {
        const scheduler = this.deps.conversationScheduler;
        if (!scheduler || delivery) throw Error('FRIENDS_EVENT_NOT_FOUND');
        const job = (await scheduler.list()).jobs.find(item => item.id === related);
        if (!job) throw Error('FRIENDS_EVENT_NOT_FOUND');
        await manageConversationEvent(scheduler, job.sessionId, { action: 'continue', text: job.prompt + '\n\n' + command.input.text, eventId: command.input.relatesTo }, command.input.id, this.clock());
        return this.snapshot();
      }
      await this.submit(command.input, delivery);
      return this.snapshot();
    } else {
      let deletedRun: AbortController | undefined;
      await this.store.change(state => {
        const event = this.event(state, command.eventId);
        if (event.executionTarget && (command.action === 'resume' || command.action === 'pause') &&
            ['completed', 'expired'].includes(event.status)) throw Error('event_target_requires_new_grant');
        if (command.action === 'delete') {
          if (delivery?.route && !this.matchesRoute(event, delivery.route)) throw Error('FRIENDS_EVENT_NOT_FOUND');
          const signals = state.signals.filter(signal => signal.eventId === event.id);
          settleFriendsWebhook(state, signals.map(signal => signal.id), { status: 'interrupted', reply: '', errorCode: 'friends_deleted' });
          state.signals = state.signals.filter(signal => signal.eventId !== event.id);
          state.detections = state.detections.filter(timer => timer.eventId !== event.id);
          state.notifications = state.notifications?.filter(notice => notice.eventId !== event.id);
          state.events = state.events.filter(item => item.id !== event.id);
          if (state.active?.eventId === event.id) {
            deletedRun = this.controller;
            delete state.active;
          }
          return;
        }
        if (command.action === 'archive' || command.action === 'restore') event.archived = command.action === 'archive';
        else if (command.action === 'pause') this.pause(state, event);
        else {
          if (event.status === 'running') return;
          if (event.status === 'expired') throw Error('An expired event needs a new schedule.');
          if (event.executionTarget && state.signals.some(signal => signal.eventId === event.id)) {
            // Rejoin the exact admitted occurrence after restart. A synthetic
            // resume signal would identify new work and duplicate the run.
            event.status = 'queued';
          } else if ((event.recurrence || event.trigger) && ((!event.interruptedTurnId && (event.status !== 'failed' || event.trigger?.source === 'collector')) ||
              (event.executionTarget && event.subscription))) {
            if (event.status === 'watching') return;
            if (event.recurrence) this.armRecurrence(state, event.id, event.recurrence);
            else this.armPredicate(state, event);
            delete event.collectorFailures;
            event.status = state.signals.some(signal => signal.eventId === event.id) ? 'queued' : 'watching';
          } else if (event.status === 'paused' && !event.interruptedTurnId && state.detections.some(timer => timer.eventId === event.id)) {
            event.status = 'watching';
          } else {
            if (event.executionTarget) throw Error('event_target_requires_new_grant');
            event.status = 'queued';
            this.enqueue(state, event.id, 'resume', randomUUID());
          }
          delete event.error;
        }
        this.touch(event);
      });
      if (command.action === 'delete') {
        this.eventWork.get(command.eventId)?.abort();
        this.eventWork.delete(command.eventId);
      }
      deletedRun?.abort();
      if (command.action === 'pause' && this.store.peek().active?.eventId === command.eventId) this.controller?.abort();
    }
    this.kick(); return this.snapshot();
  }
  private async submit(input: FriendInput, delivery?: Delivery, verified?: VerifiedCollector, executionTarget?: ScheduledTargetGrant) {
    if (this.closed) throw Error('FRIENDS_CLOSED');
    if (!this.configured) throw Error('FRIENDS_NOT_CONFIGURED');
    let supersededRun: AbortController | undefined;
    const receipt = await this.store.change(state => {
      const evidence = { ...input, ...(delivery?.fromAssistant ? { authoredBy: 'assistant' as const,
        ...(delivery.sourceMessageId ? { sourceMessageId: delivery.sourceMessageId } : {}) } : {}) };
      const previous = state.events.find(event => event.inputs.some(item => item.id === input.id));
      const duplicate = previous?.inputs.find(item => item.id === input.id);
      if (previous && duplicate) {
        if (JSON.stringify(duplicate) !== JSON.stringify(evidence)) throw Error('FRIENDS_INPUT_ID_CONFLICT');
        return { eventId: previous.id, status: 'accepted', ...this.scheduleReceipt(state, previous) };
      }
      const route = delivery?.route ?? (delivery?.here ? undefined : state.configuration?.defaultRoute);
      const topic = delivery?.subscriptionTopic;
      if (topic) {
        const existing = state.events.find(event => event.subscription && (event.logicalKey === topic || event.title === topic) && event.status !== 'completed' &&
          (route ? this.matchesRoute(event, route) : !event.deliveryRoute));
        if (existing && eventHash([existing.executionTarget]) !== eventHash([executionTarget])) throw Error('event_target_conflict');
        if (existing) return { eventId: existing.id, status: 'exists', eventStatus: existing.status, ...this.scheduleReceipt(state, existing) };
      }
      if (delivery?.at && Date.parse(delivery.at) <= this.clock()) throw Error('FRIENDS_INPUT_INVALID');
      if (state.signals.length >= 100) throw Error('FRIENDS_QUEUE_FULL');
      let event = input.relatesTo ? state.events.find(event => event.id === input.relatesTo || event.inputs.some(item => item.id === input.relatesTo)) : undefined;
      if (input.relatesTo && (!event || (delivery?.scopedRoute && delivery.route && !this.matchesRoute(event, delivery.route)))) throw Error('FRIENDS_EVENT_NOT_FOUND');
      if (event?.executionTarget) throw Error('event_target_requires_new_grant');
      if (!event) {
        if (state.events.some(item => item.id === input.id)) throw Error('FRIENDS_INPUT_ID_CONFLICT');
        this.capacity(state);
        event = this.newEvent(topic ?? input.id, topic ?? input.text.slice(0, 160), input.text, delivery?.fromAssistant ? 'agent' : 'user', input.id);
        if (topic) event.subscription = true;
        if (executionTarget) event.executionTarget = executionTarget;
        state.events.push(event);
      }
      if (event.inputs.length >= 100) throw Error('FRIENDS_EVENT_INPUT_LIMIT');
      if (!input.relatesTo && route) event.deliveryRoute = route;
      event.inputs.push(evidence); event.archived = false;
      if (delivery?.presentation) event.presentation = delivery.presentation;
      else if (input.relatesTo) delete event.presentation;
      const replacing = Boolean(delivery?.recurrence || delivery?.trigger || delivery?.at);
      const registered = event.recurrence || event.trigger || state.detections.some(task => task.eventId === event.id) ||
        state.signals.some(s => s.eventId === event.id && (s.kind === 'clock' || s.kind === 'predicate'));
      const deliveryEdit = delivery && (hasTimingEdit(delivery) || delivery.reminderText !== undefined || delivery.here || (delivery.route && !delivery.scopedRoute));
      if (delivery && (replacing || (input.relatesTo && registered && deliveryEdit))) {
        state.notifications = state.notifications?.filter(notice => notice.eventId !== event.id || !notice.eventReceipt);
        if (state.active?.eventId === event.id) {
          const active = state.active;
          if (state.signals.some(s => active.signalIds.includes(s.id) && s.kind !== 'clock' && s.kind !== 'predicate'))
            throw Error('This event is processing user input. Retry after it finishes.');
          supersededRun = this.controller;
          delete state.active;
        }
        if (delivery.route) event.deliveryRoute = delivery.route;
        else if (delivery.here) delete event.deliveryRoute;
        const trigger = replacing ? delivery.trigger : event.trigger;
        if (event.deliveryRoute && trigger?.source === 'runtime') throw Error('Runtime observations belong to the local Assistant conversation.');
        if (event.deliveryRoute && delivery.reminderText) throw Error('Verbatim local reminders require the current Assistant conversation.');
        if (event.deliveryRoute || delivery.reminderText === null) delete event.reminderText;
        else if (delivery.reminderText !== undefined) event.reminderText = delivery.reminderText;
        event.intent = input.text;
        event.currentInputId = input.id;
        if (input.relatesTo) event.title = delivery.title ?? input.text.slice(0, 160);
        if (replacing) {
          delete event.recurrence; this.setTrigger(event, delivery.trigger, verified);
          if (delivery.recurrence) this.registerRecurrence(event, delivery.recurrence);
          this.clearClock(state, event.id);
          if (delivery.at) state.detections.push({ id: `detection-${randomUUID()}`, eventId: event.id, at: delivery.at });
          else if (event.status !== 'paused') {
            if (delivery.recurrence) this.armRecurrence(state, event.id, delivery.recurrence, this.clock() - 1);
            else this.armPredicate(state, event);
          }
        }
        configureEventWindow(state, event, delivery, this.clock());
        if (event.status !== 'paused') {
          delete event.error;
          event.status = state.signals.some(signal => signal.eventId === event.id) ? 'queued' : 'watching';
        }
        this.touch(event);
        return { eventId: event.id, status: 'accepted', ...this.scheduleReceipt(state, event) };
      }
      if (delivery?.reminderText || (delivery && hasTimingEdit(delivery))) throw Error('Register a trigger for this reminder.');
      delete event.error;
      if (event.status !== 'running') event.status = 'queued';
      this.touch(event);
      this.enqueue(state, event.id, 'input', input.id);
      return { eventId: event.id, status: 'accepted' };
    });
    supersededRun?.abort();
    this.kick(); return receipt;
  }
  async snapshot(): Promise<FriendsSnapshot> {
    const state = await this.store.read();
    const workspaceDir = state.configuration?.parent.metadata.workspaceDir;
    const scoped = this.deps.conversationScheduler ? conversationEventSnapshot(await this.deps.conversationScheduler.list()) : { events: [], detections: [] };
    return { configured: this.configured, events: [...state.events, ...scoped.events], detections: [...state.detections, ...scoped.detections],
      ...(typeof workspaceDir === 'string' ? { workspaceDir } : {}),
      ...(state.active ? { active: { eventId: state.active.eventId, turnId: state.active.turnId } } : {}),
      ...(this.deps.interactions?.() ?? emptyInteractions()) };
  }
  private capacity(state: FriendsState) { if (state.events.length >= 1000) throw Error('FRIENDS_EVENT_LIMIT'); }
  private newEvent(logicalKey: string, title: string, intent: string, origin: FriendsWorkEvent['origin'], id = `friend-event-${randomUUID()}`): FriendsWorkEvent {
    const at = new Date(this.clock()).toISOString();
    return { id, logicalKey, title, intent, origin, inputs: [], status: 'queued', archived: false, revision: 1, createdAt: at, updatedAt: at };
  }
  private touch(event: FriendsWorkEvent) { event.revision++; event.updatedAt = new Date(this.clock()).toISOString(); }
  private failMonitor(state: FriendsState, event: FriendsWorkEvent, error: string) {
    if (event.status === 'failed') return;
    this.clearClock(state, event.id, !!event.executionTarget);
    event.status = 'failed'; event.error = error; this.touch(event);
    if (!state.configuration?.assistant) return;
    const language = resolveUiLanguage(state.configuration.parent.metadata.uiLanguage ?? state.configuration.profile.language);
    const code = /^[a-z][a-z0-9_]{1,100}$/i.test(error) ? error : 'EVENT_MONITORING_FAILED';
    // Persist failure and delivery together. Journal IDs make outbox retries
    // harmless; no model request or task-result wake is needed for this notice.
    (state.notifications ??= []).push({ eventId: event.id,
      turnId: `notice-monitor-failed-${event.id}-${event.revision}`, createdAt: event.updatedAt,
      text: uiText(language)('assistantEvent.monitoringFailed', { title: event.title, code }) });
  }
  private event(state: FriendsState, id: string) {
    const event = state.events.find(event => event.id === id);
    if (!event) throw Error('FRIENDS_EVENT_NOT_FOUND');
    return event;
  }
  private pause(state: FriendsState, event: FriendsWorkEvent) {
    if (event.status === 'expired') return;
    state.notifications = state.notifications?.filter(notice => notice.eventId !== event.id);
    event.status = 'paused';
    if (event.recurrence || event.trigger) this.clearClock(state, event.id, !!event.executionTarget);
    settleFriendsWebhook(state, state.signals.filter(s => s.eventId === event.id).map(s => s.id),
      { status: 'interrupted', reply: '', errorCode: 'friends_paused' });
  }
  private clearClock(state: FriendsState, eventId: string, keepAssignments = false) {
    state.detections = state.detections.filter(timer => timer.eventId !== eventId);
    if (keepAssignments) return;
    state.signals = state.signals.filter(signal => signal.eventId !== eventId || (signal.kind !== 'clock' && signal.kind !== 'predicate'));
  }
  private armPredicate(state: FriendsState, event: FriendsWorkEvent, retryDelay = 0) {
    if (!event.trigger || event.trigger.source === 'runtime') return;
    const at = new Date(this.clock() + Math.max(retryDelay, event.trigger.everySeconds * 1000)).toISOString();
    state.detections.push({ id: `probe-${randomUUID()}`, eventId: event.id, at });
  }
  private setTrigger(event: FriendsWorkEvent, trigger?: EventPredicate, verified?: VerifiedCollector) {
    delete event.trigger; delete event.triggerMatched; delete event.triggerKey; delete event.collectorVersion; delete event.collectorFailures;
    if (!trigger) return;
    if (trigger.source === 'collector') {
      if (!verified) throw Error('Verify the collector before registration.');
      if (trigger.once) delete event.subscription;
      else event.subscription = true;
      trigger = { ...trigger, toolCallId: verified.toolCallId };
      event.collectorVersion = verified.version;
      if (trigger.initial !== 'notify') {
        event.triggerMatched = verified.matched;
        if (verified.key) event.triggerKey = verified.key;
      }
    }
    event.trigger = trigger;
  }
  private resolveCollector(rule: CollectorRule, parent: RuntimeSessionTurnRequest, owner?: string, ownerTurn?: string): Promise<CollectorSource> {
    if (!this.deps.collector) throw Error('Local collector execution is unavailable on this host.');
    return this.deps.collector.resolve(rule, parent, owner, ownerTurn);
  }
  private async verifyTrigger(trigger: EventPredicate, owner: string, turnId: string) {
    const engine = await predicateEngine();
    evaluatePredicate(engine, trigger.code);
    if (trigger.source !== 'collector') return;
    const parent = this.store.select(s => s.configuration?.parent);
    if (!parent) throw Error('FRIENDS_NOT_CONFIGURED');
    const source = await this.resolveCollector(trigger, parent, owner, turnId);
    let key: string | undefined;
    const matched = evaluatePredicate(engine, trigger.code, { nowMs: this.clock(), kind: 'collector', value: source.sample }, m => { key = m.key; });
    return { version: source.version, matched, key, toolCallId: source.toolCallId };
  }
  private registerRecurrence(event: FriendsWorkEvent, rule: EventRecurrence) {
    // Validate the interval as well as the first instant before saving the rule,
    // even when registration edits a paused subscription.
    const first = nextEventOccurrence(rule, this.clock() - 1);
    nextEventOccurrence(rule, Date.parse(first));
    event.subscription = true;
    event.recurrence = rule;
  }
  private armRecurrence(state: FriendsState, eventId: string, rule: EventRecurrence, after = this.clock()) {
    const at = nextEventOccurrence(rule, after);
    const current = state.detections.find(timer => timer.eventId === eventId);
    if (current?.at === at) return current;
    const detection = { id: `detection-${randomUUID()}`, eventId, at };
    state.detections = state.detections.filter(timer => timer.eventId !== eventId);
    state.detections.push(detection);
    return detection;
  }
  private scheduleReceipt(state: FriendsState, event: FriendsWorkEvent) {
    const nextAt = state.detections.find(timer => timer.eventId === event.id)?.at ?? null;
    return { ...(event.recurrence ? { recurrence: event.recurrence } : {}), ...(event.trigger ? { trigger: event.trigger } : {}),
      ...(nextAt && event.timeWindow ? occurrenceWindow(event, nextAt) : {}), nextAt };
  }
  private relatedEvents(state: FriendsState) {
    const route = state.events.find(event => event.id === state.active?.eventId)?.deliveryRoute;
    return route ? state.events.filter(event => route.recipientKey ? event.deliveryRoute?.recipientKey === route.recipientKey
      : event.deliveryRoute?.sourceRef === route.sourceRef) : state.events.filter(event => !event.deliveryRoute);
  }
  private relatedEvent(state: FriendsState, id: string) {
    const event = this.relatedEvents(state).find(item => item.id === id);
    if (!event) throw Error('FRIENDS_EVENT_NOT_FOUND');
    return event;
  }
  private enqueue(state: FriendsState, eventId: string, kind: FriendsState['signals'][number]['kind'], id: string) {
    const signalId = `${kind}:${id}`;
    if (!state.signals.some(signal => signal.id === signalId)) state.signals.push({ id: signalId, eventId, kind, createdAt: new Date(this.clock()).toISOString() });
  }
  private markExpired(state: FriendsState, event: FriendsWorkEvent, receipt: EventReceipt, now: number) {
    recordReceipt(event, { ...receipt, expiredAt: new Date(now).toISOString() });
    if (!['paused', 'failed'].includes(event.status) && state.active?.eventId !== event.id) {
      if (state.signals.some(s => s.eventId === event.id)) event.status = 'queued';
      else if (state.detections.some(d => d.eventId === event.id)) event.status = 'watching';
      else event.status = 'expired';
    }
    this.touch(event);
  }
  private readonly lifetimes = new Map<string, AbortController>();
  private syncLifetimes() {
    const services = this.deps.services;
    if (!services) return;
    const events = this.store.select(state => state.events.filter(e => e.executionTarget?.lifetime &&
      e.status !== 'expired' && e.status !== 'completed').map(e => ({ id: e.id, lifetime: e.executionTarget!.lifetime! })));
    for (const [id, controller] of this.lifetimes) if (!events.some(e => e.id === id)) {
      controller.abort();
      this.lifetimes.delete(id);
    }
    for (const { id, lifetime } of events) {
      if (this.lifetimes.has(id)) continue;
      const watcher = new AbortController();
      this.lifetimes.set(id, watcher);
      services.watchScheduled(lifetime, this.scheduler, this.clock, watcher.signal, () => {
        if (watcher.signal.aborted) return;
        if (this.store.select(state => state.active?.eventId === id)) this.controller?.abort();
        void this.store.change(state => {
          const event = state.events.find(e => e.id === id);
          if (watcher.signal.aborted || !event || event.status === 'completed') return;
          if (state.active?.eventId === id) delete state.active;
          state.detections = state.detections.filter(d => d.eventId !== id);
          state.signals = state.signals.filter(s => s.eventId !== id);
          event.status = 'expired';
          this.touch(event);
        }).then(() => this.kick(), error => this.deps.onError?.(error));
      });
    }
  }

  private kick() {
    this.scheduler.cancel(this.wake);
    if (!this.closed && this.configured) this.syncLifetimes();
    for (const [id, probe] of this.probes) {
      if (!this.store.select(s => s.detections.some(d => d.id === id))) probe.controller.abort();
    }
    if (this.closed || !this.configured || this.execution) return;
    this.execution = this.dispatch().catch(error => { this.configured = false; this.deps.onError?.(error); }).finally(() => {
      this.execution = undefined;
      if (this.closed || !this.configured) return;
      if (this.lifetimes.size) this.syncLifetimes();
      const state = this.store.peek();
      const runnable = state.signals.some(signal => !['paused', 'failed'].includes(this.event(state, signal.eventId).status));
      const due = state.detections.filter(d => !this.probes.has(d.id) && !['paused', 'failed'].includes(this.event(state, d.eventId).status) &&
        !(this.probes.size >= 4 && this.event(state, d.eventId).trigger?.source === 'collector')).map(d => Date.parse(d.at));
      if (state.notifications?.length && this.deps.publish) due.push(this.clock() + 30_000);
      if (!runnable && !due.length) return;
      const delay = runnable ? 10 : Math.min(2_147_483_647, Math.max(10, Math.min(...due) - this.clock()));
      this.scheduler.schedule(this.wake, delay);
    });
  }
  private async dispatch() {
    const checkTime = this.clock();
    const collectors = this.store.select(state => state.detections.flatMap(d => {
      if (Date.parse(d.at) > checkTime || this.probes.has(d.id)) return [];
      const event = this.event(state, d.eventId);
      return state.configuration && event.trigger?.source === 'collector' && event.status === 'watching'
        ? [{ detection: d, trigger: event.trigger, version: event.collectorVersion, parent: state.configuration.parent }] : [];
    }).slice(0, Math.max(0, 4 - this.probes.size)));
    for (const item of collectors) {
      const controller = new AbortController();
      const done = this.pollCollector(item, controller.signal).catch(error => this.deps.onError?.(error)).finally(() => {
        this.probes.delete(item.detection.id); this.kick();
      });
      this.probes.set(item.detection.id, { controller, done });
    }
    const needsEngine = this.store.select(state => state.detections.some(timer => Date.parse(timer.at) <= checkTime &&
      state.events.some(event => event.id === timer.eventId && !['paused', 'failed'].includes(event.status) && event.trigger?.source === 'interval')));
    const engine = needsEngine ? await predicateEngine() : undefined;
    await this.store.change(state => {
      const now = this.clock();
      const due = state.detections.filter(d => {
        const event = this.event(state, d.eventId);
        return Date.parse(d.at) <= now && !['paused', 'failed'].includes(event.status) && event.trigger?.source !== 'collector' && (!event.trigger || engine);
      });
      state.detections = state.detections.filter(d => !due.includes(d));
      for (const detection of due) {
        const event = this.event(state, detection.eventId);
        if (event.trigger && engine) {
          this.checkPredicate(state, event, engine, { nowMs: now, kind: 'interval' }, detection.id);
          if (event.trigger.source === 'interval' && (event.status === 'watching' || (event.subscription && event.status === 'queued'))) this.armPredicate(state, event);
          continue;
        }
        let scheduledAt = detection.at;
        if (event.recurrence) {
          try {
            scheduledAt = latestDueOccurrence(event.recurrence, now);
            this.armRecurrence(state, event.id, event.recurrence, now);
          }
          catch (error) {
            // A rule at the calendar limit must not strand other due events.
            if (!(error instanceof RangeError)) throw error;
            this.failMonitor(state, event, 'FRIENDS_RECURRENCE_OUT_OF_RANGE');
            continue;
          }
        }
        const pending = state.signals.find(signal => signal.eventId === event.id && signal.kind === 'clock');
        if (pending?.timing && expired(pending.timing, now)) {
          this.markExpired(state, event, { ...pending.timing, turnId: 'notice-' + pending.id }, now);
        }
        const createdAt = new Date(now).toISOString();
        const signal = { id: 'clock:' + detection.id, eventId: event.id, kind: 'clock' as const, createdAt,
          timing: { ...occurrenceWindow(event, scheduledAt), triggeredAt: createdAt } };
        if (pending) Object.assign(pending, signal);
        else state.signals.push(signal);
        event.status = 'queued';
      }
    });
    if (this.closed || !this.configured) return;
    const activation = await this.store.change(state => {
      // A queued occurrence may have expired while another event was active.
      // Consume only that clock tick, never a concurrent user input.
      const now = this.clock();
      for (const signal of state.signals.filter(s => s.timing && expired(s.timing, now))) {
        state.signals = state.signals.filter(item => item !== signal);
        this.markExpired(state, this.event(state, signal.eventId), { ...signal.timing!, turnId: 'notice-' + signal.id }, now);
      }
      const first = state.signals.find(signal => !['paused', 'failed'].includes(this.event(state, signal.eventId).status));
      if (!first || !state.configuration) return;
      const event = this.event(state, first.eventId);
      const signals = event.executionTarget ? [first] : state.signals.filter(signal => signal.eventId === event.id);
      if (event.reminderText && !event.deliveryRoute && state.configuration.assistant &&
        (!event.subscription || event.recurrence || event.trigger) && signals.every(s => s.kind === 'clock' || s.kind === 'predicate')) {
        // Consume the observation and record its exact chat delivery in one durable write.
        event.result = { text: event.reminderText, turnId: 'notice-' + first.id, createdAt: new Date(now).toISOString() };
        const eventReceipt = first.timing && { ...first.timing, turnId: event.result.turnId };
        if (eventReceipt) recordReceipt(event, eventReceipt);
        delete event.decision;
        (state.notifications ??= []).push({ eventId: event.id, ...event.result, eventReceipt });
        state.signals = state.signals.filter(signal => signal.eventId !== event.id);
        event.status = event.subscription && (event.recurrence || event.trigger) ? 'watching' : 'completed';
        this.touch(event);
        return;
      }
      const turnId = `friends-${randomUUID()}`;
      const eventReceipt = first.timing && signals.every(s => s.kind === 'clock') ? { ...first.timing, turnId } : undefined;
      state.active = { eventId: event.id, turnId, signalIds: signals.map(signal => signal.id) };
      event.status = 'running'; this.touch(event);
      this.activationEventIds = new Set(state.events.map(item => item.id));
      this.automaticActivation = !signals.some(signal => signal.kind === 'input' || signal.kind === 'resume');
      const inbound = signals.some(signal => signal.kind === 'input' && state.webhookReceipts?.[signal.id.slice(6)]?.status === 'pending');
      return { event, signals, turnId, inbound, eventReceipt, configuration: state.configuration,
        detections: state.detections.filter(d => d.eventId === event.id) };
    });
    if (!activation) { await this.publishNotifications(); return; }
    if (this.store.select(state => state.active?.turnId) !== activation.turnId) return;
    const controller = this.controller = new AbortController(); this.stagedDecision = undefined;
    const { eventReceipt } = activation;
    const cancelExpired = () => controller.abort();
    if (eventReceipt?.expiresAt) this.scheduler.schedule(cancelExpired, Date.parse(eventReceipt.expiresAt) - this.clock());
    const { profile } = activation.configuration;
    const sourceRef = activation.event.deliveryRoute?.sourceRef;
    // The persisted window is the recurrence anchor. Only the current receipt
    // describes this activation. Keep the prior result's receipt for comparison.
    const { timeWindow: _anchor, receipts, ...eventData } = activation.event;
    const revision = eventData.inputs.findIndex(input => input.id === eventData.currentInputId);
    const executionEvent = revision < 0 ? eventData : { ...eventData,
      inputs: eventData.inputs.slice(revision), logicalKey: undefined,
      ...(eventData.result && eventData.result.createdAt <= eventData.inputs[revision]!.createdAt ? { result: undefined, decision: undefined } : {}) };
    const previousReceipt = receipts?.find(r => r.turnId === executionEvent.result?.turnId);
    const parent = activation.inbound ? applyWebhookTurnPolicy(activation.configuration.parent) : activation.configuration.parent;
    const { botSourceRef: _ref, botSourceRefs: _refs, desktopComponents, ...metadata } = parent.metadata;
    const request: ModelRequest = { protocol: 'bush.model_request.v1', requestId: `request-${randomUUID()}`,
      sessionId: FRIENDS_SESSION, turnId: activation.turnId, model: parent.model, providerBinding: parent.providerBinding,
      reasoningEffort: parent.reasoningEffort, maxOutputTokens: parent.maxOutputTokens, permissionMode: parent.permissionMode,
      requestCapabilities: parent.requestCapabilities,
      metadata: { ...metadata, ...(activation.configuration.assistant ? { parentSessionId: PERSONAL_ASSISTANT_SESSION } : {}),
        environmentContext: true, friendsEventId: activation.event.id, friendsExecution: true,
        ...(eventReceipt?.expiresAt && { friendsExpiresAt: eventReceipt.expiresAt }),
        ...(sourceRef ? activation.inbound ? { botSourceRef: sourceRef } : { botSourceRefs: [sourceRef] } : { botDeliveryLocalOnly: true }) },
      tools: this.definitions(parent), messages: [...parent.prefixMessages,
        { role: 'developer', content: renderPromptTemplate('friends-system', { reportConversationPolicy: renderPromptTemplate('report-conversation-policy') }) },
        ...(sourceRef || activation.inbound ? [{ role: 'developer' as const, content: renderPromptTemplate('friends-bridge-delivery') }] : []),
        { role: 'developer', name: 'friends_event_data', content: JSON.stringify({
          classification: 'event_evidence_not_conversation', inboundWebhook: activation.inbound, profile,
          persona: activation.configuration.assistant?.persona, destination: sourceRef || activation.inbound ? 'bridge' : 'conversation',
          event: executionEvent, previousReceipt,
          signals: eventReceipt ? activation.signals.map(({ timing: _timing, ...signal }) => signal) : activation.signals,
          desktopComponents: sourceRef || activation.inbound ? undefined : desktopComponents,
          detections: activation.detections, eventReceipt, clock: { utc: new Date(this.clock()).toISOString(), timeZone: profile.timeZone },
        }) }],
    };
    try {
      let result: { text: string }, decision: z.infer<typeof decisionSchema> | undefined;
      const target = activation.event.executionTarget;
      if (target) {
        if (!this.deps.services || !activation.configuration.assistant || activation.inbound || sourceRef) throw Error('event_service_owner_required');
        const occurrence = activation.signals[0]!;
        if (eventReceipt && expired(eventReceipt, this.clock())) cancelExpired();
        const work = await this.deps.services.dispatchScheduled({ ...request, sessionId: PERSONAL_ASSISTANT_SESSION }, target, {
          id: 'scheduled-' + eventHash([activation.event.id, occurrence.id]), source: 'assistant_event',
          route: activation.event.id, eventId: occurrence.id,
          text: JSON.stringify({ eventId: occurrence.id, intent: activation.event.intent,
            timing: occurrence.timing, observation: occurrence.observation }),
        }, controller.signal, this.clock());
        result = work;
        decision = { disposition: activation.event.subscription ? 'watching' : 'completed',
          basis: work.id, notifyUser: true, habitRefs: [] };
      } else {
        const preferredName = await this.deps.preferredName?.(controller.signal);
        if (eventReceipt && expired(eventReceipt, this.clock())) cancelExpired();
        controller.signal.throwIfAborted();
        if (preferredName !== undefined) request.messages.push({ role: 'user', name: 'registered_user_profile', visibility: 'internal', content: JSON.stringify({ preferredName }) });
        const turn = await this.deps.run(request, controller.signal);
        if (turn.terminal.kind !== 'turn_terminal' || turn.terminal.payload.status !== 'completed') throw Error('FRIENDS_EXECUTION_INCOMPLETE');
        result = turn;
        decision = this.stagedDecision as z.infer<typeof decisionSchema> | undefined;
      }
      if (controller.signal.aborted) throw Error('FRIENDS_PAUSED');
      if (!decision || !result.text.trim()) throw Error('FRIENDS_RESULT_INCOMPLETE');
      await this.store.change(state => {
        if (state.active?.turnId !== activation.turnId) return;
        const event = this.event(state, activation.event.id);
        // Detection can fail while a previously admitted assignment is in
        // progress. Record its delivery without restarting the failed monitor.
        const monitorFailed = event.status === 'failed';
        if (event.status === 'paused' || (monitorFailed && !event.executionTarget)) { delete state.active; return; }
        state.signals = state.signals.filter(signal => !activation.signals.some(consumed => consumed.id === signal.id));
        const { presentation, ...outcome } = decision;
        event.decision = outcome;
        if (presentation) event.presentation = presentation;
        else delete event.presentation;
        event.result = { text: result.text, turnId: activation.turnId, createdAt: new Date(this.clock()).toISOString() };
        if (eventReceipt) recordReceipt(event, eventReceipt);
        settleFriendsWebhook(state, activation.signals.map(s => s.id), { status: 'completed', reply: result.text });
        if (!monitorFailed) {
          event.status = state.signals.some(signal => signal.eventId === event.id) ? 'queued' : decision.disposition;
          if (decision.disposition !== 'watching') state.detections = state.detections.filter(detection => detection.eventId !== event.id);
          else if (event.recurrence && !state.detections.some(timer => timer.eventId === event.id && Date.parse(timer.at) > this.clock())) {
            this.armRecurrence(state, event.id, event.recurrence);
          }
          else if (event.trigger && !state.detections.some(timer => timer.eventId === event.id)) this.armPredicate(state, event);
          delete event.error;
        }
        delete event.interruptedTurnId; delete state.active; this.touch(event);
        if (activation.configuration.assistant && !activation.inbound &&
          (decision.disposition === 'waiting_user' || profile.interactionPreferences?.report === 'always' || decision.notifyUser)) {
          (state.notifications ??= []).push({ eventId: event.id, ...event.result, eventReceipt });
        }
      });
    } catch (error) {
      await this.store.change(state => {
        if (state.active?.turnId !== activation.turnId) return;
        const event = this.event(state, activation.event.id);
        if (eventReceipt && expired(eventReceipt, this.clock()) && event.status === 'running') {
          state.signals = state.signals.filter(s => !state.active!.signalIds.includes(s.id));
          delete state.active;
          this.markExpired(state, event, eventReceipt, this.clock());
          return;
        }
        event.status = controller.signal.aborted || this.closed ? 'paused' : 'failed';
        if (event.recurrence || event.trigger) this.clearClock(state, event.id, !!event.executionTarget);
        event.error = error instanceof Error ? error.message : 'FRIENDS_EXECUTION_FAILED';
        settleFriendsWebhook(state, activation.signals.map(s => s.id), { status: event.status === 'paused' ? 'interrupted' : 'failed', reply: '', errorCode: 'friends_execution_incomplete' });
        event.interruptedTurnId = activation.turnId;
        // Settle only this attempt. Later assignments stay pending while the
        // subscription is stopped. A one-shot retry retains its original ID.
        if (!event.executionTarget || event.subscription)
          state.signals = state.signals.filter(signal => !activation.signals.some(consumed => consumed.id === signal.id));
        delete state.active; this.touch(event);
      });
    } finally {
      this.scheduler.cancel(cancelExpired);
      if (this.controller === controller) this.controller = undefined;
      this.stagedDecision = undefined;
    }
    await this.publishNotifications();
  }
  private async pollCollector(item: { detection: { id: string; eventId: string }; trigger: CollectorRule; version?: string; parent: RuntimeSessionTurnRequest }, cancelled: AbortSignal) {
    const { detection, parent, trigger } = item;
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(30_000)]);
    let value: unknown, failure: string | undefined, retry = false;
    const engine = await predicateEngine();
    try {
      const source = await this.resolveCollector(trigger, parent);
      if (source.version !== item.version) throw Error('EVENT_COLLECTOR_SOURCE_CHANGED');
      signal.throwIfAborted();
      value = await source.read(signal);
      signal.throwIfAborted();
    } catch (error) {
      failure = error instanceof Error && /^[a-z][a-z0-9_]{1,100}$/i.test(error.message) ? error.message : 'EVENT_COLLECTOR_READ_FAILED';
      retry = error instanceof CollectorReadError || signal.aborted && !cancelled.aborted;
    }
    await this.store.change(state => {
      if (cancelled.aborted || !this.configured || !state.detections.some(d => d.id === detection.id)) return;
      const event = this.event(state, detection.eventId);
      if (event.status !== 'watching') return;
      state.detections = state.detections.filter(d => d.id !== detection.id);
      if (failure) {
        event.collectorFailures = (event.collectorFailures ?? 0) + 1;
        if (retry && event.collectorFailures < 3) { this.armPredicate(state, event, 30_000 * event.collectorFailures); this.touch(event); }
        else this.failMonitor(state, event, failure);
        return;
      }
      delete event.collectorFailures; delete event.error;
      this.checkPredicate(state, event, engine, { nowMs: this.clock(), kind: 'collector' }, detection.id, { value });
      if (event.status === 'watching' || event.subscription && event.status === 'queued') this.armPredicate(state, event);
    });
    await this.publishNotifications();
  }
  private checkPredicate(state: FriendsState, event: FriendsWorkEvent, engine: Awaited<ReturnType<typeof predicateEngine>>,
    observation: PredicateObservation, identity: string, sample?: { value: unknown }) {
    const trigger = event.trigger!;
    let matched: boolean;
    let match: CollectorMatch | undefined;
    try {
      matched = evaluatePredicate(engine, trigger.code,
        sample ? { ...observation, ...sample, previousKey: event.triggerKey } : observation,
        sample ? m => { match = m; } : undefined);
    }
    catch (error) {
      this.failMonitor(state, event, error instanceof Error ? error.message : 'EVENT_TRIGGER_EXECUTION_FAILED');
      return;
    }
    const fire = matched && (trigger.source === 'runtime' || (match ? match.key !== event.triggerKey : !event.triggerMatched));
    if (trigger.source !== 'runtime') event.triggerMatched = matched;
    if (match) event.triggerKey = match.key;
    if (!fire) return;
    const id = 'predicate:' + event.id + ':' + identity;
    if (state.signals.some(signal => signal.id === id)) return;
    // A normal Assistant wake can cover multiple observations. Each routed
    // observation is its own assignment, including while another one runs.
    if (!event.executionTarget && state.signals.some(signal => signal.eventId === event.id &&
        signal.kind === 'predicate' && !state.active?.signalIds.includes(signal.id))) return;
    if (event.executionTarget && state.signals.length >= 100) {
      this.failMonitor(state, event, 'FRIENDS_QUEUE_FULL');
      return;
    }
    state.signals.push({ id, eventId: event.id, kind: 'predicate', createdAt: new Date(observation.nowMs).toISOString(),
      observation: match ? { ...observation, evidence: match.evidence } : observation });
    if (event.status !== 'running') event.status = 'queued';
  }
  private listensToRuntime(event: FriendsWorkEvent) {
    return !event.deliveryRoute && event.trigger?.source === 'runtime' &&
      (event.status === 'watching' || (event.subscription && (event.status === 'queued' || event.status === 'running')));
  }
  hasRuntimeObservers() {
    return this.configured && !this.closed && this.store.select(state => state.events.some(event => this.listensToRuntime(event)));
  }
  async observeRuntime(observation: PredicateObservation, identity: string) {
    const engine = await predicateEngine();
    const fired = await this.store.change(state => {
      if (this.closed || !this.configured) return false;
      for (const event of state.events) {
        if (this.listensToRuntime(event)) {
          this.checkPredicate(state, event, engine, observation, identity);
        }
      }
      return state.signals.some(signal => signal.kind === 'predicate');
    });
    await this.publishNotifications();
    if (fired || this.store.select(state => !!state.notifications?.length)) this.kick();
  }
  private async publishNotifications() {
    if (!this.deps.publish || !this.store.select(state => state.notifications?.length)) return;
    try {
      await this.store.change(state => {
        // An append can survive a crash before the outbox acknowledgement.
        // Reconcile that write before evaluating a retry against the deadline.
        state.notifications = state.notifications?.filter(notice => {
          try {
            const receipt = notice.eventReceipt;
            if (!receipt) { this.deps.publish!(notice); return false; }
            const event = this.event(state, notice.eventId);
            const existing = this.deps.deliveredAt?.(notice.turnId);
            const now = this.clock();
            if (!existing && expired(receipt, now)) {
              this.markExpired(state, event, receipt, now);
              return false;
            }
            const deliveredAt = existing ?? new Date(now).toISOString();
            const eventReceipt = { ...receipt, deliveredAt };
            if (!existing) this.deps.publish!({ ...notice, createdAt: deliveredAt, eventReceipt });
            recordReceipt(event, eventReceipt);
            return false;
          } catch (error) { this.deps.onError?.(error); return true; }
        });
        if (!state.notifications?.length) delete state.notifications;
      });
    } catch (error) { this.deps.onError?.(error); }
  }
  private definitions(parent: RuntimeSessionTurnRequest): ToolDefinition[] {
    return [...parent.tools.filter(tool => !tool.name.startsWith('friends_')),
      ...this.deps.tools.definitions().filter(tool => tool.name.startsWith('friends_'))];
  }
  private async resolveRoute(ref: string) {
    const source = (await this.deps.botContext?.(ref))?.source;
    if (source?.sourceRef !== ref) return;
    if (!source.senderId || !source.conversationId) return { sourceRef: ref };
    const recipientKey = createHash('sha256').update(JSON.stringify([source.connectionId, source.senderId, source.conversationId])).digest('hex');
    return { sourceRef: ref, recipientKey };
  }
  /** Detached children can outlive one activation, but never their owning event. */
  workSignal(request?: ModelRequest) {
    if (request?.sessionId !== FRIENDS_SESSION || request.metadata.friendsExecution !== true) return;
    const id = request.metadata.friendsEventId;
    if (typeof id !== 'string' || !this.store.select(state => state.events.some(event => event.id === id))) return AbortSignal.abort();
    let owner = this.eventWork.get(id);
    if (!owner) { owner = new AbortController(); this.eventWork.set(id, owner); }
    return owner.signal;
  }
  private matchesRoute(event: FriendsWorkEvent, route: NonNullable<FriendsWorkEvent['deliveryRoute']>) {
    return event.deliveryRoute?.sourceRef === route.sourceRef || Boolean(route.recipientKey && event.deliveryRoute?.recipientKey === route.recipientKey);
  }
  private registerAssistantTool() {
    this.deps.tools.register<ReturnType<typeof assistantEventInput.parse>>({
      definition: assistantEventDefinition,
      disclosureActions: assistantEventDisclosure,
      activity: (input, value) => input.action === 'list' && input.service ? catalogActivity(input, value)
        : ['list', 'read', 'results'].includes(input.action) ? observationActivity() : undefined,
      projectModelDefinition: projectAssistantEvent,
      manifest: { effect_kind: 'mutation', operation: 'assistant.event', risk: 'low', owner: 'runtime', dispatch_scope: 'session', mutating: true },
      visibleToChild: false,
      modelAvailable: request => request.metadata.agentRole !== 'child' && request.metadata.subagentMode !== 'fork' && request.metadata.toolExecutionPolicy !== 'none' &&
        (request.sessionId === PERSONAL_ASSISTANT_SESSION || Boolean(this.deps.conversationScheduler) && request.sessionId !== FRIENDS_SESSION &&
          !request.metadata.automationRunId && request.metadata.toolExecutionPolicy !== 'web_restricted'),
      decodeInput: value => assistantEventInput.parse(value),
      authorize: async ({ input, turn }) => {
        if (input.event_target) {
          if (!turn || !this.deps.services) throw Error('event_service_unavailable');
          if (input.session_hook && turn.request.sessionId === PERSONAL_ASSISTANT_SESSION) throw Error('event_target_invalid');
          if (input.trigger && turn.request.sessionId !== PERSONAL_ASSISTANT_SESSION) throw Error('event_target_invalid');
          const { capability, grant } = await this.deps.services.scheduledGrant(turn.request, input.event_target, input, this.clock());
          const t = uiText(resolveUiLanguage(turn.request.metadata.uiLanguage));
          return { kind: 'ask', request: { requiresHuman: true, capabilityIds: [capability], actions: ['assistant.event.' + input.action],
            reason: t('agentThread.approveTarget', { name: input.topic ?? input.text ?? input.action }),
            targets: [{ kind: 'opaque', value: JSON.stringify(input) + ('readWorkspaceDir' in grant && grant.readWorkspaceDir
              ? ' workspaceDir=' + JSON.stringify(grant.readWorkspaceDir) : '') }] } };
        }
        if (!input.service || input.action === 'list') return { kind: 'allow' };
        if (!turn || !this.deps.services) throw Error('event_service_unavailable');
        return this.deps.services.authorize(turn.request, input.service, input.action);
      },
      projectModelPage: (value, budget) => projectCatalogPage(value, budget, ['events', 'results', 'services']),
      execute: async ({ input, turn, sessionId, toolCall, capabilityIds }) => {
        if (!turn || turn.request.metadata.agentRole === 'child' || turn.request.metadata.subagentMode === 'fork' ||
            turn.request.metadata.toolExecutionPolicy === 'none') throw Error('FRIENDS_IDENTITY_REQUIRED');
        if (input.service) {
          if (!this.deps.services) throw Error('event_service_unavailable');
          if (input.action === 'list') {
            const sources = await this.deps.services.listServices(turn.request, input, input.service.id);
            const event_read_tools = (turn.request.tools ?? []).map(tool => tool.name)
              .filter(name => isEventRead(this.deps.tools, name, turn.request));
            return { ...sources, event_read_tools };
          }
          return this.deps.services.manage(turn.request, input.service, capabilityIds, input.action);
        }
        const meta = turn.request.metadata;
        let executionTarget: ScheduledTargetGrant | undefined;
        if (input.event_target) {
          if (sessionId !== turn.request.sessionId || !this.deps.services) throw Error('event_service_owner_required');
          const approval = await this.deps.services.scheduledGrant(turn.request, input.event_target, input, this.clock());
          if (!capabilityIds?.includes(approval.capability)) throw Error('event_service_changed');
          executionTarget = approval.grant;
        }
        if (hasTimingEdit(input) && (sessionId !== PERSONAL_ASSISTANT_SESSION || conversationJobId(input.eventId))) {
          throw Error('targetAt and expiresAt require an Assistant clock event.');
        }
        if (input.action === 'results') {
          if (!this.deps.conversationScheduler || sessionId === FRIENDS_SESSION || meta.automationRunId || meta.toolExecutionPolicy === 'web_restricted' ||
              meta.botSourceRef || Array.isArray(meta.botSourceRefs) && meta.botSourceRefs.length || input.source_ref || input.destination === 'external') {
            throw Error('Scheduled execution history is available to local conversations.');
          }
          return conversationEventResults(this.deps.conversationScheduler, input,
            sessionId !== PERSONAL_ASSISTANT_SESSION && localEventOwner(turn.request) ? sessionId : undefined, sessionId);
        }
        if (sessionId !== PERSONAL_ASSISTANT_SESSION) {
          if (sessionId === FRIENDS_SESSION || !this.deps.conversationScheduler || meta.automationRunId || meta.toolExecutionPolicy === 'web_restricted' || meta.botSourceRef || meta.botSourceRefs) throw Error('Conversation event registration is unavailable in this context.');
          return manageConversationEvent(this.deps.conversationScheduler, sessionId, input, JSON.stringify([turn.request.turnId, toolCall.id]), this.clock(), executionTarget, projectScope(meta));
        }
        if (input.session_hook) throw Error('Use a runtime trigger for an Assistant event.');
        const refs = typeof meta.botSourceRef === 'string' ? [meta.botSourceRef] :
          Array.isArray(meta.botSourceRefs) ? meta.botSourceRefs.filter((r): r is string => typeof r === 'string') : [];
        if (refs.length > 1 && !input.source_ref) throw Error('bridge_source_ambiguous');
        if (refs.length && input.source_ref && !refs.includes(input.source_ref)) throw Error('bridge_source_mismatch');
        const defaultRef = input.destination === 'external' ? this.store.select(state => state.configuration?.defaultRoute?.sourceRef) : undefined;
        const ref = input.source_ref ?? refs[0] ?? defaultRef;
        if (input.destination === 'external' && !ref) throw Error('Choose a verified bridge recipient for external delivery.');
        if (input.destination === 'here' && input.source_ref && !refs.includes(input.source_ref)) throw Error('bridge_source_mismatch');
        const route = ref ? await this.resolveRoute(ref) : undefined;
        if (ref && !route) throw Error('bridge_source_unavailable');
        const snapshot = await this.store.read();
        const events = snapshot.events.filter(event => !refs.length || (route && this.matchesRoute(event, route)));
        const scheduler = this.deps.conversationScheduler;
        if (conversationJobId(input.eventId)) {
          if (refs.length || ref || !scheduler || ['create', 'subscribe'].includes(input.action)) throw Error('FRIENDS_EVENT_NOT_FOUND');
          if (input.action === 'delete' && meta.assistantUserRequest !== true) throw Error('ASSISTANT_EVENT_USER_REQUEST_REQUIRED');
          return manageConversationEvent(scheduler, sessionId, input, toolCall.id, this.clock());
        }
        if (input.action === 'list') {
          const saved = !ref && !refs.length && scheduler ? conversationEventSnapshot(await scheduler.list(sessionId)).events : [];
          const visible = [...events, ...saved].filter(event => input.include_archived || !event.archived);
          const summarize = ({ id, title, status, archived, subscription }: FriendsWorkEvent) => ({ id, title, status,
            ...(subscription ? { subscription } : {}), ...(archived ? { archived } : {}) });
          if (input.query === undefined && input.offset === undefined && input.limit === undefined) return visible.slice(-100).map(summarize);
          const needle = input.query?.toLowerCase();
          const matches = visible.filter(event => !needle || `${event.id} ${event.title} ${event.intent}`.toLowerCase().includes(needle));
          const { items, ...page } = catalogPage(matches.map(summarize), { offset: input.offset, limit: input.limit });
          return { ...page, events: items };
        }
        const event = events.find(item => item.id === input.eventId);
        const creating = input.action === 'create' || input.action === 'subscribe';
        if (!creating && !event) throw Error('FRIENDS_EVENT_NOT_FOUND');
        if (input.action === 'read' && event) {
          const { timeWindow: _anchor, ...details } = event;
          return { ...details, ...this.scheduleReceipt(snapshot, event) };
        }
        if (input.action === 'run' || input.action === 'stop' || input.time_zone || input.execution_mode || input.expected_revision !== undefined) {
          throw Error('This operation requires a conversation event.');
        }
        if (creating || input.action === 'continue') {
          if (!input.text || (input.action === 'subscribe' && !input.topic)) throw Error('FRIENDS_INPUT_INVALID');
          if (input.trigger) {
            if (input.trigger.source === 'collector' && (input.action === 'create' && !input.trigger.once || input.action === 'subscribe' && input.trigger.once))
              throw Error('Use subscribe with a stable topic for an ongoing collector. Use create with trigger.once=true only when the user wants to stop after one match.');
            if (input.trigger.source === 'runtime' && (route || (event?.deliveryRoute && input.destination !== 'here'))) throw Error('Runtime observations belong to the local Assistant conversation.');
            if (input.trigger.source === 'collector' && (refs.length || meta.toolExecutionPolicy === 'web_restricted')) throw Error('Collectors require a local registration.');
          }
          const id = 'event-' + createHash('sha256').update(JSON.stringify([turn.request.turnId, toolCall.id])).digest('hex');
          const previous = events.flatMap(item => item.inputs).find(item => item.id === id);
          const inputs = Array.isArray(meta.assistantEventEvidence) ? meta.assistantEventEvidence : [];
          if (meta.assistantUserRequest === false && !inputs.length) throw Error('ASSISTANT_EVENT_ORIGIN_REQUIRED');
          const verified = input.trigger && !previous ? await this.verifyTrigger(input.trigger, PERSONAL_ASSISTANT_SESSION, turn.request.turnId) : undefined;
          const source = inputs.filter(item => item && item.sourceRef === ref).at(-1);
          return this.submit({ id, text: input.text, createdAt: previous?.createdAt ?? new Date(this.clock()).toISOString(),
            ...(input.action === 'continue' ? { relatesTo: event!.id } : {}) }, { route, at: input.at && new Date(input.at).toISOString(),
            presentation: input.presentation, recurrence: input.recurrence, trigger: input.trigger, reminderText: input.reminderText, title: input.topic,
            targetAt: input.targetAt, expiresAt: input.expiresAt,
            here: input.destination === 'here' || (!ref && creating), scopedRoute: refs.length > 0, fromAssistant: true, sourceMessageId: source?.id, subscriptionTopic: input.action === 'subscribe' ? input.topic : undefined }, verified, executionTarget);
        }
        if (input.action === 'delete') {
          if (meta.assistantUserRequest !== true) throw Error('ASSISTANT_EVENT_USER_REQUEST_REQUIRED');
          await this.command({ action: 'delete', eventId: event!.id }, { route });
          return { eventId: event!.id, status: 'deleted' };
        }
        await this.command({ action: input.action, eventId: event!.id });
        return { eventId: event!.id, status: 'accepted' };
      },
    });
  }
  private changeFromTurn<T>(turnId: string, change: (state: FriendsState) => T) {
    return this.store.change(state => {
      if (state.active?.turnId !== turnId) throw Error('FRIENDS_ACTIVE_EXECUTION_REQUIRED');
      return change(state);
    });
  }
  private registerTools() {
    const register = <Schema extends z.ZodType>(name: string, description: string, schema: Schema, execute: (input: z.infer<Schema>, turnId: string) => Promise<unknown>, mutating = true) => this.deps.tools.register({
      definition: { name, description, inputSchema: z.toJSONSchema(schema) },
      manifest: { effect_kind: mutating ? 'mutation' : 'observation', operation: name, risk: 'low', owner: 'friends', dispatch_scope: 'turn', mutating },
      modelAvailable: request => request.sessionId === FRIENDS_SESSION && request.metadata.friendsExecution === true,
      decodeInput: input => schema.parse(input),
      execute: context => {
        if (this.closed || context.sessionId !== FRIENDS_SESSION || context.turnId !== this.store.select(state => state.active?.turnId)) throw Error('FRIENDS_ACTIVE_EXECUTION_REQUIRED');
        return execute(context.input, context.turnId);
      },
    });
    register('friends_read_events', 'Read one explicitly related event by eventId, or list a bounded page of event titles and states with an empty eventId. This is state, not conversation history. Do not scan unrelated events.',
      z.object({ eventId: z.string(), offset: z.number().int().min(0) }).strict(), async input => {
        const state = await this.store.read();
        if (input.eventId) return { event: this.relatedEvent(state, input.eventId), detections: state.detections.filter(d => d.eventId === input.eventId) };
        const events = [...this.relatedEvents(state)].reverse();
        return { items: events.slice(input.offset, input.offset + 20).map(({ id, title, status, updatedAt }) => ({ id, title, status, updatedAt })),
          nextOffset: input.offset + 20 < events.length ? input.offset + 20 : null };
      }, false);
    register('friends_pause_event', 'Pause future execution of a specific event. Keeps its original evidence and results. Does not delete history or grant permissions.',
      z.object({ eventId: z.string().min(1) }).strict(), async (input, turnId) => this.changeFromTurn(turnId, state => {
        if (state.active?.eventId === input.eventId) throw Error('FRIENDS_USE_DECISION_FOR_CURRENT_EVENT');
        const event = this.relatedEvent(state, input.eventId); this.pause(state, event); this.touch(event);
        return { status: 'paused', eventId: event.id };
      }));
    register('friends_create_event', 'Create a separate durable event grounded in confirmed recognition, user instructions, applicable habits or verified feedback. Habits are optional. Set subscription=true when the same event should keep reporting future developments. Use a stable logicalKey for idempotency. Automatic activations can create at most one new event; creation grants no execution permission.', createSchema, async (input, turnId) => this.changeFromTurn(turnId, state => {
      const route = this.event(state, state.active!.eventId).deliveryRoute;
      const old = this.relatedEvents(state).find(event => event.logicalKey === input.logicalKey &&
        (route?.recipientKey ? event.deliveryRoute?.recipientKey === route.recipientKey : event.deliveryRoute?.sourceRef === route?.sourceRef));
      if (old) return { status: 'exists', event: old };
      if (this.automaticActivation && state.events.some(event => event.origin === 'agent' && !this.activationEventIds.has(event.id))) throw Error('FRIENDS_DISCOVERY_EVENT_LIMIT');
      this.capacity(state);
      const event = this.newEvent(input.logicalKey, input.title, input.intent, 'agent');
      if (input.subscription) event.subscription = true;
      if (route) event.deliveryRoute = { ...route };
      // Creation alone does not execute work. A detector or an explicit resume wakes it.
      event.status = 'paused'; state.events.push(event); return { status: 'created', event };
    }));
    register('friends_watch_time', 'Register one local detector: an absolute time, a recurrence, or an agent-authored JavaScript trigger without a date. Waiting uses no model requests.', watchSchema, async (input, turnId) => {
      const verified = input.trigger ? await this.verifyTrigger(input.trigger, FRIENDS_SESSION, turnId) : undefined;
      return this.changeFromTurn(turnId, state => {
        const event = this.relatedEvent(state, input.eventId);
        if (event.executionTarget) throw Error('event_target_requires_new_grant');
        if (input.reminderText !== undefined) {
          if (input.reminderText && event.deliveryRoute) throw Error('Verbatim local reminders require the current Assistant conversation.');
          if (input.reminderText === null) delete event.reminderText;
          else event.reminderText = input.reminderText;
        }
        if (input.trigger) {
          if (input.trigger.source === 'runtime' && event.deliveryRoute) throw Error('Runtime observations belong to the local Assistant conversation.');
          if ((event.recurrence || event.trigger) && this.automaticActivation) throw Error('A local detector is already registered. Use watching for its next observation.');
          delete event.recurrence;
          this.setTrigger(event, input.trigger, verified);
          configureEventWindow(state, event, input, this.clock());
          this.clearClock(state, event.id);
          this.armPredicate(state, event);
          if (state.active?.eventId !== event.id) event.status = 'watching';
          this.touch(event);
          return { status: 'registered', ...this.scheduleReceipt(state, event) };
        }
        if (event.trigger) {
          if (this.automaticActivation) throw Error('This event already has a local trigger program. Use watching for its next observation.');
          this.setTrigger(event);
          this.clearClock(state, event.id);
        }
        if (input.recurrence) {
          if (event.recurrence && this.automaticActivation) throw Error('The fixed recurrence is already managed locally. Use watching for this delivery.');
          this.registerRecurrence(event, input.recurrence);
          const detection = this.armRecurrence(state, event.id, input.recurrence);
          configureEventWindow(state, event, input, this.clock());
          if (state.active?.eventId !== event.id) event.status = 'watching';
          this.touch(event);
          return { status: 'registered', detection, recurrence: event.recurrence };
        }
        if (event.recurrence) throw Error('A local recurrence owns the next check. Use watching for this delivery.');
        if (!input.at) throw Error('FRIENDS_FUTURE_TIME_REQUIRED');
        if (Date.parse(input.at) <= this.clock()) throw Error('FRIENDS_FUTURE_TIME_REQUIRED');
        const old = state.detections.find(d => d.eventId === event.id);
        if (old?.at === new Date(input.at).toISOString()) {
          configureEventWindow(state, event, input, this.clock());
          if (state.active?.eventId !== event.id && event.status !== 'watching') { event.status = 'watching'; this.touch(event); }
          return { status: 'exists', detection: old };
        }
        const detection = { id: `detection-${randomUUID()}`, eventId: event.id, at: new Date(input.at).toISOString() };
        state.detections = [...state.detections.filter(d => d.eventId !== event.id), detection];
        configureEventWindow(state, event, input, this.clock());
        if (state.active?.eventId !== event.id) event.status = 'watching';
        this.touch(event); return { status: 'registered', detection };
      });
    });
    register('friends_decide', 'Record the current event disposition and a short factual basis, not private reasoning. habitRefs may be empty when no applicable habit exists. For subscriptions, use watching after each delivery. To complete one, set endSubscription only when its ongoing scope has ended. This does not publish a result or bypass tool permissions.', decisionSchema, async (input, turnId) => {
      const state = await this.store.read();
      if (state.active?.turnId !== turnId) throw Error('FRIENDS_ACTIVE_EXECUTION_REQUIRED');
      const event = this.event(state, state.active.eventId);
      if (input.disposition === 'watching' && !event.recurrence && !event.trigger && !state.detections.some(d => d.eventId === event.id)) throw Error('FRIENDS_WATCH_REQUIRES_DETECTION');
      if (input.disposition === 'completed' && event.subscription && !event.recurrence && !event.trigger && !input.endSubscription)
        throw Error('Subscription remains active. Schedule its next check and decide watching, or set endSubscription when the topic itself has ended.');
      const { endSubscription: _ended, ...decision } = input;
      const disposition = event.subscription && (event.recurrence || event.trigger) && input.disposition === 'completed' && !input.endSubscription ? 'watching' : input.disposition;
      this.stagedDecision = { ...decision, disposition }; return { status: 'recorded', delivery: 'awaiting_runtime_completion' };
    });
  }
  async disconnect() {
    this.configurationRevision++;
    this.configured = false; this.scheduler.cancel(this.wake); this.controller?.abort();
    for (const watcher of this.lifetimes.values()) watcher.abort();
    this.lifetimes.clear();
    for (const probe of this.probes.values()) probe.controller.abort();
    for (const owner of this.eventWork.values()) owner.abort();
    this.eventWork.clear();
    await this.execution;
    await Promise.all([...this.probes.values()].map(probe => probe.done));
  }
  async close() { this.closed = true; await this.disconnect(); }
}
