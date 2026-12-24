// Run via helpers/privateDesktop.ps1. No keyboard or pointer synthesis.
import { computerUseVisualProgressScript } from '../dist/plugins/computerUseProgress.js';
import { waitMatcher } from '../dist/plugins/computerUseWait.js';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { launchDesktopFixture } from './helpers/desktopFixture.mjs';
import { executeComputerUse } from '../dist/plugins/computerUseRuntime.js';
import { computerUsePresentation } from '../dist/plugins/computerUsePresentation.js';
import { defaultAppsRuntimeConfig } from '../dist/config.js';

import { computerUseFocusScript } from '../dist/plugins/computerUseFocus.js';
import { prepareComputerUseNativeCode } from '../dist/plugins/computerUseNativeCode.js';
import { runComputerUsePowerShell } from '../dist/plugins/computerUsePowerShell.js';

async function probe(script, parameters={}) {
  return await runComputerUsePowerShell(await prepareComputerUseNativeCode(String.raw`
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
${computerUseFocusScript}
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FocusMonitor {
  [StructLayout(LayoutKind.Sequential)] struct Info {
    public int size, flags;
    public IntPtr active,focus,capture,menu,move,caret;
    public int left,top,right,bottom;
  }
  delegate void Notice(IntPtr h,uint id,IntPtr hwnd,int obj,int child,uint thread,uint tick);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd,IntPtr pid);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref Info info);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min,uint max,IntPtr module,Notice callback,uint pid,uint thread,uint flags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
  delegate bool Enumerator(IntPtr h,IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(Enumerator callback,IntPtr p);
  [DllImport("user32.dll",EntryPoint="GetWindowThreadProcessId")] static extern uint Pid(IntPtr h,out uint pid);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,System.Text.StringBuilder s,int n);
  public static IntPtr Dialog(uint pid) {
    IntPtr result=IntPtr.Zero;
    EnumWindows((h,p)=>{
      uint owner; Pid(h,out owner);
      if (owner==pid) {
        var s=new System.Text.StringBuilder(128);
        GetClassName(h,s,128);
        if(s.ToString()=="#32770") {result=h;return false;}
      }
      return true;
    },IntPtr.Zero);
    return result;
  }
  static IntPtr hook;
  public static int Changes,Values,TargetValues;
  public static IntPtr Field;
  static readonly Notice handler=(h,id,w,obj,child,thread,tick)=>{ if(id==0x8005) Changes++; if(id==0x800e) {Values++; if(w==Field)TargetValues++;} };
  public static void Begin(uint pid) {
    hook=SetWinEventHook(0x8005,0x800e,IntPtr.Zero,handler,pid,0,0);
    if(hook==IntPtr.Zero)throw new Exception("No focus monitor");
  }
  public static IntPtr Focus(IntPtr hwnd) {
    var data=new Info{size=Marshal.SizeOf(typeof(Info))};
    if(!GetGUIThreadInfo(GetWindowThreadProcessId(hwnd,IntPtr.Zero),ref data))throw new Exception("No GUI thread");
    return data.focus;
  }
  public static void Flush(){ for(int i=0;i<10;i++){System.Threading.Thread.Sleep(20); System.Windows.Forms.Application.DoEvents();} }
  public static void End(){if(hook!=IntPtr.Zero)UnhookWinEvent(hook);}
}
'@
function Find-Control($hwnd,$automationId) {
  $root=[System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]([long]$hwnd))
  $query=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty,$automationId)
  $target=$root.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$query)
  if ($null -eq $target) { throw 'Missing test control' }
  return $target
}
function Prepare-Action($hwnd,$target,$pattern,$value,$old) {
  $c=$target.Current
  return [CardBushFocusAction]::Prepare([IntPtr]([long]$hwnd),$c.ProcessId,($target.GetRuntimeId() -join '.'),
    $c.ControlType.Id,$c.AutomationId,$c.Name,$pattern,$value,$true,$old,'')
}
${script}`),{cwd:process.cwd(),env:process.env,timeoutMs:20000,parameters});
}

