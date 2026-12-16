import { uiText } from '../../i18n';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AppLanguage, AppSection } from '../../types';
import { fitInspectorSplit, inspectorMaximum, minimumConversationWidth, minimumInspectorWidth } from '../../components/rightInspectorSizing';
import { useInspectorRecovery } from './useInspectorRecovery';
import type { InspectorViewAction } from './InspectorTabStrip';
import { inspectorTabOwnsComposer, type InspectorTab, type InspectorResourceTab } from './inspectorTabs';
import { addPanel, panelIds, retainPanels, type PanelLayout } from './panelLayout';
import { useInspectorSessionRef, useInspectorSessionState } from './useInspectorSessionState';
import { hasOpenModal, useQuickInputDismiss } from './useQuickInputDismiss';

type InspectorWorkspaceOptions = {
  workspaceId?: string;
  splitPage?: string;
  language: AppLanguage;
  windowMaximized: boolean;
  compactLayout: boolean;
  sidebarCollapsed: boolean;
  sidebarLocked?: boolean;
  sidebarWidth: number;
  setSidebarCollapsed: (collapsed: boolean) => void;
  section: AppSection;
  setSection: (section: AppSection) => void;
  inspectorOpen: boolean;
  /** The window router owns standalone tabs; only docked panels use cover geometry. */
  exitPage?: () => void;
  interactive?: boolean;
  setInspectorOpen: (open: boolean) => void;
  inspectorTabs: InspectorTab[];
  activeInspectorTab: InspectorTab | null;
  openInspectorTab: (tab: InspectorTab) => void;
};

// Use the rail's target width during motion and when restoring a saved split.
function sidebarSpace(shell: HTMLElement | null | undefined, collapsed: boolean, expandedWidth: number) {
  if (shell && (collapsed || shell.dataset.sidebarLayout === 'drawer')) {
    return Number.parseFloat(getComputedStyle(shell).getPropertyValue('--sidebar-rail-width')) || 0;
  }
  return collapsed ? 0 : expandedWidth;
}

