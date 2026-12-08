import assert from 'node:assert/strict';
import test from 'node:test';
import { restoreNormalBounds } from '../dist-electron/mainWindowPlacement.js';

test('preserves a saved placement across the edge of a connected secondary display', () => {
  const workArea = { x: -1600, y: 0, width: 1600, height: 860 };
  const bounds = { x: -820, y: 75, width: 910, height: 680 };
  const saved = { workArea, bounds: { ...bounds, title: 'ignored' }, maximized: true };
  assert.deepEqual(restoreNormalBounds(saved, workArea), bounds);
});

test('recovers both position and size when the previous display is disconnected', () => {
  const workArea = { x: 1920, y: -300, width: 2560, height: 1400 };
  const bounds = { x: 2150, y: -220, width: 1600, height: 980 };
  const primary = { x: 0, y: 32, width: 1280, height: 768 };
  assert.deepEqual(restoreNormalBounds({ workArea, bounds, maximized: false }, primary), primary);
});

test('keeps the normal size and brings the title bar back after the work area shrinks', () => {
  const workArea = { x: -1920, y: 0, width: 1920, height: 1040 };
  const bounds = { x: -1600, y: 0, width: 850, height: 600 };
  const smaller = { x: -1280, y: 32, width: 1280, height: 720 };
  assert.deepEqual(restoreNormalBounds({ workArea, bounds, maximized: true }, smaller),
    { x: -1280, y: 32, width: 850, height: 600 });
});
