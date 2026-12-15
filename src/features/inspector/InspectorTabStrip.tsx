import { uiText } from '../../i18n';
import { ArrowLeft, Plus } from 'lucide-react';
import { Children, type CSSProperties, type ReactNode, type Ref } from 'react';
import type { AppLanguage } from '../../types';
import { useKeyboardShortcuts } from '../shortcuts/useKeyboardShortcuts';

type ReturnTarget = { title?: string; onClick(): void };

export function InspectorReturn({ language, returnTo }: { language: AppLanguage; returnTo: ReturnTarget }) {
  const t = uiText(language);
  const label = returnTo.title ? t('conversationWorkSummary.return', { name: returnTo.title }) : t('windowFrame.back');
  return <div className="right-inspector-tab conversation-return-tab">
    <button type="button" className="right-inspector-tab-select" onClick={returnTo.onClick} aria-label={label} title={label}>
      <ArrowLeft aria-hidden="true"/><span className="right-inspector-tab-title">{returnTo.title || label}</span>
    </button>
  </div>;
}

export function InspectorTabStrip({ language, stripRef, onNewTab, returnTo, children }: {
  returnTo?: ReturnTarget;
  language: AppLanguage; stripRef?: Ref<HTMLDivElement>; onNewTab: () => void; children: ReactNode;
}) {
  const shortcuts = useKeyboardShortcuts();
  return <div className="right-inspector-tab-strip">
    {returnTo && <InspectorReturn language={language} returnTo={returnTo}/>}
    <div className="right-inspector-tabs" ref={stripRef} role="tablist" style={{ '--inspector-tab-count': Children.count(children) } as CSSProperties}
      aria-label={uiText(language)('inspectorTabStrip.openInspectorTabs')}>{children}</div>
    <button type="button" className="right-inspector-new-tab" onClick={onNewTab}
      aria-label={uiText(language)('inspectorTabStrip.newTab')} aria-keyshortcuts={shortcuts.aria('openBrowser')}>
      <Plus size={17} aria-hidden="true"/>
    </button>
  </div>;
}
