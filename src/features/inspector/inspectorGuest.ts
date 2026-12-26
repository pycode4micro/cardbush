export type InspectorGuestState = {
  guestWebContentsId?: number;
  browserRegistration?: 'pending' | 'ready' | 'failed';
};

type RegistrationBridge = Pick<NonNullable<Window['cardbushDesktop']>,
  'registerInspectorBrowser' | 'unregisterInspectorBrowser'>;

/** An optional Electron getter can throw even when the guest itself is still alive. */
export function readGuestValue<T>(read: () => T | undefined, fallback: T): T {
  try { return read() ?? fallback; } catch { return fallback; }
}

const retryDelays = [100, 400];
const registrationTimeout = 5000;

/** One mounted webview. Registration is idempotent for the same owner/tab/guest.
 * Never retry a navigation, a user action, or an IPC that is still in flight. */
export function trackInspectorGuest(
  webview: { isConnected: boolean; getWebContentsId?: () => number },
  tabId: string,
  bridge: RegistrationBridge | undefined,
  publish: (state: InspectorGuestState) => void,
) {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let submittedId: number | undefined;
  const cancel = () => {
    generation++;
    clearTimeout(timer);
  };
  const unregister = () => {
    if (submittedId && bridge) {
      void bridge.unregisterInspectorBrowser({ tabId, guestWebContentsId: submittedId }).catch(() => {
        // The main process also removes entries when their guest is destroyed.
      });
    }
    submittedId = undefined;
  };
  const ready = () => {
    cancel();
    const current = generation;
    const live = () => generation === current && webview.isConnected;
    let guestWebContentsId: number | undefined;
    let acknowledged = false;
    const fail = () => {
      if (!live()) return;
      cancel();
      publish({ guestWebContentsId, browserRegistration: bridge ? 'failed' : undefined });
    };
    const attempt = async (index: number): Promise<void> => {
      if (!live()) return;
      const retry = () => {
        if (index === retryDelays.length) return fail();
        timer = setTimeout(() => void attempt(index + 1), retryDelays[index]);
      };
      const id = readGuestValue(() => webview.getWebContentsId?.(), 0);
      if (!Number.isSafeInteger(id) || id <= 0) return retry();
      if (guestWebContentsId && id !== guestWebContentsId) {
        guestWebContentsId = undefined;
        return fail();
      }
      guestWebContentsId = id;
      if (!bridge) return publish({ guestWebContentsId });
      if (acknowledged) return publish({ guestWebContentsId, browserRegistration: 'ready' });
      if (submittedId && submittedId !== id) unregister();
      submittedId = id;
      publish({ guestWebContentsId, browserRegistration: 'pending' });
      timer = setTimeout(fail, registrationTimeout);
      try {
        await bridge.registerInspectorBrowser({ tabId, guestWebContentsId });
      } catch {
        if (!live()) return;
        clearTimeout(timer);
        return retry();
      }
      if (!live()) return;
      clearTimeout(timer);
      // Verify the identity again after IPC. Only re-read the ID if this getter throws.
      acknowledged = true;
      return attempt(index);
    };
    void attempt(0);
  };
  return { ready, cancel, dispose() { cancel(); unregister(); } };
}