/** Owns workspace geometry and its restore lifecycle; the app supplies navigation and tabs. */
export function useInspectorWorkspace({
  workspaceId = 'shared', splitPage, language, windowMaximized, compactLayout,
  sidebarCollapsed, sidebarWidth, sidebarLocked = false, setSidebarCollapsed: changeSidebar, section, setSection,
  inspectorOpen, setInspectorOpen, inspectorTabs, activeInspectorTab, openInspectorTab, exitPage, interactive = true,
}: InspectorWorkspaceOptions) {
  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    if (!sidebarLocked) changeSidebar(collapsed);
  }, [sidebarLocked, changeSidebar]);
  const [inspectorWidth, setInspectorWidthState] = useState(() => {
    const stored = Number.parseFloat(window.localStorage.getItem('cardbush.inspector_width') ?? '');
    return Number.isFinite(stored) ? Math.max(minimumInspectorWidth, stored) : 620;
  });
  const inspectorWidthRef = useRef(inspectorWidth);
  const preferredWidthRef = useRef(inspectorWidth);
  const geometryId = splitPage ? `page:${splitPage}` : workspaceId;
  const conversationCoverRequested = useInspectorSessionRef(geometryId, false);
  const [inspectorLayout, setInspectorLayout] = useInspectorSessionState<PanelLayout | null>(workspaceId, null);
  const [splitCover, setInspectorCover] = useInspectorSessionState(geometryId, false);
  const [quickInputRequested, setQuickInputOpen] = useInspectorSessionState(workspaceId, false);
  const standalone = Boolean(exitPage);
  const inspectorCover = !standalone && splitCover;
  const { mainStageRef, conversationCovered, splitWidthRef } = useInspectorRecovery({ workspaceId: geometryId, open: inspectorOpen,
    covered: standalone || inspectorCover, width: inspectorWidth, coverRequested: conversationCoverRequested });
  const inspectorControlsVisible = inspectorOpen && (standalone || inspectorCover || conversationCovered);
  const canOpenQuickInput = inspectorControlsVisible && !standalone && !inspectorTabOwnsComposer(activeInspectorTab);
  const quickInputOpen = canOpenQuickInput && quickInputRequested;
  const multiPageRestore = useInspectorSessionRef<{ width: number; sidebar: boolean } | null>(geometryId, null);
  const coverRestore = useInspectorSessionRef<{
    section: AppSection; sidebar: boolean; width: number; open: boolean;
    restoreDockedSidebar?: () => void;
  } | null>(geometryId, null);
  const windowResize = useRef<{ startWidth: number; inspectorWidth: number; preferredWidth: number } | null>(null);
  const resizeContext = useRef({ inspectorOpen, inspectorCover, compactLayout, sidebarCollapsed, sidebarWidth, conversationCoverRequested });
  resizeContext.current = { inspectorOpen, inspectorCover: standalone || inspectorCover, compactLayout, sidebarCollapsed, sidebarWidth, conversationCoverRequested };
  useLayoutEffect(() => {
    const clear = () => {
      windowResize.current = null;
      mainStageRef.current?.parentElement?.classList.remove('inspector-window-resizing');
    };
    const unsubscribe = window.cardbushDesktop?.onWindowResizeGesture?.(gesture => {
      const shell = mainStageRef.current?.parentElement;
      const context = resizeContext.current;
      if (!shell) { clear(); return; }
      if (gesture.phase === 'start') {
        clear();
        const panel = shell.querySelector(':scope > .right-inspector');
        if (!['right', 'top-right', 'bottom-right'].includes(gesture.edge) || !context.inspectorOpen ||
          context.inspectorCover || context.compactLayout || context.conversationCoverRequested.current ||
          !panel || getComputedStyle(panel).position === 'absolute') return;
        const available = gesture.startWidth - (window.innerWidth - shell.clientWidth)
          - sidebarSpace(shell, context.sidebarCollapsed, context.sidebarWidth);
        windowResize.current = {
          startWidth: gesture.startWidth,
          inspectorWidth: fitInspectorSplit(preferredWidthRef.current, available),
          preferredWidth: preferredWidthRef.current,
        };
        shell.classList.add('inspector-window-resizing');
        return;
      }
      const resize = windowResize.current;
      if (!resize) return;
      const preferred = gesture.phase === 'cancel' || Math.abs(gesture.width - resize.startWidth) < 1 ? resize.preferredWidth
        : Math.max(minimumInspectorWidth, Math.round(resize.inspectorWidth + gesture.width - resize.startWidth));
      preferredWidthRef.current = preferred;
      if (gesture.phase === 'end') window.localStorage.setItem('cardbush.inspector_width', String(preferred));
      clear();
      // The ordinary viewport fitting effect handles minimums and overlays.
      setInspectorWidthState(preferred);
    });
    return () => { unsubscribe?.(); clear(); };
  }, [mainStageRef]);
  const setInspectorWidth = useCallback((width: number, keepConversationVisible = false) => {
    const next = Math.min(
      inspectorMaximum(windowMaximized, window.innerWidth),
      Math.max(minimumInspectorWidth, Math.round(width)),
    );
    const shell = mainStageRef.current?.parentElement;
    const available = (shell?.clientWidth ?? window.innerWidth) - sidebarSpace(shell, sidebarCollapsed, sidebarWidth);
    // Only an explicit oversized pane choice may hide the conversation. A
    // viewport change must never turn an ordinary split into a cover by itself.
    conversationCoverRequested.current = !keepConversationVisible && !compactLayout &&
      available >= minimumConversationWidth + minimumInspectorWidth && next > available - minimumConversationWidth;
    preferredWidthRef.current = next;
    inspectorWidthRef.current = next;
    setInspectorWidthState(next);
    window.localStorage.setItem('cardbush.inspector_width', String(next));
  }, [windowMaximized, mainStageRef, sidebarCollapsed, sidebarWidth, compactLayout, conversationCoverRequested]);

  const previousWorkspace = useRef({ coverRestore, multiPageRestore });
  useLayoutEffect(() => {
    const previous = previousWorkspace.current;
    previousWorkspace.current = { coverRestore, multiPageRestore };
    // Preparing a draft changes its ID, but retains the workspace and geometry.
    if (previous.coverRestore === coverRestore) return;
    // Leave the old conversation's cover/layout intact. Only restore shared
    // geometry and dismiss transient input when navigating to another workspace.
    const restore = previous.coverRestore.current ?? previous.multiPageRestore.current;
    setQuickInputOpen(false);
    windowResize.current = null;
    mainStageRef.current?.parentElement?.classList.remove('inspector-window-resizing');
    if (!standalone && inspectorOpen && (inspectorCover || inspectorLayout)) setSidebarCollapsed(true);
    else if (restore) setSidebarCollapsed(restore.sidebar);
    if (!standalone && inspectorLayout && inspectorOpen) setInspectorWidth(window.innerWidth - minimumConversationWidth, true);
    else if (restore) setInspectorWidth(restore.width, true);
  }, [workspaceId, coverRestore, multiPageRestore, inspectorOpen, inspectorCover, inspectorLayout,
    setQuickInputOpen, setSidebarCollapsed, setInspectorWidth, standalone]);
  const exitCover = useCallback((action: 'back' | 'split') => {
    setInspectorCover(false); setQuickInputOpen(false);
    const previous = coverRestore.current; coverRestore.current = null;
    const shell = mainStageRef.current?.parentElement;
    if (action === 'split') {
      // Opening a task can reveal and cover the inspector in the same render.
      // An explicit split keeps that task open regardless of the prior visibility.
      if (!sidebarLocked) previous?.restoreDockedSidebar?.();
      if (shell?.dataset.sidebarLayout === 'drawer') setSidebarCollapsed(true);
      const width = previous?.open ? previous.width : splitWidthRef.current ?? previous?.width ?? 620;
      setInspectorWidth(width, true);
      return;
    }
    if (previous) { setSidebarCollapsed(previous.sidebar); setSection(previous.section); }
    const collapsed = !sidebarLocked && (previous?.sidebar ?? sidebarCollapsed);
    const available = (shell?.clientWidth ?? window.innerWidth) - sidebarSpace(shell, collapsed, sidebarWidth);
    const maximum = available - minimumConversationWidth;
    if (previous?.open === false || compactLayout || maximum < minimumInspectorWidth) {
      setInspectorOpen(false);
    } else {
      setInspectorWidth(Math.min(previous?.width ?? splitWidthRef.current ?? 620, maximum), true);
    }
  }, [setSidebarCollapsed, setSection, sidebarLocked, sidebarCollapsed, sidebarWidth, compactLayout, setInspectorOpen, setInspectorWidth, mainStageRef, splitWidthRef, coverRestore, setInspectorCover, setQuickInputOpen]);
  const leaveInspectorCover = useCallback(() => exitCover('back'), [exitCover]);
  const returnFromInspector = exitPage ?? leaveInspectorCover;
  const inspectorViewAction: InspectorViewAction = exitPage
    ? { kind: 'back', onClick: exitPage }
    : { kind: 'split', onClick: () => exitCover('split') };
  const revealConversation = useCallback(() => {
    if (standalone) { setSection(section); return; }
    if (inspectorControlsVisible) {
      leaveInspectorCover();
    } else if (inspectorOpen) {
      const shell = mainStageRef.current?.parentElement;
      const available = (shell?.clientWidth ?? window.innerWidth) - sidebarSpace(shell, sidebarCollapsed, sidebarWidth);
      if (compactLayout || available < minimumConversationWidth + minimumInspectorWidth) {
        setInspectorOpen(false);
      }
    }
    if (compactLayout) setSidebarCollapsed(true);
    // Quick input may have selected a conversation since cover mode opened.
    // Its status opens that current conversation, not the previous app section.
    setSection(section);
  }, [inspectorControlsVisible, leaveInspectorCover, inspectorOpen, mainStageRef,
    compactLayout, sidebarCollapsed, sidebarWidth, setInspectorOpen, setSidebarCollapsed, section, setSection, standalone]);
  const enterInspectorCover = useCallback(() => {
    // useCompactSidebar binds its setter to either the dock or the drawer.
    // Restore the dock we collapsed even if the window has since narrowed.
    const drawer = mainStageRef.current?.parentElement?.dataset.sidebarLayout === 'drawer';
    coverRestore.current ??= {
      section, open: inspectorOpen, sidebar: sidebarCollapsed,
      width: conversationCovered ? splitWidthRef.current ?? 620 : inspectorWidthRef.current,
      restoreDockedSidebar: drawer ? undefined : () => setSidebarCollapsed(sidebarCollapsed),
    };
    setInspectorCover(true); setSidebarCollapsed(true); setInspectorOpen(true);
  }, [section, inspectorOpen, sidebarCollapsed, setSidebarCollapsed, setInspectorOpen, conversationCovered, splitWidthRef, coverRestore, setInspectorCover, mainStageRef]);
  const leaveMultiPage = useCallback(() => {
    setInspectorLayout(null);
    const previous = multiPageRestore.current; multiPageRestore.current = null;
    if (!standalone && previous) { setInspectorWidth(previous.width, true); if (!coverRestore.current) setSidebarCollapsed(previous.sidebar); }
  }, [standalone, setInspectorWidth, setSidebarCollapsed, setInspectorLayout, multiPageRestore, coverRestore]);
  const showPanelLayout = (layout: PanelLayout | null) => {
    setInspectorLayout(layout);
    if (standalone) return;
    multiPageRestore.current ??= { width: inspectorWidthRef.current, sidebar: sidebarCollapsed };
    setSidebarCollapsed(true); setInspectorOpen(true);
    setInspectorWidth(window.innerWidth - minimumConversationWidth, true);
  };
  const toggleMultiPage = () => {
    if (inspectorLayout) { leaveMultiPage(); return; }
    const initial = [activeInspectorTab, ...inspectorTabs.filter(tab => tab.id !== activeInspectorTab?.id)].filter((tab): tab is InspectorTab => Boolean(tab)).slice(0, 2);
    while (initial.length < 2) {
      const tab: InspectorResourceTab = { id: `browser:${crypto.randomUUID()}`, kind: 'resource', detail: { target: 'about:blank', title: uiText(language)('useInspectorWorkspace.newPage') } };
      openInspectorTab(tab); initial.push(tab);
    }
    showPanelLayout(initial.reduce<PanelLayout | null>((tree, tab) => addPanel(tree, tab.id), null));
  };
  const openMultiPage = (tabs: InspectorTab[], layout: PanelLayout) => {
    // Open/select together before reconciling the tree, so the previously active
    // tab cannot accidentally become an extra pane in the restored layout.
    for (const tab of tabs) openInspectorTab(tab);
    showPanelLayout(layout);
  };
  useEffect(() => {
    if (!inspectorLayout) return;
    const available = new Set(inspectorTabs.map(tab => tab.id));
    let next = retainPanels(inspectorLayout, available);
    if (activeInspectorTab && !panelIds(next).includes(activeInspectorTab.id)) next = addPanel(next, activeInspectorTab.id);
    if (panelIds(next).length < 2) { leaveMultiPage(); return; }
    if (JSON.stringify(next) !== JSON.stringify(inspectorLayout)) setInspectorLayout(next);
  }, [inspectorTabs, activeInspectorTab, inspectorLayout, leaveMultiPage, setInspectorLayout]);
  useEffect(() => { if (!inspectorOpen && inspectorCover) leaveInspectorCover(); }, [inspectorOpen, inspectorCover, leaveInspectorCover]);
  useEffect(() => {
    if (!canOpenQuickInput && quickInputRequested) setQuickInputOpen(false);
    if (!inspectorControlsVisible || !interactive) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || hasOpenModal()) return;
      event.preventDefault();
      if (inspectorCover && !sidebarLocked && !sidebarCollapsed) { setSidebarCollapsed(true); return; }
      if (quickInputOpen) setQuickInputOpen(false); else returnFromInspector();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [inspectorControlsVisible, canOpenQuickInput, quickInputRequested, quickInputOpen, returnFromInspector, interactive, inspectorCover, sidebarLocked, sidebarCollapsed, setSidebarCollapsed, setQuickInputOpen]);

  const dismissQuickInput = useCallback(() => setQuickInputOpen(false), [setQuickInputOpen]);
  useQuickInputDismiss(inspectorControlsVisible && quickInputOpen, dismissQuickInput);

  useLayoutEffect(() => {
    const shell = mainStageRef.current?.parentElement;
    if (!shell || !inspectorOpen || inspectorCover || standalone) return;
    const fit = () => {
      if (document.body.classList.contains('right-inspector-resizing') ||
        document.body.classList.contains('sidebar-resizing')) return;
      const panel = shell.querySelector(':scope > .right-inspector');
      const available = shell.clientWidth - sidebarSpace(shell, sidebarCollapsed, sidebarWidth);
      const resize = windowResize.current;
      if (resize) {
        // Right-edge drags allocate their width delta to the inspector, keeping
        // the conversation boundary fixed until the inspector reaches its minimum.
        preferredWidthRef.current = Math.abs(window.innerWidth - resize.startWidth) < 1 ? resize.preferredWidth
          : Math.max(minimumInspectorWidth, Math.round(resize.inspectorWidth + window.innerWidth - resize.startWidth));
      }
      const next = conversationCoverRequested.current && available >= minimumInspectorWidth + minimumConversationWidth
        ? available : fitInspectorSplit(preferredWidthRef.current, available);
      // Ordinary viewport changes (including maximize/restore) only fit the
      // preferred width. A native right-edge gesture explicitly adjusts it.
      inspectorWidthRef.current = next;
      if (resize && panel instanceof HTMLElement) panel.style.setProperty('--right-inspector-width', `${next}px`);
      setInspectorWidthState(current => current === next ? current : next);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(shell);
    window.addEventListener('resize', fit);
    return () => { observer.disconnect(); window.removeEventListener('resize', fit); };
  }, [inspectorOpen, inspectorCover, standalone, inspectorWidth, sidebarCollapsed, sidebarWidth, sidebarLocked, compactLayout, mainStageRef, conversationCoverRequested]);
  return {
    inspectorWidth, setInspectorWidth, inspectorLayout, setInspectorLayout,
    inspectorCover, enterInspectorCover, returnFromInspector, inspectorViewAction, revealConversation,
    mainStageRef, conversationCovered, inspectorControlsVisible,
    canOpenQuickInput, quickInputOpen, setQuickInputOpen, toggleMultiPage, openMultiPage,
  };
}
