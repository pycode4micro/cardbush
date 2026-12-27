const assert = require('node:assert/strict');

module.exports = async ({ run, until, pause }) => {
  await run(`
    window.terminalUiCalls = [];
    window.terminalUiParentRenders = 0;
    window.terminalUiState = 'running';
    window.terminalUiRuntime = { dispose() { throw Error('must not dispose the shared host runtime'); }, client: {
      async terminalControl(input, signal) {
        terminalUiCalls.push({ ...input });
        signal?.throwIfAborted();
        if (input.action === 'stop') terminalUiState = 'stopped';
        return { terminalSessionId: input.terminalSessionId, state: terminalUiState, errorCode: window.terminalUiError, startedAt: new Date(Date.now() - 20000).toISOString(), durationMs: 20000, outputIdleMs: 12000 };
      }
    } };
    window.TerminalUiParent = function() {
      terminalUiParentRenders++;
      return h('div', { id: 'terminal-ui-wrapper', style: { paddingTop: '2200px' } }, h(views.TerminalTaskStatus, {
        sessionId: 'owned-session', terminalSessionId: 'owned-terminal', runtime: terminalUiRuntime, language: 'zh'
      }));
    };
    renderView(h(TerminalUiParent));
  `);
  await until(`Boolean(document.querySelector('.terminal-task-status'))`, 'terminal observer mounted');
  await pause(200);
  assert.equal(await run('terminalUiCalls.length'), 0, 'offscreen details must not poll');
  await run(`document.getElementById('terminal-ui-wrapper').style.paddingTop = '0';`);
  await until(`document.querySelector('.terminal-task-status')?.textContent.includes('后台运行')`, 'visible terminal status read');
  assert.equal(await run(`terminalUiCalls.every(call => call.sessionId === 'owned-session' && call.terminalSessionId === 'owned-terminal')`), true);
  await run(`window.terminalUiNode = document.querySelector('.terminal-task-status'); window.terminalUiBefore = terminalUiNode.textContent; window.terminalUiRenderCount = terminalUiParentRenders;`);
  await pause(1300);
  assert.equal(await run('terminalUiParentRenders === terminalUiRenderCount'), true, 'local clock must not rerender the parent transcript');
  assert.equal(await run(`terminalUiNode === document.querySelector('.terminal-task-status')`), true, 'clock updates preserve the element');
  assert.notEqual(await run('terminalUiNode.textContent'), await run('terminalUiBefore'), 'elapsed time advances locally');
  await run(`document.querySelector('.terminal-task-status button').click();`);
  await until(`document.querySelector('.terminal-task-status')?.textContent.includes('已停止')`, 'human stop reflected');
  assert.equal(await run(`terminalUiCalls.filter(call => call.action === 'stop').length`), 1);
  const reads = await run('terminalUiCalls.length');
  await pause(3200);
  assert.equal(await run('terminalUiCalls.length'), reads, 'completed tasks stop polling');
  await run(`
    window.receiptDetail = (id, result, name='terminal_exec') => {
      const execution = views.runtimeHistoryToolExecution({ toolCall:{id,name,argumentsText:'{}'},
        outcome:'returned', result, turnId:'receipt-turn', recordedAt:'2026-12-26T00:00:00Z', ordinal:0, round:1,
        workspaceChanges:[], actionManifest:{owner:'runtime_workspace',operation:'terminal.execute'} });
      const executions = id==='batch:child:0'
        ? [{...execution,id:'batch',name:'exec',summary:'Batch',metadata:{}},execution] : [execution];
      const host = { id:'test',sessionId:'owned-session',runtime:terminalUiRuntime,plugins:[],pluginCommands:[] };
      renderView(h(views.ConversationHostContext.Provider,{value:host},
        h(views.ToolExecutionBlock, {executions, language:'zh', active:false,
          message:{id:'receipt-'+id,turnId:'receipt-turn',role:'assistant',content:''},onRevertChangeReport:async()=>{}})));
    };
    window.receiptData = { state:'exited',exitCode:0,stdout:'\\x1b[32;1mFullName\\x1b[0m\\r\\nfile.txt',
      stderr:'',terminalSessionId:'hidden-session',durationMs:30016,task_id:'hidden-id',completion_notification:true };
  `);
  const open = async (id, result) => {
    await run(`receiptDetail("${id}", ${result})`);
    await until('!!document.querySelector(".tool-execution-summary")','command row available');
    await run('document.querySelector(".tool-execution-summary[aria-expanded=false]")?.click()');
    await until(`!!document.querySelector('[data-execution-id="${id}"] .tool-execution-row')`,'matching command details available');
    await run(`document.querySelector('[data-execution-id="${id}"] .tool-execution-row').click()`);
    await until(`!!document.querySelector('[data-execution-id="${id}"] .tool-execution-body')`,'command detail mounted');
    assert.doesNotMatch(await run('document.querySelector(".tool-execution-body").textContent'),/hidden-id|hidden-session|durationMs|completion_notification/);
  };
  await open('clean', 'receiptData');
  assert.equal(await run('document.querySelector(".tool-execution-output").textContent'), 'FullName\r\nfile.txt');
  await open('quiet', '{...receiptData,stdout:""}');
  assert.equal(await run('!!document.querySelector(".tool-execution-output,.tool-output-actions")'),false,'no output box or copy actions for an empty receipt');
  await open('error', '{...receiptData,exitCode:1,stderr:"missing file",stderrTruncated:true}');
  assert.match(await run('document.querySelector(".tool-execution-error").textContent'),/code 1/);
  assert.match(await run('document.querySelector(".tool-execution-output").textContent'),/file.txt\nmissing file/);
  assert.match(await run('document.querySelector(".tool-execution-body").textContent'),/已截断/);
  await open('batch:child:0', '{...receiptData,state:"running",exitCode:null,terminalSessionId:"owned-terminal"}');
  await until('document.querySelector(".tool-batch-steps .terminal-task-status")?.textContent.includes("已停止")',
    'nested background command keeps the live status without its receipt JSON');
  assert.equal(await run('document.querySelector(".tool-batch-steps .tool-execution-output").textContent'), 'FullName\r\nfile.txt');
  await run('renderView(null)');
  for (const [code, language, label] of [
    ['terminal_runtime_shutdown', 'zh', '应用关闭时未收到退出结果'],
    ['terminal_runtime_interrupted', 'en', 'No exit result found after restart'],
    ['resource_memory_pressure', 'zh', '系统可用内存不足'],
    ['resource_memory_limit', 'en', 'exceeding its memory limit'],
    ['resource_disk_pressure', 'zh', '磁盘空间不足'],
  ]) {
    await run(`window.terminalUiState = 'failed'; window.terminalUiError = '${code}';
      renderView(h(views.TerminalTaskStatus, { key: '${code}', sessionId: 'owned-session', terminalSessionId: 'owned-terminal',
        runtime: terminalUiRuntime, language: '${language}' }));`);
    await until(`document.querySelector('.terminal-task-status')?.textContent.includes('${label}')`, code);
    assert.equal(await run("document.querySelectorAll('.terminal-task-status button').length"), 0);
  }
  await run('renderView(null); delete window.terminalUiError');
  console.log('Terminal task UI passed: offscreen pause, owned status, stable parent/DOM, local clock, human stop and observer cleanup.');
};
