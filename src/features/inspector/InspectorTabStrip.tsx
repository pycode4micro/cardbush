import { uiText } from '../../i18n';
import { ArrowLeft, Plus } from 'lucide-react';
import { Children, type CSSProperties, type ReactNode, type Ref } from 'react';
import type { AppLanguage } from '../../types';
import { useKeyboardShortcuts } from '../shortcuts/useKeyboardShortcuts';

export function InspectorTabStrip({ language, stripRef, onNewTab, returnTo, children }: {
  returnTo?: { title: string; onClick(): void };
  language: AppLanguage; stripRef?: Ref<HTMLDivElement>; onNewTab: () => void; children: ReactNode;
}) {
  const shortcuts = useKeyboardShortcuts();
  return <div className="right-inspector-tab-strip">
    {returnTo && <div className="right-inspector-tab conversation-return-tab">
      <button type="button" className="right-inspector-tab-select" onClick={returnTo.onClick}
        aria-label={uiText(language)('conversationWorkSummary.return', { name: returnTo.title })}
        title={uiText(language)('conversationWorkSummary.return', { name: returnTo.title })}>
        <ArrowLeft aria-hidden="true"/><span className="right-inspector-tab-title">{returnTo.title}</span>
      </button>
    </div>}
    <div className="right-inspector-tabs" ref={stripRef} role="tablist" style={{ '--inspector-tab-count': Children.count(children) } as CSSProperties}
      aria-label={uiText(language)('inspectorTabStrip.openInspectorTabs')}>{children}</div>
    <button type="button" className="right-inspector-new-tab" onClick={onNewTab}
      aria-label={uiText(language)('inspectorTabStrip.newTab')} aria-keyshortcuts={shortcuts.aria('openBrowser')}>
      <Plus size={17} aria-hidden="true"/>
    </button>
  </div>;
}
