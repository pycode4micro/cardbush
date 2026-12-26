using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

internal static partial class CardBushProcessHost
{
    // Best-effort diagnostics for one failed file operation. No system process
    // enumeration, command lines or handle manipulation. A PID is never authority.
    private static int DescribeFileUsers(string group, string path)
    {
        if (!group.StartsWith("Local\\CardBush-Tasks-", StringComparison.Ordinal) || group.Length > 160) return 1;
        const int size = 65536;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        IntPtr job = OpenJobObject(4, false, group);
        bool noJob = job == IntPtr.Zero && Marshal.GetLastWin32Error() == 2;
        try
        {
            using (var file = OpenForInspection(path, 0x100080, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero))
            {
                IO_STATUS status;
                if (file.IsInvalid || NtQueryInformationFile(file, out status, buffer, size, 47) != 0) return 1;
            }
            int own = Process.GetCurrentProcess().Id;
            int count = Math.Min(64, Marshal.ReadInt32(buffer));
            var result = new StringBuilder();
            for (int i = 0; i < count; i++)
            {
                uint pid = (uint)Marshal.ReadIntPtr(buffer, (i + 1) * IntPtr.Size).ToInt64();
                if (pid == own || pid == 0) continue;
                string owner = "unknown";
                string image = "";
                IntPtr handle = OpenProcess(0x1000, false, pid);
                if (handle != IntPtr.Zero)
                {
                    try
                    {
                        bool member;
                        if (noJob) owner = "external";
                        else if (job != IntPtr.Zero && IsProcessInJob(handle, job, out member)) owner = member ? "managed" : "external";
                        int length = 1024;
                        var name = new StringBuilder(length);
                        if (QueryFullProcessImageName(handle, 0, name, ref length)) image = Path.GetFileName(name.ToString());
                    }
                    finally { CloseHandle(handle); }
                }
                if (result.Length > 0) result.Append(',');
                result.Append("{\"pid\":").Append(pid).Append(",\"owner\":").Append(JsonString(owner))
                      .Append(",\"image\":").Append(JsonString(image)).Append('}');
            }
            Console.OutputEncoding = new UTF8Encoding(false);
            Console.WriteLine("[" + result + "]");
            return 0;
        }
        catch { return 1; }
        finally
        {
            if (job != IntPtr.Zero) CloseHandle(job);
            Marshal.FreeHGlobal(buffer);
        }
    }

    [StructLayout(LayoutKind.Sequential)] private struct IO_STATUS { public IntPtr status, information; }
    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern SafeFileHandle OpenForInspection(string path, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
    [DllImport("ntdll.dll")] private static extern int NtQueryInformationFile(SafeFileHandle file, out IO_STATUS status, IntPtr buffer, int size, int kind);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder path, ref int length);
}
