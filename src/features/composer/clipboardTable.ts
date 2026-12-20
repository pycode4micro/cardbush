import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmTableFromMarkdown, gfmTableToMarkdown } from 'mdast-util-gfm-table';
import { gfmTable } from 'micromark-extension-gfm-table';
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough';
import { gfmStrikethroughFromMarkdown, gfmStrikethroughToMarkdown } from 'mdast-util-gfm-strikethrough';
import { toMarkdown } from 'mdast-util-to-markdown';
import type { Root, RootContent, Table, PhrasingContent, TableCell } from 'mdast';
import { pastedTextCharacterThreshold } from './pastedText';
import { markdownGfmOptions } from '../mdPresentation/markdownGfmOptions';

const parseOptions = { extensions: [gfmTable(), gfmStrikethrough(markdownGfmOptions)], mdastExtensions: [gfmTableFromMarkdown(), gfmStrikethroughFromMarkdown()] };
const writeOptions = { extensions: [gfmTableToMarkdown({ tablePipeAlign: false }), gfmStrikethroughToMarkdown()] };
const maxSource = 128_000;

function draftBlocks(source: string): RootContent[] {
  if (source.length > maxSource || !source.includes('|') || !/^[ \t]*[|:]?[ \t]*:?-+[ \t]*[:|]/m.test(source)) return [];
  try { return fromMarkdown(source, parseOptions).children; }
  catch { return []; }
}

const isTable = (node: RootContent): node is Table => node.type === 'table';
export function draftTables(source: string) {
  return draftBlocks(source).filter(isTable);
}

// Some clipboard exporters have already serialized empty paragraphs as space
// references. Only discard paragraphs that Markdown parses as pure spacing next
// to a table. Escaped examples, code and the table's own source stay literal.
function withoutClipboardSpacers(source: string, blocks: RootContent[]) {
  if (!source.includes('&')) return source;
  const spacer = (node?: RootContent) => node?.type === 'paragraph' && node.children.every(
    child => child.type === 'text' && /^[ \t\r\n]*$/.test(child.value));
  const parts: string[] = [];
  const newline = source.match(/\r\n?|\n/)?.[0] ?? '\n';
  let cursor = 0;
  for (let i = 0; i < blocks.length; i++) {
    if (!spacer(blocks[i])) continue;
    const previous = blocks[i - 1];
    while (spacer(blocks[i + 1])) i++;
    const next = blocks[i + 1];
    if (previous?.type !== 'table' && next?.type !== 'table') continue;
    parts.push(source.slice(cursor, previous?.position?.end.offset ?? 0));
    if (previous && next) parts.push(newline, newline);
    // Keep indentation on the following block, including indented code.
    const start = next?.position?.start;
    cursor = start ? start.offset! - (start.column - 1) : source.length;
  }
  return parts.length ? parts.join('') + source.slice(cursor) : source;
}

// Only remove export padding when it would otherwise turn a small table into a file.
// Take cell content from the source so URLs, escaping and inline code round-trip.
function withoutTablePadding(source: string, tables: Table[]) {
  const parts: string[] = [];
  let cursor = 0;
  for (const table of tables) {
    const rows = table.children.map(row => '| ' + row.children.map(cell => {
      if (!cell.children.length) return '';
      return source.slice(cell.children[0].position!.start.offset, cell.children.at(-1)!.position!.end.offset);
    }).join(' | ') + ' |');
    const delimiter = table.children[0].children.map((_, i) => {
      const alignment = table.align?.[i];
      return (alignment === 'left' || alignment === 'center' ? ':' : '') + '---' +
        (alignment === 'right' || alignment === 'center' ? ':' : '');
    });
    rows.splice(1, 0, '| ' + delimiter.join(' | ') + ' |');
    parts.push(source.slice(cursor, table.position!.start.offset), rows.join('\n'));
    cursor = table.position!.end.offset!;
  }
  return parts.join('') + source.slice(cursor);
}

export function serializeTable(rows: TableCell[][], align?: Table['align']) {
  const width = rows[0].length;
  return toMarkdown({ type: 'table', align, children: rows.map(cells => {
    const children = cells.slice();
    while (children.length < width) children.push({type: 'tableCell', children: []});
    return { type: 'tableRow', children };
  }) }, writeOptions).trimEnd();
}

