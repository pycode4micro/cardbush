import { readSourceFile } from './helpers/read-source-file.cjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import ts from 'typescript';

const read = (...parts) => readSourceFile(path.join(process.cwd(), ...parts), 'utf8');
const localPaths = read('src', 'shared', 'localPaths.ts');
const messageMedia = read('src', 'features', 'messageImages.ts');
const messageBubble = read('src', 'features', 'chatMessages', 'MessageBubble.tsx');
const imageGallery = read('src', 'features', 'chatMessages', 'MessageImageGallery.tsx');
const inlineMedia = read('src', 'features', 'chatMessages', 'InlineMedia.tsx');
const imagePreviewDialog = read('src', 'features', 'chatMessages', 'ImagePreviewDialog.tsx');
const chatHook = read('src', 'hooks', 'useCardbushChat.ts');
const chatAttachments = read('src', 'shared', 'chatAttachments.ts');
const api = read('src', 'backend', 'api.ts');
const historyToolExecution = read('src', 'backend', 'runtimeHistoryToolExecution.ts');
const runtimeChat = read('src', 'backend', 'runtimeChat.ts');
const productAgent = read('packages', 'bush-product-agent', 'src', 'index.ts');
const runtimeWorker = read('electron', 'runtimeHostWorker.mts');
const types = read('src', 'types.ts');
const css = read('src', 'styles', 'app.css');
const electronMain = read('electron', 'main.ts');
const electronPreload = read('electron', 'preload.ts');
const localFileProtocol = read('electron', 'localFileProtocol.ts');
const localFileStream = read('electron', 'localFileStream.ts');

