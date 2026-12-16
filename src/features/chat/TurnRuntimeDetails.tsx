import { uiText } from '../../i18n';
import { CheckCircle2, Clock3, ListChecks, LoaderCircle } from 'lucide-react';
import type { AppLanguage, TaskPlanSnapshot } from '../../types';
import { taskPlanWaitingLabel } from '../taskPlanWaiting';

type TurnRuntimeProps = {
  language: AppLanguage; stopping?: boolean;
};
export function TurnRuntimeDetails({ language, stopping }: TurnRuntimeProps) {
  if (!stopping) return null;
  return <div className="turn-runtime-details" aria-label={uiText(language)('turnRuntimeDetails.turnProgress')}>
    <p role="status">{uiText(language)('turnRuntimeDetails.stoppingAndSavingThisTurn')}</p>
  </div>;
}

/** Shared plan view for the summary and archived runtime details. */
export function RuntimeTaskPlan({ plan, language, running = false }: {
  plan: TaskPlanSnapshot; language: AppLanguage; running?: boolean;
}) {
  return <section className="runtime-plan-detail">
        <div className="runtime-detail-heading">
          <ListChecks size={14} />
          <strong>{uiText(language)('turnRuntimeDetails.plan')}</strong>
          <span>{plan.nodes.filter(node => node.status === 'completed').length}/{plan.nodes.length}</span>
        </div>
        {plan.explanation && <p>{plan.explanation}</p>}
        <ol>
          {plan.nodes.map((node, index) => (
            <li className={node.status} key={`${index}:${node.step}`}>
              {node.status === 'completed' ? (
                <CheckCircle2 size={13} />
              ) : node.status === 'in_progress' && running ? (
                <LoaderCircle size={13} className="runtime-plan-spinner" />
              ) : (
                <Clock3 size={13} />
              )}
              <span>{node.step}{node.status === 'waiting' && <small> — {taskPlanWaitingLabel(node.waitingKind, language)}{uiText(language)('turnRuntimeDetails.message')}{node.waitingFor}</small>}</span>
            </li>
          ))}
        </ol>
      </section>;
}
