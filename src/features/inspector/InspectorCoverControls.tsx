import { WindowBackTarget } from '../navigation/WindowBackTarget';
import { uiText } from '../../i18n';
import { AlertCircle, ArrowLeft, CheckCircle2, LoaderCircle, MessageSquare } from 'lucide-react';
import type { QuickInputState } from '../composer/quickInputState';
import type { AppLanguage } from '../../types';
import { useInspectorCoverPosition } from './useInspectorCoverPosition';

export function InspectorCoverControls({ language, inputOpen, inputPending = false, inert = false, status, onTargetChange, onBack, ownsWindowBack = false, onToggleInput }: {
  language: AppLanguage;
  inputOpen: boolean;
  inputPending?: boolean;
  inert?: boolean;
  status?: QuickInputState;
  onTargetChange: (target: HTMLDivElement | null) => void;
  onBack?: () => void;
  ownsWindowBack?: boolean;
  onToggleInput?: () => void;
}) {
  const showInput = Boolean(onToggleInput && inputOpen);
  const floating = useInspectorCoverPosition(showInput, inert);

  const collapsedStatus = !inputOpen && status?.hasActivity ? status : undefined;
  const Icon = collapsedStatus && { alert: AlertCircle, working: LoaderCircle, complete: CheckCircle2, chat: MessageSquare }[collapsedStatus.icon];
  return <div className="inspector-cover-controls" ref={floating.root} inert={inert}>
    {ownsWindowBack && onBack && <WindowBackTarget onBack={onBack}/>}
    {showInput && <div className="inspector-quick-input" ref={onTargetChange} aria-label={uiText(language)('inspectorCoverControls.quickInput')} aria-busy={inputPending}>
      {inputPending && <p className="quick-input-loading" role="status">{uiText(language)('inspectorCoverControls.preparingConversation')}</p>}
    </div>}
    <div className="inspector-cover-capsule" ref={floating.capsule} {...floating.handlers}>
      {onBack && <button type="button" className="inspector-cover-back" onClick={onBack}>
        <ArrowLeft aria-hidden="true"/>{uiText(language)('windowFrame.back')}
      </button>}
      {onToggleInput && <button type="button" className="inspector-cover-input-toggle" aria-expanded={showInput} onClick={onToggleInput}
        aria-description={uiText(language)('inspectorCoverControls.moveHint')} aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home">
        {collapsedStatus && Icon && <span className="inspector-cover-status" data-state={collapsedStatus.state}><Icon size={14}/><span role="status">{collapsedStatus.label}</span></span>}
        {uiText(language)('inspectorCoverControls.input')}
      </button>}
    </div>
  </div>;
}
