const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async ({ read, until, click, pause, win, directory }) => {
  await read(`{
    const now=new Date(),at=(day,hour,minute,second=0)=>new Date(now.getFullYear(),now.getMonth(),now.getDate()+day,hour,minute,second).toISOString();
    window.timelineFixture=[at(0,15,6),at(0,15,6,30),at(0,15,7),at(0,15,7,20),at(0,15,13),at(0,23,59),at(1,0,1)]
      .map((createdAt,i)=>({id:'time-'+i,role:i%2?'assistant':'user',content:'聊天消息 '+i,createdAt,source:i%2?'page':'text',visibility:'conversation'}));
    fixture.entries=timelineFixture.slice(0,4);fixture.generation=(fixture.generation??0)+1;window.dispatchEvent(new Event('cardbush:assistant-reset'));
  }void 0`);
  await until('document.querySelectorAll(".assistant-messages .assistant-message").length===4');
  assert.equal(await read('document.querySelectorAll(".assistant-messages .assistant-time-separator").length'),1);
  assert.equal(await read('document.querySelectorAll(".assistant-message time").length'),0,'consecutive messages have no individual timestamps');
  await read('fixture.entries.push(...timelineFixture.slice(4));void 0');
  await until('document.querySelectorAll(".assistant-messages .assistant-message").length===7');
  assert.equal(await read('document.querySelectorAll(".assistant-messages .assistant-time-separator").length'),4,'long gaps and midnight add separators');
  assert.deepEqual(await read('Array.from(document.querySelectorAll(".assistant-messages .assistant-time-separator time")).map(node=>node.dateTime)'),await read('[timelineFixture[0],timelineFixture[4],timelineFixture[5],timelineFixture[6]].map(item=>item.createdAt)'));
  await read(`fixture.reportIssues=[{id:'stopped-b',messageIds:['time-2'],taskIds:['b'],state:'interrupted',
    createdAt:new Date(Date.parse(timelineFixture[4].createdAt)+60000).toISOString(),error:'后台任务已停止，汇报已中断。执行记录已保留。'}];void 0`);
  await until('document.querySelector(".assistant-messages [data-report-id=stopped-b] [role=status]")');
  assert.deepEqual(await read(`(() => {
    const report=document.querySelector('[data-report-id=stopped-b]');
    const rows=[...document.querySelectorAll('.assistant-messages .assistant-message-row')];
    return [rows[rows.indexOf(report)-1].dataset.messageId,rows[rows.indexOf(report)+1].dataset.messageId,report.textContent.includes('「聊天消息 2」')];
  })()`), ['time-4', 'time-5', true]);
  win.setContentSize(640, 720);
  await until('innerWidth===640');
  const reportFits = `(() => {
    const report=document.querySelector('.assistant-report-row');
    const row=report.getBoundingClientRect(), banner=report.querySelector('.runtime-status-banner').getBoundingClientRect();
    const action=report.querySelector('.runtime-status-action').getBoundingClientRect();
    const text=report.querySelector('.runtime-status-message');
    return Math.abs(row.left-banner.left)<1 && Math.abs(row.right-banner.right)<1 && report.scrollWidth<=report.clientWidth &&
      action.right <= banner.right && text.getBoundingClientRect().right <= action.left && text.scrollWidth <= text.clientWidth+1;
  })()`;
  assert.ok(await read(reportFits), 'interrupted report aligns with the conversation track in a narrow window');
  await click('.assistant-messages [data-report-id=stopped-b] button');
  await until('fixture.retriedReport==="stopped-b"&&!document.querySelector("[data-report-id=stopped-b]")');
  await read(`fixture.reportIssues=[{id:'quota-b',messageIds:['time-2'],taskIds:['b'],state:'failed',failureCategory:'quota_exhausted',
    createdAt:timelineFixture[6].createdAt,error:'模型额度或计费不可用，任务结果已保留。切换可用模型或恢复额度后重试汇报。'}];void 0`);
  await until('document.querySelector(".assistant-messages [data-report-id=quota-b] [role=alert]")');
  assert.ok(await read(reportFits), 'quota report aligns with the conversation track in a narrow window');
  assert.equal(await read('document.querySelector("[data-report-id=quota-b] button").textContent'), '用当前模型重试');
  await click('.assistant-messages [data-report-id=quota-b] button');
  await until('fixture.retriedReport==="quota-b"&&!document.querySelector("[data-report-id=quota-b]")');
  for(const theme of ['dark','bright']){
    await read('fixture.theme('+JSON.stringify(theme)+');void 0');win.setSize(640,720);await pause(150);
    const positions=await read(`Array.from(document.querySelectorAll('.assistant-messages .assistant-time-separator')).map(node=>{const r=node.getBoundingClientRect(),p=node.parentElement.querySelector('.assistant-message-row').getBoundingClientRect();return {delta:(r.left+r.right-p.left-p.right)/2,align:getComputedStyle(node).textAlign}})`);
    assert.ok(positions.every(item=>Math.abs(item.delta)<1&&item.align==='center'),JSON.stringify(positions));
    assert.equal(await read('document.documentElement.scrollWidth<=innerWidth'),true);
    fs.writeFileSync(path.join(directory,'assistant-timestamps-'+theme+'.png'),(await win.webContents.capturePage()).toPNG());
  }
  await read(`fixture.entries=Array.from({length:20},(_,i)=>({...timelineFixture[i%4],id:'recent-'+i,content:'连续消息 '+i,createdAt:new Date(Date.parse(timelineFixture[0].createdAt)+i*60000).toISOString()}));fixture.generation++;window.dispatchEvent(new Event('cardbush:assistant-reset'));void 0`);
  await until('document.querySelectorAll(".assistant-messages .assistant-message").length===20');
  assert.equal(await read('document.querySelectorAll(".assistant-messages .assistant-time-separator").length'),1);
  await read('fixture.portal(true);void 0');await until('!!document.querySelector(".quick-input-status")');await click('.quick-input-status');
  await until('!!document.querySelector(".quick-input-transcript .assistant-time-separator")');
  assert.equal(await read('document.querySelectorAll(".quick-input-transcript .assistant-time-separator").length'),1);
  assert.equal(await read('document.querySelector(".quick-input-transcript .assistant-time-separator time").dateTime'),await read('fixture.entries[8].createdAt'),'the truncated transcript still identifies the first visible group');

  await read(`{
    const lastMessage = Date.parse(fixture.entries.at(-1).createdAt);
    const task = { origin: 'subagent', parentSessionId: 'personal-assistant', parentTurnId: 'batch', requestPrompt: 'Private assignment', status: 'running', terminal: false };
    fixture.tasks = Array.from({length: 10}, (_, i) => ({
      ...task, taskId: 'task-' + i, childSessionId: 'child-0000000' + i,
      agentName: i === 1 ? 'VeryLongUnbrokenSubagentName' : i === 2 ? '' : 'A' + i,
      createdAt: new Date(lastMessage - 50_000 + i).toISOString(),
    }));
    fixture.tasks.push({ ...task, taskId: 'after-message', childSessionId: 'last-child', agentName: 'B', createdAt: new Date(lastMessage + 1000).toISOString() });
    window.dispatchEvent(new Event('fixture-tasks'));
  }void 0`);
  await until('document.querySelector("[data-work-summary-toggle] .work-summary-badge")?.textContent === "11"');
  for (const [surface, count] of [['.assistant-messages', 20], ['.quick-input-transcript', 12]]) {
    assert.equal(await read(`document.querySelectorAll('${surface} .assistant-message-row').length`), count, 'child activity adds no transcript rows');
    assert.equal(await read(`document.querySelectorAll('${surface} .assistant-time-separator').length`), 1);
    assert.equal(await read(`document.querySelector('${surface}').innerText.includes('Private assignment')`), false);
  }
  assert.equal(await read('document.documentElement.scrollWidth <= innerWidth'), true);
  win.setContentSize(910, 760);
  await read(`document.querySelector('.sidebar').style.flex = '0 0 48px';
    document.querySelector('.main-stage').style.flex = '0 0 345px'; void 0`);
  await until("Math.abs(document.querySelector('.sidebar').getBoundingClientRect().width - 48) <= 1");
  await click('[data-work-summary-toggle]');
  const group = '.work-summary-subagents';
  await until(`document.querySelector('${group} .work-summary-count span')?.textContent === '11'`);
  assert.equal(await read(`document.querySelectorAll('${group} .work-summary-subagent-task').length`), 0);
  const openHistory = async (group, side, expected = 11) => {
    const frames = await read(`new Promise(resolve => requestAnimationFrame(() => {
      const group = document.querySelector(${JSON.stringify(group)});
      const summary = group.closest('.conversation-work-summary'), list = group.querySelector('[popover]');
      group.querySelector('.work-summary-count').click();
      const frames = [];
      function sample() {
        const box = summary.getBoundingClientRect(), menu = list.getBoundingClientRect();
        if (list.matches(':popover-open')) frames.push({
          left: menu.left, right: menu.right, summaryLeft: box.left, summaryRight: box.right,
          inside: menu.left >= 0 && menu.right <= innerWidth && menu.top >= 0 && menu.bottom <= innerHeight,
          rows: list.querySelectorAll('.work-summary-subagent-task').length,
        });
      }
      sample();
      requestAnimationFrame(() => { sample(); requestAnimationFrame(() => { sample(); resolve(frames); }); });
    }))`);
    assert.ok(frames.length, 'the history opens within the next two frames');
    for (const frame of frames) {
      assert.ok(frame.inside, 'every visible frame fits the viewport: ' + JSON.stringify(frame));
      if (side) assert.ok(side === 'right' ? frame.left >= frame.summaryRight : frame.right <= frame.summaryLeft,
        'every visible frame opens on the free side: ' + JSON.stringify(frame));
      assert.equal(frame.rows, expected, 'the first visible frame includes all children');
    }
  };
  await openHistory('.work-summary-subagents', 'right');
  const history = '.work-summary-subagents .work-summary-task-history:popover-open';
  const names = `Array.from(document.querySelectorAll('${history} .work-summary-subagent-task strong'), node => node.textContent)`;
  await until(`${names}.length === 11`);
  assert.ok(await read(`${names}.includes("VeryLongUnbrokenSubagentName") && ${names}[0] === "B"`));
  const fits = `(() => {const r=document.querySelector('${history}').getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight;})()`;
  assert.ok(await read(fits), 'history stays inside the viewport: ' + JSON.stringify(await read(`({r:document.querySelector('${history}').getBoundingClientRect().toJSON(), a:document.querySelector('.work-summary-subagents .work-summary-count').getBoundingClientRect().toJSON(), width:innerWidth,height:innerHeight,left:getComputedStyle(document.querySelector('${history}')).left})`)));
  await read("document.querySelector('.main-stage').style.flex = '1 1 auto'; void 0");
  await until(`document.querySelector('${history}').getBoundingClientRect().right <= document.querySelector('.conversation-work-summary').getBoundingClientRect().left`);
  await read('fixture.language("en");void 0');
  await until(`${names}.includes(fixture.uiText('en')('conversationWorkSummary.task', { compact: 'task-2' }))`);
  await click(history + ' header button');
  await until(`!document.querySelector('${history}')`);
  await read(`fixture.tasks = fixture.tasks.map(task => ({...task, agentProfileId:'registered:artist'}));window.dispatchEvent(new Event('fixture-tasks'));void 0`);
  assert.equal(await read("document.querySelector('.work-summary-employee-runs') === null"), true);
  await until(`document.querySelector('${group} .work-summary-count span')?.textContent === '11'`);
  await openHistory(group, 'left');
  await until(`${names}[0] === 'B'`);
  await read(`fixture.tasks.push({...fixture.tasks[0], taskId:'follow-up', createdAt:new Date(Date.parse(fixture.tasks.at(-1).createdAt)+1000).toISOString()});window.dispatchEvent(new Event('fixture-tasks'));void 0`);
  await until(`${names}[0] === 'A0' && ${names}.length === 11`);
  await click(history + ' header button');
  win.setContentSize(370, 490);
  await until(`innerWidth === 370 && !document.querySelector('${history}')`);
  await openHistory(group);
  await read(`fixture.tasks = [fixture.tasks[0]];window.dispatchEvent(new Event('fixture-tasks'));void 0`);
  await until(`${names}.length === 1`);
  await click(history + ' header button');
  await openHistory(group, undefined, 1);

  await read(`{
    const original = fixture.entries[0];
    fixture.entries.push({ id:'text-report-late', role:'assistant', source:'text', visibility:'conversation',
      content:'已完成原任务', responseTo:[original.id], createdAt:new Date(Date.parse(original.createdAt) - 1000).toISOString() });
  }void 0`);
  await until('document.querySelectorAll(".assistant-messages .assistant-message-row").length === 21');
  for (const surface of ['.assistant-messages', '.quick-input-transcript']) {
    const ids = await read(`Array.from(document.querySelectorAll('${surface} .assistant-message-row'), row => row.dataset.messageId)`);
    assert.equal(ids.at(-1), 'text-report-late', 'new background reports follow journal order even when their timestamp goes backward');
    assert.equal(ids.at(-2), 'recent-19');
  }
  console.log('Assistant timeline passed: timestamps, report append order, quick transcript grouping, first-frame task history placement, split-pane resizing and narrow-window reopening. Screenshots: '+directory);
};
