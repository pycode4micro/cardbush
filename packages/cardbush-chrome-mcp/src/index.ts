#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { DEFAULT_BROWSER_START_PAGE, browserPageReference, browserPageLink } from '@cardbush/bush-protocol';
import { BrowserArtifacts, digest, exportedImage, type BrowserArtifact } from './imageArtifacts.js';
import { prepareCapture, captureClip, setViewport, evaluate, canvasExportExpression, type Viewport } from './pageCapture.js';
import { readElement } from './pageInspection.js';
import { dispatchPointer } from './pagePointer.js';
import { uploadFiles } from './pageUpload.js';
import { PageSnapshots, pageTargetFields, snapshotSchema, validatePageTarget } from './pageSnapshot.js';
import { waitForPage, waitSchema } from './pageWait.js';
import { fillElement, keyboardDescriptor, modifierMask, scrollElement } from './pageInput.js';
import { pageResources, resourceSchema } from './pageResources.js';

import {
  BrowserConnectorError,
  requestBrowserConnector,
  type BrowserConnectorDiagnostics,
} from './bridgeClient.js';

type BrowserPage = {
  id: number;
  openerPageId?: number;
  title: string;
  url: string;
  active: boolean;
  visible?: boolean;
  presentationKnown?: boolean;
  loading?: boolean;
  selected?: boolean;
  browser?: string;
  targetKey?: string;
  tabId?: string;
  connectionId?: string;
  reference?: string;
};

function presentationNotice(page: Record<string, unknown>): string {
  if (page.browser !== 'cardbush') return '';
  if (page.presentationKnown === false) return ' CardBush could not confirm this tab’s visibility.';
  return page.visible === true ? ' Page is visible in CardBush.'
    : ' Page is selected for background work and is not visible in CardBush. Reading and navigation can continue; native input and screenshots require the user to show the existing tab. Do not open a replacement or bring it forward automatically.';
}

type ToolContext = {
  mcpReq: {
    signal: AbortSignal;
    _meta?: Record<string, unknown>;
  };
};

type BrowserScope = {
  id: string;
  title: string;
};
type PageTarget = Pick<BrowserPage, 'url' | 'targetKey'>;

const viewportSchema = z.object({ width: z.number().int().min(64).max(4096), height: z.number().int().min(64).max(4096),
  deviceScaleFactor: z.number().min(0.5).max(3).optional() });

const browserConnectionGuidance = 'For local Chrome/Edge, the user approves the first connection once in the CardBush extension window; no pairing code is needed. The local App and CLI share authenticated connections and reconnect automatically after disconnects or restarts. The CLI can use Chrome/Edge without the App running. Use /browser pair chrome or /browser pair edge only for manual connection or remote Agent pairing; remote Agents keep connections separate from the local App/CLI. Do not generate a new pairing code for a temporary disconnect. Integrated CardBush tabs require the desktop App, but no extension or pairing.';
function bridgeAvailability(code: string): string | undefined {
  if (['bridge_config_missing', 'bridge_config_unavailable'].includes(code)) return 'needs_setup';
  if (code === 'bridge_config_invalid') return 'misconfigured';
  if (code === 'cardbush_bridge_unavailable') return 'disconnected';
  if (code === 'browser_connector_disabled') return 'disabled';
  if (['browser_connector_legacy_active', 'browser_connector_component_missing', 'browser_connector_access_denied',
    'browser_connector_config_invalid', 'browser_connector_start_failed'].includes(code)) return 'host_unavailable';
  return undefined;
}

/** HTTP MCP uses per-request server instances; browser selections and snapshot cursors belong to the host. */
export function createBrowserUseState(artifactsDirectory?: string) {
  return {
    selectedPageIds: new Map<string, number>(), pageTargets: new Map<string, PageTarget>(), snapshots: new PageSnapshots(),
    requestedViewports: new Map<string, Viewport>(), artifacts: new BrowserArtifacts(artifactsDirectory),
    screenshotFailures: new Map<string, { attempts: number; elapsedMs: number; firstFailureAt: number }>(),
  };
}

