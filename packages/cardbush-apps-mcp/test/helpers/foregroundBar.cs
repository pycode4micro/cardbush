// Compiled with desktopFixture only for the opt-in interactive test. The
// driver cannot click arbitrary coordinates. Both ends must hit our own HUD.
public static partial class DesktopFixture {
  [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint size,tick; }
  [StructLayout(LayoutKind.Sequential)] struct Mouse {
    public int x,y;
    public uint data,flags,time;
    public UIntPtr extra;
  }
  [StructLayout(LayoutKind.Sequential)] struct Packet { public uint type; public Mouse mouse; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern uint SendInput(uint count,Packet[] packets,int size);
  static bool Idle(uint minimum) {
    LastInput info=new LastInput{size=8};
    foreach(int key in new int[]{1,2,4,5,6,16,17,18,27,91,92})if(GetAsyncKeyState(key)<0)return false;
    return GetLastInputInfo(ref info) && unchecked((uint)Environment.TickCount-info.tick)>=minimum;
  }
  static IntPtr Bar(out RECT bounds) {
    IntPtr bar=IntPtr.Zero;
    EnumChildWindows(new WindowInteropHelper(main).Handle,(h,p)=>{
      if(IsWindowVisible(h) && GetProp(h,Marker).ToInt64()==BarRole) {bar=h;return false;}
      return true;
    },IntPtr.Zero);
    GetWindowRect(bar,out bounds);
    return bar;
  }
  static object Layout() {
    RECT r,w;
    var handle=Bar(out r);
    GetWindowRect(new WindowInteropHelper(main).Handle,out w);
    return new {hwnd=handle.ToInt64(),left=r.l-w.l,top=r.t-w.t,width=r.r-r.l,height=r.b-r.t};
  }
  static Packet Move(POINT p) {
    int left=GetSystemMetrics(76),top=GetSystemMetrics(77),width=GetSystemMetrics(78),height=GetSystemMetrics(79);
    if(p.x<left || p.x>=left+width || p.y<top || p.y>=top+height)throw new Exception("Outside desktop");
    return new Packet{mouse=new Mouse{flags=0xc001,x=(int)((p.x-left+0.5)*65536/width),y=(int)((p.y-top+0.5)*65536/height)}};
  }
  static void Gesture(string op) {
    if(op=="activateFixture") {
      // A background launcher cannot assume foreground rights. Start the
      // session only on a verified, exposed, inert margin of our own window.
      var hwnd=new WindowInteropHelper(main).Handle;
      if(GetForegroundWindow()==hwnd)return;
      RECT window;POINT saved;
      if(!GetWindowRect(hwnd,out window) || !GetCursorPos(out saved))throw new Exception("Missing test surface");
      var margin=new POINT{x=(window.l+window.r)/2,y=window.b-17};
      var activation=new[]{Move(margin),new Packet{mouse=new Mouse{flags=2}},new Packet{mouse=new Mouse{flags=4}},Move(saved)};
      if(!Idle(3000) || deactivations!=0 || WindowFromPoint(margin)!=hwnd)
        throw new Exception("The idle fixture margin must be unobstructed");
      if(SendInput((uint)activation.Length,activation,Marshal.SizeOf(typeof(Packet)))!=activation.Length)
        throw new Exception("Unable to activate test surface");
      return;
    }
    if(op=="startCounting") {
      if(!main.IsActive || deactivations!=0)throw new Exception("Fixture lost foreground");
      main.Topmost=false;
      presses=releases=wheelEvents=movesWithButton=0;
      return;
    }
    if(op!="status" && op!="dragIn" && op!="dragOut" && op!="confirmStop")return;
    RECT r;
    var bar=Bar(out r);
    int h=r.b-r.t;
    var stop=new POINT{x=r.r-h,y=r.t+h/2};
    var status=new POINT{x=r.l+h/2,y=r.t+h/2};
    POINT previous;
    if(bar==IntPtr.Zero || WindowFromPoint(stop)!=bar || WindowFromPoint(status)!=bar || !GetCursorPos(out previous))
      throw new Exception("Control surface no longer owns the test points");
    var start=op=="status" || op=="dragIn"?status:stop;
    var end=op=="status" || op=="dragOut"?status:stop;
    // Send the paired gesture and cursor restore as a single Win32 batch.
    var packets=new[]{Move(start),new Packet{mouse=new Mouse{flags=2}},Move(end),new Packet{mouse=new Mouse{flags=4}},Move(previous)};
    if(!Idle(250) || !main.IsActive || GetForegroundWindow()!=new WindowInteropHelper(main).Handle || deactivations!=0)
      throw new Exception("Desktop in use or foreground lost");
    if(SendInput((uint)packets.Length,packets,Marshal.SizeOf(typeof(Packet)))!=packets.Length)
      throw new Exception("Gesture was not fully delivered");
  }
  static string Marker;
  static int BarRole;
  public static void StartBarTest(string marker,int role) {
    Marker=marker;BarRole=role;
    if(GetForegroundWindow()==IntPtr.Zero || !Idle(3000))throw new Exception("Requires an idle interactive desktop");
    EventManager.RegisterClassHandler(typeof(Window),Window.LoadedEvent,new RoutedEventHandler((s,e)=>{
      if(s!=main || e.OriginalSource!=main)return;
      var work=SystemParameters.WorkArea;
      main.Width=500;main.Height=320;
      main.Left=work.Right-main.Width-16;main.Top=work.Bottom-main.Height-16;
      main.Title="CardBush · Pointer test";
      main.Content=new Border{Background=Brushes.WhiteSmoke,Child=new TextBlock{
        Text="CardBush · Mouse input test",FontSize=18,VerticalAlignment=VerticalAlignment.Center,
        HorizontalAlignment=HorizontalAlignment.Center}};
      main.Topmost=true;
    }));
    probe=Gesture;probeState=Layout;
    Run();
  }
}
