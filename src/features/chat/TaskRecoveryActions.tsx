import { useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import type { TaskRecoveryMode } from '@cardbush/bush-protocol';
import { HoverPreview, useHoverPreview } from '../../components/HoverPreview';
import { uiText } from '../../i18n';
import './taskRecovery.css';

type Target = { id: string; kind: 'team' | 'thread'; language: string };
export type RecoveryParent = {
  busy: boolean;
  resume: (prompt: string) => Promise<boolean>;
  draft: (prompt: string) => void;
};

export function resumeThread(parent: RecoveryParent, id: string, language: string) {
  return parent.resume(uiText(language)('taskRecovery.threadResume', { id }));
}

const freshModes = [
  { mode: 'rebase', label: 'taskRecovery.rebase', hint: 'taskRecovery.rebaseHint',
    team: 'taskRecovery.teamRebase', thread: 'taskRecovery.threadRebase' },
  { mode: 'restart', label: 'taskRecovery.restart', hint: 'taskRecovery.restartHint',
    team: 'taskRecovery.teamRestart', thread: 'taskRecovery.threadRestart' },
] as const satisfies readonly { mode: Exclude<TaskRecoveryMode, 'resume'>; label: string; hint: string; team: string; thread: string }[];

export function FreshRecoveryOptions({ id, kind, language, disabled, draft }: Target & {
  disabled: boolean; draft: RecoveryParent['draft'];
}) {
  const t = uiText(language);
  return <div className="task-recovery-options">
    {freshModes.map(option => <button key={option.mode} type="button" disabled={disabled}
      onClick={() => draft(t(option[kind], { id }))}>
      <span>{t(option.label)}</span><small>{t(option.hint)}</small>
    </button>)}
  </div>;
}

export function TaskRecoveryActions({ id, kind, language, parent, canResume = true }: Target & {
  parent: RecoveryParent; canResume?: boolean;
}) {
  const t = uiText(language);
  const [pending, setPending] = useState(false);
  const disabled = parent.busy || pending;
  const preview = useHoverPreview(disabled);
  const more = t('taskRecovery.more');
  const resume = async () => {
    setPending(true);
    try {
      if (kind === 'team') await parent.resume(t('teamGraphWorkspace.resumeRunRetainingCompletedSteps', { value1: id }));
      else await resumeThread(parent, id, language);
    } finally { setPending(false); }
  };
  return <div className="task-recovery-actions">
    {canResume && <button type="button" disabled={disabled} onClick={() => void resume()}>{t('taskRecovery.resume')}</button>}
    <button type="button" disabled={disabled} aria-expanded={!!preview.anchor} aria-haspopup="dialog"
      aria-label={more} title={more} aria-controls={preview.anchor ? preview.id : undefined}
      onClick={event => {
        if (preview.anchor) return preview.dismiss();
        preview.open(event.currentTarget);
        if (!event.detail) requestAnimationFrame(() => document.getElementById(preview.id)?.querySelector('button')?.focus());
      }}><MoreHorizontal aria-hidden="true"/></button>
    <HoverPreview preview={preview} clickOnly placement="bottom-start" className="task-recovery-popup" interactiveLabel={more}>
      <FreshRecoveryOptions id={id} kind={kind} language={language} disabled={disabled}
        draft={prompt => { preview.dismiss(); parent.draft(prompt); }}/>
    </HoverPreview>
  </div>;
}
