import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';

function mainWindowCaption(symbolColor: string) {
  return { color: '#00000000', symbolColor, height: 32 };
}

// Keep the menu in the existing title bar, with Windows owning caption controls
// and their non-client hit testing (including maximize hover / Snap Layouts).
export function mainWindowFrameOptions(platform: string): Pick<BrowserWindowConstructorOptions,
  'frame' | 'titleBarStyle' | 'titleBarOverlay'> {
  return platform === 'win32' ? {
    frame: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: mainWindowCaption('#eeeeee'),
  } : { frame: false };
}

export type WallpaperAccent = {
  r: number; g: number; b: number; hex: string;
  source: 'wallpaper' | 'fallback';
  /** A six-by-six color sample, independent of the original wallpaper path or resolution. */
  colorField?: string;
};

export type WindowTheme = 'bright' | 'dark';
export const windowMaterials = ['auto', 'mica', 'acrylic', 'solid'] as const;
export type WindowMaterialPreference = typeof windowMaterials[number];
export function normalizeWindowMaterial(value: unknown): WindowMaterialPreference {
  return windowMaterials.find(material => material === value) ?? 'auto';
}
export type WindowAppearanceOptions = {
  material?: WindowMaterialPreference;
  themeSource?: 'system' | 'light' | 'dark';
  captionColor?: string;
};
export type WindowAppearanceState = {
  revision: number;
  theme: WindowTheme;
  preference: WindowMaterialPreference;
  material: 'mica-alt' | 'mica' | 'acrylic' | 'none';
};
type WindowAppearanceRequest = Omit<WindowAppearanceState, 'revision'>;

export function resolveWindowAppearance(input: {
  theme: WindowTheme;
  preference: WindowMaterialPreference;
  platform: string;
  release: string;
  reducedTransparency: boolean;
  highContrast: boolean;
  gpuCompositing: string;
}): WindowAppearanceRequest {
  const [major, , build] = input.release.split('.').map(Number);
  // Electron's public system backdrop API requires Windows 11 22H2.
  const supported = input.platform === 'win32' && major >= 10 && build >= 22621;
  const supportedMaterial = supported &&
    (input.theme === 'dark' || input.theme === 'bright') &&
    !input.reducedTransparency && !input.highContrast && input.gpuCompositing === 'enabled';
  return {
    theme: input.theme,
    preference: input.preference,
    material: !supportedMaterial || input.preference === 'solid' ? 'none'
      : input.preference === 'auto' ? 'mica-alt' : input.preference,
  };
}

type AppearanceWindow = Pick<BrowserWindow,
  'isDestroyed' | 'setBackgroundColor' | 'setBackgroundMaterial' | 'setTitleBarOverlay' | 'contentView'>;

function captionSymbolColor(theme: WindowTheme, customColor?: string) {
  const color = typeof customColor === 'string' ? customColor.trim() : '';
  if (color.length <= 96 && (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color) ||
      /^(rgb|rgba|hsl|hsla)\([\d\s.,%/+\-]+\)$/.test(color))) return color;
  return theme === 'bright' ? '#1e1c1a' : '#eeeeee';
}

export class WindowAppearanceController {
  #key = '';
  #revision = 0;
  #state: WindowAppearanceState | undefined;
  #captionColor = '';

  constructor(
    private readonly target: AppearanceWindow,
    private readonly platform: string,
    private readonly onError: (error: unknown) => void,
  ) {}

  apply(request: WindowAppearanceRequest, opaqueBackground: string, captionColor?: string): WindowAppearanceState {
    if (this.target.isDestroyed()) return { ...request, material: 'none', revision: this.#revision };
    const symbolColor = captionSymbolColor(request.theme, captionColor);
    if (this.platform === 'win32' && symbolColor !== this.#captionColor) {
      try {
        this.target.setTitleBarOverlay(mainWindowCaption(symbolColor));
      } catch (error) {
        this.onError(error);
        // An invalid imported color must not prevent window startup.
        this.target.setTitleBarOverlay(mainWindowCaption(captionSymbolColor(request.theme)));
      }
      this.#captionColor = symbolColor;
    }
    const key = JSON.stringify([request, opaqueBackground]);
    if (this.#key === key && this.#state) return this.#state;
    let state = request;
    if (request.material !== 'none') {
      try {
        // Both Chromium and its native content View must let DWM paint through.
        // Keep the normal, resizable HWND; transparent:true is not required.
        this.target.setBackgroundColor('#00000000');
        this.target.contentView.setBackgroundColor('#00000000');
        this.target.setBackgroundMaterial(request.material === 'mica-alt' ? 'tabbed' : request.material);
      } catch (error) {
        this.onError(error);
        state = { ...request, material: 'none' };
      }
    }
    if (state.material === 'none') {
      if (this.platform === 'win32') {
        try { this.target.setBackgroundMaterial('none'); } catch { /* Unsupported OS. */ }
      }
      // Disabling the material may reset the HWND color. Set both opaque
      // backing colors last, including the View exposed during restore.
      this.target.setBackgroundColor(opaqueBackground);
      this.target.contentView.setBackgroundColor(opaqueBackground);
    }
    this.#key = key;
    this.#state = { ...state, revision: ++this.#revision };
    return this.#state;
  }
}
