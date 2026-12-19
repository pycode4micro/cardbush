import { WindowBackTarget } from './features/navigation/WindowBackTarget';
import { usePageEntrance } from './features/navigation/usePageEntrance';
import type { SettingsPage } from './features/settings/settingsNavigation';
import { ProfileCenter } from './features/profile/ProfileCenter';
import { AssistantEventConnection } from './features/assistant/events/AssistantEventConnection';
import { UiLanguageProvider } from './i18n/react';
import { uiText } from './i18n';
import { ApplicationVoiceHost } from './features/voice/VoiceConversation';
import { AssistantView } from './features/assistant/AssistantView';
import { useAssistantProfile } from './features/assistant/assistantProfile';
import { PERSONAL_ASSISTANT_SESSION } from '@cardbush/bush-protocol';
import { useAssistantModel } from './features/assistant/useAssistantModel';
import { useAssistantPermissions } from './features/assistant/assistantPermissions';
import {
  APPEARANCE_STORAGE_KEY,
  appearanceVariables,
  normalizeAppearance,
} from './features/appearance/appearancePreferences';
import { useAppearanceManagement } from './features/appearance/useAppearanceManagement';
import { useAppearanceRuntime } from './features/appearance/useAppearanceRuntime';
import { pickWorkspace } from './features/ssh/WorkspaceLocationPicker';
import './features/agents/agents.css';
import { withWorkspaceReference } from './shared/promptReferences';
import { recentReviewTurns } from './features/sidebar/reviewModel';
import { InspectorViewButton, InspectorTabStrip } from './features/inspector/InspectorTabStrip';
import { InspectorTabLock } from './features/inspector/InspectorTabLock';
import type { RegionConversation } from './features/inspector/InspectorRegionSelection';
import { InspectorRegionButton } from './features/inspector/InspectorRegionButton';
import { RegionConversationContext } from './features/inspector/RegionConversationContext';
import { submissionReceipt } from './shared/submissionReceipt';
import { BrowserTabAudioButton } from './features/browser/BrowserTabAudioButton';
import { BrowserSiteIcon } from './features/browser/BrowserSiteIcon';
import { useBrowserTabReferences } from './features/browser/useBrowserTabReferences';
import { openBrowserTabReference } from './features/browser/browserTabReferences';
import { newBrowserTab } from './features/browser/browserStartPage';
import { BrowserMenu } from './features/browser/BrowserMenu';
import { BrowserInstallButton } from './features/browser/BrowserInstallButton';
import { appendReviewCommentsToDraft, emptyReviewComments, type ReviewCommentState } from './features/sidebar/reviewCommentModel';
import { McpUserRequests } from './features/plugins/McpUserRequests';
import { ApplicationLauncher } from './features/appCenter/ApplicationLauncher';
import { SidebarApplications } from './features/sidebar/SidebarApplications';
import { requestPluginApplication } from './features/plugins/pluginNavigationRequests';
import { PageNavigationContext, PageNavigationScope, usePageNavigation } from './features/navigation/PageNavigation';
import { splitPage, type AppPage, type HomePage, type WorkspaceDestination } from './features/navigation/appPage';
import { DesktopCollection } from './features/desktop/DesktopCollection';
import { useTaskbarUnread } from './features/desktop/useTaskbarUnread';
import { VisitedFeaturePages } from './features/navigation/VisitedFeaturePages';
import { GlobalTooltip } from './components/GlobalTooltip';
import { DEFAULT_MAX_CONTEXT_TOKENS } from '@cardbush/bush-product-agent';
import { useCapabilityCatalogRefresh } from './hooks/useCapabilityCatalogRefresh';
import {
  Bot,
  UsersRound,
  Blocks,
  Clipboard,
  Clock3,
  ExternalLink,
  FileText,
  Globe,
  PanelRightClose,
  RefreshCw,
  Save,
  X,
} from 'lucide-react';
import {
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  defaultBackendCapabilities,
  fetchBackendCapabilities,
  fetchBackendReadiness,
  forkConversation,
  fetchSkills,
  isRuntimeWorkspaceSnapshotUnavailableError,
  revertSessionWorkspaceChanges,
  restoreSessionWorkspaceChanges,
  saveModelReasoning,
} from './backend/api';
import { useCardbushChat } from './hooks/useCardbushChat';
import { showUiError } from './shared/showUiError';
import {
  normalizeChatMessagesForDisplay,
} from './features/chatMessages/transcript/messageProjection';
import { useInspectorPresence } from './hooks/useSoftPanelPresence';
import { useCompactSidebar } from './hooks/useCompactSidebar';
import { CompactSidebarBackdrop } from './components/CompactSidebarBackdrop';
import { useInspectorTabStrip } from './hooks/useInspectorTabStrip';
import { ConversationInspectorContext, ConversationInspectorOutlet, useConversationInspectorActions, useConversationInspectorOutlets } from './features/inspector/ConversationInspector';
import { openCanvasFile, useCanvasSessionId as useCreationSessionId } from './features/creationCanvas/canvasStore';
import { canvasErrorMessage } from './features/creationCanvas/canvasErrors';
import type { CreationInspectorContext } from './features/mdPresentation/CreationConversation';
import { useInspectorTabs } from './hooks/useInspectorTabs';
import { DocumentReadingProvider, DocumentReadingSelect } from './features/inspector/DocumentReading';
import { localInspectorWorkspace, PERSONAL_TAB_WORKSPACE } from './features/inspector/inspectorSessions';
import { inspectorBrowserReferences } from './features/composer/ComposerReferenceContext';
import { useInspectorBrowserActions } from './features/inspector/useInspectorBrowserActions';
import { ConversationExtractionProvider } from './features/chat/ConversationExtraction';
import { workSummaryInspectorTab, type InspectorTab, type InspectorReviewTab } from './features/inspector/inspectorTabs';
import { useOutsideDismiss } from './hooks/useOutsideDismiss';
import { createPortal } from 'react-dom';
import { SidebarResizer } from './components/SidebarResizer';
import { RightInspectorResizer } from './components/RightInspectorResizer';
import { WindowSidebarToggle } from './components/WindowSidebarToggle';
import { WindowFrame } from './components/WindowFrame';
import { WorkspaceChatNavigation } from './features/sidebar/WorkspaceChatNavigation';
import { RecentConversationBar } from './features/desktop/RecentConversationBar';
import { WindowConversationBar } from './features/desktop/WindowConversationBar';
import { AssistantStageButton } from './features/desktop/AssistantStageButton';
import { quickInputState } from './features/composer/quickInputState';
import { conversationDisplayTitle } from './shared/conversationTitle';
import { applicationMenus } from './features/windowMenu/applicationMenus';
import { InspectorWidgetsPage } from './features/inspector/InspectorWidgetsPage';
import { InspectorActions } from './features/inspector/InspectorActions';
import { InspectorTabPages } from './features/inspector/InspectorTabPages';
import { BrowserBookmarkButton } from './features/inspector/BrowserBookmarkButton';
import { InspectorPageDialog } from './features/inspector/InspectorPageDialog';
import { InspectorLayoutDialog } from './features/inspector/InspectorLayoutDialog';
import { captureInspectorLayout, restoreInspectorLayout, type InspectorLayoutSnapshot, type SavedInspectorLayout } from './features/inspector/savedInspectorLayouts';
import { InspectorTileFrame } from './features/inspector/InspectorTileFrame';
import { inspectorHistoryActions, InspectorHistoryButtons } from './features/inspector/InspectorHistoryButtons';
import {
  panelIds,
  panelRects,
  resizePanelSplit,
  swapPanels,
} from './features/inspector/panelLayout';
import { ComposerPortalContext } from './features/composer/ComposerPortalContext';
import { HtmlComponentContext, type HtmlComponentHost } from './features/components/HtmlComponentContext';
import { dispatchComponentMessage } from './features/components/dispatchComponentMessage';
import './features/inspector/inspectorWorkspace.css';
import { ConversationEventInbox, ConversationEventToast } from './features/automations/ConversationEventInbox';
import type { ConversationEventResult } from './features/automations/conversationEventResults';
import type { WorkspaceNotice } from './features/desktop/workspaceNotifications';
import { WorkSummaryInspector } from './features/chat/WorkSummaryInspector';
import {
  changeRootForConversation,
  conversationProjectDir as conversationProjectRoot,
  conversationWorkspaceRoot,
} from './features/conversationWorkspace';
import {
  conversationMatchesScope,
  conversationProjectId,
  conversationProjectPathAliases,
} from './features/conversationScope';
import {
  ChatSidebar,
  ConversationChangeDialog,
  type ProjectAction,
} from './features/sidebar';
import { refreshTeamWorkspace, useTeamChoices } from './features/team/teamWorkspaceStore';
import { NativeTeamSidebar } from './features/team/TeamSidebar';
import { CanvasSidebar } from './features/creationCanvas/CanvasSidebar';
import { basename, fileUrl, samePath } from './shared/localPaths';
import {
  themeAccentColor,
  themeClassNames,
} from './features/appearance/themeRuntime';
import type { WallpaperAccent } from '../electron/windowAppearance';
import { useWindowAppearance, readWindowMaterialPreference, WINDOW_MATERIAL_STORAGE_KEY, type WindowMaterialPreference } from './features/appearance/windowAppearance';
import { useVisualThemeContext } from './features/appearance/useVisualThemeContext';
import { ConversationSearchDialog } from './features/search/ConversationSearchDialog';
import { useConversationSearch } from './features/search/useConversationSearch';
import { usePreviousConversationShortcut } from './features/shortcuts/usePreviousConversationShortcut';
import {
  changeReportsFromMessages,
  serializeToolChangeReport,
  type ConversationChangeReport,
} from './features/tools';
import { ShadowCloneIcon } from './components/ShadowCloneIcon';
import { ChildThreadIcon } from './features/subagents/ChildThreadIcon';
import { WorkspaceChangeStateContext, readLegacyRevertKeys, saveLegacyRevertKeys, workspaceChangeKey, workspaceChangeReverted } from './features/tools/WorkspaceChangeStateContext';
import { ImageGalleryProvider } from './features/chatMessages/ImageGalleryContext';
import { ShadowWindow, type ShadowConversationContext } from './ShadowWindow';
import {
  OPEN_INSPECTOR_EVENT,
  type InspectorOpenDetail,
} from './features/inspector/inspectorEvents';
import {
  OPEN_WORK_SUMMARY_INSPECTOR_EVENT,
  type WorkSummaryInspectorDetail,
} from './features/subagents/subagentObservabilityEvents';
import {
  type AppLanguage,
  type AppLanguageMode,
  type AppSection,
  type AppSettingsState,
  type BackendCapabilities,
  type ChatMessage,
  type ConversationSummary,
  type RuntimeAssetCategory,
  type ProjectItem,
  type ThemePreference,
  SUBAGENT_DISPATCH_EVENT_PROTOCOL,
} from './types';
import {
  installUiLongTaskObserver,
  setUiPerformanceActiveSession,
} from './shared/uiPerformanceTrace';
import { cssEscape } from './shared/cssEscape';
import { useRuntimeStartupStatus } from './shared/useRuntimeStartupStatus';
import { ChatPanel } from './features/chat/ChatPanel';
import {
  inspectorResourceTab,
  unusedInspectorStart,
  localCanvasFilePath,
  isInspectorBrowserTarget,
  inspectorTabLabel,
  inspectorSource,
} from './features/inspector/inspectorTargets';
import {
  type InspectorNavigationState,
  type InspectorWebviewHandle,
  InspectorWebview,
} from './features/inspector/InspectorWebview';
import { DeferredModuleNotice, recoverableLazy } from './shared/recoverableLazy';
import { TaskWorkspaceBar } from './features/chat/TaskWorkspaceBar';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { CopyToastHost } from './components/CopyToastHost';
import { readInitialThemePreference, resolveTheme, systemPrefersDark } from './features/appearance/themePreferences';
import { useInspectorWorkspace } from './features/inspector/useInspectorWorkspace';
import { InspectorQuickInput } from './features/inspector/InspectorCoverControls';
import { useInspectorCoverMenu } from './features/inspector/useInspectorCoverMenu';
import { FeaturePanel } from './features/panels/FeaturePanel';
import { normalizeAppSettings, persistAppSettings } from './features/settings/appSettingsStore';
import { useAppSettings } from './features/settings/useAppSettings';
import { clampSidebarWidth, persistDisabledSkillNames, persistVisualInputEnabled, readDisabledSkillNames, readInitialLanguageMode, readInitialSidebarWidth, readSystemLanguage, readVisualInputEnabled, resolveAppLanguage } from './features/settings/localPreferences';
import { useLocalModelCatalog } from './features/settings/useLocalModelCatalog';
import { ProjectRenameDialog } from './features/sidebar/ProjectRenameDialog';
import { persistProjectItems, readProjectItems, stableProjectId } from './features/sidebar/projectStore';


let settingsViewModulePromise: Promise<typeof import('./features/SettingsView')> | null = null;

function loadSettingsViewModule() {
  settingsViewModulePromise ??= import('./features/SettingsView').catch(error => {
    settingsViewModulePromise = null;
    throw error;
  });
  return settingsViewModulePromise;
}

const LazySettingsView = recoverableLazy('settings', async () => {
  const module = await loadSettingsViewModule();
  return { default: module.SettingsView };
}, (props, retry) => <SettingsModuleFallback {...props} retry={retry} />);

function SettingsModuleFallback({ active, obscured, onReady, language, retry }: {
  active: boolean;
  obscured?: boolean;
  onReady: () => void;
  language: AppLanguage;
  retry: () => void;
}) {
  useEffect(onReady, [onReady]);
  return <section className={`settings-shell${active ? '' : ' settings-inactive'}`} aria-hidden={!active || obscured} inert={!active || obscured}>
    <section className="settings-content">
      <DeferredModuleNotice language={language} retry={retry} />
    </section>
  </section>;
}

type InspectorTabContextMenuState = {
  tabId: string;
  x: number;
  y: number;
};

export function App() {
  return (
    <AppErrorBoundary>
      <CardbushApp />
    </AppErrorBoundary>
  );
}

