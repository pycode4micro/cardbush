const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
module.exports = async ({read,until,fill,click,pause,win,directory}) => {
    const stage = '[data-nav-section=assistant] .assistant-stage';
    const character = `${stage} .assistant-character`;
    await read('document.documentElement.dataset.motionPreference="off";fixture.busy=false;delete fixture.activity;void 0');
    await until(`document.querySelector('${stage}[data-state=idle] svg[data-icon=robot]')`);
    assert.equal(await read('localStorage.cardbush_personal_assistant_avatar_v1===fixture.legacyAvatar'), true, 'exercise an existing, valid saved avatar from first mount');
    const openSettings = async () => { await click('.profile-trigger'); await click('[data-profile-action=assistant]'); }, dialog = '.assistant-settings-dialog';
    const bounds = await read('document.querySelector(".composer-surface").getBoundingClientRect().toJSON()');
    const selectIcon = kind => click(dialog+` input[name=sidebar-icon][value=${kind}]`);
    const saveSettings = () => click(dialog+' button[type=submit]');
    await openSettings();
    assert.deepEqual(await read('Array.from(document.querySelectorAll("input[name=sidebar-icon]"), item=>item.value)'), ['robot','card']);
    await selectIcon('card'); await until('document.querySelector(".assistant-settings-heading svg[data-icon=card]")'); await click(dialog+' .assistant-settings-close');
    assert.ok(await read(`!!document.querySelector('${stage} svg[data-icon=robot]')`), 'cancel keeps the original icon');
    await openSettings(); await selectIcon('card'); await saveSettings();
    await until(`document.querySelector('${stage} svg[data-icon=card]')`);
    await openSettings();
    assert.equal(await read('document.querySelector("input[name=sidebar-icon]:checked").value'), 'card');
    const upload = async valid => read(`(async()=>{
      const bytes=${valid ? "await (await fetch(fixture.legacyAvatar)).arrayBuffer()" : "'invalid'"};
      const transfer=new DataTransfer(); transfer.items.add(new File([bytes],'icon.png',{type:'image/png'}));
      const input=document.querySelector('.assistant-icon-upload input'); input.files=transfer.files;
      input.dispatchEvent(new Event('change',{bubbles:true}));
    })()`);
    await upload(false);
    await until('document.querySelector(".assistant-settings-error")?.textContent===fixture.uiText("zh")("assistantAvatar.thisImageCouldNotBeReadTry")');
    assert.equal(await read('document.querySelector("input[name=sidebar-icon]:checked").value'), 'card');
    await upload(true);
    await until('document.querySelector(".assistant-icon-choices img[data-icon=custom]")?.naturalWidth===256');
    await saveSettings();
    await until(`document.querySelector('${stage} img[data-icon=custom]')?.naturalWidth===256`);
    const custom = await read(`document.querySelector('${stage} img').src`);
    assert.notEqual(custom, await read('fixture.legacyAvatar'), 'uses the prepared icon rather than the obsolete avatar key');
    assert.equal(await read('(localStorage.cardbush_personal_assistant_v1??"").includes("data:image")'), false, 'the uploaded image is isolated from the Runtime profile');
    // Simulate another window restoring the retired preference with a saved upload.
    await read(`localStorage.setItem('cardbush_assistant_sidebar_icon_v1', JSON.stringify({kind:'pixel',image:${JSON.stringify(custom)}}));
      window.dispatchEvent(new StorageEvent('storage',{key:'cardbush_assistant_sidebar_icon_v1'}));void 0`);
    await until(`document.querySelector('${stage} svg[data-icon=robot]')`);
    await openSettings();
    assert.equal(await read('document.querySelector(".assistant-icon-choices img[data-icon=custom]").src'), custom);
    await selectIcon('custom'); await until('document.querySelector(".assistant-settings-heading img[data-icon=custom]")?.naturalWidth===256');
    await saveSettings(); await until(`document.querySelector('${stage} img[data-icon=custom]')?.src===${JSON.stringify(custom)}`);
    await read('fixture.beforeIconWelcome=fixture.entries;fixture.entries=[];void 0');
    await until(`document.querySelector('.assistant-welcome img[data-icon=custom]')?.src===${JSON.stringify(custom)}`);
    await read('fixture.entries=fixture.beforeIconWelcome;delete fixture.beforeIconWelcome;void 0');
    await openSettings(); await selectIcon('card'); await saveSettings();
    await until(`document.querySelector('${stage} svg[data-icon=card]')`);
    await openSettings(); await until('document.querySelector(".assistant-settings-dialog:modal")');
    assert.equal(await read('document.querySelectorAll(".assistant-settings-dialog input[type=file]").length'), 1, 'only the icon setting offers image upload');
    assert.equal(await read('document.querySelector(".assistant-icon-choices img[data-icon=custom]").src'), custom, 'switching presets retains the uploaded icon for reuse');
    await until('document.querySelector(".assistant-settings-heading svg[data-icon=card]")');
    assert.equal(await read('!!document.querySelector(".assistant-settings-heading .assistant-glyph").closest("button")'), false, 'the animated preview is not an upload control');
    assert.equal(await read('document.querySelector(".assistant-settings-dialog").getAttribute("aria-labelledby")'), 'assistant-settings-title');
    assert.equal(await read('document.activeElement.name'), 'assistant-name');
    assert.deepEqual(await read('document.querySelector(".composer-surface").getBoundingClientRect().toJSON()'), bounds, 'modal does not move the conversation/composer');
    assert.equal(await read('document.querySelector("textarea[name=assistant-persona]").value'), '');
    assert.match(await read('document.querySelector("textarea[name=assistant-persona]").placeholder'), /温和、可靠/);
    await read('fixture.language("en");void 0');
    await until('document.querySelector("textarea[name=assistant-persona]")?.placeholder.includes("Warm, reliable")');
    assert.equal(await read('document.querySelector("textarea[name=assistant-persona]").value'), '');
    assert.equal(await read('document.querySelector(".assistant-settings-close").getAttribute("aria-label")'), await read('fixture.uiText("en")("assistantSettingsDialog.closeSettings")'));
    win.setContentSize(400, 740);
    await until('document.querySelector(".assistant-settings-dialog").getBoundingClientRect().width<=368');
    assert.ok(await read('(()=>{const n=document.querySelector(".assistant-settings-dialog"),r=n.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&n.scrollWidth<=n.clientWidth;})()'), 'the translated dialog fits a narrow window');
    win.webContents.invalidate(); await pause(250);
    fs.writeFileSync(path.join(directory, 'assistant-settings-narrow.png'), (await win.webContents.capturePage()).toPNG());
    win.setContentSize(1120, 800);
    await read('fixture.language("zh");void 0');
    await until('document.querySelector("textarea[name=assistant-persona]")?.placeholder.includes("温和、可靠")');
    await fill(dialog+' input[name="assistant-name"]', '尚未保存的名称');
    await fill(dialog+' textarea', '尚未保存的交流方式');
    await fill(dialog+' input[name="assistant-name"]', 'Cancelled');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
    await until('!document.querySelector(".assistant-settings-dialog")');
    assert.equal(await read('document.activeElement.title'), '个人资料', 'closing returns focus to the profile trigger');
    assert.equal(await read('document.querySelector(".assistant-view").getAttribute("aria-label")'), 'assistant');
    await openSettings(); await until('document.querySelector(".assistant-settings-heading svg[data-icon=card]")');
    await fill(dialog+' input[name="assistant-name"]', 'Lumi'); await fill(dialog+' textarea', '温和、可靠');
    win.webContents.invalidate(); await pause(250);
    fs.writeFileSync(path.join(directory, 'assistant-settings-dark.png'), (await win.webContents.capturePage()).toPNG());
    await read('fixture.theme("bright");void 0'); win.webContents.invalidate(); await pause(250);
    fs.writeFileSync(path.join(directory, 'assistant-settings-light.png'), (await win.webContents.capturePage()).toPNG());
    await read('fixture.theme("dark");void 0'); await click(dialog+' button[type=submit]');
    await until('document.querySelector(".assistant-view").getAttribute("aria-label")==="Lumi"');
    assert.equal(await read('document.querySelectorAll(".assistant-avatar").length'), 0, 'saving settings never revives the old static avatar');
    assert.equal(await read('localStorage.cardbush_personal_assistant_avatar_v1===fixture.legacyAvatar'), true, 'saving preferences leaves legacy user data untouched');
    assert.equal(await read('JSON.stringify(JSON.parse(localStorage.cardbush_personal_assistant_v1)).includes("data:image")'), false, 'images stay out of the inference profile');
    await openSettings();
    assert.equal(await read('document.querySelector("input[name=assistant-name]").value'), 'Lumi');
    assert.equal(await read('document.querySelector("textarea[name=assistant-persona]").value'), '温和、可靠');
    await fill(dialog+' input[name="assistant-name"]', ' '); await click(dialog+' button[type=submit]');
    await until('document.querySelector(".assistant-settings-error")?.textContent===fixture.uiText("zh")("assistantSettingsDialog.enterAName")');
    assert.equal(await read('document.activeElement.name'), 'assistant-name');
    await click(dialog+' .assistant-settings-close');
    await openSettings(); await read('fixture.hide();void 0'); assert.ok(await read('!!document.querySelector(".assistant-settings-dialog:modal")')); await click(dialog+' .assistant-settings-close');
    await read('fixture.show();void 0'); await until('!document.querySelector(".assistant-view").hidden');
    assert.equal(await read('!!document.querySelector(\'[data-nav-section=assistant][aria-label*="Lumi"]\')'), true);
    assert.equal(await read('document.querySelector(".assistant-view .topbar [role=combobox]")===null'), true, 'Assistant no longer mixes local conversation with a separate execution-host selector');
    assert.equal(await read(`!!document.querySelector('.assistant-view button[aria-label="Agent 配置"]')`), false, 'the Assistant does not offer team administration');
    await read('fixture.hide();void 0'); await until('document.querySelector(".assistant-view").hidden');
    await read('fixture.show();fixture.busy=true;void 0'); await until('document.querySelector(".assistant-character[data-state=thinking]")');
    const stageCue = cue => until(`document.querySelector('${stage} [data-cue=${cue}]')`);
    const checkAction = async state => {
      await until(`document.querySelector('${character}[data-state=${state}] svg[data-icon=card]')`);
      if (state !== 'idle') await stageCue(state);
      else assert.equal(await read(`document.querySelector('${stage} [data-cue]')===null`), true);
    };
    for (const state of ['idle','thinking','working','waiting','retrying','error']) {
      await read(`fixture.activity=${JSON.stringify(state)};void 0`);
      await checkAction(state);
    }
    await read('fixture.activity="working";void 0'); await checkAction('working');
    for (const state of ['connecting','listening','speaking','muted']) {
      await read(`fixture.callPhase(${JSON.stringify(state)});void 0`);
      await checkAction(state);
    }
    await read('fixture.callPhase(null);void 0'); await checkAction('working');
    for (const [mood,gesture] of [['happy','nod'],['curious','glance'],['caring','soften'],['surprised','lift']]) {
      await read(`fixture.expression={mood:'${mood}',replyId:'expression-${mood}',expiresAt:Date.now()+10000};void 0`);
      await until(`document.querySelectorAll('${stage} .assistant-icon-face[data-expression=${mood}][data-gesture=${gesture}] svg[data-icon=card]').length===1`);
    }
    for (const [tool,prop,gesture] of [
      ['read_file','page','scan'],['edit_file','pencil','write'],['search_plugins','lens','scan'],['terminal_exec','terminal','type'],
      ['linux_computer_use','screen','type'],['web_search','globe','tap'],['check_habit','book','tap'],['view_image','picture','tap'],
      ['assistant_event','clock','tap'],['subagent','team','tap'],['update_task_plan','checklist','tap'],['summary_for_user','bubble','tap'],
      ['await_subagents','hourglass','tap'],['call_tool','plug','tap'],['design','brush','write'],['unknown_tool','wrench','tap'],
    ]) {
      await read(`fixture.toolName='${tool}';void 0`);
      await until(`document.querySelector('${stage} .assistant-tool-prop[data-gesture=${gesture}] [data-tool-prop=${prop}] path')`);
      assert.equal(await read(`document.querySelectorAll('${stage} .assistant-tool-prop').length`), 1, 'switching tools replaces the prop');
    }
    await read('fixture.activity="thinking";fixture.toolName="search_plugins";delete fixture.expression;void 0');
    await until(`document.querySelector('${character}[data-state=thinking] svg[data-icon=card]')`);
    await until(`document.querySelector('${stage} [data-tool-prop=lens]') && !document.querySelector('${stage} [data-cue=thinking]')`);
    await read('delete fixture.toolName;void 0');
    await stageCue('thinking');
    await read('document.documentElement.dataset.motionPreference="off";fixture.activity="working";fixture.toolName="terminal_exec";void 0');
    await until(`document.querySelector('${stage} [data-tool-prop=terminal]')`);
    await read(`fixture.iconBeforeTheme=document.querySelector('${stage} svg[data-icon=card]');fixture.theme('bright');void 0`);
    await until('document.querySelector(".app.theme-bright")');
    assert.ok(await read(`fixture.iconBeforeTheme===document.querySelector('${stage} svg[data-icon=card]')`), 'theme changes preserve the selected icon');
    await read('fixture.toolName="edit_file";fixture.expression={mood:"happy",replyId:"reply-1",expiresAt:Date.now()+3100};void 0');
    await until(`document.querySelector('${stage}[data-state=working] [data-expression=happy]') && document.querySelector('${stage} [data-tool-prop=pencil]')`);
    const propStyle = `getComputedStyle(document.querySelector('${stage} .assistant-tool-prop'))`;
    await read('document.documentElement.dataset.windowVisible="false";void 0');
    assert.equal(await read(`${propStyle}.animationPlayState`), 'paused', 'props pause in a hidden window');
    assert.ok(await read(`getComputedStyle(document.querySelector('${stage} [data-expression]')).animationPlayState==='paused'`), 'the character pauses with its props');
    await read('delete document.documentElement.dataset.windowVisible;document.documentElement.dataset.motionPreference="on";void 0');
    assert.equal(await read(`${propStyle}.animationName`), 'none', 'the tool remains legible without motion');
    assert.ok(await read(`getComputedStyle(document.querySelector('${stage} [data-expression]')).animationName==='none'`), 'reduced motion retains a static character pose');
    await until(`!document.querySelector('${stage} [data-expression]') && document.querySelector('${stage}[data-state=working] [data-tool-prop=pencil]')`);
    await read('delete document.documentElement.dataset.motionPreference;void 0');
    await read('fixture.activity="waiting";void 0');
    await stageCue('waiting');
    assert.equal(await read(`!!document.querySelector('${stage} .assistant-tool-prop')`), false, 'waiting does not pretend to execute a tool');
    assert.equal(await read(`!!document.querySelector('${stage} [data-expression]')`), false, 'waiting clears the transient expression');
    await read('delete fixture.activity;delete fixture.expression;delete fixture.toolName;fixture.theme("dark");void 0');
    await stageCue('thinking');
    assert.equal(await read('localStorage.cardbush_personal_assistant_avatar_v1===fixture.legacyAvatar'), true, 'all animation regressions ran with the old avatar still saved');
    console.log('Assistant icons passed: presets, custom uploads, pixel fallback, shared previews, activities, reactions and tool cues.');
};
