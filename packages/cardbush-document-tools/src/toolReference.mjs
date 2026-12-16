// SPDX-License-Identifier: Apache-2.0
// Keep the discovery surface small. Runnable examples are loaded only by an explicit environment query.
export const toolReference = {
  pptx: {
    inspect: 'Read PPTX/POTX slides in presentation order (up to 5). Use pages[].part and the full XML for exact edits. Extracted paragraphs may be truncated.',
    author: 'Create editable PPTX with new tools.PptxGenJS() and await deck.writeFile({fileName:outputs[0]}). For existing slides patch the inspected OOXML part, preserving masters, notes and charts.',
    convert: 'Export PPTX/POTX to PDF or convert to PPTX.',
    review: 'Check actual slides with render_presentation (1-based pages, desktop host). Package and geometry checks cannot confirm the final layout.',
  },
  xlsx: {
    inspect: 'Read XLSX populated rows. Values retain serialized precision. Follow nextColumn via start_column at the offset of that row. Formula caches may be missing or stale.',
    author: 'Create or edit XLSX with new tools.ExcelJS.Workbook(), await book.xlsx.readFile(inputs[0]) for edits and await book.xlsx.writeFile(outputs[0]). Keep long IDs as strings. ExcelJS does not calculate formulas.',
    convert: 'Export XLSX to PDF or recalculate to a new XLSX. Recalculation rejects error cells, missing formula caches and changed sheet names, order or formula locations.',
    review: 'Check formula issues in validations. For fresh values use convert_document to a new XLSX with LibreOffice, then verify business totals separately.',
  },
  docx: {
    inspect: 'Read Word DOCX body paragraphs including tables, or extract legacy DOC text. DOCX indices refer to w:p elements in word/document.xml at this revision.',
    author: 'Create DOCX with new tools.docx.Document({sections:[...]}) and await tools.fs.writeFile(outputs[0], await tools.docx.Packer.toBuffer(doc)). For edits patch OOXML runs, preserving formatting, comments and tracked changes. Convert legacy DOC first.',
    convert: 'Convert DOC to DOCX or export Word documents to PDF.',
    review: 'Compare review markers and check edits in context. For pagination, convert to PDF with LibreOffice and inspect rendered pages. Signature validity is unverified.',
  },
  pdf: {
    inspect: 'Extract PDF text (up to 5 pages). Empty text can be a scan. Use render_pdf_page for visual checks. No OCR.',
    author: 'Create, edit or merge PDF with await tools.PDFLib.PDFDocument.create() or await tools.PDFLib.PDFDocument.load(await tools.fs.readFile(inputs[0])). Save with await tools.fs.writeFile(outputs[0], await pdf.save()). Embed CJK fonts via tools.fontkit. Do not bypass protection. Edits can invalidate signatures. Overlays do not redact.',
    review: 'Check glyphs, forms and page order with render_pdf_page (1-based). Text extraction alone cannot verify appearance or redaction.',
  },
};
