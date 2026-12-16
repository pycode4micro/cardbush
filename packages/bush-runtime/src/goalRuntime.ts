import { randomUUID } from 'node:crypto';
import { PERSONAL_ASSISTANT_SESSION, isGoalTool, type GoalState, type ModelRequest, type RuntimeSessionTurnRequest } from '@cardbush/bush-protocol';
import { resolveUiLanguage, uiText } from '@cardbush/platform/i18n';
import type { CoordinationStore } from './coordinationStore.js';
import type { ModelRoundUsage } from './modelRound.js';
import type { ToolAdmissionContext } from './toolRegistry.js';

export interface GoalPolicy {
  autonomousTokenBudget: number;
  consecutiveFailures: number;
  consecutiveIdleTurns: number;
  consecutiveControlRounds: number;
  consecutiveUnmeteredRequests: number;
  providerRetryLimit: number;
}

const defaults: GoalPolicy = {
  autonomousTokenBudget: 100_000, consecutiveFailures: 3, consecutiveIdleTurns: 3,
  consecutiveControlRounds: 3, consecutiveUnmeteredRequests: 3, providerRetryLimit: 3,
};
const stopMessages = {
  budget_exhausted: 'goalRuntime.budget', usage_missing: 'goalRuntime.usage',
  no_progress: 'goalRuntime.progress', execution_failed: 'goalRuntime.execution',
  turn_failed: 'goalRuntime.failure', interrupted: 'goalRuntime.interrupted',
} as const;
type StopCode = keyof typeof stopMessages;
type Account = { sessionId: string; goalId: string };
type Receipt = { id: string; usage: ModelRoundUsage };
type Identity = { sessionId: string; turnId: string };
const key = (id: Identity) => JSON.stringify([id.sessionId, id.turnId]);
function staleContinuation(): never {
  throw Object.assign(new Error('Goal continuation is stale.'), { code: 'stale_goal_continuation' });
}

function stopped(code: StopCode, language: unknown) {
  return { status: code === 'interrupted' ? 'cancelled' as const : 'blocked' as const,
    stopCode: code, statusReason: uiText(resolveUiLanguage(language))(stopMessages[code]) };
}

function recordUsage(store: CoordinationStore, policy: GoalPolicy, goal: GoalState, receipt: Receipt, language?: unknown) {
  const { inputTokens, outputTokens, cachedInputTokens } = receipt.usage;
  const delta = Math.max(0, (inputTokens ?? 0) - (cachedInputTokens ?? 0)) + (outputTokens ?? 0);
  const consumedTokens = goal.consumedTokens + delta;
  const missing = inputTokens === undefined || outputTokens === undefined || delta === 0;
  const unmeteredRequests = missing ? (goal.unmeteredRequests ?? 0) + 1 : 0;
  const stop = goal.status !== 'active' || !goal.tokenBudget ? undefined :
    consumedTokens >= goal.tokenBudget ? stopped('budget_exhausted', language) :
    unmeteredRequests >= policy.consecutiveUnmeteredRequests ? stopped('usage_missing', language) : undefined;
  store.recordGoal(goal, { consumedTokens, unmeteredRequests, ...stop }, receipt.id);
}

export function canManageGoals(request: ModelRequest) {
  const m = request.metadata;
  return m.goalManagement === true && request.sessionId !== PERSONAL_ASSISTANT_SESSION &&
    m.agentRole !== 'child' && !m.personalAssistant && !m.automationRunId && !m.shadowMode &&
    !m.pluginHookEvaluation && !m.peerMessageWake && !m.pluginBackground && m.runtimeTask !== 'internal' &&
    !m.remoteDelegation && !m.botSourceRef && m.toolExecutionPolicy !== 'web_restricted' && m.toolExecutionPolicy !== 'none';
}

/** One instance per host. Live bindings are admission facts, never model-supplied arguments. */
export class GoalRuntime {
  readonly policy: GoalPolicy;
  readonly #turns = new Map<string, GoalTurn>();