function CardbushApp() {
  const conversationSearch = useConversationSearch();
  const runtimeStartup = useRuntimeStartupStatus();
  const [themePreference, setThemePreferenceState] =
    useState<ThemePreference>(() => readInitialThemePreference());
  const [windowMaterial, setWindowMaterialState] = useState(readWindowMaterialPreference);
  const setWindowMaterial = useCallback((value: WindowMaterialPreference) => {
    localStorage.setItem(WINDOW_MATERIAL_STORAGE_KEY, value);
    setWindowMaterialState(value);
  }, []);
  const [systemDark, setSystemDark] = useState(() => systemPrefersDark());
  const [languageMode, setLanguageModeState] = useState<AppLanguageMode>(() =>
    readInitialLanguageMode(),
  );
  const [systemLanguage, setSystemLanguage] = useState<AppLanguage>(() =>
    readSystemLanguage(),
  );
  const [appSettings, setAppSettings] = useAppSettings();
  const requestedWorkspace = new URLSearchParams(window.location.search).get('workspace');
  const [destination, setSection] = useState<WorkspaceDestination>(requestedWorkspace === 'team' ? requestedWorkspace : 'assistant');
  const workspacePage = destination === 'tabs';
  const section = workspacePage ? 'home' : destination;
  const [homePage, setHomePage] = useState<HomePage>({ kind: 'projects' });
  const homeShowsProjects = homePage.kind === 'projects' || homePage.kind === 'project';
  const { compactLayout, drawerLayout, sidebarCollapsed, setSidebarCollapsed, sidebarLocked, toggleSidebarLock, dismissDrawer } = useCompactSidebar();
  const [sidebarWidth, setSidebarWidthState] = useState(() =>
    readInitialSidebarWidth(),
  );
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(requestedWorkspace === 'settings');
  const conversationTitlebar = !settingsOpen && (destination === 'assistant' || destination === 'chat') ? destination : undefined;
  const [conversationPromptFocus, setConversationPromptFocus] = useState(0);
  const [settingsMounted, setSettingsMounted] = useState(requestedWorkspace === 'settings');
  const [settingsReady, setSettingsReady] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] =
    useState<SettingsPage>('overview');
  const [settingsPluginTab, setSettingsPluginTab] = useState<'plugins' | 'skills'>('plugins');
  const [projectItems, setProjectItems] = useState<ProjectItem[]>(readProjectItems);
  const [projectRenameTarget, setProjectRenameTarget] = useState<ProjectItem | null>(null);
  const [wallpaperAccent, setWallpaperAccent] = useState<WallpaperAccent | null>(null);
  const [draftsByConversation, setDraftsByConversation] = useState<Record<string, string>>({});
  const [reviewCommentsByConversation, setReviewCommentsByConversation] = useState<Record<string, ReviewCommentState>>({});
  const [disabledSkillNames, setDisabledSkillNames] = useState<Set<string>>(
    readDisabledSkillNames,
  );
  const [visualInputEnabledSetting, setVisualInputEnabledSetting] = useState(
    readVisualInputEnabled,
  );

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void window.cardbushDesktop?.isMaximized?.().then((value) => {
        if (active) setWindowMaximized(Boolean(value));
      }).catch(() => undefined);
    };
    refresh();
    window.addEventListener('resize', refresh);
    return () => {
      active = false;
      window.removeEventListener('resize', refresh);
    };
  }, []);
  const [backendCapabilities, setBackendCapabilities] =
    useState<BackendCapabilities>(defaultBackendCapabilities);
  useCapabilityCatalogRefresh(useCallback(async isCurrent => {
    const capabilities = await fetchBackendCapabilities();
    if (isCurrent()) setBackendCapabilities(capabilities);
  }, []), { enabled: runtimeStartup.phase === 'ready', initial: true });
  const projectItemsRef = useRef(projectItems);
  const theme = resolveTheme(themePreference, systemDark);
  const appearance = useMemo(() => normalizeAppearance(appSettings.appearance), [appSettings.appearance]);
  useAppearanceRuntime(appearance);
  useEffect(() => {
    // Also persist migration from retired themes and the former global font.
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(appearance));
    localStorage.setItem('cardbush_theme_mode', themePreference);
  }, [appearance, themePreference]);
  const language = resolveAppLanguage(languageMode, systemLanguage);
  const importedThemeVariables = useMemo(
    () => appearanceVariables(appearance, theme, appSettings.importedThemeStyle, appSettings.font.family),
    [appearance, theme, appSettings.importedThemeStyle, appSettings.font.family],
  );
  const shadowAccentColor =
    String(importedThemeVariables['--accent'] ?? themeAccentColor(theme));

  const pendingAppearance = useWindowAppearance(theme, themePreference, windowMaterial,
    importedThemeVariables['--text'] as string | undefined,
    importedThemeVariables['--bg'] as string | undefined);
  useVisualThemeContext(theme, themePreference);

  useEffect(() => {
    document.documentElement.lang = language;
    void window.cardbushDesktop?.setUiLanguage?.(language).catch(error => console.warn('Native UI language update failed', error));
  }, [language]);

  const { ready: modelConfigSyncReady, availableModels, defaultModelId: backendDefaultModelId,
    setDefaultModelId: setBackendDefaultModelId } = useLocalModelCatalog(appSettings.managedModelConfigs, setAppSettings);
  const visualInputAvailable = backendCapabilities.standardImageInputTool;
  const visualInputEnabled = visualInputAvailable && visualInputEnabledSetting;
  const browserPrivacyModeEnabled =
    backendCapabilities.browserPrivacyMode && appSettings.browser.privacyMode;
  const reasoningTraceVisible =
    backendCapabilities.reasoningStream && appSettings.thinking.visible;
  const teamWorkspace = useTeamChoices(backendCapabilities.teamMode);
  useEffect(() => {
    if (backendCapabilities.teamMode) void refreshTeamWorkspace();
    else if (section === 'team') setSection('chat');
  }, [backendCapabilities.teamMode, section]);
  const assistantModel = useAssistantModel(availableModels, backendDefaultModelId, saveModelReasoning, language);
  const assistantPermissions = useAssistantPermissions();
  const chat = useCardbushChat(appSettings.managedModelConfigs, availableModels, {
    defaultModelId: backendDefaultModelId,
    modelsReady: modelConfigSyncReady,
    runtimeReady: runtimeStartup.phase === 'ready',
    viewActive: destination === 'chat' && !settingsOpen,
    deferSkillDiscovery: (section === 'home' || section === 'assistant') && !settingsOpen,
    language,
    disabledSkillNames,
    standardImageInputEnabled: visualInputEnabled,
    browserPrivacyMode: browserPrivacyModeEnabled,
    teamModeEnabled: backendCapabilities.teamMode && Boolean(teamWorkspace.selectedId),
    selectedTeamId: backendCapabilities.teamMode ? teamWorkspace.selectedId : '',
    selectedTeamName: teamWorkspace.choices.find((team) => team.id === teamWorkspace.selectedId)?.name,
    selectedTeamInstructions: teamWorkspace.instructions,
    terminalRuntime: appSettings.terminal.runtime,
    reasoningTraceVisible,
    interactiveRequestsAvailable: backendCapabilities.interactiveRequests,
    onModelReasoningChange: saveModelReasoning,
    contextWindowUsageAvailable: backendCapabilities.contextWindowUsage,
    workspaceChangesAvailable: backendCapabilities.workspaceChanges,
  });
  const assistantUnread = useTaskbarUnread(chat.workspaceNotices.length, runtimeStartup.phase === 'ready', chat.initialListSettled);
  useEffect(() => installUiLongTaskObserver(), []);
  useEffect(() => {
    setUiPerformanceActiveSession(chat.activeConversationId);
  }, [chat.activeConversationId]);
  const refreshBackendAndActiveSession = useCallback(
    async (options?: { silent?: boolean }) => {
      let capabilityError: unknown = null;
      try {
        const capabilities = await fetchBackendCapabilities();
        setBackendCapabilities(capabilities);
      } catch (caught) {
        capabilityError = caught;
        setBackendCapabilities(defaultBackendCapabilities);
      }

      await chat.refreshActiveSession(options);

      if (capabilityError) {
        throw capabilityError;
      }
    },
    [chat.refreshActiveSession],
  );
  const runningConversationIds = useMemo(
    () => new Set(Object.keys(chat.runningByConversation)),
    [chat.runningByConversation],
  );
  const reloadRuntimeAssetConfiguration = useCallback(async (
    categories: RuntimeAssetCategory[],
  ) => {
    const readiness = await fetchBackendReadiness();
    if (readiness.ready !== true) {
      throw new Error(
        uiText(language)('app.cardbushRuntimeIsNotReadyFinishRestarting'),
      );
    }
    const [capabilities] = await Promise.all([
      fetchBackendCapabilities(),
      fetchSkills(),
    ]);
    setBackendCapabilities(capabilities);
    if (categories.includes('skills')) {
      const next = new Set<string>();
      setDisabledSkillNames(next);
      persistDisabledSkillNames(next);
    }
  }, [language]);
  const activeConversationProjectDir = conversationProjectRoot(chat.activeConversation);
  const conversationProjectDir = conversationWorkspaceRoot(chat.activeConversation);
  const activeProjectDir = conversationProjectDir || undefined;
  const activeProjectPathAliases = useMemo(
    () => conversationProjectPathAliases(chat.activeConversation),
    [chat.activeConversation],
  );

  const activeDraftKey = chat.activeConversationId.trim() || '__new__';
  const activeDraft = draftsByConversation[activeDraftKey] ?? '';
  const setActiveDraft = useCallback(
    (value: string) => {
      setDraftsByConversation((current) => ({
        ...current,
        [activeDraftKey]: value,
      }));
    },
    [activeDraftKey],
  );
  const [revertingChangeId, setRevertingChangeId] = useState('');
  const [changeReviewNotice, setChangeReviewNotice] = useState('');
  const [initialLegacyRevertKeys] = useState(readLegacyRevertKeys);
  const legacyRevertKeysRef = useRef(initialLegacyRevertKeys);
  const workspaceChangeBusyRef = useRef(false);
  const [revertedChangeStates, setRevertedChangeStates] = useState<Map<string, boolean>>(
    () => new Map([...legacyRevertKeysRef.current].map(key => [key, true])),
  );
  const workspaceChangeState = useMemo(() => ({ states: revertedChangeStates, busy: Boolean(revertingChangeId) }),
    [revertedChangeStates, revertingChangeId]);
  const creationSessionId = useCreationSessionId();
  const [creationInspector, setCreationInspector] = useState<CreationInspectorContext | null>(null);
  const [teamInspector, setTeamInspector] = useState<CreationInspectorContext | null>(null);
  const activeCreationInspector = section === 'team' ? teamInspector : section === 'md-presentation' && creationInspector?.sessionId === creationSessionId ? creationInspector : null;
  const conversationInspectorWorkspaceId = section === 'assistant' ? localInspectorWorkspace(PERSONAL_ASSISTANT_SESSION)
    : section === 'md-presentation' ? localInspectorWorkspace(creationSessionId || 'creation')
    : section === 'team' ? localInspectorWorkspace(teamInspector?.sessionId || 'team')
    : localInspectorWorkspace(chat.activeConversationId);
  const inspectorWorkspaceId = workspacePage ? PERSONAL_TAB_WORKSPACE : conversationInspectorWorkspaceId;
  const inspectorSplitPage = workspacePage ? undefined : splitPage(section);
  const {
    tabs: inspectorTabs, activeTab: activeInspectorTab,
    allTabs: retainedInspectorTabs, open: splitOpen, setOpen: setSplitOpen,
    lockedIds: lockedInspectorTabs, toggleLock: toggleInspectorTabLock, ownerOfTab: inspectorTabOwner,
    disposeTabs: disposeInspectorTabs,
    openTab: openInspectorTab, openResource: openInspectorResource, navigateStartPage, stepStartHistory,
    activateTab: selectInspectorTab, closeTabs: removeInspectorTabs,
    bindBrowserTabs: bindInspectorBrowserTabs, snapshot: inspectorSessionSnapshot,
  } = useInspectorTabs(inspectorWorkspaceId, inspectorSplitPage);
  const personalTabs = inspectorSessionSnapshot(PERSONAL_TAB_WORKSPACE).tabs;
  const personalTabIds = useMemo(() => new Set(personalTabs.map(tab => tab.id)), [personalTabs]);
  const openTabWorkspace = useCallback(() => {
    if (!personalTabs.length) openInspectorTab(inspectorResourceTab(newBrowserTab(language), PERSONAL_TAB_WORKSPACE), PERSONAL_TAB_WORKSPACE);
    setSection('tabs');
  }, [personalTabs, openInspectorTab, language]);
  const inspectorOpen = workspacePage || splitOpen;
  const setInspectorOpen = useCallback((open: boolean, owner?: string) => {
    if ((owner ?? inspectorWorkspaceId) !== PERSONAL_TAB_WORKSPACE) setSplitOpen(open, owner);
  }, [inspectorWorkspaceId, setSplitOpen]);

  const currentPage: AppPage = settingsOpen
    ? { section: 'settings', agentId: '', settingsSection: settingsInitialSection, pluginTab: settingsPluginTab }
    : workspacePage ? { section: 'tabs' }
    : section === 'home' ? { section, page: homePage }
    : section === 'chat' ? { section, conversationId: chat.activeConversationId }
    : { section };
  const pageNavigation = usePageNavigation(currentPage, page => {
    if (page.section === 'settings') { openSettings(page.settingsSection, page.pluginTab); return; }
    setSettingsOpen(false);
    if (page.section === 'tabs') {
      openTabWorkspace();
    } else {
      const workspaceId = page.section === 'assistant' ? localInspectorWorkspace(PERSONAL_ASSISTANT_SESSION)
        : page.section === 'md-presentation' ? localInspectorWorkspace(creationSessionId || 'creation')
        : page.section === 'team' ? localInspectorWorkspace(teamInspector?.sessionId || 'team')
        : localInspectorWorkspace(page.section === 'chat' ? page.conversationId : chat.activeConversationId);
      if (!workspacePage && workspaceId === inspectorWorkspaceId) revealConversation();
      setSection(page.section);
      if (page.section === 'home') setHomePage(page.page);
    }
    if (page.section === 'chat') {
      if (page.conversationId) chat.openConversation(page.conversationId); else chat.clearConversationSelection();
    }
  }, page => !('conversationId' in page) || !page.conversationId || [...chat.conversations, ...chat.preparedConversations].some(item => item.id === page.conversationId));
  const leaveWorkspacePage = useCallback(() => {
    if (pageNavigation.canGoBack) pageNavigation.back(); else setSection('assistant');
  }, [pageNavigation]);
  const { outlets: conversationInspectorOutlets, register: registerConversationInspectorOutlet } = useConversationInspectorOutlets();
  const openConversationInspector = useCallback((id: string, title: string) => {
    const owner = workspacePage ? conversationInspectorWorkspaceId : undefined;
    openInspectorTab({ id, title, kind: 'conversation' }, owner);
    setInspectorOpen(true, owner);
    setInspectorTabContextMenu(null);
  }, [workspacePage, conversationInspectorWorkspaceId, openInspectorTab, setInspectorOpen]);
  const [inspectorTabContextMenu, setInspectorTabContextMenu] =
    useState<InspectorTabContextMenuState | null>(null);
  const inspectorTabContextMenuRef = useRef<HTMLDivElement | null>(null);
  const focusNewBrowserTab = useRef(false);
  const inspectorWebviewRefs = useRef(new Map<string, InspectorWebviewHandle>());
  const [regionSelectionId, setRegionSelectionId] = useState('');
  const [hostRegionConversation, setHostRegionConversation] = useState<RegionConversation | null>(null);
  useEffect(() => { setRegionSelectionId(''); }, [inspectorWorkspaceId]);
  const regionConversation: RegionConversation | undefined = workspacePage ? undefined : activeCreationInspector ? {
    scope: inspectorWorkspaceId, busy: activeCreationInspector.busy, error: activeCreationInspector.error, messages: activeCreationInspector.messages, appendDraft: activeCreationInspector.appendDraft, send: activeCreationInspector.send,
  } : section === 'assistant' || section === 'md-presentation' || section === 'team' ? (hostRegionConversation?.scope === inspectorWorkspaceId ? hostRegionConversation : undefined) : {
    scope: inspectorWorkspaceId, busy: chat.sending, error: chat.error, messages: chat.activeMessages, fill: setActiveDraft,
    appendDraft: text => setDraftsByConversation(current => ({
      ...current, [activeDraftKey]: [current[activeDraftKey], text].filter(Boolean).join('\n\n'),
    })),
    send: text => submissionReceipt(accepted => chat.sendMessage(text, chat.activeConversation ?? undefined, undefined, undefined, undefined, undefined, accepted)),
  };
  const [inspectorNavigationByTarget, setInspectorNavigationByTarget] = useState<
    Record<string, InspectorNavigationState>
  >({});
  useEffect(() => {
    const retained = new Set(retainedInspectorTabs.map(tab => tab.id));
    setInspectorNavigationByTarget(current => {
      const stale = Object.keys(current).filter(id => !retained.has(id));
      if (!stale.length) return current;
      const next = { ...current };
      for (const id of stale) delete next[id];
      return next;
    });
  }, [retainedInspectorTabs]);
  const composerBrowserTabs = useMemo(() => workspacePage ? [] : inspectorBrowserReferences(inspectorTabs, inspectorNavigationByTarget), [workspacePage, inspectorTabs, inspectorNavigationByTarget]);
  useBrowserTabReferences({
    tabs: retainedInspectorTabs, workspaceId: inspectorWorkspaceId, ownerOfTab: inspectorTabOwner,
    visible: id => inspectorTabs.some(tab => tab.id === id), select: selectInspectorTab,
    show: workspace => { setInspectorOpen(true, workspace); setInspectorTabContextMenu(null); },
    navigate: async workspace => {
      if (workspace === PERSONAL_TAB_WORKSPACE) { openTabWorkspace(); return true; }
      if (workspace.startsWith('local:')) {
        const sessionId: string = JSON.parse(workspace.slice(6));
        if (sessionId === PERSONAL_ASSISTANT_SESSION) { setSection('assistant'); return true; }
        if (!await chat.openStoredConversation(sessionId)) return false;
        setSection('chat'); return true;
      }
      return false;
    },
  });
  const inspectorTabContextTarget = inspectorTabContextMenu
    ? inspectorTabs.find((tab) => tab.id === inspectorTabContextMenu.tabId) ?? null
    : null;
  const inspectorTabContextTargetIndex = inspectorTabContextTarget
    ? inspectorTabs.findIndex((tab) => tab.id === inspectorTabContextTarget.id)
    : -1;
  const [quickInputTarget, setQuickInputTarget] = useState<HTMLDivElement | null>(null);
  const [addPageOpen, setAddPageOpen] = useState(false);
  const [savingInspectorLayout, setSavingInspectorLayout] = useState<{ snapshot: InspectorLayoutSnapshot | null } | null>(null);
  useEffect(() => {
    setInspectorTabContextMenu(null);
    setAddPageOpen(false); setSavingInspectorLayout(null); focusNewBrowserTab.current = false;
  }, [inspectorWorkspaceId]);
  const {
    inspectorWidth, setInspectorWidth, inspectorLayout, setInspectorLayout,
    inspectorCover, enterInspectorCover, returnFromInspector, inspectorViewAction, revealConversation,
    mainStageRef, conversationCovered, inspectorControlsVisible,
    canOpenQuickInput, quickInputOpen, setQuickInputOpen, toggleMultiPage, openMultiPage,
  } = useInspectorWorkspace({
    workspaceId: inspectorWorkspaceId,
    splitPage: inspectorSplitPage,
    exitPage: workspacePage ? leaveWorkspacePage : undefined, interactive: !settingsOpen,
    language, windowMaximized, compactLayout,
    sidebarCollapsed, sidebarWidth, sidebarLocked, setSidebarCollapsed, section, setSection,
    inspectorOpen, setInspectorOpen, inspectorTabs, activeInspectorTab, openInspectorTab,
  });
  const saveCurrentInspectorLayout = () => {
    if (inspectorLayout) setSavingInspectorLayout({ snapshot: captureInspectorLayout(inspectorLayout, inspectorTabs, inspectorNavigationByTarget) });
  };
  const openSavedInspectorLayout = (saved: SavedInspectorLayout) => {
    const restored = restoreInspectorLayout(saved, inspectorTabs, inspectorNavigationByTarget, inspectorWorkspaceId);
    openMultiPage(restored.tabs, restored.layout);
    setInspectorTabContextMenu(null);
  };
  const openDesignFile = useCallback(async (path: string) => {
    try {
      if (await openCanvasFile(path)) { setSettingsOpen(false); setSection('md-presentation'); }
    } catch (error) {
      await showUiError(uiText(language)('canvasSidebar.openCanvas'), canvasErrorMessage(error, language));
    }
  }, [language]);
  const unusedStartId = unusedInspectorStart(inspectorTabs, inspectorNavigationByTarget);
  const openInspectorTarget = useCallback((detail: InspectorOpenDetail, workspaceId = inspectorWorkspaceId) => {
    const tab = inspectorResourceTab(detail, workspaceId);
    const { target } = tab.detail;
    if (!target) return;
    if (detail.sourceTabId) {
      void openBrowserTabReference({ connectionId: 'cardbush', tabId: detail.sourceTabId, url: target, title: detail.title || target })
        .then(result => { if (result.status !== 'opened') void showUiError(uiText(language)('app.tabUnavailable'),
          result.status === 'missing' ? uiText(language)('app.theOriginalTabIsClosedReopenIts') : result.message || 'Browser tab unavailable.'); });
      return;
    }
    const canvas = localCanvasFilePath(target);
    if (canvas) { void openDesignFile(canvas); return; }
    openInspectorResource(tab, workspaceId, !detail.newTab && workspaceId === inspectorWorkspaceId ? unusedStartId : undefined);
    setInspectorOpen(true, workspaceId);
    setInspectorTabContextMenu(null);
  }, [openInspectorResource, setInspectorOpen, inspectorWorkspaceId, language, openDesignFile, unusedStartId]);
  const openNewBrowserInspectorTab = useCallback(() => {
    focusNewBrowserTab.current = true;
    openInspectorTarget(newBrowserTab(language));
  }, [language, openInspectorTarget]);
  const openChangeReviewInspector = useCallback((
    conversationId: string,
    initialFilePath = '',
  ) => {
    const normalizedConversationId = conversationId.trim();
    if (!normalizedConversationId) return;
    const id = `review:${normalizedConversationId}`;
    const nextTab: InspectorReviewTab = {
      id,
      kind: 'review',
      conversationId: normalizedConversationId,
      initialFilePath: initialFilePath.trim(),
      selectionRequestId: crypto.randomUUID(),
      title: uiText(language)('app.review'),
    };
    const owner = workspacePage ? localInspectorWorkspace(normalizedConversationId) : undefined;
    openInspectorTab(nextTab, owner);
    setInspectorOpen(true, owner);
    setChangeReviewNotice('');
    setInspectorTabContextMenu(null);
  }, [language, openInspectorTab, setInspectorOpen, workspacePage]);
  const openWorkSummaryTab = useCallback((detail: WorkSummaryInspectorDetail, startTabId?: string) => {
    if (!detail.sessionId.trim() && detail.kind !== 'agent-definition') return;
    const page = workSummaryInspectorTab(detail, language);
    const owner = workspacePage ? localInspectorWorkspace(detail.sessionId || chat.activeConversationId) : undefined;
    if (startTabId && page.kind === 'history') navigateStartPage(startTabId, [page]);
    else openInspectorTab(page, owner);
    setInspectorOpen(true, owner);
    setInspectorTabContextMenu(null);
  }, [language, navigateStartPage, openInspectorTab, setInspectorOpen, workspacePage, chat.activeConversationId]);
  const changeReportsByConversation = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(chat.messagesByConversation)
          .map(([conversationId, messages]) => [
            conversationId,
            changeReportsFromMessages(
              normalizeChatMessagesForDisplay(messages),
              new Set(recentReviewTurns(messages).map(turn => turn.id)),
            ).map(report => ({ ...report, reverted: workspaceChangeReverted(revertedChangeStates, conversationId, report) })),
          ] as const)
          .filter(([, reports]) => reports.length > 0),
      ) as Record<string, ConversationChangeReport[]>,
    [chat.messagesByConversation, revertedChangeStates],
  );
  const [sidebarChangeReportsByConversation, setSidebarChangeReportsByConversation] =
    useState<Record<string, ConversationChangeReport[]>>({});
  const sidebarChangeReportSourcesRef = useRef(new Map<string, ChatMessage[]>());
  const sidebarChangeReportFingerprintsRef = useRef(new Map<string, string>());
  useEffect(() => {
    const sources = sidebarChangeReportSourcesRef.current;
    const fingerprints = sidebarChangeReportFingerprintsRef.current;
    const availableConversationIds = new Set(Object.keys(chat.messagesByConversation));
    const updates = new Map<string, ConversationChangeReport[] | null>();

    for (const conversationId of sources.keys()) {
      if (availableConversationIds.has(conversationId)) continue;
      sources.delete(conversationId);
      fingerprints.delete(conversationId);
      updates.set(conversationId, null);
    }
    for (const [conversationId, messages] of Object.entries(chat.messagesByConversation)) {
      // While a Turn is running, message/tool facts may update frequently. The
      // sidebar owns only the submit -> done lifecycle and keeps its last
      // completed report snapshot until that lifecycle reaches done.
      if (chat.processingConversationIds.has(conversationId)) continue;
      if (sources.get(conversationId) === messages) continue;
      sources.set(conversationId, messages);
      const reports = changeReportsFromMessages(
        normalizeChatMessagesForDisplay(messages),
        new Set(recentReviewTurns(messages).map(turn => turn.id)),
      );
      const fingerprint = JSON.stringify(reports);
      if (fingerprints.get(conversationId) === fingerprint) continue;
      fingerprints.set(conversationId, fingerprint);
      updates.set(conversationId, reports.length > 0 ? reports : null);
    }
    if (updates.size === 0) return;
    setSidebarChangeReportsByConversation((current) => {
      const next = { ...current };
      let changed = false;
      for (const [conversationId, reports] of updates) {
        if (reports) {
          next[conversationId] = reports;
          changed = true;
        } else if (conversationId in next) {
          delete next[conversationId];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [chat.messagesByConversation, chat.processingConversationIds]);
  const reviewConversationsById = useMemo(() => {
    const byId = new Map<string, ConversationSummary>();
    for (const [id, reports] of Object.entries(changeReportsByConversation)) {
      if (reports.length === 0) continue;
      byId.set(id, {
        id,
        title: uiText(language)('app.currentConversationChanges'),
        preview: '',
        updatedAt: reports.at(-1)?.createdAt ?? '',
      });
    }
    for (const conversation of [...chat.preparedConversations, ...chat.conversations]) {
      byId.set(conversation.id, conversation);
    }
    if (chat.activeConversation) byId.set(chat.activeConversation.id, chat.activeConversation);
    if (creationInspector) byId.set(creationInspector.sessionId, creationInspector.conversation);
    if (teamInspector) byId.set(teamInspector.sessionId, teamInspector.conversation);
    return byId;
  }, [
    changeReportsByConversation,
    chat.activeConversation,
    chat.conversations,
    chat.preparedConversations,
    creationInspector,
    teamInspector,
    language,
  ]);
  const closeInspector = useCallback(() => {
    if (workspacePage) leaveWorkspacePage(); else setInspectorOpen(false);
    setChangeReviewNotice('');
    setInspectorTabContextMenu(null);
  }, [workspacePage, leaveWorkspacePage, setInspectorOpen]);
  const toggleInspector = useCallback(() => {
    if (inspectorOpen) {
      closeInspector();
      return;
    }
    if (!activeInspectorTab) {
      focusNewBrowserTab.current = true;
      openInspectorTab({ ...inspectorResourceTab(newBrowserTab(language), inspectorWorkspaceId), defaultStart: true });
      setInspectorTabContextMenu(null);
    }
    setInspectorOpen(true);
  }, [activeInspectorTab, closeInspector, inspectorOpen, openInspectorTab, inspectorWorkspaceId, language, setInspectorOpen]);
  // Collapsing retains the pages; only closing a tab should dispose its content.
  const displayedInspectorTab = activeInspectorTab;
  const displayedInspectorTarget = displayedInspectorTab?.kind === 'resource'
    ? displayedInspectorTab.detail
    : null;
  const displayedInspectorTabs = inspectorTabs;
  const currentTaskParent = conversationTitlebar === 'assistant' ? PERSONAL_ASSISTANT_SESSION : chat.activeConversationId;
  const taskWorkspace = conversationTitlebar && inspectorCover && inspectorTabs.some(tab =>
    (tab.kind === 'subagent' || tab.kind === 'team-run') && tab.detail.sessionId === currentTaskParent);
  const taskPage = taskWorkspace && (displayedInspectorTab?.kind === 'subagent' || displayedInspectorTab?.kind === 'team-run');
  const activeInspectorTabIdentity = displayedInspectorTab?.id ?? '';
  const settingsVisible = settingsOpen && settingsReady;
  const inspectorVisible = inspectorOpen && !settingsVisible;
  const visibleInspectorTabIds = useMemo(() => new Set(inspectorVisible
    ? inspectorLayout ? panelIds(inspectorLayout) : activeInspectorTabIdentity ? [activeInspectorTabIdentity] : []
    : []), [inspectorVisible, inspectorLayout, activeInspectorTabIdentity]);
  const { ref: inspectorTabsRef } = useInspectorTabStrip(activeInspectorTabIdentity, displayedInspectorTabs.length);
  const activateInspectorTab = (tab: InspectorTab) => {
    selectInspectorTab(tab.id);
    setInspectorOpen(true);
    setInspectorTabContextMenu(null);
  };
  const closeInspectorTabs = (closingIdentities: Set<string>, workspaceId = inspectorWorkspaceId) => {
    const personal = workspaceId === PERSONAL_TAB_WORKSPACE;
    const closingTabs = retainedInspectorTabs.filter(tab => closingIdentities.has(tab.id) && personalTabIds.has(tab.id) === personal);
    if (closingTabs.length === 0) return;
    removeInspectorTabs(closingIdentities, workspaceId);
    if (closingTabs.some((tab) => tab.kind === 'review')) setChangeReviewNotice('');
    setInspectorTabContextMenu(menu => workspaceId === inspectorWorkspaceId || menu && closingIdentities.has(menu.tabId) ? null : menu);
    if (workspaceId === inspectorWorkspaceId && taskPage && closingIdentities.has(activeInspectorTabIdentity)) returnFromInspector();
    if (workspaceId === inspectorWorkspaceId && inspectorTabs.every(tab => closingIdentities.has(tab.id))) closeInspector();
  };
  const closeInspectorTab = (closingIdentity: string) => {
    closeInspectorTabs(new Set([closingIdentity]));
  };
  const { open: openChildInspector, close: closeChildInspector } = useConversationInspectorActions({ open: openConversationInspector,
    close: id => disposeInspectorTabs(new Set([id])) });
  const conversationInspectorContext = useMemo(() => ({
    open: openChildInspector, close: closeChildInspector, outlets: conversationInspectorOutlets,
    visible: inspectorVisible, visibleTabIds: visibleInspectorTabIds,
  }), [openChildInspector, closeChildInspector, conversationInspectorOutlets, inspectorVisible, visibleInspectorTabIds]);
  useInspectorBrowserActions({ workspaceId: inspectorWorkspaceId, snapshot: owner => {
    const session = inspectorSessionSnapshot(owner);
    return owner === inspectorWorkspaceId ? { ...session, open: inspectorOpen && !settingsOpen } : session;
  },
    bind: bindInspectorBrowserTabs, open: openInspectorTab, activate: selectInspectorTab,
    close: (id, workspaceId) => closeInspectorTabs(new Set([id]), workspaceId),
    workspace: (sessionId, tabId) => sessionId ? localInspectorWorkspace(sessionId) : inspectorTabOwner(tabId) ?? conversationInspectorWorkspaceId,
    show: workspaceId => setInspectorOpen(true, workspaceId) });
  const closeOtherInspectorTabs = (identity: string) => {
    closeInspectorTabs(new Set(inspectorTabs
      .filter((tab) => tab.id !== identity)
      .map((tab) => tab.id)));
    selectInspectorTab(identity);
  };
  const closeInspectorTabsToRight = (identity: string) => {
    const index = inspectorTabs.findIndex((tab) => tab.id === identity);
    if (index < 0) return;
    closeInspectorTabs(new Set(inspectorTabs.slice(index + 1).map((tab) => tab.id)));
  };
  const openInspectorTabContextMenu = (
    event: ReactMouseEvent<HTMLDivElement>,
    tabId: string,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const width = 188;
    const height = 244;
    setInspectorTabContextMenu({
      tabId,
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - height - 8)),
    });
  };
  const updateInspectorNavigation = useCallback((
    identity: string,
    navigation: InspectorNavigationState,
  ) => {
    setInspectorNavigationByTarget((current) => {
      const previous = current[identity];
      if (
        previous?.url === navigation.url &&
        previous.sourceTarget === navigation.sourceTarget &&
        previous.guestWebContentsId === navigation.guestWebContentsId &&
        previous.title === navigation.title &&
        previous.faviconUrl === navigation.faviconUrl &&
        previous.faviconRevision === navigation.faviconRevision &&
        previous.audible === navigation.audible &&
        previous.audioMuted === navigation.audioMuted &&
        previous.canGoBack === navigation.canGoBack &&
        previous.canGoForward === navigation.canGoForward &&
        previous.loading === navigation.loading
      ) {
        return current;
      }
      return { ...current, [identity]: navigation };
    });
  }, []);
  const activeInspectorNavigation = activeInspectorTabIdentity
    ? inspectorNavigationByTarget[activeInspectorTabIdentity]
    : undefined;
  const activeInspectorAddress = displayedInspectorTarget
    ? displayedInspectorTarget.mediaType && displayedInspectorTarget.target.startsWith('data:')
      ? displayedInspectorTarget.title || displayedInspectorTarget.mediaType
      : isInspectorBrowserTarget(displayedInspectorTarget.target, displayedInspectorTarget.mediaType)
      ? activeInspectorNavigation?.url || displayedInspectorTarget.target
      : displayedInspectorTarget.target
    : '';
  const activeStartTabId = inspectorOpen && /^about:blank(?:[?#]|$)/i.test(activeInspectorAddress)
    ? activeInspectorTabIdentity : undefined;
  const [inspectorAddressDraft, setInspectorAddressDraft] = useState('');
  const inspectorAddressRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setInspectorAddressDraft(
      /^about:blank(?:[?#]|$)/i.test(activeInspectorAddress)
        ? ''
        : activeInspectorAddress,
    );
  }, [activeInspectorAddress, activeInspectorTabIdentity]);
  useEffect(() => {
    if (!focusNewBrowserTab.current || !activeInspectorTabIdentity) return;
    const frame = requestAnimationFrame(() => {
      const input = inspectorLayout
        ? document.querySelector<HTMLInputElement>(`[data-inspector-page-id="${CSS.escape(activeInspectorTabIdentity)}"] .right-inspector-address input`)
        : inspectorAddressRef.current;
      if (input) {
        input.focus(); input.select();
        focusNewBrowserTab.current = false;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [activeInspectorTabIdentity, inspectorLayout]);
  const inspectorConversationId = section === 'team' ? teamInspector?.sessionId || '' : section === 'md-presentation' ? creationSessionId : chat.activeConversationId;
  const inspectorConversation = activeCreationInspector?.conversation ?? (section === 'team' ? null : chat.activeConversation);
  const inspectorMessages = activeCreationInspector?.messages ?? (section === 'team' ? [] : chat.activeMessages);
  const inspectorSelectedModel = activeCreationInspector?.selectedModel ?? chat.selectedModel;
  const inspectorTurnId = activeCreationInspector?.activeTurnId ?? chat.activeTurnId;
  const inspectorReasoningLevel = activeCreationInspector?.reasoningLevel ?? chat.reasoningLevel;
  const inspectorProjectDir = activeCreationInspector?.root ?? (section === 'team' ? '' : activeProjectDir);
  const selectedInspectorModelConfig = useMemo(
    () => appSettings.managedModelConfigs.find(
      (config) => config.id === inspectorSelectedModel,
    ),
    [appSettings.managedModelConfigs, inspectorSelectedModel],
  );
  const inspectorShadowAvailable =
    (section === 'chat' || Boolean(activeCreationInspector)) &&
    backendCapabilities.shadowConversationActivation &&
    Boolean(inspectorConversationId) &&
    Boolean(selectedInspectorModelConfig) &&
    inspectorMessages.some((message) => message.role === 'user');
  const inspectorShadowUnavailableReason = inspectorShadowAvailable ? ''
    : !backendCapabilities.shadowConversationActivation
      ? uiText(language)('app.shadowChatIsUnavailableInThisRuntime')
      : !selectedInspectorModelConfig
        ? uiText(language)('app.selectAnAvailableModelFirst')
        : uiText(language)('app.sendAMessageToCreateAShadow');
  const openInspectorFiles = useCallback(async (startTabId?: string) => {
    const paths = await window.cardbushDesktop?.pickAttachments?.().catch(() => []);
    if (!paths?.length) return;
    const files = paths.filter(path => !localCanvasFilePath(path));
    if (startTabId && files.length) navigateStartPage(startTabId, files.map(target => inspectorResourceTab({ target }, inspectorWorkspaceId)));
    else for (const path of files) openInspectorTarget({ target: path });
    for (const path of paths) {
      const canvas = localCanvasFilePath(path);
      if (canvas) await openDesignFile(canvas);
    }
  }, [inspectorWorkspaceId, navigateStartPage, openInspectorTarget, openDesignFile]);
  const openShadowInspectorTab = useCallback(() => {
    if (
      !inspectorShadowAvailable ||
      !selectedInspectorModelConfig ||
      !inspectorConversationId
    ) return;
    const id = `shadow:${crypto.randomUUID()}`;
    const title = inspectorConversation?.title?.trim() || (
      uiText(language)('app.currentConversation')
    );
    const context: ShadowConversationContext = {
      windowId: id,
      sessionId: inspectorConversationId,
      sourceTurnId: inspectorTurnId,
      title,
      language,
      theme,
      accentColor: shadowAccentColor,
      themeVariables: importedThemeVariables,
      modelConfig: selectedInspectorModelConfig,
      reasoningLevel: inspectorReasoningLevel,
      projectDir: inspectorProjectDir ?? '',
      initialMode: 'readonly',
    };
    openInspectorTab({
        id,
        kind: 'shadow',
        context,
        title: `Shadow · ${title}`,
    });
    setInspectorOpen(true);
    setInspectorTabContextMenu(null);
  }, [
    inspectorProjectDir,
    inspectorConversation?.title,
    inspectorConversationId,
    inspectorTurnId,
    inspectorReasoningLevel,
    inspectorShadowAvailable,
    importedThemeVariables,
    language,
    selectedInspectorModelConfig,
    shadowAccentColor,
    theme,
    openInspectorTab,
    setInspectorOpen,
  ]);
  const inspectorReviewAvailable = section === 'team' ? Boolean(teamInspector) : section === 'md-presentation' ? Boolean(creationSessionId) : section === 'chat' && Boolean(chat.activeConversation) && Boolean(
    activeConversationProjectDir || changeReportsByConversation[chat.activeConversationId]?.length,
  );
  const widgetHost: HtmlComponentHost = {
    revision: inspectorWorkspaceId,
    sessionId: workspacePage ? '' : section === 'assistant' ? PERSONAL_ASSISTANT_SESSION : inspectorConversationId,
    language, running: regionConversation?.busy ?? false, fill: regionConversation?.fill, send: regionConversation?.send,
    openBrowser: url => openInspectorTarget({target: url}),
  };
  const inspectorActionProps = {
    language,
    onOpenWidgets: () => {
      openInspectorTab({ id: `widgets:${inspectorWorkspaceId}`, kind: 'widgets' }, inspectorWorkspaceId);
      setInspectorOpen(true);
    },
    filesAvailable: Boolean(window.cardbushDesktop?.pickAttachments),
    shadowUnavailableReason: inspectorShadowUnavailableReason,
    onOpenReview: inspectorReviewAvailable
      ? () => openChangeReviewInspector(inspectorConversationId)
      : undefined,
    onOpenHistory: (section === 'chat' || section === 'md-presentation' || section === 'team') && inspectorConversationId
      ? (tabId?: string) => openWorkSummaryTab({ kind: 'turn-history', sessionId: inspectorConversationId }, tabId)
      : undefined,
    onOpenFiles: openInspectorFiles,
    onOpenShadow: workspacePage ? undefined : openShadowInspectorTab,
    onAddPage: () => { setAddPageOpen(true); },
    onOpenBookmark: (url: string) => openInspectorTarget({ target: url }),
    onMultiPage: toggleMultiPage,
    multiPage: Boolean(inspectorLayout),
    onSaveLayout: saveCurrentInspectorLayout,
    onOpenLayout: openSavedInspectorLayout,
  };
  const dismissInspectorMenus = useCallback(() => {
    setInspectorTabContextMenu(null);
  }, []);
  const inspectorMenuContainers = useMemo(() => [
    inspectorTabContextMenuRef,
  ], []);
  const inspectorMenuOpen = !!inspectorTabContextMenu;
  useOutsideDismiss(inspectorMenuOpen, inspectorMenuContainers, dismissInspectorMenus);
  const inspectorPresence = useInspectorPresence(inspectorOpen, JSON.stringify([currentPage.section, inspectorWorkspaceId]));

  useEffect(() => {
    const handleOpenInspector = (event: Event) => {
      const detail = (event as CustomEvent<InspectorOpenDetail>).detail;
      if (!detail?.target?.trim()) return;
      openInspectorTarget(detail);
    };
    window.addEventListener(OPEN_INSPECTOR_EVENT, handleOpenInspector);
    const removeDesktopListener = window.cardbushDesktop?.onOpenInspectorRequest?.((detail) => {
      if (!detail?.target?.trim()) return;

      openInspectorTarget(detail);
    });
    return () => {
      window.removeEventListener(OPEN_INSPECTOR_EVENT, handleOpenInspector);
      removeDesktopListener?.();
    };
  }, [openInspectorTarget]);

  useEffect(() => {
    const handleOpenWorkSummaryInspector = (event: Event) => {
      const detail = (event as CustomEvent<WorkSummaryInspectorDetail>).detail;
      if (!detail || (!detail.sessionId?.trim() && detail.kind !== 'agent-definition')) return;
      openWorkSummaryTab(detail);
    };
    window.addEventListener(
      OPEN_WORK_SUMMARY_INSPECTOR_EVENT,
      handleOpenWorkSummaryInspector,
    );
    return () => window.removeEventListener(
      OPEN_WORK_SUMMARY_INSPECTOR_EVENT,
      handleOpenWorkSummaryInspector,
    );
  }, [openWorkSummaryTab]);

  const setThemePreference = useCallback((value: ThemePreference) => {
    setThemePreferenceState(value);
    window.localStorage.setItem('cardbush_theme_mode', value);
    window.localStorage.removeItem('cardbush_light_theme_style');
  }, []);

  useAppearanceManagement({ settings: appSettings, setAppSettings, themePreference, systemDark,
    material: windowMaterial, setThemePreference, setWindowMaterial, pendingAppearance });

  const setLanguageMode = (value: AppLanguageMode) => {
    setLanguageModeState(value);
    window.localStorage.setItem('cardbush_language_mode', value);
  };

  const setSidebarWidth = useCallback((value: number) => {
    const next = clampSidebarWidth(value);
    setSidebarWidthState(next);
    window.localStorage.setItem('cardbush.sidebar_width', String(next));
  }, []);

  const collapseSidebar = useCallback(() => setSidebarCollapsed(true), [setSidebarCollapsed]);
  useEffect(dismissDrawer, [dismissDrawer, chat.activeConversationId, section, settingsOpen, inspectorOpen]);

  const updateAppSettings = useCallback(
    (updater: (current: AppSettingsState) => AppSettingsState) => {
      setAppSettings((current) => {
        const next = normalizeAppSettings(updater(current));
        persistAppSettings(next);
        return next;
      });
    },
    [],
  );

  useEffect(() => {
    if (
      !backendCapabilities.terminalRuntimeSelection ||
      backendCapabilities.terminalRuntimes.includes(appSettings.terminal.runtime)
    ) {
      return;
    }
    updateAppSettings((current) => ({
      ...current,
      terminal: {
        ...current.terminal,
        runtime: backendCapabilities.defaultTerminalRuntime,
      },
    }));
  }, [
    appSettings.terminal.runtime,
    backendCapabilities.defaultTerminalRuntime,
    backendCapabilities.terminalRuntimeSelection,
    backendCapabilities.terminalRuntimes,
    updateAppSettings,
  ]);

  useEffect(() => {
    const darkQuery = window.matchMedia?.('(prefers-color-scheme: dark)');
    const syncDark = () => setSystemDark(systemPrefersDark());
    const syncLanguage = () => setSystemLanguage(readSystemLanguage());
    darkQuery?.addEventListener('change', syncDark);
    window.addEventListener('languagechange', syncLanguage);
    return () => {
      darkQuery?.removeEventListener('change', syncDark);
      window.removeEventListener('languagechange', syncLanguage);
    };
  }, []);

  const rendererReadySent = useRef(false);
  useEffect(() => {
    if (rendererReadySent.current) return;
    rendererReadySent.current = true;
    void window.cardbushDesktop?.rendererReady?.().catch(() => undefined);
  }, []);

  useEffect(() => {
    projectItemsRef.current = projectItems;
    persistProjectItems(projectItems);
  }, [projectItems]);

  useEffect(() => {
    let disposed = false;

    const validateProjects = async () => {
      const validateProjectRoots = window.cardbushDesktop?.validateProjectRoots;
      const snapshot = projectItemsRef.current;
      if (!validateProjectRoots || snapshot.length === 0) {
        return;
      }

      try {
        const statuses = await validateProjectRoots(snapshot.map((project) => project.rootPath));
        if (disposed) {
          return;
        }
        setProjectItems((current) => {
          let changed = false;
          const next = current.map((project) => {
            const status = statuses.find((candidate) =>
              samePath(candidate.rootPath, project.rootPath),
            );
            if (!status || project.missing === !status.exists) return project;
            changed = true;
            return { ...project, missing: !status.exists };
          });
          return changed ? next : current;
        });
      } catch {
        // Keep saved projects when the desktop bridge is temporarily unavailable.
      }
    };

    const validateVisibleProjects = () => {
      if (document.visibilityState === 'visible') {
        void validateProjects();
      }
    };

    void validateProjects();
    window.addEventListener('focus', validateVisibleProjects);
    window.addEventListener('pageshow', validateVisibleProjects);
    document.addEventListener('visibilitychange', validateVisibleProjects);
    return () => {
      disposed = true;
      window.removeEventListener('focus', validateVisibleProjects);
      window.removeEventListener('pageshow', validateVisibleProjects);
      document.removeEventListener('visibilitychange', validateVisibleProjects);
    };
  }, []);

  useEffect(() => {
    const font = appSettings.font;
    const id = 'cardbush-imported-font';
    document.getElementById(id)?.remove();
    if (!font.family.trim() || !font.filePath.trim()) {
      return;
    }
    const style = document.createElement('style');
    style.id = id;
    style.textContent = `@font-face { font-family: "${cssEscape(font.family)}"; src: url("${fileUrl(font.filePath)}"); }`;
    document.head.appendChild(style);
    return () => style.remove();
  }, [appSettings.font]);

  useEffect(() => {
    void window.cardbushDesktop?.setProxy?.(appSettings.proxy).catch(() => undefined);
  }, [appSettings.proxy]);


  const mergedAppStyle = wallpaperAccent
    ? ({
        '--wallpaper-accent-rgb': `${wallpaperAccent.r} ${wallpaperAccent.g} ${wallpaperAccent.b}`,
        '--wallpaper-accent-hex': wallpaperAccent.hex,
        '--sidebar-wallpaper-field': wallpaperAccent.colorField ? `url("${wallpaperAccent.colorField}")` : undefined,
        '--sidebar-width': `${sidebarWidth}px`,
        ...importedThemeVariables,
      } as CSSProperties)
    : ({
        '--sidebar-width': `${sidebarWidth}px`,
        ...importedThemeVariables,
      } as CSSProperties);

  const appStyle = mergedAppStyle;

  useEffect(() => {
    let cancelled = false;
    let refreshTimer = 0;
    async function refreshWallpaperAccent() {
      const accent = await window.cardbushDesktop?.wallpaperAccent?.().catch(() => null);
      if (!cancelled && accent) {
        setWallpaperAccent((current) =>
          current?.r === accent.r &&
          current.g === accent.g &&
          current.b === accent.b &&
          current.hex === accent.hex &&
          current.colorField === accent.colorField &&
          current.source === accent.source
            ? current
            : accent,
        );
      }
    }
    const scheduleRefresh = () => {
      window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        void refreshWallpaperAccent();
      }, 350);
    };
    scheduleRefresh();
    const interval = window.setInterval(scheduleRefresh, 10 * 60 * 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(refreshTimer);
      window.clearInterval(interval);
    };
  }, []);

  const createConversation = useCallback(
    (projectDir?: string | null) => {

      const resolvedProjectDir = projectDir?.trim() || undefined;
      const resolvedProjectId = resolvedProjectDir
        ? projectItems.find((project) => samePath(project.rootPath, resolvedProjectDir))?.id ?? stableProjectId(resolvedProjectDir)
        : undefined;
      const target = chat.prepareConversation(resolvedProjectDir, undefined, resolvedProjectId);
      if (!chat.activeConversationId) {
        setDraftsByConversation(current => {
          const unassigned = current.__new__;
          if (!unassigned) return current;
          const existing = current[target.id];
          return { ...current, __new__: '', [target.id]: existing && existing !== unassigned ? `${existing}\n\n${unassigned}` : unassigned };
        });
      }
      setSettingsOpen(false);
      setSection('chat');
      return target;
    },
    [
      chat.activeConversationId,
      chat.prepareConversation,
      projectItems,
    ],
  );

  const openPluginPrompt = useCallback((prompt: string) => {
    const target = createConversation(activeConversationProjectDir);
    setDraftsByConversation(current => {
      const existing = current[target.id] || '';
      return { ...current, [target.id]: existing.trim() && existing !== prompt ? `${existing.trimEnd()}\n\n${prompt}` : prompt };
    });
    setSettingsOpen(false);
    setConversationPromptFocus(value => value + 1);
  }, [activeConversationProjectDir, createConversation]);



  useEffect(() => {
    if (!conversationPromptFocus || settingsOpen || destination !== 'chat') return;
    const focus = () => {
      const input = Array.from(document.querySelectorAll<HTMLElement>('[data-composer-input]')).find(node => node.checkVisibility());
      if (!input) return;
      input.focus({ preventScroll: true });
      if (input instanceof HTMLTextAreaElement) input.setSelectionRange(input.value.length, input.value.length);
      else {
        const range = document.createRange(); range.selectNodeContents(input); range.collapse(false);
        const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
      }
      observer.disconnect();
      setConversationPromptFocus(0);
    };
    let frame = requestAnimationFrame(focus);
    const observer = new MutationObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(focus); });
    observer.observe(document.querySelector('.desktop-shell') ?? document.body, { childList: true, subtree: true });
    return () => { cancelAnimationFrame(frame); observer.disconnect(); };
  }, [conversationPromptFocus, settingsOpen, destination, chat.activeConversationId]);

  const openConversation = useCallback((conversationId: string) => {

    const normalized = conversationId.trim();
    if (!normalized) return false;
    const target = chat.conversations.find((conversation) => conversation.id === normalized);
    if (!target) return false;
    chat.openConversation(normalized);
    setSettingsOpen(false);
    setSection('chat');
    return true;
  }, [chat.conversations, chat.openConversation]);

  const arrivingEvent = chat.unreadEventResults.find(result => result.runId === chat.latestEventArrival);
  const openAutomationConversation = useCallback(async (conversationId: string, allowPromotion = true) => {
    if (conversationId === PERSONAL_ASSISTANT_SESSION) {
      setSettingsOpen(false); setSection('assistant'); return true;
    }
    if (openConversation(conversationId)) return true;
    if (!await chat.openStoredConversation(conversationId, { allowPromotion })) return false;
    setSettingsOpen(false); setSection('chat'); return true;
  }, [openConversation, chat.openStoredConversation]);
  const [requestedEvent, setRequestedEvent] = useState<ConversationEventResult | null>(null);
  const clearRequestedEvent = useCallback(() => setRequestedEvent(null), []);
  const openNoticeSource = useCallback((sessionId: string) => {
    revealConversation();
    if (drawerLayout) collapseSidebar();
    return openAutomationConversation(sessionId, false);
  }, [openAutomationConversation, revealConversation, drawerLayout, collapseSidebar]);
  const openEventResult = useCallback(async (item: ConversationEventResult) => {
    if (await openNoticeSource(item.sourceId)) setRequestedEvent(item);
  }, [openNoticeSource]);
  useEffect(() => {
    if (!requestedEvent) return;
    const source = section === 'chat' ? chat.activeConversationId : section === 'assistant' ? PERSONAL_ASSISTANT_SESSION : null;
    if (settingsOpen || workspacePage || source !== requestedEvent.sourceId ||
      !chat.unreadEventResults.some(item => item.runId === requestedEvent.runId)) clearRequestedEvent();
  }, [requestedEvent, section, chat.activeConversationId, settingsOpen, workspacePage, chat.unreadEventResults, clearRequestedEvent]);

  const changeWelcomeProject = useCallback(async (
    projectDir: string | null,
    reference?: string,
    conversationId = chat.activeConversationId,
  ) => {
    const normalized = projectDir?.trim() || null;
    const projectId =
      normalized ? projectItems.find((project) => samePath(project.rootPath, normalized))?.id ?? stableProjectId(normalized) : null;
    let targetId = conversationId;
    if (!targetId.trim()) targetId = createConversation(normalized).id;
    else await chat.setConversationProject(targetId, normalized, projectId);
    // Publish the sidebar target only after the workspace switch succeeds.
    if (normalized && projectId) setProjectItems(current => {
      const existing = current.find(project => samePath(project.rootPath, normalized));
      return existing
        ? current.map(project => project.id === existing.id ? { ...project, archived: false, missing: false } : project)
        : [...current, { id: projectId, title: basename(normalized), rootPath: normalized }];
    });
    // Write to the chosen conversation, even if switching mounted a new composer.
    setDraftsByConversation(current => ({ ...current, [targetId]: withWorkspaceReference(current[targetId] ?? '', reference) }));
  }, [chat.activeConversationId, chat.setConversationProject, createConversation, projectItems]);

  const pendingSessionAttentionRef = useRef('');
  const [assistantNoticeTarget, setAssistantNoticeTarget] = useState<{ id: string }>();
  const clearAssistantNoticeTarget = useCallback(() => setAssistantNoticeTarget(undefined), []);
  const openSessionAttention = useCallback((sessionId: string, messageId?: string) => {
    const normalized = sessionId.trim();
    if (!normalized) return;
    if (normalized === PERSONAL_ASSISTANT_SESSION) {
      pendingSessionAttentionRef.current = '';
      void openNoticeSource(normalized);
      setAssistantNoticeTarget(messageId ? { id: messageId } : undefined);
      return;
    }

    setSettingsOpen(false);
    setSection('chat');
    pendingSessionAttentionRef.current = normalized;
    if (openConversation(normalized)) {
      pendingSessionAttentionRef.current = '';
    }
  }, [openConversation, openNoticeSource]);

  const consumeSessionAttentionOpen = useCallback(async () => {
    const consume = window.cardbushDesktop?.consumeSessionAttentionOpen;
    if (!consume) return;
    for (let index = 0; index < 20; index += 1) {
      const intent = await consume().catch(() => null);
      if (!intent) break;
      openSessionAttention(intent.sessionId, intent.messageId);
    }
  }, [openSessionAttention]);

  useEffect(() => {
    const dispose = window.cardbushDesktop?.onOpenSessionAttention?.(() => {
      void consumeSessionAttentionOpen();
    });
    void consumeSessionAttentionOpen();
    return dispose;
  }, [consumeSessionAttentionOpen]);

  useEffect(() => {
    const pending = pendingSessionAttentionRef.current;
    if (!pending || !chat.conversations.some((conversation) => conversation.id === pending)) {
      return;
    }
    openSessionAttention(pending);
  }, [chat.conversations, openSessionAttention]);

  const addProject = useCallback(async () => {
    const selected = await pickWorkspace({ language, projects: projectItems });
    if (!selected) {
      return;
    }
    const title = basename(selected);
    let branch = '';
    let changedCount = 0;
    try {
      const git = await window.cardbushDesktop?.gitInfo?.(selected);
      branch = git?.branch ?? '';
      changedCount = git?.changedFiles.length ?? 0;
    } catch {
      branch = '';
    }
    const recoveredProjectConversation = chat.conversations
      .find((conversation) => {
        const projectDir = conversationProjectRoot(conversation);
        return Boolean(projectDir && samePath(projectDir, selected));
      });
    const projectId = conversationProjectId(recoveredProjectConversation);
    setProjectItems((current) => {
      const existing = current.find((item) => samePath(item.rootPath, selected));
      if (existing) {
        return current.map((item) =>
          item.id === existing.id
            ? { ...item, missing: false, archived: false, branch, changedCount }
            : item,
        );
      }
      const existingIdentity = projectId
        ? current.find((item) => item.id === projectId)
        : undefined;
      if (existingIdentity) {
        return current.map((item) =>
          item.id === existingIdentity.id
            ? {
                ...item,
                rootPath: selected,
                missing: false,
                archived: false,
                branch,
                changedCount,
              }
            : item,
        );
      }
      return [
        {
          id: projectId || stableProjectId(selected),
          title,
          rootPath: selected,
          branch,
          changedCount,
        },
        ...current,
      ];
    });
  }, [chat.conversations, runtimeStartup.phase, language, projectItems]);

  const renameProject = useCallback(async (
    project: ProjectItem,
    title: string,
    renameFolder: boolean,
  ): Promise<string | null> => {
    const nextTitle = title.trim();
    if (!nextTitle) return uiText(language)('app.projectNameIsRequired');
    if (!renameFolder || basename(project.rootPath) === nextTitle) {
      setProjectItems((current) => current.map((item) =>
        item.id === project.id ? { ...item, title: nextTitle } : item,
      ));
      return null;
    }
    if (project.missing) {
      return uiText(language)('app.theProjectFolderIsMissingLocateOr');
    }
    if (Object.keys(chat.runningByConversation).length > 0) {
      return uiText(language)('app.aConversationIsStillRunningStopOr');
    }
    const renameDirectory = window.cardbushDesktop?.renameProjectDirectory;
    if (!renameDirectory) {
      return uiText(language)('app.folderRenameIsUnavailable');
    }

    let moved: Awaited<ReturnType<typeof renameDirectory>>;
    try {
      moved = await renameDirectory({ rootPath: project.rootPath, name: nextTitle });
    } catch (caught) {
      return caught instanceof Error ? caught.message : String(caught);
    }
    if (!moved.changed) {
      setProjectItems((current) => current.map((item) =>
        item.id === project.id ? { ...item, title: nextTitle, missing: false } : item,
      ));
      return null;
    }

    try {
      await chat.relocateProjectConversations(
        project.id,
        moved.previousPath,
        moved.nextPath,
      );
    } catch (caught) {
      const rollbackName = basename(moved.previousPath);
      const rolledBack = await renameDirectory({
        rootPath: moved.nextPath,
        name: rollbackName,
      }).then(() => true).catch(() => false);
      if (rolledBack) {
        return uiText(language)('app.sessionMigrationFailedAndTheFolderName', { value1: caught instanceof Error ? caught.message : String(caught) });
      }
      setProjectItems((current) => current.map((item) =>
        item.id === project.id
          ? { ...item, title: nextTitle, rootPath: moved.nextPath, missing: false }
          : item,
      ));
      return uiText(language)('app.theFolderWasRenamedButSomeSession');
    }

    setProjectItems((current) => {
      const next = current.map((item) =>
        item.id === project.id
          ? { ...item, title: nextTitle, rootPath: moved.nextPath, missing: false }
          : item,
      );
      persistProjectItems(next);
      return next;
    });
    return null;
  }, [chat, language]);

  const handleProjectAction = useCallback(
    async (action: ProjectAction, project: ProjectItem) => {
      if (action === 'open') {
        if (project.rootPath.startsWith('ssh://')) {
          const targetId = conversationMatchesScope(chat.activeConversation, {
            mode: 'project', projectId: project.id, projectDir: project.rootPath,
          }) ? chat.activeConversationId : '';
          const selected = await pickWorkspace({ language, initialPath: project.rootPath, projects: projectItems });
          if (selected) {
            try { await changeWelcomeProject(selected, undefined, targetId); }
            catch (error) { void showUiError(uiText(language)('app.workspaceSwitchFailed'), error instanceof Error ? error.message : String(error)); }
          }
          return;
        }
        await window.cardbushDesktop?.openPath?.(project.rootPath);
        return;
      }
      if (action === 'newChat') {
        createConversation(project.rootPath);
        return;
      }
      if (action === 'refreshGit') {
        try {
          const git = await window.cardbushDesktop?.gitInfo?.(project.rootPath);
          setProjectItems((current) =>
            current.map((item) =>
              item.id === project.id
                ? {
                    ...item,
                    branch: git?.branch ?? item.branch,
                    changedCount: git?.changedFiles.length ?? 0,
                  }
                : item,
            ),
          );
        } catch {
          setProjectItems((current) =>
            current.map((item) =>
              item.id === project.id ? { ...item, branch: '', changedCount: 0 } : item,
            ),
          );
        }
        return;
      }
      if (action === 'rename') {
        setProjectRenameTarget(project);
        return;
      }
      if (action === 'remove') {
        if (conversationMatchesScope(chat.activeConversation, {
          mode: 'project',
          projectId: project.id,
          projectDir: project.rootPath,
        })) {
          chat.clearConversationSelection();
        }
        setProjectItems((current) => current.filter((item) => item.id !== project.id));
        return;
      }
      if (
        action === 'archive' &&
        !project.archived &&
        conversationMatchesScope(chat.activeConversation, {
          mode: 'project',
          projectId: project.id,
          projectDir: project.rootPath,
        })
      ) {
        chat.clearConversationSelection();
      }
      setProjectItems((current) =>
        current.map((item) => {
          if (item.id !== project.id) {
            return item;
          }
          if (action === 'pin') {
            return { ...item, pinned: !item.pinned };
          }
          if (action === 'archive') {
            return { ...item, archived: !item.archived };
          }
          return item;
        }),
      );
    },
    [chat.activeConversation, chat.activeConversationId, chat.clearConversationSelection, createConversation, changeWelcomeProject, language, projectItems],
  );

  const refreshProjectGitStatus = useCallback(async (rootPath: string) => {
    const root = rootPath.trim();
    if (!root || !window.cardbushDesktop?.gitInfo) {
      return;
    }
    try {
      const git = await window.cardbushDesktop.gitInfo(root);
      setProjectItems((current) =>
        current.map((item) =>
          samePath(item.rootPath, root)
            ? {
                ...item,
                branch: git.branch || item.branch,
                changedCount: git.changedFiles.length,
              }
            : item,
        ),
      );
    } catch {
      setProjectItems((current) =>
        current.map((item) =>
          samePath(item.rootPath, root)
            ? { ...item, branch: item.branch ?? '', changedCount: 0 }
            : item,
        ),
      );
    }
  }, []);

  const setChangeReportsReverted = useCallback(
    async (conversationId: string, reports: ConversationChangeReport[], reverted: boolean, busyId: string) => {
      if (workspaceChangeBusyRef.current || reports.length === 0) return;
      if (chat.processingConversationIds.has(conversationId)) {
        setChangeReviewNotice(uiText(language)('app.waitForThisTurnToCompleteOr'));
        return;
      }
      const conversation = chat.conversations.find(item => item.id === conversationId);
      const root = changeRootForConversation(conversation) || '';
      const action = (reverted ? uiText(language)('app.revert') : uiText(language)('app.undoRevert'));
      if (reverted && !window.confirm(uiText(language)('app.revertTheseChangesFileVersionsWillBe'))) return;
      workspaceChangeBusyRef.current = true;
      setRevertingChangeId(busyId);
      setChangeReviewNotice('');
      // Changes to the same file must be undone newest first and restored oldest first.
      const ordered = reverted ? [...reports].reverse() : reports;
      const markCompleted = (completed: ConversationChangeReport[], legacy: boolean) => {
        const keys = completed.map(report => workspaceChangeKey(conversationId, report));
        for (const key of keys) {
          if (legacy && reverted) legacyRevertKeysRef.current.add(key);
          else legacyRevertKeysRef.current.delete(key);
        }
        saveLegacyRevertKeys(legacyRevertKeysRef.current);
        setRevertedChangeStates(current => {
          const next = new Map(current);
          for (const key of keys) next.set(key, reverted);
          return next;
        });
      };
      const applyLegacy = async (group: ConversationChangeReport[]) => {
        const desktop = window.cardbushDesktop;
        const changes = group.map(report => ({ report, files: serializeToolChangeReport(report) }));
        if (!root || changes.some(item => !item.files.length) || !desktop?.revertFileChanges || !desktop.restoreFileChanges) {
          throw new Error(uiText(language)('app.noUsableFileSnapshotOrDesktopRestore'));
        }
        const write = async (item: typeof changes[number], reverse: boolean) => reverse
          ? (await desktop.revertFileChanges(root, item.files)).revertedFiles
          : (await desktop.restoreFileChanges(root, item.files)).restoredFiles;
        const applied: typeof changes = [];
        let count = 0;
        try {
          for (const item of changes) {
            count += await write(item, reverted);
            applied.push(item);
          }
        } catch (caught) {
          const failures: string[] = [];
          for (const item of applied.reverse()) {
            try { await write(item, !reverted); }
            catch (rollbackError) {
              markCompleted([item.report], true);
              failures.push(errorMessage(rollbackError));
            }
          }
          if (failures.length) throw new Error(errorMessage(caught) + '\n' + (uiText(language)('app.someFilesCouldNotBeRolledBack')) + failures.join('\n'));
          throw caught;
        }
        markCompleted(group, true);
        return count;
      };
      const applySnapshots = async (turnIds: string[]) => reverted
        ? (await revertSessionWorkspaceChanges(conversationId, turnIds)).revertedFiles
        : (await restoreSessionWorkspaceChanges(conversationId, turnIds)).restoredFiles;
      try {
        let changedFiles = 0;
        const allSnapshots = ordered.every(report => report.turnId?.trim()
          && !legacyRevertKeysRef.current.has(workspaceChangeKey(conversationId, report)));
        if (allSnapshots) {
          try {
            changedFiles = await applySnapshots([...new Set(ordered.map(report => report.turnId!.trim()))]);
            markCompleted(ordered, false);
          } catch (caught) {
            // A conflict or missing redo image must never turn into an unchecked diff fallback.
            if (!reverted || !snapshotRevertFallbackAllowed(caught)) throw caught;
            changedFiles += await applyLegacy(ordered);
          }
        } else {
          const completedKeys = new Set<string>();
          const legacyKeys = new Set(legacyRevertKeysRef.current);
          for (const report of ordered) {
            const key = workspaceChangeKey(conversationId, report);
            if (completedKeys.has(key)) continue;
            const group = ordered.filter(item => workspaceChangeKey(conversationId, item) === key);
            const turnId = report.turnId?.trim();
            if (!turnId || legacyKeys.has(key)) {
              changedFiles += await applyLegacy(group);
            } else {
              try {
                changedFiles += await applySnapshots([turnId]);
                markCompleted(group, false);
              } catch (caught) {
                if (!reverted || !snapshotRevertFallbackAllowed(caught)) throw caught;
                changedFiles += await applyLegacy(group);
              }
            }
            completedKeys.add(key);
          }
        }
        setChangeReviewNotice(uiText(language)(reverted ? 'changes.reverted' : 'changes.restored', { count: changedFiles }));
        if (root) await refreshProjectGitStatus(root);
      } catch (caught) {
        const message = action + (uiText(language)('app.failed')) + workspaceRevertErrorMessage(caught, language);
        setChangeReviewNotice(message);
        window.alert(message);
      } finally {
        workspaceChangeBusyRef.current = false;
        setRevertingChangeId('');
      }
    }, [chat.conversations, chat.processingConversationIds, language, refreshProjectGitStatus],
  );
  const revertChangeReport = useCallback((conversationId: string, report: ConversationChangeReport) =>
    setChangeReportsReverted(conversationId, [report],
      !workspaceChangeReverted(revertedChangeStates, conversationId, report), report.id),
    [revertedChangeStates, setChangeReportsReverted]);
  const revertActiveConversationChangeReport = useCallback((report: ConversationChangeReport, message: ChatMessage) =>
    revertChangeReport(message.conversationId?.trim() || chat.activeConversationId, report),
    [chat.activeConversationId, revertChangeReport]);
  const openActiveConversationChangeReview = useCallback((filePath?: string) => {
    if (!chat.activeConversationId) return;
    openChangeReviewInspector(chat.activeConversationId, typeof filePath === 'string' ? filePath.trim() : '');
  }, [chat.activeConversationId, openChangeReviewInspector]);

  const openSettings = useCallback((
    targetSection?: SettingsPage,
    pluginTab?: 'plugins' | 'skills',
  ) => {
    if (drawerLayout) collapseSidebar();
    if (targetSection) {
      setSettingsInitialSection(targetSection);
      setSettingsPluginTab(pluginTab ?? 'plugins');
    }
    setSettingsMounted(true);
    setSettingsOpen(true);
  }, [drawerLayout, collapseSidebar]);
  const markSettingsReady = useCallback(() => setSettingsReady(true), []);
  usePageEntrance(mainStageRef, section === 'home' ? JSON.stringify(homePage) : section, !settingsVisible && !workspacePage, { animateOnMount: false });

  const toggleSkillEnabled = useCallback((skillName: string, enabled: boolean) => {
    setDisabledSkillNames((current) => {
      const next = new Set(current);
      if (enabled) {
        next.delete(skillName);
      } else {
        next.add(skillName);
      }
      persistDisabledSkillNames(next);
      return next;
    });
  }, []);


  const inspectorConversationOptions = useMemo(() => ({
    theme, thinkingVisible: appSettings.thinking.visible, guidanceDeliveryMode: appSettings.guidance.deliveryMode,
    visualInputEnabled, disabledSkillNames, onToggleSkill: toggleSkillEnabled, onConfigureModels: () => openSettings('models'),
  }), [theme, appSettings.thinking.visible, appSettings.guidance.deliveryMode, visualInputEnabled, disabledSkillNames, toggleSkillEnabled, openSettings]);

  const setVisualInputEnabled = useCallback(
    (enabled: boolean) => {
      const nextEnabled = enabled && visualInputAvailable;
      setVisualInputEnabledSetting(nextEnabled);
      persistVisualInputEnabled(nextEnabled);
    },
    [visualInputAvailable],
  );

  // Keep the sidebar outside high-frequency chat/reasoning renders. These
  // handlers used to be recreated by App on every message update, defeating
  // React.memo and making an unrelated stream interrupt title animations.
  const handleSidebarSectionChange = useCallback((nextSection: AppSection) => {
    setSettingsOpen(false);
    if (drawerLayout) collapseSidebar();
    if (section === nextSection || (section !== 'assistant' && nextSection !== 'assistant')) revealConversation();
    setSection(nextSection);
  }, [section, revealConversation, drawerLayout, collapseSidebar]);
  const handleSidebarConversationChange = useCallback((conversationId: string) => {
    if (section === 'chat' && conversationId === chat.activeConversationId) revealConversation();
    openConversation(conversationId);
    if (drawerLayout) collapseSidebar();
  }, [openConversation, drawerLayout, collapseSidebar, revealConversation, section, chat.activeConversationId]);
  const handleSidebarCreateConversation = useCallback(() => {
    createConversation();
    if (drawerLayout) collapseSidebar();
  }, [createConversation, drawerLayout, collapseSidebar]);
  const handleSidebarAddProject = useCallback(() => {
    void addProject();
  }, [addProject]);
  const handleSidebarProjectAction = useCallback((
    action: ProjectAction,
    project: ProjectItem,
  ) => {
    void handleProjectAction(action, project);
  }, [handleProjectAction]);
  const handleSidebarOpenConversationChanges = useCallback((conversationId: string) => {
    setSettingsOpen(false);
    openChangeReviewInspector(conversationId);
    if (drawerLayout) collapseSidebar();
  }, [openChangeReviewInspector, drawerLayout, collapseSidebar]);
  useEffect(() => window.cardbushDesktop?.onOpenDesktopHome?.(() => {
    setSettingsOpen(false);
    handleSidebarSectionChange('assistant');
  }), [handleSidebarSectionChange]);
  const handleSidebarOpenSettings = useCallback(() => {
    openSettings();
  }, [openSettings]);
  const handleSearchOpenConversation = useCallback((conversationId: string) => {
    setSettingsOpen(false);
    openConversation(conversationId);
  }, [openConversation]);
  const handlePreviousConversation = useCallback((conversationId: string) => {
    setSettingsOpen(false);
    chat.openConversation(conversationId);
    setSection('chat');
    setConversationPromptFocus(value => value + 1);
  }, [chat.openConversation]);
  const conversationNavigation = usePreviousConversationShortcut({
    activeConversationId: chat.activeConversationId,
    conversations: chat.conversations,
    preparedConversations: chat.preparedConversations,
    enabled: destination === 'chat' && !settingsOpen && !conversationSearch.open,
    onOpenConversation: handlePreviousConversation,
  });
  const [chatActionsTarget, setChatActionsTarget] = useState<HTMLSpanElement | null>(null);
  const [conversationActionsTarget, setConversationActionsTarget] = useState<HTMLDivElement | null>(null);
  const navigationSection = currentPage.section;
  const splitCoverClass = !workspacePage && !settingsOpen && splitOpen
    ? inspectorCover ? ' inspector-covered' : conversationCovered ? ' inspector-conversation-covered' : '' : '';
  const assistantVisible = navigationSection === 'assistant';
  const readingAssistant = destination === 'assistant' && !settingsOpen && !inspectorControlsVisible && !(drawerLayout && !sidebarCollapsed);
  useEffect(() => {
    window.cardbushDesktop?.setAssistantPageVisible?.(readingAssistant);
    return () => window.cardbushDesktop?.setAssistantPageVisible?.(false);
  }, [readingAssistant]);
  const assistantProfile = useAssistantProfile();
  const lastChatPage = useRef<'assistant' | 'chat'>('assistant');
  useEffect(() => {
    if (destination === 'assistant' || destination === 'chat') lastChatPage.current = destination;
  }, [destination]);
  const titlePage = destination === 'assistant' || destination === 'chat' ? destination : lastChatPage.current;
  const viewingConversation = !settingsOpen && (destination === 'assistant' ||
    (destination === 'chat' && Boolean(chat.activeConversation) && !chat.preparedConversations.some(item => item.id === chat.activeConversationId)));
  const titleSessionId = titlePage === 'assistant' ? PERSONAL_ASSISTANT_SESSION : chat.activeConversationId;
  const chatAttention = chat.attentionByConversation[chat.activeConversationId];
  const running = chat.sending || Boolean(chat.activeTurnId) || chat.processingConversationIds.has(chat.activeConversationId);
  const titleActivity = titlePage === 'chat' ? quickInputState({
    language, messages: [], sending: running, stopping: chat.stopping, recovery: chat.activeConnectionRecovery,
    waiting: chatAttention?.kind === 'interaction' || Boolean(chat.pendingInteraction && chat.pendingInteraction.sessionId === chat.activeConversationId),
  }) : undefined;
  const titleStatus = titleActivity?.state === 'waiting' ? uiText(language)('sessionAttention.confirmationPending')
    : titleActivity && titleActivity.state !== 'idle' ? titleActivity.label : undefined;
  const chatTitle = conversationDisplayTitle(chat.activeConversation?.title ?? '') || uiText(language)('chatSidebar.newChat');
  const title = titlePage === 'assistant' ? assistantProfile.name : chatTitle;
  const coverActive = inspectorControlsVisible && !settingsVisible;
  const coverAction = coverActive ? inspectorViewAction : undefined;
  const openCoverInput = useCallback(() => {
    if (section !== 'assistant' && section !== 'md-presentation' && section !== 'team' && section !== 'chat') setSection('chat');
    setQuickInputOpen(true);
  }, [section, setSection, setQuickInputOpen]);
  const sidebarOverlay = !sidebarCollapsed && (drawerLayout || (!settingsOpen && inspectorCover && !sidebarLocked));
  const coverInput = canOpenQuickInput && !settingsVisible && !sidebarOverlay ? openCoverInput : undefined;
  const coverMenu = useInspectorCoverMenu({
    language, scope: JSON.stringify([inspectorWorkspaceId, activeInspectorTabIdentity]),
    onBack: returnFromInspector, onInput: coverInput,
  });
  const canObserveTasks = backendCapabilities.subagentObservability &&
    backendCapabilities.subagentObservabilityProtocol === SUBAGENT_DISPATCH_EVENT_PROTOCOL;
  const openTaskTab = (detail: WorkSummaryInspectorDetail) => {
    if (detail.sessionId !== titleSessionId) return;
    setQuickInputOpen(false);
    openWorkSummaryTab(detail);
    if (!inspectorCover) enterInspectorCover();
  };
  const titleSummary = conversationTitlebar === 'assistant' ? {
    sessionId: PERSONAL_ASSISTANT_SESSION, messages: regionConversation?.messages ?? [], changeReports: [],
    running: regionConversation?.busy, subagentObservabilityAvailable: canObserveTasks, teamAvailable: backendCapabilities.teamMode, onOpenTask: openTaskTab,
  } : conversationTitlebar === 'chat' && viewingConversation && !chat.messagesLoading ? {
    sessionId: chat.activeConversationId, messages: chat.activeMessages, changeReports: changeReportsByConversation[chat.activeConversationId] ?? [],
    workspaceRoot: activeProjectDir, pathAliases: activeProjectPathAliases, running, activeTurnId: chat.activeTurnId,
    onOpenChangeReview: () => openActiveConversationChangeReview(), subagentObservabilityAvailable: canObserveTasks, teamAvailable: backendCapabilities.teamMode, onOpenTask: openTaskTab,
  } : undefined;
  const eventInbox = (sessionId: string) => <ConversationEventInbox key={sessionId} sessionId={sessionId} items={chat.unreadEventResults}
    language={language} requestedRunId={!settingsVisible && !workspacePage && requestedEvent?.sourceId === sessionId ? requestedEvent.runId : undefined}
    onLocated={clearRequestedEvent}/>;
  const chatActionsSlot = !workspacePage && section !== 'home' && section !== 'chat' && section !== 'assistant' && !settingsOpen
    ? <span className="window-chat-actions no-drag" ref={setChatActionsTarget}/> : null;
  const [projectsHost, setProjectsHost] = useState<HTMLDivElement | null>(null);
  const hasWorkspaceSidebar = navigationSection !== 'team' && navigationSection !== 'md-presentation';
  const showChatRail = sidebarCollapsed || hasWorkspaceSidebar;
  const [requestedTurn, setRequestedTurn] = useState<{ sessionId: string; turnId: string } | null>(null);
  const clearRequestedTurn = useCallback(() => setRequestedTurn(null), []);
  const openRecentConversation = useCallback((id: string, returnToCall = false) => {
    revealConversation();
    if (id === PERSONAL_ASSISTANT_SESSION) setSection('assistant');
    else if (!id) { if (chat.activeConversationId) chat.clearConversationSelection(); setSection('chat'); }
    else if (returnToCall && id === creationSessionId) setSection('md-presentation');
    else if (returnToCall && id === teamInspector?.sessionId) setSection('team');
    else if (!openConversation(id)) {
      // An unsent draft already owns its composer but is not in the saved history yet.
      if (id !== chat.activeConversationId) return;
      setSection('chat');
    }
    setSettingsOpen(false);
    if (drawerLayout) collapseSidebar();
    setRequestedTurn(null);
  }, [chat.activeConversationId, chat.clearConversationSelection, creationSessionId, teamInspector?.sessionId, openConversation, revealConversation, drawerLayout, collapseSidebar]);
  const assistantEntry = <AssistantStageButton language={language} active={assistantVisible} unread={assistantUnread}
    onOpen={() => openRecentConversation(PERSONAL_ASSISTANT_SESSION)}/>;
  const openWorkspaceNotice = async (notice: WorkspaceNotice) => {
    if (notice.type === 'event') return openEventResult(notice.item);
    const { sessionId, kind, turnId } = notice.item;
    if (!await openNoticeSource(sessionId)) return;
    if (kind === 'error') chat.clearSessionAttention(sessionId, 'error');
    if (turnId && kind !== 'interaction' && sessionId !== PERSONAL_ASSISTANT_SESSION) setRequestedTurn({ sessionId, turnId });
  };
  useEffect(() => {
    const visibleId = section === 'assistant' ? PERSONAL_ASSISTANT_SESSION : section === 'chat' ? chat.activeConversationId : undefined;
    if (requestedTurn && (settingsOpen || visibleId !== requestedTurn.sessionId)) clearRequestedTurn();
  }, [section, settingsOpen, chat.activeConversationId, requestedTurn, clearRequestedTurn]);
  const showHomePage = (page: HomePage) => {
    revealConversation();
    setSettingsOpen(false);
    setSection('home');
    setHomePage(page);
    if (drawerLayout) collapseSidebar();
  };
  const showProjectPage = (project?: ProjectItem) => showHomePage(project ? {kind:'project', id:project.id} : {kind:'projects'});
  const showEvents = () => showHomePage({kind:'events'});
  const handleSearchCreateConversation = useCallback(() => {
    setSettingsOpen(false);
    createConversation();
  }, [createConversation]);
  const projectsActive = currentPage.section === 'home' && homeShowsProjects;
  const conversationInbox = <RecentConversationBar key={JSON.stringify([currentPage, inspectorOpen && inspectorCover])}
    actions={chatActionsSlot} language={language} notices={chat.workspaceNotices} openNotice={openWorkspaceNotice}/>;
  const workspaceNavigation = <WorkspaceChatNavigation language={language} projectsActive={projectsActive}
    eventsActive={currentPage.section === 'home' && !homeShowsProjects} onEvents={showEvents}
    onProjects={() => showProjectPage()} onNewChat={handleSidebarCreateConversation}/>;
  const handleSearchOpenFiles = useCallback(() => {

    setSettingsOpen(false);
    void openInspectorFiles(activeStartTabId);
  }, [activeStartTabId, openInspectorFiles]);
  const handleSearchAddProject = useCallback(() => {

    setSettingsOpen(false);
    void addProject();
  }, [addProject]);

  const toggleSidebar = () => setSidebarCollapsed(collapsed => !collapsed);
  const toggleRegion = (tabId: string) => setRegionSelectionId(id => id === tabId ? '' : tabId);
  const canSelectRegion = !workspacePage && !settingsOpen && inspectorOpen && displayedInspectorTarget && !activeStartTabId;
  const windowMenus = applicationMenus(language, {
    openPlugins: () => { setSettingsOpen(false); setSection('plugins'); },
    openAutomations: showEvents,
    newConversation: () => { handleSearchCreateConversation(); setConversationPromptFocus(value => value + 1); },
    openProject: window.cardbushDesktop?.pickProjectDirectory ? handleSearchAddProject : undefined,
    openFiles: window.cardbushDesktop?.pickAttachments ? handleSearchOpenFiles : undefined,
    openSettings: () => openSettings(),
    showShortcuts: () => openSettings('shortcuts'),
    openDiagnostics: () => openSettings('diagnostics'),
    toggleSidebar,
    toggleSidebarLock: compactLayout ? undefined : toggleSidebarLock,
    toggleInspector: () => {

      if (settingsOpen) { setSettingsOpen(false); setInspectorOpen(true); }
      else toggleInspector();
    },
    search: conversationSearch.show,
    selectRegion: canSelectRegion ? () => toggleRegion(activeInspectorTabIdentity) : undefined,
    openBrowser: () => { setSettingsOpen(false); openNewBrowserInspectorTab(); },
    focusBrowserAddress: !settingsOpen && inspectorOpen && displayedInspectorTarget &&
      isInspectorBrowserTarget(displayedInspectorTarget.target, displayedInspectorTarget.mediaType)
      ? () => {
        const address = inspectorLayout
          ? document.querySelector<HTMLInputElement>(`[data-inspector-page-id="${CSS.escape(activeInspectorTabIdentity)}"] .right-inspector-address input`)
          : inspectorAddressRef.current;
        address?.focus(); address?.select();
      } : undefined,
    reloadBrowser: !settingsOpen && inspectorOpen && displayedInspectorTarget && activeInspectorNavigation &&
      inspectorWebviewRefs.current.has(activeInspectorTabIdentity)
      ? () => inspectorWebviewRefs.current.get(activeInspectorTabIdentity)?.reload() : undefined,
    openReview: inspectorReviewAvailable ? () => { setSettingsOpen(false); openChangeReviewInspector(inspectorConversationId); } : undefined,
    openHistory: section === 'chat' && chat.activeConversationId
      ? () => { setSettingsOpen(false); openWorkSummaryTab({ kind: 'turn-history', sessionId: chat.activeConversationId }, activeStartTabId); } : undefined,
    openShadow: inspectorShadowAvailable ? () => { setSettingsOpen(false); openShadowInspectorTab(); } : undefined,
    previousConversation: conversationNavigation.canGoPrevious ? conversationNavigation.previous : undefined,
    forward: pageNavigation.canGoForward ? pageNavigation.forward : undefined,
  }, { sidebarVisible: !sidebarCollapsed, sidebarLocked, inspectorVisible: inspectorOpen && !settingsOpen,
    native: Boolean(window.cardbushDesktop?.executeWindowMenuAction), externalLinks: Boolean(window.cardbushDesktop?.openExternal) });

  return (
    <UiLanguageProvider language={language}>
    <PageNavigationContext.Provider value={pageNavigation}>
    <WorkspaceChangeStateContext.Provider value={workspaceChangeState}>
    <ConversationExtractionProvider activeSessionId={chat.activeConversationId} language={language}
      contextWindowTokens={appSettings.managedModelConfigs.find(config => config.id === chat.selectedModel)?.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS}
      onOpen={handlePreviousConversation} onFork={async sessionId => {
        const fork = await forkConversation(sessionId);
        await chat.reloadConversations();
        handlePreviousConversation(fork.id);
      }}>
    <ApplicationVoiceHost>
    <ImageGalleryProvider sessionId={chat.activeConversationId} messages={chat.activeMessages}
      workspaceRoot={activeProjectDir} pathAliases={activeProjectPathAliases} language={language}>
    <div
      className={`app ${themeClassNames(theme)}`}
      lang={language}
      style={appStyle}
      data-translucent-sidebar={appearance.translucentSidebar}
      data-window-material-preference={windowMaterial}
      data-desktop-workspace=""
      data-conversation-titlebar={conversationTitlebar}
      data-pointer-cursor={appearance.pointerCursor}
      data-diff-indicators={appearance.diffIndicators}
    >
      <ProfileCenter language={language} ready={runtimeStartup.phase === 'ready'} prepare={chat.prepareAssistantRequest}
        settings={() => openSettings()}>
      <ApplicationLauncher language={language} onNavigate={(application, environmentId) => {

        if (application.kind === 'web') { setSettingsOpen(false); openInspectorTarget({ target: application.target, title: application.title }); return; }
        if (environmentId && application.kind === 'builtin' && application.target === 'plugins') { openSettings('mcp', 'plugins'); return; }
        setSettingsOpen(false);
        if (application.kind === 'plugin' && application.launch?.kind === 'renderer') { requestPluginApplication(application.target, application.launch.extensionId); setSection('plugins'); }
        else setSection(application.target === 'components' ? 'components' : application.target === 'team' ? 'team' : application.target === 'md-presentation' ? 'md-presentation' : 'plugins');
        if (drawerLayout) collapseSidebar();
      }}/>
      <GlobalTooltip/>
      <WindowFrame
        language={language}
        sidebarCollapsed={sidebarCollapsed}
        menus={windowMenus}
        actions={<>{conversationInbox}{conversationTitlebar && <div className="window-conversation-actions no-drag" ref={setConversationActionsTarget}
          inert={drawerLayout && !sidebarCollapsed || undefined}/>}</>}
        onBack={pageNavigation.canGoBack ? pageNavigation.back : settingsOpen ? () => setSettingsOpen(false) : undefined}
        onForward={pageNavigation.canGoForward ? pageNavigation.forward : undefined}
        onInspectorHistory={(direction, tabId = activeInspectorTabIdentity) => {
          if (!visibleInspectorTabIds.has(tabId)) return;
          const tab = inspectorTabs.find(item => item.id === tabId);
          if (tab) inspectorHistoryActions({ tab, navigation: inspectorNavigationByTarget[tabId],
            handle: inspectorWebviewRefs.current.get(tabId), onStep: stepStartHistory })[direction]?.();
        }}
        onError={error => { void showUiError(uiText(language)('app.actionFailed'), errorMessage(error)); }}
      >
        <WindowConversationBar language={language} assistantName={assistantProfile.name} activeView={conversationTitlebar} summary={titleSummary} viewingConversation={viewingConversation}
          conversation={{ id: titleSessionId, title, status: titleStatus, activity: titleActivity?.state }} open={openRecentConversation}/>
      </WindowFrame>
      {conversationSearch.open && <ConversationSearchDialog
        language={language}
        conversations={chat.conversations}
        projects={projectItems}
        runningConversationIds={chat.processingConversationIds}
        onClose={conversationSearch.close}
        onOpenConversation={handleSearchOpenConversation}
        onCreateConversation={handleSearchCreateConversation}
        onAddProject={window.cardbushDesktop?.pickProjectDirectory ? handleSearchAddProject : undefined}
        onOpenFiles={window.cardbushDesktop?.pickAttachments ? handleSearchOpenFiles : undefined}
      />}
      <PageNavigationScope.Provider value={`main:${navigationSection}`}>
      <RegionConversationContext.Provider value={setHostRegionConversation}>
      <ConversationInspectorContext.Provider value={conversationInspectorContext}>
      <main
        className={`desktop-shell${sidebarCollapsed ? ' sidebar-is-collapsed' : ''}${windowMaximized ? ' window-maximized' : ' window-restored'}${inspectorLayout ? ' inspector-multi-page' : ''}${splitCoverClass}`}
        data-page={navigationSection}
        data-sidebar-layout={drawerLayout ? 'drawer' : 'docked'}
        data-sidebar-locked={sidebarLocked || undefined}
        data-settings-visible={settingsVisible || undefined}
      >
          <WindowSidebarToggle language={language} collapsed={sidebarCollapsed} onToggle={toggleSidebar}/>
          <CompactSidebarBackdrop visible={sidebarOverlay} language={language} onClose={collapseSidebar} />
          {(showChatRail || projectsHost) && <ChatSidebar showRail={showChatRail}
            showSessionGroups={!sidebarCollapsed} onOpenSidebarConversation={openRecentConversation}
            language={language}
            section={projectsActive ? 'projects' : navigationSection} workspaceNavigation={workspaceNavigation} assistantEntry={assistantEntry}
            activeConversationId={navigationSection === 'chat' ? chat.activeConversationId : ''}
            runningConversationIds={chat.processingConversationIds}
            onConversationWorkspaceChange={(conversationId, project) => chat.setConversationProject(conversationId, project?.rootPath ?? null, project?.id ?? null)}
            attentionByConversation={chat.attentionByConversation}
            projects={projectItems}
            conversations={chat.conversations}
            changeReportsByConversation={sidebarChangeReportsByConversation}
            onSectionChange={handleSidebarSectionChange}
            onConversationChange={handleSidebarConversationChange}
            onAddProject={handleSidebarAddProject}
            onProjectAction={handleSidebarProjectAction}
            onRenameProject={(project, title) => renameProject(project, title, false)}
            onDeleteConversation={chat.deleteConversation}
            onRenameConversation={chat.renameConversation}
            onOpenConversationChanges={handleSidebarOpenConversationChanges}
            onOpenSettings={handleSidebarOpenSettings}
            onOpenArchives={() => openSettings('cache')}
            onOpenSearch={conversationSearch.show}
            projectsHost={projectsHost} onOpenProject={showProjectPage}
            onOpenTabWorkspace={() => {
              setSettingsOpen(false);
              if (navigationSection === 'tabs') { leaveWorkspacePage(); return; }
              openTabWorkspace();
              if (drawerLayout) collapseSidebar();
            }}
          />}
          {!sidebarCollapsed && (
            <>
              {navigationSection === 'team' ? (
                <NativeTeamSidebar softVisible workspaceNavigation={<>{workspaceNavigation}<SidebarApplications language={language}/></>} assistantEntry={assistantEntry}
                  language={language}
                  onOpenSettings={() => openSettings()}
                  onSelect={() => { if (drawerLayout) collapseSidebar(); }}
                />
              ) : navigationSection === 'md-presentation' ? (
                <CanvasSidebar language={language} softVisible workspaceNavigation={<>{workspaceNavigation}<SidebarApplications language={language}/></>} assistantEntry={assistantEntry}
                  onSelect={() => { if (drawerLayout) collapseSidebar(); }}/>
              ) : null}
              <SidebarResizer
                key={settingsOpen ? 'settings' : 'workspace'}
                language={language}
                width={sidebarWidth}
                onWidthChange={setSidebarWidth}
                onCollapse={collapseSidebar}
              />
            </>
          )}
          {settingsMounted && (
            <PageNavigationScope.Provider value="settings:shared">
            <Suspense fallback={null}>
              <LazySettingsView
                onOpenPluginPrompt={openPluginPrompt}
                active={settingsVisible}
                obscured={drawerLayout && !sidebarCollapsed}
                onReady={markSettingsReady}
                themePreference={themePreference}
                windowMaterial={windowMaterial}
                onWindowMaterialChange={setWindowMaterial}
                language={language}
                languageMode={languageMode}
                systemLanguage={systemLanguage}
                settings={appSettings}
                selectedModel={chat.selectedModel}
                defaultModelId={backendDefaultModelId}
                availableModels={availableModels}
                backendCapabilities={backendCapabilities}
                projects={projectItems}
                onRestoreProjects={ids => {
                  const restoredIds = new Set(ids);
                  setProjectItems(current => current.map(project =>
                    restoredIds.has(project.id) ? { ...project, archived: false } : project));
                }}
                skills={chat.skills}
                disabledSkillNames={disabledSkillNames}
                runtimeBusy={runningConversationIds.size > 0}
                initialSection={settingsInitialSection}
                onSectionChange={setSettingsInitialSection}
                initialPluginTab={settingsPluginTab}
                onThemePreferenceChange={setThemePreference}
                onLanguageModeChange={setLanguageMode}
                onSettingsChange={updateAppSettings}
                onUseModel={setBackendDefaultModelId}
                onConversationHistoryChanged={chat.reloadConversations}
                onRuntimeAssetsReloaded={reloadRuntimeAssetConfiguration}
                onToggleSkill={toggleSkillEnabled}
                onReloadSkills={chat.reloadSkills}
                onLoadSkillDetail={chat.loadSkillDetail}
                visualInputAvailable={visualInputAvailable}
                visualInputEnabled={visualInputEnabledSetting}
                onVisualInputEnabledChange={setVisualInputEnabled}
              />
            </Suspense>
            </PageNavigationScope.Provider>
          )}
          <section ref={mainStageRef} className="main-stage" aria-hidden={workspacePage || settingsVisible || undefined} inert={workspacePage || settingsVisible || inspectorControlsVisible || drawerLayout && !sidebarCollapsed ? true : undefined}>
            <AssistantView observeActivity={runtimeStartup.phase === 'ready'} active={section === 'assistant'} language={language} prepare={chat.prepareAssistantRequest}
              headerActionsTarget={conversationTitlebar === 'assistant' ? conversationActionsTarget : null}
              transcriptVisible={readingAssistant} noticeTarget={readingAssistant ? assistantNoticeTarget : undefined} onNoticeLocated={clearAssistantNoticeTarget}
              transcriptFooter={section === 'assistant' ? eventInbox(PERSONAL_ASSISTANT_SESSION) : undefined}
              inspectorOpen={inspectorOpen} onToggleInspector={toggleInspector} browserTabs={composerBrowserTabs} windowMaximized={windowMaximized}
              composerPortalTarget={section === 'assistant' && quickInputOpen ? quickInputTarget : null}
              composerControls={{ ...assistantModel, ...assistantPermissions, availableModels,
                onConfigureModels: () => openSettings('models'), referencePlanMode: chat.referencePlanMode, onReferencePlanModeChange: chat.setReferencePlanMode,
                reasoningLevelAvailable: backendCapabilities.reasoningLevelSelection,
                reasoningLevels: backendCapabilities.reasoningLevels,
                skills: chat.skills, disabledSkillNames, onToggleSkill: toggleSkillEnabled }}/>
              <HtmlComponentContext.Provider value={{ revision: chat.activeConversationId || '__new__', sessionId: chat.activeConversationId, language, running: chat.sending,
                fill: text => { setActiveDraft(text); setSection('chat'); },
                send: text => dispatchComponentMessage(text, { ready: runtimeStartup.phase === 'ready', model: chat.selectedModel, send: chat.sendMessage,
                  onError: error => { void showUiError(uiText(language)('app.componentMessageFailed'), error instanceof Error ? error.message : String(error)); } }),
                openBrowser: url => openInspectorTarget({ target: url }) }}>
            <DesktopCollection section={section} projectsRef={setProjectsHost} language={language} ready={runtimeStartup.phase === 'ready'} unavailable={runtimeStartup.phase === 'error'} visible={!settingsVisible && !workspacePage}
              page={homePage} onPage={setHomePage} projects={projectItems} conversations={chat.conversations}
              onProject={project => handleSidebarProjectAction('newChat', project)}
              onConversation={handleSidebarConversationChange}
              onAssistant={() => handleSidebarSectionChange('assistant')}/>
            {section === 'chat' && (
              <ComposerPortalContext.Provider value={quickInputOpen ? quickInputTarget : null}>
              <ChatPanel
                browserTabs={composerBrowserTabs}
                language={language}
                theme={theme}
                title={chatTitle}
                headerActionsTarget={conversationTitlebar === 'chat' ? conversationActionsTarget : null}
                sidebarCollapsed={sidebarCollapsed}
                windowMaximized={windowMaximized}
                inspectorOpen={inspectorOpen}
                onToggleInspector={toggleInspector}
                activeConversationId={chat.activeConversationId}
                activeProjectDir={activeProjectDir}
                projectPathAliases={activeProjectPathAliases}
                selectedProjectDir={activeConversationProjectDir}
                availableProjects={projectItems.filter((project) => !project.archived && !project.missing)}
                onWelcomeProjectChange={changeWelcomeProject}
                messages={chat.activeMessages}
                transcriptFooter={eventInbox(chat.activeConversationId)}
                teamAvailable={backendCapabilities.teamMode}
                changeReports={
                  changeReportsByConversation[chat.activeConversationId] ?? []
                }
                skills={chat.skills}
                disabledSkillNames={disabledSkillNames}
                subagentObservabilityAvailable={canObserveTasks}
                shadowAvailable={
                  section === 'chat' && backendCapabilities.shadowConversationActivation
                }
                shadowAccentColor={shadowAccentColor}
                shadowThemeVariables={importedThemeVariables}
                thinkingVisible={reasoningTraceVisible}
                guidanceDeliveryMode={appSettings.guidance.deliveryMode}
                loading={chat.loading || chat.messagesLoading}
                historyLoading={chat.messagesLoading}
                historyPages={chat.historyPages}
                requestedTurn={requestedTurn} onTurnLocated={clearRequestedTurn}
                sending={chat.sending}
                stopping={chat.stopping}
                activeTurnId={chat.activeTurnId}
                connectionRecovery={chat.activeConnectionRecovery}
                queueLocked={chat.queueLocked} queueLockPending={chat.queueLockPending} onToggleQueueLock={chat.toggleQueueLock}
                queuedMessageCount={chat.queuedMessageCount}
                queuedMessagePreview={chat.queuedMessagePreview}
                queuedMessages={chat.queuedMessages}
                pendingInteraction={chat.pendingInteraction}
                error={chat.error}
                notice={chat.notice}
                selectedModel={chat.selectedModel}
                selectedModelConfig={appSettings.managedModelConfigs.find(
                  (config) => config.id === chat.selectedModel,
                )}
                contextWindowMaxTokens={appSettings.managedModelConfigs.find(
                  (config) => config.id === chat.selectedModel,
                )?.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS}
                contextWindowUsage={chat.activeContextWindowUsage}
                availableModels={availableModels}
                referencePlanAvailable={backendCapabilities.taskPlan}
                referencePlanMode={chat.referencePlanMode}
                permissionMode={chat.permissionMode}
                subagentPermissionRouting={chat.subagentPermissionRouting}
                reasoningLevelAvailable={backendCapabilities.reasoningLevelSelection}
                reasoningLevel={chat.reasoningLevel}
                reasoningLevels={backendCapabilities.reasoningLevels}
                onModelChange={chat.setSelectedModel}
                onReferencePlanModeChange={chat.setReferencePlanMode}
                onPermissionModeChange={chat.setPermissionMode}
                onSubagentPermissionRoutingChange={chat.setSubagentPermissionRouting}
                onReasoningLevelChange={chat.setReasoningLevel}
                onConfigureModels={() => openSettings('models')}
                onCreateConversation={handleSidebarCreateConversation}
                onToggleSkill={toggleSkillEnabled}
                onRefreshActiveSession={refreshBackendAndActiveSession}
                onSend={chat.sendMessage}
                onVoiceSend={chat.sendVoiceMessage} voiceAgent={chat.voiceAgent}
                onRetryMessage={chat.retryFailedUserMessage}
                onRegenerate={chat.regenerateAssistantMessage}
                onEditUserMessage={chat.editUserMessageAndRegenerate}
                onGuideMessage={chat.sendTurnGuidance}
                onRetryGuidance={chat.retryTurnGuidance}
                onGuideQueuedMessage={chat.sendQueuedMessageAsGuidance}
                onRemoveQueuedMessage={chat.removeQueuedMessage}
                onReorderQueuedMessage={chat.reorderQueuedMessage}
                onRevertChangeReport={revertActiveConversationChangeReport}
                onOpenChangeReview={openActiveConversationChangeReview}
                onReplyInteraction={chat.replyToInteraction}
                onCancelInteraction={chat.cancelPendingInteraction}
                onCancel={chat.cancelSending}
                onClearError={chat.clearError}
                onClearNotice={chat.clearNotice}
                draft={activeDraft}
                onDraftChange={setActiveDraft}
              />
              </ComposerPortalContext.Provider>
            )}
            <VisitedFeaturePages current={settingsVisible || section === 'home' || section === 'chat' || section === 'assistant' ? undefined : section}>
              {feature => <FeaturePanel
                projects={projectItems}
                headerActionsTarget={section === feature && chatActionsSlot ? chatActionsTarget : null}
                creationChatOptions={{ theme, disabledSkillNames, onToggleSkill: toggleSkillEnabled, onConfigureModels: () => openSettings('models'), browserTabs: composerBrowserTabs,
                  onConversationChanged: () => { void chat.reloadConversations().catch(() => undefined); },
                  composerPortalTarget: section === feature && (feature === 'md-presentation' || feature === 'team') && quickInputOpen ? quickInputTarget : null,
                  externalComposerControls: inspectorControlsVisible, onOpenComposer: () => setQuickInputOpen(true),
                  onOpenChangeReview: (sessionId, path) => openChangeReviewInspector(sessionId, path), onInspectorContext: feature === 'team' ? setTeamInspector : setCreationInspector }}
                language={language}
                backendCapabilities={backendCapabilities}
                onOpenPluginPrompt={openPluginPrompt}
                inspectorOpen={inspectorOpen}
                onToggleInspector={toggleInspector}
                section={feature}
                skills={chat.skills}
                disabledSkillNames={disabledSkillNames}
                onToggleSkill={toggleSkillEnabled}
                onReloadSkills={chat.reloadSkills}
                onLoadSkillDetail={chat.loadSkillDetail}
                onOpenConversation={openAutomationConversation}
              />}
            </VisitedFeaturePages>
              </HtmlComponentContext.Provider>
          </section>
          {inspectorPresence.mounted || retainedInspectorTabs.length > 0 ? (
            <aside
              id="right-inspector"
              onContextMenu={coverMenu.onContextMenu}
              data-restore-layout={!inspectorPresence.animate || undefined}
              className={`right-inspector soft-panel-motion ${inspectorPresence.visible ? 'soft-panel-visible' : 'soft-panel-hidden'}`}
              role={workspacePage ? 'region' : undefined}
              aria-label={uiText(language)(workspacePage ? 'desktop.tabWorkspace' : 'app.inspector')}
              aria-hidden={settingsVisible || !inspectorPresence.visible}
              inert={settingsVisible || !inspectorPresence.visible || sidebarOverlay ? true : undefined}
              style={{ '--right-inspector-width': `${inspectorWidth}px` } as CSSProperties}
            >
              {!workspacePage && <RightInspectorResizer
                width={inspectorWidth}
                windowMaximized={windowMaximized}
                onWidthChange={setInspectorWidth}
                onCollapse={closeInspector}
                onExpand={enterInspectorCover}
                softVisible={inspectorPresence.visible}
                label={uiText(language)('app.dragLeftToCoverContentOrRight')}
              />}
              <DocumentReadingProvider theme={theme}>
              <div className="right-inspector-viewport">
              <div className="right-inspector-content">
              <header className={`right-inspector-toolbar${
                displayedInspectorTab && displayedInspectorTabs.length > 0 ? ' with-tabs' : ''
              }`}>
                {displayedInspectorTab && displayedInspectorTabs.length > 0 ? (
                  <>
                    <InspectorTabStrip language={language} stripRef={inspectorTabsRef} onNewTab={openNewBrowserInspectorTab}
                      viewAction={coverAction}>
                        {displayedInspectorTabs.map((tab) => {
                          const active = tab.id === activeInspectorTabIdentity;
                          const navigation = tab.kind === 'resource'
                            ? inspectorNavigationByTarget[tab.id]
                            : undefined;
                          const label = tab.kind === 'resource'
                            ? navigation?.title || inspectorTabLabel(tab.detail)
                            : tab.kind === 'widgets' ? uiText(language)('appCenterModel.components') : tab.title;
                          const targetTitle = tab.kind === 'resource'
                            ? (isInspectorBrowserTarget(tab.detail.target, tab.detail.mediaType) && navigation?.url) || tab.detail.target
                            : tab.kind === 'review'
                              ? `${label} · ${tab.conversationId}`
                              : tab.kind === 'conversation' || tab.kind === 'widgets' ? label : tab.kind === 'shadow'
                                ? tab.context.title
                                : `${label} · ${tab.detail.sessionId}`;
                          return (
                            <div
                              className={`right-inspector-tab${active ? ' active' : ''}`}
                              key={tab.id}
                              data-inspector-tab-id={tab.id}
                              onContextMenu={(event) => openInspectorTabContextMenu(event, tab.id)}
                              onAuxClick={(event) => {
                                if (event.button === 1) closeInspectorTab(tab.id);
                              }}
                            >
                              <button
                                type="button"
                                className="right-inspector-tab-select"
                                role="tab"
                                aria-selected={active}
                                title={`${label}\n${targetTitle}`}
                                onClick={() => activateInspectorTab(tab)}
                              >
                                {tab.kind === 'resource'
                                  ? isInspectorBrowserTarget(tab.detail.target, tab.detail.mediaType)
                                    ? <BrowserSiteIcon url={navigation?.url || tab.detail.target} icon={navigation?.faviconUrl} icons={navigation?.faviconUrls} revision={navigation?.faviconRevision}/>
                                    : <FileText size={13} aria-hidden="true" />
                                  : tab.kind === 'widgets' ? <Blocks size={13} aria-hidden="true" />
                                  : tab.kind === 'review' || tab.kind === 'conversation'
                                    ? <Clipboard size={13} aria-hidden="true" />
                                    : tab.kind === 'history'
                                      ? <Clock3 size={13} aria-hidden="true" />
                                      : tab.kind === 'team-run' ? <UsersRound size={13} />
                                      : tab.kind === 'agent-definition'
                                        ? tab.detail.entity === 'employee' ? <Bot size={13} /> : <UsersRound size={13} />
                                      : tab.kind === 'subagent'
                                        ? <ChildThreadIcon />
                                        : <ShadowCloneIcon size={13} />}
                                <span className="right-inspector-tab-title">{label}</span>
                              </button>
                              {tab.kind === 'resource' && isInspectorBrowserTarget(tab.detail.target, tab.detail.mediaType) &&
                                <BrowserTabAudioButton navigation={navigation} handle={inspectorWebviewRefs.current.get(tab.id)} language={language} title={label}/>}
                              {!workspacePage && <InspectorTabLock language={language} locked={lockedInspectorTabs.has(tab.id)} onToggle={() => toggleInspectorTabLock(tab.id)}/>}
                              <button
                                type="button"
                                className="right-inspector-tab-close"
                                title={uiText(language)('app.closeTab')}
                                aria-label={`${uiText(language)('common.close')} ${label}`}
                                onClick={() => closeInspectorTab(tab.id)}
                              >
                                <X size={12} aria-hidden="true" />
                              </button>
                            </div>
                          );
                        })}
                    </InspectorTabStrip>
                    <BrowserMenu language={language}
                      navigation={displayedInspectorTarget && isInspectorBrowserTarget(displayedInspectorTarget.target, displayedInspectorTarget.mediaType) ? activeInspectorNavigation : undefined}
                      handle={inspectorWebviewRefs.current.get(activeInspectorTabIdentity)}
                      onNavigate={url => openInspectorTarget({ target: url, newTab: true })}
                      onSettings={() => openSettings('browser')}/>
                  </>
                ) : (
                  <>{coverAction && <InspectorViewButton language={language} action={coverAction}/>}<strong /></>
                )}
                {displayedInspectorTarget && !/^about:blank(?:[?#]|$)/i.test(activeInspectorAddress) && (
                  <button
                    type="button"
                    onClick={() => void window.cardbushDesktop?.openExternal?.(
                      activeInspectorAddress || displayedInspectorTarget.target,
                    )}
                    title={uiText(language)('app.openInSystemBrowserOrApp')}
                  >
                    <ExternalLink size={15} />
                  </button>
                )}
                {inspectorLayout && <button type="button" data-inspector-save-layout onClick={saveCurrentInspectorLayout}
                  aria-label={uiText(language)('app.saveCurrentLayoutToTools')}><Save size={16}/></button>}
                {!conversationTitlebar && <button
                  type="button"
                  onClick={closeInspector}
                  data-shortcut="toggleInspector"
                  aria-label={uiText(language)('app.closeInspector')}
                >
                  <PanelRightClose size={16} aria-hidden="true" />
                </button>}
              </header>
              {inspectorOpen && !settingsVisible && inspectorTabContextMenu && inspectorTabContextTarget && createPortal(
                <div
                  className="right-inspector-tab-context-menu"
                  ref={inspectorTabContextMenuRef}
                  role="menu"
                  style={{ left: inspectorTabContextMenu.x, top: inspectorTabContextMenu.y }}
                >
                  {!workspacePage && <InspectorTabLock language={language} contextMenu locked={lockedInspectorTabs.has(inspectorTabContextTarget.id)}
                    onToggle={() => { toggleInspectorTabLock(inspectorTabContextTarget.id); setInspectorTabContextMenu(null); }}/>}
                  {inspectorTabContextTarget.kind === 'resource' && isInspectorBrowserTarget(inspectorTabContextTarget.detail.target, inspectorTabContextTarget.detail.mediaType) &&
                    <BrowserTabAudioButton contextMenu language={language}
                      navigation={inspectorNavigationByTarget[inspectorTabContextTarget.id]}
                      handle={inspectorWebviewRefs.current.get(inspectorTabContextTarget.id)}
                      title={inspectorNavigationByTarget[inspectorTabContextTarget.id]?.title || inspectorTabLabel(inspectorTabContextTarget.detail)}
                      onAction={() => setInspectorTabContextMenu(null)}/>}
                  <div role="separator"/>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => closeInspectorTab(inspectorTabContextTarget.id)}
                  >
                    {uiText(language)('app.closeTab')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={inspectorTabs.length <= 1}
                    onClick={() => closeOtherInspectorTabs(inspectorTabContextTarget.id)}
                  >
                    {uiText(language)('app.closeOtherTabs')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={inspectorTabContextTargetIndex >= inspectorTabs.length - 1}
                    onClick={() => closeInspectorTabsToRight(inspectorTabContextTarget.id)}
                  >
                    {uiText(language)('app.closeTabsToTheRight')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => closeInspectorTabs(new Set(inspectorTabs.map((tab) => tab.id)))}
                  >
                    {uiText(language)('app.closeAllTabs')}
                  </button>
                </div>,
                document.querySelector('.app') ?? document.body,
              )}
              {displayedInspectorTab && !inspectorLayout && (displayedInspectorTarget || (displayedInspectorTab.kind === 'history' && displayedInspectorTab.backToStart)) && (
                <div className="right-inspector-navigation">
                  <InspectorHistoryButtons tab={displayedInspectorTab} language={language} navigation={activeInspectorNavigation}
                    handle={inspectorWebviewRefs.current.get(activeInspectorTabIdentity)} onStep={stepStartHistory}/>
                  {displayedInspectorTab.kind === 'history' && <div className="right-inspector-address"><span>{displayedInspectorTab.title}</span></div>}
                  {displayedInspectorTarget && <>
                  <button
                    type="button"
                    title={uiText(language)('app.reloadCurrentPage')}
                    aria-label={uiText(language)('app.reloadCurrentPage')}
                    data-shortcut="reloadBrowser"
                    onClick={() => inspectorWebviewRefs.current
                      .get(activeInspectorTabIdentity)?.reload()}
                  >
                    <RefreshCw
                      className={activeInspectorNavigation?.loading ? 'spinning' : undefined}
                      size={14}
                      aria-hidden="true"
                    />
                  </button>
                  {isInspectorBrowserTarget(displayedInspectorTarget.target, displayedInspectorTarget.mediaType) ? (
                    <form
                      className="right-inspector-address editable"
                      title={uiText(language)('app.editAddress')}
                      data-shortcut="focusBrowserAddress"
                      onSubmit={(event) => {
                        event.preventDefault();
                        inspectorWebviewRefs.current
                          .get(activeInspectorTabIdentity)
                          ?.navigate(inspectorAddressDraft);
                      }}
                    >
                      <Globe size={13} aria-hidden="true" />
                      <input
                        ref={inspectorAddressRef}
                        value={inspectorAddressDraft}
                        aria-label={uiText(language)('app.address')}
                        placeholder={uiText(language)('app.searchOrEnterAddress')}
                        spellCheck={false}
                        onChange={(event) => setInspectorAddressDraft(event.target.value)}
                      />
                      <BrowserInstallButton language={language} navigation={activeInspectorNavigation}/>
                      <BrowserBookmarkButton address={activeInspectorAddress} title={activeInspectorNavigation?.title || inspectorTabLabel(displayedInspectorTarget)} language={language}/>
                    </form>
                  ) : (
                    <div className="right-inspector-address" title={activeInspectorAddress}>
                      <FileText size={13} aria-hidden="true" />
                      <span>{activeInspectorAddress}</span>
                    </div>
                  )}
                  <DocumentReadingSelect target={displayedInspectorTarget.target} language={language}/>
                  {canSelectRegion && <InspectorRegionButton language={language} selected={regionSelectionId === activeInspectorTabIdentity}
                    onToggle={() => toggleRegion(activeInspectorTabIdentity)}/>}
                  </>}
                </div>
              )}
              <div className="right-inspector-body">
                {inspectorMenuOpen && (
                  // Guest webview pointer events do not bubble into the app document.
                  <div className="inspector-menu-dismiss-layer" aria-hidden="true"
                    onPointerDown={dismissInspectorMenus}
                    onContextMenu={(event) => { event.preventDefault(); dismissInspectorMenus(); }} />
                )}
                {retainedInspectorTabs.length > 0 ? (
                  <InspectorTabPages tabs={retainedInspectorTabs} activeId={activeInspectorTabIdentity} layout={inspectorLayout} language={language} workspaceId={inspectorWorkspaceId}
                    visible={inspectorVisible}
                    onActivate={selectInspectorTab}
                    onResize={(path, ratio) => setInspectorLayout(tree => tree ? resizePanelSplit(tree, path, ratio) : tree)}
                    renderFrame={tab => <InspectorTileFrame tab={tab} language={language} navigation={inspectorNavigationByTarget[tab.id]}
                      onStep={stepStartHistory}
                      handle={inspectorWebviewRefs.current.get(tab.id)}
                      regionSelected={regionSelectionId === tab.id} onSelectRegion={workspacePage ? undefined : () => toggleRegion(tab.id)}
                      onSwap={(from, x, y) => {
                        const bounds = document.querySelector('.right-inspector-tab-pages')?.getBoundingClientRect();
                        if (!bounds || !inspectorLayout) return;
                        const px = (x - bounds.left) / bounds.width, py = (y - bounds.top) / bounds.height;
                        const to = Object.entries(panelRects(inspectorLayout)).find(([, rect]) => px >= rect.x && px <= rect.x + rect.width && py >= rect.y && py <= rect.y + rect.height)?.[0];
                        if (to && to !== from) setInspectorLayout(tree => tree ? swapPanels(tree, from, to) : tree);
                      }}/>}>
                    {(tab, active) => {
                      const writingReview = tab.kind === 'review' ? [creationInspector, teamInspector].find(context => context?.sessionId === tab.conversationId) : null;
                      const displayedReviewConversation = tab.kind === 'review'
                        ? reviewConversationsById.get(tab.conversationId)
                        : null;
                      const displayedReviewReports = tab.kind === 'review'
                        ? writingReview?.reports ?? changeReportsByConversation[tab.conversationId] ?? []
                        : [];
                      return (
                        <>
                          {tab.kind === 'resource' ? (
                            <InspectorWebview
                              key={tab.detail.target}
                              ref={(handle) => {
                                if (handle) inspectorWebviewRefs.current.set(tab.id, handle);
                                else inspectorWebviewRefs.current.delete(tab.id);
                              }}
                              identity={tab.id}
                              target={tab.detail.target}
                              source={inspectorSource(tab.detail.target)}
                              mediaType={tab.detail.mediaType}
                              title={tab.detail.title}
                              language={language}
                              active={active}
                              agentAccess={!personalTabIds.has(tab.id)}
                              onQuickInput={active ? coverInput : undefined}
                              regionEnabled={regionSelectionId === tab.id}
                              onRegionSelectionClose={() => setRegionSelectionId('')}
                              regionConversation={regionConversation}
                              startPage={<InspectorActions {...inspectorActionProps} tabId={tab.id}
                                onOpenBookmark={url => inspectorWebviewRefs.current.get(tab.id)?.navigate(url)}/>}
                              onNavigationStateChange={updateInspectorNavigation}
                              onLeaveStartPage={tab.forwardPage ? () => stepStartHistory(tab.id, 'discard-forward') : undefined}
                              onActivate={id => { if (inspectorLayout) selectInspectorTab(id); }}
                              onOpenTarget={detail => openInspectorTarget(detail,
                                active ? inspectorWorkspaceId : inspectorTabOwner(tab.id) ?? inspectorWorkspaceId)}
                            />
                          ) : tab.kind === 'widgets' ? (
                            <InspectorWidgetsPage language={language} active={active} host={widgetHost}/>
                          ) : tab.kind === 'conversation' ? (
                            <ConversationInspectorOutlet id={tab.id} register={registerConversationInspectorOutlet} />
                          ) : tab.kind === 'shadow' ? (
                            <ShadowWindow embedded context={tab.context} />
                          ) : tab.kind === 'history' || tab.kind === 'subagent' || tab.kind === 'team-run' || tab.kind === 'agent-definition' ? (
                            <WorkSummaryInspector
                              detail={tab.detail}
                              messages={tab.kind === 'history' ? [creationInspector, teamInspector].find(context => context?.sessionId === tab.detail.sessionId)?.messages ?? chat.messagesByConversation[tab.detail.sessionId] : undefined}
                              language={language}
                              active={active}
                              conversationOptions={inspectorConversationOptions}
                              recovery={active && regionConversation?.appendDraft && tab.detail.sessionId ===
                                (section === 'assistant' ? PERSONAL_ASSISTANT_SESSION : inspectorConversationId) ? {
                                  busy: regionConversation.busy,
                                  resume: prompt => { revealConversation(); return regionConversation.send(prompt); },
                                  draft: prompt => { regionConversation.appendDraft?.(prompt); revealConversation(); },
                                } : undefined}
                            />
                          ) : displayedReviewConversation ? (
                            <ConversationChangeDialog
                              embedded
                              workspaceControls={<TaskWorkspaceBar
                                key={`${displayedReviewConversation.id}:${conversationProjectRoot(displayedReviewConversation)}`}
                                sessionId={displayedReviewConversation.id}
                                projectDir={conversationProjectRoot(displayedReviewConversation)}
                                language={language}
                                busy={writingReview?.busy ?? chat.processingConversationIds.has(displayedReviewConversation.id)}
                                gitAvailable={backendCapabilities.git}
                                revisionKey={displayedReviewConversation.updatedAt}
                                onChanged={writingReview?.refresh ?? refreshBackendAndActiveSession}
                              />}
                              language={language}
                              conversation={displayedReviewConversation}
                              reports={displayedReviewReports}
                              reviewComments={reviewCommentsByConversation[displayedReviewConversation.id] ?? emptyReviewComments}
                              onReviewCommentsChange={update => {
                                const sessionId = displayedReviewConversation.id;
                                setReviewCommentsByConversation(current => ({ ...current,
                                  [sessionId]: typeof update === 'function' ? update(current[sessionId] ?? emptyReviewComments) : update,
                                }));
                              }}
                              onComposeReviewComments={comments => {
                                const sessionId = displayedReviewConversation.id;
                                if (writingReview) {
                                  writingReview.appendDraft(appendReviewCommentsToDraft('', comments, language));
                                  revealConversation();
                                  return;
                                }
                                setDraftsByConversation(current => ({ ...current,
                                  [sessionId]: appendReviewCommentsToDraft(current[sessionId] ?? '', comments, language),
                                }));
                                chat.openConversation(sessionId);
                                setSection('chat');
                                setSettingsOpen(false);
                                setConversationPromptFocus(value => value + 1);
                              }}
                              turns={recentReviewTurns(writingReview?.messages ?? chat.messagesByConversation[displayedReviewConversation.id] ?? [])}
                              initialFilePath={tab.initialFilePath}
                              selectionRequestId={tab.selectionRequestId}
                              notice={changeReviewNotice}
                              revertingChangeId={revertingChangeId}
                              revertedChangeIds={new Set(
                                displayedReviewReports
                                  .filter((report) => workspaceChangeReverted(revertedChangeStates, displayedReviewConversation.id, report))
                                  .map((report) => report.id),
                              )}
                              onClose={() => closeInspectorTab(tab.id)}
                              onRevert={writingReview?.revert ?? ((report) => revertChangeReport(
                                displayedReviewConversation.id,
                                report,
                              ))}
                              revertAvailable={!(writingReview?.busy ?? chat.processingConversationIds.has(
                                displayedReviewConversation.id,
                              ))}
                            />
                          ) : null}
                        </>
                      );
                    }}
                  </InspectorTabPages>
                ) : null}
                {!displayedInspectorTab && (
                  <div className="right-inspector-start">
                    <InspectorActions {...inspectorActionProps} />
                  </div>
                )}
              </div>
              </div>
              </div>
              </DocumentReadingProvider>
              {coverActive && quickInputOpen && <InspectorQuickInput language={language} onTargetChange={setQuickInputTarget}/>}
            </aside>
          ) : null}
          {coverActive && !workspacePage && <WindowBackTarget onBack={returnFromInspector}/>}
          {coverMenu.menu}
      </main>
      {addPageOpen && <InspectorPageDialog language={language} onClose={() => setAddPageOpen(false)} onOpen={url => openInspectorTarget({ target: url, newTab: true })}/>}
      {savingInspectorLayout && <InspectorLayoutDialog language={language} snapshot={savingInspectorLayout.snapshot} onClose={() => setSavingInspectorLayout(null)}/>}
      </ConversationInspectorContext.Provider>
      </RegionConversationContext.Provider>
      </PageNavigationScope.Provider>
      <AssistantEventConnection language={language} prepare={chat.prepareAssistantRequest} configuration={appSettings} enabled={modelConfigSyncReady}/>
      {projectRenameTarget && (
        <ProjectRenameDialog
          key={projectRenameTarget.id}
          language={language}
          project={projectRenameTarget}
          onClose={() => setProjectRenameTarget(null)}
          onRename={(title, renameFolder) =>
            renameProject(projectRenameTarget, title, renameFolder)
          }
        />
      )}
      <CopyToastHost language={language} />
      {arrivingEvent && <ConversationEventToast key={arrivingEvent.runId} item={arrivingEvent} language={language}
        onOpen={() => void openEventResult(arrivingEvent)}/>}
      <McpUserRequests language={language} />
      </ProfileCenter>
    </div>
    </ImageGalleryProvider>
    </ApplicationVoiceHost>
    </ConversationExtractionProvider>
    </WorkspaceChangeStateContext.Provider>
    </PageNavigationContext.Provider>
    </UiLanguageProvider>
  );
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function workspaceRevertErrorMessage(error: unknown, language: AppLanguage) {
  const detail = errorMessage(error);
  if (/current revision no longer matches|changed after this (?:Turn|revert)/i.test(detail)) {
    return uiText(language)('app.filesHaveLaterEditsYourCurrentContent');
  }
  if (isRuntimeWorkspaceSnapshotUnavailableError(error)) {
    return uiText(language)('app.runtimeHasNoCompleteRecoverySnapshotThe');
  }
  return errorMessage(error);
}

function snapshotRevertFallbackAllowed(error: unknown) {
  return isRuntimeWorkspaceSnapshotUnavailableError(error);
}
