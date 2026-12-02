import type { ToolAdmissionContext } from './toolRegistry.js';
import { withToolFailureFacts } from './toolFailureFacts.js';

export const localCommandExecutionChannel = 'runtime:local-command';

type DesktopControlContext = Pick<ToolAdmissionContext, 'sessionId' | 'turnId' | 'turn'>;

function controlScope({ turnId, turn }: DesktopControlContext): string {
  const taskId = turn?.request.metadata?.subagentTaskId;
  return typeof taskId === 'string' && taskId ? `task:${taskId}` : `turn:${turnId}`;
}

export class DesktopControl {
  readonly #activeTurns = new Set<string>();
  readonly #stoppedScopes = new Map<string, Set<string>>();

  begin({ sessionId, turnId }: DesktopControlContext): void {
    this.#activeTurns.add(JSON.stringify([sessionId, turnId]));
  }

  finish(context: DesktopControlContext, stopped: boolean): void {
    const { sessionId, turnId } = context;
    if (stopped) {
      const scopes = this.#stoppedScopes.get(sessionId) ?? new Set<string>();
      scopes.add(controlScope(context));
      this.#stoppedScopes.set(sessionId, scopes);
    }
    this.#activeTurns.delete(JSON.stringify([sessionId, turnId]));
  }

  assertLocalCommandAllowed(context: DesktopControlContext): void {
    const stopped = this.#stoppedScopes.get(context.sessionId)?.has(controlScope(context));
    if (!stopped && !this.#activeTurns.has(JSON.stringify([context.sessionId, context.turnId]))) return;
    // Arbitrary code can reach the interactive desktop, including through an
    // existing shell. Command text is not a reliable way to distinguish it.
    throw withToolFailureFacts(Object.assign(new Error(stopped
      ? 'Desktop control stopped for this task. Do not continue through a local terminal. Report the blocker to the user.'
      : 'This turn holds desktop control. Use Computer Use for desktop input and release control before running a local command.'),
    { code: stopped ? 'desktop_control_stopped' : 'desktop_control_active' }),
    { dispatch: 'not_started', effects: 'none', result: 'known', recovery: 'do_not_retry' });
  }

  endTurn(sessionId: string, turnId: string): void {
    this.#activeTurns.delete(JSON.stringify([sessionId, turnId]));
    const scopes = this.#stoppedScopes.get(sessionId);
    scopes?.delete(`turn:${turnId}`);
    if (!scopes?.size) this.#stoppedScopes.delete(sessionId);
  }

  forgetSession(sessionId: string): void {
    this.#stoppedScopes.delete(sessionId);
  }
}
