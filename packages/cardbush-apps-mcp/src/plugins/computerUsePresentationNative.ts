// Private Windows presentation worker. This source travels with the plugin's
// compiled JS, so packaging does not depend on Electron or extra host assets.
import { controlBarMarkerValue, controlLayerCapture, controlLayerEnabled, controlLayerMarker } from './computerUseCaptureLayers.js';
import { computerUseControlPolicy } from './computerUseControlPolicy.js';
import { computerUseControlView } from './computerUseControlView.js';
import { computerUseAppearance as appearance } from '@cardbush/bush-protocol';
import { computerUseUserIdleMs } from './computerUseTakeover.js';
import { computerUseForegroundHandoffNative } from './computerUseForegroundHandoffNative.js';
import { computerUseForegroundHandoffView } from './computerUseForegroundHandoffView.js';

export const computerUsePresentationNative = String.raw`
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public static class CardBushPresentation {
  [STAThread] public static void Main() {
    // A GUI subsystem has redirected pipes but no console code page.
    Console.SetIn(new System.IO.StreamReader(Console.OpenStandardInput(),new System.Text.UTF8Encoding(false),false));
    Console.SetOut(new System.IO.StreamWriter(Console.OpenStandardOutput(),new System.Text.UTF8Encoding(false)){AutoFlush=true});
    try { Run(); } catch(Exception ex) { Emit(new {kind="fatal",error=ex.Message}); Environment.ExitCode=1; }
  }
${computerUseForegroundHandoffNative}
${computerUseForegroundHandoffView}
${computerUseControlPolicy}
${computerUseControlView}
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSE { public POINT pt; public uint data, flags, time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEY { public uint key, scan, flags, time; public UIntPtr extra; }
  delegate void WinEvent(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time);
  delegate IntPtr InputHook(int code, IntPtr msg, IntPtr data);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEvent callback, uint pid, uint tid, uint flags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, InputHook callback, IntPtr module, uint tid);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr msg, IntPtr data);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref POINT point);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] static extern IntPtr GetMessageExtraInfo();
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd,System.Text.StringBuilder name,int length);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll", SetLastError=true)] static extern bool AllowSetForegroundWindow(uint processId);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] static extern IntPtr SetParent(IntPtr child, IntPtr parent);
  [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr hwnd);
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll", EntryPoint="SetWindowLongW")] static extern int SetWindowLong(IntPtr hwnd, int index, int value);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
  [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint key, byte alpha, uint flags);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool SetProp(IntPtr hwnd,string name,IntPtr value);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetProp(IntPtr hwnd,string name);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr RemoveProp(IntPtr hwnd,string name);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool SetWindowText(IntPtr hwnd,string text);

  static Form dispatcher;
  static bool shellClick, shellClickDispatched;
  static int shellX, shellY;
  static IntPtr shellForeground;
  static bool ShellPoint(IntPtr hwnd,int x,int y) {
    uint pid,shellPid; GetWindowThreadProcessId(hwnd,out pid); GetWindowThreadProcessId(GetShellWindow(),out shellPid);
    var name=new System.Text.StringBuilder(256); GetClassName(hwnd,name,name.Capacity);
    return pid!=0 && pid==shellPid && (name.ToString()=="Shell_TrayWnd" || name.ToString()=="Shell_SecondaryTrayWnd")
      && GetAncestor(WindowFromPoint(new POINT{X=x,Y=y}),2)==hwnd;
  }
  static Layer frame, badge;
  static int dock;
  static BarLayout bar;
  static Dictionary<string,object> labels;
  static IntPtr target;
  static string scope = "";
  static bool watching;
  static IntPtr changeHook;
  static void EndWatch() {
    watching=false;
    if(changeHook!=IntPtr.Zero) { UnhookWinEvent(changeHook); changeHook=IntPtr.Zero; }
  }
  static DateTime lastPulse;
  static bool paused, suspended, pointer, active, closing, windowAction, contextChanged, acting;
  static DateTime touched, lastHuman = DateTime.MinValue, fadeStarted;
  static float pointerX, pointerY;
  static bool click;
  static DateTime guardUntil;
  static string stoppedScope;
  static uint guardedButtons;
  static readonly JavaScriptSerializer json = new JavaScriptSerializer();
  static readonly object outputLock = new object();
  static readonly List<IntPtr> eventHooks = new List<IntPtr>();
  static WinEvent onWindow;
  static InputHook onMouse, onKey;
  static IntPtr mouseHook, keyHook;
  static readonly UIntPtr inputTag=new UIntPtr(0x43425553);
  static readonly HashSet<byte> heldKeys=new HashSet<byte>();
  static uint heldMouse;
  [DllImport("user32.dll")] static extern void keybd_event(byte key,byte scan,uint flags,UIntPtr extra);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags,uint x,uint y,int data,UIntPtr extra);
  // Only release our tagged synthetic input, never arbitrary user-held keys.
  static void ReleaseInput() {
    byte[] keys=new byte[heldKeys.Count]; heldKeys.CopyTo(keys); heldKeys.Clear();
    uint mouse=heldMouse; heldMouse=0;
    foreach(byte key in keys) keybd_event(key,0,2,inputTag);
    if(mouse!=0) mouse_event(mouse,0,0,0,inputTag);
  }
  static System.Windows.Forms.Timer timer;

  static void Emit(object value) { lock(outputLock) { Console.WriteLine(json.Serialize(value)); Console.Out.Flush(); } }
  static string Text(Dictionary<string,object> v, string key) { return v.ContainsKey(key) ? Convert.ToString(v[key]) : ""; }
  static long Number(Dictionary<string,object> v, string key) { return v.ContainsKey(key) && v[key] != null ? Convert.ToInt64(v[key]) : 0; }
  static void Stop(string reason) {
    if (!active) return;
    if(badge!=null)badge.CancelPress();
    if(reason=="button" || reason=="escape")stoppedScope=scope;
    if(reason=="button")guardUntil=DateTime.UtcNow.AddMilliseconds(SystemInformation.DoubleClickTime);
    EndWatch();
    SettleActivation("cancelled");
    Emit(new { kind="stopped", scope=scope, reason=reason });
    active = false; acting = false; pointer = false; closing = true; fadeStarted = DateTime.UtcNow;
    EnableLayers(false);
    ReleaseInput();
    timer.Interval = 30;
  }
  static int RemainingUserIdleMs() {
    return paused ? (int)Math.Max(0, Math.Min(${computerUseUserIdleMs}, ${computerUseUserIdleMs}-(DateTime.UtcNow-lastHuman).TotalMilliseconds)) : 0;
  }
  static void Human(bool escape, string source="physical_input") {
    lastHuman = DateTime.UtcNow;
    if (!active) return;
    if (escape) { Stop("escape"); return; }
    if (!paused) {
      paused=true; acting=false; pointer=false;
      ReleaseInput();
      Emit(new { kind="paused", scope=scope, reason=source, user_idle_ms=${computerUseUserIdleMs}, retry_after_ms=RemainingUserIdleMs() });
      Redraw();
    }
  }
  static void ContextChanged(string reason) {
    if(!active || contextChanged) return;
    if(badge!=null)badge.CancelPress();
    contextChanged=true; acting=false; pointer=false;
    ReleaseInput();
    Emit(new { kind="context_changed", scope=scope, reason=reason, target_hwnd=target.ToInt64(), foreground_hwnd=GetForegroundWindow().ToInt64() });
    Redraw();
  }
  static void Redraw() {
    byte opacity=closing ? (byte)Math.Max(0,255*(1-(DateTime.UtcNow-fadeStarted).TotalMilliseconds/180)) : (byte)255;
    if(frame!=null) { SetLayeredWindowAttributes(frame.Handle,0xFF00FF,opacity,3); frame.Invalidate(); }
    // Form.Text updates managed Form styles, which can hide our native child
    // surface. Set only its native accessible text; keep style/lifetime stable.
    if(badge!=null && labels!=null) {
      SetWindowText(badge.Handle,Text(CurrentLabel(),"accessible"));
      SetLayeredWindowAttributes(badge.Handle,0,opacity,2); badge.Invalidate();
    }
  }
  static Dictionary<string,object> CurrentLabel() {
    return (Dictionary<string,object>)labels[paused?"paused":contextChanged?"waiting":acting?"active":"idle"];
  }
  static Color Tone() {return paused?pausedColor:contextChanged?waitingColor:liveColor;}
  static void EnableLayers(bool enabled) {
    foreach(Layer layer in new Layer[]{frame,badge}) if(layer!=null && !layer.IsDisposed) {
      if(enabled) SetProp(layer.Handle,"${controlLayerEnabled}",new IntPtr(1));
      else RemoveProp(layer.Handle,"${controlLayerEnabled}");
    }
  }
  static void RestoreCaptureLayers() {
    foreach(Layer layer in new Layer[]{frame,badge}) if(layer!=null && !layer.IsDisposed) RemoveProp(layer.Handle,"${controlLayerCapture}");
  }
  static void HideLayers() {
    if(frame!=null)frame.Hide();
    if(badge!=null){badge.CancelPress();badge.Hide();}
  }
  static void SyncWindow() {
    if (frame==null || badge==null) return;
    if (!IsWindow(target)) { Stop("window_closed"); HideLayers(); return; }
    // A child of the target cannot float over another application's window.
    // Keep it attached in the background and while paused. Parent clipping and
    // z-order contain it; foreground loss still stops input independently.
    if (suspended || (!active && !closing) || IsIconic(target) ||
        GetProp(frame.Handle,"${controlLayerCapture}")!=IntPtr.Zero || GetProp(badge.Handle,"${controlLayerCapture}")!=IntPtr.Zero) {
      HideLayers(); return;
    }
    RECT r;
    if(!GetClientRect(target,out r) || r.Right<80 || r.Bottom<40) { HideLayers(); return; }
    SetWindowPos(frame.Handle,IntPtr.Zero,0,0,r.Right,r.Bottom,0x0010|0x0040);
    int dpi=(int)GetDpiForWindow(target);
    if(bar==null || r.Right!=bar.Client.Width || r.Bottom!=bar.Client.Height || dpi!=bar.Dpi) {
      badge.CancelPress();
      bar=new BarLayout(r.Right,r.Bottom,dpi);
      using(var path=Capsule(new Rectangle(Point.Empty,bar.Position(dock).Size)))badge.Region=new Region(path);
    }
    Rectangle pos=bar.Position(dock);
    SetWindowPos(badge.Handle,IntPtr.Zero,pos.X,pos.Y,pos.Width,pos.Height,0x0010|0x0040);
    Redraw();
  }
  static bool ButtonHeld() {
    return heldMouse!=0 || badge.Capture || GetAsyncKeyState(1)<0 || GetAsyncKeyState(2)<0 || GetAsyncKeyState(4)<0;
  }
  static void PlaceBeforeInput(Dictionary<string,object> v) {
    RECT wr; POINT origin=new POINT(),cursor;
    if(!GetWindowRect(target,out wr) || !ClientToScreen(target,ref origin))
      throw new Exception("Target window changed before input. Observe again.");
    int dx=wr.Left-origin.X,dy=wr.Top-origin.Y;
    Point start=new Point(checked((int)Number(v,"x")+dx),checked((int)Number(v,"y")+dy));
    pointerX=start.X;pointerY=start.Y;
    if(!IsWindowVisible(badge.Handle) || bar==null)
      throw new Exception("Target window changed or is too small for safe control. Observe again.");
    Point end=Text(v,"action")=="drag" ? new Point(checked((int)Number(v,"to_x")+dx),checked((int)Number(v,"to_y")+dy)) : start;
    var element=Rectangle.Empty;
    if(v.ContainsKey("element") && v["element"] is Dictionary<string,object>) {
      var value=(Dictionary<string,object>)v["element"];
      element=new Rectangle((int)Number(value,"x")+dx,(int)Number(value,"y")+dy,(int)Number(value,"width"),(int)Number(value,"height"));
    }
    Point? mouse=GetCursorPos(out cursor)?new Point(cursor.X-origin.X,cursor.Y-origin.Y):(Point?)null;
    int next=bar.Avoid(dock,start,end,element,mouse,ButtonHeld());
    // Semantic actions already resolve their exact UIA element. If an element
    // fills the client, avoid its interaction point instead of its whole area.
    if(next<0 && !element.IsEmpty)next=bar.Avoid(dock,start,end,Rectangle.Empty,mouse,ButtonHeld());
    if(next<0)throw new Exception("Target window changed or the control bar cannot move safely. Observe again before input.");
    if(next==dock)return;
    badge.CancelPress();
    dock=next;
    SyncWindow();
    RECT actual;
    var expected=bar.Position(dock);
    if(!GetWindowRect(badge.Handle,out actual) || actual.Left!=origin.X+expected.Left || actual.Top!=origin.Y+expected.Top ||
       actual.Right-actual.Left!=expected.Width || actual.Bottom-actual.Top!=expected.Height)
      throw new Exception("Target window bounds changed while moving the control bar. Observe again.");
  }
  static Layer MakeLayer(bool isBadge) {
    Layer layer=new Layer(isBadge);
    IntPtr handle=layer.Handle;
    SetWindowLong(handle,-16,(GetWindowLong(handle,-16)&unchecked((int)~0x80000000))|0x40000000);
    SetParent(handle,target);
    if(GetParent(handle)!=target) {
      layer.Dispose();
      throw new Exception("Cannot attach Computer Use presentation to this window. Control was not started.");
    }
    if(!SetProp(handle,"${controlLayerMarker}",new IntPtr(isBadge?${controlBarMarkerValue}:1))) { layer.Dispose(); throw new Exception("Cannot mark the Computer Use presentation surface."); }
    return layer;
  }
  static void Bind(IntPtr hwnd) {
    if(target==hwnd && frame!=null) return;
    SettleActivation("superseded");
    if(frame!=null) frame.Dispose(); if(badge!=null) badge.Dispose();
    target=hwnd; dock=0; bar=null;guardUntil=DateTime.MinValue;
    frame=MakeLayer(false); badge=MakeLayer(true);
  }
  static void Command(Dictionary<string,object> v) {
    long id=Number(v,"id"); string op=Text(v,"op"), requestScope=Text(v,"scope");
    try {
      if(op=="shutdown") { Application.ExitThread(); return; }
      if(op=="suspend") { suspended=true; HideLayers(); }
      else if(op=="restore") { suspended=false; RestoreCaptureLayers(); SyncWindow(); }
      else if(op=="finish") {
        if(scope==requestScope) SettleActivation("cancelled");
        if(scope==requestScope) { EndWatch(); ReleaseInput(); active=false; acting=false; pointer=false; EnableLayers(false); closing=true; fadeStarted=DateTime.UtcNow; timer.Interval=30; }
      } else if(op=="observe") {
        if(requestScope==stoppedScope)throw new Exception("Desktop control was stopped for this turn.");
        if (active && scope!=requestScope) throw new Exception("Another session owns the Computer Use window. Finish that control session first.");
        if (!IsWindow(new IntPtr(Number(v,"hwnd")))) throw new Exception("The target window no longer exists.");
        bool newScope=scope!=requestScope;
        if(v.ContainsKey("labels"))labels=(Dictionary<string,object>)v["labels"];
        if(labels==null)throw new Exception("Missing presentation labels.");
        if(newScope) { paused=false;dock=0; }
        if(badge!=null)badge.CancelPress();
        EndWatch(); scope=requestScope; active=true; acting=false; closing=false; suspended=false; pointer=false; windowAction=false; contextChanged=false;
        Bind(new IntPtr(Number(v,"hwnd")));
        EnableLayers(true);
        if (paused && RemainingUserIdleMs()==0) paused=false;
        touched=DateTime.UtcNow; timer.Interval=250; SyncWindow();
      } else if(op=="activation_handoff") {
        Emit(new {kind="ack",id=id,activation=RequestActivation(v)});return;
      } else if(op=="activation_status") {
        if(scope!=requestScope)throw new Exception("Activation scope mismatch.");
        AdvanceActivation();Emit(new {kind="ack",id=id,activation=ActivationSnapshot()});return;
      } else if(op=="foreground_grant") {
        if(!active || !acting || !windowAction || paused || contextChanged || scope!=requestScope)
          throw new Exception("No active window operation owns this foreground grant.");
        long processId=Number(v,"process_id");
        if(processId<=0 || processId>=UInt32.MaxValue) throw new Exception("Invalid foreground recipient process.");
        bool granted=AllowSetForegroundWindow((uint)processId);
        int error=granted?0:Marshal.GetLastWin32Error();
        Emit(new { kind="ack", id=id, foreground_granted=granted, grant_error=error }); return;
      } else if(op=="watch") {
        if(!active || acting || paused || scope!=requestScope || target.ToInt64()!=Number(v,"hwnd"))
          throw new Exception("Observe the exact target window before waiting.");
        if(!IsWindow(target)) { Stop("window_closed"); throw new Exception("The target window no longer exists."); }
        uint watchPid;
        GetWindowThreadProcessId(target,out watchPid);
        if(watchPid==0 || watchPid!=Number(v,"process_id")) throw new Exception("Target window identity changed.");
        EndWatch();
        // Scope additional name/value notifications to this process and wait.
        // Missing provider events are covered by the same bounded recheck.
        changeHook=SetWinEventHook(0x800C,0x800E,IntPtr.Zero,onWindow,watchPid,0,2);
        touched=DateTime.UtcNow; watching=true;
      } else if(op=="unwatch") {
        if(scope==requestScope) EndWatch();
      } else if(op=="action") {
        if(!active || scope!=requestScope || target.ToInt64()!=Number(v,"hwnd")) throw new Exception("Observe the exact target window before control.");
        if(paused) throw new Exception("User has taken over. Observe again after the user finishes.");
        if(contextChanged) throw new Exception("The foreground window changed. Observe again before input; this is not evidence of user input.");
        windowAction=Text(v,"action")=="window";
        shellClick=false; shellClickDispatched=false; shellForeground=GetForegroundWindow();
        RECT shellRect;
        if(Number(v,"coordinate_click")==1 && Text(v,"action")=="click" && Text(v,"button")!="right" && Text(v,"button")!="middle" && Number(v,"clicks")<=1
          && v.ContainsKey("x") && v["x"]!=null && v.ContainsKey("y") && v["y"]!=null && GetWindowRect(target,out shellRect)) {
          shellX=shellRect.Left+(int)Number(v,"x"); shellY=shellRect.Top+(int)Number(v,"y");
          shellClick=ShellPoint(target,shellX,shellY);
        }
        if(!windowAction && !shellClick && GetAncestor(GetForegroundWindow(),2)!=target) throw new Exception("The target window is not foreground; no input was sent.");
        suspended=false; SyncWindow();
        bool hasPoint=!windowAction && v.ContainsKey("x") && v["x"]!=null && v.ContainsKey("y") && v["y"]!=null;
        if(hasPoint)PlaceBeforeInput(v);
        if(!active || paused || contextChanged)throw new Exception("Target window changed before input. Observe again.");
        pointer=hasPoint;
        click=Text(v,"action")=="click" || Text(v,"action")=="invoke";
        acting=true; touched=DateTime.UtcNow; Redraw();
      } else if(op=="idle") { if(scope==requestScope) { ReleaseInput(); acting=false; pointer=false; windowAction=false; touched=DateTime.UtcNow; Redraw(); } }
      // An error report can arrive after the physical hook already paused us.
      // It must not extend the quiet period as if the user just touched input.
      else if(op=="pause") { if(scope==requestScope && !paused) Human(false,"input_activity"); }
      else if(op=="hold") { if(active && scope==requestScope) { ReleaseInput(); acting=false; pointer=false; windowAction=false; contextChanged=true; touched=DateTime.UtcNow; SyncWindow(); } }
      Emit(new { kind="ack", id=id, paused=paused, user_idle_ms=${computerUseUserIdleMs}, retry_after_ms=RemainingUserIdleMs() });
    } catch(Exception ex) { Emit(new { kind="ack", id=id, error=ex.Message }); }
  }
  static bool BarAt(POINT p) {
    RECT rect;
    return badge!=null && !badge.IsDisposed && GetWindowRect(badge.Handle,out rect) &&
      p.X>=rect.Left && p.X<rect.Right && p.Y>=rect.Top && p.Y<rect.Bottom;
  }
  // Capture temporarily hides both surfaces. During that short interval, and
  // through the second click of a Stop double-click, don't pass a press to the
  // application. Never swallow a release for a press we didn't suppress.
  static bool GuardMaskedBar(long message,POINT p,bool up) {
    uint button=message==0x201 || message==0x202?1u:message==0x204 || message==0x205?2u:message==0x207 || message==0x208?4u:0u;
    if(up) {
      if((guardedButtons&button)==0)return false;
      guardedButtons&=~button;return true;
    }
    if(button==0 && message!=0x20a && message!=0x20e)return false;
    if(!BarAt(p) || !IsWindowVisible(target) || IsIconic(target))return false;
    IntPtr hit=WindowFromPoint(p);
    if(button==0 && hit==badge.Handle)return true;
    if(DateTime.UtcNow>=guardUntil && !(active && (suspended || GetProp(badge.Handle,"${controlLayerCapture}")!=IntPtr.Zero)))return false;
    if(GetAncestor(hit,2)!=target)return false;
    guardedButtons|=button;return true;
  }
  public static void Run() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    Application.EnableVisualStyles();
    dispatcher=new Form(); IntPtr handle=dispatcher.Handle;
    onWindow=(hook,evt,hwnd,obj,child,thread,time)=> {
      if(active && watching && !paused && (evt==3 || hwnd==target || (hwnd!=IntPtr.Zero && GetAncestor(hwnd,2)==target))
          && (DateTime.UtcNow-lastPulse).TotalMilliseconds>=120) {
        lastPulse=DateTime.UtcNow;
        Emit(new { kind="changed", scope=scope, target_hwnd=target.ToInt64() });
      }
      if(evt==3 && active && !windowAction && !(acting && shellClick && shellClickDispatched) && GetAncestor(GetForegroundWindow(),2)!=target) ContextChanged("foreground_changed");
      if(evt==3 || (hwnd==target && obj==0)) SyncWindow();
    };
    eventHooks.Add(SetWinEventHook(3,3,IntPtr.Zero,onWindow,0,0,2));
    eventHooks.Add(SetWinEventHook(0x8001,0x800B,IntPtr.Zero,onWindow,0,0,2));
    onMouse=(code,msg,data)=> {
      if(code>=0) {
        MOUSE input=(MOUSE)Marshal.PtrToStructure(data,typeof(MOUSE));
        long inputMessage=msg.ToInt64();
        bool buttonUp=inputMessage==0x202 || inputMessage==0x205 || inputMessage==0x208;
        if(input.extra==inputTag && !buttonUp && inputMessage!=0x200 && BarAt(input.pt) && IsWindowVisible(badge.Handle)) {
          ContextChanged("control_bar_overlap");
          return new IntPtr(1);
        }
        bool shellAllowed=acting && shellClick && !shellClickDispatched && GetForegroundWindow()==shellForeground
          && ShellPoint(target,shellX,shellY) && input.pt.X==shellX && input.pt.Y==shellY;
        if(input.extra==inputTag && !buttonUp && (!active || paused || contextChanged || (!shellAllowed && GetAncestor(GetForegroundWindow(),2)!=target))) {
          if(active && !paused) ContextChanged("foreground_changed");
          return new IntPtr(1);
        }
        if(input.extra==inputTag) {
          if(shellAllowed && inputMessage==0x201) shellClickDispatched=true;
          if(active && !paused) touched=DateTime.UtcNow;
          long message=msg.ToInt64();
          if(message==0x201) heldMouse|=4; else if(message==0x202) heldMouse&=~4u;
          if(message==0x204) heldMouse|=16; else if(message==0x205) heldMouse&=~16u;
          if(message==0x207) heldMouse|=64; else if(message==0x208) heldMouse&=~64u;
        }
        if(input.extra!=inputTag && (input.flags&1)==0) {
          Human(false,"mouse");
          if(GuardMaskedBar(inputMessage,input.pt,buttonUp))return new IntPtr(1);
        }
      }
      return CallNextHookEx(IntPtr.Zero,code,msg,data);
    };
    onKey=(code,msg,data)=> {
      if(code>=0) {
        KEY input=(KEY)Marshal.PtrToStructure(data,typeof(KEY));
        if(input.extra==inputTag && (input.flags&0x80)==0 && (!active || paused || contextChanged || GetAncestor(GetForegroundWindow(),2)!=target)) {
          if(active && !paused) ContextChanged("foreground_changed");
          return new IntPtr(1);
        }
        if(input.extra==inputTag && active && !paused) touched=DateTime.UtcNow;
        if(input.extra==inputTag && input.key!=0xE7) {
          if((input.flags&0x80)==0) heldKeys.Add((byte)input.key); else heldKeys.Remove((byte)input.key);
        }
        if(input.extra!=inputTag && (input.flags&0x10)==0 && (msg.ToInt64()==0x100 || msg.ToInt64()==0x104)) Human(input.key==27,"keyboard");
      }
      return CallNextHookEx(IntPtr.Zero,code,msg,data);
    };
    mouseHook=SetWindowsHookEx(14,onMouse,GetModuleHandle(null),0);
    keyHook=SetWindowsHookEx(13,onKey,GetModuleHandle(null),0);
    if(mouseHook==IntPtr.Zero || keyHook==IntPtr.Zero) throw new Exception("Unable to register Computer Use take-over hooks.");
    timer=new System.Windows.Forms.Timer(); timer.Interval=250;
    timer.Tick+=(s,e)=> {
      AdvanceActivation();
      if(closing) {
        if((DateTime.UtcNow-fadeStarted).TotalMilliseconds>=180) { closing=false; HideLayers(); timer.Interval=250; }
        else Redraw();
      } else if(active && (DateTime.UtcNow-touched).TotalSeconds>120) Stop("idle_timeout");
    };
    timer.Start();
    Thread reader=new Thread(()=> {
      try {
        string line;
        while((line=Console.ReadLine())!=null) {
          var value=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(line);
          dispatcher.BeginInvoke(new Action(()=>Command(value)));
        }
      } catch(Exception ex) { Emit(new {kind="fatal",error=ex.Message}); }
      try { dispatcher.BeginInvoke(new Action(()=>Application.ExitThread())); } catch {}
    });
    reader.IsBackground=true; reader.Start(); Emit(new {kind="ready"});
    try { Application.Run(); }
    finally {
      SettleActivation("cancelled");
      ReleaseInput();
      timer.Dispose(); UnhookWindowsHookEx(mouseHook); UnhookWindowsHookEx(keyHook);
      EndWatch();
      foreach(IntPtr hook in eventHooks) UnhookWinEvent(hook);
      if(frame!=null) frame.Dispose(); if(badge!=null) badge.Dispose(); dispatcher.Dispose();
    }
  }
  sealed class Layer : Form {
    readonly bool isBadge;
    readonly StopGesture press=new StopGesture();
    public Layer(bool value) {
      isBadge=value; FormBorderStyle=FormBorderStyle.None; ShowInTaskbar=false;
      if(isBadge)BackColor=barColor;
      else { BackColor=Color.Magenta; TransparencyKey=Color.Magenta; }
      SetStyle(ControlStyles.UserPaint|ControlStyles.AllPaintingInWmPaint|ControlStyles.OptimizedDoubleBuffer,true);
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get { var p=base.CreateParams; p.ExStyle|=0x08000000|0x80|0x80000; if(!isBadge) p.ExStyle|=0x20; return p; }
    }
    protected override void WndProc(ref Message m) {
      if(m.Msg==0x21) { m.Result=new IntPtr(3); return; }
      if(!isBadge && m.Msg==0x84) { m.Result=new IntPtr(-1); return; }
      if(isBadge) {
        if(m.Msg==0x1f || m.Msg==0x215 || (m.Msg==0x18 && m.WParam==IntPtr.Zero) ||
           (press.Armed && (m.Msg==0x3 || m.Msg==0x5 || m.Msg==0x2a3)))CancelPress();
        if(m.Msg==0x7b || m.Msg==0x20a || m.Msg==0x20e) {m.Result=IntPtr.Zero;return;}
        if(m.Msg>=0x200 && m.Msg<=0x209) {
          // Own the whole bar, including its passive status area. Neither the
          // form nor its parent should receive a second, synthesized click.
          if(active && bar!=null && GetMessageExtraInfo().ToInt64()!=(long)inputTag.ToUInt64()) {
            int xy=unchecked((int)m.LParam.ToInt64());
            var point=new Point((short)xy,(short)(xy>>16));
            if(m.Msg==0x201) {
              Capture=true;
              press.Begin(bar,point,Capture && m.WParam.ToInt64()==1);
              Invalidate();
            } else if(m.Msg==0x200) {
              if(press.Armed) {
                if(m.WParam.ToInt64()!=1)press.Cancel();
                else press.Move(bar,point);
                if(!press.Armed)Invalidate();
              }
            } else if(m.Msg==0x202) {
              bool confirmed=press.End(bar,point,Capture && m.WParam==IntPtr.Zero && IsWindowVisible(Handle));
              CancelPress();
              if(confirmed)Stop("button");
            } else CancelPress();
          }
          m.Result=IntPtr.Zero;return;
        }
      }
      base.WndProc(ref m);
    }
    public void CancelPress() {
      press.Cancel();
      if(Capture)Capture=false;
      Invalidate();
    }
    protected override void OnPaint(PaintEventArgs e) {
      var g=e.Graphics; g.SmoothingMode=SmoothingMode.None;
      Color cyan=Tone();
      if(isBadge) {
        if(bar!=null && labels!=null)PaintBar(g,bar,ClientRectangle,Text(CurrentLabel(),"status"),Text(labels,"stop"),cyan,press.Armed);
      } else {
        using(var pen=new Pen(cyan,2)) g.DrawRectangle(pen,1,1,Math.Max(0,Width-3),Math.Max(0,Height-3));
        if(pointer && !paused && pointerX>=0 && pointerY>=0 && pointerX<Width && pointerY<Height) {
          float x=pointerX,y=pointerY;
          var points=new PointF[]{${appearance.points.map(([dx, dy]) => `new PointF(x+${dx},y+${dy})`).join(',')}};
          using(var fill=new SolidBrush(cyan)) g.FillPolygon(fill,points);
          using(var pen=new Pen(Color.FromArgb(${appearance.outline.join(',')}),1.4f)) g.DrawPolygon(pen,points);
          if(click) { using(var pen=new Pen(cyan,1)) g.DrawEllipse(pen,x-12,y-12,24,24); }
        }
      }
    }
  }
}
`;
