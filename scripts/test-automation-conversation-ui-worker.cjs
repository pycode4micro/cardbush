const assert = require('node:assert/strict');
const { join, resolve } = require('node:path');
const { app, BrowserWindow } = require('electron');
const directory = resolve(process.argv[2]);
app.disableHardwareAcceleration(); app.setPath('userData', join(directory, 'profile'));
const deadline = setTimeout(() => app.exit(1), 25000);
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 460, height: 780, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true } });
  const read = code => win.webContents.executeJavaScript(code);
  const until = async code => { const end = Date.now()+6000; while (!await read(code)) { if(Date.now()>end)throw Error('Timed out: '+code+'; '+await read('document.body.innerText')); await new Promise(resolve=>setTimeout(resolve,25)); } };
  try {
    await win.loadFile(join(directory, 'index.html'));
    await read('document.body.style.margin="0"');

    const openInbox = async () => {
      await until('document.querySelector(".conversation-inbox-trigger[data-unread]")');
      await read('document.querySelector(".conversation-inbox-trigger").click()');
      await until('document.querySelector(".recent-turn-drawer:popover-open .event-notification-preview")');
    };
    await read('setupInbox();showInbox()');
    await openInbox();
    assert.deepEqual(await read('notified'), [], 'restoring unread results does not replay notifications');
    assert.deepEqual(await read('Array.from(document.querySelectorAll("[data-event-result]"),el=>el.dataset.eventResult)'),['saved'],
      'running, in-place, acknowledged and missing-source results are excluded');
    assert.equal(await read('document.body.innerText.includes("每日简报")'),false);
    assert.equal(await read('calls.some(x=>x.action==="results")'),false,'collapsed results are lazy');
    await read('holdList=true; notify()');
    await until('typeof window.releaseList==="function"');
    await read('Object.assign(overview.jobs[0].runs[1], {status:"completed",summary:"**已完成检查**。"+"正常".repeat(90),finishedAt:new Date().toISOString()}); notify(); releaseList()');
    await until('document.querySelector(".event-notification-preview")?.innerText.startsWith("已完成检查")');
    assert.deepEqual(await read('notified'), [['source','new']], 'a fast completion notifies its source exactly once');
    assert.equal(await read('!!document.querySelector(".conversation-event-toast,.conversation-event-inbox")'),false);
    assert.equal(await read('(()=>{const el=document.querySelector(".event-notification-preview");return el.scrollHeight>el.clientHeight && el.clientHeight<=2*parseFloat(getComputedStyle(el).lineHeight)+1})()'),true);
    await read('holdResult=true;document.querySelector("[data-event-result=saved] summary").click()');
    await until('typeof window.releaseResult==="function"');
    await read('document.querySelector("[data-event-result=saved] summary").click();document.querySelector("[data-event-result=new] summary").click()');
    await until('document.querySelector("[data-event-result=new] .markdown-content strong")?.textContent==="Live result"');
    await read('releaseResult();showInbox("en")');
    await until('document.querySelector(".event-notification-origin summary")?.textContent==="Event source"');
    assert.equal(await read('document.body.innerText.includes("每日简报") || document.body.innerText.includes("Complete saved result")'),false);
    await read('document.querySelector(".event-notification-origin summary").click()');
    await until('document.body.innerText.includes("每日简报")');
    assert.equal(await read('document.body.innerText.includes("PRIVATE_SCHEDULER_INSTRUCTION") || document.body.innerText.includes("WRONG_JOB")'),false);
    assert.equal(await read('calls.some(x=>x.action==="conversation" || x.action==="mark_read")'),false);
    assert.equal(await read('!!document.querySelector("textarea")'),false,'history shows a result, not an execution composer');
    assert.deepEqual(await read('opened'),[]);
    await read('document.querySelector(".event-notification-origin button").click()');
    assert.deepEqual(await read('opened'), ['source']);
    await read('showInbox("zh",1)');
    await openInbox();
    await read('failRead=true;document.querySelector("[data-event-result=new] .event-result-ack").click()');
    await until('document.querySelector(".event-read-error[role=alert]")');
    assert.equal(await read('document.querySelectorAll(".event-notification").length'),2);
    await read('document.querySelector("[data-event-result=new] .event-result-ack").click()');
    await until('!document.querySelector("[data-event-result=new]") && document.querySelector(".event-notification-preview")?.innerText.includes("已保存的提醒")');
    assert.deepEqual(await read('calls.filter(x=>x.action==="mark_read").at(-1)'),{action:'mark_read',id:'plan',runIds:['new']});
    await read('document.querySelector("[data-event-result=saved] summary").click()');
    await until('document.querySelector(".event-result-disclosure .markdown-content strong")?.textContent==="Complete saved result"');
    assert.equal(await read('document.querySelector(".event-result-disclosure td")?.textContent'), 'Build', 'saved tables remain readable in the bell');
    assert.deepEqual(await read('notified'), [['source','new']]);
    console.log('Event inbox passed: delayed updates, result isolation, progressive disclosure, language changes, source navigation, restart and retry.');
  } finally { clearTimeout(deadline); win.destroy(); }
  app.exit(0);
}).catch(error=>{console.error(error);app.exit(1)});
