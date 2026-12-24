// The private desktop job never sends global input. The explicit --foreground
// mode additionally exercises real mouse input inside a fresh Character Map.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultAppsRuntimeConfig } from '../dist/config.js';
import { computerUsePresentation as overlay, prepareComputerUsePresentation, computerUseControlLabels } from '../dist/plugins/computerUsePresentation.js';
import { controlBarMarkerValue, controlLayerMarker } from '../dist/plugins/computerUseCaptureLayers.js';
import { runComputerUsePowerShell } from '../dist/plugins/computerUsePowerShell.js';
import { executeComputerUse } from '../dist/plugins/computerUseRuntime.js';

const foreground=process.argv[2]==='--foreground';
const scope=foreground?'character-map-'+randomUUID():process.argv[3];
if(!foreground)assert.match(scope,/^CardBushNativeTest-[a-f0-9]{32}$/);
const report=foreground?console.log:(...items)=>appendFileSync(process.argv[2],items.join(' ')+'\n');
const config=defaultAppsRuntimeConfig().computerUse.config;
if(foreground)await runComputerUsePowerShell(String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DesktopIdle {
  [StructLayout(LayoutKind.Sequential)] public struct Input { public uint size,tick; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Input value);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  public static bool Ready(){
    Input value=new Input{size=8};
    foreach(int key in new int[]{1,2,4,5,6,16,17,18,27,91,92})if(GetAsyncKeyState(key)<0)return false;
    return GetForegroundWindow()!=IntPtr.Zero && GetLastInputInfo(ref value) && unchecked((uint)Environment.TickCount-value.tick)>3000;
  }
}
'@
if(-not [DesktopIdle]::Ready()){throw 'Requires an idle interactive desktop'}
`,{cwd:process.cwd(),env:process.env,timeoutMs:12000});
const app=spawn(join(process.env.SystemRoot,'System32','charmap.exe'),[],{stdio:'ignore'});
const probe=String.raw`
Add-Type -ReferencedAssemblies System.Web.Extensions -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Text;
public static class Probe {
  delegate bool EnumProc(IntPtr h,IntPtr p);
  [StructLayout(LayoutKind.Sequential)] public struct R { public int l,t,r,b; }
  [StructLayout(LayoutKind.Sequential)] struct P { public int x,y; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f,IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h,EnumProc f,IntPtr p);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr GetProp(IntPtr h,string k);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder s,int n);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder s,int n);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out R r);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(P point);
  public static long Hit(int x,int y){return WindowFromPoint(new P{x=x,y=y}).ToInt64();}
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h,uint msg,IntPtr w,IntPtr l);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr h,int id);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h,uint msg,IntPtr w,StringBuilder b,uint flags,uint timeout,out IntPtr result);
  static void Post(IntPtr h,uint msg,int x,int y) {
    if(!PostMessage(h,msg,new IntPtr(msg==0x201 || msg==0x200?1:0),new IntPtr((y<<16)|(x&65535))))throw new Exception("Post failed");
  }
  public static string State(uint app,string op) {
    SetProcessDpiAwarenessContext(new IntPtr(-4));
    IntPtr root=IntPtr.Zero,bar=IntPtr.Zero,frame=IntPtr.Zero;
    EnumWindows((h,p)=>{
      uint pid;GetWindowThreadProcessId(h,out pid);
      if(pid!=app || !IsWindowVisible(h))return true;
      var name=new StringBuilder(128);GetClassName(h,name,128);
      if(name.ToString()=="#32770")root=h;
      return root==IntPtr.Zero;
    },IntPtr.Zero);
    if(root==IntPtr.Zero)throw new Exception("Missing test Character Map");
    EnumChildWindows(root,(h,p)=>{
      long role=GetProp(h,"${controlLayerMarker}").ToInt64();
      if(role==${controlBarMarkerValue} && IsWindowVisible(h))bar=h;
      if(role==1 && IsWindowVisible(h))frame=h;
      return true;
    },IntPtr.Zero);
    R rect,window,client;GetWindowRect(root,out window);GetWindowRect(bar,out rect);GetWindowRect(frame,out client);
    var text=new StringBuilder(256);GetWindowText(bar,text,256);
    var value=new StringBuilder(256);IntPtr length;
    var field=GetDlgItem(root,104);
    if(field==IntPtr.Zero || SendMessageTimeout(field,13,new IntPtr(256),value,2,1000,out length)==IntPtr.Zero)throw new Exception("Missing test field");
    int w=rect.r-rect.l,y=(rect.b-rect.t)/2,x=w-2*y;
    var hit=WindowFromPoint(new P{x=rect.l+x,y=rect.t+y});
    if(op!="inspect"){
      if(bar==IntPtr.Zero || hit!=bar)throw new Exception("Stop area wasn't owned by overlay");
      if(op!="orphan")Post(hit,0x201,op=="dragIn" || op=="status"?24:x,y);
      if(op=="dragOut")Post(hit,0x200,24,y);
      if(op=="lost")Post(hit,0x1f,0,0);
      Post(hit,0x202,op=="status"?24:x,op=="outside"?-1:y);
    }
    return new JavaScriptSerializer().Serialize(new {hwnd=root.ToInt64(),foreground=GetForegroundWindow().ToInt64(),
      bar=bar.ToInt64(),frame=frame.ToInt64(),hit=hit.ToInt64(),title=text.ToString(),value=value.ToString(),rect,window,client});
  }
}
'@`;
const inspect=async (op='inspect')=>JSON.parse(await runComputerUsePowerShell(String.raw`
${probe}
[Probe]::State(${app.pid},'${op}')
`,{cwd:process.cwd(),env:process.env,timeoutMs:12000}));

