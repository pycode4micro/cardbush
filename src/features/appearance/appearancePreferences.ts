import { THEME_BACKGROUNDS, THEME_FOREGROUNDS } from './themeRuntime';
import type { ImportedThemeStyle, ThemeMode } from '../../types';
import { importedThemeStyleVariables } from './importedThemeStyle';

export const APPEARANCE_STORAGE_KEY = 'cardbush_appearance';
export type AppearanceFont = 'system' | 'sans' | 'serif' | 'mono' | 'imported';
export type FontStyle = 'regular' | 'medium' | 'italic';
export interface AppearanceProfile {
  theme: 'default' | 'imported';
  accent: string;
  background: string;
  foreground: string;
  font: AppearanceFont;
  contentFont: AppearanceFont | 'inherit';
  codeFont: 'system' | 'consolas' | 'cascadia' | 'courier';
  fontStyle: FontStyle;
  contentStyle: FontStyle;
  codeStyle: FontStyle;
}
export const sidebarDefaults = {
  dark: { sidebarOpacity: 40, wallpaperStrength: 11 },
  bright: { sidebarOpacity: 52, wallpaperStrength: 8 },
} as const;
export interface AppearancePreferences {
  separateModes: boolean;
  modeProfilesInitialized: boolean;
  shared: AppearanceProfile;
  light: AppearanceProfile;
  dark: AppearanceProfile;
  interfaceSize: number;
  codeSize: number;
  reducedMotion: 'system' | 'on' | 'off';
  translucentSidebar: boolean;
  sidebarOpacity: number | null;
  wallpaperStrength: number | null;
  contrast: number;
  diffIndicators: 'color' | 'symbols';
  pointerCursor: boolean;
}

const choice = <T extends string>(value: unknown, options: readonly T[], fallback: T): T =>
  options.includes(value as T) ? value as T : fallback;
const bounded = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.min(max, Math.max(min, value))) : fallback;
const percentage = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? bounded(value, 0, 100, 0) : null;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export const normalizeAppearanceColor = (value: unknown) =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toUpperCase() : '';

function normalizeProfile(value: unknown): AppearanceProfile {
  const input = record(value);
  return {
    theme: choice(input.theme, ['default', 'imported'], 'default'),
    accent: normalizeAppearanceColor(input.accent),
    background: normalizeAppearanceColor(input.background),
    foreground: normalizeAppearanceColor(input.foreground),
    font: choice(input.font, ['system', 'sans', 'serif', 'mono', 'imported'], 'system'),
    contentFont: choice(input.contentFont, ['inherit', 'system', 'sans', 'serif', 'mono', 'imported'], 'inherit'),
    codeFont: choice(input.codeFont, ['system', 'consolas', 'cascadia', 'courier'], 'system'),
    fontStyle: choice(input.fontStyle, ['regular', 'medium', 'italic'], 'regular'),
    contentStyle: choice(input.contentStyle, ['regular', 'medium', 'italic'], 'regular'),
    codeStyle: choice(input.codeStyle, ['regular', 'medium', 'italic'], 'regular'),
  };
}

export function normalizeAppearance(value?: unknown): AppearancePreferences {
  const input = record(value);
  return {
    separateModes: input.separateModes === true,
    modeProfilesInitialized: input.modeProfilesInitialized === true || input.separateModes === true,
    shared: normalizeProfile(input.shared), light: normalizeProfile(input.light), dark: normalizeProfile(input.dark),
    interfaceSize: bounded(input.interfaceSize, 12, 20, 14),
    codeSize: bounded(input.codeSize, 10, 20, 12),
    reducedMotion: choice(input.reducedMotion, ['system', 'on', 'off'], 'system'),
    translucentSidebar: input.translucentSidebar !== false,
    sidebarOpacity: percentage(input.sidebarOpacity),
    wallpaperStrength: percentage(input.wallpaperStrength),
    contrast: bounded(input.contrast, 0, 100, 60),
    diffIndicators: choice(input.diffIndicators, ['color', 'symbols'], 'color'),
    pointerCursor: input.pointerCursor !== false,
  };
}

export function readAppearance(): AppearancePreferences {
  try {
    const saved = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (saved) return normalizeAppearance(JSON.parse(saved));
  } catch { /* Invalid settings fall back to the readable default palette. */ }
  const result = normalizeAppearance();
  if (localStorage.getItem('cardbush_theme_mode') === 'custom') result.shared.theme = 'imported';
  if (localStorage.getItem('cardbush_font_family')) result.shared.font = 'imported';
  return result;
}

export function appearanceProfileKey(settings: AppearancePreferences, theme: ThemeMode) {
  return settings.separateModes ? theme === 'bright' ? 'light' : 'dark' : 'shared';
}

export function setSeparateAppearanceModes(settings: AppearancePreferences, enabled: boolean, theme: ThemeMode): AppearancePreferences {
  if (settings.separateModes === enabled) return settings;
  return enabled
    ? { ...settings, separateModes: true, modeProfilesInitialized: true,
        light: { ...(settings.modeProfilesInitialized ? settings.light : settings.shared) },
        dark: { ...(settings.modeProfilesInitialized ? settings.dark : settings.shared) } }
    : { ...settings, separateModes: false, shared: { ...settings[appearanceProfileKey(settings, theme)] } };
}

export function updateAppearanceProfile(settings: AppearancePreferences, theme: ThemeMode, patch: Partial<AppearanceProfile>): AppearancePreferences {
  const key = appearanceProfileKey(settings, theme);
  return { ...settings, [key]: { ...settings[key], ...patch } };
}

