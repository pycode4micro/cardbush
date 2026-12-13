import { createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { BrowserConnectorError } from './bridgeClient.js';
import type { PageCommand } from './pageCapture.js';
import { readElement } from './pageInspection.js';

export const pageTargetFields = {
  pageId: z.number().int().nonnegative().optional().describe('Numeric id from a browser page receipt. Omit to use the selected page.'),
  expectedUrl: z.string().min(1).optional().describe('Current URL of pageId from a browser receipt, including any redirect.'),
};

export function validatePageTarget(input: { pageId?: number; expectedUrl?: string }, ctx: z.RefinementCtx) {
  if (input.expectedUrl !== undefined && input.pageId === undefined) {
    ctx.addIssue({ code: 'custom', path: ['expectedUrl'], message: 'expectedUrl requires pageId.' });
  }
}

export const snapshotSchema = z.object({
  ...pageTargetFields,
  rootUid: z.string().regex(/^cb_\d+$/).optional(),
  query: z.string().trim().min(1).max(200).optional(),
  roles: z.array(z.string().trim().min(1).max(60)).min(1).max(10).optional()
    .describe('For prose or factual lookup, start with ["StaticText"] at the default limit. Include "link" for URLs or "heading" for section context. Omit roles for layout and controls.'),
  fullText: z.boolean().optional().describe('Requires rootUid. Use for a truncated field in a specific subtree.'),
  interactiveOnly: z.boolean().optional(),
  inspectLimit: z.number().int().min(0).max(20).optional(),
  limit: z.number().int().min(1).max(100).optional()
    .describe('Omit for normal text reads (default 60 rows, also character-bounded). Small limits can split a paragraph across pages.'),
  cursor: z.string().max(200).optional(),
}).strict().superRefine((input, ctx) => {
  validatePageTarget(input, ctx);
  if (input.cursor && (input.rootUid || input.query || input.roles || input.fullText !== undefined || input.interactiveOnly !== undefined || input.inspectLimit !== undefined)) ctx.addIssue({ code: 'custom', message: 'A cursor continues its original query. Pass cursor, optional limit and the original page target.' });
  if (input.fullText && !input.rootUid) ctx.addIssue({ code: 'custom', message: 'fullText requires rootUid to read long fields in a focused subtree.' });
});

type SnapshotInput = z.infer<typeof snapshotSchema>;
type Row = { text: string; preview: boolean };
type Capture = {
  id: string; scope: string; pageId: number; document: string; url: string; capturedAt: string; expiresAt: number;
  rows: Row[]; bytes: number; nodeCount: number; matchedNodes: number; omittedNodes: number; previewNodes: number;
  filter: { rootUid?: string; query?: string; roles?: string[]; fullText?: boolean; interactiveOnly?: boolean };
  inspection: { requestedLimit: number; checkedNodes: number; unavailableNodes: number };
};
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const string = (value: unknown) => typeof value === 'string' ? value : '';
const field = (value: unknown) => String(object(value).value ?? '');
const PAGE_CHARACTERS = 7_000;
const CAPTURE_BYTES = 512 * 1024;
const CACHE_BYTES = 2 * 1024 * 1024;
const TTL = 3 * 60_000;

/** Compact AX records live for three minutes, bounded across all sessions. No daemon or full-tree history. */
export class PageSnapshots {
  private captures = new Map<string, Capture>();
  private secret = randomBytes(32);
  private expiry?: NodeJS.Timeout;

  clear(scope: string, pageId?: unknown) {
    for (const [id, capture] of this.captures) if (capture.scope === scope && (pageId === undefined || capture.pageId === pageId)) this.captures.delete(id);
    this.scheduleExpiry();
  }

  async read(command: PageCommand, scope: string, pageId: number, input: SnapshotInput, expectedUrl?: string) {
    this.prune();
    let capture: Capture, offset = 0;
    if (input.cursor) {
      const [id, position, signature, ...extra] = input.cursor.split('.');
      const cached = this.captures.get(id);
      offset = Number(position);
      if (extra.length || !cached || !Number.isSafeInteger(offset) || offset < 0 || offset >= cached.rows.length
        || signature !== this.sign(id, position) || cached.scope !== scope || cached.pageId !== pageId) {
        throw new BrowserConnectorError('snapshot_cursor_expired', 'This snapshot cursor is invalid, expired, or belongs to another session/page. Take a fresh snapshot.');
      }
      if (cached.document !== await documentIdentity(command)) {
        this.clear(scope, pageId);
        throw new BrowserConnectorError('snapshot_document_changed', 'The page navigated since this snapshot. Take a fresh snapshot; old cursor and uids must not be reused.');
      }
      capture = cached;
    } else {
      const { identity: document, url } = await documentDetails(command);
      if (expectedUrl !== undefined && url !== expectedUrl) {
        throw new BrowserConnectorError('browser_target_changed', 'The requested page now has a different URL. List pages before reading it.', { pageId, expectedUrl, currentUrl: url });
      }
      await command('Accessibility.enable');
      const result = object(await command('Accessibility.getFullAXTree'));
      const nodes = (Array.isArray(result.nodes) ? result.nodes : []).map(object);
      if (document !== await documentIdentity(command)) throw new BrowserConnectorError('snapshot_document_changed', 'The page navigated while reading its accessibility tree. Take a fresh snapshot.');
      const query = input.query?.toLocaleLowerCase(), roles = input.roles?.map(role => role.toLowerCase());
      // fullText controls truncation only. An unfiltered subtree can still include controls.
      const readingOrder = !input.interactiveOnly && !input.inspectLimit && roles?.every(role => role === 'statictext');
      const rows: Row[] = [];
      let bytes = 0, matchedNodes = 0, omittedNodes = 0, previewNodes = 0;
      for (const node of snapshotNodes(nodes, input.rootUid, readingOrder)) {
        if (input.interactiveOnly && !interactiveCandidate(node)) continue;
        if (roles && !roles.includes(field(node.role).toLowerCase())) continue;
        const preview = snapshotRows(node);
        if (!preview.length || query && ![field(node.name), field(node.value), field(node.description), field(node.role)].some(text => text.toLocaleLowerCase().includes(query))) continue;
        matchedNodes++;
        const nodeRows = input.fullText ? fullTextRows(node) : preview;
        let omitted = false;
        for (const row of nodeRows) {
          const size = Buffer.byteLength(row.text, 'utf8');
          if (bytes + size > CAPTURE_BYTES || rows.length >= 4000) { omitted = true; break; }
          rows.push(row); bytes += size;
        }
        if (omitted) omittedNodes++;
        if (!input.fullText && preview.some(row => row.preview)) previewNodes++;
      }
      capture = { id: randomBytes(12).toString('hex'), scope, pageId, document, url, capturedAt: new Date().toISOString(), expiresAt: Date.now() + TTL,
        rows, bytes, nodeCount: nodes.length, matchedNodes, omittedNodes, previewNodes,
        filter: { ...(input.rootUid ? { rootUid: input.rootUid } : {}), ...(input.query ? { query: input.query } : {}), ...(input.roles ? { roles: input.roles } : {}), ...(input.fullText ? { fullText: true } : {}), ...(input.interactiveOnly ? { interactiveOnly: true } : {}) },
        inspection: { requestedLimit: input.inspectLimit ?? 0, checkedNodes: 0, unavailableNodes: 0 } };
      // Only inspect candidates that fit this first page, never all AX nodes.
      // Cache the observations with the capture; cursor reads never refresh them.
      let pageCost = 0;
      const inspected = new Set<string>();
      for (const row of rows.slice(0, input.limit ?? 60)) {
        pageCost += JSON.stringify(row.text).length + 2;
        if (pageCost + 900 > PAGE_CHARACTERS || capture.bytes + 900 > CAPTURE_BYTES || inspected.size >= capture.inspection.requestedLimit) break;
        const uid = /^uid=(cb_\d+)\b/.exec(row.text)?.[1];
        if (!uid || inspected.has(uid)) continue;
        inspected.add(uid);
        let observation: Record<string, unknown>;
        try {
          const facts = await readElement(command, uid);
          observation = { connected: facts.connected, hidden: facts.hidden, disabled: facts.disabled, inert: facts.inert,
            hasArea: facts.hasArea, inViewport: facts.inViewport, fullyClipped: facts.fullyClipped, pointerEvents: facts.pointerEvents,
            hitTest: 'not_checked' };
          capture.inspection.checkedNodes++;
        } catch (error) {
          if (error instanceof Error && error.name === 'AbortError') throw error;
          observation = { status: 'unavailable', hitTest: 'not_checked' }; capture.inspection.unavailableNodes++;
        }
        const extra = ` observation=${JSON.stringify(observation)}`;
        row.text = row.text.includes(' field=') ? row.text.replace(' field=', `${extra} field=`) : row.text + extra;
        capture.bytes += Buffer.byteLength(extra, 'utf8'); pageCost += JSON.stringify(extra).length;
      }
      if (document !== await documentIdentity(command)) throw new BrowserConnectorError('snapshot_document_changed', 'The page navigated while inspecting candidates. Take a fresh snapshot.');
      this.clear(scope, pageId);
      this.captures.set(capture.id, capture);
      this.prune();
    }
    const limit = input.limit ?? 60;
    const lines: string[] = [];
    let characters = 0;
    while (offset < capture.rows.length && lines.length < limit) {
      const row = capture.rows[offset];
      const cost = JSON.stringify(row.text).length + 2;
      if (characters + cost > PAGE_CHARACTERS) break;
      lines.push(row.text); characters += cost; offset++;
    }
    const hasMore = offset < capture.rows.length;
    const nextCursor = hasMore ? `${capture.id}.${offset}.${this.sign(capture.id, String(offset))}` : undefined;
    const emptyReason = lines.length ? undefined : (capture.matchedNodes ? 'capture_budget_exceeded' : Object.keys(capture.filter).length ? 'no_matches' : 'empty_accessibility_tree');
    const metadata = { pageId, url: capture.url, capturedAt: capture.capturedAt, nodeCount: capture.nodeCount, matchedNodes: capture.matchedNodes,
      returned: lines.length, hasMore, ...(nextCursor ? { nextCursor } : {}), ...(emptyReason ? { emptyReason } : {}),
      ...(capture.previewNodes ? { previewNodes: capture.previewNodes } : {}),
      ...(capture.omittedNodes ? { omittedNodes: capture.omittedNodes, captureTruncated: true } : {}), filter: capture.filter,
      inspection: capture.inspection, virtualizedTotal: 'unknown' };
    const nextInput = input.pageId === undefined ? { cursor: nextCursor } : { cursor: nextCursor, pageId, expectedUrl };
    const footer = [hasMore ? `More: take_snapshot(${JSON.stringify(nextInput)}).` : 'End of this snapshot.',
      capture.previewNodes ? 'Long fields are previews. Read a focused subtree with rootUid and fullText:true, then continue its cursor.' : '',
      capture.omittedNodes ? `${capture.omittedNodes} nodes were omitted or incomplete at the capture budget. Narrow with rootUid/query/roles; for very long text use a targeted evaluate_script read with explicit offsets.` : '',
      'Rows without observation were not inspected. Snapshot facts are historical; hit targets are checked by click. Counts cover this AX tree, not unloaded virtual items.',
    ].filter(Boolean).join(' ');
    // Keep page text in exactly one MCP field. structuredContent carries only pagination metadata.
    return { text: [lines.join('\n') || `No snapshot rows (${emptyReason}).`, footer].join('\n'), structured: metadata };
  }

  private sign(id: string, offset: string) { return createHmac('sha256', this.secret).update(`${id}.${offset}`).digest('hex').slice(0, 24); }
  private prune() {
    for (const [id, capture] of this.captures) if (capture.expiresAt <= Date.now()) this.captures.delete(id);
    let bytes = [...this.captures.values()].reduce((sum, capture) => sum + capture.bytes, 0);
    for (const [id, capture] of this.captures) {
      if (bytes <= CACHE_BYTES && this.captures.size <= 8) break;
      this.captures.delete(id); bytes -= capture.bytes;
    }
    this.scheduleExpiry();
  }
  private scheduleExpiry() {
    clearTimeout(this.expiry);
    if (!this.captures.size) { this.expiry = undefined; return; }
    const next = Math.min(...[...this.captures.values()].map(capture => capture.expiresAt));
    this.expiry = setTimeout(() => this.prune(), Math.max(1, next - Date.now()));
    this.expiry.unref();
  }
}

async function documentDetails(command: PageCommand) {
  const result = object(await command('Page.getFrameTree'));
  const frame = object(object(result.frameTree).frame);
  if (!frame.id || !frame.loaderId) throw new BrowserConnectorError('snapshot_document_unavailable', 'The page document is not ready. Wait for it to load before taking a snapshot.');
  const url = string(frame.url) + string(frame.urlFragment);
  return { identity: JSON.stringify([frame.id, frame.loaderId, url]), url };
}

async function documentIdentity(command: PageCommand) {
  return (await documentDetails(command)).identity;
}

// CDP can list siblings before descendants, separating inline links and code
// from their surrounding sentence. Follow AX child order before paging prose.
function snapshotNodes(nodes: Record<string, unknown>[], uid?: string, readingOrder = false) {
  if (!uid && !readingOrder) return nodes;
  const root = uid && nodes.find(node => Number(node.backendDOMNodeId) === Number(uid.slice(3)));
  if (uid && !root) throw new BrowserConnectorError('snapshot_root_missing', `${uid} is not present in the accessibility tree. Take a fresh snapshot.`);
  const byId = new Map(nodes.map(node => [string(node.nodeId), node]));
  const visited = new Set<Record<string, unknown>>();
  // Retain disconnected nodes in full captures, never outside a focused subtree.
  for (const start of root ? [root] : nodes) {
    if (visited.has(start)) continue;
    const stack = [start];
    while (stack.length) {
      const node = stack.pop()!;
      if (visited.has(node)) continue;
      visited.add(node);
      const children = node.childIds;
      if (!Array.isArray(children)) continue;
      for (let i = children.length - 1; i >= 0; i--) {
        const child = byId.get(string(children[i]));
        if (child) stack.push(child);
      }
    }
  }
  return readingOrder ? visited : nodes.filter(node => visited.has(node));
}

const interactiveRoles = new Set(['button','link','textbox','searchbox','combobox','checkbox','radio','switch','slider','spinbutton','tab','treeitem','menuitem','menuitemcheckbox','menuitemradio','option','listbox','scrollbar']);
function interactiveCandidate(node: Record<string, unknown>) {
  const role = field(node.role).toLowerCase();
  if (['rootwebarea','webarea','statictext','inlinetextbox'].includes(role)) return false;
  return interactiveRoles.has(role) || (Array.isArray(node.properties) ? node.properties : []).some(value => {
    const property = object(value), state = object(property.value).value;
    return ['focusable','haspopup'].includes(string(property.name).toLowerCase()) && state !== false && state !== 'false' && state !== undefined;
  });
}
function stateFields(node: Record<string, unknown>) {
  const parts: string[] = []; let size = 0;
  for (const raw of Array.isArray(node.properties) ? node.properties : []) {
    const property = object(raw), name = string(property.name).toLowerCase(), value = object(property.value);
    if (!/^[a-z][a-z0-9_-]{0,39}$/i.test(name)) continue;
    let part: string | undefined;
    if (Array.isArray(value.relatedNodes)) {
      const ids = value.relatedNodes.map(item => Number(object(item).backendDOMNodeId)).filter(id => Number.isSafeInteger(id) && id > 0);
      if (ids.length) part = `${name}:[${ids.slice(0,4).map(id => `cb_${id}`).join(',')}${ids.length > 4 ? ',…' : ''}]`;
    } else if (value.value === true) part = name;
    else if (typeof value.value === 'boolean' || typeof value.value === 'number' || typeof value.value === 'string') {
      const original = value.value;
      part = `${name}:${JSON.stringify(typeof original === 'string' ? original.slice(0,100) : original)}${typeof original === 'string' && original.length > 100 ? '…' : ''}`;
    }
    if (!part) continue;
    if (size + JSON.stringify(part).length > 900) { parts.push('states_truncated'); break; }
    parts.push(part); size += JSON.stringify(part).length;
  }
  return parts;
}

function snapshotRows(node: Record<string, unknown>): Row[] {
  if (node.ignored === true) return [];
  const role = field(node.role) || 'generic';
  if (role === 'InlineTextBox') return []; // Duplicates its StaticText parent.
  const name = field(node.name), description = field(node.description), value = field(node.value);
  const states = stateFields(node);
  if ((role === 'generic' || role === 'none') && !name && !value && !description && !states.length) return [];
  const backendId = Number(node.backendDOMNodeId), uid = Number.isSafeInteger(backendId) && backendId > 0 ? `cb_${backendId}` : undefined;
  const header = [uid ? `uid=${uid}` : '', `role=${role.slice(0, 80)}`, states.length ? `state=${states.join(',')}` : ''].filter(Boolean).join(' ');
  const fields = Object.entries({ name, value, description: description === name ? '' : description }).filter(([, text]) => text);
  let preview = false;
  const parts = fields.map(([key, text]) => {
    const chunk = boundedChunk(text, 0, 500);
    if (chunk.length < text.length) preview = true;
    return `${key}=${JSON.stringify(chunk)}${chunk.length < text.length ? ` [preview; ${text.length} chars]` : ''}`;
  });
  return [{ text: [header, ...parts].join(' '), preview }];
}

function* fullTextRows(node: Record<string, unknown>): Generator<Row> {
  const uid = Number(node.backendDOMNodeId), role = field(node.role).slice(0, 80);
  const states = stateFields(node);
  const header = `${Number.isSafeInteger(uid) && uid > 0 ? `uid=cb_${uid} ` : ''}role=${role}${states.length ? ` state=${states.join(',')}` : ''}`;
  let emitted = false;
  // Generate lazily so a giant field does not allocate all chunks before the
  // capture budget can stop it. Offsets preserve the original AX field exactly.
  for (const key of ['name', 'value', 'description']) {
    const text = field(node[key]);
    if (key === 'description' && text === field(node.name)) continue;
    for (let offset = 0; offset < text.length;) {
      const chunk = boundedChunk(text, offset, 3100, 3200);
      yield { text: `${header} field=${key} offset=${offset} totalChars=${text.length} text=${JSON.stringify(chunk)}`, preview: false };
      emitted = true;
      offset += chunk.length;
    }
  }
  if (!emitted) yield { text: header, preview: false };
}

function boundedChunk(text: string, offset: number, size: number, escapedLimit = 1400) {
  // Count escaped text too: control characters must not create an oversized row
  // that can neither fit in a page nor advance its cursor.
  let chunk = text.slice(offset, offset + size);
  while (JSON.stringify(chunk).length > escapedLimit) chunk = chunk.slice(0, Math.floor(chunk.length * 0.8));
  if (/[\uD800-\uDBFF]$/.test(chunk) && offset + chunk.length < text.length) chunk = chunk.slice(0, -1);
  return chunk;
}
