import { uiText } from '../../i18n';
import {
  createElement,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { basename, resourceBasename, resourceTargetKind } from '../../shared/localPaths';
import type { InspectorOpenDetail } from './inspectorEvents';
import type { AppLanguage } from '../../types';
import { InspectorErrorBoundary } from './InspectorErrorBoundary';
import { readGuestValue, trackInspectorGuest, type InspectorGuestState } from './inspectorGuest';
import { MediaInspectorPreview } from './MediaInspectorPreview';
import { resolveFilePreview } from './filePreviewRegistry';
import { inspectorFilePreviewRenderers } from './inspectorFilePreviewRenderers';
import { DeferredResizePreview } from './DeferredResizePreview';
import { useReadingPalette } from './DocumentReading';
import { useOfficeReading } from './useOfficeReading';
import { InspectorRegionSelection, type RegionConversation } from './InspectorRegionSelection';
import type { PreviewRegion } from './regionSelection';
import { BrowserPageTools, type BrowserPageToolsHandle } from '../browser/BrowserPageTools';
import { browserIconUrl } from '../browser/browserSiteIcons';
import {
  normalizeInspectorBrowserAddress,
  inspectorFilePath,
  inspectorMediaTarget,
  isInspectorBrowserTarget,
} from './inspectorTargets';

export type InspectorNavigationState = InspectorGuestState & {
  sourceTarget?: string;
  url: string;
  title: string;
  faviconUrl?: string;
  faviconUrls?: readonly string[];
  faviconRevision?: number;
  audible?: boolean;
  audioMuted?: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
};

export type InspectorWebviewHandle = {
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  navigate: (address: string) => void;
  find?: () => void;
  toggleDevice?: () => void;
  toggleAudioMuted?: () => void;
};

type ElectronInspectorWebview = HTMLElement & {
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  getTitle?: () => string;
  getURL?: () => string;
  getWebContentsId?: () => number;
  goBack?: () => void;
  goForward?: () => void;
  loadURL?: (url: string) => Promise<void>;
  reload?: () => void;
  setZoomFactor?: (factor: number) => void;
  isCurrentlyAudible?: () => boolean;
  isAudioMuted?: () => boolean;
  setAudioMuted?: (muted: boolean) => void;
};

export const InspectorWebview = forwardRef<InspectorWebviewHandle, {
  identity: string;
  target: string;
  source: string;
  mediaType?: InspectorOpenDetail['mediaType'];
  title?: string;
  language: AppLanguage;
  onNavigationStateChange: (
    identity: string,
    navigation: InspectorNavigationState,
  ) => void;
  onOpenTarget: (detail: InspectorOpenDetail) => void;
  onQuickInput?: () => void;
  onActivate?: (identity: string) => void;
  startPage?: ReactNode;
  onLeaveStartPage?: () => void;
  active?: boolean;
  agentAccess?: boolean;
  regionConversation?: RegionConversation;
  regionEnabled?: boolean;
  onRegionSelectionClose?: () => void;
  onRegionReference?: (region: PreviewRegion, image: string) => Promise<void>;
  resourceRevision?: string;
}>(function InspectorWebview({
  identity,
  target,
  source: requestedSource,
  mediaType,
  title,
  language,
  onNavigationStateChange,
  onOpenTarget,
  onQuickInput,
  onActivate,
  startPage,
  onLeaveStartPage,
  active = true,
  agentAccess = true,
  regionConversation,
  regionEnabled = false,
  onRegionSelectionClose,
  onRegionReference,
  resourceRevision,
}, forwardedRef) {
  const source = localizedPreviewSource(requestedSource, language);
  const webviewRef = useRef<ElectronInspectorWebview | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<BrowserPageToolsHandle>(null);
  const activateRef = useRef(onActivate); activateRef.current = onActivate;
  const openTargetRef = useRef(onOpenTarget); openTargetRef.current = onOpenTarget;
  const inputRef = useRef(onQuickInput); inputRef.current = onQuickInput;
  const leaveStartPageRef = useRef(onLeaveStartPage); leaveStartPageRef.current = onLeaveStartPage;
  const languageRef = useRef(language); languageRef.current = language;
  const webviewDomReadyRef = useRef(false);
  const mountedGuest = useRef<ElectronInspectorWebview | null>(null);
  const guestRef = useRef<InspectorGuestState>({});
  const lastNavigation = useRef<InspectorNavigationState | null>(null);
  const requestedUrlRef = useRef(source);
  const faviconRef = useRef<{ page: string; icons: string[] } | null>(null);
  const faviconRevisionRef = useRef(0);
  const [currentUrl, setCurrentUrl] = useState(source);
  const filePath = inspectorFilePath(target);
  const media = mediaType ? inspectorMediaTarget(target, mediaType) : null;
  const fileTitle = title?.trim() || resourceBasename(filePath) || media?.kind || basename(filePath);
  const resourceKind = resourceTargetKind(filePath);
  const adapter = isInspectorBrowserTarget(target) || (resourceKind !== 'local-file' && resourceKind !== 'ssh-file')
    ? null : resolveFilePreview(filePath);
  const FilePreview = isInspectorBrowserTarget(target) || adapter?.renderer === 'webview'
    ? null : inspectorFilePreviewRenderers[adapter?.renderer ?? 'fallback'];
  const rendererPreview = Boolean(media) || FilePreview !== null;
  const [filePreviewRevision, setFilePreviewRevision] = useState(0);
  const loadingRef = useRef(true);
  const [loading, setLoading] = useState(true);
  const [hasDocument, setHasDocument] = useState(false);
  const [webviewRevision, setWebviewRevision] = useState(0);
  const readingPalette = useReadingPalette();
  useOfficeReading(webviewRef, adapter?.id === 'office' ? source : '', webviewRevision, readingPalette);
  const resourceVersion = useRef({ target, revision: resourceRevision });
  useEffect(() => {
    const previous = resourceVersion.current; resourceVersion.current = { target, revision: resourceRevision };
    if (previous.target !== target || previous.revision === resourceRevision || previous.revision === undefined) return;
    if (rendererPreview) setFilePreviewRevision(value => value + 1);
    else setWebviewRevision(value => value + 1);
  }, [target, resourceRevision, rendererPreview]);
  const [previewError, setPreviewError] = useState<'timeout' | 'load' | 'crash' | null>(null);

  useEffect(() => {
    requestedUrlRef.current = source;
  }, [source]);

  const publishNavigation = useCallback(() => {
    const webview = webviewRef.current;
    const fallbackNavigation: InspectorNavigationState = {
      sourceTarget: target,
      url: requestedUrlRef.current || source,
      title: '',
      canGoBack: false,
      canGoForward: false,
      loading: loadingRef.current,
    };
    if (!webview?.isConnected || !webviewDomReadyRef.current) {
      setCurrentUrl(fallbackNavigation.url);
      onNavigationStateChange(identity, fallbackNavigation);
      return;
    }
    const url = readGuestValue(() => webview.getURL?.(), '') || fallbackNavigation.url;
    requestedUrlRef.current = url;
    setCurrentUrl(url);
    const previous = lastNavigation.current?.url === url ? lastNavigation.current : null;
    const navigation: InspectorNavigationState = {
      ...fallbackNavigation,
      ...guestRef.current,
      url,
      title: /^about:blank(?:[?#]|$)/i.test(url) ? uiText(languageRef.current)('browserStartPage.newTab')
        : readGuestValue(() => webview.getTitle?.().trim(), previous?.title ?? ''),
      faviconUrl: faviconRef.current?.page === url ? faviconRef.current.icons[0] : undefined,
      faviconUrls: faviconRef.current?.page === url ? faviconRef.current.icons : undefined,
      faviconRevision: faviconRevisionRef.current,
      audible: readGuestValue(() => webview.isCurrentlyAudible?.(), previous?.audible ?? false),
      audioMuted: readGuestValue(() => webview.isAudioMuted?.(), previous?.audioMuted ?? false),
      canGoBack: readGuestValue(() => webview.canGoBack?.(), previous?.canGoBack ?? false),
      canGoForward: readGuestValue(() => webview.canGoForward?.(), previous?.canGoForward ?? false),
    };
    lastNavigation.current = navigation;
    onNavigationStateChange(identity, navigation);
  }, [identity, onNavigationStateChange, source, target]);
  useEffect(() => { if (!rendererPreview) publishNavigation(); }, [publishNavigation, rendererPreview, language]);

  useImperativeHandle(forwardedRef, () => ({
    find: () => toolsRef.current?.find(),
    toggleDevice: () => toolsRef.current?.toggleDevice(),
    toggleAudioMuted: () => {
      const webview = webviewRef.current;
      if (!webview?.isConnected || !webviewDomReadyRef.current) return;
      try {
        webview.setAudioMuted?.(!webview.isAudioMuted?.());
        publishNavigation();
      } catch { /* A tab can close or replace its guest during the click. */ }
    },
    goBack: () => {
      const webview = webviewRef.current;
      if (!webview?.isConnected || !webviewDomReadyRef.current) return;
      try {
        if (webview.canGoBack?.()) webview.goBack?.();
      } catch {
        publishNavigation();
      }
    },
    goForward: () => {
      const webview = webviewRef.current;
      if (!webview?.isConnected || !webviewDomReadyRef.current) return;
      try {
        if (webview.canGoForward?.()) webview.goForward?.();
      } catch {
        publishNavigation();
      }
    },
    reload: () => {
      setPreviewError(null);
      loadingRef.current = true;
      setLoading(true);
      if (rendererPreview) {
        setFilePreviewRevision((value) => value + 1);
        onNavigationStateChange(identity, {
          sourceTarget: target,
          url: target,
          title: fileTitle,
          canGoBack: false,
          canGoForward: false,
          loading: true,
        });
      } else {
        const webview = webviewRef.current;
        if (!webview?.isConnected || !webviewDomReadyRef.current) {
          setWebviewRevision((value) => value + 1);
          publishNavigation();
          return;
        }
        try {
          webview.reload?.();
        } catch {
          loadingRef.current = false;
          setLoading(false);
          setPreviewError('load');
        }
        publishNavigation();
      }
    },
    navigate: (address) => {
      const destination = normalizeInspectorBrowserAddress(address);
      const webview = webviewRef.current;
      if (!destination || !webview || rendererPreview) return;
      requestedUrlRef.current = destination;
      loadingRef.current = true;
      setLoading(true);
      if (!webview.isConnected || !webviewDomReadyRef.current) {
        webview.setAttribute('src', destination);
        publishNavigation();
        return;
      }
      try {
        if (webview.loadURL) {
          void webview.loadURL(destination).catch(() => {
            loadingRef.current = false;
            setLoading(false);
            publishNavigation();
          });
        } else {
          webview.setAttribute('src', destination);
        }
      } catch {
        loadingRef.current = false;
        setLoading(false);
        publishNavigation();
      }
    },
  }), [identity, fileTitle, onNavigationStateChange, publishNavigation, rendererPreview, target]);

  const publishFileNavigation = useCallback((isLoading: boolean) => {
    loadingRef.current = isLoading;
    setLoading(isLoading);
    onNavigationStateChange(identity, {
      sourceTarget: target,
      url: target,
      title: fileTitle,
      canGoBack: false,
      canGoForward: false,
      loading: isLoading,
    });
  }, [identity, fileTitle, onNavigationStateChange, target]);

  useLayoutEffect(() => {
    if (rendererPreview) return undefined;
    const webview = webviewRef.current;
    if (!webview) return undefined;
    const alreadyReady = mountedGuest.current === webview && webviewDomReadyRef.current;
    mountedGuest.current = webview;
    webviewDomReadyRef.current = false;
    guestRef.current = {};
    lastNavigation.current = null;
    const desktop = window.cardbushDesktop;
    const bridge = agentAccess && isInspectorBrowserTarget(target, mediaType) &&
      typeof desktop?.registerInspectorBrowser === 'function' && typeof desktop.unregisterInspectorBrowser === 'function'
      ? desktop : undefined;
    const guest = trackInspectorGuest(webview, identity, bridge, state => {
      guestRef.current = state;
      // ACKs change only the registration fields. Do not synchronously query
      // the native guest again for every IPC response or retry.
      const current = lastNavigation.current;
      if (!current) return publishNavigation();
      if (current.guestWebContentsId === state.guestWebContentsId &&
        current.browserRegistration === state.browserRegistration) return;
      lastNavigation.current = { ...current, ...state };
      onNavigationStateChange(identity, lastNavigation.current);
    });
    let documentFailed = false;
    let deadline = 0;
    const armDeadline = () => {
      window.clearTimeout(deadline);
      deadline = window.setTimeout(() => {
        setPreviewError('timeout');
        loadingRef.current = false;
        setLoading(false);
        publishNavigation();
      }, 30000);
    };
    setPreviewError(null);
    setHasDocument(false);
    loadingRef.current = true;
    setLoading(true);
    armDeadline();
    const ready = () => {
      if (!webview.isConnected || documentFailed) return;
      webviewDomReadyRef.current = true;
      // Chromium need not re-announce unchanged favicon URLs on reload. Keep
      // the previous document's page-scoped candidates and retry them here.
      faviconRevisionRef.current++;
      setHasDocument(true);
      setPreviewError(current => current === 'timeout' ? null : current);
      // Browser zoom belongs to the site/user, and survives document navigation.
      if (!isInspectorBrowserTarget(target, mediaType)) {
        try { webview.setZoomFactor?.(1); } catch { /* Guest may be navigating away. */ }
      }
      window.clearTimeout(deadline);
      loadingRef.current = false;
      setLoading(false);
      guestRef.current = {};
      lastNavigation.current = null;
      guest.ready();
      // ID discovery may still be pending. The page itself can already be used.
      if (!guestRef.current.guestWebContentsId) publishNavigation();
    };
    const start = (event: Event) => {
      const detail = event as Event & { isMainFrame?: boolean; isInPlace?: boolean; url?: string };
      // Lazy frames and in-page navigation can start the browser's spinner too.
      // Only a new top-level document changes this preview's loading lifecycle.
      if (!detail.isMainFrame || detail.isInPlace) return;
      documentFailed = false;
      if (detail.url) requestedUrlRef.current = detail.url;
      setPreviewError(null);
      armDeadline();
      loadingRef.current = true;
      setLoading(true);
      publishNavigation();
    };
    const finish = (event: Event) => {
      // Only successful main-frame completion can replace a missed dom-ready.
      // did-stop-loading also fires on aborted and failed loads.
      if (event.type === 'did-finish-load' && !webviewDomReadyRef.current && !documentFailed) return ready();
      window.clearTimeout(deadline);
      loadingRef.current = false;
      setLoading(false);
      publishNavigation();
    };
    const fail = (event: Event) => {
      const detail = event as Event & { isMainFrame?: boolean; errorCode?: number };
      if (detail.isMainFrame === false || detail.errorCode === -3) return;
      documentFailed = true;
      webviewDomReadyRef.current = false;
      guestRef.current = {};
      guest.cancel();
      window.clearTimeout(deadline);
      setPreviewError(event.type === 'render-process-gone' ? 'crash' : 'load');
      loadingRef.current = false;
      setLoading(false);
      publishNavigation();
    };
    const navigate = (event: Event) => {
      const detail = event as Event & { url?: string; isMainFrame?: boolean };
      if (detail.isMainFrame === false) return;
      const url = detail.url?.trim();
      if (event.type === 'did-navigate') {
        guest.cancel();
        guestRef.current = {};
        webviewDomReadyRef.current = false;
      }
      if (url && !/^about:blank(?:[?#]|$)/i.test(url)) leaveStartPageRef.current?.();
      // History/hash changes keep the current document's icon metadata.
      if (url && event.type === 'did-navigate-in-page' && faviconRef.current) faviconRef.current.page = url;
      if (url) requestedUrlRef.current = url;
      publishNavigation();
    };
    const updateTitle = () => publishNavigation();
    const updateFavicon = (event: Event) => {
      if (!webview.isConnected) return;
      try {
        const page = webview.getURL?.() || '';
        const candidates = (event as Event & { favicons?: string[] }).favicons;
        const icons = [...new Set(candidates?.map(browserIconUrl).filter(Boolean))].slice(0, 8);
        if (!/^https?:\/\//i.test(page)) return;
        faviconRef.current = { page, icons };
        faviconRevisionRef.current++;
        // Candidate URLs are not proof that an image loaded. Only the icon
        // component's onLoad persists a working icon for bookmarks/frequent sites.
        publishNavigation();
      } catch { /* A favicon update can race with guest teardown. */ }
    };
    const stopAudio = window.cardbushDesktop?.browser?.onAudioStateChanged?.(guestId => {
      if (!webview.isConnected || !webviewDomReadyRef.current) return;
      try { if (webview.getWebContentsId?.() === guestId) publishNavigation(); }
      catch { /* Ignore audio notifications from a closing/replaced guest. */ }
    });
    const stopActivation = window.cardbushDesktop?.onInspectorGuestActivated?.(detail => {
      if (!webview.isConnected || !webviewDomReadyRef.current) return;
      try { if (webview.getWebContentsId?.() === detail.guestWebContentsId) activateRef.current?.(identity); }
      catch { /* The guest may have closed while its activation was in flight. */ }
    });
    const stopOpenLink = window.cardbushDesktop?.onInspectorOpenLink?.((detail) => {
      if (!webview.isConnected) return;
      try {
        if (webview.getWebContentsId?.() !== detail.guestWebContentsId) return;
      } catch { return; } // A guest can be replaced while its IPC event is in flight.
      openTargetRef.current({ target: detail.target });
    });
    const contextMenu = (event: Event) => {
      const params = (event as Event & {
        params?: {
          mediaType?: string;
          srcURL?: string;
          linkURL?: string;
          selectionText?: string;
          isEditable?: boolean;
        };
      }).params;
      if (!webview.isConnected || !webviewDomReadyRef.current) return;
      let guestWebContentsId: number | undefined;
      try {
        guestWebContentsId = webview.getWebContentsId?.();
      } catch {
        return;
      }
      if (!params || !guestWebContentsId) return;
      event.preventDefault();
      const input = inputRef.current;
      void window.cardbushDesktop?.showInspectorContextMenu?.({
        guestWebContentsId,
        offerQuickInput: !!input,
        target,
        mediaType: params.mediaType,
        srcURL: params.srcURL,
        linkURL: params.linkURL,
        selectionText: params.selectionText,
        isEditable: params.isEditable,
      }).then(action => {
        if (action === 'input' && input && input === inputRef.current && webview.isConnected &&
          webview === webviewRef.current && !webview.closest('[inert]')) input();
      });
    };
    webview.addEventListener('dom-ready', ready);
    webview.addEventListener('did-start-navigation', start);
    webview.addEventListener('did-finish-load', finish);
    webview.addEventListener('did-stop-loading', finish);
    webview.addEventListener('did-fail-load', fail);
    webview.addEventListener('render-process-gone', fail);
    webview.addEventListener('did-navigate', navigate);
    webview.addEventListener('did-navigate-in-page', navigate);
    webview.addEventListener('page-title-updated', updateTitle);
    webview.addEventListener('page-favicon-updated', updateFavicon);
    webview.addEventListener('context-menu', contextMenu);
    // Changing access on an existing guest does not fire another dom-ready.
    if (alreadyReady) ready();
    return () => {
      guest.dispose();
      stopActivation?.();
      stopOpenLink?.();
      stopAudio?.();
      window.clearTimeout(deadline);
      webview.removeEventListener('dom-ready', ready);
      webview.removeEventListener('did-start-navigation', start);
      webview.removeEventListener('did-finish-load', finish);
      webview.removeEventListener('did-stop-loading', finish);
      webview.removeEventListener('did-fail-load', fail);
      webview.removeEventListener('render-process-gone', fail);
      webview.removeEventListener('did-navigate', navigate);
      webview.removeEventListener('did-navigate-in-page', navigate);
      webview.removeEventListener('page-title-updated', updateTitle);
      webview.removeEventListener('page-favicon-updated', updateFavicon);
      webview.removeEventListener('context-menu', contextMenu);
    };
  }, [
    agentAccess,
    identity,
    mediaType,
    onNavigationStateChange,
    publishNavigation,
    rendererPreview,
    source,
    target,
    webviewRevision,
  ]);

  const browserPage = isInspectorBrowserTarget(target, mediaType);
  const showStartPage = Boolean(startPage) && browserPage
    && /^about:blank(?:[?#]|$)/i.test(currentUrl) && !previewError && (!loading || !hasDocument);
  return (
    <DeferredResizePreview className={`right-inspector-preview ${loading ? 'loading' : 'ready'}${showStartPage ? ' showing-start-page' : ''}`}>
      {!rendererPreview && browserPage && <BrowserPageTools ref={toolsRef} webviewRef={webviewRef} revision={webviewRevision} language={language}/>}
      <div className="inspector-selectable-surface" ref={surfaceRef} data-reading-palette={readingPalette} data-region-enabled={regionEnabled || undefined}>
      <InspectorErrorBoundary
        key={`${target}:${filePreviewRevision}:${webviewRevision}`}
        target={target}
        language={language}
        onError={() => { loadingRef.current = false; setLoading(false); }}
        onRetry={() => rendererPreview
          ? setFilePreviewRevision(value => value + 1)
          : setWebviewRevision(value => value + 1)}
      >
      {media ? (
        <MediaInspectorPreview
          key={`${target}:${media.kind}:${filePreviewRevision}`}
          kind={media.kind}
          path={media.path}
          source={media.source}
          name={fileTitle}
          language={language}
          onLoadingChange={publishFileNavigation}
        />
      ) : FilePreview ? (
        <FilePreview
          key={`${filePath}:${filePreviewRevision}`}
          path={filePath}
          source={source}
          language={language}
          onLoadingChange={publishFileNavigation}
        />
      ) : createElement('webview', {
          key: webviewRevision,
          ref: webviewRef,
          className: 'right-inspector-webview',
          src: source,
          // Main routes normal links to tabs and preserves opener-dependent popup workflows.
          allowpopups: '',
          // Browser tabs need Chromium to paint the page's native canvas under transparent HTML.
          webpreferences: `contextIsolation=yes,nodeIntegration=no,sandbox=yes,transparent=${browserPage ? 'no' : 'yes'}`,
        })}
      </InspectorErrorBoundary>
      {showStartPage && <div className="inspector-new-tab-page">{startPage}</div>}
      {!rendererPreview && previewError && (
        <div className="inspector-preview-error" role="alert">
          <p>{uiText(language)('inspectorWebview.previewUnavailableTheFileMayBeMissing')}</p>
          <button type="button" onClick={() => setWebviewRevision(value => value + 1)}>
            {uiText(language)('common.retry')}
          </button>
        </div>
      )}
      {!showStartPage && loading && (rendererPreview || !hasDocument) && (
        <div className="right-inspector-preview-loading" role="status">
          <span />
          <span />
          <span />
          <small>{uiText(language)('inspectorWebview.loadingPreview')}</small>
        </div>
      )}
      <InspectorRegionSelection surface={surfaceRef} guest={webviewRef} enabled={regionEnabled && active && !showStartPage && !loading && !previewError} language={language} target={browserPage ? currentUrl : filePath}
        revision={`${currentUrl}:${filePreviewRevision}:${webviewRevision}`} conversation={regionConversation} onClose={() => onRegionSelectionClose?.()} onReference={onRegionReference}
        onRefresh={() => rendererPreview ? setFilePreviewRevision(value => value + 1) : webviewRef.current?.reload?.()}/>
      </div>
    </DeferredResizePreview>
  );
});

function localizedPreviewSource(source: string, language: string) {
  if (!/^cardbush-file:\/\/(?:office-preview|model-preview)\//i.test(source)) return source;
  const url = new URL(source);
  url.searchParams.set('lang', language);
  return url.href;
}
