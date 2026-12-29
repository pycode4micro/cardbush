const assert = require('node:assert/strict');
const { uiText } = require('@cardbush/platform/i18n');
const fs = require('node:fs/promises');
const path = require('node:path');

module.exports = async ({ run, until, pause, window, root }) => {
  await run(`window.guidanceOriginal = { props: { ...chatProps }, theme: window.viewTheme }; void 0;`);
  try {
    for (const [theme, anchor] of ['theme-dark', 'theme-bright'].flatMap(theme =>
      ['guide-seal', 'interrupted-empty-request'].map(anchor => [theme, anchor]))) {
      await run(`
        window.viewTheme = ${JSON.stringify(theme)};
        window.guidanceFixture = [
          { id: 'guide-original', role: 'user', content: 'Check the audio', sequence: 1 },
          { id: 'guide-diagnosis', role: 'assistant', content: 'First, measure the audio.', sequence: 2 },
          { id: 'guide-explanation', role: 'assistant', content: 'The diagnosis is ready.', sequence: 3 },
          { id: 'guide-seal', role: 'assistant', content: '', sequence: 4,
            toolExecutions: [{ id: 'guide-edit', name: 'edit_file', state: 'completed', success: true,
              summary: 'Edit analysis', output: '', durationMs: 1, turnId: 'guide-turn',
              createdAt: '2026-09-15T10:00:03Z', assistantMessageId: 'guide-seal', contentOffset: 0,
              metadata: { kind: 'file_change',
                workspaceChanges: [{ change_id: 'guide-file', path: 'analysis.ps1', status: 'modified',
                  additions: 26, deletions: 0, metadata: { diff: '@@ -0,0 +1,1 @@\\n+check' } }] } }] },
          { id: 'guide-user', role: 'user', content: 'Could the plugin be the cause?', sequence: 3,
            metadata: { turn_guidance: true, guidance_delivery: 'pending' } },
        ].map(message => ({ ...message, turnId: 'guide-turn', conversationId: 'guide-session',
          createdAt: '2026-09-15T10:00:0' + message.sequence + 'Z' }));
        window.showGuidanceFixture = (status = 'streaming') => {
          const messages = guidanceFixture.map(message => message.role !== 'assistant' || message.metadata?.segment_boundary
            ? message : { ...message, status });
          updateChat({ activeConversationId: 'guide-session', messages,
            sending: status === 'streaming', stopping: false, activeTurnId: status === 'streaming' ? 'guide-turn' : '',
            loading: false, historyLoading: false, error: null, draft: '',
            pendingInteraction: null, changeReports: [] });
        };
        window.guidanceToolMessage = guidanceFixture.find(message => message.id === 'guide-seal');
        guidanceToolMessage.toolExecutions.push({
          ...guidanceToolMessage.toolExecutions[0], id: 'guide-images', name: 'view_image',
          summary: 'Check three frames', metadata: {}, artifacts: [0,1,2].map(index => {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 64;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = ['teal', 'orange', 'purple'][index];
            ctx.fillRect(0, 0, 64, 64);
            return { id: 'frame-' + index, type: 'image', name: index + '.png', path: canvas.toDataURL() };
          }),
        });
        guidanceFixture = guidanceFixture.filter(message => message.id !== 'guide-seal');
        window.guidancePendingFrames = [];
        window.samplePendingGuidance = () => {
          const rows = [...document.querySelectorAll('.message-row')];
          const guideIndex = rows.findIndex(row => row.textContent.includes('Could the plugin be the cause?'));
          const replyIndex = rows.findIndex(row => row.textContent.includes('The diagnosis is ready.'));
          if (guideIndex >= 0 && replyIndex >= 0) guidancePendingFrames.push({
            guideIndex, replyIndex,
            gap: rows[guideIndex].getBoundingClientRect().top - rows[replyIndex].getBoundingClientRect().bottom,
          });
          window.guidancePendingFrame = requestAnimationFrame(samplePendingGuidance);
        };
        showGuidanceFixture();
        samplePendingGuidance();
      `);
      await until("document.querySelector('.message-list')?.textContent.includes('The diagnosis is ready.')", 'pre-guidance narration');
      await until("document.querySelector('.guidance-activity')?.textContent.includes('Sending guidance')", 'immediate agent-side sending feedback');
      assert.equal(await run("document.querySelectorAll('.user-bubble .guidance-delivery-status').length"), 0);
      await pause(100);
      await run(`
        guidanceFixture = guidanceFixture.map(message => message.id === 'guide-user'
          ? { ...message, status: 'queued', metadata: { ...message.metadata, guidance_delivery: 'queued' } }
          : message);
        guidanceFixture.push(guidanceToolMessage);
        showGuidanceFixture();
      `);
      await until("!!document.querySelector('[data-message-id=guide-seal]')", 'new tool round while guidance is queued');
      await until("document.querySelectorAll('.loop-image-previews .tool-image-thumbnail img').length === 3", 'inline images before handoff');
      const inlineProcess = `(() => {
        const row = document.querySelectorAll('.message-row')[1];
        const summary = row.querySelector('.tool-execution-summary');
        const images = [...row.querySelectorAll('.loop-image-previews .tool-image-thumbnail img')];
        return { title: summary?.textContent.trim(), visible: images.filter(img => img.getClientRects().length).length,
          histories: row.querySelectorAll('.assistant-completed-summary').length };
      })()`;
      const before = await run(inlineProcess);
      assert.ok(before.title && before.visible === 3 && before.histories === 0, JSON.stringify(before));
      await until("document.querySelector('.guidance-activity')?.textContent.includes('Waiting for the current step')", 'queued activity');
      await pause(200);
      const pendingFrames = await run('cancelAnimationFrame(guidancePendingFrame); guidancePendingFrames');
      assert.ok(pendingFrames.length > 0);
      assert.ok(pendingFrames.every(frame => frame.replyIndex === 1 && frame.guideIndex === 2 &&
        frame.gap >= 0 && frame.gap < 80),
      'queued guidance stays below prior output in every rendered frame: ' + JSON.stringify(pendingFrames));
      await fs.writeFile(path.join(root, 'tmp/chat-guidance-queued-' + theme + '.png'), (await window.capturePage()).toPNG());
      // A persisted receipt can arrive before the assistant-segment boundary.
      // Both rows then belong to the same Turn, but only the actual running
      // assistant should subscribe to its live reasoning.
      await run(`
        guidanceFixture = guidanceFixture.map(message => message.id === 'guide-user'
          ? { ...message, sequence: 5, status: 'sent', metadata: { ...message.metadata, guidance_delivery: 'sent' } }
          : message);
        showGuidanceFixture();
        updateChat({ thinkingVisible: true, selectedModel: 'deepseek-v4' });
      `);
      await until("!!document.querySelector('.guidance-activity[data-guidance-state=sent]')", 'receipt before boundary');
      await run(`window.dispatchEvent(new CustomEvent('cardbush:thinking', { detail: {
        sessionId: 'guide-session', turnId: 'guide-turn', id: 'before-boundary-reasoning', phase: 'delta',
        delta: 'seedance_create_task '.repeat(30) + 'guidance_live_tail'
      } })); void 0;`);
      await until("[...document.querySelectorAll('.assistant-thinking-process')].some(row => row.textContent.includes('guidance_live_tail'))", 'reasoning before boundary');
      assert.equal(await run("[...document.querySelectorAll('.assistant-thinking-process')].filter(row => row.textContent.includes('guidance_live_tail')).length"), 1,
        'a guidance receipt must not mirror live reasoning above and below the user message');
      assert.equal(await run("document.querySelector('.guidance-activity .turn-thinking-detail')?.getAttribute('open')"), null);
      await run(`window.dispatchEvent(new CustomEvent('cardbush:thinking', { detail: {
        sessionId: 'guide-session', turnId: 'guide-turn', id: 'before-boundary-reasoning', phase: 'end'
      } })); void 0;`);
      await run(`
        guidancePendingFrames = [];
        samplePendingGuidance();
        // Simulate progress arriving immediately after the UI commits the
        // handoff, before a later timer or animation frame can hide races.
        window.guideHandoffReady = false;
        (() => {
          const observer = new MutationObserver(() => {
            const target = document.querySelector('.guidance-activity[data-guidance-state=sent]');
            if (!target?.textContent.includes('Continuing')) return;
            observer.disconnect();
            window.guideHandoffReady = true;
            window.dispatchEvent(new CustomEvent('cardbush:thinking', { detail: {
              sessionId: 'guide-session', turnId: 'guide-turn', id: 'guide-reasoning',
              phase: 'delta', delta: 'Checking the resource limits.'
            } }));
          });
          observer.observe(document.querySelector('.message-list'), { subtree: true, childList: true, characterData: true });
        })();
        guidanceFixture = views.applyAssistantSegmentBoundary({ 'guide-session': guidanceFixture },
          'guide-session', 'guide-diagnosis', { kind: 'loop_transition', reason: 'turn_guidance_applied',
            messageId: '', turnId: 'guide-turn', previousAssistantMessageId: ${JSON.stringify(anchor)},
            guidanceMessageId: 'guide-user', sequence: 5 })['guide-session'];
        showGuidanceFixture();
        updateChat({ thinkingVisible: true });
      `);
      await until("window.guideHandoffReady", 'applied guidance has a reply-area placeholder before model output');
      await until("document.querySelector('.guidance-activity')?.textContent.includes('Checking the resource limits.')", 'reasoning is visible without assistant text');
      await run(`window.dispatchEvent(new CustomEvent('cardbush:thinking', { detail: {
        sessionId: 'guide-session', turnId: 'guide-turn', id: 'guide-reasoning', phase: 'delta',
        delta: ' long_unbroken_tool_identifier'.repeat(45) + '。下一轮仍需等待确认。'
      } })); void 0;`);
      await until("document.querySelector('.guidance-activity small')?.textContent.includes('下一轮')", 'long reasoning preview');
      const assertThinkingBounds = async () => {
        const geometry = await run(`(()=>{
          const row=document.querySelector('.guidance-activity'), detail=row.querySelector('.turn-thinking-detail');
          const summary=detail.querySelector('summary'), small=summary.querySelector('small');
          const box=row.getBoundingClientRect(), content=detail.getBoundingClientRect();
          return {rowWidth:box.width,detailWidth:content.width,inside:content.left>=box.left-1&&content.right<=box.right+1,
            summaryOverflow:summary.scrollWidth-summary.clientWidth, previewOverflow:small.scrollWidth-small.clientWidth,
            ellipsis:getComputedStyle(small).textOverflow};
        })()`);
        assert.equal(geometry.inside, true, JSON.stringify(geometry));
        assert.ok(geometry.summaryOverflow <= 1, JSON.stringify(geometry));
        assert.ok(geometry.previewOverflow > 0, 'long preview is clipped rather than widening the row');
        assert.equal(geometry.ellipsis, 'ellipsis');
      };
      await assertThinkingBounds();
      await run("document.querySelector('.guidance-activity summary').click(); void 0;");
      await until("!!document.querySelector('.guidance-activity .turn-thinking-content')", 'reasoning expands');
      assert.ok(await run("document.querySelector('.guidance-activity .turn-thinking-content').textContent.includes('Checking the resource limits.')"), 'full reasoning is retained');
      assert.ok(await run("(()=>{const content=document.querySelector('.guidance-activity .turn-thinking-content');return content.scrollWidth-content.clientWidth<=1})()"), 'expanded text wraps inside the track');
      await run("document.querySelector('.guidance-activity summary').click(); document.querySelector('.chat-panel').style.width='340px'; void 0;");
      await pause(80);
      await assertThinkingBounds();
      await run("document.querySelector('.chat-panel').style.width=''; void 0;");
      await pause(150);
      await fs.writeFile(path.join(root, 'tmp/chat-guidance-thinking-' + theme + '.png'), (await window.capturePage()).toPNG());
      await run('updateChat({ thinkingVisible: false });');
      await until("document.querySelector('.guidance-activity')?.textContent.includes('Continuing') && !document.querySelector('.guidance-activity').textContent.includes('Checking the resource limits.')", 'activity remains when reasoning display is disabled');
      await run('updateChat({ stopping: true });');
      await until("document.querySelector('.guidance-activity')?.textContent.includes('Stopping')", 'stopping remains visible');
      await run(`
        guidanceFixture.push({ id: 'guide-after', role: 'assistant', content: 'Continue with the plugin diagnosis.',
          sequence: 6, createdAt: '2026-09-15T10:00:06Z', turnId: 'guide-turn', conversationId: 'guide-session' });
        showGuidanceFixture();
      `);
      await until("document.querySelector('.message-row.streaming')?.textContent.includes('Continue with the plugin diagnosis.')", 'post-guidance response');
      assert.equal(await run("document.querySelectorAll('.guidance-activity,.guidance-delivery-status').length"), 0, 'real assistant output replaces the waiting row');
      await run(`window.dispatchEvent(new CustomEvent('cardbush:thinking', { detail: {
        sessionId: 'guide-session', turnId: 'guide-turn', id: 'after-guidance-reasoning', phase: 'delta', delta: 'new-tail-only'
      } })); void 0;`);
      // Re-enable reasoning after the explicit-off and stopping checks above.
      await run("updateChat({ thinkingVisible: true }); void 0;");
      await pause(30);
      await run(`window.dispatchEvent(new CustomEvent('cardbush:thinking', { detail: {
        sessionId: 'guide-session', turnId: 'guide-turn', id: 'after-guidance-reasoning', phase: 'delta', delta: 'new-tail-only'
      } })); void 0;`);
      await until("[...document.querySelectorAll('.assistant-thinking-process')].filter(row=>row.textContent.includes('new-tail-only')).length===1", 'real assistant owns the only live tail after handoff');
      const rows = await run("[...document.querySelectorAll('.message-row')].map(row => row.textContent)");
      assert.equal(rows.length, 4);
      assert.ok(rows[1].includes('First, measure the audio.') && rows[1].includes('The diagnosis is ready.'));
      assert.deepEqual(await run(inlineProcess), before, 'the original tool title and three thumbnails remain above the follow-up');
      assert.equal(await run("document.querySelectorAll('[data-execution-id=guide-edit]').length"), 0, 'raw tool details stay on demand');
      assert.ok(rows[2].includes('Could the plugin be the cause?'));
      assert.ok(!rows[3].includes('First, measure the audio.') && !rows[3].includes('The diagnosis is ready.'));
      await pause(120);
      const appliedFrames = await run('cancelAnimationFrame(guidancePendingFrame); guidancePendingFrames');
      assert.ok(appliedFrames.length > 0 && appliedFrames.every(frame => frame.replyIndex === 1 && frame.guideIndex === 2 && frame.gap >= 0),
        'applying guidance must not move earlier output below it: ' + anchor + ' ' + JSON.stringify(appliedFrames));
      assert.equal(await run("document.querySelectorAll('.turn-artifacts-trigger').length"), 0,
        'applied guidance must not display a terminal changed-files summary');
      await fs.writeFile(path.join(root, 'tmp/chat-guidance-' + theme + '.png'), (await window.capturePage()).toPNG());
      for (const status of ['completed', 'stopped']) {
        await run(`showGuidanceFixture('${status}');`);
        await until("document.querySelectorAll('.turn-artifacts-trigger').length === 1", status + ' shows one turn summary');
        assert.deepEqual(await run(inlineProcess), before, status + ' preserves the earlier inline process');
        assert.equal(await run("document.querySelector('.turn-artifacts-trigger').closest('[data-message-id]').dataset.messageId"), 'guide-after');
        await pause(250);
        await run("if(document.querySelector('.turn-artifacts-trigger').getAttribute('aria-expanded')!=='true') document.querySelector('.turn-artifacts-trigger').click(); void 0");
        await until("document.querySelector('.turn-artifacts-popover')?.matches(':popover-open')", 'turn artifacts open');
        assert.ok(await run("document.querySelector('.turn-artifacts-popover').textContent.includes('analysis.ps1')"),
          'terminal summary includes file changes made before guidance');
      }
      await run("showGuidanceFixture('failed');");
      await pause();
      assert.equal(await run("document.querySelectorAll('.turn-artifacts-trigger').length"), 0);
    }
    await run(`
      guidanceFixture = guidanceFixture.filter(message => message.id !== 'guide-after').map(message => message.id === 'guide-user'
        ? { ...message, status: 'failed', metadata: { ...message.metadata, guidance_delivery: 'failed' } } : message);
      window.guideRetries = [];
      showGuidanceFixture('completed');
      updateChat({ guidanceAvailable: true, onRetryGuidance: async message => { guideRetries.push(message.id); } });
    `);
    await until("!!document.querySelector('.guidance-activity .guidance-retry-button')", 'failed guidance retains an agent-side retry');
    await run("document.querySelector('.guidance-retry-button').click(); void 0;");
    assert.deepEqual(await run('guideRetries'), ['guide-user']);
    assert.equal(await run("document.querySelectorAll('.user-bubble .guidance-retry-button').length"), 0);

    // Reopen a completed turn with a progress check, a wait interrupted by
    // guidance, and a separate final process. Only the final process folds.
    await run(`
      (() => {
        const turnId = 'fold-turn', conversationId = 'fold-session';
        const row = (sequence, role, content, extra = {}) => ({
          id: 'fold-' + sequence, turnId, conversationId, sequence, role, content,
          createdAt: '2026-09-15T10:00:0' + sequence + 'Z', status: 'completed', ...extra,
        });
        const step = (sequence, name) => {
          const message = row(sequence, 'assistant', '');
          return { ...message, toolExecutions: [{ id: 'step-' + sequence, turnId, name,
            state: 'completed', success: true, summary: name, output: '', durationMs: 1,
            metadata: {}, createdAt: message.createdAt, assistantMessageId: message.id,
            contentOffset: 0, contentOffsetExplicit: true }] };
        };
        const timing = { cardbush_turn_duration_ms: 1928435 };
        updateChat({ activeConversationId: conversationId, sending: false, activeTurnId: '', messages: [
          row(1, 'user', 'Check progress'),
          { ...step(3, 'wait'), loopHistory: [step(2, 'terminal_poll')],
            metadata: { ...timing, segment_boundary: 'turn_guidance' } },
          row(4, 'user', 'Still working?', { metadata: { turn_guidance: true, guidance_delivery: 'sent' } }),
          row(6, 'assistant', 'Here is the latest progress.', { loopHistory: [step(5, 'terminal_poll')],
            metadata: { ...timing, transcript_kind: 'assistant_final' } }),
        ] });
      })();
    `);
    await until("document.querySelector('.message-list')?.textContent.includes('Here is the latest progress.')", 'reopened turn');
    const processHeaders = ".message-list .assistant-completed-summary";
    const visibleSteps = "[...document.querySelectorAll('.message-list [data-execution-id]')].map(el => el.dataset.executionId)";
    const headers = await run(`[...document.querySelectorAll('${processHeaders}')].map(el => el.textContent.trim())`);
    assert.equal(headers.length, 1);
    assert.ok(headers[0].includes('32m 8s'), 'only the final process reports total time');
    const beforeGuide = "[...document.querySelectorAll('.message-row')][1]";
    assert.equal(await run(`${beforeGuide}.querySelectorAll('.tool-execution-summary').length`), 1,
      'the interrupted wait stays with the preceding check');
    assert.equal(await run(`${beforeGuide}.querySelector('.tool-execution-label').textContent`),
      uiText('en')('toolExecutionState.confirm_background_task_status'));
    assert.deepEqual(await run(visibleSteps), [], 'tool details are still lazy');
    await run(`${beforeGuide}.querySelector('.tool-execution-summary').click(); void 0;`);
    await until("!!document.querySelector('[data-execution-id=step-3]')", 'one click exposes the interrupted wait');
    assert.deepEqual(await run(visibleSteps), ['step-3', 'step-2'],
      'the tool tree keeps its newest-first order without later calls');
    await run(`${beforeGuide}.querySelector('.tool-execution-summary').click(); void 0;`);
    await until("!document.querySelector('[data-execution-id=step-3]')", 'pre-guidance details close');
    assert.deepEqual(await run(visibleSteps), []);
    await run(`document.querySelector('${processHeaders}').click(); void 0;`);
    await until("!!document.querySelector('.assistant-loop-history')", 'final process opens independently');
    assert.equal(await run(`${beforeGuide}.querySelector('.tool-execution-summary').getAttribute('aria-expanded')`), 'false');

    // A single tool message has no loopHistory. Handing off must not replace
    // its mounted controls or reset an explicit choice on either disclosure.
    await run(`
      guidanceFixture = [guidanceFixture[0], guidanceToolMessage];
      showGuidanceFixture();
    `);
    await until("!!document.querySelector('[data-message-id=guide-seal] .loop-image-previews')", 'single active segment');
    await run(`
      window.firstInlineTool = document.querySelector('[data-message-id=guide-seal] .tool-execution-summary');
      if (firstInlineTool.getAttribute('aria-expanded') !== 'true') firstInlineTool.click();
      document.querySelector('[data-message-id=guide-seal] .loop-preview-summary').click();
    `);
    await until("!!document.querySelector('[data-execution-id=guide-edit]') && !!document.querySelector('.loop-preview-summary[aria-expanded=false]')",
      'manual detail and preview choices');
    await run(`
      window.appendFollowUp = (sequence, next) => {
        const previous = guidanceFixture.pop();
        const sent = { turn_guidance: true, guidance_delivery: 'sent' };
        guidanceFixture.push(
          { ...previous, status: 'completed', metadata: { segment_boundary: 'turn_guidance' } },
          { ...guidanceFixture[0], id: 'note-' + sequence, sequence, content: 'Follow-up ' + sequence, metadata: sent },
          { ...guidanceToolMessage, id: 'next-' + sequence, sequence: sequence + 1, ...next });
        showGuidanceFixture();
      };
      appendFollowUp(5, { toolExecutions: [{ ...guidanceToolMessage.toolExecutions[0], id: 'second-wait',
        assistantMessageId: 'next-5', name: 'wait', metadata: {} }] });
    `);
    await until("!!document.querySelector('[data-message-id=next-5] .tool-execution-summary')", 'first appended tool');
    await run("appendFollowUp(7, { content: 'Latest reply', toolExecutions: [] })");
    await until("!!document.querySelector('[data-message-id=next-7] .assistant-message-content')", 'second appended reply');
    assert.deepEqual(await run(`[...document.querySelectorAll('.message-list [data-message-id]')].map(el => el.dataset.messageId)`),
      ['guide-original', 'guide-seal', 'note-5', 'next-5', 'note-7', 'next-7'], 'each update keeps its original place');
    assert.ok(await run("firstInlineTool.isConnected && firstInlineTool.getAttribute('aria-expanded') === 'true'"),
      'the same expanded tool remains mounted');
    assert.equal(await run("document.querySelector('.loop-preview-summary').getAttribute('aria-expanded')"), 'false');
    assert.equal(await run("document.querySelectorAll('.tool-execution-summary').length"), 2);
    assert.equal(await run("document.querySelectorAll('.assistant-completed-summary').length"), 0);
  } finally {
    await run('cancelAnimationFrame(window.guidancePendingFrame); viewTheme = guidanceOriginal.theme; updateChat(guidanceOriginal.props);');
  }
  console.log('Guidance rendering passed: one reasoning owner before/after handoff, bounded previews and expanded text at normal/narrow widths in both themes, stable anchors, and completion/Stop-only file summaries.');
};
