const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async ({ read, until, fill, click, pause, win, directory }) => {
  await read('fixture.management={permissions:[]};void 0');
  await fill('textarea', 'Keep my draft while approving');
  const show = async id => {
    await read(`fixture.management.permissions=[{permissionId:${JSON.stringify(id)},toolCallId:'schedule-call',sessionId:'personal-assistant',turnId:'parent-turn',request:{
      reason:'Approve this scheduled report',actions:['schedule.create'],targets:[{kind:'path',value:'C:/fixture/report.html'}],requestedCapabilityIds:['schedule.create'],scope:{mode:'ask_for_approval',roots:['C:/fixture']}}}];void 0`);
    await until('!!document.querySelector(".permission-request-dialog:modal .permission-request-card")');
    assert.equal(await read('document.querySelectorAll(".permission-request-card").length'), 1);
    assert.equal(await read('document.querySelector(".scroll-bottom").getAttribute("aria-hidden")'), 'true', 'the scroll control does not cover the approval card');
  };
  for (const [index, decision] of ['allow_once', 'allow_session', 'deny', 'cancel'].entries()) {
    await show('approval-' + index);
    if (index === 0) {
      const events = await read(`(() => {
        const dialog = document.querySelector('.permission-request-dialog');
        const child = dialog.querySelector('summary');
        const childCancel = new Event('cancel', { bubbles: true, cancelable: true });
        const dialogCancel = new Event('cancel', { cancelable: true });
        child.dispatchEvent(childCancel);
        dialog.dispatchEvent(dialogCancel);
        return { childPrevented: childCancel.defaultPrevented, dialogPrevented: dialogCancel.defaultPrevented, open: dialog.open };
      })()`);
      assert.deepEqual(events, { childPrevented: false, dialogPrevented: true, open: true });
      assert.equal(await read('(fixture.permissionAnswers??[]).length'), 0);
      await read('fixture.failPermission=true;void 0'); await click('.permission-action.allow');
      await until('document.querySelector(".permission-request-error")?.textContent.includes("Approval connection failed")');
      assert.equal(await read('(fixture.permissionAnswers??[]).length'), 0);
      await read('fixture.failPermission=false;void 0');
    }
    if (index === 1) {
      await read('fixture.portal(true);void 0');
      await until('!!document.querySelector(".inspector-quick-input textarea") && !!document.querySelector(".permission-request-dialog:modal")');
    }
    await click(decision === 'cancel' ? '.permission-request-card header button' : '.permission-action.' + ({ allow_once: 'allow', allow_session: 'session', deny: 'deny' }[decision]));
    await until('!document.querySelector(".permission-request-card")');
    assert.equal(await read('fixture.permissionAnswers.at(-1).decision'), decision);
    assert.equal(await read('document.querySelector("textarea").value'), 'Keep my draft while approving');
  }
  await read('fixture.portal(false);void 0');
  for (const theme of ['dark', 'bright']) {
    await read('fixture.theme(' + JSON.stringify(theme) + ');void 0'); win.setSize(680, 760);
    const grants = ['a', 'b', 'c', 'd'].map(letter => 'agent-thread:route:' + letter.repeat(64));
    await read(`fixture.management.permissions=[{permissionId:'route-${theme}',toolCallId:'event-call',sessionId:'personal-assistant',turnId:'parent-turn',request:{
      reason:'Shop',actions:['assistant.event.subscribe'],targets:['Shop','Inventory','Shipping','Returns','Other'].map(value=>({kind:'opaque',value})),requestedCapabilityIds:${JSON.stringify(grants)}}}];void 0`);
    await until('document.querySelectorAll(".permission-event-routes input").length === 4');
    assert.equal(await read('document.querySelector(".permission-action.allow").disabled'),true);
    assert.equal(await read('!!document.querySelector(".permission-action.session")'),false);
    await read('Array.from(document.querySelectorAll(".permission-event-routes input")).slice(0,3).forEach(el=>el.click());void 0');
    await until('!document.querySelector(".permission-action.allow").disabled');
    await read('fixture.language("en");void 0');
    await until('document.querySelector(".permission-event-routes legend")?.textContent === fixture.uiText("en")("agentThread.selectRoutes")');
    assert.equal(await read('document.querySelectorAll(".permission-event-routes input:checked").length'),3);
    await click('.permission-action.allow');
    await until('!document.querySelector(".permission-request-card")');
    assert.deepEqual(await read('fixture.permissionAnswers.at(-1).grantedCapabilityIds'),grants.slice(0,3));
    await read('fixture.language("zh");void 0');
    await show('layout-' + theme); await pause(100);
    assert.equal(await read('document.querySelector(".permission-disclosure").open'), false);
    await click('.permission-disclosure > summary');
    await until('document.querySelector(".permission-disclosure[open] .permission-full-target").textContent.includes("report.html")');
    await click('.permission-disclosure > summary');
    await read('fixture.language("en");void 0');
    await until('document.querySelector(".permission-action.allow span")?.textContent===fixture.uiText("en")("permission.allow_once")');
    await read('fixture.language("zh");void 0');
    await until('document.querySelector(".permission-action.allow span")?.textContent===fixture.uiText("zh")("permission.allow_once")');
    assert.equal(await read('document.documentElement.scrollWidth<=innerWidth'), true);
    const bounds = await read('(()=>{const r=document.querySelector(".permission-request-card").getBoundingClientRect();return {left:r.left,right:r.right,bottom:r.bottom}})()');
    assert.ok(bounds.left >= 0 && bounds.right <= 680 && bounds.bottom <= 760, JSON.stringify(bounds));
    fs.writeFileSync(path.join(directory, 'assistant-management-' + theme + '.png'), (await win.webContents.capturePage()).toPNG());
    await click('.permission-request-card header button'); await until('!document.querySelector(".permission-request-card")');
  }
  await read('fixture.showHeader(true);fixture.activity="working";void 0');
  await until('document.querySelector(".window-conversation-status").textContent===fixture.uiText("zh")("assistantTitlebar.working")');
  await read(`fixture.activeEvent={eventId:'schedule-check',turnId:'run',title:'赛程收尾探测',status:'running'};
    fixture.eventSnapshot={events:[{id:'another-event',title:'其他事件',status:'watching',inputs:[]},
      {id:'schedule-check',title:fixture.activeEvent.title,status:'running',inputs:[]}],detections:[],permissions:[],solutions:[]};void 0`);
  await until('document.querySelector(".window-conversation-status").textContent===fixture.uiText("zh")("assistantTitlebar.eventRunning")');
  assert.equal(await read('document.querySelector(".assistant-event-response")'), null);
  await read('fixture.activity="waiting";fixture.activeEvent.status="waiting_user";fixture.eventNeedsResponse=true;void 0');
  const response = '.assistant-event-response button';
  await until(`document.querySelector('${response}')?.textContent === fixture.uiText("zh")("assistant.events.respond")`);
  assert.equal(await read('document.querySelector(".window-conversation-status").textContent'), await read('fixture.uiText("zh")("sessionAttention.confirmationPending")'));
  await click(response);
  await until('document.querySelector(".assistant-events-dialog:modal .event-overview h3")?.textContent===fixture.activeEvent.title');
  await click('.assistant-events-dialog .settings-dialog-header button');
  await read('fixture.language("en");void 0');
  await until(`document.querySelector('${response}')?.textContent === fixture.uiText("en")("assistant.events.respond")`);
  await read('fixture.activity="idle";fixture.activeEvent=undefined;fixture.eventNeedsResponse=false;void 0');
  await until('!document.querySelector(".assistant-event-response") && !document.querySelector(".window-conversation-status").textContent');
  console.log('Assistant management UI passed: approvals, responsive themes, event status and event confirmations. Screenshots: ' + directory);
};
