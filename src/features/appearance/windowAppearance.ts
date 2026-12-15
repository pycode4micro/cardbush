import { useLayoutEffect, useRef } from 'react';
import type { ThemeMode, ThemePreference } from '../../types';
import type { WindowAppearanceState, WindowMaterialPreference } from '../../../electron/windowAppearance';
import { normalizeWindowMaterial } from '../../../electron/windowAppearance';
import { themeBackgroundColor } from './themeRuntime';

export type { WindowMaterialPreference } from '../../../electron/windowAppearance';
export const WINDOW_MATERIAL_STORAGE_KEY = 'cardbush_window_material';

export function readWindowMaterialPreference(): WindowMaterialPreference {
  return normalizeWindowMaterial(localStorage.getItem(WINDOW_MATERIAL_STORAGE_KEY));
}

export function applyDocumentBackdrop(theme: ThemeMode, material: WindowAppearanceState['material'] = 'none', customBackground?: string) {
  const background = material !== 'none' ? 'transparent' : customBackground || themeBackgroundColor(theme);
  const html = document.documentElement;
  html.dataset.startTheme = theme;
  html.style.colorScheme = theme === 'bright' ? 'light' : 'dark';
  html.dataset.windowMaterial = material;
  html.style.setProperty('--cardbush-window-bg', background);
  html.style.backgroundColor = background;
  document.body.style.backgroundColor = background;
  document.getElementById('root')?.style.setProperty('background', background);
  delete html.dataset.startCustomBackground;
  html.style.removeProperty('--cardbush-custom-background-image');
  localStorage.removeItem('cardbush_background_image_path');
  localStorage.removeItem('cardbush_shadow_accent_color');
}

export function useWindowAppearance(
  theme: ThemeMode,
  themePreference: ThemePreference,
  preference: WindowMaterialPreference,
  captionColor?: string,
  customBackground?: string,
) {
  const latestAppearance = useRef<WindowAppearanceState | undefined>(undefined);
  const pending = useRef<Promise<void> | undefined>(undefined);
  useLayoutEffect(() => {
    let disposed = false;
    const matches = (state: WindowAppearanceState | undefined): state is WindowAppearanceState =>
      state?.theme === theme && state.preference === preference;
    const previous = latestAppearance.current;
    let material = matches(previous) ? previous.material : 'none';
    let revision = matches(previous) ? previous.revision : -1;
    const desktop = window.cardbushDesktop;
    const refresh = () => applyDocumentBackdrop(theme, material, customBackground);
    const receive = (state: WindowAppearanceState | undefined) => {
      if (disposed || !matches(state) ||
          !Number.isSafeInteger(state.revision) || state.revision <= revision) return;
      revision = state.revision;
      material = state.material;
      latestAppearance.current = state;
      refresh();
    };
    // Keep a themed backing until the native host has confirmed the material.
    refresh();
    const unsubscribe = desktop?.onWindowAppearanceChanged?.(receive);
    pending.current = desktop?.setWindowTheme?.(theme, {
      material: preference,
      captionColor,
      themeSource: themePreference === 'system' ? 'system' :
        theme === 'dark' ? 'dark' : 'light',
    }).then(receive).catch(() => {
      if (!disposed && revision < 0) { material = 'none'; refresh(); }
    });
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      disposed = true;
      unsubscribe?.();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [theme, themePreference, preference, captionColor, customBackground]);
  return pending;
}
