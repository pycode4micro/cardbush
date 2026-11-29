import { toMarkdown } from 'mdast-util-to-markdown';
import type { PhrasingContent, Table } from 'mdast';
import { draftTables, inlineContents, serializeTable } from './clipboardTable';

const tableSources = new WeakMap<HTMLTableElement, { source: string; table: Table; cells: string[] }>();
const tableSelector = 'table[data-composer-table-source]';

export function editableTable(node: Node | null): HTMLTableElement | undefined {
  return node instanceof HTMLTableElement && node.matches(tableSelector) ? node : undefined;
}

export function renderEditableTables(source: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  let start = 0;
  for (const table of draftTables(source)) {
    const from = table.position!.start.offset!;
    const to = table.position!.end.offset!;
    fragment.append(source.slice(start, from), renderEditableTable(table, source.slice(from, to)));
    start = to;
  }
  fragment.append(source.slice(start));
  return fragment;
}

export function renderEditableTable(table: Table, source: string) {
  const element = document.createElement('table');
  element.dataset.composerTableSource = source;
  const header = element.createTHead();
  const body = element.createTBody();
  const cells: string[] = [];
  for (const [index, row] of table.children.entries()) {
    const tr = (index === 0 ? header : body).insertRow();
    for (const [column, cell] of row.children.entries()) {
      const td = document.createElement(index === 0 ? 'th' : 'td');
      const align = table.align?.[column];
      if (align) td.dataset.align = align;
      if (index === 0) td.scope = 'col';
      cell.children.forEach(child => appendInline(td, child));
      cells.push(td.innerHTML);
      tr.append(td);
    }
  }
  tableSources.set(element, { source, table, cells });
  return element;
}

function appendInline(parent: HTMLElement, node: PhrasingContent) {
  switch (node.type) {
    case 'text': parent.append(node.value); return;
    case 'html':
      if (/^<br\s*\/?>$/i.test(node.value)) appendBreak(parent);
      else parent.append(node.value);
      return;
    case 'break': appendBreak(parent); return;
    case 'image':
    case 'imageReference': parent.append(node.alt ?? ''); return;
    case 'inlineCode': {
      const code = document.createElement('code');
      code.textContent = node.value;
      parent.append(code);
      return;
    }
    case 'strong':
    case 'emphasis':
    case 'delete':
    case 'link':
    case 'linkReference': {
      const element = document.createElement(node.type === 'strong' ? 'strong' : node.type === 'emphasis' ? 'em' :
        node.type === 'delete' ? 's' : node.type === 'link' && /^https?:\/\//i.test(node.url) ? 'a' : 'span');
      if (element instanceof HTMLAnchorElement && node.type === 'link') {
        element.href = node.url;
        if (node.title) element.title = node.title;
      }
      node.children.forEach(child => appendInline(element, child));
      parent.append(element);
    }
  }
}

function appendBreak(parent: HTMLElement) {
  const br = document.createElement('br');
  br.dataset.composerAuthoredBreak = '';
  parent.append(br);
}

function cellContents(cell: HTMLTableCellElement | DocumentFragment) {
  const nodes = Array.from(cell.childNodes);
  // Chromium inserts a filler break when the final character in a cell is removed.
  if (nodes.length === 1 && nodes[0] instanceof HTMLBRElement && !nodes[0].hasAttribute('data-composer-authored-break')) return [];
  return nodes.flatMap(node => inlineContents(node, true, true));
}

function writeCell(cell: HTMLTableCellElement | DocumentFragment) {
  return toMarkdown({ type: 'paragraph', children: cellContents(cell) }).trimEnd().replace(/\\*\|/g, match =>
    match.length % 2 ? '\\' + match : match);
}

type CellRange = { cell: HTMLTableCellElement; start: number; end: number };

function cellsIn(table: HTMLTableElement) {
  return Array.from(table.rows).flatMap(row => Array.from(row.cells));
}

function tableSource(element: HTMLTableElement): { source: string; cells: CellRange[] } {
  const original = element.dataset.composerTableSource ?? '';
  const table = cellsIn(element);
  let metadata = tableSources.get(element);
  if (!metadata) {
    const parsed = draftTables(original)[0];
    if (parsed) {
      metadata = tableSources.get(renderEditableTable(parsed, original))!;
      tableSources.set(element, metadata);
    }
  }
  const originalCells = metadata?.table.children.flatMap(row => row.children);
  if (!metadata || originalCells?.length !== table.length ||
    Array.from(element.rows).some((row, index) => row.cells.length !== metadata!.table.children[index]?.children.length)) {
    const rows = Array.from(element.rows, row => Array.from(row.cells, cell => ({ type: 'tableCell' as const, children: cellContents(cell) })));
    const source = rows[0]?.length ? serializeTable(rows, metadata?.table.align) : '';
    return { source, cells: [] };
  }
  const base = metadata.table.position!.start.offset!;
  const cells: CellRange[] = [];
  let source = '';
  let cursor = 0;
  for (const [index, cell] of table.entries()) {
    const old = originalCells[index];
    const cellStart = old.position!.start.offset! - base;
    const cellEnd = old.position!.end.offset! - base;
    // An empty cell has no child offset. Its position may include either
    // delimiter, so put new text after the opening pipe, before padding.
    const afterPipe = cellStart + (original[cellStart] === '|' ? 1 : 0);
    const emptyStart = afterPipe < cellEnd && original[afterPipe] === ' ' ? afterPipe + 1 : afterPipe;
    const start = (old.children[0]?.position?.start.offset ?? emptyStart + base) - base;
    const end = (old.children.at(-1)?.position?.end.offset ?? start + base) - base;
    const updated = cell.innerHTML === metadata.cells[index] ? original.slice(start, end) : writeCell(cell);
    source += original.slice(cursor, start);
    cells.push({ cell, start: source.length, end: source.length + updated.length });
    source += updated;
    cursor = end;
  }
  return { source: source + original.slice(cursor), cells };
}

export function readEditableTable(table: HTMLTableElement): string {
  return tableSource(table).source;
}

export function editableTableOffset(table: HTMLTableElement, node: Node, offset: number): number {
  const { source, cells } = tableSource(table);
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  for (const cellRange of cells) {
    const { cell, start } = cellRange;
    if (!cell.contains(node)) {
      if (range.comparePoint(cell, 0) > 0) return start;
      continue;
    }
    return cellOffset(cellRange, node, offset);
  }
  return source.length;
}

function cellOffset({ cell, start, end }: CellRange, node: Node, offset: number): number {
  const prefix = document.createRange();
  prefix.selectNodeContents(cell);
  prefix.setEnd(node, offset);
  return Math.min(start + writeCell(prefix.cloneContents()).length, end);
}

export function locateEditableTableOffset(table: HTMLTableElement, offset: number): [Node, number] {
  const { cells } = tableSource(table);
  for (const cellRange of cells) {
    const { cell, start, end } = cellRange;
    if (offset > end) continue;
    if (offset <= start) return [cell, 0];
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const length = node.textContent?.length ?? 0;
      if (cellOffset(cellRange, node, length) < offset) continue;
      let low = 0;
      let high = length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (cellOffset(cellRange, node, middle) < offset) low = middle + 1;
        else high = middle;
      }
      return [node, low];
    }
    return [cell, cell.childNodes.length];
  }
  return [table.parentNode!, Array.from(table.parentNode!.childNodes).indexOf(table) + 1];
}
