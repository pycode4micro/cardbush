// SPDX-License-Identifier: Apache-2.0
import { extname, posix } from 'node:path';
import { assertFormat, absolute, elements, fileBytes, fingerprint, officePackage, part, readRevision } from './files.mjs';
import { pdfReader } from './sdk.mjs';
import { validatePresentation } from './pptxValidation.mjs';

const clip = (value, limit = 1000) => String(value ?? '').slice(0, limit);
const text = node => elements(node, 't').map(item => item.textContent).join('');
const textItem = (value, limit) => ({ text: clip(value, limit), textTruncated: String(value ?? '').length > limit });
const columnIndex = address => [...address.replace(/\d/g, '')].reduce((value, char) => value * 26 + char.charCodeAt(0) - 64, 0);
export async function inspectDocument(kind, request) {
  const path = absolute(request.path); assertFormat(kind, path);
  const { bytes, sha256 } = await readRevision(path, request.expected_sha256);
  const offset = request.offset ?? 0, limit = request.limit ?? 20;
  let result;
  if (kind === 'pdf') {
    const reader = await pdfReader(bytes);
    try {
      const pages = [];
      for (let index = offset; index < Math.min(reader.document.numPages, offset + Math.min(limit, 5)); index++) {
        const page = await reader.document.getPage(index + 1), content = await page.getTextContent();
        const raw = content.items.map(item => item.str ?? '').join(' ');
        pages.push({ page: index + 1, text: clip(raw, 8000), textTruncated: raw.length > 8000 });
        page.cleanup();
      }
      result = { pageCount: reader.document.numPages, pages, nextOffset: offset + pages.length < reader.document.numPages ? offset + pages.length : null,
        note: 'Text extraction does not perform OCR. Render scanned pages to inspect them.' };
    } finally { await reader.close(); }
  } else if (kind === 'docx' && extname(path).toLowerCase() === '.doc') {
    const { default: WordExtractor } = await import('word-extractor');
    const doc = await new WordExtractor().extract(bytes), paragraphs = doc.getBody().split(/\r?\n/);
    result = { legacyFormat: true, paragraphCount: paragraphs.length, paragraphs: paragraphs.slice(offset, offset + limit).map((value, index) => ({ index: offset + index, ...textItem(value, 2000) })),
      nextOffset: offset + limit < paragraphs.length ? offset + limit : null, note: 'Read-only legacy DOC extraction. Convert explicitly to DOCX before editing.' };
  } else {
    const zip = await officePackage(bytes);
    if (kind === 'xlsx') result = await inspectWorkbook(zip, request, offset, limit);
    if (kind === 'docx') {
      const body = await part(zip, 'word/document.xml'), paragraphs = elements(body, 'p');
      result = { paragraphCount: paragraphs.length, tableCount: elements(body, 'tbl').length, reviewMarkers: wordReviewMarkers(zip, body),
        paragraphs: paragraphs.slice(offset, offset + limit).map((p, index) => ({ index: offset + index, ...textItem(text(p), 2000) })),
        nextOffset: offset + limit < paragraphs.length ? offset + limit : null };
    }
    if (kind === 'pptx') {
      const document = await part(zip, 'ppt/presentation.xml');
      const rels = elements(await part(zip, 'ppt/_rels/presentation.xml.rels'), 'Relationship');
      const slides = elements(document, 'sldId');
      const pages = [];
      for (const [index, slide] of slides.slice(offset, offset + Math.min(limit, 5)).entries()) {
        const rel = rels.find(r => r.getAttribute('Id') === slide.getAttribute('r:id'));
        if (!rel || rel.getAttribute('TargetMode') === 'External') throw new Error('Invalid slide reference.');
        const target = rel.getAttribute('Target');
        const member = target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join('ppt', target));
        if (!member.startsWith('ppt/slides/')) throw new Error('Slide reference escapes its package.');
        const page = await part(zip, member), paragraphs = elements(page, 'p');
        pages.push({ page: offset + index + 1, part: member, paragraphs: paragraphs.slice(0, 30).map((p, index) => ({ index, ...textItem(text(p), 256) })),
          paragraphsTruncated: paragraphs.length > 30, imageCount: elements(page, 'pic').length, chartCount: elements(page, 'chart').length });
      }
      result = { pageCount: slides.length, pages, nextOffset: offset + pages.length < slides.length ? offset + pages.length : null };
    }
  }
  if (await fingerprint(path) !== sha256) throw new Error('Document changed during inspection; discard this result and retry.');
  const key = result.pages ? 'pages' : result.rows ? 'rows' : 'paragraphs';
  while (result[key]?.length > 1 && JSON.stringify(result).length > 12000) {
    result[key].pop(); result.nextOffset = offset + result[key].length;
  }
  // A wide row can exceed the budget even when only one row is returned.
  // Keep a column cursor instead of letting the host truncate the result JSON.
  const row = result.rows?.[0];
  while (row?.cells.length > 1 && JSON.stringify(result).length > 12000) {
    row.nextColumn = columnIndex(row.cells.pop().address);
  }
  return { path, format: kind, sha256, ...result };
}

