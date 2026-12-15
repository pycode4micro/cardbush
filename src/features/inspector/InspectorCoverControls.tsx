import { uiText } from '../../i18n';
import { AlertCircle, CheckCircle2, LoaderCircle, MessageSquare } from 'lucide-react';
import type { QuickInputState } from '../composer/quickInputState';
import type { AppLanguage } from '../../types';
import { useInspectorCoverPosition } from './useInspectorCoverPosition';

type InputTarget = { language: AppLanguage; onTargetChange: (target: HTMLDivElement | null) => void };

export function InspectorQuickInput({ language, onTargetChange }: InputTarget) {
  return <div className="inspector-quick-input" ref={onTargetChange} role="region" aria-label={uiText(language)('inspectorCoverControls.quickInput')}/>;
}

/** Only the standalone canvas and Team editor use a draggable input launcher. */
export function InspectorCoverControls({ language, inputOpen, status, onTargetChange, onToggleInput }: InputTarget & {
  inputOpen: boolean;
  status?: QuickInputState;
  onToggleInput: () => void;
}) {
  const floating = useInspectorCoverPosition(inputOpen);

  const collapsedStatus = !inputOpen && status?.hasActivity ? status : undefined;
  const Icon = collapsedStatus && { alert: AlertCircle, working: LoaderCircle, complete: CheckCircle2, chat: MessageSquare }[collapsedStatus.icon];
  return <div className="inspector-cover-controls" ref={floating.root}>
    {inputOpen && <InspectorQuickInput language={language} onTargetChange={onTargetChange}/>}
    <div className="inspector-cover-capsule" ref={floating.capsule} {...floating.handlers}>
      <button type="button" className="inspector-cover-input-toggle" aria-expanded={inputOpen} onClick={onToggleInput}
        aria-description={uiText(language)('inspectorCoverControls.moveHint')} aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home">
        {collapsedStatus && Icon && <span className="inspector-cover-status" data-state={collapsedStatus.state}><Icon size={14}/><span role="status">{collapsedStatus.label}</span></span>}
        {uiText(language)('inspectorCoverControls.input')}
      </button>
    </div>
  </div>;
}
