const { readSourceFile } = require('./helpers/read-source-file.cjs');
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const pause = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 1200, height: 800,
    webPreferences: { nodeIntegration: true, contextIsolation: false, offscreen: true, backgroundThrottling: false } });
  const rendererErrors = [];
  window.webContents.on('console-message', ({ level, message }) => { if (level === 'error') rendererErrors.push(message); });
  try {
    await window.loadURL('data:text/html,<div id="root"></div>');
    for (const file of ['theme.css', 'app.css', 'appearance.css']) {
      await window.webContents.insertCSS(readSourceFile(path.join(root, 'src/styles', file), 'utf8'));
    }
    const code = readSourceFile(process.env.CARDBUSH_IMAGE_PREVIEW_MODULE, 'utf8');
    const shared = Object.fromEntries(['localPaths', 'showUiError', 'fileContextMenu'].map(name => [name, ts.transpileModule(readSourceFile(path.join(root, 'src/shared', name + '.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText]));
    const shortcuts = Object.fromEntries(['keyboardShortcuts', 'useKeyboardShortcuts'].map(name => [name, ts.transpileModule(readSourceFile(path.join(root, 'src/features/shortcuts', name + '.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText]));
    const run = async code => {
      try { return await window.webContents.executeJavaScript(code, true); }
      catch (error) { throw new Error(`Image preview expression failed: ${code.slice(0, 180)}\n${rendererErrors.join('\n')}`, { cause: error }); }
    };
    await run(`
      const React=require(${JSON.stringify(require.resolve('react'))});
      const {flushSync}=require(${JSON.stringify(require.resolve('react-dom'))});
      const {createRoot}=require(${JSON.stringify(require.resolve('react-dom/client'))});
      const sourceRequire=require('node:module').createRequire(${JSON.stringify(path.join(root, 'package.json'))});
      const uiRequire=id=>id.endsWith('/i18n')?sourceRequire('@cardbush/platform/i18n'):id==='../../../electron/shortcutBinding'?sourceRequire(${JSON.stringify(path.join(root, 'dist-electron/shortcutBinding.js'))}):sourceRequire(id);
      const sharedSources=${JSON.stringify(shared)},sharedModules={};
      const shortcutSources=${JSON.stringify(shortcuts)},shortcutModules={};
      const preferences = new Map();
      Object.defineProperty(window,'localStorage',{value:{getItem:key=>preferences.get(key)??null,setItem:(key,value)=>preferences.set(key,String(value))}});
      function loadShortcut(name){if(shortcutModules[name])return shortcutModules[name].exports;const mod=shortcutModules[name]={exports:{}};new Function('require','module','exports',shortcutSources[name])(id=>id.startsWith('./')?loadShortcut(id.slice(2)):uiRequire(id),mod,mod.exports);return mod.exports;}
      function loadShared(name){if(sharedModules[name])return sharedModules[name].exports;const mod=sharedModules[name]={exports:{}};new Function('require','module','exports',sharedSources[name])(id=>id.endsWith('/i18n')?uiRequire(id):loadShared(id.slice(2)),mod,mod.exports);return mod.exports;}
      const module={exports:{}};
      new Function('require','module','exports',${JSON.stringify(code)})(id=>id==='../../shared/fileContextMenu'?loadShared('fileContextMenu'):id==='../shortcuts/useKeyboardShortcuts'?loadShortcut('useKeyboardShortcuts'):sourceRequire(id),module,module.exports);
      window.previewShortcuts=loadShortcut('useKeyboardShortcuts');
      const {ImagePreviewDialog}=module.exports; const h=React.createElement;
      const image={src:'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#238797"/></svg>'),name:'很长的图片文件名'.repeat(20)+'.png',naturalWidth:1600,naturalHeight:900};
      window.closeCount=0;
      function Harness(){
        const [open,setOpen]=React.useState(false),[theme,setTheme]=React.useState('theme-dark'),[currentImage,setImage]=React.useState(image);
        window.controls={setOpen,setTheme,setImage};
        const close=React.useCallback(()=>{window.closeCount++;setOpen(false);},[]);
        return h('div',{className:'app '+theme},h('div',{className:'message-list-item',style:{height:100,overflow:'hidden',contain:'strict',transform:'translateY(80px)'}},
          open&&h(ImagePreviewDialog,{image:currentImage,language:'zh',onClose:close})));
      }
      createRoot(document.getElementById('root')).render(h(React.StrictMode,null,h(Harness)));
    `);
    // Wait for the offscreen host's first layout and fonts instead of assuming
    // that an arbitrary delay is sufficient on a fresh Windows runner.
    await run('document.fonts.ready.then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))');
    await run('new Promise((resolve,reject)=>{const thumbnail=new Image();thumbnail.onload=()=>thumbnail.decode().then(resolve,reject);thumbnail.onerror=reject;thumbnail.src=image.src})');
    const sampleOpening = (source, width, height) => run(`new Promise(resolve=>{
      flushSync(()=>{controls.setImage(${source});controls.setOpen(true)});
      const frames=[];
      const sample=()=>{
        const stage=document.querySelector('.image-preview-stage'),canvas=document.querySelector('.image-preview-canvas'),img=canvas.querySelector('img');
        const rect=img.getBoundingClientRect(),fit=Math.min(1,(stage.clientWidth-32)/${width},(stage.clientHeight-32)/${height});
        frames.push({visible:getComputedStyle(canvas).visibility==='visible',width:rect.width,height:rect.height,
          stageWidth:stage.clientWidth,stageHeight:stage.clientHeight,viewport:[innerWidth,innerHeight],complete:img.complete,natural:[img.naturalWidth,img.naturalHeight],
          expectedWidth:Math.round(${width}*fit),expectedHeight:Math.round(${height}*fit),expectedZoom:Math.round(fit*100)+'%',busy:stage.getAttribute('aria-busy'),zoom:document.querySelector('.image-preview-zoom-value').textContent});
        if(frames.length<8)requestAnimationFrame(sample);else resolve(frames);
      };sample();
    })`);
    const assertStableFit = frames => {
      assert.ok(frames.some(frame=>frame.visible),'the image becomes visible');
      for(const frame of frames.filter(frame=>frame.visible)){
        assert.ok(Math.abs(frame.width-frame.expectedWidth)<=1&&Math.abs(frame.height-frame.expectedHeight)<=1,'every visible frame is already fitted: '+JSON.stringify(frame));
        assert.equal(frame.busy,'false');assert.equal(frame.zoom,frame.expectedZoom,'fit reports the real source-pixel scale');
      }
    };
    for(let reopen=0;reopen<3;reopen++){
      const frames=await sampleOpening('image',1600,900);
      assertStableFit(frames);assert.equal(frames[0].visible,true,'a decoded thumbnail opens fitted before the first paint: '+JSON.stringify(frames));
      await run('flushSync(()=>controls.setOpen(false))');
    }
    await sampleOpening('image',1600,900);
    const initialPercentage = parseInt(await run("document.querySelector('.image-preview-zoom-value').textContent"),10);
    assert.ok(initialPercentage < 100,'a large image is fitted below its actual size');
    await run("flushSync(()=>previewShortcuts.saveKeyboardShortcuts({imageZoomIn:{key:'j',ctrl:true}}))");
    await run("flushSync(()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'=',ctrlKey:true,bubbles:true})))");
    assert.equal(await run("document.querySelector('.image-preview-zoom-value').textContent"),initialPercentage+'%','the old image binding is removed');
    await run("flushSync(()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'j',ctrlKey:true,bubbles:true})))");
    assert.equal(await run("document.querySelector('.image-preview-zoom-value').textContent"),(initialPercentage+25)+'%','custom image bindings apply to the actual preview');
    assert.ok(await run("document.querySelector('[aria-label=放大图片]').title.includes('Ctrl + J')"),'image tooltips follow the saved binding');
    await run("flushSync(()=>{previewShortcuts.saveKeyboardShortcuts({});document.querySelector('[aria-label=恢复适应窗口]').click()})");
    const geometry = () => run(`(() => {
      const stage=document.querySelector('.image-preview-stage'), canvas=document.querySelector('.image-preview-canvas');
      const s=stage.getBoundingClientRect(),r=canvas.querySelector('img').getBoundingClientRect();
      const x=s.left+stage.clientWidth*.58,y=s.top+stage.clientHeight*.57;
      return {stageWidth:stage.clientWidth,stageHeight:stage.clientHeight,baseWidth:canvas.offsetWidth,baseHeight:canvas.offsetHeight,
        left:r.left,top:r.top,width:r.width,height:r.height,x,y,u:(x-r.left)/r.width,v:(y-r.top)/r.height};
    })()`);
    const fitted = await geometry();
    const toolbar = () => run(`(()=>{
      const dialog=document.querySelector('.image-preview-dialog'), bar=dialog.querySelector('.image-preview-toolbar');
      const rect=bar.getBoundingClientRect(), close=bar.querySelector('.image-preview-close').getBoundingClientRect();
      const hit=document.elementFromPoint(close.x+close.width/2,close.y+close.height/2);
      return {idle:dialog.dataset.controlsIdle==='true',opacity:getComputedStyle(bar).opacity,
        hit:bar.contains(hit),focus:bar.contains(document.activeElement),fits:bar.scrollWidth<=bar.clientWidth,
        bottom:innerHeight-rect.bottom,center:rect.x+rect.width/2,viewport:[innerWidth,innerHeight],
        border:getComputedStyle(dialog).borderTopWidth,radius:getComputedStyle(dialog).borderRadius};
    })()`);
    const waitForToolbar = async (condition,label) => {
      const deadline=Date.now()+4000;
      let state;
      do {
        state=await toolbar();
        if(condition(state)) return;
        await pause(30);
      } while(Date.now()<deadline);
      assert.fail(label+': '+JSON.stringify(state));
    };
    const dock=await toolbar();
    assert.equal(dock.border,'0px');
    assert.equal(dock.radius,'0px');
    assert.equal(fitted.stageWidth,dock.viewport[0],'no outer frame or maximum width');
    assert.equal(fitted.stageHeight,dock.viewport[1]-32,'the toolbar takes no space below the desktop title bar');
    assert.ok(dock.bottom>=0&&dock.bottom<=20&&Math.abs(dock.center-fitted.stageWidth/2)<1,'floating toolbar is centered at the bottom');
    assert.ok(dock.fits&&dock.hit&&dock.opacity==='1','long names leave the toolbar usable');
    assert.equal(await run('document.querySelector(".image-preview-position,.image-preview-scope")'),null,'no redundant single-image controls');
    const moveOverImage=()=>window.webContents.sendInputEvent({type:'mouseMove',x:Math.round(fitted.x),y:Math.round(fitted.y)});
    moveOverImage();
    await waitForToolbar(state=>state.idle&&state.opacity==='0'&&!state.hit,'idle controls fade out and release pointer hits');
    assert.deepEqual(await geometry(),fitted,'hiding controls never moves the image');
    window.webContents.sendInputEvent({type:'keyDown',keyCode:'Tab'});
    window.webContents.sendInputEvent({type:'keyUp',keyCode:'Tab'});
    await waitForToolbar(state=>state.focus&&state.hit&&state.opacity==='1','Tab restores controls from the hidden state');
    await waitForToolbar(state=>state.idle&&state.focus&&state.opacity==='1','keyboard focus keeps controls visible');
    assert.deepEqual(await geometry(),fitted,'showing controls never moves the image');
    const mouse = (type,x,y) => window.webContents.sendInputEvent({type,x,y,button:'left',clickCount:1});
    mouse('mouseDown',5,38); mouse('mouseMove',75,98); mouse('mouseUp',75,98);
    await pause();
    assert.deepEqual(await geometry(),fitted,'dragging from the empty margin does not dismiss the image');
    mouse('mouseDown',300,300); mouse('mouseUp',300,300);
    await pause();
    assert.deepEqual(await geometry(),fitted,'clicking the image keeps it open');
    mouse('mouseDown',5,38); mouse('mouseUp',5,38);
    await pause();
    assert.equal(await run('Boolean(document.querySelector(".image-preview-dialog"))'),false,'clicking the empty margin closes the frameless viewer');
    await sampleOpening('image',1600,900);
    for(let step=0;step<7;step++) {
      await run('flushSync(()=>document.querySelector("[aria-label=放大图片]").click())');
      const current = await geometry();
      assert.equal(current.baseWidth,fitted.baseWidth,'zoom does not resize or repaint the image plane');
      assert.equal(current.baseHeight,fitted.baseHeight);
      assert.equal(current.stageWidth,fitted.stageWidth,'zoom cannot introduce scrollbars and change fit dimensions');
      assert.equal(current.stageHeight,fitted.stageHeight);
      assert.ok(Math.abs(current.width-fitted.baseWidth*(initialPercentage/100+(step+1)*.25))<.02,'scale updates in the same commit');
    }
    const focalBefore = await geometry();
    const prevented = await run(`(() => {
      window.previewWheelBubbled=0;
      window.countPreviewWheel=()=>window.previewWheelBubbled++;
      document.addEventListener('wheel',window.countPreviewWheel);
      const event=new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:-100,clientX:${focalBefore.x},clientY:${focalBefore.y}});
      flushSync(()=>document.querySelector('.image-preview-stage').dispatchEvent(event));
      return event.defaultPrevented;
    })()`);
    assert.equal(prevented,true,'ordinary wheel zoom consumes the browser scroll');
    const focalAfter = await geometry();
    assert.ok(Math.abs(focalAfter.width-focalBefore.width-fitted.baseWidth*.25)<.02,'ordinary wheel zooms without a modifier');
    assert.equal(await run('window.previewWheelBubbled'),0,'wheel does not reach the conversation');
    assert.ok(Math.abs(focalBefore.u-focalAfter.u)<.0001 && Math.abs(focalBefore.v-focalAfter.v)<.0001,'the point under the cursor stays fixed during zoom');
    const at = {x:Math.round(focalAfter.x),y:Math.round(focalAfter.y)};
    window.webContents.sendInputEvent({type:'mouseDown',...at,button:'left',clickCount:1});
    window.webContents.sendInputEvent({type:'mouseMove',x:at.x+65,y:at.y+40,button:'left'});
    window.webContents.sendInputEvent({type:'mouseUp',x:at.x+65,y:at.y+40,button:'left',clickCount:1});
    await pause();
    const dragged = await geometry();
    assert.ok(Math.abs(dragged.left-focalAfter.left-65)<1 && Math.abs(dragged.top-focalAfter.top-40)<1,'native dragging pans the enlarged image without changing its scale');
    assert.equal(dragged.width,focalAfter.width);
    await run(`flushSync(()=>document.querySelector('.image-preview-stage').dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:50,clientX:${dragged.x},clientY:${dragged.y}})))`);
    const wheeled = await geometry();
    assert.ok(Math.abs(wheeled.width-dragged.width+fitted.baseWidth*.25)<.02,'scrolling down zooms out');
    assert.ok(Math.abs(wheeled.u-dragged.u)<.0001&&Math.abs(wheeled.v-dragged.v)<.0001,'zooming out keeps the cursor anchor');
    for(const modifier of ['ctrlKey','metaKey']) {
      assert.equal(await run(`(()=>{const e=new WheelEvent('wheel',{bubbles:true,cancelable:true,${modifier}:true,deltaY:-100,clientX:${wheeled.x},clientY:${wheeled.y}});flushSync(()=>document.querySelector('.image-preview-stage').dispatchEvent(e));return e.defaultPrevented;})()`),true,'modified wheel cannot zoom the app');
    }
    assert.equal(await run('document.querySelector(".image-preview-zoom-value").textContent'),(initialPercentage+225)+'%','Ctrl and Meta wheel remain supported');
    const beforePan=await geometry();
    await run(`flushSync(()=>document.querySelector('.image-preview-stage').dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,shiftKey:true,deltaY:40})))`);
    const afterPan=await geometry();
    assert.equal(afterPan.width,beforePan.width);
    assert.ok(Math.abs(afterPan.left-beforePan.left+40)<1,'Shift+wheel retains horizontal panning');
    const appZoom=window.webContents.getZoomFactor();
    window.webContents.sendInputEvent({type:'mouseWheel',x:Math.round(afterPan.x),y:Math.round(afterPan.y),deltaY:120,deltaX:0});
    await pause();
    const nativeWheel=await geometry();
    assert.notEqual(nativeWheel.width,afterPan.width,'a native mouse wheel changes the image scale');
    assert.equal(window.webContents.getZoomFactor(),appZoom,'native wheel leaves app zoom unchanged');
    assert.equal(nativeWheel.stageWidth,afterPan.stageWidth);
    assert.equal(nativeWheel.stageHeight,afterPan.stageHeight);
    for(const [deltaY,expected] of [[-100,'500%'],[100,'25%']]) {
      await run(`flushSync(()=>{for(let i=0;i<30;i++)document.querySelector('.image-preview-stage').dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:${deltaY}}))})`);
      assert.equal(await run('document.querySelector(".image-preview-zoom-value").textContent'),expected,'wheel obeys zoom limits');
    }
    assert.equal(await run('window.previewWheelBubbled'),0);
    await run('document.removeEventListener("wheel",window.countPreviewWheel)');
    await run('flushSync(()=>document.querySelector("[aria-label=恢复适应窗口]").click())');
    const reset = await geometry();
    assert.ok(Math.abs(reset.left-fitted.left)<1 && Math.abs(reset.top-fitted.top)<1,'fit reset also clears panning');
    assert.equal(await run('document.querySelectorAll(".image-preview-canvas img").length'),1,'the preview uses one image layer');
    await run('flushSync(()=>document.querySelector(".image-preview-zoom-value").click())');
    assert.equal((await geometry()).width,1600,'100% uses the full source width, not the fitted thumbnail');
    assert.equal((await geometry()).height,900);
    window.setContentSize(900,650); await pause();
    assert.equal((await geometry()).width,1600,'actual-size mode stays at source resolution when the window shrinks');
    window.setContentSize(901,651); await pause();
    const actualSize=await geometry(), pixelRatio=await run('devicePixelRatio');
    for(const offset of [actualSize.left,actualSize.top]){
      assert.ok(Math.abs(offset*pixelRatio-Math.round(offset*pixelRatio))<.01,'100% lands on device pixels at odd window sizes');
    }
    window.setContentSize(1200,800); await pause();
    await run('flushSync(()=>document.querySelector(".image-preview-stage").dispatchEvent(new MouseEvent("dblclick",{bubbles:true})))');
    // ResizeObserver and the native client area can settle after setContentSize.
    // Fit must match the current viewport, which can differ from the initial window.
    await run('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const doubleClickedFit = await geometry();
    const restoredFitScale = Math.min(1,(doubleClickedFit.stageWidth-32)/1600,(doubleClickedFit.stageHeight-32)/900);
    assert.ok(Math.abs(doubleClickedFit.width-1600*restoredFitScale)<1&&Math.abs(doubleClickedFit.height-900*restoredFitScale)<1,
      'double-click returns from actual size to fit: '+JSON.stringify(doubleClickedFit));
    await run('flushSync(()=>document.querySelector(".image-preview-stage").dispatchEvent(new MouseEvent("dblclick",{bubbles:true})))');
    assert.equal((await geometry()).width,1600,'double-click from fit restores actual source pixels rather than a fixed multiplier');
    await run('flushSync(()=>document.querySelector("[aria-label=恢复适应窗口]").click())');
    await run('document.querySelector("[aria-label=放大图片]").click()');await pause();
    const portrait = {src:'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="9000"><rect width="900" height="9000" fill="#a88037"/></svg>'),name:'portrait.svg'};
    const coldFrames=await sampleOpening(JSON.stringify(portrait),900,9000);
    assertStableFit(coldFrames);
    assert.equal(coldFrames[0].visible,false,'a new unmeasured source cannot flash at the previous image size');
    assert.ok(parseInt(coldFrames.at(-1).zoom,10)<20,'a long page needs more than 5x fit magnification to reach actual size');
    await run('flushSync(()=>document.querySelector(".image-preview-zoom-value").click())');
    assert.equal((await geometry()).height,9000,'even a very long image can reach real 100%');
    assert.equal(await run('document.querySelector(".image-preview-zoom-value").textContent'),'100%');
    await run('flushSync(()=>document.querySelector("[aria-label=恢复适应窗口]").click())');
    assert.ok(Math.abs((await geometry()).height-coldFrames.at(-1).expectedHeight)<1,'long-image fit remains available below the normal minimum zoom');
    await run('flushSync(()=>controls.setImage({src:"data:image/png;base64,invalid",name:"missing.png"}))');await pause();
    assert.equal(await run('document.querySelector(".image-preview-status")?.textContent'),'图片无法预览');
    assert.equal(await run('document.querySelector(".image-preview-stage").getAttribute("aria-busy")'),'false','failed images leave the loading state');
    await run('flushSync(()=>{controls.setOpen(false);controls.setImage(image)})');
    const inspect = () => run(`(()=>{
      const button=document.querySelector('.image-preview-close'),r=button.getBoundingClientRect();
      const dialog=document.querySelector('.image-preview-dialog'),app=document.querySelector('.app');
      const c=getComputedStyle(button),d=getComputedStyle(dialog);
      return {x:r.x+r.width/2,y:r.y+r.height/2,width:r.width,height:r.height,
        inViewport:r.x>=0&&r.y>=32&&r.right<=innerWidth&&r.bottom<=innerHeight,
        reachable:button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
        themeColor:c.color,expectedColor:getComputedStyle(app).color,background:d.backgroundColor,
        inApp:document.querySelector('.image-preview-backdrop').parentElement===app,
        outsideMessage:!dialog.closest('.message-list-item')};
    })()`);
    for (const theme of ['theme-dark', 'theme-bright', '']) {
      await run(`controls.setTheme(${JSON.stringify(theme)});controls.setOpen(true)`); await pause();
      for (const [width,height] of [[1200,800],[420,340],[320,340]]) {
        window.setContentSize(width,height); await pause();
        const state=await inspect();
        assert.equal((await toolbar()).fits,true,'zoom and close controls fit at '+width);
        assert.equal(state.inApp,true); assert.equal(state.outsideMessage,true);
        assert.equal(state.inViewport,true,JSON.stringify(state));
        assert.equal(state.reachable,true,'close button is not clipped/covered: '+theme);
        assert.equal(state.width,30); assert.equal(state.height,30);
        assert.equal(state.themeColor,state.expectedColor,'button inherits current theme');
        assert.notEqual(state.background,'rgba(0, 0, 0, 0)','dialog is not transparent');
        if(theme==='theme-dark'||theme==='theme-dark') assert.notEqual(state.themeColor,'rgb(0, 0, 0)');
      }
      await run(`for(let i=0;i<20;i++) document.querySelector('[aria-label="放大图片"]').click()`); await pause();
      const state=await inspect(); assert.ok(state.inViewport&&state.reachable,'500% zoom retains close control');
      const before=await run('closeCount');
      window.webContents.sendInputEvent({type:'mouseDown',x:Math.round(state.x),y:Math.round(state.y),button:'left',clickCount:1});
      window.webContents.sendInputEvent({type:'mouseUp',x:Math.round(state.x),y:Math.round(state.y),button:'left',clickCount:1});
      await pause();
      assert.equal(await run('Boolean(document.querySelector(".image-preview-dialog"))'),false);
      assert.equal(await run('closeCount'),before+1,'native close click executes once');
    }
    await run('controls.setTheme("theme-dark");controls.setOpen(true)'); await pause();
    window.setContentSize(1200,800); await pause();
    fs.mkdirSync(path.join(root,'tmp'),{recursive:true});
    fs.writeFileSync(path.join(root,'tmp/image-preview-controls.png'),(await window.webContents.capturePage()).toPNG());
    await run('window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))'); await pause();
    assert.equal(await run('Boolean(document.querySelector(".image-preview-dialog"))'),false,'Escape closes');
    await run('controls.setOpen(true)'); await pause();
    await run('document.querySelector(".image-preview-backdrop").dispatchEvent(new MouseEvent("mousedown",{bubbles:true}))'); await pause();
    assert.equal(await run('Boolean(document.querySelector(".image-preview-dialog"))'),false,'backdrop closes');
    if (process.env.CARDBUSH_IMAGE_PREVIEW_SAMPLE) {
      const sample = {src:'data:image/png;base64,'+readSourceFile(process.env.CARDBUSH_IMAGE_PREVIEW_SAMPLE).toString('base64'),name:path.basename(process.env.CARDBUSH_IMAGE_PREVIEW_SAMPLE)};
      await run(`controls.setTheme('theme-dark'); controls.setImage(${JSON.stringify(sample)}); controls.setOpen(true)`); await pause(200);
      fs.writeFileSync(path.join(root,'tmp/image-preview-real-fit.png'),(await window.webContents.capturePage()).toPNG());
      await run(`flushSync(()=>document.querySelector('.image-preview-zoom-value').click())`); await pause(100);
      fs.writeFileSync(path.join(root,'tmp/image-preview-real-100.png'),(await window.webContents.capturePage()).toPNG());
    }
    console.log('Image preview passed: actual-size 100%, long-image fit, resize stability, plain and modified wheel zoom, 25%-500% bounds, atomic zoom/pan, stable viewport, cursor anchor, native drag/wheel, fitted first paint, warm/cold sources, error state, four themes, narrow windows, close/Escape/backdrop.');
  } finally { window.destroy(); }
}).then(()=>app.exit(0)).catch(error=>{console.error(error);app.exit(1);});
