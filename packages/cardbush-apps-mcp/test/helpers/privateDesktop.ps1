# Opt-in native tests only. Never attach to or switch the interactive desktop.
param([Parameter(Mandatory)][string]$TestFile)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class PrivateDesktop {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct Startup {
    public int cb; public string reserved, desktop, title;
    public int x,y,cx,cy,cols,rows,fill,flags;
    public short show,cb2; public IntPtr data,input,output,error;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Child { public IntPtr process,thread; public int pid,tid; }
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags,int access, IntPtr security);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcess(string exe, StringBuilder args, IntPtr p, IntPtr t, bool inherit, int flags,
    IntPtr env,string cwd,ref Startup info,out Child child);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h,uint ms);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h,out int code);
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr p,string name);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr child);
  [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job,int code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr child,int code);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window,out uint pid);
  [DllImport("kernel32.dll",SetLastError=true)]
  static extern bool QueryInformationJobObject(IntPtr job,int infoClass,[Out]byte[] data,int size,IntPtr returned);
  // Check only whether a test child owns the interactive foreground. Never
  // inspect or log titles, controls, keys or content on the user's desktop.
  static int Monitor(IntPtr job,IntPtr process) {
    var ids=new byte[8+128*IntPtr.Size];
    var clock=System.Diagnostics.Stopwatch.StartNew();
    int samples=0;
    while(WaitForSingleObject(process,20)!=0) {
      if(clock.ElapsedMilliseconds>180000) throw new TimeoutException();
      uint pid;
      if(GetWindowThreadProcessId(GetForegroundWindow(),out pid)==0) continue;
      if(!QueryInformationJobObject(job,3,ids,ids.Length,IntPtr.Zero)) throw new Win32Exception();
      for(int i=0;i<BitConverter.ToInt32(ids,4);i++)
        if(BitConverter.ToUInt32(ids,8+i*IntPtr.Size)==pid) throw new Exception("Private test took the interactive foreground.");
      samples++;
    }
    return samples;
  }
  public static int Run(string node, string script, string log) {
    string name="CardBushNativeTest-"+Guid.NewGuid().ToString("N");
    IntPtr desktop=CreateDesktop(name,IntPtr.Zero,IntPtr.Zero,0,0x1ff,IntPtr.Zero);
    if (desktop==IntPtr.Zero) throw new Win32Exception();
    try {
      var info=new Startup {cb=Marshal.SizeOf(typeof(Startup)),desktop=name};
      var args=new StringBuilder("\""+node+"\" \""+script+"\" \""+log+"\" "+name);
      Child child;
      var job=CreateJobObject(IntPtr.Zero,null);
      if (job==IntPtr.Zero) throw new Win32Exception();
      try {
        if(!CreateProcess(node,args,IntPtr.Zero,IntPtr.Zero,false,0x08000004,IntPtr.Zero,null,ref info,out child)) throw new Win32Exception();
        try {
          if (!AssignProcessToJobObject(job,child.process)) {
            TerminateProcess(child.process,1);
            throw new Win32Exception();
          }
          if (ResumeThread(child.thread)==0xffffffff) throw new Win32Exception();
          Console.WriteLine("Interactive foreground samples without test ownership: "+Monitor(job,child.process));
          int result; if(!GetExitCodeProcess(child.process,out result)) throw new Win32Exception();
          return result;
        } finally {CloseHandle(child.thread); CloseHandle(child.process);}
      } finally {TerminateJobObject(job,1);CloseHandle(job);}
    } finally {CloseDesktop(desktop);}
  }
}
'@
$log = [IO.Path]::GetTempFileName()
try {
  $code = [PrivateDesktop]::Run((Get-Command node.exe).Source, (Resolve-Path -LiteralPath $TestFile).Path, $log)
  Get-Content -LiteralPath $log -Encoding UTF8
  if ($code -ne 0) { throw "Native test exited with $code." }
} finally { Remove-Item -LiteralPath $log -Force }
