import { useId, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { nestedToolParentId } from '../../backend/historyToolAssociation';
import { uiText } from '../../i18n';
import type { AppLanguage, ChatToolExecution } from '../../types';
import { preserveScrollPositionForToggle } from '../preserveScrollPosition';
import { activeToolStatusLabel, selectToolActivityExecution, toolActionTitle, toolTerminalOutcome } from './toolExecutionState';
import { ToolLogo } from './ToolLogo';

type Branch = { root: ChatToolExecution; steps: ChatToolExecution[] };

// Scope is one transcript segment at one insertion point. An unpaired step
// stays visible in its own right, including partial or legacy transcripts.
export function executionBranches(executions: ChatToolExecution[]): Branch[] {
  const scripts = new Map<string, Branch>();
  for (const root of executions) {
    if (root.name === 'run_tools') scripts.set(root.id, { root, steps: [] });
  }
  const branches: Branch[] = [];
  for (const execution of executions) {
    const parentId = execution.metadata?.explicitToolCall || execution.name === 'run_tools'
      ? undefined : nestedToolParentId(execution.id);
    const parent = parentId ? scripts.get(parentId) : undefined;
    if (parent && parent.root.turnId === execution.turnId &&
      (!parent.root.assistantMessageId || !execution.assistantMessageId ||
        parent.root.assistantMessageId === execution.assistantMessageId)) {
      parent.steps.push(execution);
    } else {
      branches.push(scripts.get(execution.id) ?? { root: execution, steps: [] });
    }
  }
  return branches;
}

export function executionFailed(step: ChatToolExecution) {
  return step.state === 'failed' || toolTerminalOutcome(step) === 'failed';
}

export function batchStepsLabel({ root, steps }: Branch, language: AppLanguage) {
  return uiText(language)(executionFailed(root) || steps.some(executionFailed)
    ? 'toolExecutionBlock.batchStepsWithFailure' : 'toolExecutionBlock.batchSteps', { count: steps.length });
}

export type ToolRowKind = 'direct' | 'step' | 'dispatch';
type TreeProps = {
  language: AppLanguage;
  active: boolean;
  selectedExecutionId: string | null;
  renderRow: (execution: ChatToolExecution, kind: ToolRowKind) => ReactNode;
};

function BatchRows({ branch: { root, steps }, renderRow }: Pick<TreeProps, 'renderRow'> & { branch: Branch }) {
  return <ul className="tool-call-tree tool-batch-steps">
    {steps.slice().reverse().map(step => <li key={step.id}>{renderRow(step, 'step')}</li>)}
    <li key={root.id} className="tool-batch-dispatch">{renderRow(root, 'dispatch')}</li>
  </ul>;
}

function BatchBranch({ branch, language, active, renderRow, selectedExecutionId, initiallyOpen }: TreeProps & {
  branch: Branch; initiallyOpen: boolean;
}) {
  const [open, setOpen] = useState(() => initiallyOpen || branch.root.id === selectedExecutionId ||
    branch.steps.some(step => step.id === selectedExecutionId));
  const id = useId();
  const current = selectToolActivityExecution(branch.steps);
  const status = active && current && activeToolStatusLabel(current, language);
  return <>
    <button type="button" className="tool-execution-row tool-batch-toggle" data-branch-id={branch.root.id}
      aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={event => preserveScrollPositionForToggle(event.currentTarget, () => setOpen(value => !value))}>
      <ToolLogo name={branch.root.name} size={14} />
      <span className="tool-execution-caption">
        <span className="tool-execution-row-label">{toolActionTitle(branch.root, language)}</span>
        <span className="tool-batch-count">{batchStepsLabel(branch, language)}</span>
        {status && <span className="tool-execution-row-status">{status}</span>}
      </span>
      <ChevronDown size={13} className={open ? 'expanded' : ''} />
    </button>
    {open && <div id={id}><BatchRows branch={branch} renderRow={renderRow} /></div>}
  </>;
}

export function ToolExecutionTree({ branches, ...props }: TreeProps & { branches: Branch[] }) {
  // When the batch is the entire group, the existing activity button IS its
  // disclosure. Don't repeat the same title or require a second click.
  const [first] = branches;
  // A sole batch is already open. Preserve that disclosure when a later
  // tool-only round adds a sibling and gives this batch its own toggle.
  const [initialBatch] = useState(() =>
    branches.length === 1 && first?.root.name === 'run_tools' ? first.root.id : undefined);
  if (branches.length === 1 && first?.root.name === 'run_tools') {
    return <BatchRows branch={first} renderRow={props.renderRow} />;
  }
  return <ul className="tool-call-tree">
    {branches.slice().reverse().map(branch => <li key={branch.root.id}>
      {branch.steps.length
        ? <BatchBranch branch={branch} initiallyOpen={branch.root.id === initialBatch} {...props} />
        : props.renderRow(branch.root, 'direct')}
    </li>)}
  </ul>;
}
