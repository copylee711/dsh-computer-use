// JSON-RPC stdio entry point, argument helpers, and command dispatch (C# 5).

using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;
using Microsoft.Win32;

namespace DshComputerUse
{
    internal static class Args
    {
        public static bool Has(Dictionary<string, object> d, string k) { object v; return d.TryGetValue(k, out v) && v != null; }
        public static int Int(Dictionary<string, object> d, string k, int def)
        {
            object v; if (!d.TryGetValue(k, out v) || v == null) return def;
            return (int)Math.Round(Convert.ToDouble(v));
        }
        public static double Double(Dictionary<string, object> d, string k, double def)
        {
            object v;
            return d.TryGetValue(k, out v) && v != null ? Convert.ToDouble(v, System.Globalization.CultureInfo.InvariantCulture) : def;
        }
        public static string Str(Dictionary<string, object> d, string k, string def)
        {
            object v; if (!d.TryGetValue(k, out v) || v == null) return def;
            return Convert.ToString(v);
        }
        public static bool Bool(Dictionary<string, object> d, string k, bool def)
        {
            object v; if (!d.TryGetValue(k, out v) || v == null) return def;
            return Convert.ToBoolean(v);
        }
        public static List<string> Strs(Dictionary<string, object> d, string k)
        {
            var list = new List<string>(); object v;
            if (d.TryGetValue(k, out v) && v is IEnumerable && !(v is string))
                foreach (var item in (IEnumerable)v) list.Add(Convert.ToString(item));
            return list;
        }
        public static List<int> Ints(Dictionary<string, object> d, string k)
        {
            var list = new List<int>(); object v;
            if (d.TryGetValue(k, out v) && v is IEnumerable && !(v is string))
                foreach (var item in (IEnumerable)v) list.Add((int)Math.Round(Convert.ToDouble(item)));
            return list;
        }
        public static List<List<int>> IntLists(Dictionary<string, object> d, string k)
        {
            var list = new List<List<int>>(); object v;
            if (d.TryGetValue(k, out v) && v is IEnumerable && !(v is string))
                foreach (var row in (IEnumerable)v)
                {
                    var inner = new List<int>();
                    foreach (var item in (IEnumerable)row) inner.Add((int)Math.Round(Convert.ToDouble(item)));
                    list.Add(inner);
                }
            return list;
        }
    }

    internal static class Program
    {
        static readonly object OutLock = new object();
        static TextWriter Out;
        public const string Version = "1";

        [STAThread]
        static int Main(string[] argv)
        {
            // Started by Chrome / Edge as the extension's native-messaging host (browser-host.exe).
            if (BrowserHost.IsLaunch(argv)) return BrowserHost.Run();
            // Started on demand via UAC ("runas") to operate elevated windows over an authenticated named pipe.
            if (ElevatedHost.IsLaunch(argv)) return ElevatedHost.Run(argv);

            // Must precede every GDI / WinForms call, or the process is stuck in
            // DPI-virtualised coordinates.
            try { if (!Native.SetProcessDpiAwarenessContext(new IntPtr(-4))) Native.SetProcessDPIAware(); }
            catch (Exception) { try { Native.SetProcessDPIAware(); } catch (Exception) { } }

            var utf8 = new UTF8Encoding(false);
            var writer = new StreamWriter(Console.OpenStandardOutput(), utf8);
            writer.AutoFlush = true;
            var input = new StreamReader(Console.OpenStandardInput(), utf8);
            return RunLoop(input, writer, false);
        }