  constructor(private readonly store: CoordinationStore, policy: Partial<GoalPolicy> = {}) {
    this.policy = { ...defaults, ...policy };
    for (const [name, value] of Object.entries(this.policy))
      if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid goal policy: ${name}`);
  }

  begin(request: ModelRequest, admission: RuntimeSessionTurnRequest['inputMessages'] | 'recovery') {
    const resumed = admission === 'recovery';
    const m = request.metadata;
    const saved = resumed ? m.goalAccount as Account | undefined : undefined;
    delete m.goalAccount;
    const child = m.agentRole === 'child';
    if (child) delete m.goalContinuation;
    else if (!resumed) {
      const wake = admission.some(({ message }) => message.role === 'user' && message.name === 'goal_continuation');
      if ((m.goalContinuation && (!wake || !canManageGoals(request))) ||
          (wake && m.goalManagement && !m.goalContinuation)) staleContinuation();
    }
    const inherited = child && typeof m.parentSessionId === 'string' && typeof m.parentTurnId === 'string'
      ? this.#turns.get(key({ sessionId: m.parentSessionId, turnId: m.parentTurnId }))?.account : undefined;
    if (!canManageGoals(request) && !(child && (inherited || saved))) return;
    const turn = new GoalTurn(this.store, this.policy, request, child, inherited ?? saved, resumed);
    this.#turns.set(key(request), turn);
    return turn;
  }

  end(id: Identity) { this.#turns.delete(key(id)); }

  owner(context: ToolAdmissionContext) {
    const turn = this.#turns.get(key(context));
    if (!turn || turn.child || !context.turn || !canManageGoals(context.turn.request))
      throw new Error('Only the main conversation can manage a Goal.');
    return turn;
  }

  remoteUsage(parent: Identity, taskId: string, usage: ModelRoundUsage) {
    const turn = this.#turns.get(key(parent));
    const receipt = { id: `remote:${taskId}`, usage };
    if (turn) {
      if (turn.account) turn.charge(receipt);
      return;
    }
    const goal = this.store.goalForTurn(parent.sessionId, parent.turnId);
    if (goal) recordUsage(this.store, this.policy, goal, receipt);
  }
}

/** Persistent goal state is shared with the UI. Counters local to a live tool loop stay here. */
export class GoalTurn {
  account?: Account;
  private readonly automatic: boolean;
  private readonly initialGoalId?: string;
  private lastReceipt?: Receipt;
  private failures = 0;
  private controls = 0;
  private progressed = false;
  private finalSignalSent = false;

  constructor(private readonly store: CoordinationStore, private readonly policy: GoalPolicy,
    private readonly request: ModelRequest, readonly child: boolean, account?: Account, resumed = false) {
    const { sessionId, turnId, metadata } = request;
    const continuation = metadata.goalContinuation as { goalId: string; afterTurnId: string } | undefined;
    this.automatic = !child && !!continuation;
    if (child) {
      this.bind(account!);
      return;
    }
    const current = store.getGoal(sessionId);
    this.initialGoalId = current?.goalId;
    if (resumed) {
      if (account || current?.ownerTurnId === turnId) this.bind(account ?? { sessionId, goalId: current!.goalId });
      return;
    }
    if (continuation && (current?.status !== 'active' || !continuation.afterTurnId ||
        current.goalId !== continuation.goalId || current.continuationTurnId !== continuation.afterTurnId))
      staleContinuation();
    if (current?.status === 'active') {
      store.recordGoal(current, { ownerTurnId: turnId, continuationTurnId: undefined,
        idleTurns: continuation ? current.idleTurns : 0 });
      this.bind({ sessionId, goalId: current.goalId });
    }
  }

  private bind(account: Account) {
    this.account = account;
    this.request.metadata.goalAccount = account;
  }

  private current() {
    if (!this.account) return;
    const goal = this.store.getGoal(this.account.sessionId);
    return goal?.goalId === this.account.goalId && (this.child || goal.ownerTurnId === this.request.turnId) ? goal : undefined;
  }

  create(objective: string) {
    const { sessionId, turnId } = this.request;
    const previous = this.store.getGoal(sessionId);
    if (this.account || previous?.goalId !== this.initialGoalId || previous?.status === 'active')
      throw new Error('This turn cannot replace an existing Goal. Use get_goal.');
    if (!this.request.tools.some(t => t.name === 'update_goal')) throw new Error('Goal updates are unavailable.');
    const goal = this.store.createGoal({ sessionId, goalId: `goal_${randomUUID()}`, objective,
      tokenBudget: this.policy.autonomousTokenBudget }, turnId);
    this.bind({ sessionId, goalId: goal.goalId });
    // Include the request which created the goal, never older conversation history.
    if (this.lastReceipt) this.charge(this.lastReceipt);
    return this.current()!;
  }

  update(status: 'active' | 'complete' | 'blocked', statusReason: string) {
    const goal = this.current();
    if (!goal || goal.status !== 'active') throw new Error('This turn has no active Goal to update.');
    return this.store.recordGoal(goal, { status, statusReason });
  }

  get active() { return this.current()?.status === 'active'; }

  get halt() {
    if (!this.account) return;
    const goal = this.current();
    if (!goal || goal.status === 'cancelled' || (this.child && goal.status !== 'active')) return 'interrupted';
    // A semantic completion/block still permits the model's final user-facing reply.
    return goal.stopCode;
  }

  /** A closed goal may still use the normal final-display signal, once, by itself. */
  admitTools(calls: readonly { name: string }[]) {
    if (!this.account || this.active) return true;
    if (this.finalSignalSent || calls.length !== 1 || calls[0]?.name !== 'summary_for_user') return false;
    this.finalSignalSent = true;
    return true;
  }

  attempts(configured: number | null) {
    return this.account && configured === null ? this.policy.providerRetryLimit : configured;
  }

  private stop(code: StopCode) {
    return stopped(code, this.request.metadata.uiLanguage);
  }

  charge(receipt: Receipt) {
    if (!this.account) { this.lastReceipt = receipt; return; }
    const goal = this.current();
    if (goal) recordUsage(this.store, this.policy, goal, receipt, this.request.metadata.uiLanguage);
  }

  tools(successful: readonly string[]) {
    // Child work is metered against the parent, but its local failures are for the parent to handle.
    if (this.child) return;
    const goal = this.current();
    if (!goal || goal.status !== 'active') return;
    const work = successful.some(name => !isGoalTool(name) && name !== 'summary_for_user' && name !== 'checkpoint_context');
    this.progressed ||= work;
    this.failures = successful.length ? 0 : this.failures + 1;
    this.controls = successful.length && !work && !successful.includes('create_goal') ? this.controls + 1 : 0;
    if (this.failures >= this.policy.consecutiveFailures)
      this.store.recordGoal(goal, this.stop('execution_failed'));
    else if (this.controls >= this.policy.consecutiveControlRounds)
      this.store.recordGoal(goal, this.stop('no_progress'));
  }

  finish(payload: { status: string; reason: string }) {
    if (this.child) return;
    const goal = this.current();
    if (!goal || goal.status !== 'active') return;
    if (payload.status !== 'completed') {
      this.store.recordGoal(goal, this.stop(payload.status === 'stopped' ? 'interrupted' : 'turn_failed'));
      return;
    }
    if (payload.reason === 'task_plan_waiting') return;
    const idleTurns = this.automatic && !this.progressed ? (goal.idleTurns ?? 0) + 1 : 0;
    this.store.recordGoal(goal, idleTurns >= this.policy.consecutiveIdleTurns ? this.stop('no_progress')
      : { idleTurns, continuationTurnId: this.request.turnId });
  }
}
