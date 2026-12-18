import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, Leaf, Monitor, Palette } from 'lucide-react';
import { uiText } from '../../i18n';
import type { AppLanguage, ThemeMode } from '../../types';
import { resolveFilePreview } from './filePreviewRegistry';
import { inspectorFilePath, isInspectorFileTarget } from './inspectorTargets';
import './documentReading.css';

const modes = [
  { value: 'auto', label: 'documentReading.auto', Icon: Monitor },
  { value: 'green', label: 'documentReading.green', Icon: Leaf },
  { value: 'original', label: 'documentReading.original', Icon: Palette },
] as const;
type ReadingMode = (typeof modes)[number]['value'];
export type ReadingPalette = 'original' | 'dark' | 'green';
const preferenceKey = 'cardbush.documentReading';
const ReadingContext = createContext<{
  mode: ReadingMode; palette: ReadingPalette; select: (mode: ReadingMode) => void;
} | null>(null);

function savedMode(): ReadingMode {
  try {
    const value = localStorage.getItem(preferenceKey);
    return modes.find(mode => mode.value === value)?.value ?? 'auto';
  } catch { return 'auto'; }
}

export function DocumentReadingProvider({ theme, children }: { theme: ThemeMode; children: ReactNode }) {
  const [mode, setMode] = useState(savedMode);
  const value = useMemo(() => {
    const palette: ReadingPalette = mode === 'auto' ? (theme === 'dark' ? 'dark' : 'original') : mode;
    return { mode, palette, select(next: ReadingMode) {
      setMode(next);
      try { localStorage.setItem(preferenceKey, next); } catch { /* Keep the in-memory choice. */ }
    } };
  }, [mode, theme]);
  return <ReadingContext.Provider value={value}>{children}</ReadingContext.Provider>;
}

export function useReadingPalette(): ReadingPalette {
  return useContext(ReadingContext)?.palette ?? 'original';
}

export function DocumentReadingSelect({ target, language }: { target: string; language: AppLanguage }) {
  const reading = useContext(ReadingContext);
  if (!reading || !isInspectorFileTarget(target)) return null;
  const path = inspectorFilePath(target);
  const kind = resolveFilePreview(path)?.id;
  if (kind !== 'office' && kind !== 'pdf' && kind !== 'markdown' && kind !== 'text') return null;
  const t = uiText(language);
  const { Icon, label } = modes.find(item => item.value === reading.mode)!;
  const hint = t(/\.pptx?$/i.test(path) ? 'documentReading.slides' : 'documentReading.hint');
  return <label className="document-reading-select" data-reading-mode={reading.mode} title={hint}>
    <Icon aria-hidden="true"/>
    <span aria-hidden="true">{t(label)}</span>
    <ChevronDown aria-hidden="true"/>
    <select aria-label={t('documentReading.label')} aria-description={hint} value={reading.mode}
      onChange={event => {
        const next = modes.find(mode => mode.value === event.target.value);
        if (next) reading.select(next.value);
      }}>
      {modes.map(mode => <option key={mode.value} value={mode.value}>{t(mode.label)}</option>)}
    </select>
  </label>;
}
