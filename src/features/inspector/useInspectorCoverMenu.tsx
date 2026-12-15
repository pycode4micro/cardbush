import { ArrowLeft, SquarePen } from 'lucide-react';
import { useLayoutEffect, type MouseEvent } from 'react';
import { uiText } from '../../i18n';
import type { AppLanguage } from '../../types';
import { useSidebarContextMenu } from '../sidebar/SidebarContextMenu';
import { hasOpenModal } from './useQuickInputDismiss';

export function useInspectorCoverMenu({ language, scope, onBack, onInput }: {
  language: AppLanguage;
  scope: string;
  onBack(): void;
  onInput?: () => void;
}) {
  const { menu, openContextMenu, closeMenus } = useSidebarContextMenu();
  const enabled = Boolean(onInput);
  // A retained tab can switch workspaces while the menu is open.
  useLayoutEffect(() => {
    closeMenus();
    if (!enabled) return;
    window.addEventListener('blur', closeMenus);
    return () => window.removeEventListener('blur', closeMenus);
  }, [closeMenus, enabled, scope, language]);

  function show(event: MouseEvent<HTMLElement>) {
    const target = event.target;
    if (!onInput || event.defaultPrevented || !(target instanceof Element) ||
      !event.currentTarget.contains(target) || target.closest('input, textarea, select, [contenteditable=true], [role=menu], [inert], .inspector-quick-input, [data-no-floating-input]') ||
      !window.getSelection()?.isCollapsed || hasOpenModal()) return;
    const t = uiText(language);
    openContextMenu(event, scope, [
      { key: 'inspector-back', icon: <ArrowLeft aria-hidden="true"/>, label: t('windowFrame.back'), onClick: onBack },
      { key: 'inspector-input', icon: <SquarePen aria-hidden="true"/>, label: t('inspectorCoverControls.input'), onClick: onInput },
    ]);
  }
  return { menu, onContextMenu: enabled ? show : undefined };
}