        public static int RunLoop(TextReader input, TextWriter writer, bool elevated)
        {
            Out = writer;
            var parser = new JavaScriptSerializer();
            parser.MaxJsonLength = int.MaxValue;
            if (!elevated)
            {
                Apps.Warm();
                Windows.RecoverCards(false);
                AppDomain.CurrentDomain.ProcessExit += delegate { Overlay.RestoreSystemCursor(false); };
            }

            var hello = new Dictionary<string, object>();
            hello["event"] = "ready"; hello["version"] = Version; hello["pid"] = Process.GetCurrentProcess().Id;
            if (elevated) hello["elevated"] = true;
            Emit(hello);

            string trace = elevated ? null : Environment.GetEnvironmentVariable("DSH_CU_TRACE");
            if (string.IsNullOrEmpty(trace)) trace = null;
            else Overlay.WatchUi(trace);
            StartWatchdog();
            try {
            string line;
            while ((line = input.ReadLine()) != null)
            {
                if (line.Trim().Length == 0) continue;
                object id = null;
                var reply = new Dictionary<string, object>();
                try
                {
                    var req = (Dictionary<string, object>)parser.DeserializeObject(line);
                    if (req.ContainsKey("id")) id = req["id"];
                    reply["id"] = id;
                    long t0 = trace != null ? Environment.TickCount : 0;
                    Commands.Phase = "";
                    runningCmd = Args.Str(req, "cmd", "");
                    runningSince = Environment.TickCount;
                    try { reply["result"] = Commands.Run(req); }
                    finally { runningCmd = null; }
                    reply["ok"] = true;
                    if (trace != null)
                    {
                        long now = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
                        try { File.AppendAllText(trace, now + " C# " + Args.Str(req, "cmd", "") + " " + (Environment.TickCount - t0) + " gc" + GC.CollectionCount(2) + "\n"); } catch (Exception) { }
                    }
                }
                catch (Exception ex)
                {
                    reply["id"] = id;
                    reply["ok"] = false;
                    reply["error"] = ex.Message;
                }
                Emit(reply);
            }
            }
            finally
            {
                if (!elevated)
                {
                    Windows.RecoverCards(true);
                    Overlay.Shutdown();
                    Overlay.RestoreSystemCursor(false);
                }
            }
            return 0;
        }

        static volatile string runningCmd;
        static volatile int runningSince;

