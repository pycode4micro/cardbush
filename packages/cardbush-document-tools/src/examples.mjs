// SPDX-License-Identifier: Apache-2.0
// Static author_document code samples. Each edit targets the file produced by its matching create example.
const replaceTitle = part => `const zip = await tools.officePackage(await tools.fs.readFile(inputs[0]));
const member = '${part}';
const xml = await tools.part(zip, member);
const matches = [...xml.getElementsByTagNameNS('*', 't')].filter(t => t.textContent === 'Project report');
if (matches.length !== 1) throw new Error('Expected exactly one matching text run');
matches[0].textContent = 'Revised report';
zip.file(member, new tools.XMLSerializer().serializeToString(xml));
await tools.fs.writeFile(outputs[0], await zip.generateAsync({type:'nodebuffer'}));`;

export const examples = {
  pptx: {
    create: {
      code: `const deck = new tools.PptxGenJS();
deck.layout = 'LAYOUT_WIDE';
deck.addSlide().addText('Project report', {x:0.8, y:0.6, w:11.7, h:0.9, fontSize:30});
await deck.writeFile({fileName:outputs[0]});`,
    },
    edit: {
      input: 'One PPTX. Use the inspected pages[].part for the target slide. Keep other parts and relationships intact.',
      code: replaceTitle('ppt/slides/slide1.xml'),
    },
  },
  xlsx: {
    create: {
      code: `const book = new tools.ExcelJS.Workbook();
const sheet = book.addWorksheet('Sales');
sheet.addRows([['Order ID', 'Amount'], ['00012345678901234567', 120], ['00012345678901234568', 80]]);
sheet.getCell('B4').value = {formula:'SUM(B2:B3)'};
sheet.getColumn(1).width = 24;
sheet.getColumn(2).numFmt = '#,##0.00';
await book.xlsx.writeFile(outputs[0]);`,
    },
    edit: {
      input: 'One simple XLSX. For unsupported charts or other complex parts use targeted OOXML edits. Never infer or fabricate formula caches.',
      code: `const book = new tools.ExcelJS.Workbook();
await book.xlsx.readFile(inputs[0]);
const sheet = book.getWorksheet('Sales');
sheet.getCell('B2').value = 150;
book.calcProperties.fullCalcOnLoad = true;
await book.xlsx.writeFile(outputs[0]);`,
    },
  },
  docx: {
    create: {
      code: `const {Document, Paragraph, HeadingLevel, Packer} = tools.docx;
const doc = new Document({sections:[{children:[
  new Paragraph({text:'Project report', heading:HeadingLevel.HEADING_1}),
  new Paragraph('Progress and next steps')
]}]});
await tools.fs.writeFile(outputs[0], await Packer.toBuffer(doc));`,
    },
    edit: {
      input: 'One DOCX with a unique title in one run. For split runs locate the inspected paragraph and preserve run styles and revision boundaries. Do not silently accept revisions or invalidate signatures.',
      code: replaceTitle('word/document.xml'),
    },
  },
  pdf: {
    create: {
      code: `const pdf = await tools.PDFLib.PDFDocument.create();
pdf.addPage([595,842]).drawText('Project report', {x:50, y:770, size:24});
await tools.fs.writeFile(outputs[0], await pdf.save());`,
    },
    edit: {
      input: 'One unprotected PDF. Append a page to a copy. For splits or merges use copyPages with zero-based indices in the requested order. Refresh form appearances after filling fields.',
      code: `const pdf = await tools.PDFLib.PDFDocument.load(await tools.fs.readFile(inputs[0]));
pdf.addPage([595,842]).drawText('Appendix', {x:50, y:770, size:24});
await tools.fs.writeFile(outputs[0], await pdf.save());`,
    },
    font: {
      input: 'One embeddable TTF or OTF covering the required glyphs. Render and inspect the result.',
      code: `const pdf = await tools.PDFLib.PDFDocument.create();
pdf.registerFontkit(tools.fontkit);
const font = await pdf.embedFont(await tools.fs.readFile(inputs[0]), {subset:true});
pdf.addPage([595,842]).drawText('Project report', {x:50, y:770, size:24, font});
await tools.fs.writeFile(outputs[0], await pdf.save());`,
    },
  },
};
