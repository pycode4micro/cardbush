import { z } from 'zod';
import { windowMaterials } from './windowAppearance';

const percent = z.number().int().min(0).max(100);
const color = z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional();
const fontStyle = z.enum(['regular', 'medium', 'italic']).optional();

export const appearancePatch = z.strictObject({
  themePreference: z.enum(['system', 'dark', 'light']).optional(),
  material: z.enum(windowMaterials).optional().describe('auto requests Mica Alt. System restrictions may enforce a solid fallback.'),
  translucentSidebar: z.boolean().optional(),
  sidebarOpacity: percent.nullable().optional().describe('Sidebar tint opacity in percent, or null for the mode default.'),
  wallpaperStrength: percent.nullable().optional().describe('Wallpaper tint strength in percent, or null for the mode default.'),
  separateModes: z.boolean().optional(),
  profile: z.strictObject({
    theme: z.enum(['default', 'imported']).optional(),
    accent: color, background: color, foreground: color,
    font: z.enum(['system', 'sans', 'serif', 'mono', 'imported']).optional(),
    contentFont: z.enum(['inherit', 'system', 'sans', 'serif', 'mono', 'imported']).optional(),
    codeFont: z.enum(['system', 'consolas', 'cascadia', 'courier']).optional(),
    fontStyle, contentStyle: fontStyle, codeStyle: fontStyle,
  }).optional().describe('Patch the active profile after mode changes. Colors use #RRGGBB or null to clear an override. Imported resources must already be installed.'),
  interfaceSize: z.number().int().min(12).max(20).optional(),
  codeSize: z.number().int().min(10).max(20).optional(),
  contrast: percent.optional(),
  reducedMotion: z.enum(['system', 'on', 'off']).optional(),
  pointerCursor: z.boolean().optional(),
  diffIndicators: z.enum(['color', 'symbols']).optional(),
});
export type AppearancePatch = z.infer<typeof appearancePatch>;
export type AppearanceRequest = (patch: AppearancePatch | null, signal: AbortSignal) => Promise<unknown>;
