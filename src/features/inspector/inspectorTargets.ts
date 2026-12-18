import { basename, fileUrl, isAbsoluteLocalPath, resourceTargetKind, stripWrappingQuotes } from '../../shared/localPaths';
import { isCanvasFilePath } from '@cardbush/bush-protocol';
import { resolveFilePreview } from './filePreviewRegistry';
import type { InspectorMediaType, InspectorOpenDetail } from './inspectorEvents';
import type { InspectorResourceTab, InspectorTab } from './inspectorTabs';
import type { InspectorNavigationState } from './InspectorWebview';

export function unusedInspectorStart(tabs: InspectorTab[], navigation: Record<string, InspectorNavigationState>) {
  const tab = tabs[0];
  if (tabs.length !== 1 || tab.kind !== 'resource' || !tab.defaultStart || tab.detail.target !== 'about:blank' ||
      tab.pageId || tab.forwardPage || tab.backToStart) return;
  // A webview keeps its original target even after navigating to a site.
  const current = navigation[tab.id];
  if (current && (current.url !== 'about:blank' || current.canGoBack || current.canGoForward ||
      (current.loading && current.guestWebContentsId))) return;
  return tab.id;
}

export function isInspectorFileTarget(target: string) {
  const kind = resourceTargetKind(inspectorFilePath(target));
  return kind === 'local-file' || kind === 'ssh-file';
}

export function inspectorResourceTab(detail: InspectorOpenDetail, workspaceId: string): InspectorResourceTab {
  const target = stripWrappingQuotes(detail.target.trim());
  return {
    id: detail.newTab ? `browser:${crypto.randomUUID()}` : `resource:${workspaceId}:${inspectorTargetIdentity(target)}`,
    kind: 'resource',
    detail: {
      target,
      ...(detail.title?.trim() ? { title: detail.title.trim() } : {}),
      ...(detail.mediaType ? { mediaType: detail.mediaType } : {}),
    },
  };
}

export function inspectorTargetIdentity(target: string) {
  const value = stripWrappingQuotes(target.trim());
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\')) {
    return value.replace(/\//g, '\\').toLowerCase();
  }
  if (/^https?:\/\//i.test(value)) {
    try {
      return new URL(value).href;
    } catch {
      return value;
    }
  }
  return value;
}

export function isInspectorBrowserTarget(target: string, mediaType?: InspectorMediaType) {
  if (mediaType && inspectorMediaTarget(target, mediaType)) return false;
  const value = stripWrappingQuotes(target.trim());
  return /^https?:\/\//i.test(value) || /^about:blank(?:[?#]|$)/i.test(value);
}

export function normalizeInspectorBrowserAddress(address: string) {
  const value = stripWrappingQuotes(address.trim());
  if (!value) return '';
  if (/^about:blank(?:[?#]|$)/i.test(value) || /^https?:\/\//i.test(value)) return value;
  if (/^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(value)) {
    return `http://${value}`;
  }
  // An address bar also accepts search terms. Keep local/application schemes
  // out of search so a pasted file path is not sent to a search engine.
  if (/^(?:javascript|data|file|vbscript|blob):/i.test(value) || isAbsoluteLocalPath(value)) return '';
  if (!/\s/.test(value)) {
    try {
      const url = new URL(`https://${value}`);
      if (!url.username && !url.password && (url.hostname.includes('.') || url.hostname.startsWith('['))) {
        return `https://${value}`;
      }
    } catch { /* Non-address input is a search query. */ }
  }
  return `https://www.google.com/search?q=${encodeURIComponent(value)}`;
}

export function inspectorTabLabel(detail: InspectorOpenDetail) {
  const target = stripWrappingQuotes(detail.target.trim());
  const title = detail.title?.trim();
  if (title && title !== target) return title;
  if (/^https?:\/\//i.test(target)) {
    try {
      const url = new URL(target);
      const pathLabel = url.pathname === '/'
        ? ''
        : url.pathname.replace(/\/$/, '').split('/').pop() || '';
      return pathLabel ? `${url.host} · ${pathLabel}` : url.host;
    } catch {
      return target;
    }
  }
  return basename(target) || target;
}

export function inspectorSource(target: string) {
  const value = stripWrappingQuotes(target.trim());
  if (/^about:blank(?:[?#]|$)/i.test(value)) {
    return 'about:blank';
  }
  if (/^https?:\/\//i.test(value)) {
    return value;
  }
  const path = inspectorFilePath(value);
  if (resourceTargetKind(path) === 'unsupported') return 'about:blank';
  const adapter = resolveFilePreview(path);
  // An unknown local file has no navigable source. The inspector displays its
  // fallback component without sending arbitrary bytes to a text parser/guest.
  if (!adapter) return 'about:blank';
  return adapter.source(path, value);
}

function fileUrlPathname(decoded: string) {
  return /^\/[a-z]:\//i.test(decoded) ? decoded.slice(1).replaceAll('/', '\\') : decoded;
}

export function localCanvasFilePath(target: string) {
  const path = inspectorFilePath(target);
  return isAbsoluteLocalPath(path) && isCanvasFilePath(path) ? path : undefined;
}

export function inspectorFilePath(target: string) {
  const value = stripWrappingQuotes(target.trim());
  if (/^cardbush-file:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      if (['text-preview', 'office-preview', 'model-preview', 'ssh-file'].includes(parsed.hostname.toLowerCase())) {
        return inspectorFilePath(parsed.searchParams.get('path') ?? '');
      }
      const decoded = decodeURIComponent(parsed.pathname);
      if (/^[a-z]$/i.test(parsed.hostname)) {
        return `${parsed.hostname.toUpperCase()}:${decoded.replaceAll('/', '\\')}`;
      }
      if (parsed.hostname) {
        return `\\\\${decodeURIComponent(parsed.hostname)}${decoded.replaceAll('/', '\\')}`;
      }
      return fileUrlPathname(decoded);
    } catch {
      return '';
    }
  }
  if (/^file:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      const decoded = decodeURIComponent(parsed.pathname);
      return parsed.hostname
        ? `\\\\${parsed.hostname}${decoded.replaceAll('/', '\\')}`
        : fileUrlPathname(decoded);
    } catch {
      return '';
    }
  }
  return value;
}

export function isMarkdownInspectorTarget(target: string) {
  return !isInspectorBrowserTarget(target) && resolveFilePreview(inspectorFilePath(target))?.renderer === 'markdown';
}

export function inspectorMediaTarget(target: string, mediaType?: InspectorMediaType): { kind: InspectorMediaType; path: string; source: string } | null {
  const path = inspectorFilePath(target);
  const explicitType = mediaType === 'image' || mediaType === 'video' || mediaType === 'audio' ? mediaType : undefined;
  if (explicitType && (/^https?:\/\//i.test(path) || path.toLowerCase().startsWith(`data:${explicitType}/`))) {
    return { kind: explicitType, path, source: path };
  }
  if (!isAbsoluteLocalPath(path)) return null;
  const kind = explicitType ?? resolveFilePreview(path)?.renderer;
  return kind === 'image' || kind === 'video' || kind === 'audio'
    ? { kind, path, source: fileUrl(path) } : null;
}

export function parentDirectory(value: string) {
  const normalized = value.replace(/[\\/]+$/, '');
  const lastSeparator = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
  return lastSeparator > 0 ? normalized.slice(0, lastSeparator) : normalized;
}
