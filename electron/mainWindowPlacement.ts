import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, screen, type BrowserWindowConstructorOptions, type Rectangle } from 'electron';

type Placement = { bounds: Rectangle; workArea: Rectangle; maximized: boolean };

function validRectangle(value: unknown): value is Rectangle {
  if (!value || typeof value !== 'object') return false;
  const { x, y, width, height } = value as Rectangle;
  return [x, y, width, height].every(n => Number.isInteger(n) && Math.abs(n) <= 0x7fffffff)
    && width > 0 && height > 0;
}

function readPlacement(file: string): Placement | undefined {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (validRectangle(saved?.bounds) && validRectangle(saved.workArea) && typeof saved.maximized === 'boolean') return saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[window-placement] Cannot read saved placement:', error);
  }
}

export function restoreNormalBounds(saved: Placement, area: Rectangle): Rectangle {
  const { bounds, workArea } = saved;
  // Keep intentional partial or cross-monitor placement on an unchanged desktop.
  const sameArea = area.x === workArea.x && area.y === workArea.y && area.width === workArea.width && area.height === workArea.height;
  const titleBarVisible = bounds.y >= area.y && bounds.y < area.y + area.height
    && bounds.x < area.x + area.width && bounds.x + bounds.width > area.x;
  if (sameArea && titleBarVisible) {
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  }
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return {
    width, height,
    x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
  };
}

export function createMainWindowWithPlacement(options: BrowserWindowConstructorOptions) {
  const file = join(app.getPath('userData'), 'main-window.json');
  const saved = readPlacement(file);
  const bounds = saved && restoreNormalBounds(saved, screen.getDisplayMatching(saved.bounds).workArea);
  const win = new BrowserWindow({ ...options, ...bounds, show: false });
  let maximized = saved?.maximized ?? false;
  win.on('maximize', () => { maximized = true; });
  win.on('unmaximize', () => { maximized = false; });
  // Maximizing a hidden window can reveal it. Respect the renderer's first-show boundary.
  if (maximized) win.once('show', () => win.maximize());

  const save = () => {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const bounds = win.getNormalBounds();
      if (!validRectangle(bounds)) return;
      const placement: Placement = { bounds, workArea: screen.getDisplayMatching(bounds).workArea, maximized };
      // The close event is synchronous and can be the final event before destruction.
      writeFileSync(temporary, JSON.stringify(placement), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, file);
    } catch (error) {
      console.warn('[window-placement] Cannot save placement:', error);
    } finally {
      try { rmSync(temporary, { force: true }); } catch { /* The previous complete file is still usable. */ }
    }
  };
  win.on('close', save);
  if (process.platform === 'win32') win.on('query-session-end', save);
  return win;
}
