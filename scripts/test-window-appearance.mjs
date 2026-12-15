import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mainWindowFrameOptions, resolveWindowAppearance, WindowAppearanceController } from '../dist-electron/windowAppearance.js';

const input = {
  theme: 'dark', preference: 'auto',
  platform: 'win32', release: '10.0.26200', reducedTransparency: false,
  highContrast: false, gpuCompositing: 'enabled',
};

test('native backdrop requires OS, compositor, theme and accessibility support', () => {
  assert.equal(resolveWindowAppearance(input).material, 'mica-alt');
  assert.equal(resolveWindowAppearance({ ...input, theme: 'bright' }).material, 'mica-alt');
  for (const patch of [
    { platform: 'linux' }, { platform: 'darwin' }, { release: '10.0.22000' },
    { release: '10.0.17763' }, { release: '10.0.19044' }, { release: '10.0.19045' },
    { release: 'unknown' }, { preference: 'solid' },
    { reducedTransparency: true },
    { highContrast: true }, { gpuCompositing: 'disabled_software' },
  ]) for (const theme of ['dark', 'bright']) {
    assert.equal(resolveWindowAppearance({ ...input, theme, ...patch }).material, 'none', theme + JSON.stringify(patch));
  }
});

function fixture({ fails = false } = {}) {
  const calls = [], errors = [], captions = [];
  const target = {
    isDestroyed: () => false,
    setBackgroundColor: value => calls.push(['window', value]),
    setTitleBarOverlay: value => captions.push(value),
    contentView: { setBackgroundColor: value => calls.push(['view', value]) },
    setBackgroundMaterial: value => {
      calls.push(['material', value]);
      if (value === 'tabbed' && fails) throw Error('Native backdrop unavailable');
    },
  };
  return { calls, errors, captions, target, controller: new WindowAppearanceController(target, 'win32', error => errors.push(error)) };
}

test('native materials can change independently of the color and respect system restrictions', () => {
  const { controller, calls } = fixture();
  for (const [preference, native] of [['auto','tabbed'], ['mica','mica'], ['acrylic','acrylic'], ['solid','none']]) {
    controller.apply(resolveWindowAppearance({ ...input, preference }), '#214563', '#ffffff');
    assert.deepEqual(calls.filter(([action]) => action === 'material').at(-1), ['material', native]);
    for (const key of ['highContrast','reducedTransparency']) {
      assert.equal(resolveWindowAppearance({ ...input, preference, [key]: true }).material, 'none');
    }
  }
});

test('focus/restore does not repeatedly recreate a material; disabling restores both opaque layers', () => {
  const { calls, controller } = fixture();
  const mica = resolveWindowAppearance(input);
  controller.apply(mica, '#1a1a1a');
  for (let i = 0; i < 20; i++) controller.apply(mica, '#1a1a1a');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.slice(0, 2), [['window', '#00000000'], ['view', '#00000000']]);
  assert.deepEqual(calls[2], ['material', 'tabbed'], 'dark uses Mica Alt');
  controller.apply(resolveWindowAppearance({ ...input, preference: 'solid' }), '#1a1a1a');
  assert.deepEqual(calls.slice(-3), [['material', 'none'], ['window', '#1a1a1a'], ['view', '#1a1a1a']]);
  controller.apply(resolveWindowAppearance({ ...input, theme: 'bright' }), '#f5f3ef');
  assert.deepEqual(calls.at(-1), ['material', 'tabbed'], 'light uses Mica Alt');
});

test('failed native material is reported once and leaves a readable opaque window without reload', () => {
  const { calls, errors, controller, target } = fixture({ fails: true });
  const mica = resolveWindowAppearance(input);
  assert.equal(controller.apply(mica, '#1a1a1a').material, 'none');
  assert.equal(controller.apply(mica, '#1a1a1a').material, 'none');
  assert.equal(errors.length, 1);
  assert.deepEqual(calls.slice(-3), [['material', 'none'], ['window', '#1a1a1a'], ['view', '#1a1a1a']]);
  const count = calls.length;
  target.isDestroyed = () => true;
  controller.apply(mica, '#1a1a1a');
  assert.equal(calls.length, count);
});

test('native captions follow themes and palette edits without recreating the backdrop', () => {
  assert.equal(mainWindowFrameOptions('win32').frame, true);
  assert.equal(mainWindowFrameOptions('win32').titleBarStyle, 'hidden');
  assert.ok(mainWindowFrameOptions('win32').titleBarOverlay);
  const { controller, calls, captions } = fixture();
  const custom = resolveWindowAppearance({ ...input, customTheme: true });
  assert.equal(custom.material, 'mica-alt', 'legacy palette hints do not disable materials');
  controller.apply(custom, '#181818', '#c8b5ee');
  assert.equal(captions.at(-1).symbolColor, '#c8b5ee');
  const count = calls.length;
  controller.apply(custom, '#181818', '#dfc9ff');
  assert.equal(captions.at(-1).symbolColor, '#dfc9ff');
  assert.equal(calls.length, count, 'caption color changes must not reset the native backdrop');
  controller.apply(custom, '#181818', 'var(--text)');
  assert.equal(captions.at(-1).symbolColor, '#eeeeee', 'invalid native colors use the readable base palette');
  controller.apply(resolveWindowAppearance({ ...input, theme: 'bright' }), '#f5f3ef');
  assert.equal(captions.at(-1).symbolColor, '#1e1c1a');
  assert.ok(captions.every(caption => caption.color === '#00000000'), 'native captions retain the themed backdrop');
  assert.ok(captions.every(caption => caption.height === mainWindowFrameOptions('win32').titleBarOverlay.height));
});

test('Reapplying appearance preserves the main window caption and backdrop', () => {
  const { controller, calls, captions } = fixture();
  const appearance = resolveWindowAppearance(input);
  const initial = controller.apply(appearance, '#181818');
  assert.equal(controller.apply(appearance, '#181818'), initial);
  assert.deepEqual(captions.map(caption => caption.height), [32]);
  assert.equal(calls.length, 3);
});