// Counts are scoped to the main document part. They do not assert that revisions or signatures survived an edit.
function wordReviewMarkers(zip, document) {
  return {
    insertions: elements(document, 'ins').length, deletions: elements(document, 'del').length,
    movesFrom: elements(document, 'moveFrom').length, movesTo: elements(document, 'moveTo').length,
    commentReferences: elements(document, 'commentReference').length,
    hasSignatureParts: Object.keys(zip.files).some(name => name.startsWith('_xmlsignatures/')),
  };
}

const hasCache = (type, value) => value !== undefined && (value !== '' || type === 'str');

async function sheetMembers(zip) {
  const rels = elements(await part(zip, 'xl/_rels/workbook.xml.rels'), 'Relationship');
  const members = new Map();
  for (const rel of rels) {
    if (rel.getAttribute('TargetMode') === 'External') continue;
    const target = rel.getAttribute('Target');
    const member = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('xl', target));
    if (member.startsWith('xl/worksheets/')) members.set(rel.getAttribute('Id'), member);
  }
  return members;
}

async function inspectWorkbook(zip, request, offset, limit) {
  const book = await part(zip, 'xl/workbook.xml');
  const sheets = elements(book, 'sheet');
  const chosen = request.sheet ? sheets.find(sheet => sheet.getAttribute('name') === request.sheet) : sheets[0];
  if (!chosen) throw new Error('Worksheet not found.');
  const member = (await sheetMembers(zip)).get(chosen.getAttribute('r:id'));
  if (!member) throw new Error('Invalid worksheet reference.');
  const shared = zip.file('xl/sharedStrings.xml') ? elements(await part(zip, 'xl/sharedStrings.xml'), 'si') : [];
  const rows = elements(await part(zip, member), 'row');
  const items = rows.slice(offset, offset + limit).map(row => {
    const cells = elements(row, 'c');
    const column = cell => columnIndex(cell.getAttribute('r'));
    const start = request.start_column ?? 1, selected = cells.filter(cell => column(cell) >= start && column(cell) < start + 40);
    return { row: row.getAttribute('r'), cells: selected.map(cell => {
      const type = cell.getAttribute('t'), value = elements(cell, 'v')[0]?.textContent;
      const formula = elements(cell, 'f')[0]?.textContent;
      const raw = type === 's' ? text(shared[Number(value)] ?? cell) : type === 'inlineStr' ? text(cell) : value;
      return { address: cell.getAttribute('r'), type: type || 'number', value: clip(raw, 200), valueTruncated: String(raw ?? '').length > 200,
        ...(formula !== undefined ? { formula: clip(formula, 200), formulaTruncated: formula.length > 200, cachedValuePresent: hasCache(type, value) } : {}) };
    }), nextColumn: cells.some(cell => column(cell) >= start + 40) ? start + 40 : null };
  });
  return { sheetCount: sheets.length, sheets: sheets.slice(0, 200).map(sheet => sheet.getAttribute('name')), sheetsTruncated: sheets.length > 200, sheet: chosen.getAttribute('name'),
    populatedRows: rows.length, rows: items, nextOffset: offset + limit < rows.length ? offset + limit : null,
    note: 'offset counts populated rows. Values retain their serialized precision; cached formula values may be stale. Inspect is read-only and never recalculates.' };
}

