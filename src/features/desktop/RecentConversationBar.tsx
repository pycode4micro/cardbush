import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { AppLanguage } from '../../types';
import { RecentConversationBarView, NotificationListView } from './RecentConversationBarView';
import type { WorkspaceNotice } from './workspaceNotifications';
import './recentConversationBar.css';

type Props = {
  actions?: ReactNode;
  language: AppLanguage;
  notices: WorkspaceNotice[]; openNotice(notice: WorkspaceNotice): void;
};

export function RecentConversationBar({ actions, language, notices, openNotice }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [present, setPresent] = useState(false);
  const toggleVersion = useRef(0);
  const panel = useRef<HTMLElement>(null);
  const id = useId();
  useEffect(() => {
    // The native popover handles clicks in this document. Guest pages and other
    // windows receive their own input, so also observe those focus changes.
    const drawer = panel.current;
    const dismiss = () => drawer?.hidePopover();
    const openWorkspaceTool = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('.window-chat-actions button')) dismiss();
    };
    // Portal actions can move or unmount during their own click handler.
    drawer?.addEventListener('click', openWorkspaceTool, true);
    const offGuest = window.cardbushDesktop?.onInspectorGuestActivated?.(dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      offGuest?.();
      drawer?.removeEventListener('click', openWorkspaceTool, true);
      window.removeEventListener('blur', dismiss);
    };
  }, []);
  const togglePanel = (open: boolean) => {
    const version = ++toggleVersion.current;
    setExpanded(open);
    if (open) { setPresent(true); return; }
    // Keep the current list visible until the native popover has slid out of the top layer.
    const finish = () => {
      if (version !== toggleVersion.current || !panel.current || panel.current.matches(':popover-open')) return;
      setPresent(false);
    };
    const animations = panel.current?.getAnimations();
    if (animations?.length) void Promise.allSettled(animations.map(animation => animation.finished)).then(finish);
    else finish();
  };
  return <RecentConversationBarView actions={actions} language={language} panelId={id}
    panelRef={panel} expanded={expanded} unread={notices.length}
    onToggle={togglePanel}>
    {present && <NotificationListView notices={notices} language={language}
      open={notice => { panel.current?.hidePopover(); openNotice(notice); }}/>}
  </RecentConversationBarView>;
}
