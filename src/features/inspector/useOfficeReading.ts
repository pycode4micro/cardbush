import { useLayoutEffect, type RefObject } from 'react';
import type { ReadingPalette } from './DocumentReading';
import dark from './officeReadingDark.css?inline';
import green from './officeReadingGreen.css?inline';

type OfficeGuest = HTMLElement & Partial<Pick<Electron.WebviewTag, 'getURL' | 'insertCSS' | 'removeInsertedCSS'>>;
const sheets = { dark, green };

/** Style only the app's preview guest. A palette change must not reload the
 * workbook, reset its active sheet or change the separate export renderer. */
export function useOfficeReading(ref: RefObject<OfficeGuest | null>, source: string, revision: number, palette: ReadingPalette) {
  useLayoutEffect(() => {
    if (palette === 'original' || !source.startsWith('cardbush-file://office-preview/')) return;
    const guest = ref.current;
    if (!guest?.insertCSS || !guest.removeInsertedCSS) return;
    let pending: Promise<string | undefined> | undefined;
    const remove = () => {
      void pending?.then(key => {
        if (key && guest.isConnected) return guest.removeInsertedCSS?.(key);
      }).catch(() => {}); // A replacement document has already discarded its styles.
      pending = undefined;
    };
    const apply = () => {
      remove();
      try {
        const url = new URL(guest.getURL?.() ?? '');
        if (url.protocol !== 'cardbush-file:' || url.host !== 'office-preview' || url.searchParams.has('export')) return;
        pending = guest.insertCSS?.(sheets[palette]).catch(() => undefined);
      } catch { /* The first dom-ready will retry on an unattached guest. */ }
    };
    guest.addEventListener('dom-ready', apply);
    apply();
    return () => { guest.removeEventListener('dom-ready', apply); remove(); };
  }, [ref, source, revision, palette]);
}
