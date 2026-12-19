import { ScanLine } from 'lucide-react';
import { uiText } from '../../i18n';
import type { AppLanguage } from '../../types';
import { useKeyboardShortcuts } from '../shortcuts/useKeyboardShortcuts';

export function InspectorRegionButton({ language, selected, onToggle }: {
  language: AppLanguage; selected: boolean; onToggle: () => void;
}) {
  const shortcuts = useKeyboardShortcuts();
  const t = uiText(language);
  return <button type="button" className="inspector-region-button" data-shortcut="selectRegion"
    aria-label={t('app.selectARegionForAi')} title={t('app.clickABlockOrDragToSelect')}
    aria-keyshortcuts={shortcuts.aria('selectRegion')} aria-pressed={selected} onClick={onToggle}>
    <ScanLine/>
  </button>;
}