export function createCardbushBrowserServer(options: { connector?: typeof requestBrowserConnector; artifactsDirectory?: string; browserConfigPath?: string; browserHealthPath?: string; state?: ReturnType<typeof createBrowserUseState> } = {}): McpServer {
  const server = new McpServer({
    name: 'browser_use',
    version: '0.1.0',
  }, {
    instructions: [
      "Browser Use supports CardBush's integrated browser and the user's authorized Chrome or Edge on Windows 10 / 11. Tool discovery does not establish a live browser connection. list_browsers reports connections and connector availability.",
      browserConnectionGuidance,
      'An @ CardBush browser reference identifies an exact integrated tab, not an interchangeable URL. The desktop binds that conversation to CardBush. Use list_pages, then a fresh snapshot; never substitute a Chrome/Edge page with the same URL. If the referenced tab is unavailable, report it and ask the user to select it again.',
      'Use list_browsers and select_browser when the user names a browser or profile. Otherwise use the conversation binding, including integrated pages returned by local child agents; if no binding exists, the configured default is bound on first use. Binding survives disconnects; never silently switch browsers or replay a failed mutation.',
      'For Chrome/Edge, each session is isolated in a visibly named tab group. For the integrated browser, controllable tabs are those explicitly referenced by the user, created in this conversation, or newly created by its verified local descendant tasks. Selecting a browser does not grant unrelated tabs. Use select_browser with connectionId cardbush to create integrated tabs.',
      'Browser connection consent covers all supported websites; individual tools still follow Runtime permissions. Integrated browser sessions recover automatically after restart. If an old page is missing, list_pages to inspect the current state; new work can use new_page without asking the user to @ again. Only ask to identify an existing page when that specific page is required. Never reuse stale page or element IDs or switch browsers silently.',
      'new_page works in the background by default. CardBush can reuse an Agent background tab. Use reuseExisting:false when it must retain a separate CardBush page. select_page changes only the Agent target. Use background:false or bringToFront:true only when the user wants to see the page. For existing Chrome/Edge personal tabs, ask the user to copy them into the current session group from the extension popup.',
      'When directing the user to an opened page, copy its returned reference URL into a Markdown link. Clicking this tab reference reveals the existing tab without reopening or navigating it. Do not invent references or substitute a website URL for a tab reference.',
      'Call release_browser when browser work is complete; it detaches control and collapses external session groups the user is not viewing, without closing tabs.',
      'For visual verification use take_screenshot (viewport/selector supported) or export_image; images are attached to the model and saved automatically. Do not trigger a browser download or open a popup merely to inspect an image.',
      'URL downloads via download_file are Chrome/Edge only. For a download button use click with expect=download, then download_status. Reuse pending taskIds; never repeat a click to check its outcome.',
      'For local file uploads use upload_file with absolute filePaths and a file-input uid or observed CSS selector (hidden inputs supported). Do not build a localhost file server or inject file bytes/Base64 to select files. For native file dialogs, crop/drag controls or other UI the browser interface cannot operate, discover Computer Use and observe the same authorized browser window before mouse/keyboard input; preserve the browser/profile and verify the result before continuing.',
      'For navigation, snapshots, and JavaScript evaluation, prefer pageId from a page receipt and pass its current URL as expectedUrl when reading a particular source. No select_page call is needed. take_snapshot returns bounded accessibility text with a nextCursor. Prefer rootUid/query/roles to narrow the page. Click receipts confirm checked targeting and dispatched input, not that the page completed the requested operation; observe the relevant state afterwards.',
    ].join(' '),
  });
  const { selectedPageIds, pageTargets, snapshots, requestedViewports, artifacts, screenshotFailures } = options.state ?? createBrowserUseState(options.artifactsDirectory);
  const scopedPageKey = (scopeId: string, tabId: number) => JSON.stringify([scopeId, tabId]);
  const viewportKey = (context: ToolContext, tabId: number) => scopedPageKey(scopeFromContext(context).id, tabId);
  const rememberPageTarget = (scopeId: string, id: number, page: Record<string, unknown>) => {
    if (typeof page.url !== 'string') return;
    pageTargets.set(scopedPageKey(scopeId, id), { url: page.url, targetKey: typeof page.targetKey === 'string' ? page.targetKey : undefined });
  };
  const clearScreenshotFailures = (scopeId: string, tabId?: unknown) => {
    for (const key of screenshotFailures.keys()) {
      if (tabId !== undefined ? key === JSON.stringify([scopeId, tabId]) : key.startsWith(`[${JSON.stringify(scopeId)},`)) screenshotFailures.delete(key);
    }
  };
  const rememberNavigationPage = (scopeId: string, page: Record<string, unknown>, fallbackId?: unknown) => {
    const id = integer(page.id) ?? integer(fallbackId);
    if (id == null) return;
    if (page.selected === true) selectedPageIds.set(scopeId, id);
    rememberPageTarget(scopeId, id, page);
    snapshots.clear(scopeId, id);
    clearScreenshotFailures(scopeId, id);
  };

  const request = async (
    method: string,
    params: Record<string, unknown>,
    context: ToolContext,
    timeoutMs?: number,
    onDiagnostics?: (diagnostics: BrowserConnectorDiagnostics) => void,
  ) => {
    const scope = scopeFromContext(context);
    const targetKey = typeof params.tabId === 'number' ? pageTargets.get(scopedPageKey(scope.id, params.tabId))?.targetKey : undefined;
    const result = await (options.connector ?? requestBrowserConnector)(method, {
      ...(targetKey === undefined ? {} : { expectedTargetKey: targetKey }),
      ...params,
      scopeId: scope.id,
      scopeTitle: scope.title,
    }, {
      signal: context.mcpReq.signal,
      ...(options.browserConfigPath ? { configPath: options.browserConfigPath } : {}),
      ...(options.browserHealthPath ? { healthPath: options.browserHealthPath } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(onDiagnostics ? { onDiagnostics } : {}),
    }).catch(error => {
      if ((method === 'tabs.create' || method === 'tabs.navigate') && error instanceof BrowserConnectorError && error.details?.reusable === true) {
        rememberNavigationPage(scope.id, record(error.details.page));
      }
      if (error instanceof BrowserConnectorError && bridgeAvailability(error.code)) {
        throw new BrowserConnectorError(error.code, error.message, { ...error.details, availability: bridgeAvailability(error.code),
          ...(error.code.startsWith('bridge_config_') ? { execution: 'not_dispatched' } : {}) });
      }
      if (error instanceof BrowserConnectorError && ((method === 'downloads.press' && error.code === 'unsupported_method') ||
          (params.command === 'Page.handleJavaScriptDialog' && error.code === 'unsupported_debugger_command'))) {
        throw new BrowserConnectorError('extension_update_required',
          'Reload CardBush Browser Use 1.6.0 or later for click downloads and dialog handling. Do not repeat the triggering action.');
      }
      if (method.startsWith('downloads.') && error instanceof BrowserConnectorError && error.code === 'unsupported_method') {
        throw new BrowserConnectorError('extension_update_required',
          'Reload CardBush Browser Use 1.2.0 or later in chrome://extensions or edge://extensions to enable tracked downloads. Do not fall back to repeated download clicks. Screenshots and export_image do not require browser downloads.');
      }
      throw error;
    });
    if (method === 'tabs.navigate') rememberNavigationPage(scope.id, record(result), params.tabId);
    if (['tabs.close', 'debugger.detachScope'].includes(method)) {
      clearScreenshotFailures(scope.id, params.tabId);
      snapshots.clear(scope.id, params.tabId);
    }
    if (method === 'tabs.close' && typeof params.tabId === 'number') {
      requestedViewports.delete(scopedPageKey(scope.id, params.tabId));
      pageTargets.delete(scopedPageKey(scope.id, params.tabId));
    }
    if (method === 'debugger.detachScope') for (const key of requestedViewports.keys()) {
      if (key.startsWith(`[${JSON.stringify(scope.id)},`)) requestedViewports.delete(key);
    }
    return result;
  };

  const commandFor = (target: number, context: ToolContext, deadline?: number, identity?: { expectedTargetKey?: string; expectedUrl: string }) => async (command: string, commandParams: Record<string, unknown> = {}) => {
    const remaining = deadline === undefined ? undefined : deadline - Date.now();
    if (remaining !== undefined && remaining <= 0) throw new BrowserConnectorError('bridge_timeout', 'The observation deadline expired before dispatch.');
    return request('debugger.command', { tabId: target, command, commandParams, ...identity }, context, remaining);
  };
  const imageResult = async (context: ToolContext, image: { data: string; mimeType: string }, details: Record<string, unknown> = {}) => {
    const saved = await artifacts.image(scopeFromContext(context).id, image, context.mcpReq.signal);
    return { text: `Image attached and saved (${saved.width} × ${saved.height}). No browser download is needed.`, image: saved.image,
      structured: { ...details, width: saved.width, height: saved.height, bytes: saved.artifact.size, path: saved.artifact.path, artifacts: [saved.artifact] } };
  };

  const pages = async (context: ToolContext, remember = true) => {
    const scope = scopeFromContext(context);
    const result = await request('tabs.list', {}, context);
    const snapshot = record(result);
    const items = Array.isArray(result) ? result : Array.isArray(snapshot.pages) ? snapshot.pages : [];
    const listed: BrowserPage[] = items.flatMap((item) => {
      const value = record(item);
      const id = integer(value.id);
      if (remember && id != null) rememberPageTarget(scope.id, id, value);
      return id == null ? [] : [{
        id,
        ...(integer(value.openerPageId) != null ? { openerPageId: integer(value.openerPageId) } : {}),
        title: string(value.title),
        url: string(value.url),
        active: value.active === true,
        ...(typeof value.visible === 'boolean' ? { visible: value.visible } : {}),
        ...(typeof value.presentationKnown === 'boolean' ? { presentationKnown: value.presentationKnown } : {}),
        ...(typeof value.loading === 'boolean' ? { loading: value.loading } : {}),
        ...(value.selected === true ? { selected: true } : {}),
        ...(typeof value.browser === 'string' ? { browser: value.browser } : {}),
        ...(typeof value.targetKey === 'string' ? { targetKey: value.targetKey } : {}),
        ...(typeof value.tabId === 'string' ? { tabId: value.tabId } : {}),
        ...(typeof value.connectionId === 'string' ? { connectionId: value.connectionId } : {}),
        ...(browserPageReference(value) ? { reference: browserPageReference(value) } : {}),
      }];
    });
    const explicit = listed.find(page => page.selected)?.id;
    const previous = integer(snapshot.selectedPageId) ?? selectedPageIds.get(scope.id);
    const missing = snapshot.selectionState === 'missing' ||
      (explicit == null && previous != null && !listed.some(page => page.id === previous));
    const selectedPageId = explicit ?? (missing ? previous : snapshot.selectionState === 'none' ? undefined
      : previous ?? listed.find(page => page.active)?.id ?? listed[0]?.id);
    const selectionState = explicit != null ? 'selected' : missing ? 'missing' : selectedPageId == null ? 'none' : 'selected';
    if (remember && selectedPageId != null) selectedPageIds.set(scope.id, selectedPageId);
    return { listed, selectedPageId, selectionState };
  };

  const selectedPage = async (context: ToolContext): Promise<BrowserPage> => {
    const { listed, selectedPageId, selectionState } = await pages(context);
    const page = listed.find(item => item.id === selectedPageId);
    if (selectionState !== 'selected' || !page) {
      throw new BrowserConnectorError(
        'browser_page_missing',
        selectionState === 'missing'
          ? 'The selected browser tab is no longer available. Use list_pages, then explicitly select_page or new_page; no other tab has been selected automatically.'
          : 'No browser tab is selected. Use list_pages and select_page, or open one with new_page.',
        { selectionState, ...(selectedPageId != null ? { unavailablePageId: selectedPageId } : {}) },
      );
    }
    return page;
  };
  const pageId = async (context: ToolContext) => (await selectedPage(context)).id;
  const explicitPageTarget = async (context: ToolContext, id: number, expectedUrl?: string) => {
    const scopeId = scopeFromContext(context).id;
    const key = scopedPageKey(scopeId, id);
    const remembered = pageTargets.get(key);
    if (remembered?.targetKey?.startsWith('cardbush:')) return { expectedTargetKey: remembered.targetKey, expectedUrl: expectedUrl ?? remembered.url };
    // Older external connectors can ignore the guard fields. Check their current
    // scoped inventory as well. Keep the original receipt for the comparison.
    const live = (await pages(context, false)).listed.find(page => page.id === id);
    if (!live) {
      throw new BrowserConnectorError('browser_page_missing', 'This pageId is unavailable in the current conversation. Use list_pages to inspect its tabs.', { pageId: id, execution: 'not_dispatched' });
    }
    const url = expectedUrl ?? remembered?.url ?? live.url;
    if ((remembered && live.targetKey !== remembered.targetKey) || live.url !== url) {
      throw new BrowserConnectorError('browser_target_changed', 'The requested page identity changed. Use list_pages before retrying.', { pageId: id, expectedUrl: url, currentUrl: live.url, execution: 'not_dispatched' });
    }
    if (!remembered) pageTargets.set(key, { url: live.url, targetKey: live.targetKey });
    return { expectedTargetKey: live.targetKey, expectedUrl: url };
  };
  const captureViewport = (page: BrowserPage, command: ReturnType<typeof commandFor>, context: ToolContext,
    viewport?: Viewport, autoViewport = true) => page.browser === 'cardbush'
      ? prepareCapture(command, undefined, false)
      : prepareCapture(command, viewport ?? requestedViewports.get(viewportKey(context, page.id)), autoViewport);

  server.registerTool('list_browsers', toolDefinition(
    'List Browser Use connections',
    'List CardBush, Chrome and Edge connections with online state, default and this conversation’s selection. Then use select_browser with the returned connectionId; Chrome/Edge IDs are profile IDs, not the words chrome/edge. ' + browserConnectionGuidance + ' Installed tools alone do not imply a live connection. No personal tabs or credentials are returned.',
    z.object({}), true,
  ), async (_input, context) => withToolResult(async () => {
    try {
      const result = record(await request('browser.list', {}, context));
      if (!Array.isArray(result.connections) || !result.connections.some(connection => record(connection).connected === true)) {
        result.availability = 'needs_connection';
      }
      return { text: JSON.stringify(result), structured: result };
    } catch (error) {
      if (!(error instanceof BrowserConnectorError) || !bridgeAvailability(error.code)) throw error;
      const health = record(error.details.connector);
      const result = { connections: [], availability: bridgeAvailability(error.code), reason: error.code,
        ...(Object.keys(health).length ? { connector: health } : {}) };
      return { text: JSON.stringify(result), structured: result };
    }
  }));
  server.registerTool('select_browser', toolDefinition(
    'Select Browser Use connection',
    'Select CardBush, Chrome or Edge explicitly: connectionId="cardbush" for the integrated browser, or the exact Chrome/Edge profile ID returned by list_browsers. ' + browserConnectionGuidance + ' Switching releases the old session group first; a failed release leaves the binding unchanged. Take a fresh snapshot after switching; old tab and element ids must not be reused.',
    z.object({ connectionId: z.union([z.literal('cardbush'), z.string().regex(/^[a-f0-9]{32}$/)]) }), false,
  ), async (input, context) => withToolResult(async () => {
    const result = record(await request('browser.select', input, context));
    const scopeId = scopeFromContext(context).id;
    selectedPageIds.delete(scopeId); clearScreenshotFailures(scopeId);
    snapshots.clear(scopeId);
    for (const key of pageTargets.keys()) if (key.startsWith(`[${JSON.stringify(scopeId)},`)) pageTargets.delete(key);
    for (const key of requestedViewports.keys()) if (key.startsWith(`[${JSON.stringify(scopeId)},`)) requestedViewports.delete(key);
    return { text: 'Browser selected. Use list_pages or new_page, then take a fresh snapshot.', structured: result };
  }));

  server.registerTool('list_pages', toolDefinition(
    'List browser pages',
    'List controllable tabs in the selected browser. An @ CardBush reference binds the exact integrated tab; its numeric page id and browser identity are returned here. Do not substitute another browser with the same URL. Chrome/Edge shows only the current session group; personal tabs require extension consent. Closed or unavailable targets require explicit re-selection, never an automatic fallback.',
    z.object({}),
    true,
  ), async (_input, context) => withToolResult(async () => {
    const { listed, selectedPageId, selectionState } = await pages(context);
    const notice = selectionState === 'missing' ? 'The selected tab is unavailable. Choose a listed page with select_page, or open one with new_page.\n' : '';
    return {
      text: notice + (listed.length > 0
        ? listed.map((page) => `${page.id === selectedPageId ? '*' : ' '} [${page.id}] ${page.browser === 'cardbush' ? `[CardBush; ${page.presentationKnown === false ? 'visibility unknown' : page.visible ? 'visible' : 'not visible'}${page.loading ? '; loading' : ''}] ` : ''}${browserPageLink({ ...page })}`).join('\n')
        : 'This CardBush session has no isolated browser tabs. Use new_page, or copy an existing tab into the session group from the extension popup.'),
      structured: { pages: listed, selectedPageId: selectionState === 'selected' ? selectedPageId : null, selectionState,
        ...(selectionState === 'missing' && selectedPageId != null ? { unavailablePageId: selectedPageId } : {}) },
    };
  }));

  server.registerTool('select_page', toolDefinition(
    'Select browser page',
    'Select the Agent target by the numeric id returned by list_pages, without changing the user’s active tab or window. Only pass bringToFront:true when the user wants the page shown. selected is the tool target; active/visible describe the user interface. CardBush keeps the owning conversation; native input and screenshots need the existing tab visible. Ask the user to show it when needed; do not open a replacement.',
    z.object({ pageId: z.number().int().nonnegative(), bringToFront: z.boolean().default(false) }),
    false,
  ), async (input, context) => withToolResult(async () => {
    const scope = scopeFromContext(context);
    const result = record(await request('tabs.activate', { tabId: input.pageId, bringToFront: input.bringToFront === true }, context));
    result.reference = browserPageReference(result);
    selectedPageIds.set(scope.id, input.pageId);
    rememberPageTarget(scope.id, input.pageId, result);
    return { text: `Selected browser tab ${input.pageId}: ${browserPageLink(result)}${presentationNotice(result)}`, structured: result };
  }));

  server.registerTool('new_page', toolDefinition(
    'Open browser page',
    'Open or reuse an Agent background tab scoped to this conversation. CardBush can reuse a background tab; pass reuseExisting:false to keep separate pages, subject to its session limit. If an error returns a reusable pageId, keep that tab and inspect or navigate it. Pass background:false only when the user wants the tab shown. To search the web for current news or articles, pass a search-engine URL with the query and read take_snapshot. Omit url for a blank tab.',
    z.object({ url: z.string().url().optional(), background: z.boolean().default(true),
      reuseExisting: z.boolean().optional().describe('CardBush only. Set false when a separate page must be retained alongside existing pages.') }),
    false,
    { entryPoints: ['new_page', 'take_snapshot'] },
  ), async (input, context) => withToolResult(async () => {
    const scope = scopeFromContext(context);
    const url = input.url ?? DEFAULT_BROWSER_START_PAGE;
    const result = record(await request('tabs.create', { url, background: input.background !== false,
      ...(input.reuseExisting === false ? { reuseExisting: false } : {}) }, context));
    result.reference = browserPageReference(result);
    const selectedPageId = integer(result.id);
    if (selectedPageId != null) {
      selectedPageIds.set(scope.id, selectedPageId);
      rememberPageTarget(scope.id, selectedPageId, result);
    }
    if (result.reused === true && selectedPageId != null) {
      snapshots.clear(scope.id, selectedPageId);
      clearScreenshotFailures(scope.id, selectedPageId);
    }
    return { text: `${result.reused === true ? 'Reused' : 'Opened'} browser tab ${selectedPageId ?? ''}: ${browserPageLink(result)}${presentationNotice(result)}`, structured: result };
  }));

  server.registerTool('close_page', toolDefinition(
    'Close browser page',
    'Close the selected browser tab, or a tab specified by pageId.',
    z.object({ pageId: z.number().int().nonnegative().optional() }),
    false,
    { destructive: true },
  ), async (input, context) => withToolResult(async () => {
    const target = input.pageId ?? await pageId(context);
    const result = record(await request('tabs.close', { tabId: target }, context));
    return { text: `Closed browser tab ${target}.`, structured: result };
  }));

  server.registerTool('navigate_page', toolDefinition(
    'Navigate browser page',
    'Navigate, reload, go back, or go forward. Pass pageId from a page receipt to navigate that tab without selecting it. expectedUrl optionally specifies its current URL before navigation, not the destination. Omit pageId to navigate the selected tab. For subsequent take_snapshot or evaluate_script calls, reuse that pageId and pass the returned current URL as expectedUrl. CardBush returns the observed current URL and phase even after an interruption. Keep using a reusable pageId.',
    z.object({
      ...pageTargetFields,
      type: z.enum(['url', 'back', 'forward', 'reload']).default('url'),
      url: z.string().optional(),
      ignoreCache: z.boolean().optional(),
    }).superRefine((input, issue) => {
      if (input.type === 'url' && !input.url?.trim()) {
        issue.addIssue({ code: 'custom', path: ['url'], message: 'url is required when type is url.' });
      }
      validatePageTarget(input, issue);
    }),
    false,
  ), async (input, context) => withToolResult(async () => {
    const target = input.pageId ?? await pageId(context);
    const identity = input.pageId === undefined ? undefined : await explicitPageTarget(context, target, input.expectedUrl);
    const result = record(await request('tabs.navigate', {
      tabId: target,
      ...identity,
      action: input.type,
      ...(input.url ? { url: input.url } : {}),
      ignoreCache: input.ignoreCache === true,
    }, context));
    result.reference = browserPageReference(result);
    return { text: `browser tab ${target}: ${browserPageLink(result)}.${presentationNotice(result)}`, structured: result };
  }));

  server.registerTool('take_snapshot', toolDefinition(
    'Take page snapshot',
    'Read webpage text, links and web search results as a bounded accessibility snapshot (default 60 rows, about 7000 escaped characters). Pass pageId to read that tab without selecting it and expectedUrl to verify the current source URL. Omit pageId to use the selected tab. Use returned uids with click/fill/hover only on the same selected page. Narrow with rootUid, query, roles or interactiveOnly:true (including disabled controls). AX states preserve false, mixed, popup types and relationships. Optional inspectLimit:1..20 checks geometry/style for first-page candidates; unmarked rows are unchecked and no snapshot guarantees clickability. Continue with cursor, the original page target and optional limit. A cursor reads the same capture for up to 3 minutes; navigation or a new capture invalidates it. Long fields are previews; use rootUid with fullText:true to read them in chunks. Counts describe the loaded AX tree, not a virtual list total. Page text appears only in content.',
    snapshotSchema,
    true,
  ), async (input, context) => withToolResult(async () => {
    const target = input.pageId ?? await pageId(context);
    const identity = input.pageId === undefined ? undefined : await explicitPageTarget(context, target, input.expectedUrl);
    return snapshots.read(commandFor(target, context, undefined, identity), scopeFromContext(context).id, target, input, identity?.expectedUrl);
  }));

  server.registerTool('click', toolDefinition(
    'Click page element',
    'Send a real mouse click to a uid from take_snapshot. Scroll into view, verify stable bounds (animation frames, or bounded host-clock layout samples when background frames pause), and check the actual hit target after hover and before every press. A hidden or zero-area enabled control may use its explicitly associated visible label. Failures report observed reason (or unknown), target/hit facts, scrolling, hover and possibly dispatched presses; no automatic overlay dismissal, ancestor hover, JavaScript click or Enter fallback. No press does not imply no side effects: scrolling/hover may have happened. postState is immediate evidence, not proof of business success. Use wait_for with explicit result conditions or a fresh snapshot before continuing or retrying; possibly dispatched input must never be blindly repeated.',
    z.object({ uid: z.string().regex(/^cb_\d+$/), doubleClick: z.boolean().optional(),
      modifiers: z.array(z.enum(['Control', 'Shift', 'Alt', 'Meta'])).max(4).optional(),
      expect: z.enum(['download', 'new_page']).optional().describe('For a single click. Track the next page download via download_status, or briefly look for a new authorized Chrome/Edge tab with this opener. Does not switch pages.'),
    }),
    false,
  ), async (input, context) => withToolResult(async () => {
    if (input.doubleClick && input.expect) throw new BrowserConnectorError('invalid_click', 'Expectations require a single click.');
    const page = await selectedPage(context);
    const target = page.id;
    if (input.expect === 'new_page' && page.browser === 'cardbush')
      throw new BrowserConnectorError('unsupported_click_expectation', 'New tab observation requires Chrome or Edge. No click was sent.');
    const modifiers = modifierMask(input.modifiers ?? []);
    const previous = input.expect === 'new_page' ? new Set((await pages(context, false)).listed.map(tab => tab.id)) : undefined;
    let download: Record<string, unknown> | undefined;
    const send = commandFor(target, context);
    const result = await dispatchPointer(async (command, params) => {
      if (command !== 'Input.dispatchMouseEvent') return send(command, params);
      const commandParams = modifiers ? { ...params, modifiers } : params;
      if (input.expect !== 'download' || params?.type !== 'mousePressed') return send(command, commandParams);
      // Observation and the one verified press are one operation on the host.
      download = record(await request('downloads.press', { tabId: target, commandParams }, context));
      return {};
    }, input.uid, 'click', input.doubleClick);
    let newPages: BrowserPage[] = [];
    if (previous) {
      const end = Date.now() + 1500;
      do {
        const next = await pages(context, false).catch(() => undefined);
        context.mcpReq.signal.throwIfAborted();
        if (!next) break;
        newPages = next.listed.filter(tab => !previous.has(tab.id) && tab.openerPageId === target);
        if (newPages.length) break;
        await delay(150, undefined, { signal: context.mcpReq.signal });
      } while (Date.now() < end);
    }
    const dialogNotice = record(result.postState).status === 'dialog_open'
      ? ' A page dialog opened. Use handle_dialog when authorized. Do not repeat the click.' : '';
    const observation = download ? ` Check download_status for ${download.taskId}; do not repeat the click.`
      : previous ? ` Newly authorized tabs from this opener: ${newPages.map(tab => tab.id).join(', ') || 'none observed'}.` : '';
    return {
      text: `Click input dispatched to ${input.uid}${result.target === 'associated_label' ? ` via associated label ${result.targetUid}` : ''}. Hit target checked; page outcome not verified. Observe the page to confirm the intended result.${dialogNotice}${observation}`,
      structured: { pageId: target, ...result, ...(download && { download }), ...(previous && { newPages }) },
    };
  }));

  server.registerTool('fill', toolDefinition(
    'Fill page element',
    'Fill a text input, textarea or editable element. For a native single select, match an exact option value, then a unique label. Use by to require a specific match. For file inputs use upload_file.',
    z.object({ uid: z.string().regex(/^cb_\d+$/), value: z.string(), by: z.enum(['auto', 'value', 'label']).default('auto') }),
    false,
  ), async (input, context) => withToolResult(async () => {
    const target = await pageId(context);
    const result = await readElement(commandFor(target, context), input.uid, fillElement, [input.value, input.by ?? 'auto'], true);
    if (result.error) throw new BrowserConnectorError('fill_target_invalid', 'No input sent. Check the control and its available options.', { reason: result.error });
    if (result.verified === false) throw new BrowserConnectorError('selection_changed', 'The selection was dispatched but did not persist. Observe the page before retrying.');
    return { text: `Filled ${input.uid}.`, structured: result };
  }));

  server.registerTool('upload_file', toolDefinition(
    'Upload local files to page',
    'Select existing local files in the current page’s input[type=file], including hidden inputs. Provide exactly one uid from observation or an observed CSS selector matching one file input, plus absolute filePaths on this browser host. Supports multiple files only when the input allows it. Chromium fires input/change; the website may start uploading immediately. This does not click Save/Publish or verify server completion: inspect the preview/status afterwards, and never retry an unconfirmed selection blindly. Use this instead of localhost servers, Base64 or DataTransfer workarounds. For system file dialogs or custom controls use Computer Use on the same authorized browser window.',
    z.object({ uid: z.string().regex(/^cb_\d+$/).optional(), selector: z.string().min(1).max(2000).optional(),
      filePaths: z.array(z.string().min(1).max(4096)).min(1).max(20) }).refine(input => Boolean(input.uid) !== Boolean(input.selector),
      { message: 'Provide exactly one uid or selector.' }),
    false,
  ), async (input, context) => withToolResult(async () => {
    const target = await pageId(context);
    const result = await uploadFiles(commandFor(target, context), input, context.mcpReq.signal);
    return { text: `Selected ${result.files.length} local file(s). ${result.fileSelectionVerified ? 'The input contains the selected files.' : 'The page may have consumed or reset the input.'} Check the page preview/upload status before continuing; server completion and publishing are not verified.`,
      structured: { pageId: target, ...result } };
  }));

  server.registerTool('type_text', toolDefinition(
    'Type text in page',
    'Insert text at the currently focused element, optionally focusing an element uid first.',
    z.object({ text: z.string(), uid: z.string().regex(/^cb_\d+$/).optional() }),
    false,
  ), async (input, context) => withToolResult(async () => {
    const target = await pageId(context);
    if (input.uid) {
      await readElement(commandFor(target, context), input.uid, `function() { this.scrollIntoView({ block: 'center' }); this.focus(); }`, [], true);
    }
    await request('debugger.command', {
      tabId: target,
      command: 'Input.insertText',
      commandParams: { text: input.text },
    }, context);
    return { text: `Typed ${input.text.length} characters.`, structured: { pageId: target, length: input.text.length } };
  }));

  server.registerTool('press_key', toolDefinition(
    'Press key in page',
    'Send a key (Enter, PageDown, Home, End, F1-F24, arrows or a character) or a chord such as Control+A or Shift+Tab. Use type_text for strings.',
    z.object({ key: z.string().min(1).max(40) }),
    false,
  ), async (input, context) => withToolResult(async () => {
    const key = keyboardDescriptor(input.key);
    const target = await pageId(context);
    await request('debugger.command', {
      tabId: target,
      command: 'Input.dispatchKeyEvent',
      commandParams: { type: 'keyDown', ...key },
    }, context);
    await request('debugger.command', {
      tabId: target,
      command: 'Input.dispatchKeyEvent',
      commandParams: { type: 'keyUp', ...key, text: undefined, unmodifiedText: undefined },
    }, context);
    return { text: `Pressed ${input.key}.`, structured: { pageId: target, key: input.key } };
  }));

  server.registerTool('scroll', toolDefinition(
    'Scroll the page or a container',
    'Scroll the selected document, or the scrollable container identified by uid. Omit pixels for a viewport step. Check moved and atBottom, then observe lazy content with wait_for.',
    z.object({ uid: z.string().regex(/^cb_\d+$/).optional(), direction: z.enum(['up', 'down', 'left', 'right', 'top', 'bottom']),
      pixels: z.number().int().positive().max(100000).optional() }).strict(), false,
  ), async (input, context) => withToolResult(async () => {
    const target = await pageId(context);
    const args = [input.direction, input.pixels ?? null];
    const result = record(input.uid
      ? await readElement(commandFor(target, context), input.uid, scrollElement, args)
      : await evaluate(commandFor(target, context), `(${scrollElement}).apply(document.scrollingElement, ${JSON.stringify(args)})`));
    return { text: JSON.stringify(result), structured: { pageId: target, ...result } };
  }));

  server.registerTool('handle_dialog', toolDefinition(
    'Handle an open page dialog',
    'Accept or dismiss an existing JavaScript alert, confirm, prompt or beforeunload on the selected page. Only accept when authorized. Never repeats the triggering action.',
    z.object({ action: z.enum(['accept', 'dismiss']), promptText: z.string().max(4096).optional() }).strict(), false, { destructive: true },
  ), async (input, context) => withToolResult(async () => {
    if (input.action === 'dismiss' && input.promptText != null) throw new BrowserConnectorError('invalid_dialog_action', 'Only accepting a prompt can supply text.');
    const target = await pageId(context);
    await commandFor(target, context)('Page.handleJavaScriptDialog', { accept: input.action === 'accept', promptText: input.promptText });
    return { text: 'Handled the current dialog.', structured: { pageId: target, action: input.action } };
  }));

  server.registerTool('list_network_requests', toolDefinition(
    'Inspect recent page resource timings',
    'Bounded diagnostic sample of completed HTTP(S) resources in the selected document. Newest first. Status is null when unknown or cross-origin. No URLs, headers or bodies. Use observedAt and timeOrigin to wait for later resources.',
    resourceSchema, true,
  ), async (input, context) => withToolResult(async () => {
    const target = await pageId(context);
    const result = await pageResources(commandFor(target, context), resourceSchema.parse(input));
    return { text: JSON.stringify(result), structured: { pageId: target, ...result } };
  }));

  server.registerTool('hover', toolDefinition(
    'Hover page element',
    'Move the virtual mouse over an element identified by uid.',
    z.object({ uid: z.string().regex(/^cb_\d+$/) }),
    false,
  ), async (input, context) => withToolResult(async () => {
    const target = await pageId(context);
    const result = await dispatchPointer(commandFor(target, context), input.uid, 'hover');
    return { text: `Pointer moved to ${input.uid}; page outcome not verified.`, structured: { pageId: target, ...result } };
  }));

  server.registerTool('resize_page', toolDefinition(
    'Set page viewport',
    'Set this Chrome or Edge tab’s virtual viewport without resizing the user’s browser window. It survives navigation and is cleared on release. Explicit small viewports are preserved for responsive tests. CardBush embedded pages use their actual panel size.',
    viewportSchema, false,
  ), async (input, context) => withToolResult(async () => {
    const page = await selectedPage(context);
    if (page.browser === 'cardbush') throw new BrowserConnectorError('cardbush_viewport_managed',
      'This CardBush tab follows its visible panel size. Resize the existing panel to change the page viewport.');
    const target = page.id;
    const viewport = await setViewport(commandFor(target, context), input);
    requestedViewports.set(viewportKey(context, target), input);
    return { text: `Page CSS viewport set to ${viewport.width} × ${viewport.height}.`, structured: { pageId: target, ...viewport, requested: input } };
  }));

  server.registerTool('take_screenshot', toolDefinition(
    'Take page screenshot',
    'Capture a page or CSS selector as an attached image and automatically saved artifact. A CardBush tab uses its actual embedded viewport. For Chrome or Edge, supply viewport for a specific layout. An accidental tiny Chrome or Edge viewport is repaired unless autoViewport=false or resize_page explicitly set it. fullPage captures document bounds. Never download an image just to inspect it.',
    z.object({ format: z.enum(['png', 'jpeg']).default('png'), quality: z.number().int().min(1).max(100).optional(), fullPage: z.boolean().optional(),
      viewport: viewportSchema.optional(), autoViewport: z.boolean().default(true), selector: z.string().min(1).max(2000).optional() })
      .refine(input => !(input.fullPage && input.selector), 'Choose fullPage or selector, not both.'),
    true,
  ), async (input, context) => withToolResult(async () => {
    const scope = scopeFromContext(context);
    const startedAt = Date.now();
    let target: number | undefined;
    let pageSelectionMs: number | undefined;
    let connector: BrowserConnectorDiagnostics | undefined;
    try {
      const page = await selectedPage(context);
      target = page.id;
      pageSelectionMs = Date.now() - startedAt;
      const command = commandFor(target, context);
      const viewport = await captureViewport(page, command, context, input.viewport, input.autoViewport !== false);
      const region = await captureClip(command, input.fullPage, input.selector, viewport.deviceScaleFactor,
        page.browser === 'cardbush' ? viewport : undefined);
      const clip = region?.cssClip;
      const result = record(await request('debugger.command', {
        tabId: target,
        command: 'Page.captureScreenshot',
        commandParams: {
          format: input.format,
          captureBeyondViewport: !!clip,
          fromSurface: true,
          ...(region ? { clip: region.deviceClip } : {}),
          ...(input.format === 'jpeg' && input.quality ? { quality: input.quality } : {}),
        },
      }, context, undefined, value => { connector = value; }));
      const data = string(result.data);
      if (!data) throw new BrowserConnectorError('screenshot_empty', 'The browser returned an empty screenshot.');
      clearScreenshotFailures(scope.id, target);
      screenshotFailures.delete(JSON.stringify([scope.id, 'page_selection']));
      return imageResult(context, { data, mimeType: input.format === 'jpeg' ? 'image/jpeg' : 'image/png' }, {
        pageId: target, format: input.format, viewport, ...(clip ? { clip } : {}),
        ...(page.browser === 'cardbush' && input.viewport ? { requestedViewport: input.viewport, viewportSource: 'embedded_panel' } : {}),
        ...(clip && clip.scale < 1 ? { notice: 'Large page scaled for capture. Use selector to inspect details at full resolution.' } : {}),
        timings: { elapsedMs: Date.now() - startedAt, pageSelectionMs, connector },
      });
    } catch (error) {
      if (context.mcpReq.signal.aborted || error instanceof Error && error.name === 'AbortError') throw error;
      const key = JSON.stringify([scope.id, target ?? 'page_selection']);
      const previous = screenshotFailures.get(key);
      const failure = { attempts: (previous?.attempts ?? 0) + 1,
        elapsedMs: (previous?.elapsedMs ?? 0) + Date.now() - startedAt,
        firstFailureAt: previous?.firstFailureAt ?? startedAt };
      screenshotFailures.set(key, failure);
      // Bound diagnostic history, never the number of permitted tool calls.
      if (screenshotFailures.size > 256) screenshotFailures.delete(screenshotFailures.keys().next().value!);
      throw new BrowserConnectorError(error instanceof BrowserConnectorError ? error.code : 'browser_connector_failed',
        errorMessage(error), {
          ...(error instanceof BrowserConnectorError ? error.details : {}),
          pageId: target, consecutiveFailures: failure.attempts, cumulativeAttemptMs: failure.elapsedMs,
          failureWindowMs: Date.now() - failure.firstFailureAt,
          timings: { elapsedMs: Date.now() - startedAt, pageSelectionMs, connector },
          ...(error instanceof BrowserConnectorError && error.code === 'cardbush_page_not_visible'
            ? { recovery: 'Show the owning CardBush conversation and select this existing tab before taking another screenshot. Reconnecting, changing image quality or opening a replacement does not make the original page visible.' }
            : failure.attempts >= 2 ? { recovery: 'Repeated screenshot failures on this page. Changing PNG/JPEG quality alone does not recover a pending command. Check the reported stage; release/reconnect if the debugger is stuck, or use a different preview route. Preserve the existing artifact; do not reconstruct image Base64 in tool arguments.' } : {}),
        });
    }
  }));

  server.registerTool('export_image', toolDefinition(
    'Export browser image',
    'Return an attached image and saved local artifact without any Save As dialog. Use selector for a canvas, SVG or rendered element; or expression returning a data:image/png/jpeg/webp URL or {data,mimeType}. JSON-stringified {url:dataURL} is also accepted. Do not click a download link or return Base64 as text.',
    z.object({ selector: z.string().min(1).max(2000).optional(), expression: z.string().min(1).optional(),
      format: z.enum(['png', 'jpeg', 'webp']).default('png'), quality: z.number().int().min(1).max(100).optional(), viewport: viewportSchema.optional() })
      .refine(input => !!input.selector !== !!input.expression, 'Supply exactly one of selector or expression.'), false,
  ), async (input, context) => withToolResult(async () => {
    const page = await selectedPage(context), target = page.id, command = commandFor(target, context);
    const viewport = await captureViewport(page, command, context, input.viewport);
    let image, clip;
    if (input.expression) image = exportedImage(await evaluate(command, input.expression));
    else if (await evaluate(command, `document.querySelector(${JSON.stringify(input.selector)}) instanceof HTMLCanvasElement`)) {
      image = exportedImage(await evaluate(command, canvasExportExpression(input.selector!, input.format, input.quality)));
    } else {
      const region = await captureClip(command, false, input.selector, viewport.deviceScaleFactor,
        page.browser === 'cardbush' ? viewport : undefined);
      clip = region?.cssClip;
      const result = record(await command('Page.captureScreenshot', { format: input.format, clip: region?.deviceClip, captureBeyondViewport: true, fromSurface: true,
        ...(input.format === 'jpeg' && input.quality ? { quality: input.quality } : {}) }));
      image = { data: string(result.data), mimeType: `image/${input.format}` };
    }
    return imageResult(context, image, { pageId: target, viewport, ...(clip ? { clip } : {}),
      ...(page.browser === 'cardbush' && input.viewport ? { requestedViewport: input.viewport, viewportSource: 'embedded_panel' } : {}) });
  }));

  server.registerTool('evaluate_script', toolDefinition(
    'Evaluate JavaScript',
    'Evaluate JavaScript on a browser page. Pass pageId from the navigation receipt and its current URL as expectedUrl to target that page without selecting it. Omit pageId to use the selected page. By default, image data URLs and {url:dataURL}/{data,mimeType} (including JSON-stringified results) become attached, saved images. Use resultType=image to require an image or json for literal JSON. Prefer export_image for canvas/SVG and download_file for files; a.click() does not confirm download completion.',
    z.object({ ...pageTargetFields, expression: z.string().min(1), resultType: z.enum(['auto', 'json', 'image']).default('auto') })
      .superRefine(validatePageTarget),
    false,
  ), async (input, context) => withToolResult(async () => {
    const target = input.pageId ?? await pageId(context);
    const identity = input.pageId === undefined ? undefined : await explicitPageTarget(context, target, input.expectedUrl);
    const command = commandFor(target, context, undefined, identity);
    const result = record(await command('Runtime.evaluate', {
      expression: input.expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }));
    if (result.exceptionDetails) {
      throw new BrowserConnectorError('javascript_exception', JSON.stringify(result.exceptionDetails));
    }
    const remote = record(result.result);
    const value = 'value' in remote ? remote.value : remote.description;
    const page = { pageId: target, ...(identity ? { url: identity.expectedUrl } : {}) };
    if (input.resultType !== 'json') {
      let image;
      try { image = exportedImage(value); } catch (error) { if (input.resultType === 'image') throw error; }
      if (image) return imageResult(context, image, page);
    }
    const structured = { ...page, value };
    return { text: JSON.stringify(structured, null, 2), structured };
  }));

  const downloadResult = async (context: ToolContext, result: Record<string, unknown>) => {
    let artifact: BrowserArtifact | undefined;
    if (result.state === 'complete' && typeof result.filename === 'string') {
      try { artifact = await artifacts.download(scopeFromContext(context).id, string(result.taskId), result.filename); }
      catch (error) {
        throw new BrowserConnectorError('download_artifact_unavailable',
          'The browser completed the download, but its local artifact could not be copied. Keep the existing taskId; do not start another download.',
          { taskId: result.taskId, state: 'complete', filename: result.filename, reason: errorMessage(error) });
      }
    }
    const stopped = result.state === 'interrupted' || result.state === 'cancelled';
    const advice = result.state === 'complete' ? 'The transfer completed, but no local path was verified.'
      : stopped ? 'The download stopped. Do not automatically start it again.'
      : 'Use download_status with this taskId; do not create another download.';
    return { text: artifact ? `Download complete. Saved to ${artifact.path}`
      : result.observed ? `Page download ${result.taskId}: ${result.state}. ${result.error || advice} Do not repeat the click.`
      : `Download ${string(result.taskId)}: ${string(result.state)}. ${advice}`,
      structured: { ...result, ...(artifact ? { path: artifact.path, artifacts: [artifact] } : {}) } };
  };
  server.registerTool('download_file', toolDefinition(
    'Download file',
    'Start a tracked download without a Save As dialog, scoped to this session. Repeating the same URL/filename in a turn reuses its task, including pending or cancelled tasks. Supply a new requestKey only for an intentionally new download. Poll download_status; only state=complete confirms a usable file. For visual checks use export_image or take_screenshot instead.',
    z.object({ url: z.string().url(), filename: z.string().min(1).max(180).optional(), requestKey: z.string().min(1).max(160).optional() }), false,
  ), async (input, context) => withToolResult(async () => {
    const target = await pageId(context);
    const requestKey = input.requestKey ?? digest(JSON.stringify([context.mcpReq._meta?.cardbush_turn_id ?? '', input.url, input.filename ?? '']));
    const result = record(await request('downloads.start', { tabId: target, url: input.url, filename: input.filename, requestKey }, context));
    return downloadResult(context, result);
  }));
  server.registerTool('download_status', toolDefinition(
    'Read download status',
    'Read or briefly wait for a download_file or click task in this session. starting/in_progress are pending. Only a returned artifact confirms a usable local copy. Observed external clicks report transfer status only. Waiting never starts another download.',
    z.object({ taskId: z.string().min(1), waitMs: z.number().int().min(0).max(20_000).default(0) }), true,
  ), async (input, context) => withToolResult(async () => downloadResult(context,
    record(await request('downloads.status', { taskId: input.taskId, waitMs: input.waitMs }, context)))));
  server.registerTool('cancel_download', toolDefinition(
    'Cancel download', 'Cancel only a download_file task belonging to the current session. Observed click tasks cannot be cancelled. A cancelled task is not automatically restarted.',
    z.object({ taskId: z.string().min(1) }), false,
  ), async (input, context) => withToolResult(async () => downloadResult(context,
    record(await request('downloads.cancel', { taskId: input.taskId }, context)))));

  server.registerTool('wait_for', toolDefinition(
    'Wait for page conditions',
    'Observe explicit results without repeating actions. Pass text for page text appearance, or conditions (all checked in one polling pass): text presence/absence, CSS selector presence (kind=selector, present=false for absence), completed resource timings (kind=resource, use after and timeOrigin from list_network_requests), exact uid value, visible, enabled, state (busy/expanded/checked/selected), or URL equality/includes. visible means connected with visible style and area, not unobscured or in the viewport. Missing ARIA states are unknown, not false. Uids come from take_snapshot; navigation invalidates targeted waits. Timeout includes last observations. This does not infer business success from DOM changes or network idle.',
    waitSchema,
    true,
  ), async (input, context) => withToolResult(async () => {
    const target = await pageId(context);
    const parsed = waitSchema.parse(input);
    const deadline = Date.now() + parsed.timeout;
    const result = await waitForPage(commandFor(target, context, deadline), parsed, context.mcpReq.signal, deadline);
    return { text: 'Requested page conditions observed. No action was repeated.', structured: { pageId: target, ...result } };
  }));

  server.registerTool('release_browser', toolDefinition(
    'Release browser',
    'Detach CardBush from the current session tabs after browser work is complete. Collapse only groups the user is not currently viewing.',
    z.object({}),
    false,
  ), async (_input, context) => withToolResult(async () => {
    const result = record(await request('debugger.detachScope', {}, context));
    return { text: 'Released this CardBush session\'s browser tabs.', structured: result };
  }));

  return server;
}

function scopeFromContext(context: ToolContext): BrowserScope {
  const metadata = context.mcpReq._meta ?? {};
  const id = string(metadata.cardbush_session_id).slice(0, 160);
  if (!id) {
    throw new BrowserConnectorError(
      'browser_scope_missing',
      'CardBush did not provide a browser session scope. Browser control was denied to protect personal tabs.',
    );
  }
  return {
    id,
    title: string(metadata.cardbush_session_title).slice(0, 80) || `Session ${id.slice(0, 8)}`,
  };
}

function toolDefinition<T extends z.ZodRawShape>(
  title: string,
  description: string,
  inputSchema: z.ZodObject<T>,
  readOnly: boolean,
  options: { destructive?: boolean; entryPoints?: string[] } = {},
) {
  return {
    title,
    description,
    inputSchema: inputSchema.strict(),
    annotations: {
      title,
      readOnlyHint: readOnly,
      destructiveHint: options.destructive ?? false,
      idempotentHint: readOnly,
      openWorldHint: true,
    },
    _meta: { 'cardbush/plugin_id': 'chrome', ...(options.entryPoints && { 'cardbush/entry_points': options.entryPoints }) },
  };
}

async function withToolResult(operation: () => Promise<{
  text: string;
  structured: unknown;
  image?: { data: string; mimeType: string };
}>) {
  try {
    const result = await operation();
    return {
      content: [
        { type: 'text' as const, text: result.text },
        ...(result.image ? [{ type: 'image' as const, ...result.image, annotations: { audience: ['assistant' as const] } }] : []),
      ],
      structuredContent: result.structured,
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    const normalized = error instanceof BrowserConnectorError
      ? { code: error.code, message: error.message, details: error.details }
      : { code: 'browser_connector_failed', message: errorMessage(error), details: {} };
    const state = record(normalized.details);
    const recovery = state.reusable === true && typeof state.pageId === 'number'
      ? ` Keep CardBush page ${state.pageId} (${state.phase}). Current URL: ${state.currentUrl}. Inspect or navigate this page before opening another.` : '';
    return {
      content: [{ type: 'text' as const, text: normalized.message + recovery }],
      structuredContent: { error: normalized },
      isError: true,
    };
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function string(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function integer(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string' || typeof value === 'string' && !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { BrowserConnectorError, requestBrowserConnector, ChromeConnectorError, requestChromeConnector } from './bridgeClient.js';
export { createCardbushBrowserServer as createCardbushChromeServer };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void serveStdio(() => createCardbushBrowserServer());
  console.error('browser_use MCP server running on stdio');
}
