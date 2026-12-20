const assert = require('node:assert/strict');
const { join, resolve } = require('node:path');
const { writeFileSync } = require('node:fs');
const { app, BrowserWindow } = require('electron');
const directory = resolve(process.argv[2]);
app.disableHardwareAcceleration();
app.setPath('userData', join(directory, 'profile'));
const deadline = setTimeout(() => { console.error('Run status UI timed out'); app.exit(1); }, 20_000);
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 780, height: 330,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  window.webContents.on('console-message', event => {
    if (event.level === 'error') console.error('Renderer:', event.message);
  });
  const read = script => window.webContents.executeJavaScript(script).catch(error => { throw new Error(`Renderer assertion failed: ${script}`, { cause: error }); });
  const until = async script => {
    const end = Date.now() + 6000;
    while (!(await read(script))) {
      if (Date.now() > end) throw new Error(`Condition timed out: ${script}; body=${await read('document.body.innerText')}`);
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  };
  try {
    await window.loadFile(join(directory, 'index.html'));
    await until('document.querySelector(".assistant-run-header") && document.body.innerText.includes(window.fixtureNarration)');
    assert.equal(await read('window.checks'), 0, 'active Turn must not poll MCP activation');
    const text = await read('document.body.innerText');
    assert.match(text, /正在后台连接或等待工具生效/);
    const measure = () => read(`(() => {
      const header = document.querySelector('.assistant-run-header');
      const body = [...document.querySelectorAll('.assistant-bubble p')].find(item => item.textContent === window.fixtureNarration);
      return { height: header.getBoundingClientRect().height, bodyTop: body.getBoundingClientRect().top,
        children: header.children.length, text: header.textContent };
    })()`);
    for (const [width, language] of [[780, 'zh'], [460, 'en']]) {
      window.setSize(width, 600);
      await read(`window.renderFixture(true, 'idle', ${JSON.stringify(language)})`);
      await until(`document.querySelector('.app').dataset.phase === 'idle' && document.querySelector('.app').dataset.language === ${JSON.stringify(language)}`);
      const baseline = await measure();
      for (const phase of ['running', 'waiting', 'background', 'settled', 'mixed']) {
        await read(`window.renderFixture(true, ${JSON.stringify(phase)}, ${JSON.stringify(language)})`);
        await until(`document.querySelector('.app').dataset.phase === ${JSON.stringify(phase)}`);
        const current = await measure();
        assert.equal(current.height, baseline.height, `${phase}: tool updates must not add a header row`);
        assert.equal(current.bodyTop, baseline.bodyTop, `${phase}: tool updates must not move preceding narration`);
        assert.equal(current.children, 2, 'header contains only timing and divider, without an activity placeholder');
        assert.doesNotMatch(current.text, /terminal_exec|工具执行中|tools executing|最近工具|Last tool event|后台终端|Background terminals/);
        assert.ok(await read('document.querySelector(".tool-execution-summary")'), `${phase}: tool records remain in the transcript`);
        if (phase === 'waiting' || phase === 'mixed') {
          assert.match(await read('document.querySelector(".tool-execution-summary").textContent'), /等待授权|Awaiting permission/);
        }
      }
    }
    assert.equal(await read('window.checks'), 0, 'tool status changes must not start MCP polling');
    assert.ok(await read('document.documentElement.scrollWidth <= window.innerWidth'), 'status text must wrap inside a narrow conversation');
    await new Promise(resolve => setTimeout(resolve, 150));
    writeFileSync(resolve('tmp/run-status-active.png'), (await window.webContents.capturePage()).toPNG());
    await read('window.renderFixture(false)');
    await until('document.body.innerText.includes("已连接，工具列表已获取")');
    assert.equal(await read('window.checks'), 2, 'bounded observation follows pending to connection after Turn end');
    assert.equal(await read('document.querySelector(".assistant-run-activity")'), null);
    await new Promise(resolve => setTimeout(resolve, 150));
    writeFileSync(resolve('tmp/run-status-connected.png'), (await window.webContents.capturePage()).toPNG());
    // A queued retry must be cancelled on unmount.
    await read('window.renderFixture(true)');
    await until('document.body.innerText.includes("正在后台连接或等待工具生效")');
    await read('window.fixtureSnapshot = () => ({protocol:"bush.mcp_snapshot_result.v1",snapshotId:"fixture",revision:1,pendingRevision:2,applicationState:"pending",servers:[]}); window.renderFixture(false)');
    await until('window.checks === 3');
    await read('window.unmountFixture()');
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(await read('window.checks'), 3, 'unmount cancels queued observation');
    assert.ok(await read('window.aborts > 0'));
    window.setSize(460, 420);
    await read('window.renderFailure("zh")');
    await until('document.querySelector(".assistant-failure-notice small")?.textContent.includes("工具名称重复")');
    assert.equal(await read('document.querySelector(".assistant-failure-notice .conversation-status-summary").ariaExpanded==="true"'), false);
    await until('document.querySelector(".assistant-failure-notice .runtime-status-action svg")');
    assert.equal(await read('document.querySelector(".assistant-failure-notice .runtime-status-action").getAttribute("aria-label")'), '重新生成');
    assert.equal(await read('document.querySelectorAll("button[title=重新生成]").length'), 1, 'the existing action moves into the capsule');
    await read('document.querySelector(".assistant-failure-notice .runtime-status-action").click()');
    await until('window.retryTurn === "retry-turn"');
    assert.equal(await read('document.querySelector(".assistant-failure-notice .conversation-status-summary").ariaExpanded'), 'false');
    writeFileSync(resolve('tmp/run-status-collapsed-zh.png'), (await window.webContents.capturePage()).toPNG());
    assert.equal(await read('document.querySelector(".assistant-failure-notice").innerText.includes("工具名称重复")'), false);
    assert.ok(await read('document.querySelector(".assistant-failure-notice").getBoundingClientRect().height <= 30'), 'visible diagnostic must fit a single line');
    assert.equal(await read('document.querySelector(".assistant-failure-notice small").textContent.includes("Tool names")'), false);
    await read('document.querySelector(".assistant-failure-notice .conversation-status-summary").click()');
    assert.equal(await read('document.querySelector(".assistant-failure-notice .conversation-status-summary").ariaExpanded==="true"'), true);
    assert.equal(await read('document.querySelector(".assistant-failure-notice").innerText.includes("工具名称重复")'), true);
    assert.match(await read('document.querySelector(".assistant-failure-notice .conversation-status-details pre").textContent'), /400 Tool names must be unique\./);
    assert.ok(await read('document.documentElement.scrollWidth <= window.innerWidth'), 'expanded diagnostics must fit a narrow conversation');
    await new Promise(resolve => setTimeout(resolve, 100));
    writeFileSync(resolve('tmp/run-status-failure-zh.png'), (await window.webContents.capturePage()).toPNG());
    await read('window.renderFailure("en")');
    await until('document.querySelector(".assistant-failure-notice small")?.textContent.includes("Duplicate tool names")');
    await read('window.renderFailure("en", { sending: true })');
    await until('document.querySelector(".conversation-status-capsule .runtime-status-action")?.disabled === true');
    await read('window.renderFailure("en", { readOnlyActions: true })');
    await until('document.querySelector(".conversation-status-capsule") && !document.querySelector(".conversation-status-capsule .runtime-status-action")');
    assert.equal(await read('document.querySelector(".conversation-status-summary").disabled'), false, 'read-only viewers can still inspect diagnostics');
    for (const history of [false, true]) {
      await read(`window.renderStopped("zh", "peer_coordination_turn_limit", ${history})`);
      await until(`document.querySelector('.app[data-history="${history}"]') && document.body.innerText.includes("Last step")`);
      assert.equal(await read('document.querySelectorAll(".assistant-stop-notice").length'), 1);
      assert.match(await read('document.querySelector(".assistant-stop-notice").innerText'), /自动协调轮次上限/);
      assert.equal(await read('document.querySelector(".assistant-stop-notice .runtime-status-action")'), null);
      await read('document.querySelector(".assistant-stop-notice .conversation-status-summary").click()');
      await until('document.querySelector(".assistant-stop-notice").innerText.includes("peer_coordination_turn_limit")');
      assert.ok(await read('document.documentElement.scrollWidth <= window.innerWidth'));
      await read(`window.renderStopped("en", "runtime_restart_interrupted", ${history}, true)`);
      await until('document.querySelector(".assistant-stop-notice")?.innerText.includes("restart")');
      await read(`window.renderStopped("zh", "turn_stop_requested", ${history}, true)`);
      await until('document.querySelector(".app")?.dataset.fixture === "turn_stop_requested"');
      assert.equal(await read('document.querySelector(".assistant-stop-notice, .assistant-failure-notice")'), null);
    }
    await read('window.renderPlan("open_task_plan_not_resolved", "failed")');
    await until('document.querySelector(".assistant-plan-notice")?.dataset.planReason === "open_task_plan_not_resolved"');
    assert.equal(await read('document.querySelector(".assistant-plan-notice").getAttribute("role")'), 'status');
    assert.equal(await read('document.querySelector(".assistant-failure-notice")'), null);
    assert.equal(await read('document.querySelector(".assistant-failure-notice .conversation-status-details")'), null);
    assert.ok(await read('document.documentElement.scrollWidth <= window.innerWidth'));
    writeFileSync(resolve('tmp/run-status-plan-dark.png'), (await window.webContents.capturePage()).toPNG());
    await read('window.renderPlan("open_task_plan_not_resolved", "failed", "theme-light")');
    await until('document.querySelector(".app").classList.contains("theme-light")');
    writeFileSync(resolve('tmp/run-status-plan-light.png'), (await window.webContents.capturePage()).toPNG());
    await read('window.renderPlan("task_plan_waiting")');
    await until('document.querySelector(".app").dataset.planReason === "task_plan_waiting"');
    assert.equal(await read('document.querySelector(".assistant-plan-notice, .assistant-failure-notice")'), null, 'normal waiting does not add an error or unfinished-plan notice');
    await read('document.querySelector(".assistant-completed-summary")?.click()');
    await until('!!document.querySelector(".task-plan-block")');
    assert.deepEqual(await read('[...document.querySelectorAll(".task-plan-block li.waiting small")].map(el => el.textContent)'),
      [' — 等待用户确认：生成设置', ' — 等待后台任务：生成任务', ' — 等待前置步骤：成片文件'], 'archived plans preserve each waiting cause');
    await read('window.renderClock("pending", 0)');
    await until('document.querySelector(".assistant-run-label")?.textContent === "处理中"');
    await read('window.clockEvent("turn_accepted", 0); window.renderClock("executing", 7)');
    await until('document.querySelector(".assistant-run-label")?.textContent === "处理中 7s"');
    await read('window.renderClock("final", 26)');
    await until('document.querySelector(".assistant-completed-summary span")?.textContent === "处理中 26s"');
    await read('window.clockSeconds = 27');
    await until('document.querySelector(".assistant-completed-summary span")?.textContent === "处理中 27s"');
    await read('window.clockEvent("turn_terminal", 28); window.clockSeconds = 90');
    await until('document.querySelector(".assistant-completed-summary span")?.textContent === "处理中 28s"');
    await read('window.renderClock("done", 90)');
    await until('document.querySelector(".assistant-completed-summary span")?.textContent === "已处理 28s"');
    console.log('Run status UI passed: stable headers, admission and execution timing, streaming final clock, MCP verification and cleanup.');
    clearTimeout(deadline); window.destroy(); app.exit(0);
  } catch (error) { console.error(error); clearTimeout(deadline); window.destroy(); app.exit(1); }
});