assert.match(localPaths, /export function isVideoPath/);
assert.match(localPaths, /export function isAudioPath/);
assert.match(messageMedia, /export function splitMessageMedia/);
assert.match(messageMedia, /export function splitMessageMediaBlocks/);
assert.match(messageBubble, /<MessageInlineMediaContent content=\{assistantContent\}/);
assert.doesNotMatch(messageBubble, /MessageMediaPath|showPaths/, 'media keeps file actions in the menu instead of adding path captions');
assert.match(types, /type:\s*'image' \| 'video' \| 'audio' \| 'document' \| 'folder'/);
assert.match(chatHook, /chatAttachmentsFromOutbound\(/);
assert.match(chatAttachments, /isVideoPath\(pathValue\)[\s\S]*?'video'/);
assert.match(chatAttachments, /isAudioPath\(pathValue\)[\s\S]*?'audio'/);
assert.match(api, /runtimeHistoryToolExecution\(record\)/);
const artifactProjection = /toolArtifactsFromPayload\(\{ result: record\.result \},\s*record\.toolCall\.name === 'inject_image_input' &&\s*record\.actionManifest\?\.owner === 'runtime' && record\.actionManifest\.operation === 'image\.inject'\)/;
assert.match(historyToolExecution, artifactProjection, 'history projects returned artifacts and only trusts host-recorded inline snapshots');
assert.match(historyToolExecution, /artifacts\.length > 0 \? \{ artifacts \} : \{\}/);
assert.match(runtimeChat, artifactProjection, 'live events use the same artifact and snapshot checks as history');
assert.match(runtimeChat, /images: request\.images\?\.map\(\(image\) => image\.path\)/);
assert.match(productAgent, /const images = input\.images\?\.slice\(0, Math\.min\(input\.maxImageAttachments \?\? 4, MESSAGE_ATTACHMENT_LIMIT\)\)/);
assert.match(productAgent, /images\?\.length\s*\? \{ images: images\.map\(\(url\) => \(\{ url \}\)\) \}/);
assert.match(runtimeWorker, /"native_image_inputs"/);
assert.doesNotMatch(api, /applyRequestCapabilityToBody/);
assert.match(messageBubble, /<InlineVideo/);
assert.match(messageBubble, /<InlineAudio/);
assert.match(inlineMedia, /<video[\s\S]*?controls[\s\S]*?preload="metadata"/);
assert.match(inlineMedia, /<audio[\s\S]*?controls[\s\S]*?preload="metadata"/);
assert.match(imageGallery, /recoverImage\(pathValue, window\.cardbushDesktop\.readImageDataUrl\)/);
assert.match(read('src', 'shared', 'localImageRecovery.ts'), /then\(\(\) => read\(path\)\)/);
assert.match(imageGallery, /message-image-preview-fallback/);
assert.match(
  imageGallery,
  /<MessageContentImage[\s\S]*?src=\{src\}[\s\S]*?loading="lazy"[\s\S]*?decoding="async"/,
  'historical image attachments must not synchronously decode every offscreen full-resolution image',
);
assert.match(imagePreviewDialog, /event\.ctrlKey[\s\S]*?event\.metaKey/);
// Key decoding belongs to the shared shortcut registry; the preview consumes its actions.
for (const action of ['imageZoomIn', 'imageZoomOut', 'imageReset']) {
  assert.ok(imagePreviewDialog.includes(`keyboardShortcuts.matches('${action}', event)`));
}
assert.match(imagePreviewDialog, /addEventListener\('wheel', handleWheel, \{ passive: false \}\)/);
assert.match(imagePreviewDialog, /onPointerDown=\{handlePointerDown\}/);
assert.match(imagePreviewDialog, /setPointerCapture\(event\.pointerId\)/);
assert.match(imagePreviewDialog, /x: drag\.x \+ event\.clientX - drag\.startX/);
assert.match(imagePreviewDialog, /y: drag\.y \+ event\.clientY - drag\.startY/);
assert.match(imagePreviewDialog, /image-preview-zoom-controls/);
// Double-click switches between fit and actual image size. Its rendered
// geometry is verified in test-image-preview.cjs, not by a fixed 2x formula.
assert.match(imagePreviewDialog, /import \{ createPortal \} from 'react-dom'/);
assert.match(
  imagePreviewDialog,
  /return createPortal\([\s\S]*?image-preview-backdrop[\s\S]*?document\.querySelector\('\.app'\) \?\? document\.body/,
  'Image preview dialogs must escape message content containment and render at the application root',
);
assert.match(css, /\.message-video-player video\s*\{/);
assert.match(css, /\.message-audio-player audio\s*\{/);
assert.match(
  css,
  /\.user-bubble\s*\{[\s\S]*?max-width:\s*min\(465px, 100%\)/,
  'User bubbles must never exceed the live conversation track width',
);
assert.match(
  css,
  /\.markdown-content img\s*\{[\s\S]*?max-width:\s*100%;[\s\S]*?height:\s*auto/,
  'Markdown images must shrink with narrow message bubbles',
);
assert.match(
  css,
  /\.message-image-strip\s*\{[\s\S]*?width:\s*100%;[\s\S]*?max-width:\s*100%/,
  'Message image strips must resolve their width from the current bubble instead of intrinsic media width',
);
assert.match(css, /\.image-preview-stage\[data-dragging="true"\]\s*\{[\s\S]*?cursor:\s*grabbing/);
assert.match(imagePreviewDialog, /data-dragging=\{dragging\}/);
assert.match(electronMain, /localFileResponse\(/);
assert.match(localFileStream, /status:\s*range\s*\?\s*206\s*:\s*200/);
assert.match(localFileStream, /'content-range':\s*`bytes/);
assert.match(localFileStream, /'accept-ranges':\s*'bytes'/);
assert.match(electronMain, /function videoMimeTypeForPath/);
assert.match(electronMain, /ipcMain\.handle\('image:read-data-url'/);
assert.match(electronMain, /function readLocalImageDataUrl/);
assert.match(electronPreload, /readImageDataUrl:/);

const localPathsModule = { exports: {} };
vm.runInNewContext(
  ts.transpileModule(localPaths, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText,
  {
    URL,
    module: localPathsModule,
    exports: localPathsModule.exports,
  },
);
const messageMediaModule = { exports: {} };
vm.runInNewContext(
  ts.transpileModule(messageMedia, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText,
  {
    module: messageMediaModule,
    exports: messageMediaModule.exports,
    require: (request) => request === '../shared/localPaths'
      ? localPathsModule.exports
      : {},
  },
);
assert.deepEqual(
  JSON.parse(JSON.stringify(messageMediaModule.exports.splitMessageMediaBlocks([
    '第一张图：',
    'C:\\renders\\one.png',
    '中间说明。',
    'C:\\renders\\two.png',
    'C:\\renders\\three.png',
    '最终说明。',
  ].join('\n')))),
  [
    { kind: 'text', content: '第一张图：' },
    { kind: 'media', items: [{ path: 'C:\\renders\\one.png', type: 'image' }] },
    { kind: 'text', content: '中间说明。' },
    {
      kind: 'media',
      items: [
        { path: 'C:\\renders\\two.png', type: 'image' },
        { path: 'C:\\renders\\three.png', type: 'image' },
      ],
    },
    { kind: 'text', content: '最终说明。' },
  ],
);

const localFileProtocolModule = { exports: {} };
vm.runInNewContext(
  ts.transpileModule(localFileProtocol, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText,
  {
    URL,
    module: localFileProtocolModule,
    exports: localFileProtocolModule.exports,
  },
);
const { localFileSystemPathFromProtocolUrl } = localFileProtocolModule.exports;
assert.equal(
  localFileSystemPathFromProtocolUrl(
    'cardbush-file:///C:/Users/fixture/Pictures/a%20b.png',
    'win32',
  ),
  'C:\\Users\\fixture\\Pictures\\a b.png',
);
assert.equal(
  localFileSystemPathFromProtocolUrl(
    'cardbush-file://c/Users/fixture/Pictures/a.png',
    'win32',
  ),
  'C:\\Users\\fixture\\Pictures\\a.png',
  'A Chromium-normalized single-letter host must remain a Windows drive',
);
assert.equal(
  localFileSystemPathFromProtocolUrl(
    'cardbush-file://server/share/a.png',
    'win32',
  ),
  '\\\\server\\share\\a.png',
  'Real UNC hosts must keep network-share semantics',
);

console.log('message media contract tests passed');
