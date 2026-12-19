import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as i18n from '@cardbush/platform/i18n';

const module = { exports: {} };
const compiled = ts.transpileModule(readFileSync('src/features/shortcuts/keyboardShortcuts.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const shared = {};
new Function('exports', ts.transpileModule(readFileSync('electron/shortcutBinding.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(shared);
new Function('module', 'exports', 'require', compiled)(module, module.exports, id => {
  if (id === '../../i18n') return i18n;
  if (id === '../../../electron/shortcutBinding') return shared;
  throw Error(id);
});
const { matchesShortcut, bindingFromEvent, conflictingShortcut, bindingError, normalizeShortcutOverrides, shortcutBinding } = module.exports;
const key = (value, options = {}) => ({ key: value, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...options });
const history = (event, overrides = {}) => shared.matchHistoryInput(module.exports.historyBindings(overrides), event);
assert.equal(history(key('[', { ctrlKey: true })), 'back');
assert.equal(history(key(']', { metaKey: true })), 'forward');
assert.equal(history(key('ArrowLeft', { altKey: true })), 'back');
assert.equal(history(key('ArrowRight', { altKey: true })), 'forward');
assert.equal(history(key('ArrowRight', { altKey: true, isComposing: true })), undefined);
assert.equal(history(key('ArrowLeft', { altKey: true }), { navigateBack: null }), undefined);
assert.equal(history(key('ArrowLeft', { altKey: true }), { openFiles: { key: 'ArrowLeft', alt: true } }), undefined);
assert.equal(history(key('[', { ctrlKey: true }), { navigateBack: { key: 'k', ctrl: true } }), undefined);
assert.equal(matchesShortcut('searchConversations', key('f', { ctrlKey: true }), {}), true);
assert.equal(matchesShortcut('previousConversation', key('Tab', { ctrlKey: true }), {}), true);
assert.equal(matchesShortcut('previousConversation', key('Tab'), {}), false);
assert.equal(matchesShortcut('previousConversation', key('Tab', { ctrlKey: true, repeat: true }), {}), false);
assert.equal(matchesShortcut('previousConversation', key('Tab', { ctrlKey: true, shiftKey: true }), {}), false);
assert.equal(matchesShortcut('previousConversation', key('Tab', { ctrlKey: true, isComposing: true }), {}), false);
assert.equal(bindingError('previousConversation', { key: 'Tab', ctrl: true }, 'en'), '');
assert.ok(bindingError('previousConversation', { key: 'Tab' }, 'en'));
assert.ok(bindingError('previousConversation', { key: 'Tab', shift: true }, 'en'));
assert.ok(bindingError('previousConversation', { key: 'Tab', alt: true }, 'en'));
assert.equal(conflictingShortcut('openFiles', { key: 'Tab', ctrl: true }, {}).id, 'previousConversation');
assert.deepEqual(normalizeShortcutOverrides({ previousConversation: { key: 'Tab', ctrl: true } }), {});
assert.deepEqual(normalizeShortcutOverrides({ previousConversation: { key: 'k', ctrl: true, shift: true } }),
  { previousConversation: { key: 'k', ctrl: true, shift: true, alt: false } });
assert.equal(matchesShortcut('searchConversations', key('f', { metaKey: true }), {}), true);
assert.equal(matchesShortcut('searchConversations', key('f', { ctrlKey: true, shiftKey: true }), {}), false);
assert.equal(matchesShortcut('searchConversations', key('f', { ctrlKey: true, isComposing: true }), {}), false);
assert.equal(conflictingShortcut('openFiles', { key: 'f', ctrl: true }, {}).id, 'searchConversations');
assert.equal(matchesShortcut('sendMessage', key('Enter'), {}), true);
assert.equal(matchesShortcut('sendMessage', key('Enter', { ctrlKey: true }), {}), false, 'guidance must never enter the ordinary queue/send branch');
assert.equal(matchesShortcut('guideNow', key('Enter', { ctrlKey: true }), {}), true);
assert.equal(matchesShortcut('guideNow', key('Enter', { metaKey: true }), {}), true);
assert.equal(matchesShortcut('toggleQueueLock', key('L', { ctrlKey: true, shiftKey: true }), {}), true);
const select = key('S', { ctrlKey: true, shiftKey: true });
assert.equal(matchesShortcut('selectRegion', select, {}), true);
assert.equal(matchesShortcut('selectRegion', key('s', { metaKey: true, shiftKey: true }), {}), true);
assert.equal(conflictingShortcut('selectRegion', shortcutBinding('selectRegion', {}), {}), undefined);
for (const flags of [{ repeat: true }, { isComposing: true }, { altKey: true }, { shiftKey: false }]) {
  assert.equal(matchesShortcut('selectRegion', { ...select, ...flags }, {}), false);
}
assert.equal(matchesShortcut('selectRegion', select, { selectRegion: null }), false);
assert.equal(matchesShortcut('toggleQueueLock', key('l', { ctrlKey: true }), {}), false);
assert.equal(matchesShortcut('toggleQueueLock', key('L', { ctrlKey: true, shiftKey: true, isComposing: true }), {}), false);
assert.equal(conflictingShortcut('toggleQueueLock', { key: 'l', ctrl: true, shift: true }, {}), undefined);
for (const flags of [{ shiftKey: true }, { ctrlKey: true, shiftKey: true }, { ctrlKey: true, isComposing: true }, { ctrlKey: true, keyCode: 229 }, { ctrlKey: true, repeat: true }]) {
  assert.equal(matchesShortcut('guideNow', key('Enter', flags), {}), false);
}
const custom = { guideNow: { key: 'u', ctrl: true, shift: true } };
assert.equal(matchesShortcut('guideNow', key('Enter', { ctrlKey: true }), custom), false);
assert.equal(matchesShortcut('guideNow', key('U', { ctrlKey: true, shiftKey: true }), custom), true);
assert.equal(matchesShortcut('guideNow', key('Enter', { ctrlKey: true }), { guideNow: null }), false);
assert.equal(conflictingShortcut('guideNow', { key: 'Enter', ctrl: true }, {}), undefined, 'message edits and guidance have different focused contexts');
assert.equal(conflictingShortcut('guideNow', { key: 't', ctrl: true }, {}).id, 'openBrowser');
assert.equal(conflictingShortcut('sendMessage', { key: 'Enter', ctrl: true }, {}).id, 'guideNow');
assert.equal(conflictingShortcut('imageReset', { key: 't', ctrl: true }, {}), undefined, 'modal image gestures do not invoke app shortcuts');
for (const event of [key('Control'), key('Dead'), key('Process')]) assert.equal(bindingFromEvent(event), null);
for (const [id, binding] of [['guideNow', { key: 'a' }], ['guideNow', { key: 'v', ctrl: true }], ['sendMessage', { key: 'Enter', shift: true }], ['openFiles', { key: 'F5' }]]) {
  assert.ok(bindingError(id, binding, 'en'));
}
assert.equal(matchesShortcut('imageZoomIn', key('+', { ctrlKey: true, shiftKey: true }), {}), true);
assert.equal(matchesShortcut('imageZoomIn', key('=', { ctrlKey: true }), {}), true);
assert.equal(matchesShortcut('imageZoomOut', key('-', { ctrlKey: true, code: 'NumpadSubtract' }), {}), true);
assert.deepEqual(normalizeShortcutOverrides(null), {});
assert.deepEqual(normalizeShortcutOverrides({ unknown: { key: 't', ctrl: true }, openFiles: 'broken' }), {});
assert.deepEqual(normalizeShortcutOverrides({ guideNow: { key: 'Enter', ctrl: true }, openFiles: null }), { openFiles: null });
assert.deepEqual(normalizeShortcutOverrides({ guideNow: { key: 't', ctrl: true } }), { guideNow: null });
assert.deepEqual(shortcutBinding('guideNow', {}), { key: 'Enter', ctrl: true });
console.log('Keyboard shortcuts passed: exact modifiers, guidance/send separation, IME/repeat guards, scoped conflicts, disable/reset and malformed settings.');