const [, , log, scope] = process.argv;
assert.match(scope, /^CardBushNativeTest-[a-f0-9]{32}$/);
const report = (...args) => appendFileSync(log, args.join(' ') + '\n');
const config = defaultAppsRuntimeConfig().computerUse.config;
// Some private desktops do not render WPF windows. Exercise the actual
// production fingerprint code with deterministic frames regardless of DWM.
async function verifyVisualWait() {
  const frames = JSON.parse(await probe(String.raw`
Add-Type -AssemblyName System.Drawing
${computerUseVisualProgressScript}
$frames = foreach ($left in 180,180,40) {
  $bitmap=New-Object System.Drawing.Bitmap(320,180)
  $graphics=[Drawing.Graphics]::FromImage($bitmap)
  try {
    $graphics.Clear([Drawing.Color]::Navy)
    $graphics.FillRectangle([Drawing.Brushes]::Gold,$left,20,100,100)
    [Convert]::ToBase64String([CardBushVisualProgress]::Read($bitmap))
  } finally { $graphics.Dispose(); $bitmap.Dispose() }
}
$frames | ConvertTo-Json -Compress
`));
  const bounds = {x:0,y:0,width:320,height:180};
  const target = {hwnd:11,processId:23,bounds,visualVerified:true,visualFingerprint:frames[0]};
  const sample = fingerprint => ({...bounds,hwnd:11,pid:23,verified:true,fingerprint});
  const stable = waitMatcher(target,{kind:'visual_stable',stable_ms:600});
  assert.equal(stable(sample(frames[0]),0),false);
  assert.equal(stable(sample(frames[1]),601),true);
  assert.equal(stable(sample(frames[2]),700),false);
  assert.equal(waitMatcher(target,{kind:'visual_changed',region:bounds})(sample(frames[2]),0),true);
  report('native bitmap change and stability passed');
}

