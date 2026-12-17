import { z } from 'zod';
import { teamSubmissionSchema, childExecutionFactsSchema, type TeamSubmission, type ChildExecutionFacts, type ModelRequest, type SessionSnapshot } from '@cardbush/bush-protocol';
import type { ToolRegistry } from './toolRegistry.js';
import { renderPromptTemplate } from '@cardbush/platform/prompts';
import { builtinEntryPoints } from './mcpToolDiscovery.js';
import { boundModelTools } from './toolPresentation.js';

const protocol = 'bush.team_submission.v1';
const pendingProtocol = 'bush.team_delivery_pending.v1';
type Turn = SessionSnapshot['turns'][number];

// Project the eligible rules once. Recheck live scope and receipts only at submission.
function deliveryChecks(registry: ToolRegistry, request: ModelRequest, submission?: TeamSubmission) {
  if (!request.metadata.teamRunId || request.metadata.agentRole !== 'child') return;
  const bound = boundModelTools(request);
  const hints = builtinEntryPoints(registry, request, bound === request.tools ? undefined : bound);
  if (!hints) return;
  const checks = Object.entries(hints).filter(([name]) => {
    const pending = registry.resolve(name)?.deferredUsage?.needsDeliveryCheck;
    if (!pending) return false;
    if (!submission) return true;
    if (submission.checks.some(item => item.criterion === name && item.result === 'not_checked' && item.evidence.trim())) return false;
    return pending(request);
  });
  return checks.length ? { tools: Object.fromEntries(checks), guidance: renderPromptTemplate('team-delivery-checks') } : undefined;
}

export function registerTeamSubmission(registry: ToolRegistry) {
  if (registry.resolve('team_submit')) return;
  registry.register<TeamSubmission>({
    definition: { name: 'team_submit',
      description: 'Explicitly declare your own child assignment submitted or blocked. Only your current attempt is affected. Include artifact references and your own checks if useful. This records your judgment; the host does not inspect files, infer quality or verify the claims. A reviewer is another Agent node with its own assignment and submission. Ending a reply alone does not submit a Team node.',
      inputSchema: structuredClone(z.toJSONSchema(teamSubmissionSchema, { io: 'input' })) },
    projectModelDefinition: (definition, scope, request) => {
      const checks = scope.canRecall && request && deliveryChecks(registry, request);
      if (!checks) return definition;
      return { ...definition, description: [definition.description, checks.guidance,
        ...Object.entries(checks.tools).map(([name, when]) => name + ' — ' + when)].join('\n') };
    },
    manifest: { effect_kind: 'read_only', operation: 'agent.team.submit', risk: 'low', owner: 'runtime', dispatch_scope: 'turn', mutating: false },
    visibleToChild: true, parallelSafe: false, deliveryBoundary: true,
    decodeInput: value => teamSubmissionSchema.parse(value),
    execute: context => {
      if (context.turn?.request.metadata.agentRole !== 'child') throw Object.assign(Error('Only a child Agent can submit its own assignment.'), { code: 'team_submission_scope' });
      context.signal?.throwIfAborted();
      if (context.input.status === 'submitted') {
        const checks = deliveryChecks(registry, context.turn.request, context.input);
        if (checks) return { protocol: pendingProtocol, sessionId: context.sessionId, turnId: context.turnId,
          status: 'pending', message: 'Delivery is pending. Resolve or explicitly skip the checks below, then call team_submit again.', ...checks };
      }
      return { protocol, sessionId: context.sessionId, turnId: context.turnId, submission: context.input };
    },
  });
}

/** Only successful native receipts from this exact child turn are declarations.
 * Prose, remembered history and other tools cannot impersonate a submission. */
export function childSubmission(turn: { turnId: string; messages: Array<Pick<Turn['messages'][number], 'message'>> } | undefined, sessionId: string): TeamSubmission | undefined {
  if (!turn) return undefined;
  const calls = new Set<string>();
  let submission: TeamSubmission | undefined;
  for (const { message } of turn.messages) {
    if (message.role === 'assistant') for (const call of message.toolCalls ?? []) {
      let target = call.name;
      try { if (target === 'call_tool') target = JSON.parse(call.argumentsText).name; } catch { continue; }
      if (target === 'team_submit') calls.add(call.id);
    }
    if (message.role !== 'tool' || !calls.delete(message.toolCallId)) continue;
    try {
      const value = JSON.parse(message.content);
      if (value.sessionId !== sessionId || value.turnId !== turn.turnId) continue;
      if (value.protocol === pendingProtocol) submission = undefined;
      if (value.protocol === protocol) submission = teamSubmissionSchema.parse(value.submission);
    } catch { /* A failed or malformed invocation is not a declaration. */ }
  }
  return submission;
}

/** Execution facts only: no prompts, credentials, tool arguments or private reasoning. */
export function childExecutionFacts(turn: Turn | undefined): ChildExecutionFacts | undefined {
  if (!turn) return undefined;
  const facts = childExecutionFactsSchema.safeParse({ turnId: turn.turnId, status: turn.status, reason: turn.reason,
    ...(turn.childReceipt ? { receipt: turn.childReceipt } : {}),
    startedAt: turn.createdAt, completedAt: turn.completedAt,
    toolCalls: turn.messages.reduce((count, { message }) => count + (message.role === 'assistant' ? message.toolCalls?.length ?? 0 : 0), 0),
    toolReceipts: turn.messages.filter(({ message }) => message.role === 'tool').length,
    ...(turn.usage?.lastRequestInputTokens !== undefined ? { inputTokens: turn.usage.lastRequestInputTokens } : {}),
    ...(turn.usage?.lastRequestOutputTokens !== undefined ? { outputTokens: turn.usage.lastRequestOutputTokens } : {}) });
  return facts.success ? facts.data : undefined;
}
