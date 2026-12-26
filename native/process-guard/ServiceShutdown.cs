using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

internal static partial class CardBushProcessHost
{
    // One deadline shared by every descendant, only after a service stop.
    private const int ServiceDrainMilliseconds = 15000;
    private const uint QueryAndSynchronize = 0x00101000;
    private static string ServiceStopName(string group, string id) { return group + "-" + id + "-service-stop"; }

    // Only the supervisor that owns the job terminates it. Never stop a process by PID.
    private static int SignalServiceStop(string group, string id)
    {
        if (!group.StartsWith("Local\\CardBush-Tasks-", StringComparison.Ordinal) || group.Length > 160 || !ValidLease(id)) return 1;
        var clock = Stopwatch.StartNew();
        do
        {
            try
            {
                using (var stop = EventWaitHandle.OpenExisting(ServiceStopName(group, id)))
                    return stop.Set() ? 0 : 1;
            }
            catch (WaitHandleCannotBeOpenedException) { Thread.Sleep(20); } // Abort during spawn.
            catch (UnauthorizedAccessException) { return 1; }
        } while (clock.ElapsedMilliseconds < 1000);
        return 1;
    }

    // JobObjectBasicProcessIdList, queried only during shutdown. A process may
    // be terminating while its current directory and inherited handles are live.
    private static uint[] ServiceProcesses(IntPtr job)
    {
        for (int capacity = 64; capacity <= 4096; capacity *= 2)
        {
            int size = 8 + capacity * IntPtr.Size;
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                if (!QueryProcessList(job, 3, buffer, (uint)size, IntPtr.Zero))
                {
                    if (Marshal.GetLastWin32Error() == 234) continue; // ERROR_MORE_DATA
                    return null;
                }
                int count = Marshal.ReadInt32(buffer, 4);
                if (count < 0 || count > capacity || count != Marshal.ReadInt32(buffer)) continue;
                var ids = new uint[count];
                for (int i = 0; i < count; i++) ids[i] = (uint)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64();
                return ids;
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        return null;
    }

    private static bool StopServiceTree(IntPtr job, out string stage)
    {
        var clock = Stopwatch.StartNew();
        var handles = new List<IntPtr>();
        try
        {
            // Pin before termination. A later PID lookup can fail or refer to a
            // different process. Never wait on a reused PID outside this job.
            uint[] ids = ServiceProcesses(job);
            if (ids != null) foreach (uint id in ids)
            {
                IntPtr handle = OpenProcess(QueryAndSynchronize, false, id);
                if (handle == IntPtr.Zero) continue;
                bool member;
                if (IsProcessInJob(handle, job, out member) && member) handles.Add(handle);
                else CloseHandle(handle);
            }
            stage = "terminate_job";
            if (!TerminateJobObject(job, 1)) return false;
            stage = "wait_for_processes";
            foreach (IntPtr handle in handles)
            {
                uint remaining = (uint)Math.Max(0L, ServiceDrainMilliseconds - clock.ElapsedMilliseconds);
                if (WaitForSingleObject(handle, remaining) != 0) return false;
            }
            // Also cover late descendants created between the snapshot and termination.
            do
            {
                stage = "query_job";
                uint[] remaining = ServiceProcesses(job);
                if (remaining == null) return false;
                if (remaining.Length == 0) { stage = null; return true; }
                stage = "wait_for_descendants";
                Thread.Sleep(20);
            } while (clock.ElapsedMilliseconds < ServiceDrainMilliseconds);
            return false;
        }
        finally { foreach (IntPtr handle in handles) CloseHandle(handle); }
    }

    [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)]
    private static extern bool QueryProcessList(IntPtr job, int kind, IntPtr buffer, uint size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
}