// An inactive desktop can have no foreground HWND. Independently exercise
// the packaged worker's actual layout and Win32 hit tests without authorizing
// any input, changing its foreground rules or switching desktops.
async function verifyPlacement(hwnd,point) {
  const exe=await prepareComputerUsePresentation();
  const output=await runComputerUsePowerShell(String.raw`
${probe}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Web.Extensions
$assembly=[Reflection.Assembly]::LoadFrom($script:CARDBUSH_TEST_EXE)
$type=$assembly.GetType('CardBushPresentation')
$flags=[Reflection.BindingFlags]'NonPublic,Static'
$first=[Probe]::State(${app.pid},'inspect')|ConvertFrom-Json
if ($first.hwnd -ne ${hwnd} -or $first.bar -ne 0) { throw 'Expected original clean application' }
$clock=New-Object System.Windows.Forms.Timer
$type.GetField('timer',$flags).SetValue($null,$clock)
$serializer=New-Object System.Web.Script.Serialization.JavaScriptSerializer
function Invoke-Layout($name,$raw) {
  $params=New-Object 'object[]' 1
  $params[0]=$serializer.DeserializeObject($raw).PSObject.BaseObject
  $type.GetMethod($name,$flags).Invoke($null,$params)
  [System.Windows.Forms.Application]::DoEvents()
}
try {
  Invoke-Layout 'Command' $script:CARDBUSH_TEST_OBSERVATION
  $before=[Probe]::State(${app.pid},'inspect')|ConvertFrom-Json
  $x=$first.window.l+${point.x}
  $y=$first.window.t+${point.y}
  $covered=[Probe]::Hit($x,$y)
  if ($before.bar -eq 0 -or $covered -ne $before.bar) { throw 'Expected covered target' }
  $p=[Activator]::CreateInstance($type.GetNestedType('POINT'))
  $p.X=$x; $p.Y=$y
  $guard=$type.GetMethod('GuardMaskedBar',$flags)
  if (-not $guard.Invoke($null,@([long]0x20a,$p,$false))) {throw 'Wheel reached the underlying app'}
  if ($guard.Invoke($null,@([long]0x202,$p,$true))) {throw 'Unrelated release intercepted'}
  Invoke-Layout 'Command' '{"op":"suspend","id":2}'
  $uncovered=[Probe]::Hit($x,$y)
  if ($uncovered -eq $covered -or $uncovered -eq 0) { throw 'Expected masked bar and real underlying control' }
  if (-not $guard.Invoke($null,@([long]0x201,$p,$false))) {throw 'Press during capture leaked'}
  Invoke-Layout 'Command' '{"op":"restore","id":3}'
  if (-not $guard.Invoke($null,@([long]0x202,$p,$true))) {throw 'Paired release leaked after capture'}
  if ($guard.Invoke($null,@([long]0x202,$p,$true))) {throw 'Release guard did not expire'}
  Invoke-Layout 'PlaceBeforeInput' $script:CARDBUSH_TEST_POINT
  $after=[Probe]::State(${app.pid},'inspect')|ConvertFrom-Json
  if ($after.bar -ne $before.bar -or $after.rect.b -ge $before.rect.t -or [Probe]::Hit($x,$y) -ne $uncovered) { throw 'Bar did not restore the original hit target' }
  Invoke-Layout 'PlaceBeforeInput' $script:CARDBUSH_TEST_POINT
  $again=[Probe]::State(${app.pid},'inspect')|ConvertFrom-Json
  if ($again.rect.t -ne $after.rect.t -or $again.value -ne $first.value -or $again.foreground -ne $first.foreground) { throw 'Repeated check moved the bar, focus or value' }
  $type.GetMethod('Human',$flags).Invoke($null,@($false,'mouse'))
  $type.GetMethod('Human',$flags).Invoke($null,@($true,'keyboard'))
  if ($type.GetField('active',$flags).GetValue($null)) {throw 'Escape failed to stop during takeover'}
  Invoke-Layout 'Command' $script:CARDBUSH_TEST_OBSERVATION
  if ($type.GetField('active',$flags).GetValue($null)) {throw 'Late observation resumed after stop'}
  'position, hit test, stable avoidance, takeover and emergency stop passed'
} finally {
  $clock.Dispose()
  foreach($name in 'frame','badge') {
    $surface=$type.GetField($name,$flags).GetValue($null)
    if($surface){$surface.Dispose()}
  }
}
`,{cwd:process.cwd(),env:process.env,timeoutMs:12000,parameters:{
    CARDBUSH_TEST_EXE:exe,CARDBUSH_TEST_POINT:JSON.stringify(point),
    CARDBUSH_TEST_OBSERVATION:JSON.stringify({op:'observe',id:1,scope,hwnd,labels:computerUseControlLabels('en')}),
  }});
  assert.match(output,/position, hit test/);
  assert.match(output,/stopped for this turn/);
  assert.equal(output.match(/"kind":"stopped"/g)?.length,1);
  assert.match(output,/"reason":"escape"/);
  report(output.trim());
}
// Exercise the packaged delegates without broadcasting Escape to the
// user's desktop. Windows tags SendInput as injected and the product must
// ignore it. Supply controlled hook records at the native callback instead.
async function verifyInputHooks(hwnd) {
  const output=await runComputerUsePowerShell(String.raw`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Web.Extensions
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
public sealed class ProbeReader:TextReader {
  public override string ReadLine(){Thread.Sleep(6000);return null;}
  public static long Feed(Type type,bool key,uint flags) {
    var fields=BindingFlags.NonPublic|BindingFlags.Static;
    var hook=(Delegate)type.GetField(key?"onKey":"onMouse",fields).GetValue(null);
    var value=type.GetNestedType(key?"KEY":"MOUSE",BindingFlags.NonPublic);
    var sample=Activator.CreateInstance(value);
    value.GetField("flags").SetValue(sample,flags);
    if(key)value.GetField("key").SetValue(sample,(uint)27);
    IntPtr data=Marshal.AllocHGlobal(Marshal.SizeOf(value));
    try {
      Marshal.StructureToPtr(sample,data,false);
      return ((IntPtr)hook.DynamicInvoke(0,new IntPtr(key?0x100:0x200),data)).ToInt64();
    } finally { Marshal.FreeHGlobal(data); }
  }
}
'@
[Console]::SetIn([ProbeReader]::new())
$type=[Reflection.Assembly]::LoadFrom($script:CARDBUSH_TEST_EXE).GetType('CardBushPresentation')
$flags=[Reflection.BindingFlags]'NonPublic,Static'
$serializer=New-Object System.Web.Script.Serialization.JavaScriptSerializer
$observe=New-Object 'object[]' 1
$observe[0]=$serializer.DeserializeObject($script:CARDBUSH_TEST_OBSERVATION).PSObject.BaseObject
$timer=New-Object System.Windows.Forms.Timer
$timer.Interval=50
$timer.Add_Tick({
  $timer.Stop()
  try {
    $type.GetMethod('Command',$flags).Invoke($null,$observe)
    [void][ProbeReader]::Feed($type,$false,1)
    [void][ProbeReader]::Feed($type,$true,16)
    if($type.GetField('paused',$flags).GetValue($null) -or -not $type.GetField('active',$flags).GetValue($null)){throw 'Injected events counted as physical'}
    [void][ProbeReader]::Feed($type,$false,0)
    [void][ProbeReader]::Feed($type,$false,0)
    if(-not $type.GetField('paused',$flags).GetValue($null)){throw 'No takeover'}
    [void][ProbeReader]::Feed($type,$true,0)
    [void][ProbeReader]::Feed($type,$true,0)
    if($type.GetField('active',$flags).GetValue($null)){throw 'No emergency stop'}
    $type.GetMethod('Command',$flags).Invoke($null,$observe)
    if($type.GetField('active',$flags).GetValue($null)){throw 'Late observation resumed the turn'}
    [Console]::WriteLine('hook checks passed')
  } catch { [Console]::WriteLine($_.Exception.ToString()) }
  finally { [System.Windows.Forms.Application]::ExitThread() }
})
$timer.Start()
try { $type.GetMethod('Run').Invoke($null,$null) } finally { $timer.Dispose() }
`,{cwd:process.cwd(),env:process.env,timeoutMs:12000,parameters:{
    CARDBUSH_TEST_EXE:await prepareComputerUsePresentation(),
    CARDBUSH_TEST_OBSERVATION:JSON.stringify({op:'observe',id:1,scope,hwnd,labels:computerUseControlLabels('en')}),
  }});
  assert.match(output,/hook checks passed/);
  assert.equal(output.match(/"kind":"paused"/g)?.length,1);
  assert.equal(output.match(/"kind":"stopped"/g)?.length,1);
  assert.match(output,/"reason":"escape"/);
  assert.match(output,/stopped for this turn/);
  report('native hook samples: injected ignored, one takeover, one Escape stop, late observe denied');
}
try {
  await delay(1500);
  const initial=await inspect();
  const {hwnd}=initial;
  if(foreground)assert.equal(initial.foreground,hwnd,'test must own foreground without forcing activation');
  report('desktop foreground',initial.foreground);
  assert.equal(initial.value.trim(),'');
  const call=async(input,language='zh')=>(await executeComputerUse({hwnd,include_text:true,include_screenshot:false,...input},config,undefined,scope,language)).output;
  let observation=await call({action:'observe'});
  const start=await inspect();
  report('Character Map',JSON.stringify(start));
  const {bar,rect,window,client}=start;
  assert.ok(bar && start.frame && bar===start.hit);
  assert.ok(Math.abs(rect.l+rect.r-client.l-client.r)<=1 && rect.t>(client.b+client.t)/2);
  assert.match(start.title,/待命/);
  for(const op of foreground?[]:['orphan','dragIn','dragOut','lost','outside','status']){
    const state=await inspect(op);
    assert.equal(state.bar,bar);
    assert.equal(state.foreground,initial.foreground);
    assert.equal(state.value,initial.value);
    await delay(80);
    overlay.assertAvailable(scope);
    report(op,'no stop, foreground and field unchanged');
  }
  const click={action:'click',x:Math.floor((rect.l+rect.r)/2)-window.l,y:Math.floor((rect.t+rect.b)/2)-window.t};
  if(initial.foreground!==hwnd) {
    const denied={...click,state_id:observation.state_id};
    await assert.rejects(call(denied),e=>e.info?.code==='window_changed' && e.info.execution==='not_dispatched');
    await assert.rejects(call(denied),e=>e.info?.code==='stale_state');
    report('noninteractive desktop denied input, consumed stale token');
  } else {
    const token=await overlay.action(scope,click,{hwnd,elements:[]});
    const moved=await inspect();
    assert.equal(moved.bar,bar);
    assert.ok(moved.rect.b<rect.t);
    assert.equal(moved.foreground,hwnd);
    assert.equal(moved.value,initial.value);
    await token.release();
  }
  observation=await call({action:'observe'},'en');
  const field=observation.accessibility.elements.find(e=>e.automation_id==='104');
  assert.ok(field?.bounds && !field.password,'missing Character Map test field');
  const restored=await inspect();
  assert.equal(restored.bar,bar);
  assert.match(restored.title,/Ready/);
  const edit={action:'set_value',element_index:field.index,state_id:observation.state_id,value:'CardBush',preserve_focus:true};
  if(initial.foreground===hwnd) {
    const result=await call(edit,'en');
    assert.equal(result.execution,'dispatched');
    observation=result.observation;
  }
  else await assert.rejects(call(edit,'en'),e=>e.info?.code==='window_changed' && e.info.execution==='not_dispatched');
  await assert.rejects(call(edit,'en'),e=>e.info?.code==='stale_state');
  const edited=await inspect();
  assert.equal(edited.value.trim(),initial.foreground===hwnd?edit.value:initial.value.trim());
  assert.equal(edited.foreground,initial.foreground);
  report('semantic foreground guard and stale replay checked');
  if(foreground) {
    observation=await call({action:'observe'},'en');
    for(const action of ['click','drag','scroll']){
      const editBox=observation.accessibility.elements.find(e=>e.automation_id==='104');
      assert.ok(editBox?.bounds && !editBox.password);
      const {x,y,width,height}=editBox.bounds;
      assert.ok(width>50 && height>8);
      overlay.assertAvailable(scope);
      assert.equal(overlay.isPaused(scope),false);
      const request={action,state_id:observation.state_id,x:x+8,y:y+Math.floor(height/2),
        ...(action==='drag'?{to_x:x+width-8,to_y:y+Math.floor(height/2),steps:16,duration_ms:320}:{}),
        ...(action==='scroll'?{delta:-1}:{})};
      const result=await call(request,'en');
      assert.equal(result.execution,'dispatched');
      assert.equal(result.pointer_restored,true);
      observation=result.observation;
      if(action==='scroll')await assert.rejects(call(request,'en'),e=>e.info?.code==='stale_state');
      const actual=await inspect();
      assert.equal(actual.foreground,hwnd);
      assert.equal(actual.value,edited.value);
      assert.equal(actual.bar,bar);
      report('Character Map',action,'dispatched, cursor restored, foreground and text preserved');
    }
  }
  await inspect('stop');
  await delay(350);
  assert.throws(()=>overlay.assertAvailable(scope),e=>e.info?.code==='user_stopped');
  const stopped=await inspect();
  assert.equal(stopped.bar,0);
  assert.equal(stopped.value,edited.value);
  assert.equal(stopped.foreground,initial.foreground);
  report('paired stop latched, no extra target change');
  if(!foreground)await verifyPlacement(hwnd,click);
  await verifyInputHooks(hwnd);
} catch(error) {
  report(error.stderr?.slice(0,700) || error.stack?.slice(0,1000),JSON.stringify(error.info));
  process.exitCode=1;
} finally {
  await overlay.finish(scope).catch(()=>{});
  overlay.dispose();
  app.kill();
}
