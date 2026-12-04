// A hidden desktop for apps the agent starts in background mode (C# 5).
//
// Windows on another desktop of the window station are never drawn on the
// user's screen and never take their foreground, mouse or keyboard. The helper
// keeps one worker thread attached to that desktop (SetThreadDesktop) and runs
// any of its usual commands there: listing windows, UI Automation, PrintWindow
// screenshots and background actions all see the hidden desktop's windows.
//
// A window cannot move between desktops: to hand an app to the user, it has
// to be closed there and opened again on their screen.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace DshComputerUse
{
    internal static class HiddenDesktop
    {
        const string Name = "DshComputerUseBackground";
        const uint GENERIC_ALL = 0x10000000;
        const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct STARTUPINFO
        {
            public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
            public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr devmode, int flags, uint access, IntPtr sa);
        [DllImport("user32.dll", SetLastError = true)]
        static extern bool SetThreadDesktop(IntPtr desk);
        [DllImport("user32.dll")]
        static extern bool CloseDesktop(IntPtr desk);
        [DllImport("user32.dll")]
        static extern bool EnumDesktopWindows(IntPtr desk, Native.EnumWindowsProc cb, IntPtr data);
        [DllImport("user32.dll")]
        static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateProcess(string app, System.Text.StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr h);

        static IntPtr desk = IntPtr.Zero;
        static Thread worker;
        static readonly object Gate = new object();
        static readonly Queue<Job> Jobs = new Queue<Job>();

        class Job
        {
            public Dictionary<string, object> Request;
            public object Result;
            public Exception Error;
            public readonly ManualResetEvent Done = new ManualResetEvent(false);
        }

        static void Ensure()
        {
            lock (Gate)
            {
                if (worker != null) return;
                desk = CreateDesktop(Name, IntPtr.Zero, IntPtr.Zero, 0, GENERIC_ALL, IntPtr.Zero);
                if (desk == IntPtr.Zero) throw new InvalidOperationException("Could not create the background desktop (error " + Marshal.GetLastWin32Error() + ").");
                var ready = new ManualResetEvent(false);
                Exception failed = null;
                worker = new Thread(delegate ()
                {
                    // Must come before this thread owns any window or hook.
                    if (!SetThreadDesktop(desk)) { failed = new InvalidOperationException("Could not enter the background desktop (error " + Marshal.GetLastWin32Error() + ")."); ready.Set(); return; }
                    ready.Set();
                    while (true)
                    {
                        Job job;
                        lock (Jobs)
                        {
                            while (Jobs.Count == 0) Monitor.Wait(Jobs);
                            job = Jobs.Dequeue();
                        }
                        try { job.Result = Commands.Run(job.Request); }
                        catch (Exception ex) { job.Error = ex; }
                        job.Done.Set();
                    }
                });
                worker.IsBackground = true;
                worker.SetApartmentState(ApartmentState.STA);
                worker.Start();
                ready.WaitOne();
                if (failed != null) { worker = null; throw failed; }
            }
        }

        /** Run one helper command on the hidden desktop. */
        public static object Call(Dictionary<string, object> r)
        {
            var inner = r.ContainsKey("request") ? r["request"] as Dictionary<string, object> : null;
            if (inner == null) throw new ArgumentException("desktop_call needs request");
            string cmd = Args.Str(inner, "cmd", "");
            if (cmd.StartsWith("desktop_") || cmd.StartsWith("overlay") || cmd.StartsWith("pet_") || cmd.StartsWith("callout") || cmd.StartsWith("pick_") || cmd.StartsWith("nogo_") || cmd.StartsWith("sketch") || cmd.StartsWith("window_card") || cmd.StartsWith("clipboard") || cmd == "paste")
                throw new ArgumentException(cmd + " is not available on the background desktop.");
            Ensure();
            var job = new Job { Request = inner };
            lock (Jobs) { Jobs.Enqueue(job); Monitor.Pulse(Jobs); }
            if (!job.Done.WaitOne(Math.Max(1000, Args.Int(r, "timeoutMs", 30000))))
                throw new TimeoutException("The background desktop did not answer " + cmd + " in time.");
            if (job.Error != null) throw job.Error;
            return job.Result;
        }

        /** Resolve a .lnk to its target, so a Start-menu shortcut can be started here too. */
        static void Resolve(ref string path, ref string args, ref string dir)
        {
            if (!path.EndsWith(".lnk", StringComparison.OrdinalIgnoreCase)) return;
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            dynamic shell = Activator.CreateInstance(shellType);
            try
            {
                dynamic link = shell.CreateShortcut(path);
                string target = link.TargetPath;
                if (string.IsNullOrEmpty(target)) throw new InvalidOperationException("This shortcut has no program to start on the background desktop.");
                string linkArgs = link.Arguments;
                string linkDir = link.WorkingDirectory;
                path = target;
                args = (linkArgs ?? "") + (args.Length > 0 ? " " + args : "");
                if (dir.Length == 0 && !string.IsNullOrEmpty(linkDir)) dir = linkDir;
            }
            finally { Marshal.FinalReleaseComObject(shell); }
        }

        /** Start a program on the hidden desktop; returns its pid and, once it shows one, its main window. */
        public static object Launch(Dictionary<string, object> r)
        {
            Ensure();
            string path = Args.Str(r, "path", "");
            string args = Args.Str(r, "args", "");
            string dir = Args.Str(r, "dir", "");
            if (path.Length == 0) throw new ArgumentException("desktop_launch needs path");
            Resolve(ref path, ref args, ref dir);
            if (!File.Exists(path)) throw new FileNotFoundException("Not a program file: " + path);
            var si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.lpDesktop = "WinSta0\\" + Name;
            si.dwFlags = 1; // STARTF_USESHOWWINDOW
            si.wShowWindow = 1; // SW_SHOWNORMAL
            var cmd = new System.Text.StringBuilder("\"" + path + "\"" + (args.Length > 0 ? " " + args : ""));
            // Windows already there: a Store app started through its alias runs under another pid, so a new window counts too.
            var before = new HashSet<long>();
            var existing = Windows();
            if (existing != null) foreach (var item in existing) { var w = item as Dictionary<string, object>; if (w != null) before.Add(Convert.ToInt64(w["hwnd"])); }
            PROCESS_INFORMATION pi;
            if (!CreateProcess(path, cmd, IntPtr.Zero, IntPtr.Zero, false, CREATE_UNICODE_ENVIRONMENT, IntPtr.Zero, dir.Length > 0 ? dir : Path.GetDirectoryName(path), ref si, out pi))
                throw new InvalidOperationException("Could not start " + Path.GetFileName(path) + " on the background desktop (error " + Marshal.GetLastWin32Error() + ").");
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            var d = new Dictionary<string, object>();
            d["pid"] = pi.dwProcessId;
            int waitMs = Args.Int(r, "waitMs", 8000);
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < waitMs)
            {
                var win = MainWindow(pi.dwProcessId, before);
                if (win != null) { d["window"] = win; break; }
                Thread.Sleep(150);
            }
            return d;
        }

        static List<object> Windows()
        {
            var job = new Dictionary<string, object>();
            job["cmd"] = "windows";
            var call = new Dictionary<string, object>();
            call["request"] = job;
            return Call(call) as List<object>;
        }

        /** The started program's window: one of its pid, else one that is new on this desktop. */
        static Dictionary<string, object> MainWindow(int pid, HashSet<long> before)
        {
            var list = Windows();
            if (list == null) return null;
            Dictionary<string, object> fresh = null;
            foreach (var item in list)
            {
                var w = item as Dictionary<string, object>;
                if (w == null) continue;
                if (Convert.ToInt32(w["pid"]) == pid) return w;
                if (fresh == null && !before.Contains(Convert.ToInt64(w["hwnd"]))) fresh = w;
            }
            return fresh;
        }

        /** Close what the agent started here (WM_CLOSE: the app may still ask to save, which the agent can answer). */
        public static object Close(Dictionary<string, object> r)
        {
            int closed = 0;
            if (desk == IntPtr.Zero) return closed;
            long only = Args.Has(r, "hwnd") ? Convert.ToInt64(r["hwnd"]) : 0;
            var targets = new List<IntPtr>();
            Native.EnumWindowsProc cb = delegate (IntPtr h, IntPtr data)
            {
                if (!Native.IsWindowVisible(h)) return true;
                if (only != 0 ? h.ToInt64() == only : true) targets.Add(h);
                return true;
            };
            EnumDesktopWindows(desk, cb, IntPtr.Zero);
            GC.KeepAlive(cb);
            foreach (var h in targets) if (PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero)) closed++;
            return closed;
        }

        /** Whether a window lives on the hidden desktop. */
        public static bool Holds(IntPtr hwnd)
        {
            if (desk == IntPtr.Zero) return false;
            bool found = false;
            Native.EnumWindowsProc cb = delegate (IntPtr h, IntPtr data) { if (h == hwnd) { found = true; return false; } return true; };
            EnumDesktopWindows(desk, cb, IntPtr.Zero);
            GC.KeepAlive(cb);
            return found;
        }
    }
}
