import { uiText, type MessageKey } from '../../i18n';
import type { WindowMenuAction } from '../../../electron/windowMenu';
import type { AppLanguage } from '../../types';
import type { ShortcutId } from '../shortcuts/keyboardShortcuts';
import { homepage } from '../../../package.json';

export type WindowMenuItem = {
  id: string; label: string; shortcut?: ShortcutId; keyLabel?: string;
  /** Search and recent-chat navigation also work without a title bar. */
  shortcutHandledElsewhere?: boolean;
  forwardFromPreview?: boolean;
  disabled?: boolean; checked?: boolean; nativeAction?: WindowMenuAction;
  onSelect?: () => void | Promise<unknown>; children?: WindowMenuEntry[];
};
export type WindowMenuEntry = WindowMenuItem | { separator: true };
type Actions = {
  newConversation: () => void; openProject?: () => void; openFiles?: () => void;
  openSettings: () => void; showShortcuts: () => void; openDiagnostics: () => void;
  openPlugins?: () => void; openAutomations?: () => void;
  toggleSidebar: () => void; toggleSidebarLock?: () => void;
  toggleInspector: () => void; search: () => void;
  openBrowser: () => void; focusBrowserAddress?: () => void; reloadBrowser?: () => void; selectRegion?: () => void;
  openReview?: () => void; openHistory?: () => void; openShadow?: () => void;
  previousConversation?: () => void; forward?: () => void;
};

/** Menu items route to existing application actions; no parallel command backend. */
export function applicationMenus(language: AppLanguage, actions: Actions, state: {
  sidebarVisible: boolean; sidebarLocked?: boolean; inspectorVisible: boolean; native: boolean; externalLinks: boolean;
}): WindowMenuItem[] {
  const separator = { separator: true } as const;
  const item = (id: string, message: MessageKey, onSelect?: WindowMenuItem['onSelect'], shortcut?: ShortcutId,
    extra: Partial<WindowMenuItem> = {}): WindowMenuItem =>
    ({ id, label: uiText(language)(message), onSelect, shortcut, disabled: !onSelect, ...extra });
  const native = (id: WindowMenuAction, message: MessageKey, shortcut?: ShortcutId, keyLabel?: string): WindowMenuItem =>
    ({ id, label: uiText(language)(message), nativeAction: id, shortcut, keyLabel, disabled: !state.native });
  const external = (id: string, message: MessageKey, suffix: string) => item(id, message,
    state.externalLinks ? () => window.cardbushDesktop?.openExternal(homepage + suffix) : undefined);
  return [
    { id: 'file', label: uiText(language)('reviewCommentModel.file'), children: [
      item('newConversation', 'conversationSearchDialog.newChat', actions.newConversation, 'newConversation'), separator,
      { id: 'applications', label: uiText(language)('composer.applications'), children: [
        item('openPlugins', 'appCenterModel.plugins', actions.openPlugins, 'openPlugins'),
        item('openAutomations', 'desktop.events', actions.openAutomations, 'openAutomations'),
      ] }, separator,
      item('openProject', 'applicationMenus.open_folder', actions.openProject, 'openProject'),
      item('openFiles', 'applicationMenus.open_files', actions.openFiles, 'openFiles'), separator,
      native('close', 'keyboardShortcuts.closeWindow', 'closeWindow'),
      native('quit', 'keyboardShortcuts.quitCardbush', 'quitApp'),
    ] },
    { id: 'edit', label: uiText(language)('common.edit'), children: [
      native('undo', 'applicationMenus.undo', undefined, 'Ctrl + Z'),
      native('redo', 'applicationMenus.redo', undefined, 'Ctrl + Y'), separator,
      native('cut', 'applicationMenus.cut', undefined, 'Ctrl + X'),
      native('copy', 'messageBubble.copy', undefined, 'Ctrl + C'),
      native('paste', 'applicationMenus.paste', undefined, 'Ctrl + V'),
      native('delete', 'appCenter.delete'), separator,
      native('selectAll', 'applicationMenus.select_all', undefined, 'Ctrl + A'), separator,
      item('openSettings', 'common.settings', actions.openSettings, 'openSettings'),
    ] },
    { id: 'view', label: uiText(language)('applicationMenus.view'), children: [
      item('toggleSidebar', 'keyboardShortcuts.toggleSidebar', actions.toggleSidebar, 'toggleSidebar', { checked: state.sidebarVisible }),
      ...(actions.toggleSidebarLock ? [item('toggleSidebarLock', 'applicationMenus.lockSidebar', actions.toggleSidebarLock,
        undefined, { checked: !!state.sidebarLocked })] : []),
      item('toggleInspector', 'keyboardShortcuts.toggleRightSidebar', actions.toggleInspector, 'toggleInspector', { checked: state.inspectorVisible }),
      ...(actions.selectRegion ? [item('selectRegion', 'app.selectARegionForAi', actions.selectRegion, 'selectRegion', { forwardFromPreview: true })] : []),
      item('openReview', 'keyboardShortcuts.openReview', actions.openReview, 'openReview'),
      item('openHistory', 'applicationMenus.view_conversation_history', actions.openHistory),
      item('openShadow', 'keyboardShortcuts.openShadowChat', actions.openShadow, 'openShadow'), separator,
      { id: 'browser', label: uiText(language)('settingsNavigation.browser'), children: [
        item('openBrowser', 'applicationMenus.open_browser_tab', actions.openBrowser, 'openBrowser'),
        item('focusBrowserAddress', 'keyboardShortcuts.focusBrowserAddress', actions.focusBrowserAddress, 'focusBrowserAddress'),
        item('reloadBrowser', 'keyboardShortcuts.reloadPage', actions.reloadBrowser, 'reloadBrowser'),
      ] }, separator,
      item('search', 'applicationMenus.find', actions.search, 'searchConversations', { shortcutHandledElsewhere: true }),
      item('previousConversation', 'keyboardShortcuts.switchToPreviousChat', actions.previousConversation, 'previousConversation', { shortcutHandledElsewhere: true }),
      item('forward', 'app.forward', actions.forward, 'navigateForward', { shortcutHandledElsewhere: true }), separator,
      native('zoomIn', 'image.zoomInHint', 'appZoomIn'),
      native('zoomOut', 'image.zoomOutHint', 'appZoomOut'),
      native('resetZoom', 'applicationMenus.actual_size', 'appZoomReset'), separator,
      native('toggleFullscreen', 'keyboardShortcuts.toggleFullScreen', 'toggleFullscreen'),
    ] },
    { id: 'help', label: uiText(language)('applicationMenus.help'), children: [
      external('documentation', 'applicationMenus.documentation', '#readme'),
      item('showShortcuts', 'keyboardShortcuts.showKeyboardShortcuts', actions.showShortcuts, 'showShortcuts'), separator,
      item('diagnostics', 'applicationMenus.diagnostics_and_about', actions.openDiagnostics),
      external('feedback', 'applicationMenus.feedback', '/issues/new'),
      external('releases', 'applicationMenus.view_releases', '/releases'),
    ] },
  ];
}

export function windowMenuItems(entries: WindowMenuEntry[]): WindowMenuItem[] {
  return entries.flatMap(entry => 'separator' in entry ? [] : [entry, ...windowMenuItems(entry.children ?? [])]);
}
