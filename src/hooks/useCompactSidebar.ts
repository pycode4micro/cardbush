import { useCallback, useEffect, useState, type SetStateAction } from 'react';

export const compactWindowQuery = '(max-width: 760px)';

const drawerQuery = '(max-width: 1279px)';
const lockKey = 'cardbush.sidebar_locked';

/** Keep the user's wide-window layout separate from temporary drawer visibility. */
export function useCompactSidebar() {
  const [compactLayout, setCompactLayout] = useState(() => window.matchMedia(compactWindowQuery).matches);
  const [narrow, setNarrow] = useState(() => window.matchMedia(drawerQuery).matches);
  const [locked, setLocked] = useState(() => window.localStorage.getItem(lockKey) === '1');
  // Keep compact windows usable without forgetting the desktop preference.
  const sidebarLocked = locked && !compactLayout;
  const drawerLayout = narrow && !sidebarLocked;
  const [wideCollapsed, setWideCollapsed] = useState(false);
  const [drawerCollapsed, setDrawerCollapsed] = useState(true);
  useEffect(() => {
    const media = window.matchMedia(compactWindowQuery);
    const drawer = window.matchMedia(drawerQuery);
    const changed = () => { setCompactLayout(media.matches); if (media.matches) setDrawerCollapsed(true); };
    const changeDrawer = () => { setNarrow(drawer.matches); setDrawerCollapsed(true); };
    media.addEventListener('change', changed);
    drawer.addEventListener('change', changeDrawer);
    return () => {
      media.removeEventListener('change', changed);
      drawer.removeEventListener('change', changeDrawer);
    };
  }, []);
  const dismissDrawer = useCallback(() => setDrawerCollapsed(true), []);
  const setLock = useCallback((next: boolean) => {
    if (next) window.localStorage.setItem(lockKey, '1');
    else window.localStorage.removeItem(lockKey);
    setLocked(next);
  }, []);
  const toggleSidebarLock = useCallback(() => {
    setWideCollapsed(false);
    setDrawerCollapsed(false);
    setLock(!locked);
  }, [locked, setLock]);
  // Explicit collapse (menu, shortcut or resize) releases the lock. Inspector
  // layout changes use their own temporary visibility and cannot release it.
  const setSidebarCollapsed = useCallback((value: SetStateAction<boolean>) => {
    if (sidebarLocked) {
      if (!(typeof value === 'function' ? value(false) : value)) return;
      setLock(false);
      setDrawerCollapsed(true);
      setWideCollapsed(true);
    } else if (drawerLayout) setDrawerCollapsed(value);
    else setWideCollapsed(value);
  }, [drawerLayout, sidebarLocked, setLock]);
  const sidebarCollapsed = drawerLayout ? drawerCollapsed : wideCollapsed;
  useEffect(() => {
    if (!drawerLayout || sidebarCollapsed) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || document.querySelector('dialog[open], [popover]:popover-open')) return;
      event.preventDefault();
      if (document.activeElement?.closest('.sidebar')) {
        document.querySelector<HTMLButtonElement>('.desktop-shell > .window-sidebar-toggle')?.focus({ preventScroll: true });
      }
      setDrawerCollapsed(true);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawerLayout, sidebarCollapsed]);
  return { compactLayout, drawerLayout, sidebarCollapsed, setSidebarCollapsed, sidebarLocked, toggleSidebarLock, dismissDrawer };
}
