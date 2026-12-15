import { MessageChannelMain, type BrowserWindow } from 'electron';
import type { AppearancePatch } from './appearanceTools';

// One reply port per request, scoped to the main desktop webContents.
export async function requestDesktopAppearance(target: BrowserWindow | null, patch: AppearancePatch | null, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!target || target.isDestroyed() || target.webContents.isDestroyed()) throw new Error('appearance_window_unavailable');
  const { port1, port2 } = new MessageChannelMain();
  const deadline = Date.now() + 5000;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  let abort: () => void;
  try {
    return await new Promise<unknown>((resolve, reject) => {
      abort = () => reject(stop.reason);
      stop.addEventListener('abort', abort, { once: true });
      port1.once('close', () => reject(new Error('appearance_window_closed')));
      port1.once('message', ({ data }) => {
        if (data?.value) resolve(data.value);
        else reject(new Error(data?.error || 'appearance_update_failed'));
      });
      port1.start();
      target.webContents.postMessage('appearance:request', { patch, deadline }, [port2]);
    });
  } finally {
    stop.removeEventListener('abort', abort!);
    port1.close();
  }
}