export async function validateDocument(kind, path) {
  assertFormat(kind, path);
  const bytes = await fileBytes(path);
  if (kind === 'pdf') {
    const reader = await pdfReader(bytes);
    try { return { structure: 'readable', pages: reader.document.numPages, visual: 'not_checked' }; }
    finally { await reader.close(); }
  }
  return validateOfficePackage(kind, await officePackage(bytes));
}

async function validateOfficePackage(kind, zip) {
  const name = { xlsx: 'xl/workbook.xml', pptx: 'ppt/presentation.xml', docx: 'word/document.xml' }[kind];
  const document = await part(zip, name);
  if (document.documentElement.localName !== { xlsx: 'workbook', pptx: 'presentation', docx: 'document' }[kind]) throw new Error('Invalid Office document root.');
  const result = { structure: 'package_checked', visual: 'not_checked' };
  if (kind === 'pptx') result.presentation = await validatePresentation(zip);
  if (kind === 'docx') result.reviewMarkers = wordReviewMarkers(zip, document);
  if (kind === 'xlsx') Object.assign(result, await validateWorkbook(zip, document));
  return result;
}

async function validateWorkbook(zip, book) {
  const members = await sheetMembers(zip);
  const names = new Map(elements(book, 'sheet').map(sheet => [members.get(sheet.getAttribute('r:id')), sheet.getAttribute('name')]));
  let formulas = 0, missingCaches = 0, errorCount = 0;
  const missingCacheCells = [], errorCells = [];
  // Limit each category independently so a long run of empty caches cannot hide an error.
  for (const member of Object.keys(zip.files).filter(name => /^xl\/worksheets\/[^/]+\.xml$/.test(name))) {
    const sheet = clip(names.get(member) ?? member, 80);
    for (const cell of elements(await part(zip, member), 'c')) {
      const type = cell.getAttribute('t');
      const formula = elements(cell, 'f')[0];
      if (!formula && type !== 'e') continue;
      const value = elements(cell, 'v')[0]?.textContent;
      if (formula) {
        formulas++;
        if (!hasCache(type, value)) {
          missingCaches++;
          if (missingCacheCells.length < 5) missingCacheCells.push({ sheet, address: clip(cell.getAttribute('r'), 16) });
        }
      }
      if (type === 'e') {
        errorCount++;
        if (errorCells.length < 5) errorCells.push({ sheet, address: clip(cell.getAttribute('r'), 16), error: clip(value, 40) });
      }
    }
  }
  return { formulas, missingCaches, errorCount, missingCacheCells, errorCells,
    issuesTruncated: missingCaches > missingCacheCells.length || errorCount > errorCells.length,
    calculation: formulas ? 'not_verified' : 'not_needed' };
}

export async function validateRecalculation(path, before) {
  assertFormat('xlsx', path);
  const zip = await officePackage(await fileBytes(path));
  const validation = await validateOfficePackage('xlsx', zip);
  if (validation.errorCount || validation.missingCaches) {
    throw Object.assign(new Error('Recalculation left error cells or missing cached values. Output was not published.'),
      { code: 'document_recalculation_failed', validation });
  }
  const after = await workbookStructure(zip, true);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Recalculation changed worksheet order/names or formula locations; output was not published.');
  return { ...validation, calculation: 'recalculated', businessLogic: 'not_checked' };
}

// Conversion must not silently replace formulas with values or drop worksheets.
export async function workbookStructure(zip, rejectExternalFormulas = false) {
  const sheets = elements(await part(zip, 'xl/workbook.xml'), 'sheet');
  const members = await sheetMembers(zip);
  const result = [];
  for (const sheet of sheets) {
    const member = members.get(sheet.getAttribute('r:id'));
    if (!member) throw new Error('Invalid worksheet reference.');
    const formulas = [];
    for (const cell of elements(await part(zip, member), 'c')) {
      const formula = elements(cell, 'f')[0];
      if (!formula) continue;
      if (rejectExternalFormulas && /(?:\b(?:WEBSERVICE|DDE|RTD|CUBEVALUE|CUBEMEMBER)\s*\(|\[[^\]]+\][^!]*!)/i.test(formula.textContent)) throw new Error('Recalculation of formulas using external services/references is unsupported.');
      formulas.push(cell.getAttribute('r'));
    }
    result.push({ name: sheet.getAttribute('name'), formulas: formulas.sort() });
  }
  return result;
}
