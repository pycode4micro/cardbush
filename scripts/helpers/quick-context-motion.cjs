const assert = require('node:assert/strict');

module.exports = async ({ run, until, window }) => {
  const points = await run(`(() => {
    const area = document.querySelector('.quick-context-ticks').getBoundingClientRect();
    return [...document.querySelectorAll('.quick-context-tick')].filter(node => {
      const r = node.getBoundingClientRect(); return r.top >= area.top && r.bottom <= area.bottom;
    }).slice(1, 5).map(node => {
      const r = node.getBoundingClientRect();
      return { id: node.dataset.turnMessageId, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
  })()`);
  assert.equal(points.length, 4);
  await run(`(() => {
    const first = document.querySelector('[data-turn-message-id="${points[0].id}"]');
    window.contextTickFrames = []; window.contextTickMotionDone = false;
    first.addEventListener('pointerenter', () => {
      const start = performance.now();
      const sample = now => {
        contextTickFrames.push({ time: now - start, width: parseFloat(getComputedStyle(first, '::before').width),
          preview: !!document.querySelector('.turn-hover-preview'),
          unwanted: !!document.querySelector('.quick-context-panel,.global-tooltip') });
        if (now - start < 480) requestAnimationFrame(sample); else contextTickMotionDone = true;
      };
      requestAnimationFrame(sample);
    }, { once: true });
  })()`);
  window.webContents.sendInputEvent({ type: 'mouseMove', x: points[0].x, y: points[0].y });
  await until('contextTickMotionDone', 'single tick expansion');
  const frames = await run('contextTickFrames');
  const settled = frames.filter(frame => frame.time >= 160);
  assert.ok(frames.every(frame => !frame.unwanted), 'no frame paints a click panel or duplicate tooltip');
  assert.ok(frames.filter(frame => frame.time < 180).every(frame=>!frame.preview), 'quick pass does not flash a card');
  assert.ok(frames.at(-1).preview, 'sustained hover opens the preview');
  const finalWidth = settled.at(-1).width;
  assert.ok(settled.every(frame => Math.abs(frame.width - finalWidth) < .1),
    'the hover settles without a second expansion: ' + JSON.stringify(settled));
  assert.ok(finalWidth > 7, 'the hovered stroke still expands');
  for (const point of [points[1], points[2], points[3], points[0]]) {
    await run(`(() => {
      window.contextSwitchFrame = null;
      document.querySelector('[data-turn-message-id="${point.id}"]').addEventListener('pointerenter', () => {
        const start = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          contextSwitchFrame = { id: document.querySelector('.quick-context-tick:hover')?.dataset.turnMessageId,
            current: document.querySelector('.quick-context-tick[aria-describedby]')?.dataset.turnMessageId,
            clear: !document.querySelector('.quick-context-panel, .global-tooltip'), elapsed: performance.now() - start };
        }));
      }, { once: true });
    })()`);
    window.webContents.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
    await until('contextSwitchFrame !== null', 'adjacent tick follows pointer');
    const next = await run('contextSwitchFrame');
    assert.equal(next.id, point.id, 'hover follows the new tick on the next frames: ' + JSON.stringify(next));
    assert.equal(next.current, point.id, 'the preview follows adjacent ticks immediately');
    assert.equal(next.clear, true, 'moving over adjacent ticks never opens a second panel');
  }
  window.webContents.sendInputEvent({ type: 'mouseMove', x: 10, y: 10 });
  await until('!document.querySelector(".turn-hover-preview")', 'leave motion fixture');
  console.log('Context tick motion passed: single expansion, initial delay and immediate preview switching between adjacent ticks.');
};
