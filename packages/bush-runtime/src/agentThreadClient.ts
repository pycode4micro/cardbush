import { subagentExecutionQueued, type RuntimeSessionTurnRequest, type SubagentTask, type ToolDefinition } from '@cardbush/bush-protocol';

/** The only model content exported to a service is a completed child's final response. */
export function threadOutcome(task: SubagentTask) {
  return {
    status: subagentExecutionQueued(task) ? 'queued' as const : task.status,
    ...(task.status === 'completed' ? { output: task.finalResponse } : {}),
  };
}

type RoleEndpoint = {
  command(kind: string, payload: unknown, signal?: AbortSignal): Promise<unknown>;
  prepareParent?(parent: RuntimeSessionTurnRequest, signal: AbortSignal): Promise<RuntimeSessionTurnRequest>;
};

export class RoleTurnError extends Error {
  constructor(readonly code: 'role_task_ambiguous' | 'role_task_unavailable') { super(code); }
}

/** An isolated role has its own owner, never the personal Assistant's tools, transcript or grants.
 * The host retains authentication and delivery. Runtime commands own all session and task state. */
export async function runIsolatedRoleTurn(runtime: RoleEndpoint, input: {
  owner: string; turnId: string; previousTurnId?: string; recovering: boolean;
  parent: RuntimeSessionTurnRequest; role: { name: string; instructions: string }; text: string;
  revoked(): boolean;
}, signal: AbortSignal) {
  const { owner, turnId, previousTurnId, role, text } = input;
  const lookup = async (turn: string) => {
    const tasks = await runtime.command('runtime.list_subagent_tasks', { parentSessionId: owner, parentTurnId: turn }) as SubagentTask[];
    if (tasks.length > 1) throw new RoleTurnError('role_task_ambiguous');
    const task = tasks[0];
    if (task && (task.parentSessionId !== owner || task.parentTurnId !== turn)) throw new RoleTurnError('role_task_unavailable');
    return task;
  };
  let task = await lookup(turnId);
  if (!task) {
    if (input.recovering) return { status: 'interrupted' as const, code: 'submission_unknown' };
    const previous = previousTurnId ? await lookup(previousTurnId) : undefined;
    if (previousTurnId && previous?.status !== 'completed')
      return { status: 'interrupted' as const, code: 'role_continuation_unavailable' };
    signal.throwIfAborted();
    if (!await runtime.command('runtime.get_session', { sessionId: owner }))
      await runtime.command('runtime.create_session', { sessionId: owner, metadata: { hidden: true } });
    const base = { ...input.parent, sessionId: owner, turnId, requestId: turnId };
    const parent = await runtime.prepareParent?.(base, signal) ?? base;
    signal.throwIfAborted();
    await runtime.command('runtime.realtime_agent_tool', { sessionId: owner, callId: turnId, action: 'subagent', parent,
      nativeArguments: previous ? { task_id: previous.taskId, prompt: text } : {
        mode: 'clean', name: role.name, system_prompt: role.instructions, allowed_tools: [], settings: { allowed_skills: [] }, prompt: text,
      } });
    task = await lookup(turnId);
    if (!task || previous && task.childSessionId !== previous.childSessionId) throw new RoleTurnError('role_task_unavailable');
  }
  while (task.status === 'running') {
    // Revocation can race dispatch. Stop only the exact owned turn, even if the original wait was cancelled.
    if (signal.aborted && input.revoked()) {
      const catalog = await runtime.command('runtime.get_tool_catalog', {}) as ToolDefinition[];
      await runtime.command('runtime.realtime_agent_tool', {
        sessionId: owner, callId: turnId + '-stop', action: 'tasks',
        parent: { ...input.parent, sessionId: owner, turnId, requestId: turnId, tools: catalog.filter(tool => tool.name === 'tasks') },
        nativeArguments: { action: 'stop', task_ids: [task.taskId] },
      });
    }
    signal.throwIfAborted();
    let current: SubagentTask | null;
    try {
      current = await runtime.command('runtime.get_subagent_task', {
        parentSessionId: owner, taskId: task.taskId, waitMs: 15_000,
      }, signal) as SubagentTask | null;
    } catch (error) {
      if (signal.aborted) continue;
      throw error;
    }
    if (!current || current.taskId !== task.taskId || current.childSessionId !== task.childSessionId ||
        current.childTurnId !== task.childTurnId || current.parentSessionId !== owner ||
        current.parentTurnId !== turnId) throw new RoleTurnError('role_task_unavailable');
    task = current;
  }
  return threadOutcome(task);
}
