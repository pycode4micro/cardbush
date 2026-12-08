// @desktop-test {"feature":[""]}
// Real renderer controls and production theme CSS, with no microphone, network or user profile access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const result = require('node:child_process').spawnSync(electron, [__filename], { env, windowsHide: true, stdio: 'inherit', timeout: 60000 });
  if (result.error) console.error(result.error);
  process.exit(result.status ?? 1);
}
const { app, BrowserWindow } = electron;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const directory = fs.mkdtempSync(path.resolve('tmp/voice-settings-render-'));
app.setPath('userData', path.join(directory, 'profile')); app.disableHardwareAcceleration();
const deadline = setTimeout(() => app.exit(1), 55000);
app.whenReady().then(async () => {
  const { build } = await import('vite');
  const { default: react } = await import('@vitejs/plugin-react');
  const file = name => JSON.stringify(path.resolve(name).replaceAll('\\', '/'));
  const built = await build({ configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' }, plugins: [react(), {
    name: 'voice-settings-render', resolveId: id => id.endsWith('__voice_settings_render__.tsx') ? '\0voice-settings-render.tsx' : undefined,
    load: id => id === '\0voice-settings-render.tsx' ? `
      import React, { useState } from 'react';import { createRoot } from 'react-dom/client';
      import ${file('src/styles/theme.css')};import ${file('src/styles/app.css')};import ${file('src/styles/appearance.css')};
      import { VoiceSettingsPanel } from ${file('src/features/voice/VoiceSettingsPanel.tsx')};
      import { SettingsDropdown } from ${file('src/features/settings/SettingsDropdown.tsx')};
      import { defaultVoiceSettings } from ${file('electron/voiceTypes.ts')};
      import { defaultRealtimeVoiceSettings } from ${file('electron/realtimeVoiceTypes.ts')};
      let settings={...defaultVoiceSettings,voice:'male'},realtime={...defaultRealtimeVoiceSettings};
      window.cardbushDesktop={voice:{settings:async()=>settings,saveSettings:async value=>(settings=value),
        realtime:{settings:async()=>realtime,saveSettings:async input=>{const {apiKey,...rest}=input;return realtime={...rest,hasApiKey:apiKey===undefined?realtime.hasApiKey:!!apiKey};}},
        chooseSpeechPath:async kind=>window.nextSpeechPath??null,
        inspectSpeechModel:async directory=>({kind:'qwen3-customvoice',name:'Qwen3-TTS CustomVoice (1.7B)',directory,
          voices:['serena','vivian','uncle_fu','ryan','aiden','ono_anna','sohee','eric','dylan'].map(id=>({id,name:id})),
          defaultFemaleVoice:'serena',defaultMaleVoice:'uncle_fu',supportsInstructions:true,runtimeAvailable:true,suggestedPythonPath:'/models/.venv/bin/python'}),
        capabilities:async()=>({available:false,voices:[],recognizers:[],error:'UI test: no microphone or speech engine is used.'}),
        modelStatus:async()=>({supported:true,state:'not-installed',totalBytes:0,downloadedBytes:0,sources:[]}),
        speakerStatus:async()=>({enabled:false,mode:'strict',enrolled:false,profiles:[]}),cancel:async()=>{},onAudio:()=>()=>{}}};
      function Fixture(){const [theme,setTheme]=useState('dark'),[font,setFont]=useState(1),[custom,setCustom]=useState(false),[open,setOpen]=useState(true),[language,setLanguage]=useState('zh');
        window.fixture={theme:setTheme,font:setFont,custom:setCustom,language:setLanguage};
        return <div className={'app theme-'+theme} style={{'--ui-font-scale':font,...(custom?{'--surface':'#203442','--surface-strong':'#284557','--text':'#fff2cc','--accent':'#a7e8bd'}:{})}}>
          <button onClick={()=>setOpen(true)}>语音设置</button>
          {open && <section className="settings-shell voice-settings-test" style={{position:'fixed',inset:16,height:'auto',display:'block',padding:20,overflow:'auto',background:'var(--surface-strong)'}}>
            <button onClick={()=>setOpen(false)}>关闭</button><VoiceSettingsPanel language={language}/>
          </section>}
            <div className="settings-shell" style={{position:'fixed',inset:'auto 16px 16px auto',height:'auto',width:210}}><SettingsDropdown label="Long choices" value="59" onChange={()=>{}} options={Array.from({length:60},(_,i)=>({value:String(i),label:'Local voice '+i+' — 中英文自然音色与语音识别模型（需要安装）'}))}/></div>
        </div>;
      }
      createRoot(document.getElementById('root')).render(<Fixture/>);
    ` : undefined,
  }], build: { write:false, minify:false, lib:{ entry:path.resolve('src/__voice_settings_render__.tsx'),name:'VoiceSettingsRender',formats:['iife'] } } });
  const output = Array.isArray(built) ? built[0].output : built.output;
  for(const asset of output.filter(item=>item.type==='asset')) { const target=path.join(directory,asset.fileName);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,asset.source); }
  fs.writeFileSync(path.join(directory,'index.html'),`<html><meta charset="utf-8"><style>${output.filter(item=>item.type==='asset'&&item.fileName.endsWith('.css')).map(item=>item.source).join('\n')}</style><div id="root"></div><script>${output.find(item=>item.type==='chunk').code.replaceAll('</script','<\\/script')}</script></html>`);
  const win = new BrowserWindow({show:false,width:920,height:850,webPreferences:{contextIsolation:true,sandbox:true,offscreen:true,backgroundThrottling:false}});
  const errors=[];
  win.webContents.on('console-message',event=>{if(event.level==='error')errors.push(event.message);});
  win.webContents.session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:/^https?:/.test(details.url)}));
  const read = code => win.webContents.executeJavaScript(code).catch(error=>{throw Error(error.message+'\nScript: '+code+'\n'+errors.join('\n'));});
  const until = async code => {for(let i=0;i<100;i++){if(await read(code))return;await pause(25);}throw Error('Timed out: '+code+'\n'+await read('document.body.innerText'));};
  const click = label => read(`Array.from(document.querySelectorAll('button')).find(b=>b.getAttribute('aria-label')===${JSON.stringify(label)}||b.textContent===${JSON.stringify(label)}).click();void 0`);
  const key = async keyCode => { win.webContents.sendInputEvent({type:'keyDown',keyCode});win.webContents.sendInputEvent({type:'keyUp',keyCode});await pause(40); };
  const openChoice = async label => {await read(`(()=>{const b=document.querySelector('[role=combobox][aria-label="${label}"]');b.scrollIntoView({block:'center'});b.focus();})()`);await read('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');await click(label);await until(`document.querySelector('[role=listbox][aria-label="${label}"]').matches(':popover-open')`);await pause(160);};
  const snapshot = async name => {await read('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');await pause(150);fs.writeFileSync(path.resolve('tmp/'+name+'.png'),(await win.webContents.capturePage(undefined,{stayHidden:true})).toPNG());};
  const geometry = () => read(`(()=>{const m=document.querySelector('.settings-dropdown-popover:popover-open'),r=m.getBoundingClientRect();const rows=[...m.querySelectorAll("[role=option]")].map(n=>{const r=n.getBoundingClientRect(),s=getComputedStyle(n);return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,display:s.display,border:s.borderTopWidth};});return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:innerWidth,height:innerHeight,scroll:m.scrollWidth>m.clientWidth,rows,bg:getComputedStyle(m).backgroundColor,color:getComputedStyle(m).color,scheme:getComputedStyle(m).colorScheme};})()`);
  try {
    await win.loadFile(path.join(directory,'index.html'));await until('document.querySelector(".voice-settings")');
    assert.equal(await read('!!document.querySelector(".app .voice-settings")'),true,'settings inherit application theme');
    await until('document.querySelector(".voice-realtime-prompt textarea")?.disabled===false');
    assert.equal(await read('document.querySelector(".voice-realtime-prompt textarea").value'),'');
    assert.match(await read('document.querySelector(".voice-realtime-prompt textarea").placeholder'),/自然交流/);
    await read('fixture.language("en");void 0');
    await until('document.querySelector(".voice-realtime-prompt textarea")?.placeholder.includes("Speak naturally")');
    assert.equal(await read('document.querySelector(".voice-realtime-prompt textarea").value'),'');
    await read('fixture.language("zh");void 0');
    await until('document.querySelector(".voice-realtime-prompt textarea")?.placeholder.includes("自然交流")');
    assert.equal(await read('document.querySelector("[role=combobox][aria-label=通话模式]").value'),'realtime');
    await until('(async()=>document.querySelector(".realtime-voice-picker [role=combobox]").value===(await cardbushDesktop.voice.realtime.settings()).maleVoice)()');
    assert.equal(await read(`document.querySelector('input[aria-label="API Key"]').type`),'password');
    await read(`(()=>{const el=document.querySelector('input[aria-label="API Key"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'fixture-credential');el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await click('保存通话设置');await until('(async()=> (await cardbushDesktop.voice.realtime.settings()).hasApiKey)()');
    assert.equal(await read('(async()=>{const value=await cardbushDesktop.voice.realtime.settings();return value.voiceId===value.maleVoice;})()'),true,'saving unrelated settings preserves the previous male voice selection');
    assert.equal(await read(`document.querySelector('input[aria-label="API Key"]').value`),'','saved credentials are not echoed');
    await openChoice('语音服务');await read('document.querySelector("[role=listbox][aria-label=语音服务] [value=qwen]").click();void 0');
    await until('document.querySelector("input[aria-label=服务地址]")');
    assert.equal(await read('document.querySelector("input[aria-label=服务地址]").value'),'','workspace-specific endpoint must be supplied');
    assert.equal(await read('document.querySelector("input[aria-label=服务地址]").placeholder'),'wss://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime');
    assert.equal(await read(`document.querySelector('input[aria-label="语音模型 ID"]').value`),'qwen3.8-omni-flash-realtime');
    assert.equal(await read(`document.querySelector('input[aria-label="API Key"]').value`),'');
    assert.match(await read('document.querySelector(".voice-settings").innerText'),/音频、会话上下文和任务回执会发送给阿里云/);
    win.setSize(500,850);await read('fixture.language("en");fixture.theme("bright");void 0');
    await until(`document.querySelector('[role=combobox][aria-label="Voice provider"]')`);
    await openChoice('Voice provider');await read(`document.querySelector('[role=listbox][aria-label="Voice provider"] [value=qwen]').click();void 0`);
    await until(`document.querySelector('input[aria-label="Service endpoint"]')`);
    assert.match(await read('document.querySelector(".voice-settings").innerText'),/Audio, conversation context and task receipts go to Alibaba Cloud/);
    assert.equal(await read('document.querySelector(".voice-settings-test").scrollWidth<=document.querySelector(".voice-settings-test").clientWidth'),true,'Qwen endpoint and help wrap in a narrow window');
    await read(`document.querySelector('input[aria-label="Service endpoint"]').closest('.settings-card').scrollIntoView({block:'start'});void 0`);
    assert.ok(await read(`(()=>{const e=document.querySelector('input[aria-label="Service endpoint"]'),r=e.getBoundingClientRect();return r.width>200&&r.top>=0&&r.bottom<innerHeight&&e.checkVisibility();})()`),'Qwen connection controls are visible, not merely present in the DOM');
    await snapshot('qwen-realtime-settings-en');
    await read('fixture.language("zh");fixture.theme("dark");void 0');await until('document.querySelector("[role=combobox][aria-label=语音服务]")');win.setSize(920,850);
    await openChoice('语音服务');await key('END');await key('ENTER');
    await until('document.querySelector("input[aria-label=服务地址]")');
    assert.equal(await read(`document.querySelector('input[aria-label="API Key"]').value`),'');
    for(const [label,value] of [['服务地址','ws://127.0.0.1:8765/realtime'],['语音模型 ID','fixture-voice']]) {
      await read(`(()=>{const el=document.querySelector('input[aria-label="${label}"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    }
    await click('保存通话设置');await until('(async()=> (await cardbushDesktop.voice.realtime.settings()).provider==="cardbush")()');
    assert.equal((await read('cardbushDesktop.voice.realtime.settings()')).model,'fixture-voice');
    win.setSize(500,850);await pause(80);
    assert.equal(await read('document.querySelector(".voice-settings-test").scrollWidth<=document.querySelector(".voice-settings-test").clientWidth'),true,'realtime provider settings fit a narrow window');
    await snapshot('realtime-voice-settings');win.setSize(920,850);
    await openChoice('通话模式');await key('END');await key('ENTER');await click('保存通话设置');
    assert.equal((await read('cardbushDesktop.voice.realtime.settings()')).mode,'chained');
    assert.equal(await read(`!!document.querySelector('input[aria-label="API Key"]')`),false,'local call mode hides cloud fields');
    for(const [theme,width,scale] of [['dark',920,1],['bright',500,1],['dark',500,1.5]]) {
      win.setSize(width,850);await read(`fixture.theme(${JSON.stringify(theme)});fixture.font(${scale});void 0`);await pause(100);
      await openChoice('音色');const g=await geometry();
      assert.equal(g.rows.length,2);assert.equal(g.scroll,false);assert.ok(g.rows[0].bottom<=g.rows[1].top+.5,'options do not overlap');
      assert.ok(g.rows.every(row=>row.display==='flex'&&row.border==='0px'&&row.left>=g.left&&row.right<=g.right),'options stay flat and inside the menu');
      assert.ok(g.left>=0&&g.top>=0&&g.right<=g.width&&g.bottom<=g.height,'menu fits viewport');
      assert.equal(g.scheme,theme==='dark'?'dark':'light');assert.notEqual(g.bg,'rgba(0, 0, 0, 0)','opaque menu hides controls behind it');
      await snapshot('voice-dropdown-'+theme+'-'+scale);
      await key('ESCAPE');await until('!document.querySelector(".settings-dropdown-popover:popover-open")');
      assert.equal(await read('!!document.querySelector(".voice-settings-test")'),true,'Escape closes only the list');
      await openChoice('音色');await key('END');await key('ENTER');
      assert.equal(await read('document.querySelector("[role=combobox][aria-label=音色]").value'),'male');
      await openChoice('音色');await key('TAB');
      assert.equal(await read('document.activeElement.getAttribute("role")'), 'combobox');
      assert.equal(await read('document.activeElement.getAttribute("aria-label")'),'语速','Tab skips hidden options and hidden input');
      assert.equal(await read('document.querySelector(".voice-settings-test").scrollWidth<=document.querySelector(".voice-settings-test").clientWidth'),true);
    }
    await openChoice('声纹严格程度');const match=await geometry();assert.ok(match.rows.every(row=>row.border==='0px'&&row.display==='flex'),'speaker panel does not restyle its options');await key('ESCAPE');
    await openChoice('音色');await read('fixture.custom(true);void 0');await pause(100);
    const custom=await geometry();assert.equal(custom.bg,'rgb(40, 69, 87)');assert.equal(custom.color,'rgb(255, 242, 204)','open menu updates with imported theme');await key('ESCAPE');
    // All voices are already in the installed bank; theme/scrolling applies to
    // the real 45-option male selector as well as the generic dropdown fixture.
    await openChoice('朗读方式');await read('document.querySelector("[role=listbox][aria-label=朗读方式] [value=kokoro]").click();void 0');
    await openChoice('本地音色');assert.equal((await geometry()).rows.length,45);
    await key('END');await key('ENTER');await click('保存');
    assert.equal((await read('cardbushDesktop.voice.settings()')).kokoroMaleVoice,102);
    assert.ok(await read('document.querySelector("[role=combobox][aria-label=本地音色]").textContent.includes("zm_100")'));
    await openChoice('音色');await key('HOME');await key('ENTER');
    await openChoice('本地音色');assert.equal((await geometry()).rows.length,55);await key('ESCAPE');
    assert.ok(await read('document.querySelector("[role=combobox][aria-label=本地音色]").textContent.includes("zf_001")'));
    assert.equal(await read('document.querySelector("input[name=kokoro-style]").value'),'warm');
    await snapshot('voice-kokoro-presets');
    await openChoice('通话停顿等待');await key('END');await key('ENTER');await click('保存');
    assert.equal((await read('cardbushDesktop.voice.settings()')).turnEndPause,'patient');
    await openChoice('朗读方式');
    assert.equal(await read('document.querySelector("[role=listbox][aria-label=朗读方式] [role=option]").getAttribute("value")'),'qwen','Qwen is the primary recommended option');
    await read('document.querySelector("[role=listbox][aria-label=朗读方式] [value=qwen]").click();void 0');
    await click('选择目录');assert.equal(await read('document.querySelector("input[aria-label=模型目录]").value'),'','cancelled chooser preserves the draft');
    await read('window.nextSpeechPath="/models/Qwen3-TTS-CustomVoice";void 0');await click('选择目录');
    await until('document.querySelector("[role=combobox][aria-label=男声使用的音色]")');
    assert.ok(await read('document.querySelector(".voice-custom-model").textContent.includes("9 个音色")'));
    assert.equal(await read('!!document.querySelector("[role=combobox][aria-label=语速]")'),false,'Qwen does not advertise unsupported rate changes');
    await openChoice('男声使用的音色');assert.equal((await geometry()).rows.length,9);
    await read('document.querySelector("[role=listbox][aria-label=男声使用的音色] [value=ryan]").click();void 0');
    await read('window.nextSpeechPath="/models/.venv/bin/python";void 0');await click('选择 Python');
    await click('保存');
    const imported=await read('cardbushDesktop.voice.settings()');assert.equal(imported.engine,'qwen');assert.equal(imported.speed,1);assert.equal(imported.customSpeech.maleVoice,'ryan');assert.equal(imported.customSpeech.pythonPath,'/models/.venv/bin/python');
    assert.ok(!await read('document.querySelector(".voice-settings").textContent.includes("Kokoro v1.1")'),'Qwen does not display the legacy installer');
    assert.equal(await read('document.querySelector(".voice-settings-test").scrollWidth<=document.querySelector(".voice-settings-test").clientWidth'),true,'custom settings fit narrow scaled windows');
    await read('document.querySelector(".voice-custom-model").scrollIntoView({block:"start"});void 0');await snapshot('voice-custom-model');
    await click('关闭');await until('!document.querySelector(".voice-settings-test")');
    await click('语音设置');await until('document.querySelector("[role=combobox][aria-label=男声使用的音色]")');
    assert.equal(await read('document.querySelector("input[aria-label=模型目录]").value'),'/models/Qwen3-TTS-CustomVoice');
    assert.equal(await read('document.querySelector("[role=combobox][aria-label=男声使用的音色]").value'),'ryan');
    assert.equal(await read('document.querySelector("[role=combobox][aria-label=通话停顿等待]").value'),'patient');
    await click('关闭');await until('!document.querySelector(".voice-settings-test")');
    await openChoice('Long choices');const long=await geometry();assert.equal(long.scroll,false);assert.ok(long.top>=0&&long.bottom<=long.height);assert.ok(long.rows[0].bottom-long.rows[0].top>40,'long names wrap');
    assert.equal(await read('(()=>{const m=document.querySelector(".settings-dropdown-popover:popover-open"),o=m.querySelector("[aria-selected=true]");return o.offsetTop>=m.scrollTop&&o.offsetTop+o.offsetHeight<=m.scrollTop+m.clientHeight;})()'),true,'selected item in a long list is scrolled into view');
    await key('HOME');await key('ARROWDOWN');await key('END');await key('ESCAPE');
    assert.deepEqual(errors,[]);
    console.log('Voice settings rendering passed: themed portals, flat options, keyboard selection/Escape/Tab, long lists, narrow windows, font scaling and live custom themes.');
  } finally {win.destroy();}
}).then(()=>{clearTimeout(deadline);app.exit(0);},error=>{console.error(error);clearTimeout(deadline);app.exit(1);});
