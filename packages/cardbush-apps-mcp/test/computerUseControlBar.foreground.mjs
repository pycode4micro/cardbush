// Opt-in only. Requires an idle Windows input desktop. Runtime moves the
// pointer over one disposable WPF window, whose events are checked via IPC.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultAppsRuntimeConfig } from '../dist/config.js';
import { executeComputerUse } from '../dist/plugins/computerUseRuntime.js';
import { computerUsePresentation as overlay } from '../dist/plugins/computerUsePresentation.js';
import { launchDesktopFixture } from './helpers/desktopFixture.mjs';

if (process.platform !== 'win32') throw Error('Windows required');
const scope = 'bar-' + randomUUID();
const config = defaultAppsRuntimeConfig().computerUse.config;
const fixture = launchDesktopFixture({ foregroundBar: true });
try {
  const initial = await fixture.ready;
  const { hwnd } = initial;
  const call = async input => (await executeComputerUse({ hwnd, include_screenshot: false, ...input }, config, undefined, scope)).output;
  const inspect = async () => {
    const state = await fixture.command('inspect');
    if(state.foreground!==hwnd || state.x!==initial.x || state.y!==initial.y)
      console.error('Interrupted', {lostFocus:state.deactivations, reason:overlay.interruption(scope)?.info?.code, bar:!!state.bar.hwnd});
    assert.equal(state.foreground, hwnd, 'test window must retain foreground');
    assert.equal(state.deactivations, 0, 'unexpected focus switch');
    assert.deepEqual([state.x,state.y],[initial.x,initial.y], 'cursor moved or not restored');
    return state;
  };
  const counts = s => [s.presses, s.releases, s.wheelEvents];
  const center = bar => ({ x: bar.left + Math.floor(bar.width / 2), y: bar.top + Math.floor(bar.height / 2) });
  await delay(400);
  await fixture.command('activateFixture');
  await delay(300);
  await inspect();
  await fixture.command('startCounting');
  let state = await call({ action: 'observe' });
  const start = await inspect();
  assert.ok(start.bar.hwnd && start.bar.top > state.bounds.height / 2);
  assert.deepEqual(counts(start), [0,0,0]);
  const act = async input => {
    const before = await inspect();
    assert.equal(before.bar.hwnd, start.bar.hwnd);
    overlay.assertAvailable(scope);
    const request = { ...input, state_id: state.state_id };
    const result = await call(request);
    assert.equal(result.execution, 'dispatched');
    assert.equal(result.pointer_restored, true);
    state = result.observation;
    assert.ok(state?.state_id);
    // A refused replay intentionally revokes the current observation.
    // Exercise it on the last action, after verifying normal state chaining.
    if (input.action === 'scroll') {
      await assert.rejects(call(request), error => error.info?.code === 'stale_state' && error.info.execution === 'not_dispatched');
      console.log('PASS stale scroll rejected before dispatch');
      state = await call({ action: 'observe' });
    }
    const after = await inspect();
    assert.equal(after.bar.hwnd, start.bar.hwnd);
    assert.notEqual(after.bar.top, before.bar.top);
    console.log('PASS', input.action, 'dock', before.bar.top, '->', after.bar.top, 'down/up/wheel', counts(after));
    return after;
  };
  const clicked = await act({ action: 'click', ...center(start.bar) });
  assert.deepEqual(counts(clicked), [1,1,0]);
  // Endpoints are clear but the middle of the drag crosses the entire bar.
  const { left, width } = clicked.bar;
  const { y } = center(clicked.bar);
  const dragged = await act({ action: 'drag', x: left - 30, y, to_x: left + width + 30, to_y: y, steps: 16, duration_ms: 320 });
  assert.deepEqual(counts(dragged), [2,2,0]);
  assert.ok(dragged.movesWithButton > 0);
  const scrolled = await act({ action: 'scroll', ...center(dragged.bar), delta: -1 });
  assert.deepEqual(counts(scrolled), [2,2,1]);
  for (const op of ['status','dragIn','dragOut','confirmStop']) {
    await delay(350);
    overlay.assertAvailable(scope);
    assert.equal(overlay.isPaused(scope), false);
    const before = await inspect();
    await fixture.command(op);
    await delay(350);
    const after = await inspect();
    assert.deepEqual(counts(after), counts(before), op + ' leaked input');
    assert.equal(after.count, 0);
    if (op === 'confirmStop') {
      assert.equal(after.bar.hwnd, 0);
      assert.throws(() => overlay.assertAvailable(scope), e => e.info?.code === 'user_stopped' && e.info.details?.source === 'button');
      await assert.rejects(call({action:'observe'}), e => e.info?.code === 'user_stopped');
    } else {
      overlay.assertAvailable(scope);
      assert.deepEqual(after.bar, before.bar);
    }
    console.log('PASS', op, 'no penetration, focus held, cursor restored');
  }
} finally {
  await overlay.finish(scope).catch(() => {});
  overlay.dispose();
  fixture.close();
}
