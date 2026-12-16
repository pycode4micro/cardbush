import { uiText } from '../../i18n';
import { Minimize, Plus } from 'lucide-react';
import { Children, type CSSProperties, type ReactNode, type Ref } from 'react';
import type { AppLanguage } from '../../types';
import { useKeyboardShortcuts } from '../shortcuts/useKeyboardShortcuts';

export type InspectorViewAction = { kind: 'split' | 'back'; onClick(): void };

export function InspectorViewButton({ language, action }: { language: AppLanguage; action: InspectorViewAction }) {
  const t = uiText(language);
  const label = action.kind === 'split' ? t('inspectorTabStrip.splitView') : t('windowFrame.back');
  return <div className="right-inspector-tab inspector-view-action">
    <button type="button" className="right-inspector-tab-select" onClick={action.onClick} aria-label={label} title={label}>
      <Minimize aria-hidden="true"/>
    </button>
  </div>;
}

export function InspectorTabStrip({ language, stripRef, onNewTab, viewAction, children }: {
  viewAction?: InspectorViewAction;
  language: AppLanguage; stripRef?: Ref<HTMLDivElement>; onNewTab: () => void; children: ReactNode;
}) {
  const shortcuts = useKeyboardShortcuts();
  return <div className="right-inspector-tab-strip">
    {viewAction && <InspectorViewButton language={language} action={viewAction}/>}
    <div className="right-inspector-tabs" ref={stripRef} role="tablist" style={{ '--inspector-tab-count': Children.count(children) } as CSSProperties}
      aria-label={uiText(language)('inspectorTabStrip.openInspectorTabs')}>{children}</div>
    <button type="button" className="right-inspector-new-tab" onClick={onNewTab}
      aria-label={uiText(language)('inspectorTabStrip.newTab')} aria-keyshortcuts={shortcuts.aria('openBrowser')}>
      <Plus size={17} aria-hidden="true"/>
    </button>
  </div>;
}
