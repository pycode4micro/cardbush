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
  await click('.assistant-messages [data-report-id=stopped-b] .runtime-status-action');
  await until('fixture.retriedReport==="stopped-b"&&!document.querySelector("[data-report-id=stopped-b]")');
  await read(`fixture.reportIssues=[{id:'quota-b',messageIds:['time-2'],taskIds:['b'],state:'failed',failureCategory:'quota_exhausted',
    createdAt:timelineFixture[6].createdAt,error:'模型额度或计费不可用，任务结果已保留。切换可用模型或恢复额度后重试汇报。'}];void 0`);
  await until('document.querySelector(".assistant-messages [data-report-id=quota-b] [role=alert]")');
  assert.ok(await read(reportFits), 'quota report aligns with the conversation track in a narrow window');
  assert.equal(await read('document.querySelector("[data-report-id=quota-b] .runtime-status-action").getAttribute("aria-label")'), '用当前模型重试');
  await click('.assistant-messages [data-report-id=quota-b] .runtime-status-action');
  await until('fixture.retriedReport==="quota-b"&&!document.querySelector("[data-report-id=quota-b]")');
  for(const theme of ['dark','bright']){
    await read('fixture.theme('+JSON.stringify(theme)+');void 0');win.setSize(640,720);await pause(150);
    const positions=await read(`Array.from(document.querySelectorAll('.assistant-messages .assistant-time-separator')).map(node=>{const r=node.getBoundingClientRect(),p=node.parentElement.querySelector('.assistant-message-row').getBoundingClientRect();return {delta:(r.left+r.right-p.left-p.right)/2,align:getComputedStyle(node).textAlign}})`);
    assert.ok(positions.every(item=>Math.abs(item.delta)<1&&item.align==='center'),JSON.stringify(positions));
    assert.equal(await read('document.documentElement.scrollWidth<=innerWidth'),true);
    fs.writeFileSync(path.join(directory,'assistant-timestamps-'+theme+'.png'),(await win.webContents.capturePage()).toPNG());
  }
  await read("fixture.runtimeError='网络异常 (UND_ERR_CONNECT_TIMEOUT)';void 0");
  await until("document.querySelector('.assistant-messages .conversation-status.failed .conversation-status-summary')?.innerText.includes('连接超时')");
  for (const theme of ['bright', 'dark']) {
    await read('fixture.theme(' + JSON.stringify(theme) + ');void 0');
    await pause(240);
    const capsule = await read(`(() => {
      const row = document.querySelector('.assistant-messages .conversation-status-line');
      const pill = row.querySelector('.conversation-status-capsule');
      const retry = pill.querySelector('.runtime-status-action');
      const fg = getComputedStyle(pill).color, bg = getComputedStyle(pill).backgroundColor;
      const rect = pill.getBoundingClientRect(), track = row.getBoundingClientRect();
      return {
        bg, fg, retryBg:getComputedStyle(retry).backgroundColor, retryFg:getComputedStyle(retry).color,
        icon:getComputedStyle(pill.querySelector('.conversation-status-icon')).color,
        retry:retry.getAttribute('aria-label'), iconButton:!!retry.querySelector('svg') && !retry.innerText.trim(),
        rules:['::before','::after'].map(side=>parseFloat(getComputedStyle(row,side).width)),
        fits:rect.width<track.width && row.scrollWidth<=row.clientWidth && rect.height<=30,
        centered:Math.abs(rect.left+rect.right-track.left-track.right)<2,
        crop:{x:Math.floor(track.left),y:Math.floor(rect.top-16),width:Math.round(track.width),height:62}
      };
    })()`);
    const gray = level => 'rgb(' + [level,level,level].join(', ') + ')';
    const [surface,ink,action] = theme === 'dark' ? [17,197,43] : [255,80,239];
    assert.deepEqual([capsule.bg,capsule.fg,capsule.retryBg],[surface,ink,action].map(gray),
      'the capsule and retry surface stay on the same side of the palette as the conversation');
    assert.deepEqual([capsule.retryFg,capsule.icon],[capsule.fg,capsule.fg]);
    assert.equal(capsule.retry,'重试回复');
    assert.ok(capsule.iconButton && capsule.fits && capsule.centered && capsule.rules.every(width=>width>0),JSON.stringify(capsule));
    fs.writeFileSync(path.join(directory,'error-capsule-'+theme+'.png'),(await win.webContents.capturePage(capsule.crop)).toPNG());
    const summary = '.assistant-messages .conversation-status.failed .conversation-status-summary';
    await click(summary);
    await until('document.querySelector(".assistant-messages .conversation-status-details")?.checkVisibility()');
    assert.ok(await read(`(() => {
      const row = document.querySelector('.assistant-messages .conversation-status.failed');
      const pill = row.querySelector('.conversation-status-capsule').getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(row.querySelector('.conversation-status-details small'));
      const text = range.getBoundingClientRect();
      return text.width > 0 && Math.abs(text.left + text.right - pill.left - pill.right) < 2;
    })()`), 'short diagnostic text is centered below the capsule');
    await click(summary);
  }
  await read(`fixture.entries.push({...timelineFixture[5],id:'late-reply',createdAt:new Date(Date.parse(timelineFixture[6].createdAt)+1000).toISOString()});void 0`);
  await until("document.querySelector('.assistant-messages [data-message-id=late-reply]')");
  assert.deepEqual(await read(`(() => {
    const row = document.querySelector('.assistant-messages .conversation-status.failed');
    return [row.previousElementSibling.dataset.messageId, row.nextElementSibling.dataset.messageId,
      row.scrollWidth <= row.clientWidth, row.getBoundingClientRect().height <= 30];
  })()`), ['time-6', 'late-reply', true, true], 'a later background reply cannot move a failure to a different message');
  await read("fixture.language('en');void 0");
  await until("document.querySelector('.assistant-messages .conversation-status.failed .conversation-status-summary')?.innerText.includes('Connection timed out')");
  await read("fixture.runtimeError='Long network error '+ 'x'.repeat(1500);void 0");
  await until("document.querySelector('.assistant-messages .conversation-status-summary')?.textContent.includes('Long network error')");
  assert.ok(await read(`(() => {
    const line=document.querySelector('.assistant-messages .conversation-status-line');
    const label=line.querySelector('.runtime-status-message');
    const retry=line.querySelector('.runtime-status-action');
    return line.scrollWidth<=line.clientWidth && label.scrollWidth>label.clientWidth &&
      retry.getBoundingClientRect().width>=22 && retry.title===fixture.uiText('en')('assistantView.retryReply');
  })()`), 'a long provider error truncates before the retry button');
  await read("fixture.runtimeError='';fixture.language('zh');void 0");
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
  await until('document.querySelector(".quick-input-status")?.textContent.includes("正在处理")');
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
  assert.equal(await read('document.querySelector("[data-work-summary-toggle], .conversation-work-summary")'), null);
  await read("document.querySelector('.main-stage').style.flex = '1 1 auto'; void 0");
  win.setContentSize(370, 490);
  await until('innerWidth === 370');
  assert.equal(await read('document.querySelector("[data-work-summary-toggle], .conversation-work-summary")'), null);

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
  await read(`{
    const scheduledAt='2026-12-12T08:50:00.000Z', deliveredAt='2026-12-13T01:39:51.514Z';
    const late={id:'late-clock',eventId:'match',role:'assistant',source:'page',visibility:'conversation',
      content:'提醒：10 分钟后 17:00 开打 PGL Major 新加坡站半决赛 G2 vs NAVI。',createdAt:deliveredAt,
      eventReceipt:{turnId:'late',scheduledAt,triggeredAt:deliveredAt,deliveredAt}};
    const current=new Date().toISOString();
    fixture.entries.push(late,{...late,id:'upcoming-clock',createdAt:current,content:'G2 vs NAVI',
      eventReceipt:{turnId:'upcoming',scheduledAt:new Date(Date.now()-7*60000).toISOString(),
        triggeredAt:current,deliveredAt:current,targetAt:new Date(Date.now()+165000).toISOString()}});
  }void 0`);
  for (const surface of ['.assistant-messages', '.quick-input-transcript']) {
    const timing = surface + ' [data-message-id=late-clock] .assistant-event-timing[data-delayed=true]';
    await until(`document.querySelector('${timing}')?.textContent.includes('补发于')`);
    assert.deepEqual(await read(`Array.from(document.querySelectorAll('${timing} time'), n => n.dateTime)`),
      ['2026-12-12T08:50:00.000Z', '2026-12-13T01:39:51.514Z']);
    assert.ok(await read(`document.querySelector('${timing}').parentElement.textContent.includes('10 分钟后')`));
    assert.ok(await read(`document.querySelector('${timing}').scrollWidth <= document.querySelector('${timing}').clientWidth`));
    await until(`document.querySelector('${surface} [data-message-id=upcoming-clock] .assistant-event-timing span')?.textContent===new Intl.RelativeTimeFormat('zh').format(3,'minute')`);
  }
  await read("fixture.language('en');void 0");
  await until("document.querySelector('.assistant-messages [data-message-id=late-clock] .assistant-event-timing')?.textContent.includes('Delivered late at')");
  console.log('Assistant timeline passed: timestamps, reminder receipts, report append order, quick transcript grouping and narrow-window layout. Screenshots: '+directory);
};
