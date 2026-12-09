const assert = require('node:assert/strict');

module.exports = async ({ read, until, win }) => {
  const code = `$value = '${'abcdefghij'.repeat(120)}'\n\n    Write-Output $value\n`;
  const content = ['Fixture', '', '```powershell', code.slice(0, -1), '```',
    '', '```', code.slice(0, -1), '```'].join('\n');
  const reply = '[data-message-id="markdown-overflow"]';
  await read(`
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async text => { fixture.copiedMarkdownCode = text; },
    } });
    fixture.entries.push({ id: 'markdown-overflow', role: 'assistant', content: ${JSON.stringify(content)},
      source: 'page', visibility: 'conversation', createdAt: new Date().toISOString() });
  `);
  const blocks = `${reply} .markdown-code-block`;
  await until(`document.querySelectorAll(${JSON.stringify(blocks)}).length === 2
    && !!document.querySelector(${JSON.stringify(reply + ' .syntax-highlighted .token')})`);

  const bounds = win.getBounds();
  for (const [width, theme, language] of [[800, 'dark', 'zh'], [430, 'bright', 'en']]) {
    win.setSize(width, bounds.height);
    await read(`fixture.theme('${theme}'); fixture.language('${language}')`);
    await until(`innerWidth === ${width} && !!document.querySelector('.app.theme-${theme}')`);
    for (let index = 0; index < 2; index++) {
      const onBlock = expression => read(`(() => {
        const block = document.querySelectorAll(${JSON.stringify(blocks)})[${index}];
        const pre = block.querySelector('pre');
        const wrap = block.querySelector('button[aria-pressed]');
        const copy = block.querySelector('button:last-child');
        ${expression}
      })()`);
      assert.deepEqual(await onBlock(`
        const outer = block.getBoundingClientRect();
        const bubble = block.closest('.assistant-text-bubble').getBoundingClientRect();
        const scroll = block.closest('.assistant-messages').getBoundingClientRect();
        return {
          fits: outer.left >= bubble.left && outer.right <= bubble.right && outer.right <= scroll.right,
          wrapVisible: wrap.getBoundingClientRect().right <= outer.right,
          copyVisible: copy.getBoundingClientRect().right <= outer.right,
          scrolls: pre.scrollWidth > pre.clientWidth,
        };
      `), { fits: true, wrapVisible: true, copyVisible: true, scrolls: true });
      assert.equal(await onBlock(`
        pre.scrollLeft = pre.scrollWidth;
        return pre.scrollLeft > 0;
      `), true, 'long lines scroll inside the code area');
      const unwrappedHeight = await onBlock('wrap.click(); return pre.clientHeight;');
      await until(`document.querySelectorAll(${JSON.stringify(blocks)})[${index}]
        .querySelector('button[aria-pressed]').getAttribute('aria-pressed') === 'true'`);
      assert.deepEqual(await onBlock(`
        return {
          wraps: pre.clientHeight > ${unwrappedHeight} && pre.scrollWidth <= pre.clientWidth + 1,
          preservesWhitespace: getComputedStyle(pre.querySelector('code')).whiteSpace === 'pre-wrap',
          text: pre.textContent,
        };
      `), { wraps: true, preservesWhitespace: true, text: code });
      await onBlock("fixture.copiedMarkdownCode = ''; copy.click();");
      await until(`fixture.copiedMarkdownCode === ${JSON.stringify(code)}`);
      await onBlock('wrap.click();');
    }
  }

  // The offscreen window has no OS keyboard focus. Force Chromium's focus
  // pseudo-classes to check the viewport and message styles independently.
  const debuggerClient = win.webContents.debugger;
  debuggerClient.attach();
  try {
    await debuggerClient.sendCommand('DOM.enable');
    await debuggerClient.sendCommand('CSS.enable');
    const { root } = await debuggerClient.sendCommand('DOM.getDocument');
    for (const [selector, outline] of [['.assistant-messages', 'none'], [reply + ' article', 'solid']]) {
      const { nodeId } = await debuggerClient.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector });
      await debuggerClient.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['focus', 'focus-visible'] });
      assert.equal(await read(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).outlineStyle`), outline);
    }
  } finally {
    debuggerClient.detach();
  }
  win.setBounds(bounds);
  await read(`
    document.documentElement.dataset.motionPreference='off';
    fixture.entries.push({id:'table-delivery',role:'assistant',source:'page',visibility:'conversation',
      createdAt:new Date().toISOString(),content:'| A | B |\\n| --- | --- |\\n| C | D |\\n\\nFollowing paragraph'});
  `);
  const delivered = '[data-message-id="table-delivery"] .markdown-content';
  await until(`!!document.querySelector('${delivered} [data-rich-block="entering"]')`);
  assert.equal(await read(`getComputedStyle(document.querySelector('${delivered} p')).visibility`),'hidden','personal Assistant holds subsequent prose');
  await until(`!document.querySelector('${delivered} [data-rich-block]') && getComputedStyle(document.querySelector('${delivered} p')).visibility==='visible'`);
  // Paste a spreadsheet, continue typing at its tail and send it through the
  // actual Assistant composer. Verify the editable viewport and saved message.
  const header = '| 系统sku | 唯品可用实际库存数<br>(唯品仓公有可用数-唯品仓虚拟库存数) | 直播仓改sku可审单 | 直播仓需要调货 | 畅销标签 | 是否劝退 |';
  const rows = Array.from({length:12},(_,i)=>'| KXUXA25271A117'+i+' | 1 | | 需要调货 | | |');
  const sheet = [header,'| - | - | - | - | - | - |',...rows].join('\n');
  assert.equal(await read(`!!document.querySelector('${reply} .user-message-toggle')`),false,'Assistant replies remain fully visible');
  for (const width of [810,430]) {
    win.setSize(width,bounds.height);
    await until(`innerWidth === ${width} && !!document.querySelector('.assistant-composer-dock textarea')`);
    await read(`(() => {
      const input = document.querySelector('.assistant-composer-dock textarea');
      input.focus(); input.select(); const d = new DataTransfer();
      d.setData('text/plain', ${JSON.stringify(sheet)});
      input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true}));
    })()`);
    const editor = '.assistant-composer-dock [data-composer-input][contenteditable]';
    await until(`document.querySelectorAll('${editor} tbody tr').length === 12`);
    const geometry = await read(`(() => {
      const e=document.querySelector('${editor}'), tail=e.querySelector('[data-composer-table-tail]');
      const rect=e.getBoundingClientRect(), line=tail?.getBoundingClientRect(), s=e.closest('.composer-surface');
      const left=e.scrollLeft;
      e.scrollLeft=e.scrollWidth;
      const scrolled=e.scrollLeft; e.scrollLeft=left;
      return {focused:document.activeElement===e,caret:!!tail && tail.contains(getSelection().focusNode),scroll:e.scrollTop,
        visible:!!line && line.top>=rect.top-1 && line.bottom<=rect.top+e.clientHeight+1,
        left,scrolled,contained:s.scrollWidth<=s.clientWidth+1};
    })()`);
    assert.ok(geometry.focused && geometry.caret && geometry.scroll>0 && geometry.visible && geometry.contained && geometry.left===0,
      'pasted table leaves its insertion line visible at '+width+'px: '+JSON.stringify(geometry));
    assert.equal(geometry.scrolled>0,width===430,'only the narrow editor needs horizontal scrolling');
    const note='请核对库存 '+width;
    await win.webContents.insertText(note);
    await read(`document.querySelector('${editor}').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`);
    const sent = sheet+'\n\n'+note;
    await until(`fixture.sent.at(-1)?.text === ${JSON.stringify(sent)}`);
    const id=await read(`fixture.entries.findLast(e=>e.content===${JSON.stringify(sent)}).id`);
    const bubble='[data-message-id="'+id+'"] .assistant-text-bubble';
    await until(`document.querySelectorAll('${bubble} tbody tr').length===12`);
    const viewport = bubble+' .user-message-viewport', toggle = bubble+' .user-message-toggle';
    await until(`document.querySelector('${toggle}')?.getAttribute('aria-expanded')==='false'
      && !document.querySelector('${bubble}').getAnimations().length`);
    const measure = () => read(`(() => {
      const v=document.querySelector('${viewport}'), line=parseFloat(getComputedStyle(v).lineHeight);
      return {lines:v.clientHeight/line, top:v.getBoundingClientRect().top,
        last:v.querySelector('p:last-child').getBoundingClientRect().bottom, bottom:v.getBoundingClientRect().bottom};
    })()`);
    const folded = await measure();
    assert.ok(Math.abs(folded.lines-6)<0.1 && folded.last>folded.bottom,'long sent table starts folded at six lines');
    const toggleAndPaint = () => read(`(async () => {
      document.querySelector('${toggle}').click();
      for(let i=0;i<3;i++) await new Promise(requestAnimationFrame);
    })()`);
    await toggleAndPaint();
    const expanded = await measure();
    assert.ok(expanded.last<=expanded.bottom+1 && expanded.lines>6,'expansion reveals every row and the trailing note');
    assert.ok(Math.abs(expanded.top-folded.top)<=2,'opening the latest table keeps the reading position: '+JSON.stringify({folded,expanded}));
    const displayed=await read(`(() => {
      const b=document.querySelector('${bubble}'), cells=b.querySelectorAll('th'), w=b.querySelector('.markdown-table-scroll');
      w.scrollLeft=w.scrollWidth;
      return {cols:cells.length,br:!!cells[1].querySelector('br'),note:b.querySelector('p:last-child')?.textContent,
        left:w.scrollLeft,contained:b.scrollWidth<=b.clientWidth+1 && b.closest('.assistant-messages').scrollWidth<=b.closest('.assistant-messages').clientWidth+1};
    })()`);
    assert.deepEqual([displayed.cols,displayed.br,displayed.note],[6,true,note]);
    assert.equal(displayed.contained,true,'the bubble and transcript keep their width');
    assert.equal(displayed.left>0,width===430,'only the narrow sent table needs horizontal scrolling');
    // Scroll to the lower control as a reader would when finishing the table.
    const buttonTop = () => read(`document.querySelector('${toggle}').getBoundingClientRect().top`);
    await read(`(() => { const list=document.querySelector('${toggle}').closest('.message-list'); list.scrollTop=list.scrollHeight; })()`);
    const beforeCollapse = await buttonTop();
    await toggleAndPaint();
    assert.equal(await read(`document.querySelector('${toggle}').getAttribute('aria-expanded')`),'false');
    assert.ok(Math.abs((await buttonTop())-beforeCollapse)<=2,'collapsing at the bottom keeps the control in place');
  }
  // The same single paragraph fits at desktop width and folds solely due to
  // wrapping in a narrow pane. Widening the pane must remove the toggle.
  const reflow='[data-message-id="wrap-only"]';
  await read(`fixture.entries.push({id:'wrap-only',role:'user',source:'text',visibility:'conversation',
    createdAt:new Date().toISOString(),content:${JSON.stringify('检查表格里面的数据。'.repeat(18))}});void 0`);
  await until(`document.querySelector('${reflow} .user-message-toggle')?.getAttribute('aria-expanded')==='false'`);
  assert.equal(await read(`getComputedStyle(document.querySelector('${reflow} p')).lineHeight`),
    await read(`getComputedStyle(document.querySelector('${reflow} .user-message-viewport')).lineHeight`),
    'the preview height matches the rendered lines of text');
  win.setBounds(bounds);
  await until(`innerWidth===${bounds.width} && !!document.querySelector('${reflow} p') && !document.querySelector('${reflow} .user-message-toggle')`);
  // Exercise the Assistant's real composer and journal handoff. The shared
  // pasted-text suite covers the disk store behind this desktop bridge.
  await read(`cardbushDesktop.pastedTextAttachments = {
    create: async text => { fixture.cachedTable=text; return {id:'sheet',name:'sheet.txt',path:'C:/fixture/sheet.txt',size:text.length}; },
    retain: async ids => { fixture.retainedPaste=ids; }
  }; void 0`);
  const input='.assistant-composer-dock textarea';
  await read(`document.querySelector('${input}').focus()`);
  await win.webContents.insertText('请核对附件');
  await until(`document.querySelector('${input}')?.value==='请核对附件'`);
  await read(`(() => {
    const rows=Array.from({length:201},(_,i)=>'<tr><td>SKU'+i+'</td><td>42</td></tr>');
    const clip=new DataTransfer(); clip.setData('text/html','<table><tr><th>SKU</th><th>数量</th></tr>'+rows.join('')+'</table>');
    document.querySelector('${input}').dispatchEvent(new ClipboardEvent('paste',{clipboardData:clip,bubbles:true,cancelable:true}));
  })()`);
  await until(`!!document.querySelector('.assistant-composer-dock [data-pasted-text]')`);
  const cached=await read('fixture.cachedTable');
  assert.equal(cached.split('\n').length,203);
  assert.match(cached,/\| SKU200 \| 42 \|$/);
  await read(`document.querySelector('${input}').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`);
  await until(`fixture.entries.at(-1)?.content==='请核对附件' && fixture.entries.at(-1)?.attachments?.length===1`);
  assert.deepEqual(await read('fixture.retainedPaste'),['sheet']);
  assert.equal(await read('fixture.entries.at(-1).attachments[0].path'),'C:/fixture/sheet.txt');
  await read('delete cardbushDesktop.pastedTextAttachments');
  console.log('Assistant Markdown passed: code controls, table editing, user message folding, scroll anchors and large pasted-table attachments.');
};