const sans = 'var(--system-font-family, system-ui, sans-serif)';
const mono = 'ui-monospace, "Cascadia Code", Consolas, "Courier New", monospace';
function fontFamily(font: AppearanceFont, importedFamily: string) {
  if (font === 'imported' && importedFamily) return `${JSON.stringify(importedFamily)}, ${sans}`;
  if (font === 'serif') return '"Noto Serif SC", "Songti SC", SimSun, Georgia, serif';
  if (font === 'mono') return mono;
  if (font === 'sans') return 'Arial, "Microsoft YaHei UI", sans-serif';
  return sans;
}

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map(i => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
  });
  return .2126 * r + .7152 * g + .0722 * b;
}

// A saved default (or just one custom color) can become illegible when the
// other half of a shared pair follows the system. Never overwrite the saved profile.
export function resolvePalette(settings: AppearancePreferences, theme: ThemeMode, imported: ImportedThemeStyle | null) {
  const saved = settings[appearanceProfileKey(settings, theme)];
  const other = theme === 'bright' ? 'dark' : 'bright';
  let profile = saved;
  const palette = profile.theme === 'imported' && imported?.base === (theme === 'bright' ? 'light' : 'dark')
    ? imported : null;
  if (!palette && (saved.background || saved.foreground)) {
    const bg = luminance(saved.background || THEME_BACKGROUNDS[theme]);
    const fg = luminance(saved.foreground || THEME_FOREGROUNDS[theme]);
    const oppositeDefaults = saved.background.toLowerCase() === THEME_BACKGROUNDS[other] &&
      saved.foreground.toLowerCase() === THEME_FOREGROUNDS[other];
    const inherited = !saved.background || !saved.foreground;
    if (oppositeDefaults || (inherited && (Math.max(bg, fg) + .05) / (Math.min(bg, fg) + .05) < 4.5)) {
      profile = { ...saved, background: '', foreground: '' };
    }
  }
  const overrides = Boolean(
    (profile.background && (palette || profile.background.toLowerCase() !== THEME_BACKGROUNDS[theme])) ||
    (profile.foreground && (palette || profile.foreground.toLowerCase() !== THEME_FOREGROUNDS[theme]))
  );
  return { profile, palette, overrides, fallback: profile !== saved };
}

export function appearanceVariables(settings: AppearancePreferences, theme: ThemeMode, imported: ImportedThemeStyle | null, importedFamily = ''): Record<string, string> {
  const { profile, palette, overrides } = resolvePalette(settings, theme, imported);
  const vars: Record<string, string | number> = palette ? importedThemeStyleVariables(palette) : {};
  vars['--sidebar-tint-opacity'] = (settings.sidebarOpacity ?? sidebarDefaults[theme].sidebarOpacity) + '%';
  vars['--sidebar-wallpaper-strength'] = (settings.wallpaperStrength ?? sidebarDefaults[theme].wallpaperStrength) + '%';
  if (profile.accent) vars['--accent'] = profile.accent;
  if (profile.foreground && (palette || profile.foreground.toLowerCase() !== THEME_FOREGROUNDS[theme])) vars['--text'] = profile.foreground;
  if (vars['--bg'] && !vars['--surface']) vars['--surface'] = vars['--bg'];
  if (overrides && profile.background) {
    const bg = profile.background || vars['--bg'] || THEME_BACKGROUNDS[theme];
    const fg = profile.foreground || vars['--text'] || THEME_FOREGROUNDS[theme];
    Object.assign(vars, {
      '--bg': bg, '--surface': bg, '--text': fg,
      '--surface-strong': `color-mix(in srgb, ${bg} 94%, ${fg})`,
      '--surface-raised': `color-mix(in srgb, ${bg} 90%, ${fg})`,
      '--user-bubble': `color-mix(in srgb, ${bg} 90%, ${fg})`,
    });
  }
  if (settings.contrast !== 60 || overrides) {
    vars['--text-mid'] = `color-mix(in srgb, var(--text) ${58 + settings.contrast * .3}%, var(--surface))`;
    vars['--text-soft'] = `color-mix(in srgb, var(--text) ${34 + settings.contrast * .35}%, var(--surface))`;
    vars['--border'] = `color-mix(in srgb, var(--text) ${8 + settings.contrast * .2}%, var(--surface))`;
  }
  if (vars['--accent']) {
    vars['--appearance-accent'] = vars['--accent'];
    vars['--info'] = vars['--accent'];
    vars['--info-hover'] = 'color-mix(in srgb, var(--accent) 80%, var(--text))';
    vars['--accent-soft'] = 'color-mix(in srgb, var(--accent) 10%, var(--surface))';
  }
  Object.assign(vars, {
    '--app-font-family': fontFamily(profile.font, importedFamily),
    '--content-font-family': profile.contentFont === 'inherit' ? 'var(--app-font-family)' : fontFamily(profile.contentFont, importedFamily),
    '--mono-font-family': ({ system: mono, consolas: 'Consolas, monospace', cascadia: '"Cascadia Code", Consolas, monospace', courier: '"Courier New", monospace' })[profile.codeFont],
    '--ui-font-scale': settings.interfaceSize / 14,
    '--code-font-size': `${settings.codeSize}px`,
    '--ui-font-weight': profile.fontStyle === 'medium' ? 500 : 400,
    '--ui-font-style': profile.fontStyle === 'italic' ? 'italic' : 'normal',
    '--content-font-weight': profile.contentStyle === 'medium' ? 500 : 400,
    '--content-font-style': profile.contentStyle === 'italic' ? 'italic' : 'normal',
    '--code-font-weight': profile.codeStyle === 'medium' ? 500 : 400,
    '--code-font-style': profile.codeStyle === 'italic' ? 'italic' : 'normal',
  });
  return Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, String(value)]));
}

export function resolveReducedMotion(preference: AppearancePreferences['reducedMotion'], system: boolean) {
  return preference === 'on' || (preference === 'system' && system);
}
