const assert = require('node:assert/strict');
const { join, resolve } = require('node:path');
const { writeFileSync } = require('node:fs');
const { app, BrowserWindow } = require('electron');
const directory = resolve(process.argv[2]);
app.disableHardwareAcceleration();
app.setPath('userData', join(directory, 'profile'));
const deadline = setTimeout(() => { console.error('Agent registration UI timed out'); app.exit(1); }, 35000);
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1160, height: 950, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true } });
  const read = script => win.webContents.executeJavaScript(script);
  const frame = () => read('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const until = async script => {
    const end = Date.now() + 5000;
    while (!(await read(script))) {
      if (Date.now() > end) throw Error('Timed out: ' + script + '; ' + await read('document.body.innerText'));
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const click = async selector => { await read(`document.querySelector(${JSON.stringify(selector)}).click()`); await frame(); };
  const errors = []; win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  try {
    await win.loadFile(join(directory, 'index.html'));
    await until('document.querySelectorAll(".loop-registration-preview").length===4');
    assert.deepEqual(await read('[...document.querySelectorAll(".loop-registration-preview strong")].map(node=>node.textContent)'), ['策划','关键词分析师','编辑','品牌宣传团队']);
    assert.equal(await read('document.querySelectorAll(".loop-subagent-preview").length'), 0);
    assert.equal(await read('document.querySelector(".work-summary-team-runs .work-summary-section-title > span").textContent'), '0',
      'saving a Team definition does not count as a run');
    assert.equal(await read('document.querySelectorAll(".loop-employee-registration-previews .lucide-bot").length'), 4);
    assert.equal(await read('document.querySelectorAll(".loop-registration-preview:disabled").length'), 0);
    assert.deepEqual(await read('[reads.length,taskReads,detailReads]'), [0,0,0], 'history summary is sufficient; no configuration or task scans');
    await click('.loop-employee-registration-previews .loop-registration-preview');
    await until('document.querySelector(".agent-definition-inspector dd")?.textContent === "employee-0"');
    assert.equal(await read('document.querySelector(".agent-definition-inspector").getAttribute("aria-label")'), 'Agent 配置详情');
    assert.doesNotMatch(await read('document.querySelector(".agent-definition-inspector").innerText'), /长期记忆|Long-term memory/);
    assert.equal(await read('openedTab.kind'), 'agent-definition');
    assert.deepEqual(await read('reads[0]'), {kind:'runtime.agent_registry',payload:{action:'get',agent_id:'employee-0'}});
    assert.equal(await read('document.querySelector(".agent-definition-inspector details").open'), false);
    await click('.agent-definition-inspector details summary');
    assert.match(await read('document.querySelector(".agent-definition-inspector").innerText'), /PRIVATE_ROLE_PROMPT/);
    await click('.loop-team-registration-previews .loop-registration-preview');
    await until('document.querySelectorAll(".agent-definition-nodes .md-article-section").length===3');
    assert.equal(await read('opened.entity'), 'team');
    assert.equal(await read('document.querySelector(".md-presentation-body").dataset.mode'),'document');
    assert.deepEqual(await read('[...document.querySelectorAll("[data-document-section=step-2] .md-section-execution button")].map(button=>button.textContent)'),['step-0','step-1']);
    assert.equal(await read('document.querySelectorAll(".md-section-heading button,.md-section-actions button,.md-node-editor").length'),0,'Team details present a read-only article');
    for (const theme of ['dark', 'light']) {
      await read(`document.querySelector('.fixture-app').className='app theme-${theme} fixture-app'`); await frame();
      await new Promise(resolve => setTimeout(resolve, 350));
      assert.equal(await read('document.documentElement.scrollWidth<=innerWidth'), true);
      writeFileSync(resolve(`tmp/agent-registration-${theme}.png`), (await win.webContents.capturePage()).toPNG());
    }
    win.setSize(540,1000); await frame();
    assert.equal(await read('document.documentElement.scrollWidth<=innerWidth'),true,'Team article fits a narrow inspector');
    assert.equal(await read('getComputedStyle(document.querySelector(".md-node-list")).display'),'none');
    await click('.agent-definition-nodes > details summary');
    await click('.agent-definition-nodes > details button');
    await until('document.querySelector(".agent-definition-inspector dd")?.textContent === "employee-0"');
    assert.equal(await read('disposals'), 0, 'definition inspectors borrow the current host runtime');
    await read('setMode("mixed")');
    await until('document.querySelectorAll(".loop-subagent-previews .loop-subagent-preview:not(:disabled)").length===3');
    assert.equal(await read('document.querySelectorAll(".loop-subagent-previews").length'), 1);
    assert.deepEqual(await read('[...document.querySelectorAll(".loop-subagent-previews .loop-subagent-preview")].map(button=>button.dataset.taskId).sort()'),
      ['employee-task', 'fork-task', 'parallel-task']);
    const count = group => `document.querySelector(".work-summary-${group} .work-summary-section-title > span")?.textContent`;
    const status = (group, state) => `document.querySelector(".work-summary-${group} [data-status=${state}]")?.textContent`;
    await until(`${count('team-runs')} === "2" && ${count('subagents')} === "3"`);
    assert.equal(await read(status('subagents', 'running')), '1 项运行中', 'continuations update their original thread');
    assert.equal(await read(status('subagents', 'completed')), '2 项已完成', 'Team members are counted only in their Team run');
    assert.equal(await read(status('team-runs', 'running')), '1 项运行中');
    assert.equal(await read(status('team-runs', 'paused')), '1 项等待节点提交');
    assert.equal(await read('document.querySelectorAll(".work-summary-subagents button").length'), 3);
    assert.equal(await read('document.querySelectorAll(".work-summary-team-runs .summary-team-link").length'), 2);
    assert.equal(await read('document.querySelectorAll(".summary-graph button").length'), 6);
    assert.equal(await read('document.querySelector(".summary-graph path").getAttribute("d").split("M").length'), 3, 'two dependency edges');
    const graphStates = 'Array.from(document.querySelectorAll(".summary-graph .summary-state"), icon => icon.dataset.status)';
    assert.deepEqual(await read(graphStates), ['running', 'running', 'pending', 'completed', 'blocked', 'pending']);
    await click('.work-summary-team-runs h3');
    assert.equal(await read('opened.entity'), 'employee', 'the Team heading leaves the open inspector alone');
    await click('.summary-thread-list button');
    assert.equal(await read('opened.kind'), 'subagent-task');
    assert.equal(await read('opened.task.childSessionId'), 'employee-session');
    await click('.summary-graph button:nth-of-type(2)');
    assert.deepEqual(await read('[opened.kind,opened.runId,opened.nodeId]'), ['team-run','run-0','step-1']);
    await until('document.querySelector(".team-run-inspector .team-flow-detail strong")?.textContent === "关键词分析师"');
    const runTab = await read('openedTab.id');
    await click('.summary-graph button:nth-of-type(3)');
    assert.equal(await read('openedTab.id'), runTab, 'selecting a different step reuses the run tab');
    await until('document.querySelector(".team-run-inspector .team-flow-detail strong")?.textContent === "编辑"');
    await click('.summary-team-run:last-child .summary-team-link');
    assert.notEqual(await read('openedTab.id'), runTab, 'two runs of the same workflow have independent tabs');
    await read('window.finished=true');
    await until(`${status('team-runs', 'completed')} === "1 项执行已结束"`);
    assert.deepEqual((await read(graphStates)).slice(0, 3), ['unsubmitted', 'unsubmitted', 'unsubmitted'],
      'execution ending does not imply a submitted delivery');
    await click('.loop-subagent-previews .loop-subagent-preview[data-task-id="parallel-task"]');
    assert.equal(await read('opened.task.childSessionId'), 'parallel-session');
    await click('.loop-subagent-previews .loop-subagent-preview[data-task-id="employee-task"]');
    assert.equal(await read('opened.kind'), 'subagent-task');
    assert.equal(await read('opened.task.agentName'), '策划');
    await read('setMode("failed")'); await frame();
    assert.equal(await read('document.querySelectorAll(".loop-registration-preview:disabled").length'), 1);
    assert.equal(await read('document.querySelectorAll(".loop-registration-preview:not(:disabled)").length'), 4);
    await read('window.missing=true');
    await click('.loop-employee-registration-previews .loop-registration-preview:not(:disabled)');
    await until('document.querySelector(".agent-definition-inspector [role=alert]")');
    assert.equal(await read('document.querySelectorAll(".agent-definition-inspector dd").length'), 0);
    await read('window.missing=false'); await click('.agent-definition-inspector header button');
    await until('document.querySelector(".agent-definition-inspector dd")?.textContent === "employee-0"');
    await read('setMode("live")'); await frame();
    assert.equal(await read('document.querySelectorAll(".loop-registration-preview").length'), 4, 'live and reloaded cards agree');
    win.setSize(540, 1000); await frame();
    assert.equal(await read('document.documentElement.scrollWidth<=innerWidth'), true, 'narrow details and cards do not overflow');
    writeFileSync(resolve('tmp/agent-registration-narrow.png'), (await win.webContents.capturePage()).toPNG());
    assert.deepEqual(errors, []);
    console.log('Agent registration UI passed: history/live identity, child thread grouping, configuration icons, clickable host-scoped definition/team/member details, actual runs, failed/deleted definitions, themes and narrow layout.');
    clearTimeout(deadline); win.destroy(); app.exit(0);
  } catch (error) { console.error(error, errors); clearTimeout(deadline); win.destroy(); app.exit(1); }
});
