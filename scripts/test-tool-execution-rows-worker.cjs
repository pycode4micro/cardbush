const assert = require('node:assert/strict');
const { join, resolve } = require('node:path');
const { writeFileSync } = require('node:fs');
const { app, BrowserWindow } = require('electron');
const directory = resolve(process.argv[2]);
app.disableHardwareAcceleration(); app.setPath('userData', join(directory, 'profile'));
const pause = () => new Promise(resolve => setTimeout(resolve, 90));
app.whenReady().then(async () => {
  const window = new BrowserWindow({show:false,width:780,height:640,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  window.webContents.on('console-message', event => { if(event.level==='error')console.error('Renderer:',event.message); });
  const run = code => window.webContents.executeJavaScript(code);
  const until = async code => { const end=Date.now()+5000; while(!await run(code)){if(Date.now()>end)throw Error('Timed out: '+code+'; '+await run('JSON.stringify({body:document.body.innerText,requests:requests.length,executions})')); await pause();} };
  try {
    await window.loadFile(join(directory,'index.html'));
    const url = window.webContents.getURL(); let navigations=0;
    window.webContents.on('will-navigate',()=>navigations++);
    await until('Boolean(document.querySelector(".tool-execution-summary"))');
    for (const theme of ['theme-dark', 'theme-bright']) {
      await run(`theme=${JSON.stringify(theme)};renderFixture();`); await pause();
      if(await run('document.querySelector(".tool-execution-summary").getAttribute("aria-expanded")==="false"'))
        await run('document.querySelector(".tool-execution-summary").click()');
      await until('document.querySelectorAll(".tool-execution-row").length===3');
      assert.deepEqual(await run('[...document.querySelectorAll("[data-execution-id]")].map(row=>row.dataset.executionId)'),
        ['running','search','shell'],'the latest action is next to the disclosure');
      assert.equal(await run('document.querySelectorAll(".tool-execution-output,.tool-output-actions").length'),0);
      assert.equal(await run('requests.length'),0,'opening a package cannot fetch hidden native results');
      assert.ok(await run('[...document.querySelectorAll(".tool-execution-row")].every(row=>row.offsetHeight<=32)'));
      assert.ok(await run(`[...document.querySelectorAll('.tool-execution-row')].every(row => {
        const label = row.querySelector('.tool-execution-row-label').getBoundingClientRect();
        const arrow = row.querySelector(':scope > svg:last-child').getBoundingClientRect();
        return arrow.left >= label.right && arrow.left - label.right <= 8;
      })`), 'detail arrows stay next to the labels, like the package entry');
      assert.ok(await run('document.documentElement.scrollWidth<=innerWidth'));
      await pause(); writeFileSync(resolve('tmp/tool-rows-'+theme+'.png'),(await window.webContents.capturePage()).toPNG());
      await run('document.querySelector("[data-execution-id=shell] .tool-execution-row").click()');
      await until('Boolean(document.querySelector(".tool-execution-output"))');
      assert.equal(await run('document.querySelector(".tool-execution-input")'),null,'identical tool-name summaries are not repeated');
      assert.ok(await run('!document.querySelector(".tool-execution-row-content").textContent.includes("SSH ·")'), 'terminal details do not add an execution-location badge');
      for (const language of ['en','zh']) {
        window.setSize(420,640);
        await run(`language=${JSON.stringify(language)};renderFixture();`); await pause();
        assert.ok(await run('!document.querySelector(".tool-execution-row-content").textContent.includes("SSH ·")'));
        assert.ok(await run('document.documentElement.scrollWidth<=innerWidth'), 'narrow terminal details fit in both languages');
        assert.ok(await run('Boolean(document.querySelector(".tool-output-toggle[aria-label]"))'), 'output controls retain translated accessibility labels');
      }
      window.setSize(780,640); await run('language="zh";renderFixture();'); await pause();
      await pause(); writeFileSync(resolve('tmp/tool-rows-detail-'+theme+'.png'),(await window.webContents.capturePage()).toPNG());
      await run('document.querySelector("[data-execution-id=search] .tool-execution-row").click()'); await pause();
      assert.equal(await run('document.querySelectorAll(".tool-execution-row-content").length'),1);
      assert.ok(await run('document.querySelector(".tool-execution-output").textContent===executions[1].output'),'complete output, including Unicode and line endings, survives disclosure');
      const layout = await run(`(() => {
        const output = document.querySelector('.tool-execution-output'), style = getComputedStyle(output);
        const input = document.querySelector('.tool-execution-input').getBoundingClientRect();
        const actions = document.querySelector('.tool-output-actions').getBoundingClientRect();
        const box = output.getBoundingClientRect();
        return {overflowY:style.overflowY, background:style.backgroundColor,
          scrollable:output.scrollHeight > output.clientHeight, wide:output.scrollWidth > output.clientWidth,
          height:box.height, inputTop:input.top, actionsTop:actions.top, actionsBottom:actions.bottom, outputTop:box.top};
      })()`);
      assert.equal(layout.overflowY, 'auto', 'message Markdown styles must not disable output scrolling');
      assert.equal(layout.background, 'rgba(0, 0, 0, 0)', 'output shares the detail surface');
      assert.ok(layout.scrollable && layout.wide && layout.height <= 320, 'long output is bounded and can scroll on both axes');
      assert.ok(Math.abs(layout.inputTop-layout.actionsTop) <= 1 && layout.outputTop-layout.actionsBottom <= 5,
        'summary and buttons share one compact toolbar above the output');
      await run(`window.outputBox=document.querySelector('.tool-execution-output').getBoundingClientRect();
        window.outerScrollTop=document.querySelector('.message-list').scrollTop;`);
      const outputPoint = await run('({x:Math.round(outputBox.left+40),y:Math.round(outputBox.top+40)})');
      window.webContents.sendInputEvent({type:'mouseMove',...outputPoint});
      window.webContents.sendInputEvent({type:'mouseWheel',...outputPoint,deltaY:-120,deltaX:0});
      await until('document.querySelector(".tool-execution-output").scrollTop > 0');
      assert.equal(await run('document.querySelector(".message-list").scrollTop'),await run('outerScrollTop'),'reading output does not scroll the conversation');
      await run('document.querySelector(".tool-execution-output").scrollTop=0');
      await pause(); writeFileSync(resolve('tmp/tool-rows-output-'+theme+'.png'),(await window.webContents.capturePage()).toPNG());
      await run('document.querySelector("[aria-label=复制输出]").click()'); await pause();
      assert.ok(await run('copied.at(-1)===executions[1].output'));
      await run('document.querySelector("[aria-label=换行]").click()'); await pause();
      assert.ok(await run('document.querySelector(".tool-execution-output").classList.contains("wrapped")'));
      assert.ok(await run('document.querySelector(".tool-execution-output").scrollWidth<=document.querySelector(".tool-execution-output").clientWidth+1'), 'wrapping removes horizontal overflow');
      await run('active=false; executions=executions.map(e=>e.id==="running"?{...e,state:"cancelled"}:e);renderFixture();'); await pause();
      assert.equal(await run('document.querySelectorAll(".tool-execution-row-content").length'),1,'completion cannot collapse the detail the user opened');
      await run('document.querySelector("[data-execution-id=search] .tool-execution-row").click()'); await pause();
    }
    await run('messageId="deferred";executions=[{...executions[0],id:"deferred",output:"",metadata:{nativeResultDeferred:true}}];renderFixture();'); await pause();
    await run('document.querySelector(".tool-execution-summary").click()'); await pause();
    assert.equal(await run('requests.length'),0);
    await run('document.querySelector(".tool-execution-row").click()');
    await until('requests.length===1');
    await run('requests[0].reject(Error("Fixture load failure"))');
    await until('document.body.textContent.includes("暂时无法读取执行详情")');
    assert.equal(await run('document.querySelector(".tool-execution-row-status")'),null,'a detail-fetch error does not add an execution failure badge');
    await run('document.querySelector(".tool-execution-detail-status button").click()');
    await until('requests.length===2');
    await run('document.querySelector(".tool-execution-row").click(); requests[1].resolve([{...executions[0],output:"Recovered output",metadata:{}}]);'); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-row-content")'),null,'a late result cannot reopen a closed row');
    await run('document.querySelector(".tool-execution-row").click()');
    await until('document.querySelector(".tool-execution-output")?.textContent==="Recovered output"');
    assert.equal(await run('requests.length'),2,'loaded facts are reused');
    await run('messageId="failure";executions=[{...executions[0],id:"failure",state:"failed",summary:"Permission denied",metadata:{error:{message:"Permission denied"}}}];renderFixture();'); await pause();
    await run('document.querySelector(".tool-execution-summary").click()'); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-row-status")'),null,'execution failures do not add a presentation badge');
    await run('document.querySelector(".tool-execution-row").click()'); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-error").textContent'),'Permission denied');
    assert.equal(await run('document.querySelector(".tool-execution-input")'),null,'the error message is not repeated as a command');
    await run('active=true;executions=[{...executions[0],state:"awaiting_permission",summary:"访问项目文件",metadata:{}}];renderFixture();'); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-row-status").textContent'),'等待授权');
    assert.ok(await run('!document.querySelector(".tool-execution-row").classList.contains("waiting")'),'permission text remains actionable without a separate color');
    for (const theme of ['theme-dark']) {
      for (const [id, name, result] of [
        ['nonzero', 'terminal_exec', {state:'exited',exitCode:7,stdout:'partial result',stderr:'error'}],
        ['diagnostic', 'terminal_exec', {state:'exited',exitCode:0,stdout:'recovered',stderr:'non-terminating error\r\n中文😀'}],
        ['warning', 'terminal_poll', {state:'running',exitCode:null,stdout:'',stderr:'download progress'}],
        ['normal', 'terminal_exec', {state:'exited',exitCode:0,stdout:'done',stderr:''}],
        ['spawn-failure', 'terminal_exec', {state:'failed',exitCode:null,stdout:'',stderr:'',error:'Unable to start'}],
        ['unrelated', 'search_file_content', {exitCode:1,output:'No matches'}],
      ]) {
        for (const nativeMetadata of [true, false]) {
          await run(`theme=${JSON.stringify(theme)};active=false;messageId=${JSON.stringify(id+theme+nativeMetadata)};
            executions=[{...executions[0],id:messageId,name:${JSON.stringify(name)},state:'completed',summary:'fixture command',
              output:${JSON.stringify(JSON.stringify(result))},metadata:${JSON.stringify(nativeMetadata ? {nativeResult:result} : {})}}];renderFixture();`);
          await pause();
          if(await run('document.querySelector(".tool-execution-summary").getAttribute("aria-expanded")==="false"'))
            await run('document.querySelector(".tool-execution-summary").click()');
          await until('Boolean(document.querySelector(".tool-execution-row"))');
          assert.equal(await run('document.querySelector(".tool-execution-row-status")?.textContent ?? null'),
            nativeMetadata && ['nonzero', 'spawn-failure'].includes(id) ? '执行失败' : null,
            'only known native terminal failure facts add an outcome label');
          assert.equal(await run('document.querySelector(".tool-execution-summary").textContent.includes("执行失败")'),false);
          assert.equal(await run('/\\d+\\s*(项操作|项失败|actions|tools)/i.test(document.querySelector(".tool-execution-summary").textContent)'),false);
          await run('document.querySelector(".tool-execution-row").click()'); await pause();
          assert.equal(await run('document.querySelector(".tool-execution-output").textContent'),JSON.stringify(result));
          assert.equal(await run('document.querySelector(".tool-execution-diagnostic")'),null,'raw diagnostics are retained without generated warnings');
        }
      }
    }
    // Replay title-bearing lifecycle updates without replacing the disclosure DOM.
    await run(`active=true;messageId='stable-title';executions=[{...executions[0],id:'stable',name:'call_tool',state:'queued',
      summary:'call_tool',output:'',metadata:{displayTitle:'核对产品资料',nativeResultDeferred:true}}];renderFixture();`);
    await pause();
    await run(`window.titleNode=document.querySelector('.tool-execution-label');window.summaryNode=document.querySelector('.tool-execution-summary');
      window.labels=[];window.titleHeight=summaryNode.getBoundingClientRect().height;
      window.labelObserver=new MutationObserver(()=>labels.push(titleNode.textContent));
      labelObserver.observe(document.querySelector('.tool-execution-block'),{subtree:true,childList:true,characterData:true});`);
    for (const state of ['running','awaiting_permission','running','completed']) {
      await run(`executions=executions.map(e=>({...e,state:${JSON.stringify(state)},summary:'call_tool'}));renderFixture();`); await pause();
      assert.equal(await run('document.querySelector(".tool-execution-label").textContent'),'核对产品资料');
      assert.ok(await run('titleNode===document.querySelector(".tool-execution-label") && summaryNode===document.querySelector(".tool-execution-summary")'));
      assert.equal(await run('summaryNode.getBoundingClientRect().height'),await run('titleHeight'));
    }
    if(await run('summaryNode.getAttribute("aria-expanded")==="false"')) await run('summaryNode.click()');
    await pause();
    await run('document.querySelector(".tool-execution-row").click()');
    await until('requests.length===3');
    // An old detail response has a stale title and state; it may enrich output only.
    await run(`requests[2].resolve([{...executions[0],state:'running',summary:'stale command',output:'Exact native result',metadata:{displayTitle:'旧的标题'}}]);`);
    await until('document.querySelector(".tool-execution-output")?.textContent==="Exact native result"');
    assert.equal(await run('document.querySelector(".tool-execution-label").textContent'),'核对产品资料');
    assert.equal(await run('document.querySelector(".tool-execution-status")'),null);
    assert.equal(await run('document.querySelector(".tool-execution-row-status")'),null);
    assert.equal(await run('document.querySelector(".tool-execution-row-duration")'),null);
    assert.ok(await run('document.querySelector(".tool-execution-summary").getAttribute("aria-label").endsWith("已返回")'));
    assert.ok(await run('labels.every(label=>label==="核对产品资料")'),'no fallback frame while lifecycle or details change');
    await run('labelObserver.disconnect()');
    await run(`fixtureSession='other-session';executions=executions.map(e=>({...e,metadata:{nativeResultDeferred:true}}));renderFixture();`); await pause();
    assert.equal(await run('requests.length'),3,'session switching cannot inherit the previous selection and start a read');
    assert.equal(await run('document.querySelector(".tool-execution-label").textContent'),require('../src/i18n/locales/zh.json').messages['toolExecutionState.call_tool'],'same call ID in another session must show the localized fallback, not a hydrated title');
    assert.equal(await run('document.body.textContent.includes("Exact native result")'),false,'session switching cannot expose stale details');
    // Keep a parallel title while another call starts/finishes, then advance once.
    await run(`messageId='parallel-title';executions=[{...executions[0],id:'first',state:'running',metadata:{displayTitle:'读取产品资料'}},
      {...executions[0],id:'second',state:'queued',metadata:{displayTitle:'核对部门制度'}}];renderFixture();`); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-label").textContent'),'读取产品资料');
    await run(`executions=executions.map(e=>e.id==='second'?{...e,state:'running'}:e);renderFixture();`); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-label").textContent'),'读取产品资料');
    await run(`executions=executions.map(e=>e.id==='first'?{...e,state:'completed'}:e);renderFixture();`); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-label").textContent'),'核对部门制度');
    await run(`executions=executions.map(e=>({...e,state:'completed'}));renderFixture();`); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-label").textContent'),'核对部门制度');
    await run(`executions=executions.map(e=>e.id==='first'?{...e,state:'awaiting_permission'}:e);renderFixture()`); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-label").textContent'),'读取产品资料');
    await run(`executions=executions.map(e=>({...e,state:'completed'}));renderFixture()`); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-label").textContent'),'核对部门制度',
      'a late approval settling must restore the latest action in both live and replayed history');
    // Old tool_not_exposed receipts keep their raw diagnostics out of the user-facing row and details.
    await run(`window.previousRows=executions;messageId='invalid-title';active=true;
      const failure='Tool _display_title is not exposed to this Turn.';
      executions=[{...executions[0],id:'invalid-title',name:'_display_title',state:'failed',success:false,
        output:'',summary:failure,metadata:{error:{code:'tool_not_exposed',message:failure}}}];renderFixture();`);
    await pause();
    if(await run('document.querySelector(".tool-execution-summary").getAttribute("aria-expanded")==="false"'))
      await run('document.querySelector(".tool-execution-summary").click()');
    await until('Boolean(document.querySelector("[data-execution-id=invalid-title] .tool-execution-row"))');
    await run('document.querySelector(".tool-execution-row").click()');
    await until('Boolean(document.querySelector(".tool-execution-error"))');
    for (const locale of ['zh','en','zh']) {
      const labels = require('../src/i18n/locales/' + locale + '.json').messages;
      await run(`language=${JSON.stringify(locale)};renderFixture();`); await pause();
      assert.equal(await run('document.querySelector(".tool-execution-row-label").textContent'), labels['toolExecutionState.invalidToolCall']);
      assert.ok((await run('document.querySelector(".tool-execution-row").getAttribute("aria-label")')).includes(labels['toolExecutionState.invalidToolCall']));
      assert.equal(await run('document.querySelector(".tool-execution-error").textContent'), labels['toolExecutionState.displayTitleCallFailure']);
      assert.equal(await run('document.body.innerText.includes("_display_title")'), false);
    }
    await run('executions=previousRows');
    // No model title. Use only the admitted action, including after locale changes.
    await run(`messageId='patch-action';active=true;executions=[{...executions[0],id:'patch-action',name:'apply_patch',
      state:'running',metadata:{toolAction:{kind:'patch',files:[{kind:'update',file:'main.ts'}]},
        nativeResult:{patch:'private patch content'}}}];renderFixture();`);
    await pause();
    if(await run('document.querySelector(".tool-execution-summary").getAttribute("aria-expanded")==="false"'))
      await run('document.querySelector(".tool-execution-summary").click()');
    await until('Boolean(document.querySelector("[data-execution-id=patch-action] .tool-execution-row"))');
    for (const locale of ['zh','en','zh']) {
      const labels = require('../src/i18n/locales/' + locale + '.json').messages;
      const target = labels['toolExecutionState.editTarget'].replace('{file}', 'main.ts');
      await run('language=' + JSON.stringify(locale) + ';renderFixture();'); await pause();
      assert.equal(await run('document.querySelector(".tool-execution-label").textContent'), target);
      assert.equal(await run('document.querySelector(".tool-execution-row-label").textContent'), target);
      assert.ok((await run('document.querySelector(".tool-execution-row").getAttribute("aria-label")')).includes(target));
      assert.equal(await run('document.body.innerText.includes("private patch content")'), false);
    }
    await run('executions=previousRows');
    // Both collapsed and expanded descriptions switch language without restoring status text.
    await run(`messageId='localized-title';active=true;executions=[{...executions[0],id:'localized',name:'terminal_exec',state:'completed',
      metadata:{displayTitle:'Check project type errors',displayTitles:{zh:'检查项目类型错误',en:'Check project type errors'}}}];renderFixture();`);
    await pause();
    if(await run('document.querySelector(".tool-execution-summary").getAttribute("aria-expanded")==="false"'))
      await run('document.querySelector(".tool-execution-summary").click()');
    for (const [locale, title] of [['zh','检查项目类型错误'],['en','Check project type errors'],['zh','检查项目类型错误']]) {
      await run(`language=${JSON.stringify(locale)};renderFixture();`); await pause();
      assert.equal(await run('document.querySelector(".tool-execution-label").textContent'), title);
      assert.equal(await run('document.querySelector(".tool-execution-row-label").textContent'), title);
      assert.equal(await run('document.querySelector(".tool-execution-status,.tool-execution-row-status")'), null);
    }
    // Every tool type and result uses the same theme gray, including failed groups.
    // Compare settled colors; a reused summary can still be transitioning from
    // the previous theme while newly mounted detail rows already use the next.
    const colorCheckStyles = await window.webContents.insertCSS('.tool-execution-block,.tool-execution-summary,.tool-execution-row{transition:none!important}');
    await run('window.savedExecutions=executions;window.savedTheme=theme');
    for (const theme of ['theme-dark', 'theme-bright', 'theme-dark has-custom-background']) {
      for (const state of ['running', 'failed', 'completed']) {
        await run(`theme=${JSON.stringify(theme)};active=true;messageId='neutral-tools';
          executions=['read_file','terminal_exec','search_skills','mcp__fixture__read'].map((name,index)=>({
            ...savedExecutions[0],id:'neutral-'+index,name,state:${JSON.stringify(state)},metadata:{}}));renderFixture();`);
        await pause();
        if(await run('document.querySelector(".tool-execution-summary").getAttribute("aria-expanded")==="false"'))
          await run('document.querySelector(".tool-execution-summary").click()');
        await until('document.querySelectorAll(".tool-execution-row").length===4');
        const colors = await run(`[...document.querySelectorAll('.tool-logo,.tool-execution-label,.tool-execution-row-label')]
          .map(node=>({className:node.getAttribute('class'),color:getComputedStyle(node).color}))`);
        assert.equal(new Set(colors.map(node => node.color)).size,1,
          theme + ' / ' + state + ': summaries, descriptions and icons share the theme gray: ' + JSON.stringify(colors));
        assert.equal(await run('document.querySelector(".tool-execution-block.warning,.tool-execution-block.danger,.tool-execution-status,.tool-execution-row-status")'),null);
      }
      await pause(); writeFileSync(resolve('tmp/tool-rows-neutral-'+theme.split(' ')[0]+'.png'),(await window.webContents.capturePage()).toPNG());
    }
    await window.webContents.removeInsertedCSS(colorCheckStyles);
    await run('theme=savedTheme;executions=savedExecutions;renderFixture()'); await pause();
    // Narrow layouts retain a single line and fixed-size icons even for long titles.
    await run(`executions=executions.map(e=>({...e,metadata:{displayTitle:'核对'.repeat(80)}}));document.querySelector('.message-list').style.width='220px';renderFixture();`); await pause();
    assert.ok(await run('document.querySelector(".tool-execution-summary").getBoundingClientRect().width<=220'));
    assert.equal(await run('document.querySelector(".tool-execution-summary").getBoundingClientRect().height'),await run('titleHeight'));
    assert.ok(await run('[...document.querySelectorAll(".tool-execution-summary svg")].every(svg=>svg.getBoundingClientRect().width>=15)'));
    await run('document.querySelector(".tool-execution-row").click()'); await pause();
    assert.ok(await run('document.querySelector(".tool-execution-row-content").scrollWidth<=document.querySelector(".tool-execution-row-content").clientWidth'), 'narrow details keep the toolbar and output within the row');
    for (const language of ['zh', 'en']) {
      await run(`language=${JSON.stringify(language)};messageId='context-budget-'+language;active=false;
        document.querySelector('.message-list').style.width='100%';
        executions=[{...executions[0],id:messageId,name:'runtime_context_compaction',state:'completed',output:'',
          metadata:{runtimeMaintenance:'context_compaction',estimatedInputTokens:145045,usableInputTokens:272000,
            compactionTriggerTokens:141952,triggerRatio:0.5332536764705882,summarizedTurnCount:1,activeTurnCheckpointed:true}}];renderFixture();`);
      await pause();
      await until('Boolean(document.querySelector(".tool-execution-summary"))');
      if (await run('document.querySelector(".tool-execution-summary").getAttribute("aria-expanded")==="false"'))
        await run('document.querySelector(".tool-execution-summary").click()');
      await until('Boolean(document.querySelector(".runtime-context-compaction-metrics"))');
      const metrics = await run('document.querySelector(".runtime-context-compaction-metrics").textContent');
      assert.match(metrics, /145k \/ 142k/);
      assert.match(metrics, /102\.2%/);
      assert.doesNotMatch(metrics, /272k|53\.3%/);
      assert.equal(await run('document.querySelector(".runtime-context-compaction-metrics").title'), '145,045 / 141,952 tokens');
      await pause(); writeFileSync(resolve('tmp/context-compaction-window-'+language+'.png'), (await window.webContents.capturePage()).toPNG());
      await run(`executions=[...executions,{...executions[0],id:messageId+'-next'}];renderFixture()`);await pause();
      assert.deepEqual(await run('[...document.querySelectorAll(".runtime-context-compaction-detail")].map(el=>el.dataset.executionId)'),
        ['context-budget-'+language+'-next','context-budget-'+language], 'maintenance calls follow the same display order');
    }
    // Real script steps carry the dispatch title. Show it once and keep each
    // return value independently accessible, even when events arrive late.
    const beforeTree = await run('requests.length');
    await run(`language='zh';theme='theme-dark';active=true;messageId='script-tree';
      window.step=(id,name,state='completed')=>({...savedExecutions[0],id,name,state,
        summary:'核对项目配置',metadata:{displayTitle:'核对项目配置'},output:'result-'+id});
      window.batch=[step('batch','exec'),step('batch:child:0','list_directory'),
        step('batch:child:1','read_file'),step('batch:child:2','terminal_exec','running')];
      executions=batch.map(e=>({...e,output:'',metadata:{...e.metadata,nativeResultDeferred:true}}));renderFixture();`);
    await until('document.querySelector(".tool-batch-count")?.textContent==="3 步"');
    assert.equal(await run('document.querySelector(".tool-call-tree")'), null);
    await run('document.querySelector(".tool-execution-summary").click()'); await pause();
    assert.equal(await run('document.querySelectorAll(".tool-call-tree > li").length'),4);
    assert.deepEqual(await run('[...document.querySelectorAll(".tool-call-tree [data-execution-id]")].map(el=>el.dataset.executionId)'),
      ['batch:child:2','batch:child:1','batch:child:0','batch'],'show recent steps first and keep the dispatch receipt last');
    assert.equal(await run('document.querySelector(".tool-execution-block").innerText.split("核对项目配置").length'),2);
    assert.equal(await run('document.querySelector("[data-execution-id=\'batch:child:1\'] .tool-execution-row-label").textContent'),
      require('../src/i18n/locales/zh.json').messages['toolExecutionState.read_file']);
    assert.equal(await run('requests.length'),beforeTree,'opening the tree does not request hidden payloads');
    const captureTree = async name => {
      await window.webContents.capturePage();
      await pause(); await pause();
      const rect = await run(`({x:16,y:13,width:425,height:Math.ceil(document.querySelector('.tool-execution-block').getBoundingClientRect().bottom+12)})`);
      writeFileSync(resolve('tmp/tool-tree-'+name+'.png'),(await window.webContents.capturePage(rect)).toPNG());
    };
    await captureTree('batch');
    await run(`document.querySelector('[data-execution-id="batch:child:1"] button').click()`); await pause();
    assert.equal(await run('requests.length'),beforeTree+1);
    await run('requests.at(-1).resolve(batch)'); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-output").textContent'),'result-batch:child:1');
    assert.equal(await run('document.querySelector(".tool-execution-input")'),null);
    await run(`executions=batch.map(e=>e.state==='running'?{...e,state:'failed'}:e);
      language='en';theme='theme-bright';document.querySelector('.message-list').style.width='220px';renderFixture();`);
    const {uiText}=await import('@cardbush/platform/i18n');
    const english=uiText('en');
    await until(`document.querySelector(".tool-batch-count")?.textContent===${JSON.stringify(english('toolExecutionBlock.batchSteps',{count:3}))}`);
    assert.equal(await run(`document.querySelector('[data-execution-id="batch:child:2"] .tool-execution-row-status').textContent`),
      english('automationPanel.failed'),'failure stays on the affected step');
    assert.equal(await run('document.querySelector(".tool-execution-output").textContent'),'result-batch:child:1');
    assert.equal(await run('document.querySelector(".tool-batch-dispatch .tool-execution-row-label").textContent'),
      require('../src/i18n/locales/en.json').messages['toolExecutionBlock.dispatchReceipt']);
    assert.ok(await run('[...document.querySelectorAll(".tool-call-tree,.tool-execution-summary")].every(el=>el.scrollWidth<=el.clientWidth+1)'));
    await run('document.querySelector(".tool-batch-dispatch button").click()'); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-output").textContent'),'result-batch');
    await run(`messageId='mixed-tree';language='zh';theme='theme-dark';document.querySelector('.message-list').style.width='100%';
      executions=[batch[1],step('unrelated','read_file'),batch[0],step('second','exec'),
        step('second:child:0','read_file','awaiting_permission'),batch[2],step('orphan:child:0','read_file')];renderFixture();`);
    await until('document.querySelector(".tool-execution-summary").getAttribute("aria-expanded")==="false"');
    await run('document.querySelector(".tool-execution-summary").click()'); await pause();
    assert.equal(await run('document.querySelectorAll(".tool-batch-toggle").length'),2);
    assert.equal(await run('document.querySelectorAll(".tool-execution-detail").length'),2,'independent and orphan calls remain separate');
    assert.deepEqual(await run(`[...document.querySelectorAll('.tool-call-tree > li > :first-child')].map(row=>row.dataset.branchId||row.dataset.executionId)`),
      ['orphan:child:0','second','batch','unrelated'],'reverse roots only, leaving each child with its own batch');
    assert.ok(await run('document.querySelector("[data-branch-id=second]").textContent.includes("等待授权")'));
    await run('document.querySelector("[data-branch-id=batch]").click()'); await pause();
    assert.equal(await run('document.querySelectorAll(".tool-call-tree .tool-call-tree > li").length'),3);
    assert.equal(await run('document.querySelector("[data-branch-id=second]").getAttribute("aria-expanded")'),'false');
    assert.ok(await run(`document.querySelector('.tool-batch-steps .tool-execution-row-label').getBoundingClientRect().left >
      document.querySelector('.tool-batch-toggle .tool-execution-row-label').getBoundingClientRect().left`));
    assert.equal(await run(`getComputedStyle(document.querySelector('.tool-batch-steps > li'),'::before').borderBottomStyle`),'solid');
    await run(`executions=executions.map(e=>{
      const title=e.id==='unrelated'?'读取项目说明':e.id==='orphan:child:0'?'检查运行日志':e.id.startsWith('second')?'验证构建环境':e.summary;
      return {...e,summary:title,metadata:{displayTitle:title}};
    });renderFixture()`);
    await until('document.querySelector("[data-branch-id=second]").textContent.includes("验证构建环境")');
    assert.equal(await run('document.querySelector(".tool-execution-label").textContent'),'验证构建环境',
      'an expanded mixed group keeps the current purpose and permission priority');
    await captureTree('mixed');
    // The same text boundary can start with a batch and acquire more top-level
    // calls. The selected step must remain visible throughout that transition.
    await run(`messageId='growing';active=true;executions=batch.slice(0,3);
      window.deferredStep=n=>({...step('batch:child:'+n,'read_file'),output:'',metadata:{nativeResultDeferred:true}});
      window.clickStep=n=>document.querySelector('[data-execution-id="batch:child:'+n+'"] .tool-execution-row').click();
      renderFixture()`);
    await until('document.querySelector(".tool-execution-summary").getAttribute("aria-expanded")==="false"');
    await run('document.querySelector(".tool-execution-summary").click()'); await pause();
    await run('clickStep(0)'); await pause();
    const firstOutput='result-batch:child:0';
    assert.equal(await run('document.querySelector(".tool-execution-output").textContent'),firstOutput);
    await run(`window.openStep=document.querySelector(".tool-execution-output");
      window.openButton=document.querySelector(".tool-execution-detail.expanded .tool-execution-row");
      openButton.focus({preventScroll:true})`);
    await run("executions=[...executions,step('next','terminal_exec','running')];renderFixture()"); await pause();
    assert.equal(await run('document.querySelector(".tool-batch-toggle").getAttribute("aria-expanded")'),'true');
    assert.equal(await run('document.querySelector(".tool-execution-output").textContent'),firstOutput);
    assert.equal(await run('openStep === document.querySelector(".tool-execution-output") && document.activeElement === openButton'),true,
      'a new sibling must keep the original output node and keyboard focus');
    const beforeGrowth=await run('requests.length');
    for(let n=2;n<8;n++){
      await run(`executions=[...executions,deferredStep(${n})];renderFixture()`); await pause();
    }
    assert.equal(await run('requests.length'),beforeGrowth,'unopened siblings do not reload the entire turn');
    await run('clickStep(2)'); await until(`requests.length===${beforeGrowth+1}`);
    await run('executions=[...executions,deferredStep(8)];renderFixture()'); await pause();
    await run('clickStep(3)'); await pause();
    assert.equal(await run('requests.length'),beforeGrowth+1,'a pending turn read is shared across selected steps');
    await run(`requests.at(-1).resolve([step('batch:child:2','read_file'),step('batch:child:3','read_file')])`);
    await until('document.querySelector(".tool-execution-output")?.textContent==="result-batch:child:3"');
    await run('clickStep(8)'); await until(`requests.length===${beforeGrowth+2}`);
    await run(`fixtureSession='new-session';renderFixture()`); await pause();
    assert.equal(await run('requests.length'),beforeGrowth+2);
    assert.equal(await run('document.querySelector(".tool-execution-summary").getAttribute("aria-expanded")'),'false');
    await run('document.querySelector(".tool-execution-summary").click()'); await pause();
    await run('document.querySelector(".tool-batch-toggle").click()'); await pause();
    await run('clickStep(8)'); await until(`requests.length===${beforeGrowth+3}`);
    await run(`requests.at(-1).resolve([{...step('batch:child:8','read_file'),output:'current session'}])`);
    await until('document.querySelector(".tool-execution-output")?.textContent==="current session"');
    await run(`requests.at(-2).resolve([{...step('batch:child:8','read_file'),output:'stale session'}])`); await pause();
    assert.equal(await run('document.querySelector(".tool-execution-output").textContent'),'current session');

    for(const locale of ['zh','en']){
      const t=uiText(locale);
      await run(`language=${JSON.stringify(locale)};messageId='partial-failure-'+language;
        theme=language==='en'?'theme-bright':'theme-dark';active=false;
        document.querySelector('.message-list').style.width='220px';
        executions=[batch[0],{...batch[1],state:'failed',success:false},batch[2]];renderFixture()`); await pause();
      const stepCount=t('toolExecutionBlock.batchSteps',{count:2});
      assert.equal(await run('document.querySelector(".tool-batch-count").textContent'),stepCount);
      assert.ok((await run('document.querySelector(".tool-execution-summary").getAttribute("aria-label")')).includes(stepCount),
        'the accessible history name includes the plain step count');
      await run(`executions=[...executions,step('other','wait')];renderFixture()`); await pause();
      assert.equal(await run('document.querySelector(".tool-execution-summary .tool-batch-count")'),null,
        'a later wait must not inherit an earlier batch failure or count');
      const mixedLabel=await run('document.querySelector(".tool-execution-summary").getAttribute("aria-label")');
      await run(`executions=[batch[0],batch[1],batch[2],step('other','wait')];renderFixture()`); await pause();
      assert.equal(await run('document.querySelector(".tool-execution-summary").getAttribute("aria-label")'),mixedLabel);
      await run(`active=true;executions=[batch[0],{...batch[1],state:'failed',success:false},batch[2],
        step('other','wait'),step('batch:child:2','terminal_exec','awaiting_permission')];renderFixture()`); await pause();
      await run('document.querySelector(".tool-execution-summary").click()'); await pause();
      assert.equal(await run('document.querySelector(".tool-batch-toggle .tool-execution-row-status").innerText'),
        t('toolExecutionState.awaitingPermission'));
      assert.equal(await run('document.querySelector(".tool-batch-toggle .tool-batch-count").innerText'),
        t('toolExecutionBlock.batchSteps',{count:3}));
      assert.ok(await run(`[...document.querySelectorAll('.tool-batch-count,.tool-batch-toggle,.tool-execution-summary,.tool-execution-status,.tool-execution-row-status')]
        .every(el=>el.clientWidth>0&&el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1)`),
        'narrow batch labels and permission states fit without clipping');
    }
    await run(`language='zh';messageId='reading-history';active=true;
      window.list=document.querySelector('.message-list'); list.style.width='100%';list.style.height='235px';
      window.makeRow=i=>({...step('call-'+i,'read_file'),metadata:{displayTitle:'检查文件 '+i}});
      executions=Array.from({length:30},(_,i)=>makeRow(i));renderFixture()`);
    await until('document.querySelector(".tool-execution-summary").getAttribute("aria-expanded")==="false"');
    await run('document.querySelector(".tool-execution-summary").click()');await pause();
    await run(`window.row=document.querySelector('[data-execution-id=call-12]');row.querySelector('button').click()`);
    await until('row.querySelector(".tool-execution-output")?.textContent==="result-call-12"');
    await run('row.scrollIntoView({block:"center",behavior:"instant"})');await pause();
    const top=await run('row.getBoundingClientRect().top');
    for (let i=30;i<=32;i++) {
      await run(`executions=[...executions,makeRow(${i})];renderFixture()`);await pause();
      assert.equal(await run('document.querySelector("[data-execution-id]").dataset.executionId'),'call-'+i);
      assert.equal(await run('document.querySelector(".tool-execution-label").textContent'),'检查文件 '+i);
      assert.equal(await run('row.querySelector(".tool-execution-output").textContent'),'result-call-12');
      assert.ok(Math.abs(await run('row.getBoundingClientRect().top')-top)<=1,'prepending steps must keep the selected result in place');
    }
    await run('row.querySelector("button").click()');await pause();
    await run('list.scrollTop=0;executions=[...executions,makeRow(33)];renderFixture()');await pause();
    assert.equal(await run('list.scrollTop'),0,'the start of the list stays visible while following the latest action');
    assert.equal(window.webContents.getURL(),url); assert.equal(navigations,0);
    console.log('Tool rows UI passed: both themes, compact rows, one detail, exact output/copy, wrap, completion, lazy hydration, retry, late results, zero navigation.');
  } finally { window.destroy(); }
}).then(()=>app.exit(0)).catch(error=>{console.error(error);app.exit(1);});
