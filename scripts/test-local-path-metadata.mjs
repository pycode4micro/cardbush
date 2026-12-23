import { readSourceFile } from './helpers/read-source-file.cjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import ts from 'typescript';
import * as protocol from '@cardbush/bush-protocol';
import * as i18n from '@cardbush/platform/i18n';

const fileReferenceSource = readSourceFile(
  path.join(process.cwd(), 'src', 'features', 'chatMessages', 'fileReferences.ts'),
  'utf8',
);
const fileReferenceTranspiled = ts.transpileModule(fileReferenceSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const fileReferenceModule = { exports: {} };
const localPaths = { exports: {} };
vm.runInNewContext(ts.transpileModule(readSourceFile(path.resolve('src/shared/localPaths.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { URL, module: localPaths, exports: localPaths.exports });
vm.runInNewContext(fileReferenceTranspiled.outputText, {
  URL,
  module: fileReferenceModule,
  exports: fileReferenceModule.exports,
  require: name => name === '@cardbush/bush-protocol' ? protocol : localPaths.exports,
});
const {
  localFileReference,
  localFileReferenceFromHref,
  localFileReferenceHref,
  markdownLocalFileReference,
  remarkLocalFileReferences,
} = fileReferenceModule.exports;
const absoluteDocument = 'C:\\Users\\fixture\\Documents\\report.docx';
for (const destination of [
  'C:\\Users\\fixture\\拍摄脚本-3.mp4.md',
  'C:/Users/fixture/拍摄脚本-3.mp4.md',
  'C:%5CUsers%5Cfixture%5C%E6%8B%8D%E6%91%84%E8%84%9A%E6%9C%AC-3.mp4.md',
  'file:///C:/Users/fixture/%E6%8B%8D%E6%91%84%E8%84%9A%E6%9C%AC-3.mp4.md',
]) {
  const reference = markdownLocalFileReference(destination, 'D:\\fixture');
  assert.ok(reference, `Windows file destination must survive Markdown URL sanitization: ${destination}`);
  assert.equal(reference.path.replaceAll('\\', '/'), 'C:/Users/fixture/拍摄脚本-3.mp4.md');
  assert.equal(markdownLocalFileReference(localFileReferenceHref(reference.path)).path, reference.path);
}
for (const destination of ['', '#section', 'https://example.com/report.md', 'javascript:alert(1)', 'data:text/html,test', 'vbscript:evil', 'cardbush-local-file:relative.md']) {
  assert.equal(markdownLocalFileReference(destination, 'D:\\fixture'), null, `${destination} must not bypass standard URL sanitization`);
}
assert.equal(markdownLocalFileReference('report.md', 'D:\\fixture').path, 'D:\\fixture\\report.md');
for (const target of ['/home/runner/chart.html', '%2Fhome%2Frunner%2Fchart.html', 'file:///home/runner/chart.html']) {
  assert.equal(markdownLocalFileReference(target, 'D:\\fixture'), null, 'do not redirect POSIX paths into a Windows workspace');
  assert.equal(markdownLocalFileReference(target, '/work')?.path, '/home/runner/chart.html');
}
assert.equal(markdownLocalFileReference('reports/chart.html', 'D:\\fixture')?.path, 'D:\\fixture\\reports\\chart.html');
assert.equal(markdownLocalFileReference('report%20A.html', '/work')?.path, '/work/report A.html');
const absoluteSkillDirectory =
  'C:\\Users\\fixture\\AppData\\Roaming\\cardbush\\skills\\transport-delivery';
assert.equal(localFileReference(absoluteDocument)?.path, absoluteDocument);
assert.equal(
  localFileReference(absoluteSkillDirectory)?.path,
  absoluteSkillDirectory,
  'Absolute directory paths must be valid local references even without an extension',
);
assert.equal(
  localFileReference(absoluteDocument, 'D:\\proj\\cardbush')?.path,
  absoluteDocument,
  'Absolute paths outside the workspace must not be rewritten to the workspace drive',
);
assert.equal(localFileReference('/work/reports/report.xlsx')?.path, '/work/reports/report.xlsx');
for (const route of ['/docs', '/mcp', '/uploads']) {
  assert.equal(
    localFileReference(route, 'D:\\proj\\cardbush'),
    null,
    `${route} must remain a web route in a Windows workspace`,
  );
}
assert.equal(
  localFileReference('/work/reports/report.xlsx', '/work/project')?.path,
  '/work/reports/report.xlsx',
  'POSIX paths must remain local references in a POSIX workspace',
);
assert.equal(
  localFileReference('src/App.tsx', 'D:\\proj\\cardbush')?.path,
  'D:\\proj\\cardbush\\src\\App.tsx',
  'Workspace-relative paths must resolve against the authoritative workspace root',
);
assert.equal(
  localFileReference('../outside/report.xlsx', 'D:\\proj\\cardbush'),
  null,
  'Relative paths must not escape the authoritative workspace root',
);
assert.equal(
  localFileReferenceFromHref(localFileReferenceHref('src/App.tsx')),
  '',
  'Internal file hrefs must not allow relative paths to bypass local-path validation',
);
const localPathTree = {
  type: 'root',
  children: [{
    type: 'paragraph',
    children: [{ type: 'text', value: `Open src/App.tsx and ${absoluteDocument}` }],
  }],
};
remarkLocalFileReferences({ workspaceRoot: 'D:\\proj\\cardbush' })(localPathTree);
const localPathLinks = localPathTree.children[0].children.filter((node) => node.type === 'link');
assert.equal(localPathLinks.length, 2);
assert.equal(localPathLinks[0].children[0].value, 'App.tsx');
assert.ok(localPathLinks[0].url.includes(encodeURIComponent('D:\\proj\\cardbush\\src\\App.tsx')));
assert.equal(localPathLinks[1].children[0].value, 'report.docx');

const linkedDirectoryTree = {
  type: 'root',
  children: [{
    type: 'paragraph',
    children: [{ type: 'text', value: `Skill 位于：${absoluteSkillDirectory}，可以打开查看。` }],
  }],
};
remarkLocalFileReferences({ workspaceRoot: 'D:\\proj\\cardbush' })(linkedDirectoryTree);
const directoryLink = linkedDirectoryTree.children[0].children.find((node) => node.type === 'link');
assert.equal(directoryLink.children[0].value, 'transport-delivery');
assert.ok(directoryLink.url.includes(encodeURIComponent(absoluteSkillDirectory)));

const versioned = 'C:\\Users\\fixture\\outputs\\云舟直播台-1.2.4-源码';
const spaced = 'D:\\Work files\\版本 1.2.4 [源码] (副本)';
for (const [value, targets, prose] of [
  [`"${versioned}"`, [versioned], ''],
  [`打开 ${versioned}，再继续。`, [versioned], '打开 ，再继续。'],
  ['C:\\Work files\\示例-1.2.4-源码。', ['C:\\Work files\\示例-1.2.4-源码'], '。'],
  ['C:\\work\\示例-1.2.4（副本），', ['C:\\work\\示例-1.2.4（副本）'], '，'],
  ['C:\\work\\file.txt.', ['C:\\work\\file.txt'], '.'],
  ["'C:\\work\\file.txt'!", ['C:\\work\\file.txt'], "''!"],
  [`（${versioned}）继续`, [versioned], '（）继续'],
  ['C:\\Work files\\demo.v2.md.', ['C:\\Work files\\demo.v2.md'], '.'],
  [`"${spaced}" 和 "${versioned}"`, [spaced, versioned], ' 和 '],
  [`"说明"："${spaced}" "${versioned}"。`, [spaced, versioned], '"说明"： 。'],
  [`"${versioned}\\说明.v2.md":`, [versioned + '\\说明.v2.md'], ':'],
  [`"${versioned}\\说明.v2.md:30:4"，下一行`, [versioned + '\\说明.v2.md'], '，下一行'],
  ['C:\\Program Files\\demo.v2.js:30:4 and notes.md', ['C:\\Program Files\\demo.v2.js'], ' and notes.md'],
  ['C:\\test\\one.md。另见 two.txt', ['C:\\test\\one.md'], '。另见 two.txt'],
]) {
  const tree = { type: 'paragraph', children: [{ type: 'text', value }] };
  remarkLocalFileReferences({ workspaceRoot: 'D:\\fixture' })(tree);
  const links = tree.children.filter(node => node.type === 'link');
  assert.deepEqual(links.map(node => localFileReferenceFromHref(node.url)), targets, value);
  assert.deepEqual(links.map(node => node.children[0].value), targets.map(target => path.win32.basename(target)));
  assert.equal(tree.children.filter(node => node.type === 'text').map(node => node.value).join(''), prose, value);
}

const nativeMarkdownTree = {
  type: 'root',
  children: [{
    type: 'paragraph',
    children: [
      { type: 'strong', children: [{ type: 'text', value: '哔哩哔哩 (゜-゜)つロ 干杯~-bilibili' }] },
      { type: 'text', value: ' 已在浏览器新标签页中打开（' },
      { type: 'link', url: 'https://www.bilibili.com', children: [{ type: 'text', value: 'https://www.bilibili.com' }] },
      { type: 'text', value: '）。' },
    ],
  }],
};
const nativeMarkdownBefore = JSON.stringify(nativeMarkdownTree);
remarkLocalFileReferences({ workspaceRoot: 'D:\\proj\\cardbush' })(nativeMarkdownTree);
assert.equal(
  JSON.stringify(nativeMarkdownTree),
  nativeMarkdownBefore,
  'Native Markdown links and emphasis must remain untouched by local file enhancement.',
);

const bareWebUrlTree = {
  type: 'root',
  children: [{
    type: 'paragraph',
    children: [{ type: 'text', value: '打开（https://www.bilibili.com）。' }],
  }],
};
const bareWebUrlBefore = JSON.stringify(bareWebUrlTree);
remarkLocalFileReferences({ workspaceRoot: 'D:\\proj\\cardbush' })(bareWebUrlTree);
assert.equal(
  JSON.stringify(bareWebUrlTree),
  bareWebUrlBefore,
  'A web URL must never be interpreted as a Windows path beginning with s:/',
);

for (const [uri, expected] of [
  ['file:///D:/reports/公开成品核查.md', 'D:\\reports\\公开成品核查.md'],
  ['file:///D:/reports/%E5%85%AC%E5%BC%80.md', 'D:\\reports\\公开.md'],
  ['file:///tmp/qa/report.md', '/tmp/qa/report.md'],
  ['file://invalid-user@host/reports/private.md', null],
]) {
  const text = `Report: ${uri}`;
  const tree = { type: 'paragraph', children: [{ type: 'text', value: text }] };
  remarkLocalFileReferences({ workspaceRoot: '' })(tree);
  if (expected) {
    assert.equal(tree.children.length, 2);
    assert.equal(tree.children[0].value, 'Report: ');
    assert.equal(localFileReferenceFromHref(tree.children[1].url), expected);
  } else {
    assert.deepEqual(tree.children, [{ type: 'text', value: text }]);
  }
}

const dateTableCellTree = {
  type: 'root',
  children: [{
    type: 'tableCell',
    children: [{ type: 'text', value: '2026/9/29 18:30' }],
  }],
};
const dateTableCellBefore = JSON.stringify(dateTableCellTree);
remarkLocalFileReferences({ workspaceRoot: 'D:\\proj\\cardbush' })(dateTableCellTree);
assert.equal(
  JSON.stringify(dateTableCellTree),
  dateTableCellBefore,
  'Slash-formatted dates must not be promoted to local folder references',
);

const localReferenceLinkSource = readSourceFile(
  path.join(
    process.cwd(),
    'src',
    'features',
    'chatMessages',
    'LocalFileReferenceLink.tsx',
  ),
  'utf8',
);
assert.match(
  localReferenceLinkSource,
  /directoryLike[\s\S]*?cardbushDesktop\?\.openPath\?\.\(path\)/,
  'Directory references must open through the desktop shell instead of the file preview',
);
assert.match(localReferenceLinkSource, /inspectLocalReference/);
assert.match(localReferenceLinkSource, /applicationLike[\s\S]*?openPath\?\.\(path\)/);
assert.match(localReferenceLinkSource, /<FileTypeIcon path=\{path\} \/>/);
assert.match(localReferenceLinkSource, /if \(!fileTarget \|\| \(inspectionComplete && !metadata\)\) \{\s*return \(\s*<span className="local-file-reference-unavailable"/);
assert.match(localReferenceLinkSource, /href=\{inspectionComplete \? fileUrl\(path\) : undefined\}/);
assert.match(localReferenceLinkSource, /onClick=\{inspectionComplete \? openInCardbush : undefined\}/);
assert.match(localReferenceLinkSource, /onContextMenu=\{inspectionComplete \? openContextMenu : undefined\}/);
assert.match(localReferenceLinkSource, /aria-disabled=\{disabled \|\| !inspectionComplete \|\| undefined\}/);
assert.doesNotMatch(localReferenceLinkSource, /fallbackDirectoryLike/);

const fileTypeIconSource = readSourceFile(
  path.join(
    process.cwd(),
    'src',
    'features',
    'chatMessages',
    'FileTypeIcon.tsx',
  ),
  'utf8',
);
assert.match(fileTypeIconSource, /tsx.*jsx/);
assert.match(fileTypeIconSource, /typescript/);
assert.match(fileTypeIconSource, /javascript/);
assert.match(fileTypeIconSource, /function FileTypeIcon/);

const stylesSource = readSourceFile(
  path.join(process.cwd(), 'src', 'styles', 'app.css'),
  'utf8',
);
const localFileStyle = stylesSource.match(/\.local-file-reference\s*\{([^}]*)\}/)?.[1] ?? '';
assert.ok(!/border-bottom|text-decoration:\s*(?:underline|dotted|dashed)/.test(localFileStyle));
const inlineCodeStyle = stylesSource.match(
  /\.assistant-bubble :not\(pre\) > code,[^{]*\.user-bubble :not\(pre\) > code\s*\{([^}]*)\}/,
)?.[1] ?? '';
assert.match(inlineCodeStyle, /background:\s*transparent/);
assert.match(inlineCodeStyle, /padding:\s*0/);
assert.doesNotMatch(inlineCodeStyle, /color-mix/);

const electronMainSource = readSourceFile(
  path.join(process.cwd(), 'electron', 'main.ts'),
  'utf8',
);
assert.match(electronMainSource, /ipcMain\.handle\('files:inspect-local-reference'/);
assert.match(electronMainSource, /shell\.readShortcutLink\(normalizedPath\)/);
assert.match(electronMainSource, /getFileIcon\(normalizedPath/);
const fileContextMenuHandler = electronMainSource.match(
  /ipcMain\.handle\('shell:file-context-menu',[\s\S]*?\n\}\);/,
)?.[0] ?? '';
assert.match(fileContextMenuHandler, /buildFileContextMenu/);
const menuModule = { exports: {} };
vm.runInNewContext(ts.transpileModule(readSourceFile(path.join(process.cwd(), 'electron/fileContextMenu.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { module: menuModule, exports: menuModule.exports,
  require: name => { assert.equal(name, '@cardbush/platform/i18n'); return i18n; } });
let copiedPath = false;
const noOp = () => {};
const missingMenu = menuModule.exports.buildFileContextMenu({ path: absoluteDocument, exists: false, isFile: false }, {
  open: noOp, openWith: noOp, reveal: noOp, copyFile: noOp, copyPath: () => { copiedPath = true; }, onError: error => { throw error; },
});
assert.equal(missingMenu.find(item => item.label === '在 CardBush 中打开').enabled, false);
assert.equal(missingMenu.find(item => item.label === '复制文件').enabled, false);
const copyPathItem = missingMenu.find(item => item.label === '复制路径');
assert.equal(copyPathItem.enabled, true, 'Missing files retain path copying');
copyPathItem.click(); await Promise.resolve(); assert.equal(copiedPath, true);

console.log('local path metadata tests passed');

function assertJsonEqual(actual, expected) {
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
}

const sshRoot = protocol.sshWorkspace('saved-connection', '/home/user/Project');
for (const [value, expected] of [
  ['/home/user/report.md', '/home/user/report.md'],
  ['src/App.tsx', '/home/user/Project/src/App.tsx'],
  ['../report.md', '/home/user/report.md'],
  ['report.md', '/home/user/Project/report.md'],
]) assert.equal(markdownLocalFileReference(value, sshRoot)?.path, protocol.sshWorkspace('saved-connection', expected));
const sshFile = protocol.sshWorkspace('saved-connection', '/work/A #100%.md');
assert.equal(markdownLocalFileReference(sshFile, sshRoot)?.path, sshFile);
assert.equal(localFileReferenceFromHref(localFileReferenceHref(sshFile)), sshFile);
assert.equal(markdownLocalFileReference(absoluteDocument, sshRoot)?.path, absoluteDocument);
assert.equal(markdownLocalFileReference('ssh://saved-connection/%broken', sshRoot), null);

assert.equal(localFileReference('https://example.test/file.md', sshRoot), null);
assert.equal(localFileReference('ssh://saved-connection/%broken', sshRoot), null);
