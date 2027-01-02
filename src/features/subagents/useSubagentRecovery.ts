import { useLayoutEffect, useRef, useState } from 'react';
import { uiText } from '../../i18n';
import type { AppLanguage, ChatMessage, SubagentTaskSnapshot } from '../../types';
import { resumeThread, type RecoveryParent } from '../chat/TaskRecoveryActions';
import { failedTurnRetry, isTurnGuidanceMessage } from '../chatMessages/transcript/messageFacts';

function sameThread(a: SubagentTaskSnapshot, b: SubagentTaskSnapshot) {
  return a.parentSessionId === b.parentSessionId && a.childSessionId === b.childSessionId &&
    a.remote?.connectionId === b.remote?.connectionId;
}

function currentTask(target: SubagentTaskSnapshot, tasks: SubagentTaskSnapshot[]) {
  const thread = tasks.filter(item => sameThread(target, item));
  const current = thread.find(item => item.taskId === target.taskId);
  return current?.origin === 'subagent' && current.terminal && current.status === target.status &&
    current.childTurnId === target.childTurnId && !thread.some(item => item.taskId !== current.taskId &&
      (!item.terminal || item.raw.resumedFromTaskId === current.taskId || (item.createdAt ?? '') > (current.createdAt ?? '')));
}

export function useSubagentRecovery({ task, parentSessionId, observedTasks, messages, latestReply, parent, busy,
  language, readTasks, setError }: {
  task: SubagentTaskSnapshot; parentSessionId: string; observedTasks: SubagentTaskSnapshot[];
  messages: ChatMessage[]; latestReply?: ChatMessage; parent?: RecoveryParent; busy: boolean;
  language: AppLanguage; readTasks: () => Promise<SubagentTaskSnapshot[]>; setError: (error: string) => void;
}) {
  // An open inspector can still reference the first task after a follow-up in the same child.
  const target = observedTasks.find(item => sameThread(task, item) && item.childTurnId === latestReply?.turnId) ?? task;
  const { taskId, childSessionId, childTurnId } = target;
  const eligible = parent && !busy && parentSessionId === target.parentSessionId && target.origin === 'subagent' &&
    taskId && childSessionId && childTurnId && target.terminal && ['completed', 'failed', 'stopped'].includes(target.status);
  const key = eligible && !parent.busy ? JSON.stringify([parentSessionId, target.remote?.connectionId, childSessionId, taskId, childTurnId]) : '';
  const [pending, setPending] = useState(false);
  const submission = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    setPending(false);
    return () => { submission.current = undefined; };
  }, [key]);

  // Both entry points share admission, including the interval before the parent reports busy.
  const guarded: RecoveryParent | undefined = eligible ? {
    ...parent,
    busy: parent.busy || pending,
    resume: async prompt => {
      if (!key || submission.current) return false;
      const token = submission.current = Symbol();
      setPending(true);
      setError('');
      let accepted = false;
      try {
        const tasks = await readTasks();
        if (submission.current !== token) return false;
        if (currentTask(target, tasks)) accepted = await parent.resume(prompt);
        if (!accepted && submission.current === token) setError(uiText(language)('conversation.retryUnavailable'));
        return accepted;
      } catch (error) {
        if (submission.current === token) setError(String(error));
        return false;
      } finally {
        if (!accepted && submission.current === token) {
          submission.current = undefined;
          setPending(false);
        }
      }
    },
  } : undefined;
  const actions = guarded && taskId ? { id: taskId, parent: guarded } : undefined;
  const retry = latestReply && failedTurnRetry(latestReply, messages);
  // Only a direct, editable user turn may use the ordinary regeneration path.
  const direct = retry && retry.turnId !== childTurnId && retry.original?.metadata?.subagent_author === 'user' &&
    !messages.some(item => item.turnId === retry.turnId && isTurnGuidanceMessage(item));
  const failedTurnRecovery = direct ? undefined : actions && !actions.parent.busy && target.status === 'failed' &&
    retry && retry.turnId === childTurnId && latestReply?.conversationId === childSessionId
    ? { turnId: retry.turnId, resume: async () => { await resumeThread(actions.parent, actions.id, language); } }
    : null;
  return { actions, failedTurnRecovery };
}