const fixture = launchDesktopFixture();
const call = async (input, signal) => (await executeComputerUse({include_text:true,include_screenshot:false,...input}, config, signal, scope)).output;
try {
  const { hwnd } = await fixture.ready;
  await delay(1100);
  const active = await fixture.command('activate');
  report('private foreground', active.foreground, hwnd);
  const observe = () => call({action:'observe', hwnd});
  const first = await observe();
  report('observe', first.actionable, first.accessibility.elements.length);
  const result = await call({action:'wait_for', hwnd, state_id:first.state_id, condition:{kind:'element',automation_id:'fixture-button'}});
  report('wait', JSON.stringify(result.wait));
  assert.equal(result.wait.matched, true);
  // GetLastInputInfo is session-wide even on a private desktop. Only the
  // test-owned move uses the isolated config. No SendInput is involved.
  const moved = (await executeComputerUse({include_screenshot:false,include_text:true,action:'window',operation:'move',hwnd,state_id:result.observation.state_id,x:100,y:100,
    wait_after:{kind:'element', name:'not available'},timeout_ms:2000}, {...config,yieldToUser:false},undefined,scope)).output;
  report('post-wait',moved.execution,JSON.stringify(moved.wait),JSON.stringify(moved.observation?.error));
  assert.equal(moved.wait?.status,'timeout');
  assert.equal(moved.execution,'dispatched');
  const waitInput = {action:'wait_for',hwnd,state_id:moved.observation.state_id,
    condition:{kind:'element',automation_id:'fixture-input',value:'async'}};
  const update = delay(2100).then(()=>fixture.command('setText',{text:'async'}));
  const changed = await call(waitInput);
  await update;
  report('event',JSON.stringify(changed.wait));
  assert.equal(changed.wait.matched,true);
  await assert.rejects(call(waitInput),error=>error.info?.code==='stale_state');
  await fixture.command('setText',{text:''});
  const background = await fixture.command('background');
  report('background',background.foreground,background.cover);
  const backgroundState = await observe();
  assert.equal(backgroundState.actionable,false);
  const button = backgroundState.accessibility.elements.find(e=>e.automation_id === 'fixture-button');
  assert.ok(button);
  await assert.rejects(call({action:'invoke',hwnd,state_id:backgroundState.state_id,
    element_index:button.index,preserve_focus:true,wait_after:{kind:'owned_popup'}}),
    error=>error.info?.execution === 'not_dispatched' && error.info?.code === 'window_changed');
  assert.equal((await fixture.command('inspect')).count,0);
  report('background product entry blocked, no invocation');
  report('UIA',await probe(String.raw`
$h=$script:CARDBUSH_FIXTURE
$button=Find-Control $h 'fixture-button'
$invoke=Prepare-Action $h $button 'Invoke' '' ''
$invoke.SendOnce()
try { $invoke.SendOnce(); throw 'replay accepted' } catch { if ($_.Exception.Message -notmatch 'already been consumed') { throw } }
$edit=Find-Control $h 'fixture-input'
$write=Prepare-Action $h $edit 'Value' 'new value' ''
$write.SendOnce()
'complete'
`,{CARDBUSH_FIXTURE:String(hwnd)}));
  const after = await fixture.command('inspect');
  report('observed',after.count,after.text,after.coverText,after.foreground);
  assert.equal(after.count,1);
  assert.equal(after.text,'new value');
  assert.equal(after.coverText,background.coverText);
  const stableSource = await observe();
  report('WPF visual evidence',stableSource.visual_evidence_verified,stableSource.capture_quality);
  const verify = () => call({action:'wait_for',hwnd,state_id:stableSource.state_id,
    condition:{kind:'visual_stable',stable_ms:400}});
  if (!stableSource.visual_evidence_verified) {
    await assert.rejects(verify(),error=>error.info?.code==='observation_required');
    report('unverified frame rejected');
  } else {
    const stable = await verify();
    assert.equal(stable.wait.status,'matched',JSON.stringify(stable.wait));
    assert.ok(stable.wait.probes >= 2);
    report('visual stability',JSON.stringify(stable.wait));
  }
  const popup = await fixture.command('showNonActivatingPopup');
  const popupScope = scope+'-popup';
  await call({action:'finish'});
  const popupCall = async input => (await executeComputerUse({include_text:true,include_screenshot:false,...input},config,undefined,popupScope)).output;
  const source=await popupCall({action:'observe',hwnd});
  const found = await popupCall({action:'wait_for',hwnd,state_id:source.state_id,
    condition:{kind:'window',title_pattern:'Search results'}});
  assert.equal(found.wait.matched_hwnd,popup.popup);
  assert.equal(found.observation.window.hwnd,hwnd);
  const popupState = await popupCall({action:'observe',hwnd:popup.popup});
  const closing = delay(1300).then(()=>fixture.command('closePopup'));
  const closed = await popupCall({action:'wait_for',hwnd:popup.popup,state_id:popupState.state_id,condition:{kind:'window_closed'}});
  await closing;
  assert.equal(closed.wait.matched,true);
  assert.equal(closed.actionable,false);
  assert.equal(closed.observation,undefined);
  report('closed target, no token',JSON.stringify(closed.wait));
  await popupCall({action:'finish'});
  const otherScope=scope+'-interrupt';
  const interrupt = async input => (await executeComputerUse({include_text:true,include_screenshot:false,hwnd,...input},config,undefined,otherScope)).output;
  try {
    const fresh=await interrupt({action:'observe'});
    const paused = delay(1100).then(()=>computerUsePresentation.pause(otherScope));
    await assert.rejects(interrupt({action:'wait_for',state_id:fresh.state_id,condition:{kind:'element',name:'never'}}),
      error=>error.info?.code==='user_takeover');
    await paused;
    assert.equal(computerUsePresentation.isPaused(otherScope),true);
    report('takeover interrupted wait');
  } finally { await interrupt({action:'finish'}); }
  const stopScope = scope+'-stop';
  const stop = async (input, signal) => (await executeComputerUse({
    include_text:true,include_screenshot:false,hwnd,...input},config,signal,stopScope)).output;
  try {
    const state = await stop({action:'observe'});
    const controller = new AbortController();
    const abort = delay(700).then(()=>controller.abort());
    await assert.rejects(stop({action:'wait_for',state_id:state.state_id,condition:{kind:'window_closed'}},controller.signal),
      error=>error.name==='AbortError');
    await abort;
    await assert.rejects(stop({action:'wait_for',state_id:state.state_id,condition:{kind:'window_closed'}}),
      error=>error.info?.code==='stale_state');
    report('cancelled wait left no reusable state');
  } finally { await stop({action:'finish'}); }
  await verifyVisualWait();
  report('Character Map',await probe(String.raw`
$app = [Diagnostics.Process]::Start("$env:windir\System32\charmap.exe")
try {
  if (-not $app.WaitForInputIdle(5000)) {throw 'Character Map did not start'}
  Start-Sleep -Milliseconds 1500
  $app.Refresh()
  $ch = [FocusMonitor]::Dialog($app.Id)
  if ($ch -eq [IntPtr]::Zero) {throw 'Missing private Character Map'}
  $chars = Find-Control $ch '104'
  if ($chars.Current.ProcessId -ne $app.Id -or $chars.Current.ControlType -ne [System.Windows.Automation.ControlType]::Edit) {throw 'Unexpected private app target'}
  $pat = [System.Windows.Automation.ValuePattern]$chars.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
  $initial = [string]$pat.Current.Value
  if ($initial.Trim() -ne '') {throw "Initial char $([int]$initial[0])"}
  $before = [FocusMonitor]::Focus($ch)
  $active = [FocusMonitor]::GetForegroundWindow()
  [FocusMonitor]::Field=[IntPtr]$chars.Current.NativeWindowHandle
  if ([FocusMonitor]::Field -eq [IntPtr]::Zero -or $before -eq [FocusMonitor]::Field -or $before -eq [IntPtr]::Zero) {throw 'No independent focused control'}
  [FocusMonitor]::Begin($app.Id)
  try { $stale = Prepare-Action $ch $chars 'Value' 'not sent' 'stale'
  } catch {
    if ($_.Exception.Message -notmatch 'value changed') {throw}
    $blocked=$true
  }
  if (-not $blocked -or [string]$pat.Current.Value -ne $initial) {throw 'Stale value was accepted'}
  $old=$initial
  $notifications=@()
  foreach ($text in 'only-one','only-two','only-three') {
    $previousEvents=[FocusMonitor]::TargetValues
    $action=Prepare-Action $ch $chars 'Value' $text $old
    $action.SendOnce()
    [FocusMonitor]::Flush()
    if ($pat.Current.Value.TrimEnd() -cne $text) {throw 'Unexpected result in Character Map'}
    if ([FocusMonitor]::GetForegroundWindow() -ne $active -or [FocusMonitor]::Focus($ch) -ne $before) {throw 'Focus moved'}
    $notifications+=([FocusMonitor]::TargetValues-$previousEvents)
    $old=$pat.Current.Value
  }
  "writes=3 stale=blocked initial_focus_present=$($before -ne [IntPtr]::Zero) focus_events=$([FocusMonitor]::Changes) value_events=$([FocusMonitor]::Values) field_events=$($notifications -join ',')"
  if ([FocusMonitor]::Changes -ne 0) { throw 'Character Map requested focus' }
} finally {
  [FocusMonitor]::End()
  if(-not $app.HasExited){$app.Kill();$app.WaitForExit(3000) | Out-Null}
  $app.Dispose()
}
`));

} catch (error) {
  report(error.stderr?.match(/<S S="Error">(.{0,350})/)?.[1] ?? error.stack,JSON.stringify(error.info)); process.exitCode=1;
} finally {
  await call({action:'finish'}).catch(() => {});
  computerUsePresentation.dispose();
  fixture.close();
}