const text = (value: string): PhrasingContent => ({ type: 'text', value });
const lineBreak = (): PhrasingContent => ({ type: 'html', value: '<br>' });

export function inlineContents(node: Node, inCell: boolean, editing = false): PhrasingContent[] {
  if (node.nodeType === Node.TEXT_NODE) {
    const value = node.textContent ?? '';
    return editing
      ? value.replace(/\u00a0/g, ' ').split(/\r?\n/).flatMap((line, index) => index ? [lineBreak(), text(line)] : [text(line)])
      : [text(value.replace(/[\r\n\t ]+/g, ' '))];
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return [];
  const el = node as Element;
  if (['STYLE','SCRIPT','TEMPLATE','NOSCRIPT'].includes(el.tagName)) return [];
  const br: PhrasingContent = inCell ? lineBreak() : {type: 'break'};
  if (el.tagName === 'BR') return [br];
  if (el.tagName === 'IMG') return [text(el.getAttribute('alt') ?? '')];
  if (el.tagName === 'CODE') return [{ type: 'inlineCode', value: el.textContent ?? '' }];
  const children = [...el.childNodes].flatMap(child => inlineContents(child, inCell, editing));
  if (el.tagName === 'A') {
    const url = el.getAttribute('href')?.trim();
    if (url && /^https?:\/\//i.test(url)) return [{ type: 'link', url, title: el.getAttribute('title'), children }];
  }
  if (el.tagName === 'B' || el.tagName === 'STRONG') return [{ type: 'strong', children }];
  if (el.tagName === 'I' || el.tagName === 'EM') return [{ type: 'emphasis', children }];
  if (el.tagName === 'S' || el.tagName === 'DEL') return [{ type: 'delete', children }];
  if ((el.tagName === 'DIV' || el.tagName === 'P') && el.nextElementSibling) children.push(br);
  return children;
}

function tableFromElement(table: HTMLTableElement) {
  if (!table.rows.length) return;
  const rows = [...table.rows].map(row => [...row.cells]);
  if (!rows[0].length || rows.some(row => row.length > rows[0].length || row.some(cell => cell.colSpan !== 1 || cell.rowSpan !== 1))) return;
  const align = rows[0].map(cell => {
    const value = cell.style.textAlign || cell.getAttribute('align');
    return value === 'center' || value === 'right' || value === 'left' ? value : null;
  });
  return serializeTable(rows.map(row => row.map(cell => ({
    type: 'tableCell', children: [...cell.childNodes].flatMap(child => inlineContents(child, true)),
  }))), align);
}

function htmlTable(html: string) {
  if (html.length > 2_000_000 || !/<table[\s>]/i.test(html)) return;
  // Template contents stay detached and inert, including external images and scripts.
  const template = document.createElement('template');
  template.innerHTML = html;
  const fragment = template.content;
  fragment.querySelectorAll('style,script,link,meta,title').forEach(node => node.remove());
  const tables = fragment.querySelectorAll('table');
  if (!tables.length || fragment.querySelector('table table')) return;
  const blocks: string[] = [];
  const range = document.createRange();
  range.selectNodeContents(fragment);
  const appendProse = () => {
    const markdown = clipboardParagraph([...range.cloneContents().childNodes].flatMap(child => inlineContents(child, false)));
    if (markdown) blocks.push(markdown);
  };
  for (const table of tables) {
    const markdown = tableFromElement(table);
    if (!markdown) return;
    range.setEndBefore(table);
    appendProse();
    if (table.caption) blocks.push(clipboardParagraph(inlineContents(table.caption, false)));
    blocks.push(markdown);
    range.setStartAfter(table);
  }
  range.setEnd(fragment, fragment.childNodes.length);
  appendProse();
  return blocks.filter(Boolean).join('\n\n');
}

function clipboardParagraph(children: PhrasingContent[]) {
  // Trim layout whitespace before serialization, while it is still whitespace.
  // Afterwards trim() cannot distinguish an encoded space from authored prose.
  trimParagraphEdge(children, true);
  trimParagraphEdge(children, false);
  return children.length ? toMarkdown({type: 'paragraph', children}).trimEnd() : '';
}

function trimParagraphEdge(children: PhrasingContent[], leading: boolean) {
  let count = 0;
  for (; count < children.length; count++) {
    const node = children[leading ? count : children.length - 1 - count];
    if (node.type === 'text') {
      node.value = leading ? node.value.trimStart() : node.value.trimEnd();
      if (node.value) break;
    } else if (node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete') {
      trimParagraphEdge(node.children, leading);
      if (node.children.length) break;
    } else if (node.type !== 'break') break;
  }
  children.splice(leading ? 0 : children.length - count, count);
}

/** Clipboard TSV uses quoted fields for line breaks and doubled quotes within a field. */
function tabSeparatedTable(source: string, explicit: boolean) {
  if (!source.includes('\t') || !/[\r\n]/.test(source) || source.length > maxSource) return;
  const rows: string[][] = [];
  let row: string[] = [], field = '', quoted = false, closed = false;
  const finishField = () => { row.push(field); field = ''; closed = false; };
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (char !== '"') field += char;
      else if (source[i + 1] === '"') { field += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (char === '\t') finishField();
    else if (char === '\r' || char === '\n') {
      finishField(); rows.push(row); row = [];
      if (char === '\r' && source[i + 1] === '\n') i++;
    } else if (closed) return;
    else if (char === '"' && !field) quoted = true;
    else field += char;
  }
  if (quoted) return;
  if (field || closed || row.length) { finishField(); rows.push(row); }
  if (rows.length < 2 || rows[0].length < 2 || rows.some(row => row.length > rows[0].length)) return;
  if (!explicit && (rows[0].some(cell => !cell.trim()) || rows.some(row => row.length < 2))) return;
  return serializeTable(rows.map(row => row.map(value => ({
    type: 'tableCell', children: value.split(/\r\n?|\n/).flatMap((line, i) => i ? [lineBreak(), text(line)] : [text(line)]),
  }))));
}

export function separatePastedTable(table: string, draft: string, start: number, end: number) {
  const before = draft.slice(0, start), after = draft.slice(end);
  const leading = !before.trimEnd() || /\n[ \t]*\n[ \t]*$/.test(before) ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const trailing = !after.trimStart() || /^[ \t]*\n[ \t]*\n/.test(after) ? '' : after.startsWith('\n') ? '\n' : '\n\n';
  return leading + table + trailing;
}

/** In code, the clipboard's literal source belongs to the example being edited. */
export function pastingIntoCode(draft: string, start: number, end: number) {
  if (!draft || draft.length > maxSource) return false;
  if (!draft.includes('`') && !draft.includes('~~~') && !/^(?: {4}|\t)/m.test(draft)) return false;
  const probe = draft.slice(0, start) + 'x' + draft.slice(end);
  function contains(node: Root | RootContent): boolean {
    const pos = node.position;
    if (pos && (start < pos.start.offset! || start >= pos.end.offset!)) return false;
    if (node.type === 'inlineCode' || node.type === 'code') return true;
    return 'children' in node && node.children.some(contains);
  }
  try { return contains(fromMarkdown(probe)); }
  catch { return true; }
}

export function clipboardTableSource(clipboard: DataTransfer): string | undefined {
  const markdown = clipboard.getData('text/markdown');
  const plain = clipboard.getData('text/plain');
  for (const source of markdown && markdown !== plain ? [markdown, plain] : [plain]) {
    const blocks = draftBlocks(source);
    const tables = blocks.filter(isTable);
    if (tables.length) {
      const cleaned = withoutClipboardSpacers(source, blocks);
      if (cleaned.length <= pastedTextCharacterThreshold) return cleaned;
      const compact = withoutTablePadding(cleaned, cleaned === source ? tables : draftTables(cleaned));
      return compact.length <= pastedTextCharacterThreshold ? compact : cleaned;
    }
  }
  try {
    const html = htmlTable(clipboard.getData('text/html'));
    if (html) return html;
    const tsv = clipboard.getData('text/tab-separated-values');
    return tabSeparatedTable(tsv || plain, Boolean(tsv));
  } catch {
    // An unsupported clipboard structure can still be pasted as ordinary text.
    return undefined;
  }
}
