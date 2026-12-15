import { useLayoutEffect, useRef } from 'react';
import type { ChatToolExecution } from '../../types';
import { selectToolActivityExecution } from './toolExecutionState';

export function useToolActivity(executions: ChatToolExecution[], running: boolean) {
  // The disclosure is keyed per session and segment. Keep a parallel action
  // stable while in flight, then show the newest call even if an older one
  // finished last. Replaying history must give the same title.
  const selected = useRef<string | undefined>(undefined);
  const execution = running ? selectToolActivityExecution(executions, selected.current) : executions.at(-1);
  useLayoutEffect(() => { selected.current = execution?.id; }, [execution?.id]);
  return execution;
}
