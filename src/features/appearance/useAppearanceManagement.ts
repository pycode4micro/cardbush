import { useLayoutEffect, useRef, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { AppearancePatch } from '../../../electron/appearanceTools';
import type { WindowMaterialPreference } from './windowAppearance';
import type { AppSettingsState, ThemePreference } from '../../types';
import { appearanceProfileKey, normalizeAppearance, setSeparateAppearanceModes, sidebarDefaults } from './appearancePreferences';
import { resolveTheme } from './themePreferences';

type Controls = {
  settings: AppSettingsState;
  setAppSettings: (update: (current: AppSettingsState) => AppSettingsState) => void;
  themePreference: ThemePreference;
  systemDark: boolean;
  material: WindowMaterialPreference;
  setThemePreference: (value: ThemePreference) => void;
  setWindowMaterial: (value: WindowMaterialPreference) => void;
  pendingAppearance: RefObject<Promise<void> | undefined>;
};

function applyPatch(controls: Controls, patch: AppearancePatch) {
  const { themePreference, material, separateModes, profile, ...preferences } = patch;
  const theme = resolveTheme(themePreference ?? controls.themePreference, controls.systemDark);
  controls.setAppSettings(current => {
    if (profile?.theme === 'imported' && current.importedThemeStyle?.base !== (theme === 'bright' ? 'light' : 'dark')) {
      throw new Error('appearance_matching_theme_required');
    }
    if ((profile?.font === 'imported' || profile?.contentFont === 'imported') && !current.font.family) {
      throw new Error('appearance_imported_font_required');
    }
    const saved = normalizeAppearance(current.appearance);
    const next = setSeparateAppearanceModes(saved, separateModes ?? saved.separateModes, theme);
    const key = appearanceProfileKey(next, theme);
    return { ...current, appearance: normalizeAppearance({ ...next, ...preferences, [key]: { ...next[key], ...profile } }) };
  });
  if (themePreference) controls.setThemePreference(themePreference);
  if (material) controls.setWindowMaterial(material);
}

function receipt({ settings, themePreference, systemDark, material }: Controls) {
  const theme = resolveTheme(themePreference, systemDark);
  const appearance = normalizeAppearance(settings.appearance);
  const key = appearanceProfileKey(appearance, theme);
  const effectiveMaterial = document.documentElement.dataset.windowMaterial ?? 'none';
  const translucent = effectiveMaterial !== 'none' && appearance.translucentSidebar &&
    !matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)').matches;
  const { shared, light, dark, modeProfilesInitialized, ...preferences } = appearance;
  const app = document.querySelector('.app');
  const style = app && getComputedStyle(app);
  const color = (token: string) => style?.getPropertyValue(token).trim();
  return {
    themePreference, activeMode: theme === 'bright' ? 'light' : 'dark', material, effectiveMaterial,
    ...preferences, activeProfile: key, profile: appearance[key],
    effectiveColors: { background: color('--bg'), surface: color('--surface'), foreground: color('--text'), accent: color('--accent') },
    importedThemeBase: settings.importedThemeStyle?.base ?? null, importedFontAvailable: Boolean(settings.font.family),
    effectiveSidebar: translucent ? {
      sidebarOpacity: appearance.sidebarOpacity ?? sidebarDefaults[theme].sidebarOpacity,
      wallpaperStrength: appearance.wallpaperStrength ?? sidebarDefaults[theme].wallpaperStrength,
    } : null,
  };
}

export function useAppearanceManagement(controls: Controls) {
  const latest = useRef(controls);
  useLayoutEffect(() => { latest.current = controls; });
  useLayoutEffect(() => window.cardbushDesktop?.onAppearanceRequest?.(async patch => {
    if (patch) flushSync(() => applyPatch(latest.current, patch));
    // A system theme change can replace the in-flight native acknowledgement.
    let pending: Promise<void> | undefined;
    do {
      pending = latest.current.pendingAppearance.current;
      await pending;
    } while (pending !== latest.current.pendingAppearance.current);
    return receipt(latest.current);
  }), []);
}