        /**
         * Commands run one at a time, so one that hangs stalls every later call.
         * Report a command still running after 3 s once, with the phase it is
         * in, so the plugin can say where it got stuck.
         */
        static void StartWatchdog()
        {
            var t = new Thread(delegate ()
            {
                string reported = null;
                int reportedSince = 0;
                while (true)
                {
                    Thread.Sleep(500);
                    string cmd = runningCmd;
                    int since = runningSince;
                    if (cmd == null || unchecked(Environment.TickCount - since) < 3000) continue;
                    if (reported == cmd && reportedSince == since) continue;
                    reported = cmd; reportedSince = since;
                    var data = new Dictionary<string, object>();
                    data["cmd"] = cmd;
                    data["phase"] = Commands.Phase ?? "";
                    data["ms"] = unchecked(Environment.TickCount - since);
                    EmitDataEvent("slow_command", data);
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        public static void Emit(Dictionary<string, object> msg)
        {
            lock (OutLock)
            {
                var s = new JavaScriptSerializer();
                s.MaxJsonLength = int.MaxValue;
                Out.Write(s.Serialize(msg));
                Out.Write('\n');
                Out.Flush();
            }
        }

        public static void EmitEvent(string name, string reason)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                var e = new Dictionary<string, object>();
                e["event"] = name; e["reason"] = reason;
                try { Emit(e); } catch (Exception) { }
            });
        }

        public static void EmitDataEvent(string name, Dictionary<string, object> data)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                var e = new Dictionary<string, object>();
                e["event"] = name;
                e["data"] = data;
                try { Emit(e); } catch (Exception) { }
            });
        }
    }

    internal static class Commands
    {
        /** What the running command is doing right now, for the slow-command watchdog. */
        public static volatile string Phase = "";

        static Native.POINT PointOrCursor(Dictionary<string, object> r, string kx, string ky)
        {
            if (Args.Has(r, kx)) return new Native.POINT(Args.Int(r, kx, 0), Args.Int(r, ky, 0));
            Native.POINT p;
            Native.GetCursorPos(out p);
            return p;
        }

        static object PetRect()
        {
            Native.RECT r;
            if (Overlay.PetHwnd == IntPtr.Zero || !Native.GetWindowRect(Overlay.PetHwnd, out r)) return null;
            return new int[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top };
        }

        public static object Run(Dictionary<string, object> r)
        {
            string cmd = Args.Str(r, "cmd", "");
            switch (cmd)
            {
                case "ping": { var d = new Dictionary<string, object>(); d["version"] = Program.Version; return d; }
                case "displays": return Screen2.Displays();
                case "screenshot": return Screen2.Capture(r);
                case "settle": return Screen2.Settle(r);
                case "frame_delta": return Screen2.FrameDelta(r);
                case "cursor": { Native.POINT p; Native.GetCursorPos(out p); return Pt(p.X, p.Y); }
                case "move":
                    using (new PassThrough(new Native.POINT(Args.Int(r, "x", 0), Args.Int(r, "y", 0))))
                    {
                        int mx = Args.Int(r, "x", 0), my = Args.Int(r, "y", 0);
                        Overlay.Dodge(mx, my);
                        if (Overlay.ShowClickTarget) Overlay.MarkPointer(mx, my, "DSH", 900);
                        Input.Move(mx, my);
                    }
                    return null;
                case "click":
                    Native.POINT clickPoint;
                    if (Args.Has(r, "x")) clickPoint = new Native.POINT(Args.Int(r, "x", 0), Args.Int(r, "y", 0));
                    else if (!Native.GetCursorPos(out clickPoint)) throw new Exception("Cannot read cursor position");
                    Phase = "uncover";
                    using (CardLayer.UncoverClick(clickPoint))
                    {
                        Phase = "passthrough";
                        using (new PassThrough(clickPoint)) return Input.Click(r);
                    }
                case "button": using (new PassThrough(PointOrCursor(r, "x", "y"))) return Input.Button(r);
                case "drag": using (new PassThrough(PointOrCursor(r, "x1", "y1"), PointOrCursor(r, "x2", "y2"))) return Input.Drag(r);
                case "scroll": using (new PassThrough(PointOrCursor(r, "x", "y"))) return Input.Scroll(r);
                case "keys": return Input.Keys(r);
                case "key_state": return Input.KeyState(r);
                case "type": return Input.Type(Args.Str(r, "text", ""), Args.Int(r, "chunkDelay", 8), Args.Int(r, "charDelay", 0));
                case "clipboard_hold": Clip.Hold(); return null;
                case "clipboard_release": Clip.Release(); return null;
                case "paste": return Input.Paste(Args.Str(r, "text", ""), Args.Bool(r, "restore", true), Args.Int(r, "waitMs", 250));
                case "windows": return Windows.List();
                case "window_recover": Windows.RecoverCards(false); Overlay.RestoreSystemCursor(true); return null;
                case "background": return Windows.Background(Args.Bool(r, "tray", true));
                case "tray_restore": return Tray.Restore(Args.Str(r, "exe", ""));
                case "card_opacity": CardLayer.SetOpacity(Args.Int(r, "opacity", 100)); return null;
                case "foreground": return Windows.Describe(Native.GetForegroundWindow());
                case "window_at": return Windows.At(Args.Int(r, "x", 0), Args.Int(r, "y", 0));
                case "popups": return Uia.PopupRects(r);
                case "window_alive":
                    {
                        // Still there, still the same process's, and on screen (a closed window may linger hidden for a moment).
                        var aliveHwnd = new IntPtr(Convert.ToInt64(r["hwnd"]));
                        uint alivePid;
                        bool alive = Native.IsWindow(aliveHwnd) && Native.IsWindowVisible(aliveHwnd)
                            && Native.GetWindowThreadProcessId(aliveHwnd, out alivePid) != 0
                            && (!Args.Has(r, "pid") || alivePid == Convert.ToUInt32(r["pid"]));
                        return new Dictionary<string, object> { { "alive", alive } };
                    }
                case "focus":
                    var focusHwnd = new IntPtr(Convert.ToInt64(r["hwnd"]));
                    uint focusPid;
                    if (Args.Has(r, "pid") && (Native.GetWindowThreadProcessId(focusHwnd, out focusPid) == 0 || focusPid != Convert.ToUInt32(r["pid"])))
                        throw new Exception("window no longer belongs to the original process");
                    return Windows.Focus(focusHwnd);
                case "window_cmd": return Windows.Command(new IntPtr(Convert.ToInt64(r["hwnd"])), Args.Str(r, "op", ""));
                case "apps": return Apps.Search(Args.Str(r, "query", ""), Args.Int(r, "limit", 8));
                case "launch": return Apps.Launch(r);
                case "open_url": return Apps.OpenUrl(Args.Str(r, "url", ""));
                case "browser_tab": return Uia.BrowserTab(r);
                case "browser_open_tab": return Uia.OpenBrowserTab(r);
                case "act": return Uia.Act(r);
                case "clipboard_get": { var d = new Dictionary<string, object>(); d["text"] = Clip.Get(); return d; }
                case "clipboard_set": if (Args.Bool(r, "agent", false)) Clip.AgentSet(Args.Str(r, "text", "")); else Clip.Set(Args.Str(r, "text", ""), false); return null;
                case "clipboard_restore": { var d = new Dictionary<string, object>(); d["restored"] = Clip.RestoreAgent(); return d; }
                case "ui": return Uia.Elements(r);
                case "ui_find": return Uia.Find(r);
                case "text": return Uia.Text(r);
                case "ocr": return Ocr.Read(r);
                case "marks": return Uia.Marks(r);
                case "password_focus": return Uia.PasswordFocus();
                case "focused_value": return Uia.FocusedValue(Math.Max(64, Math.Min(20000, Args.Int(r, "maxChars", 4000))));
                case "ui_point_click": return Uia.ClickAtPoint(r);
                case "ui_point_probe": return Uia.PointProbe(r);
                case "act_bg": return Background.Act(r);
                case "occluded": return Background.Occluded(new IntPtr(Convert.ToInt64(r["hwnd"])));
                case "desktop_launch": return HiddenDesktop.Launch(r);
                case "desktop_call": return HiddenDesktop.Call(r);
                case "desktop_close": return HiddenDesktop.Close(r);
                case "restore_quiet": return Background.Restore(new IntPtr(Convert.ToInt64(r["hwnd"])));
                case "overlay_show": Overlay.ExcludeFromCapture = Args.Bool(r, "excludeFromCapture", true); Overlay.Show(r); return null;
                case "overlay_pause": Overlay.SetPaused(Args.Bool(r, "paused", false)); return null;
                case "overlay_handoff": Overlay.SetHandoff(Args.Str(r, "text", "")); return null;
                case "callout": Overlay.Callout(Args.Int(r, "x", 0), Args.Int(r, "y", 0), Args.Int(r, "width", 0), Args.Int(r, "height", 0), Args.Str(r, "text", ""), Args.Int(r, "holdMs", 0)); return null;
                case "callout_clear": Overlay.ClearCallout(); return null;
                case "sketch_open": Overlay.OpenSketchFromHost(); return null;
                case "pick_show": Overlay.PickShow(Args.IntLists(r, "rects"), Args.Strs(r, "labels"), Args.Str(r, "text", "")); return null;
                case "pick_clear": Overlay.PickClear(); return null;
                case "nogo_show": Overlay.NoGoShow(Args.IntLists(r, "rects")); return null;
                case "nogo_clear": Overlay.NoGoClear(); return null;
                case "overlay_press": Overlay.PressFromHost(Args.Str(r, "action", "")); return null;
                case "overlay_waiting": Overlay.SetWaiting(Args.Bool(r, "waiting", false), Args.Bool(r, "continued", false)); return null;
                case "overlay_phase": Overlay.SetPhase(Args.Str(r, "phase", ""), Args.Str(r, "detail", "")); return null;
                case "window_card": CardLayer.SetOpacity(Args.Int(r, "opacity", 100)); return Windows.Card(new IntPtr(Convert.ToInt64(r["hwnd"])), Args.Int(r, "x", 0), Args.Int(r, "y", 0), Args.Int(r, "width", 0), Args.Int(r, "height", 0));
                case "window_uncard": return Windows.Uncard(new IntPtr(Convert.ToInt64(r["hwnd"])));
                case "overlay_status": Overlay.Status(Args.Str(r, "status", "")); return null;
                case "pet_update": Overlay.PetUpdate(Args.Str(r, "thinking", ""), Args.Str(r, "reply", ""), Args.Strs(r, "steps"), Args.Int(r, "total", 0)); return null;
                case "pet_debug": Overlay.BarDebug(Args.Bool(r, "menu", false), Args.Str(r, "hover", ""), Args.Bool(r, "expand", false)); return new Dictionary<string, object> { { "pumpFrames", Overlay.pumpFrames }, { "kicks", Overlay.pumpKicks }, { "run", Overlay.PumpRunning }, { "transient", Overlay.Transient }, { "petEx", Overlay.PetHwnd != IntPtr.Zero ? Native.GetWindowLong(Overlay.PetHwnd, -20) : 0 }, { "petRect", PetRect() }, { "healed", PassThrough.Healed }, { "petHwnd", Overlay.PetHwnd.ToInt64() } };
                case "click_fx": Overlay.MarkResult(Args.Int(r, "x", 0), Args.Int(r, "y", 0), Args.Str(r, "button", "left"), Args.Int(r, "count", 1), Args.Str(r, "label", "")); return null;
                case "pet_finish": Overlay.Finish(Args.Int(r, "holdMs", 4000)); return null;
                case "overlay_hide": Overlay.Hide(); return null;
                case "elevate_launch": return ElevatedHost.Launch(r);
                default: throw new Exception("unknown command: " + cmd);
            }
        }

        public static Dictionary<string, object> Pt(int x, int y) { var d = new Dictionary<string, object>(); d["x"] = x; d["y"] = y; return d; }
    }

}
