// dsh-computer-use helper: a long-lived Windows process driven over stdin/stdout
// (one JSON object per line). Compiled on first use with the .NET Framework
// csc.exe that ships with Windows, so the npm package carries no native binary.
//
// Language level: C# 5 (no string interpolation, no ?. operator, no expression
// bodies) because that is what the in-box csc.exe understands.
//
// Request:  {"id": 1, "cmd": "screenshot", ...}
// Response: {"id": 1, "ok": true, "result": {...}} | {"id": 1, "ok": false, "error": "..."}
// Event:    {"event": "stop", "reason": "esc"}   (no id)
//
// All coordinates are physical pixels in virtual-screen space: the process is
// Per-Monitor-V2 DPI aware before any GDI / WinForms code runs.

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
    internal static class Native
    {
        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

        [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; public POINT(int x, int y) { X = x; Y = y; } }
        [StructLayout(LayoutKind.Sequential)] public struct SIZE { public int cx; public int cy; public SIZE(int w, int h) { cx = w; cy = h; } }
        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Explicit)]
        public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT { public uint type; public InputUnion u; }

        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
        [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);

        public delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdc, ref RECT rect, IntPtr data);
        [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct MONITORINFOEX { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice; }
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX info);
        [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hMonitor, int type, out uint dpiX, out uint dpiY);

        [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
        [DllImport("gdi32.dll")] public static extern bool BitBlt(IntPtr dst, int x, int y, int w, int h, IntPtr src, int sx, int sy, uint rop);
        [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
        [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
        [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
        [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr obj);

        public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr data);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc proc, IntPtr data);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder sb, int max);
        [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder sb, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
        [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
        [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
        [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int index);
        [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hwnd, int index, int value);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool SetProp(IntPtr hwnd, string name, IntPtr value);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetProp(IntPtr hwnd, string name);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr RemoveProp(IntPtr hwnd, string name);
        [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint key, out byte alpha, out uint flags);
        [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint key, byte alpha, uint flags);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
        [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hwnd, bool altTab);
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
        [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT r);
        [StructLayout(LayoutKind.Sequential)]
        public struct WINDOWPLACEMENT { public int length; public int flags; public int showCmd; public POINT ptMinPosition; public POINT ptMaxPosition; public RECT rcNormalPosition; }
        [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hwnd, ref WINDOWPLACEMENT wp);
        [DllImport("user32.dll")] public static extern bool SetWindowPlacement(IntPtr hwnd, ref WINDOWPLACEMENT wp);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT value, int size);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);

        [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder sb, ref int size);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandle(string name);

        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        public struct BLENDFUNCTION { public byte BlendOp; public byte BlendFlags; public byte SourceConstantAlpha; public byte AlphaFormat; }
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize, IntPtr hdcSrc, ref POINT pptSrc, int crKey, ref BLENDFUNCTION pblend, int flags);
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, IntPtr pptDst, IntPtr psize, IntPtr hdcSrc, IntPtr pptSrc, int crKey, ref BLENDFUNCTION pblend, int flags);
        [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
        [DllImport("user32.dll")] public static extern bool ReleaseCapture();
        [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
        [StructLayout(LayoutKind.Sequential)]
        public struct GUITHREADINFO { public int cbSize; public int flags; public IntPtr hwndActive; public IntPtr hwndFocus; public IntPtr hwndCapture; public IntPtr hwndMenuOwner; public IntPtr hwndMoveSize; public IntPtr hwndCaret; public RECT rcCaret; }
        [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);

        public delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);
        public delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc fn, IntPtr hMod, uint threadId);
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc fn, IntPtr hMod, uint threadId);
        [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr hook);
        [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr hook, int nCode, IntPtr wParam, IntPtr lParam);
        [StructLayout(LayoutKind.Sequential)]
        public struct KBDLLHOOKSTRUCT { public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)]
        public struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo; }

        public const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
        public const uint KEYEVENTF_EXTENDEDKEY = 0x1, KEYEVENTF_KEYUP = 0x2, KEYEVENTF_UNICODE = 0x4;
        public const uint MOUSEEVENTF_MOVE = 0x1, MOUSEEVENTF_LEFTDOWN = 0x2, MOUSEEVENTF_LEFTUP = 0x4, MOUSEEVENTF_RIGHTDOWN = 0x8, MOUSEEVENTF_RIGHTUP = 0x10,
            MOUSEEVENTF_MIDDLEDOWN = 0x20, MOUSEEVENTF_MIDDLEUP = 0x40, MOUSEEVENTF_WHEEL = 0x800, MOUSEEVENTF_HWHEEL = 0x1000;
        public static readonly IntPtr Marker = new IntPtr(0x44534843); // "DSHC"
    }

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
            // Must precede every GDI / WinForms call, or the process is stuck in
            // DPI-virtualised coordinates.
            try { if (!Native.SetProcessDpiAwarenessContext(new IntPtr(-4))) Native.SetProcessDPIAware(); }
            catch (Exception) { try { Native.SetProcessDPIAware(); } catch (Exception) { } }

            var utf8 = new UTF8Encoding(false);
            var writer = new StreamWriter(Console.OpenStandardOutput(), utf8);
            writer.AutoFlush = true;
            Out = writer;
            var input = new StreamReader(Console.OpenStandardInput(), utf8);
            var parser = new JavaScriptSerializer();
            parser.MaxJsonLength = int.MaxValue;
            Apps.Warm();
            Windows.RecoverCards(false);

            var hello = new Dictionary<string, object>();
            hello["event"] = "ready"; hello["version"] = Version; hello["pid"] = Process.GetCurrentProcess().Id;
            Emit(hello);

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
                    reply["result"] = Commands.Run(req);
                    reply["ok"] = true;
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
            finally { Windows.RecoverCards(true); Overlay.Shutdown(); }
            return 0;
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
        public static object Run(Dictionary<string, object> r)
        {
            string cmd = Args.Str(r, "cmd", "");
            switch (cmd)
            {
                case "ping": { var d = new Dictionary<string, object>(); d["version"] = Program.Version; return d; }
                case "displays": return Screen2.Displays();
                case "screenshot": return Screen2.Capture(r);
                case "settle": return Screen2.Settle(r);
                case "cursor": { Native.POINT p; Native.GetCursorPos(out p); return Pt(p.X, p.Y); }
                case "move":
                    using (new PassThrough())
                    {
                        int mx = Args.Int(r, "x", 0), my = Args.Int(r, "y", 0);
                        Overlay.Dodge(mx, my);
                        Input.Move(mx, my);
                        if (Overlay.ShowClickTarget) Overlay.MarkPointer(mx, my, "DSH", 900);
                    }
                    return null;
                case "click":
                    Native.POINT clickPoint;
                    if (Args.Has(r, "x")) clickPoint = new Native.POINT(Args.Int(r, "x", 0), Args.Int(r, "y", 0));
                    else if (!Native.GetCursorPos(out clickPoint)) throw new Exception("Cannot read cursor position");
                    using (CardLayer.UncoverClick(clickPoint))
                    using (new PassThrough()) return Input.Click(r);
                case "button": using (new PassThrough()) return Input.Button(r);
                case "drag": using (new PassThrough()) return Input.Drag(r);
                case "scroll": using (new PassThrough()) return Input.Scroll(r);
                case "keys": return Input.Keys(r);
                case "key_state": return Input.KeyState(r);
                case "type": return Input.Type(Args.Str(r, "text", ""), Args.Int(r, "chunkDelay", 8), Args.Int(r, "charDelay", 0));
                case "clipboard_hold": Clip.Hold(); return null;
                case "clipboard_release": Clip.Release(); return null;
                case "paste": return Input.Paste(Args.Str(r, "text", ""), Args.Bool(r, "restore", true), Args.Int(r, "waitMs", 250));
                case "windows": return Windows.List();
                case "window_recover": Windows.RecoverCards(false); return null;
                case "background": return Windows.Background(Args.Bool(r, "tray", true));
                case "tray_restore": return Tray.Restore(Args.Str(r, "exe", ""));
                case "card_opacity": CardLayer.SetOpacity(Args.Int(r, "opacity", 100)); return null;
                case "foreground": return Windows.Describe(Native.GetForegroundWindow());
                case "window_at": return Windows.At(Args.Int(r, "x", 0), Args.Int(r, "y", 0));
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
                case "text": return Uia.Text(r);
                case "ocr": return Ocr.Read(r);
                case "marks": return Uia.Marks(r);
                case "password_focus": return Uia.PasswordFocus();
                case "ui_point_click": return Uia.ClickAtPoint(r);
                case "overlay_show": Overlay.ExcludeFromCapture = Args.Bool(r, "excludeFromCapture", true); Overlay.Show(r); return null;
                case "overlay_pause": Overlay.SetPaused(Args.Bool(r, "paused", false)); return null;
                case "window_card": CardLayer.SetOpacity(Args.Int(r, "opacity", 100)); return Windows.Card(new IntPtr(Convert.ToInt64(r["hwnd"])), Args.Int(r, "x", 0), Args.Int(r, "y", 0), Args.Int(r, "width", 0), Args.Int(r, "height", 0));
                case "window_uncard": return Windows.Uncard(new IntPtr(Convert.ToInt64(r["hwnd"])));
                case "overlay_status": Overlay.Status(Args.Str(r, "status", "")); return null;
                case "pet_update": Overlay.PetUpdate(Args.Str(r, "thinking", ""), Args.Strs(r, "steps")); return null;
                case "pet_finish": Overlay.Finish(Args.Int(r, "holdMs", 4000)); return null;
                case "overlay_hide": Overlay.Hide(); return null;
                default: throw new Exception("unknown command: " + cmd);
            }
        }

        public static Dictionary<string, object> Pt(int x, int y) { var d = new Dictionary<string, object>(); d["x"] = x; d["y"] = y; return d; }
    }

    internal static class Screen2
    {
        public static List<object> Displays()
        {
            var list = new List<object>();
            Native.MonitorEnumProc cb = delegate (IntPtr h, IntPtr hdc, ref Native.RECT rc, IntPtr data)
            {
                var info = new Native.MONITORINFOEX();
                info.cbSize = Marshal.SizeOf(typeof(Native.MONITORINFOEX));
                Native.GetMonitorInfo(h, ref info);
                uint dx = 96, dy = 96;
                try { Native.GetDpiForMonitor(h, 0, out dx, out dy); } catch (Exception) { }
                var d = new Dictionary<string, object>();
                d["x"] = info.rcMonitor.Left; d["y"] = info.rcMonitor.Top;
                d["width"] = info.rcMonitor.Right - info.rcMonitor.Left; d["height"] = info.rcMonitor.Bottom - info.rcMonitor.Top;
                d["workX"] = info.rcWork.Left; d["workY"] = info.rcWork.Top;
                d["workWidth"] = info.rcWork.Right - info.rcWork.Left; d["workHeight"] = info.rcWork.Bottom - info.rcWork.Top;
                d["primary"] = (info.dwFlags & 1) != 0;
                d["dpi"] = (int)dx;
                d["name"] = info.szDevice;
                list.Add(d);
                return true;
            };
            Native.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, cb, IntPtr.Zero);
            GC.KeepAlive(cb);
            return list;
        }

        /** Sample every 8th pixel of a screen rectangle (BGR bytes). */
        /** Sample the screen for settle detection; the card area is blanked (no flicker). */
        static byte[] Sample(int x, int y, int w, int h)
        {
            using (var bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    IntPtr dst = g.GetHdc();
                    IntPtr src = Native.GetDC(IntPtr.Zero);
                    try { Native.BitBlt(dst, 0, 0, w, h, src, x, y, 0x00CC0020 | 0x40000000); }
                    finally { Native.ReleaseDC(IntPtr.Zero, src); g.ReleaseHdc(dst); }
                    CardLayer.Blank(g, x, y);
                }
                return SampleBitmap(bmp);
            }
        }

        /** Every 8th pixel of a 24-bit bitmap (BGR bytes). */
        static byte[] SampleBitmap(Bitmap bmp)
        {
            int w = bmp.Width, h = bmp.Height;
            var data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                int sx = (w + 7) / 8, sy = (h + 7) / 8;
                var row = new byte[data.Stride];
                var outp = new byte[sx * sy * 3];
                int k = 0;
                for (int j = 0; j < sy; j++)
                {
                    Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)j * 8 * data.Stride), row, 0, data.Stride);
                    for (int i = 0; i < sx; i++) { int o = i * 8 * 3; outp[k++] = row[o]; outp[k++] = row[o + 1]; outp[k++] = row[o + 2]; }
                }
                return outp;
            }
            finally { bmp.UnlockBits(data); }
        }

        /** What the screen looked like in the last screenshot the model was shown (per slot: full vs zoom). */
        sealed class MarkedFrame
        {
            public string Rect;
            public byte[] Sample;
            public long OutPixels;
            public int Quality;
        }
        static readonly Dictionary<string, MarkedFrame> markedBySlot = new Dictionary<string, MarkedFrame>();

        static string RectKey(int x, int y, int w, int h) { return x + "," + y + "," + w + "," + h; }

        static double Changed(byte[] a, byte[] b)
        {
            int n = a.Length / 3, diff = 0;
            for (int i = 0; i < a.Length; i += 3)
                if (Math.Abs(a[i] - b[i]) + Math.Abs(a[i + 1] - b[i + 1]) + Math.Abs(a[i + 2] - b[i + 2]) > 30) diff++;
            return n == 0 ? 0 : (double)diff / n;
        }

        /**
         * Wait until the screen stops changing: at least minMs, then until two
         * consecutive samples (quietMs apart in total) differ in under 0.2% of
         * the sampled pixels, or maxMs passes (videos, spinners).
         */
        public static Dictionary<string, object> Settle(Dictionary<string, object> r)
        {
            int x = Args.Int(r, "x", 0), y = Args.Int(r, "y", 0), w = Args.Int(r, "width", 0), h = Args.Int(r, "height", 0);
            int minMs = Args.Int(r, "minMs", 300), maxMs = Args.Int(r, "maxMs", 2500), interval = Args.Int(r, "intervalMs", 120), quietMs = Args.Int(r, "quietMs", 240);
            if (w <= 0 || h <= 0) throw new Exception("invalid settle rect");
            var watch = System.Diagnostics.Stopwatch.StartNew();
            byte[] prev = Sample(x, y, w, h);
            long quietSince = -1;
            bool stable = false;
            while (true)
            {
                Thread.Sleep(interval);
                byte[] cur = Sample(x, y, w, h);
                long now = watch.ElapsedMilliseconds;
                if (Changed(prev, cur) < 0.002) { if (quietSince < 0) quietSince = now - interval; }
                else quietSince = -1;
                prev = cur;
                if (now >= minMs && quietSince >= 0 && now - quietSince >= quietMs) { stable = true; break; }
                if (now >= maxMs) break;
            }
            var d = new Dictionary<string, object>();
            d["ms"] = (int)watch.ElapsedMilliseconds;
            d["stable"] = stable;
            return d;
        }

        static ImageCodecInfo jpegCodec;

        public static Bitmap Grab(int x, int y, int w, int h, out string via)
        {
            via = "blt";
            var bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb);
            try
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    IntPtr dst = g.GetHdc();
                    IntPtr src = Native.GetDC(IntPtr.Zero);
                    // The DSH card is for the user only: capture what is under it.
                    // Preferred: the Magnification API renders the screen without
                    // the card (no flicker). Fallback: hide the card for one BitBlt.
                    bool done = false;
                    var area = new Rectangle(x, y, w, h);
                    if (CardLayer.Covers(area))
                    {
                        g.ReleaseHdc(dst);
                        dst = IntPtr.Zero;
                        using (var mag = MagCapture.Capture(area, CardLayer.Hwnd))
                        {
                            if (mag != null) { g.DrawImageUnscaled(mag, 0, 0); done = true; via = "mag"; }
                        }
                        if (!done) dst = g.GetHdc();
                    }
                    if (!done)
                    {
                        using (CardLayer.Hide(area))
                        {
                            try { Native.BitBlt(dst, 0, 0, w, h, src, x, y, 0x00CC0020 | 0x40000000); }
                            finally { g.ReleaseHdc(dst); }
                        }
                    }
                    Native.ReleaseDC(IntPtr.Zero, src);
                }
                return bmp;
            }
            catch
            {
                bmp.Dispose();
                throw;
            }
        }

        public static Dictionary<string, object> Capture(Dictionary<string, object> r)
        {
            int x = Args.Int(r, "x", 0), y = Args.Int(r, "y", 0), w = Args.Int(r, "width", 0), h = Args.Int(r, "height", 0);
            int ow = Args.Int(r, "outWidth", w), oh = Args.Int(r, "outHeight", h);
            int quality = Args.Int(r, "quality", 80);
            if (w <= 0 || h <= 0 || ow <= 0 || oh <= 0) throw new Exception("invalid capture size");
            string via;
            using (var bmp = Grab(x, y, w, h, out via))
            {
                // compare: report "unchanged" instead of an identical image; mark: remember for next time.
                bool compare = Args.Bool(r, "compare", false), mark = Args.Bool(r, "mark", false) || compare;
                if (mark)
                {
                    string slot = Args.Str(r, "slot", "full");
                    if (slot.Length == 0) slot = "full";
                    string key = RectKey(x, y, w, h);
                    byte[] sample = SampleBitmap(bmp);
                    long outPixels = (long)ow * oh;
                    MarkedFrame prev;
                    if (compare && markedBySlot.TryGetValue(slot, out prev) && prev.Rect == key
                        && outPixels <= prev.OutPixels && quality <= prev.Quality
                        && Changed(prev.Sample, sample) < Args.Double(r, "threshold", 0.0005))
                    {
                        var same = new Dictionary<string, object>();
                        same["unchanged"] = true;
                        return same;
                    }
                    var next = new MarkedFrame();
                    next.Rect = key;
                    next.Sample = sample;
                    next.OutPixels = outPixels;
                    next.Quality = quality;
                    markedBySlot[slot] = next;
                }
                Bitmap output = bmp;
                Bitmap scaled = null;
                try
                {
                    if (ow != w || oh != h)
                    {
                        scaled = new Bitmap(ow, oh, PixelFormat.Format24bppRgb);
                        using (var g2 = Graphics.FromImage(scaled))
                        using (var attrs = new ImageAttributes())
                        {
                            attrs.SetWrapMode(WrapMode.TileFlipXY);
                            g2.InterpolationMode = InterpolationMode.HighQualityBicubic;
                            g2.PixelOffsetMode = PixelOffsetMode.HighQuality;
                            g2.CompositingQuality = CompositingQuality.HighQuality;
                            g2.DrawImage(bmp, new Rectangle(0, 0, ow, oh), 0, 0, w, h, GraphicsUnit.Pixel, attrs);
                        }
                        output = scaled;
                    }
                    if (jpegCodec == null)
                        foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") jpegCodec = c;
                    using (var ms = new MemoryStream())
                    using (var ep = new EncoderParameters(1))
                    {
                        ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                        output.Save(ms, jpegCodec, ep);
                        var d = new Dictionary<string, object>();
                        d["data"] = Convert.ToBase64String(ms.ToArray());
                        d["via"] = via == "blt" && MagCapture.Why.Length > 0 ? "blt (" + MagCapture.Why + ")" : via;
                        d["width"] = ow; d["height"] = oh;
                        return d;
                    }
                }
                finally { if (scaled != null) scaled.Dispose(); }
            }
        }
    }

    /**
     * Built-in Windows 10/11 OCR via WinRT reflection (Windows.Media.Ocr).
     * Zero extra compile references or native DLLs: falls back cleanly if the
     * host OS has no WinRT OCR language pack installed.
     */
    internal static class Ocr
    {
        static Type tEngine, tDecoder, tStream, tWriter, tAsyncInfo;
        static object cachedEngine;
        static string cachedLanguage = "";
        static int cachedMaxDim = 2600;
        static bool initTried;

        static void EnsureTypes()
        {
            if (initTried) return;
            initTried = true;
            tEngine = Type.GetType("Windows.Media.Ocr.OcrEngine, Windows.Media, ContentType=WindowsRuntime", false);
            tDecoder = Type.GetType("Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType=WindowsRuntime", false);
            tStream = Type.GetType("Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage, ContentType=WindowsRuntime", false);
            tWriter = Type.GetType("Windows.Storage.Streams.DataWriter, Windows.Storage, ContentType=WindowsRuntime", false);
            tAsyncInfo = Type.GetType("Windows.Foundation.IAsyncInfo, Windows.Foundation, ContentType=WindowsRuntime", false);
            if (tEngine == null || tDecoder == null || tStream == null || tWriter == null || tAsyncInfo == null) return;
            try
            {
                var create = tEngine.GetMethod("TryCreateFromUserProfileLanguages", BindingFlags.Public | BindingFlags.Static);
                if (create != null) cachedEngine = create.Invoke(null, null);
                if (cachedEngine != null)
                {
                    object lang = GetProp(cachedEngine, "RecognizerLanguage");
                    if (lang != null) cachedLanguage = Convert.ToString(GetProp(lang, "LanguageTag")) ?? "";
                    var maxProp = tEngine.GetProperty("MaxImageDimension", BindingFlags.Public | BindingFlags.Static);
                    if (maxProp != null)
                    {
                        int dim = Convert.ToInt32(maxProp.GetValue(null, null));
                        if (dim >= 512) cachedMaxDim = dim;
                    }
                }
            }
            catch (Exception) { cachedEngine = null; }
        }

        static MethodInfo FindMethod(Type t, string name, int argCount)
        {
            if (t == null) return null;
            foreach (var m in t.GetMethods(BindingFlags.Public | BindingFlags.Instance))
                if (m.Name == name && m.GetParameters().Length == argCount) return m;
            foreach (var iface in t.GetInterfaces())
                foreach (var m in iface.GetMethods(BindingFlags.Public | BindingFlags.Instance))
                    if (m.Name == name && m.GetParameters().Length == argCount) return m;
            return null;
        }

        static object Invoke(object target, string name, params object[] args)
        {
            var m = FindMethod(target.GetType(), name, args == null ? 0 : args.Length);
            if (m == null) throw new Exception("WinRT method not found: " + name);
            return m.Invoke(target, args);
        }

        static object InvokeAsync(object target, string name, int timeoutMs, params object[] args)
        {
            var m = FindMethod(target.GetType(), name, args == null ? 0 : args.Length);
            if (m == null) throw new Exception("WinRT method not found: " + name);
            object op = m.Invoke(target, args);
            return AwaitWinRt(op, m.ReturnType, timeoutMs);
        }

        static object GetProp(object target, string name)
        {
            var t = target.GetType();
            var p = t.GetProperty(name, BindingFlags.Public | BindingFlags.Instance);
            if (p != null) return p.GetValue(target, null);
            foreach (var iface in t.GetInterfaces())
            {
                p = iface.GetProperty(name, BindingFlags.Public | BindingFlags.Instance);
                if (p != null) return p.GetValue(target, null);
            }
            return null;
        }

        static object AwaitWinRt(object asyncOp, Type asyncType, int timeoutMs)
        {
            if (asyncOp == null) return null;
            var statusProp = tAsyncInfo.GetProperty("Status");
            var errProp = tAsyncInfo.GetProperty("ErrorCode");
            var watch = Stopwatch.StartNew();
            while (true)
            {
                int status = Convert.ToInt32(statusProp.GetValue(asyncOp, null));
                if (status == 1) // Completed
                {
                    var getResults = FindMethod(asyncType, "GetResults", 0) ?? FindMethod(asyncOp.GetType(), "GetResults", 0);
                    return getResults != null ? getResults.Invoke(asyncOp, null) : null;
                }
                if (status == 2) throw new Exception("Windows OCR operation was cancelled");
                if (status == 3)
                {
                    object err = errProp != null ? errProp.GetValue(asyncOp, null) : null;
                    throw new Exception("Windows OCR failed: " + (err != null ? err.ToString() : "unknown error"));
                }
                if (watch.ElapsedMilliseconds >= timeoutMs)
                {
                    try { var cancel = tAsyncInfo.GetMethod("Cancel"); if (cancel != null) cancel.Invoke(asyncOp, null); } catch (Exception) { }
                    throw new Exception("Windows OCR timed out");
                }
                Thread.Sleep(5);
            }
        }

        static bool IsCjk(char c)
        {
            return (c >= '\u4E00' && c <= '\u9FFF') || (c >= '\u3400' && c <= '\u4DBF')
                || (c >= '\u3000' && c <= '\u303F') || (c >= '\uFF00' && c <= '\uFFEF');
        }

        /** Collapse spaces Windows.Media.Ocr inserts between adjacent CJK characters. */
        static string CleanLineText(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var sb = new StringBuilder(s.Length);
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c == ' ' && sb.Length > 0 && i + 1 < s.Length && IsCjk(sb[sb.Length - 1]) && IsCjk(s[i + 1]))
                    continue;
                sb.Append(c);
            }
            return sb.ToString();
        }

        static void TryDispose(object obj)
        {
            var d = obj as IDisposable;
            if (d != null) { try { d.Dispose(); } catch (Exception) { } }
        }

        public static Dictionary<string, object> Read(Dictionary<string, object> r)
        {
            EnsureTypes();
            if (cachedEngine == null)
                throw new Exception("Windows OCR is not available on this system (no OCR language pack found).");

            int x, y, w, h;
            var meta = new Dictionary<string, object>();
            if (Args.Has(r, "width") && Args.Has(r, "height"))
            {
                x = Args.Int(r, "x", 0);
                y = Args.Int(r, "y", 0);
                w = Args.Int(r, "width", 0);
                h = Args.Int(r, "height", 0);
            }
            else
            {
                IntPtr hwnd = Args.Has(r, "hwnd") ? new IntPtr(Convert.ToInt64(r["hwnd"])) : Native.GetForegroundWindow();
                var desc = Windows.Describe(hwnd);
                if (desc.Count == 0) throw new Exception("No target window found for OCR.");
                foreach (var kv in desc) meta[kv.Key] = kv.Value;
                var vs = SystemInformation.VirtualScreen;
                int rx = Convert.ToInt32(desc["x"]), ry = Convert.ToInt32(desc["y"]);
                int rw = Convert.ToInt32(desc["width"]), rh = Convert.ToInt32(desc["height"]);
                int left = Math.Max(vs.Left, rx);
                int top = Math.Max(vs.Top, ry);
                int right = Math.Min(vs.Right, rx + rw);
                int bottom = Math.Min(vs.Bottom, ry + rh);
                x = left; y = top; w = right - left; h = bottom - top;
            }
            if (w <= 2 || h <= 2) throw new Exception("Target area is too small for OCR.");

            string via;
            using (var rawBmp = Screen2.Grab(x, y, w, h, out via))
            {
                double scale = 1.0;
                int maxSide = Math.Max(w, h);
                if (maxSide > cachedMaxDim) scale = (double)cachedMaxDim / maxSide;
                Bitmap work = rawBmp;
                Bitmap resized = null;
                byte[] pngBytes;
                try
                {
                    if (scale < 1.0)
                    {
                        int nw = Math.Max(1, (int)Math.Round(w * scale));
                        int nh = Math.Max(1, (int)Math.Round(h * scale));
                        resized = new Bitmap(nw, nh, PixelFormat.Format24bppRgb);
                        using (var g = Graphics.FromImage(resized))
                        {
                            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                            g.DrawImage(rawBmp, 0, 0, nw, nh);
                        }
                        work = resized;
                    }
                    using (var ms = new MemoryStream())
                    {
                        work.Save(ms, ImageFormat.Png);
                        pngBytes = ms.ToArray();
                    }
                }
                finally { if (resized != null) resized.Dispose(); }

                object ras = null, writer = null, softwareBitmap = null;
                try
                {
                    ras = Activator.CreateInstance(tStream);
                    writer = Activator.CreateInstance(tWriter, new object[] { ras });
                    Invoke(writer, "WriteBytes", new object[] { pngBytes });
                    InvokeAsync(writer, "StoreAsync", 8000);
                    InvokeAsync(writer, "FlushAsync", 8000);
                    Invoke(writer, "DetachStream");
                    TryDispose(writer); writer = null;
                    Invoke(ras, "Seek", new object[] { (ulong)0 });

                    MethodInfo createDecoder = null;
                    foreach (var m in tDecoder.GetMethods(BindingFlags.Public | BindingFlags.Static))
                        if (m.Name == "CreateAsync" && m.GetParameters().Length == 1) { createDecoder = m; break; }
                    if (createDecoder == null) throw new Exception("BitmapDecoder.CreateAsync not found");
                    object decoder = AwaitWinRt(createDecoder.Invoke(null, new object[] { ras }), createDecoder.ReturnType, 8000);
                    if (decoder == null) throw new Exception("BitmapDecoder returned null");
                    softwareBitmap = InvokeAsync(decoder, "GetSoftwareBitmapAsync", 8000);
                    if (softwareBitmap == null) throw new Exception("GetSoftwareBitmapAsync returned null");
                    object ocrResult = InvokeAsync(cachedEngine, "RecognizeAsync", 10000, new object[] { softwareBitmap });
                    if (ocrResult == null) throw new Exception("OcrEngine.RecognizeAsync returned null");

                    var linesOut = new List<object>();
                    var allLines = new List<string>();
                    double invScale = 1.0 / scale;
                    var rawLines = GetProp(ocrResult, "Lines") as IEnumerable;
                    if (rawLines != null)
                    {
                        foreach (var line in rawLines)
                        {
                            string lineText = CleanLineText(Convert.ToString(GetProp(line, "Text")) ?? "");
                            if (lineText.Trim().Length == 0) continue;
                            var wordsOut = new List<object>();
                            double minX = double.MaxValue, minY = double.MaxValue, maxX = double.MinValue, maxY = double.MinValue;
                            var rawWords = GetProp(line, "Words") as IEnumerable;
                            if (rawWords != null)
                            {
                                foreach (var word in rawWords)
                                {
                                    string wt = Convert.ToString(GetProp(word, "Text")) ?? "";
                                    object rect = GetProp(word, "BoundingRect");
                                    if (rect == null) continue;
                                    double wx = Convert.ToDouble(GetProp(rect, "X")) * invScale;
                                    double wy = Convert.ToDouble(GetProp(rect, "Y")) * invScale;
                                    double ww = Convert.ToDouble(GetProp(rect, "Width")) * invScale;
                                    double wh = Convert.ToDouble(GetProp(rect, "Height")) * invScale;
                                    if (wx < minX) minX = wx;
                                    if (wy < minY) minY = wy;
                                    if (wx + ww > maxX) maxX = wx + ww;
                                    if (wy + wh > maxY) maxY = wy + wh;
                                    var wd = new Dictionary<string, object>();
                                    wd["text"] = wt;
                                    wd["x"] = x + (int)Math.Round(wx);
                                    wd["y"] = y + (int)Math.Round(wy);
                                    wd["width"] = Math.Max(1, (int)Math.Round(ww));
                                    wd["height"] = Math.Max(1, (int)Math.Round(wh));
                                    wordsOut.Add(wd);
                                }
                            }
                            if (minX == double.MaxValue) continue;
                            var ld = new Dictionary<string, object>();
                            ld["text"] = lineText;
                            ld["x"] = x + (int)Math.Round(minX);
                            ld["y"] = y + (int)Math.Round(minY);
                            ld["width"] = Math.Max(1, (int)Math.Round(maxX - minX));
                            ld["height"] = Math.Max(1, (int)Math.Round(maxY - minY));
                            ld["words"] = wordsOut;
                            linesOut.Add(ld);
                            allLines.Add(lineText);
                        }
                    }

                    meta["language"] = cachedLanguage;
                    meta["x"] = x;
                    meta["y"] = y;
                    meta["width"] = w;
                    meta["height"] = h;
                    meta["text"] = string.Join("\n", allLines.ToArray());
                    meta["lines"] = linesOut;
                    return meta;
                }
                finally
                {
                    TryDispose(softwareBitmap);
                    TryDispose(writer);
                    TryDispose(ras);
                }
            }
        }
    }

    internal static class Input
    {
        static readonly int InputSize = Marshal.SizeOf(typeof(Native.INPUT));
        static readonly HashSet<int> Extended = new HashSet<int> { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2C, 0x2D, 0x2E, 0x5B, 0x5C, 0x5D, 0x6F, 0x90, 0xA3, 0xA5 };

        static Native.INPUT Mouse(uint flags, uint data)
        {
            var i = new Native.INPUT(); i.type = Native.INPUT_MOUSE;
            i.u.mi.dwFlags = flags; i.u.mi.mouseData = data; i.u.mi.dwExtraInfo = Native.Marker;
            return i;
        }

        static Native.INPUT Key(int vk, bool up)
        {
            var i = new Native.INPUT(); i.type = Native.INPUT_KEYBOARD;
            i.u.ki.wVk = (ushort)vk;
            i.u.ki.wScan = (ushort)Native.MapVirtualKey((uint)vk, 0);
            i.u.ki.dwFlags = (up ? Native.KEYEVENTF_KEYUP : 0) | (Extended.Contains(vk) ? Native.KEYEVENTF_EXTENDEDKEY : 0);
            i.u.ki.dwExtraInfo = Native.Marker;
            return i;
        }

        static Native.INPUT Unicode(char c, bool up)
        {
            var i = new Native.INPUT(); i.type = Native.INPUT_KEYBOARD;
            i.u.ki.wVk = 0; i.u.ki.wScan = c;
            i.u.ki.dwFlags = Native.KEYEVENTF_UNICODE | (up ? Native.KEYEVENTF_KEYUP : 0);
            i.u.ki.dwExtraInfo = Native.Marker;
            return i;
        }

        static void Send(List<Native.INPUT> inputs)
        {
            if (inputs.Count == 0) return;
            WaitForInstructionBox();
            uint sent = Native.SendInput((uint)inputs.Count, inputs.ToArray(), InputSize);
            if (sent != inputs.Count)
                throw new Exception("SendInput was blocked (error " + Marshal.GetLastWin32Error() + "). The target may be running elevated (as administrator) or the secure desktop (UAC / lock screen) is active.");
        }

        /**
         * The user opened the progress card's instruction box mid-action (say,
         * halfway through typing): hold the rest until it closes and focus is
         * back, so no keystroke lands in the box.
         */
        static void WaitForInstructionBox()
        {
            if (Overlay.InputHwnd == IntPtr.Zero) return;
            var until = DateTime.UtcNow.AddSeconds(90);
            while (Overlay.InputHwnd != IntPtr.Zero)
            {
                if (DateTime.UtcNow > until) throw new Exception("Stopped: the user is typing an instruction to you in the progress card.");
                Thread.Sleep(100);
            }
            // The box hands the focus back to the window it took it from: wait until that happened.
            IntPtr target = Overlay.InputReturnsTo;
            var back = DateTime.UtcNow.AddSeconds(4);
            while (target != IntPtr.Zero && Native.IsWindow(target) && Native.GetForegroundWindow() != target && DateTime.UtcNow < back) Thread.Sleep(50);
            Thread.Sleep(150);
        }

        public static void Move(int x, int y)
        {
            Native.SetCursorPos(x, y);
            // A zero relative move lets apps that only watch WM_MOUSEMOVE notice the cursor.
            Send(new List<Native.INPUT> { Mouse(Native.MOUSEEVENTF_MOVE, 0) });
        }

        static void Flags(string button, out uint down, out uint up)
        {
            switch (button)
            {
                case "right": down = Native.MOUSEEVENTF_RIGHTDOWN; up = Native.MOUSEEVENTF_RIGHTUP; break;
                case "middle": down = Native.MOUSEEVENTF_MIDDLEDOWN; up = Native.MOUSEEVENTF_MIDDLEUP; break;
                default: down = Native.MOUSEEVENTF_LEFTDOWN; up = Native.MOUSEEVENTF_LEFTUP; break;
            }
        }

        static void Modifiers(List<int> vks, bool up)
        {
            var list = new List<Native.INPUT>();
            if (up) for (int i = vks.Count - 1; i >= 0; i--) list.Add(Key(vks[i], true));
            else foreach (var vk in vks) list.Add(Key(vk, false));
            Send(list);
        }

        sealed class ClickRecord
        {
            public int X;
            public int Y;
            public DateTime At;
        }
        static readonly List<ClickRecord> ClickHistory = new List<ClickRecord>();
        static readonly object ClickLock = new object();

        static int NoteClick(int x, int y)
        {
            var now = DateTime.UtcNow;
            var cutoff = now.AddMinutes(-2);
            lock (ClickLock)
            {
                int removeCount = 0;
                while (removeCount < ClickHistory.Count && ClickHistory[removeCount].At < cutoff) removeCount++;
                if (removeCount > 0) ClickHistory.RemoveRange(0, removeCount);
                var rec = new ClickRecord();
                rec.X = x;
                rec.Y = y;
                rec.At = now;
                ClickHistory.Add(rec);
                int hits = 0;
                for (int i = 0; i < ClickHistory.Count; i++)
                {
                    var item = ClickHistory[i];
                    if (Math.Abs(item.X - x) <= 24 && Math.Abs(item.Y - y) <= 24) hits++;
                }
                return hits;
            }
        }

        public static object Click(Dictionary<string, object> r)
        {
            int x, y;
            Native.POINT savedCursor;
            bool hadSavedCursor = Native.GetCursorPos(out savedCursor);
            bool restorePointer = Args.Bool(r, "restorePointer", false);
            bool moved = Args.Has(r, "x");
            if (moved)
            {
                x = Args.Int(r, "x", 0);
                y = Args.Int(r, "y", 0);
            }
            else
            {
                if (!hadSavedCursor) { x = 0; y = 0; }
                else { x = savedCursor.X; y = savedCursor.Y; }
            }
            string button = Args.Str(r, "button", "left");
            if (button != "right" && button != "middle") button = "left";
            uint down, up; Flags(button, out down, out up);
            int count = Math.Max(1, Math.Min(3, Args.Int(r, "count", 1)));
            var mods = Args.Ints(r, "modifiers");
            string coordLabel = Args.Has(r, "labelX") && Args.Has(r, "labelY")
                ? Args.Int(r, "labelX", x) + ", " + Args.Int(r, "labelY", y)
                : x + ", " + y;
            bool showTarget = Overlay.ShowClickTarget;
            if (showTarget)
            {
                string preVerb = count >= 3 ? "三击" : count == 2 ? "双击" : button == "right" ? "右键" : button == "middle" ? "中键" : "点击";
                Overlay.GlideMark(x, y, preVerb + " " + coordLabel, Color.FromArgb(217, 119, 87), 2000, false, false);
            }
            if (moved)
            {
                Overlay.Dodge(x, y);
                Move(x, y);
            }
            if (showTarget)
            {
                Thread.Sleep(70);
            }
            else if (moved)
            {
                Thread.Sleep(30);
            }
            Modifiers(mods, false);
            try
            {
                for (int i = 0; i < count; i++)
                {
                    Send(new List<Native.INPUT> { Mouse(down, 0) });
                    Thread.Sleep(20);
                    Send(new List<Native.INPUT> { Mouse(up, 0) });
                    if (i < count - 1) Thread.Sleep(40);
                }
            }
            finally
            {
                Modifiers(mods, true);
                if (restorePointer && moved && hadSavedCursor)
                {
                    try { Native.SetCursorPos(savedCursor.X, savedCursor.Y); } catch (Exception) { }
                }
            }
            if (showTarget)
            {
                Overlay.MarkResult(x, y, button, count, coordLabel);
            }
            int repeat = NoteClick(x, y);
            var result = new Dictionary<string, object>();
            result["x"] = x;
            result["y"] = y;
            result["button"] = button;
            result["count"] = count;
            result["repeat"] = repeat;
            result["restoredPointer"] = restorePointer && moved && hadSavedCursor;
            return result;
        }

        public static object Button(Dictionary<string, object> r)
        {
            if (Args.Has(r, "x")) { int x = Args.Int(r, "x", 0), y = Args.Int(r, "y", 0); Overlay.Dodge(x, y); Move(x, y); Thread.Sleep(20); }
            uint down, up; Flags(Args.Str(r, "button", "left"), out down, out up);
            Send(new List<Native.INPUT> { Mouse(Args.Bool(r, "up", false) ? up : down, 0) });
            return null;
        }

        public static object Drag(Dictionary<string, object> r)
        {
            int x1 = Args.Int(r, "x1", 0), y1 = Args.Int(r, "y1", 0), x2 = Args.Int(r, "x2", 0), y2 = Args.Int(r, "y2", 0);
            uint down, up; Flags(Args.Str(r, "button", "left"), out down, out up);
            Overlay.Dodge(x1, y1); Overlay.Dodge(x2, y2);
            Move(x1, y1);
            if (Overlay.ShowClickTarget) Overlay.MarkPointer(x1, y1, "拖动", 1200);
            Thread.Sleep(40);
            Send(new List<Native.INPUT> { Mouse(down, 0) });
            try
            {
                Thread.Sleep(60);
                int steps = Math.Max(8, Math.Min(40, (int)(Math.Sqrt((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1)) / 20)));
                for (int i = 1; i <= steps; i++)
                {
                    Move(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps);
                    Thread.Sleep(12);
                }
                Thread.Sleep(60);
            }
            finally { Send(new List<Native.INPUT> { Mouse(up, 0) }); }
            if (Overlay.ShowClickTarget) Overlay.MarkPointer(x2, y2, "已拖动", 1200);
            return null;
        }

        public static object Scroll(Dictionary<string, object> r)
        {
            int sx = 0, sy = 0;
            bool hasPos = Args.Has(r, "x");
            if (hasPos) { sx = Args.Int(r, "x", 0); sy = Args.Int(r, "y", 0); Overlay.Dodge(sx, sy); Move(sx, sy); Thread.Sleep(30); }
            else { Native.POINT p; if (Native.GetCursorPos(out p)) { sx = p.X; sy = p.Y; } }
            if (Overlay.ShowClickTarget) Overlay.MarkPointer(sx, sy, "滚动", 900);
            int dx = Args.Int(r, "dx", 0), dy = Args.Int(r, "dy", 0);
            var mods = Args.Ints(r, "modifiers");
            Modifiers(mods, false);
            try
            {
                // One notch per event, spaced out, so smooth-scrolling apps keep up.
                for (int i = 0; i < Math.Abs(dy); i++) { Send(new List<Native.INPUT> { Mouse(Native.MOUSEEVENTF_WHEEL, (uint)(dy > 0 ? -120 : 120)) }); Thread.Sleep(15); }
                for (int i = 0; i < Math.Abs(dx); i++) { Send(new List<Native.INPUT> { Mouse(Native.MOUSEEVENTF_HWHEEL, (uint)(dx > 0 ? 120 : -120)) }); Thread.Sleep(15); }
            }
            finally { Modifiers(mods, true); }
            return null;
        }

        // combos: [[vk, vk, ...], ...] — each combo presses in order and releases in reverse.
        public static object Keys(Dictionary<string, object> r)
        {
            var combos = Args.IntLists(r, "combos");
            int hold = Args.Int(r, "holdMs", 0);
            foreach (var combo in combos)
            {
                var downs = new List<Native.INPUT>();
                foreach (var vk in combo) downs.Add(Key(vk, false));
                Send(downs);
                Thread.Sleep(hold > 0 ? hold : 25);
                var ups = new List<Native.INPUT>();
                for (int i = combo.Count - 1; i >= 0; i--) ups.Add(Key(combo[i], true));
                Send(ups);
                Thread.Sleep(30);
            }
            return null;
        }

        public static object KeyState(Dictionary<string, object> r)
        {
            var vks = Args.Ints(r, "vks");
            Modifiers(vks, Args.Bool(r, "up", false));
            return null;
        }

        /** charDelay > 0: one character at a time, like a person typing; otherwise fast batches. */
        public static object Type(string text, int chunkDelay, int charDelay)
        {
            var batch = new List<Native.INPUT>();
            int pause = charDelay > 0 ? charDelay : chunkDelay;
            Action flush = delegate { if (batch.Count == 0) return; Send(batch); batch.Clear(); if (pause > 0) Thread.Sleep(pause); };
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (c == '\r') { if (i + 1 < text.Length && text[i + 1] == '\n') continue; c = '\n'; }
                if (c == '\n') { flush(); batch.Add(Key(0x0D, false)); batch.Add(Key(0x0D, true)); flush(); continue; }
                if (c == '\t') { batch.Add(Key(0x09, false)); batch.Add(Key(0x09, true)); continue; }
                batch.Add(Unicode(c, false)); batch.Add(Unicode(c, true));
                if (char.IsHighSurrogate(c)) continue;
                if (charDelay > 0 || batch.Count >= 40) flush();
            }
            flush();
            return null;
        }

        public static object Paste(string text, bool restore, int waitMs)
        {
            // Keep every format the user had (images, files, rich text), not just text.
            DataObject previous = null;
            if (restore) { try { previous = Clip.Snapshot(); } catch (Exception) { } }
            Clip.Set(text, true);
            Thread.Sleep(40);
            Send(new List<Native.INPUT> { Key(0x11, false), Key(0x56, false) });
            Thread.Sleep(30);
            Send(new List<Native.INPUT> { Key(0x56, true), Key(0x11, true) });
            Thread.Sleep(Math.Max(60, waitMs)); // the app reads the clipboard asynchronously
            if (restore) { try { Clip.Put(previous); } catch (Exception) { } }
            return null;
        }
    }

    internal static class Clip
    {
        public static string Get()
        {
            for (int i = 0; i < 5; i++)
            {
                try { return Clipboard.ContainsText() ? Clipboard.GetText() : ""; }
                catch (ExternalException) { Thread.Sleep(50); }
            }
            throw new Exception("clipboard is busy");
        }

        /** The user's clipboard before the agent first wrote to it, restored when control ends. */
        static DataObject saved;
        static bool hasSaved;
        /** What the agent last put there, to tell whether the user copied something since. */
        static string agentText;

        static string Normalize(string text)
        {
            return string.IsNullOrEmpty(text) ? "" : text.Replace("\r\n", "\n").Replace("\r", "\n").Replace("\n", "\r\n");
        }

        /** Mark data as transient: clipboard history (Win+V), cloud clipboard and clipboard managers skip it. */
        static void MarkPrivate(DataObject d)
        {
            d.SetData("ExcludeClipboardContentFromMonitorProcessing", false, new MemoryStream(new byte[] { 1, 0, 0, 0 }));
            d.SetData("CanIncludeInClipboardHistory", false, new MemoryStream(BitConverter.GetBytes(0)));
            d.SetData("CanUploadToCloudClipboard", false, new MemoryStream(BitConverter.GetBytes(0)));
        }

        /** Copy every format currently on the clipboard (null when empty). */
        public static DataObject Snapshot()
        {
            for (int i = 0; i < 5; i++)
            {
                try
                {
                    var src = Clipboard.GetDataObject();
                    if (src == null) return null;
                    var formats = src.GetFormats(false);
                    if (formats.Length == 0) return null;
                    var dst = new DataObject();
                    foreach (var f in formats)
                    {
                        if (f == "CanIncludeInClipboardHistory" || f == "CanUploadToCloudClipboard" || f == "ExcludeClipboardContentFromMonitorProcessing") continue;
                        try { var v = src.GetData(f, false); if (v != null) dst.SetData(f, false, v); } catch (Exception) { }
                    }
                    return dst;
                }
                catch (ExternalException) { Thread.Sleep(50); }
            }
            throw new Exception("clipboard is busy");
        }

        /** Put a snapshot back without adding a history entry (null clears). */
        public static void Put(DataObject data)
        {
            for (int i = 0; i < 5; i++)
            {
                try
                {
                    if (data == null) Clipboard.Clear();
                    else { MarkPrivate(data); Clipboard.SetDataObject(data, true); }
                    return;
                }
                catch (ExternalException) { Thread.Sleep(50); }
            }
            throw new Exception("clipboard is busy");
        }

        /** The user's clipboard, kept aside while a streamed paste runs. */
        static DataObject held;
        static bool holding;

        public static void Hold()
        {
            if (holding) return;
            held = Snapshot();
            holding = true;
        }

        public static void Release()
        {
            if (!holding) return;
            var data = held;
            held = null; holding = false;
            Put(data);
        }

        public static void Set(string text, bool isPrivate)
        {
            text = Normalize(text);
            for (int i = 0; i < 5; i++)
            {
                try
                {
                    if (text.Length == 0) Clipboard.Clear();
                    else
                    {
                        var d = new DataObject();
                        d.SetData(DataFormats.UnicodeText, false, text);
                        if (isPrivate) MarkPrivate(d);
                        Clipboard.SetDataObject(d, true);
                    }
                    return;
                }
                catch (ExternalException) { Thread.Sleep(50); }
            }
            throw new Exception("clipboard is busy");
        }

        /** The agent writes the clipboard: remember the user's content first (once per control session). */
        public static void AgentSet(string text)
        {
            if (!hasSaved) { saved = Snapshot(); hasSaved = true; }
            Set(text, true);
            agentText = Normalize(text);
        }

        /** Control ended: put the user's clipboard back, unless they copied something since the agent's last write. */
        public static bool RestoreAgent()
        {
            if (!hasSaved) return false;
            bool ours = false;
            try { ours = Get() == agentText; } catch (Exception) { }
            var data = saved;
            saved = null; hasSaved = false; agentText = null;
            if (!ours) return false;
            Put(data);
            return true;
        }
    }

    /**
     * The DeepSeek Harness card floats on top for the user only. To the agent
     * it is transparent: while a screenshot is taken the card is made fully
     * transparent for a few milliseconds (another process's window cannot be
     * excluded from capture), and its pointer input passes through.
     */
    internal static class CardLayer
    {
        public static IntPtr Hwnd = IntPtr.Zero;
        static int originalEx;
        /** Resting alpha of the card (see-through); it turns opaque while the pointer rests on it. */
        static byte alpha = 255;
        static bool hot;
        static int hiding;
        static DateTime enteredAt = DateTime.MaxValue;
        static System.Threading.Timer hover;
        static readonly object Gate = new object();

        public static void SetOpacity(int percent)
        {
            lock (Gate)
            {
                alpha = (byte)Math.Max(64, Math.Min(255, (int)Math.Round(Math.Max(25, Math.Min(100, percent)) * 2.55)));
                if (alpha < 255 && hover == null) hover = new System.Threading.Timer(delegate { Track(); }, null, 150, 150);
                Apply();
            }
        }

        static byte Current() { return hot ? (byte)255 : alpha; }

        static void Apply()
        {
            if (hiding == 0 && Hwnd != IntPtr.Zero && Native.IsWindow(Hwnd)) Native.SetLayeredWindowAttributes(Hwnd, 0, Current(), 2);
        }

        /** Opaque once the pointer has rested on the card for a moment (the user wants to read or click it). */
        static void Track()
        {
            lock (Gate)
            {
                bool inside = false;
                if (Live() && alpha < 255)
                {
                    Native.POINT p; Native.GetCursorPos(out p);
                    inside = Frame(Hwnd).Contains(p.X, p.Y);
                }
                if (!inside) { enteredAt = DateTime.MaxValue; if (hot) { hot = false; Apply(); } return; }
                if (enteredAt == DateTime.MaxValue) enteredAt = DateTime.UtcNow;
                if (!hot && (DateTime.UtcNow - enteredAt).TotalMilliseconds >= 300) { hot = true; Apply(); }
            }
        }

        static bool Live()
        {
            return Hwnd != IntPtr.Zero && Native.IsWindow(Hwnd) && Native.IsWindowVisible(Hwnd) && !Native.IsIconic(Hwnd);
        }

        public static uint Pid()
        {
            if (!Live()) return 0;
            uint pid; Native.GetWindowThreadProcessId(Hwnd, out pid);
            return pid;
        }

        /** The card becomes a (fully opaque) layered window so its alpha can be dropped instantly. */
        public static void Attach(IntPtr hwnd)
        {
            if (Hwnd == hwnd) return;
            Detach();
            Hwnd = hwnd;
            originalEx = Native.GetWindowLong(hwnd, -20);
            Native.SetWindowLong(hwnd, -20, originalEx | 0x80000);
            lock (Gate) { hot = false; enteredAt = DateTime.MaxValue; Native.SetLayeredWindowAttributes(hwnd, 0, Current(), 2); }
        }

        public static void Detach()
        {
            var hwnd = Hwnd;
            Hwnd = IntPtr.Zero;
            lock (Gate) {
                if (hwnd != IntPtr.Zero && Native.IsWindow(hwnd)) Native.SetWindowLong(hwnd, -20, originalEx);
            }
        }

        public static Rectangle Frame(IntPtr hwnd)
        {
            Native.RECT rc;
            if (Native.DwmGetWindowAttribute(hwnd, 9, out rc, Marshal.SizeOf(typeof(Native.RECT))) != 0) Native.GetWindowRect(hwnd, out rc);
            return new Rectangle(rc.Left, rc.Top, rc.Right - rc.Left, rc.Bottom - rc.Top);
        }

        /** g draws a bitmap whose (0, 0) is screen (ox, oy): fill the card area with a constant. */
        public static void Blank(Graphics g, int ox, int oy)
        {
            if (!Live()) return;
            var r = Frame(Hwnd);
            r.Inflate(32, 32); // its drop shadow too (wide at 200% scaling)
            g.FillRectangle(Brushes.Black, r.X - ox, r.Y - oy, r.Width, r.Height);
        }

        /** Is the card visible over (any part of) this screen rectangle? */
        public static bool Covers(Rectangle area)
        {
            if (!Live()) return false;
            var r = Frame(Hwnd);
            r.Inflate(32, 32);
            return r.IntersectsWith(area);
        }

        /** Make the card invisible while a capture of `area` runs (dispose to show it again). */
        public static IDisposable Hide(Rectangle area)
        {
            if (!Live()) return new Hidden(IntPtr.Zero);
            var r = Frame(Hwnd);
            r.Inflate(32, 32);
            return new Hidden(r.IntersectsWith(area) ? Hwnd : IntPtr.Zero);
        }

        // Chromium cards can swallow SendInput even after WS_EX_TRANSPARENT has
        // changed the hit test. Hide the card through dispatch only when it covers
        // the click, keeping its position, z-order and the work window's focus.
        public static IDisposable UncoverClick(Native.POINT point)
        {
            var hwnd = Hwnd;
            if (!Live()) return null;
            Native.RECT rect;
            if (!Native.GetWindowRect(hwnd, out rect)) throw new Exception("Cannot verify the control card bounds");
            if (point.X < rect.Left || point.X >= rect.Right || point.Y < rect.Top || point.Y >= rect.Bottom) return null;
            if (Native.GetForegroundWindow() == hwnd) throw new Exception("The control card is focused. Focus the work window before clicking.");
            object expected;
            if (!Windows.At(point.X, point.Y).TryGetValue("hwnd", out expected))
                throw new Exception("No work window found under the control card");
            var uncovered = new Uncovered(hwnd);
            try
            {
                object hit;
                if (!Windows.At(point.X, point.Y).TryGetValue("hwnd", out hit) || !Object.Equals(expected, hit))
                    throw new Exception("The window under the control card changed. Look again before clicking.");
                return uncovered;
            }
            catch
            {
                uncovered.Dispose();
                throw;
            }
        }

        sealed class Uncovered : IDisposable
        {
            // NOSIZE | NOMOVE | NOZORDER | NOACTIVATE | NOOWNERZORDER.
            const uint PreservePlacement = 0x0217;
            readonly IntPtr hwnd;

            public Uncovered(IntPtr hwnd)
            {
                this.hwnd = hwnd;
                if (!Native.SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, PreservePlacement | 0x0080)
                    || Native.IsWindowVisible(hwnd))
                    throw new Exception("Cannot hide the control card for the click");
            }

            public void Dispose()
            {
                if (Hwnd == hwnd && Native.IsWindow(hwnd)
                    && !Native.SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, PreservePlacement | 0x0040))
                    Native.ShowWindow(hwnd, 4); // SW_SHOWNOACTIVATE
            }
        }

        sealed class Hidden : IDisposable
        {
            readonly IntPtr hwnd;
            public Hidden(IntPtr hwnd)
            {
                this.hwnd = hwnd;
                if (hwnd == IntPtr.Zero) return;
                lock (Gate) { hiding++; Native.SetLayeredWindowAttributes(hwnd, 0, 0, 2); }
            }
            public void Dispose()
            {
                if (hwnd == IntPtr.Zero) return;
                lock (Gate)
                {
                    hiding--;
                    if (hiding == 0 && Native.IsWindow(hwnd)) Native.SetLayeredWindowAttributes(hwnd, 0, Current(), 2);
                }
            }
        }
    }

    /**
     * Screen capture through the Windows Magnification API, which can leave
     * out windows of other processes (MagSetWindowFilterList). The magnifier
     * control lives in a never-shown host window; MagSetWindowSource renders
     * synchronously into the scaling callback. Any failure disables it for the
     * rest of the run and callers fall back to BitBlt.
     */
    internal static class MagCapture
    {
        [StructLayout(LayoutKind.Sequential)]
        public struct MAGIMAGEHEADER { public uint width; public uint height; public Guid format; public uint stride; public uint offset; public UIntPtr cbSize; }

        delegate bool ScalingCallback(IntPtr hwnd, IntPtr srcdata, MAGIMAGEHEADER srcheader, IntPtr destdata, MAGIMAGEHEADER destheader, Native.RECT unclipped, Native.RECT clipped, IntPtr dirty);

        [DllImport("Magnification.dll")] static extern bool MagInitialize();
        [DllImport("Magnification.dll")] static extern bool MagSetWindowSource(IntPtr hwnd, Native.RECT rect);
        [DllImport("Magnification.dll")] static extern bool MagSetWindowFilterList(IntPtr hwnd, int mode, int count, IntPtr[] list);
        [DllImport("Magnification.dll")] static extern bool MagSetImageScalingCallback(IntPtr hwnd, ScalingCallback cb);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr CreateWindowEx(int ex, string cls, string name, int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);

        static bool broken;
        public static string Why = "";
        static Form host;
        static IntPtr magnifier = IntPtr.Zero;
        static ScalingCallback callback;
        static Bitmap frame;

        static bool Ready()
        {
            if (broken) return false;
            if (magnifier != IntPtr.Zero) return true;
            try
            {
                if (!MagInitialize()) { broken = true; Why = "init"; return false; }
                host = new Form { FormBorderStyle = FormBorderStyle.None, ShowInTaskbar = false, StartPosition = FormStartPosition.Manual, Location = new Point(0, 0), Size = new Size(16, 16) };
                IntPtr parent = host.Handle; // created, never shown
                magnifier = CreateWindowEx(0, "Magnifier", "cu-magnifier", 0x40000000 | 0x10000000, 0, 0, 16, 16, parent, IntPtr.Zero, Native.GetModuleHandle(null), IntPtr.Zero);
                callback = OnImage;
                if (magnifier == IntPtr.Zero || !MagSetImageScalingCallback(magnifier, callback)) { broken = true; Why = "callback"; return false; }
                return true;
            }
            catch (Exception e) { broken = true; Why = "ready: " + e.Message; return false; }
        }

        /** The screen rectangle without the `exclude` window, or null when unavailable. */
        public static Bitmap Capture(Rectangle area, IntPtr exclude)
        {
            if (!Ready()) return null;
            Bitmap result = null;
            try
            {
                // The never-shown host must be as large as the capture, or the control is clipped.
                Native.SetWindowPos(host.Handle, IntPtr.Zero, 0, 0, area.Width, area.Height, 0x0004 | 0x0010);
                Native.SetWindowPos(magnifier, IntPtr.Zero, 0, 0, area.Width, area.Height, 0x0004 | 0x0010); // NOZORDER | NOACTIVATE
                if (!MagSetWindowFilterList(magnifier, 0 /* MW_FILTERMODE_EXCLUDE */, 1, new[] { exclude })) { broken = true; Why = "filter"; return null; }
                frame = null;
                var rc = new Native.RECT { Left = area.Left, Top = area.Top, Right = area.Right, Bottom = area.Bottom };
                if (!MagSetWindowSource(magnifier, rc)) { broken = true; Why = "source"; return null; }
                result = frame;
                frame = null;
                if (result == null || result.Width != area.Width || result.Height != area.Height)
                {
                    Why = result == null ? "no frame" : "size " + result.Width + "x" + result.Height;
                    if (result != null) result.Dispose();
                    broken = true;
                    return null;
                }
                if (!HasVisiblePixels(result))
                {
                    result.Dispose();
                    broken = true;
                    Why = "black magnifier frame";
                    Console.Error.WriteLine("Magnification capture returned a black frame; using BitBlt for the rest of this helper process.");
                    return null;
                }
                return result;
            }
            catch (Exception e)
            {
                if (result != null) result.Dispose();
                broken = true;
                Why = "capture: " + e.Message;
                return null;
            }
        }

        internal static bool HasVisiblePixels(Bitmap bitmap)
        {
            var data = bitmap.LockBits(new Rectangle(0, 0, bitmap.Width, bitmap.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
            try
            {
                var row = new byte[bitmap.Width * 4];
                for (int y = 0; y < bitmap.Height; y++)
                {
                    Marshal.Copy(IntPtr.Add(data.Scan0, y * data.Stride), row, 0, row.Length);
                    for (int x = 0; x < row.Length; x += 4)
                    {
                        // Ignore the padding byte and allow black-level noise.
                        if (row[x] > 3 || row[x + 1] > 3 || row[x + 2] > 3) return true;
                    }
                }
                return false;
            }
            finally { bitmap.UnlockBits(data); }
        }

        static bool OnImage(IntPtr hwnd, IntPtr srcdata, MAGIMAGEHEADER h, IntPtr destdata, MAGIMAGEHEADER dh, Native.RECT unclipped, Native.RECT clipped, IntPtr dirty)
        {
            try
            {
                var bmp = new Bitmap((int)h.width, (int)h.height, PixelFormat.Format32bppRgb);
                var data = bmp.LockBits(new Rectangle(0, 0, bmp.Width, bmp.Height), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
                try
                {
                    int rowBytes = (int)h.width * 4;
                    var row = new byte[rowBytes];
                    for (int y = 0; y < h.height; y++)
                    {
                        Marshal.Copy(new IntPtr(srcdata.ToInt64() + h.offset + (long)y * h.stride), row, 0, rowBytes);
                        Marshal.Copy(row, 0, new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), rowBytes);
                    }
                }
                finally { bmp.UnlockBits(data); }
                frame = bmp;
            }
            catch (Exception) { frame = null; }
            return true;
        }
    }

    /** While the agent moves, clicks or scrolls, the card lets the mouse through. */
    internal sealed class PassThrough : IDisposable
    {
        readonly IntPtr[] hwnds;
        readonly int[] oldEx;
        bool active;

        /** The DSH card and our progress card let injected pointer input through. */
        public PassThrough()
        {
            hwnds = new[] { CardLayer.Hwnd, Overlay.PetHwnd };
            oldEx = new int[hwnds.Length];
            for (int i = 0; i < hwnds.Length; i++)
            {
                if (hwnds[i] == IntPtr.Zero || !Native.IsWindow(hwnds[i])) { hwnds[i] = IntPtr.Zero; continue; }
                oldEx[i] = Native.GetWindowLong(hwnds[i], -20);
                Native.SetWindowLong(hwnds[i], -20, oldEx[i] | 0x20 | 0x80000); // WS_EX_TRANSPARENT (layered already)
                active = true;
            }
        }

        public void Dispose()
        {
            if (!active) return;
            Thread.Sleep(60); // let the injected input reach its target first
            for (int i = 0; i < hwnds.Length; i++)
                if (hwnds[i] != IntPtr.Zero && Native.IsWindow(hwnds[i])) Native.SetWindowLong(hwnds[i], -20, oldEx[i]);
        }
    }

    internal static class Windows
    {
        public static string ExePath(uint pid)
        {
            IntPtr h = Native.OpenProcess(0x1000, false, pid);
            if (h == IntPtr.Zero) return "";
            try
            {
                var sb = new StringBuilder(1024); int size = sb.Capacity;
                return Native.QueryFullProcessImageName(h, 0, sb, ref size) ? sb.ToString() : "";
            }
            finally { Native.CloseHandle(h); }
        }

        public static Dictionary<string, object> Describe(IntPtr hwnd)
        {
            var d = new Dictionary<string, object>();
            if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd)) return d;
            uint pid; Native.GetWindowThreadProcessId(hwnd, out pid);
            int len = Native.GetWindowTextLength(hwnd);
            var title = new StringBuilder(Math.Max(len + 1, 2)); Native.GetWindowText(hwnd, title, title.Capacity);
            var cls = new StringBuilder(256); Native.GetClassName(hwnd, cls, cls.Capacity);
            Native.RECT rc;
            if (Native.DwmGetWindowAttribute(hwnd, 9, out rc, Marshal.SizeOf(typeof(Native.RECT))) != 0) Native.GetWindowRect(hwnd, out rc);
            string path = ExePath(pid);
            d["hwnd"] = hwnd.ToInt64();
            d["title"] = title.ToString();
            d["className"] = cls.ToString();
            d["pid"] = (long)pid;
            d["exe"] = path.Length > 0 ? Path.GetFileName(path) : "";
            d["path"] = path;
            d["x"] = rc.Left; d["y"] = rc.Top; d["width"] = rc.Right - rc.Left; d["height"] = rc.Bottom - rc.Top;
            d["minimized"] = Native.IsIconic(hwnd);
            d["maximized"] = Native.IsZoomed(hwnd);
            return d;
        }

        public static List<object> List()
        {
            var list = new List<object>();
            IntPtr fg = Native.GetForegroundWindow();
            uint self = (uint)Process.GetCurrentProcess().Id;
            Native.EnumWindowsProc cb = delegate (IntPtr h, IntPtr data)
            {
                if (!Native.IsWindowVisible(h) || Native.GetWindowTextLength(h) == 0) return true;
                if (Native.GetWindow(h, 4) != IntPtr.Zero) return true; // owned popup
                int ex = Native.GetWindowLong(h, -20);
                if ((ex & 0x80) != 0 && (ex & 0x40000) == 0) return true; // tool window
                int cloaked;
                if (Native.DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
                uint pid; Native.GetWindowThreadProcessId(h, out pid);
                if (pid == self) return true;
                var d = Describe(h);
                d["foreground"] = h == fg;
                list.Add(d);
                return true;
            };
            Native.EnumWindows(cb, IntPtr.Zero);
            GC.KeepAlive(cb);
            return list;
        }

        public static Dictionary<string, object> At(int x, int y)
        {
            IntPtr h = Native.WindowFromPoint(new Native.POINT(x, y));
            if (h != IntPtr.Zero) h = Native.GetAncestor(h, 2); // GA_ROOT
            uint pid = 0;
            if (h != IntPtr.Zero) Native.GetWindowThreadProcessId(h, out pid);
            uint cardPid = CardLayer.Pid();
            if (h == IntPtr.Zero || pid == (uint)Process.GetCurrentProcess().Id || (cardPid != 0 && pid == cardPid) || SeeThrough(pid))
            {
                // Our own status pill is under the point (it dodges before the
                // click): report the topmost foreign window there instead.
                IntPtr found = IntPtr.Zero;
                uint self = (uint)Process.GetCurrentProcess().Id;
                Native.EnumWindowsProc cb = delegate (IntPtr w, IntPtr data)
                {
                    if (!Native.IsWindowVisible(w)) return true;
                    uint p; Native.GetWindowThreadProcessId(w, out p);
                    if (p == self || (cardPid != 0 && p == cardPid) || SeeThrough(p)) return true; // our overlay, the DSH card, game overlays
                    if ((Native.GetWindowLong(w, -20) & 0x20) != 0) return true; // WS_EX_TRANSPARENT
                    if (Native.IsIconic(w)) return true;
                    int cloaked;
                    if (Native.DwmGetWindowAttribute(w, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
                    Native.RECT rc; Native.GetWindowRect(w, out rc);
                    if (x >= rc.Left && x < rc.Right && y >= rc.Top && y < rc.Bottom) { found = w; return false; }
                    return true;
                };
                Native.EnumWindows(cb, IntPtr.Zero);
                GC.KeepAlive(cb);
                h = found;
            }
            return Describe(h);
        }

        /** Full-screen overlays that never take input themselves (NVIDIA / Xbox Game Bar...). */
        static readonly string[] Overlays = { "nvidia overlay.exe", "nvsphelper64.exe", "gamebar.exe", "gamebarftserver.exe" };

        static bool SeeThrough(uint pid)
        {
            if (pid == 0) return false;
            string exe = Path.GetFileName(ExePath(pid)).ToLowerInvariant();
            return Array.IndexOf(Overlays, exe) >= 0;
        }

        /**
         * Apps that run without any visible window (closed to the system tray):
         * per program, its largest hidden, titled, unowned top-level window.
         */
        public static List<object> Background(bool withTray)
        {
            uint self = (uint)Process.GetCurrentProcess().Id;
            var visible = new HashSet<uint>();
            var best = new Dictionary<uint, KeyValuePair<IntPtr, int>>();
            Native.EnumWindowsProc cb = delegate (IntPtr h, IntPtr data)
            {
                uint pid; Native.GetWindowThreadProcessId(h, out pid);
                if (pid == self || pid == 0) return true;
                if (Native.GetWindow(h, 4) != IntPtr.Zero) return true; // owned
                if (Native.IsWindowVisible(h))
                {
                    int cloaked;
                    bool isCloaked = Native.DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0;
                    if (!isCloaked && Native.GetWindowTextLength(h) > 0) visible.Add(pid);
                    return true;
                }
                if (Native.GetWindowTextLength(h) == 0) return true;
                var cls = new StringBuilder(256); Native.GetClassName(h, cls, cls.Capacity);
                string c = cls.ToString();
                if (c == "ConsoleWindowClass" || c == "IME" || c == "MSCTFIME UI" || c.StartsWith("GDI+")) return true;
                Native.RECT rc; Native.GetWindowRect(h, out rc);
                int area = (rc.Right - rc.Left) * (rc.Bottom - rc.Top);
                if (rc.Right - rc.Left < 240 || rc.Bottom - rc.Top < 160) return true;
                KeyValuePair<IntPtr, int> seen;
                if (!best.TryGetValue(pid, out seen) || seen.Value < area) best[pid] = new KeyValuePair<IntPtr, int>(h, area);
                return true;
            };
            Native.EnumWindows(cb, IntPtr.Zero);
            GC.KeepAlive(cb);
            // Programs whose other process shows a window are not in the background.
            var shownExes = new HashSet<string>();
            foreach (var pid in visible) shownExes.Add(Path.GetFileName(ExePath(pid)).ToLowerInvariant());
            var byExe = new Dictionary<string, Dictionary<string, object>>();
            foreach (var pair in best)
            {
                if (visible.Contains(pair.Key)) continue;
                var d = Describe(pair.Value.Key);
                string exe = ((string)d["exe"]).ToLowerInvariant();
                if (exe.Length == 0 || shownExes.Contains(exe) || exe == "explorer.exe" || exe == "textinputhost.exe" || exe == "shellexperiencehost.exe" || exe == "searchhost.exe" || exe == "startmenuexperiencehost.exe") continue;
                Dictionary<string, object> prev;
                if (byExe.TryGetValue(exe, out prev) && Convert.ToInt32(prev["width"]) * Convert.ToInt32(prev["height"]) >= pair.Value.Value) continue;
                byExe[exe] = d;
            }
            // Looking through the notification area takes a second or more; skip it when only the list matters.
            if (!withTray) return new List<object>(byExe.Values);
            var owners = Tray.WindowsByPid();
            var exeOf = new Dictionary<uint, string>();
            foreach (var pid in owners.Keys) exeOf[pid] = Path.GetFileName(ExePath(pid));
            foreach (var d in byExe.Values) d["tray"] = Tray.HasIcon((string)d["exe"], owners, exeOf);
            return new List<object>(byExe.Values);
        }

        /** Visible, titled, unowned windows of these processes. */
        public static IntPtr ShownWindowOf(HashSet<uint> pids)
        {
            IntPtr found = IntPtr.Zero; int bestArea = 0;
            Native.EnumWindowsProc cb = delegate (IntPtr h, IntPtr data)
            {
                if (!Native.IsWindowVisible(h) || Native.GetWindowTextLength(h) == 0 || Native.GetWindow(h, 4) != IntPtr.Zero) return true;
                uint pid; Native.GetWindowThreadProcessId(h, out pid);
                if (!pids.Contains(pid)) return true;
                int cloaked;
                if (Native.DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
                Native.RECT rc; Native.GetWindowRect(h, out rc);
                int area = (rc.Right - rc.Left) * (rc.Bottom - rc.Top);
                if (area > bestArea) { bestArea = area; found = h; }
                return true;
            };
            Native.EnumWindows(cb, IntPtr.Zero);
            GC.KeepAlive(cb);
            return found;
        }

        public static Dictionary<string, object> Focus(IntPtr hwnd)
        {
            if (!Native.IsWindow(hwnd)) throw new Exception("window no longer exists");
            if (Native.IsIconic(hwnd)) { Native.ShowWindow(hwnd, 9); Thread.Sleep(150); }
            if (Native.GetForegroundWindow() != hwnd)
            {
                IntPtr fg = Native.GetForegroundWindow();
                uint pid;
                uint fgThread = Native.GetWindowThreadProcessId(fg, out pid);
                uint cur = Native.GetCurrentThreadId();
                bool attached = fgThread != 0 && fgThread != cur && Native.AttachThreadInput(cur, fgThread, true);
                try
                {
                    Native.BringWindowToTop(hwnd);
                    Native.SetForegroundWindow(hwnd);
                }
                finally { if (attached) Native.AttachThreadInput(cur, fgThread, false); }
                Thread.Sleep(60);
                if (Native.GetForegroundWindow() != hwnd)
                {
                    Native.SwitchToThisWindow(hwnd, true);
                    Thread.Sleep(120);
                }
                if (Native.GetForegroundWindow() != hwnd)
                {
                    // Holding Alt lifts the foreground lock; a no-op VK keeps the
                    // Alt release from opening the target's menu bar.
                    var inputs = new Native.INPUT[3];
                    var down = new Native.INPUT(); down.type = Native.INPUT_KEYBOARD; down.u.ki.wVk = 0x12; down.u.ki.dwExtraInfo = Native.Marker;
                    Native.SendInput(1, new[] { down }, Marshal.SizeOf(typeof(Native.INPUT)));
                    Native.SetForegroundWindow(hwnd);
                    var noop = new Native.INPUT(); noop.type = Native.INPUT_KEYBOARD; noop.u.ki.wVk = 0xFF; noop.u.ki.dwExtraInfo = Native.Marker;
                    var noopUp = noop; noopUp.u.ki.dwFlags = Native.KEYEVENTF_KEYUP;
                    var up = down; up.u.ki.dwFlags = Native.KEYEVENTF_KEYUP;
                    inputs[0] = noop; inputs[1] = noopUp; inputs[2] = up;
                    Native.SendInput(3, inputs, Marshal.SizeOf(typeof(Native.INPUT)));
                    Thread.Sleep(120);
                }
                if (Native.GetForegroundWindow() != hwnd)
                {
                    // Last resort: restoring a minimized window always activates it.
                    bool zoomed = Native.IsZoomed(hwnd);
                    Native.ShowWindow(hwnd, 6); // SW_MINIMIZE
                    Thread.Sleep(150);
                    Native.ShowWindow(hwnd, zoomed ? 3 : 9); // SW_MAXIMIZE / SW_RESTORE
                    Thread.Sleep(200);
                }
            }
            var d = Describe(hwnd);
            d["focused"] = Native.GetForegroundWindow() == hwnd;
            return d;
        }

        // Values live on the target HWND, not in helper memory. A replacement
        // helper can restore them after a timeout/kill, without stale HWND files.
        const string CardPrefix = "DSH.ComputerUse.Card.v1.";
        static readonly string[] CardFields = { "flags", "show", "minX", "minY", "maxX", "maxY", "left", "top", "right", "bottom", "ex", "key", "alpha", "layerFlags" };

        static void SaveCard(IntPtr hwnd)
        {
            if (Native.GetProp(hwnd, CardPrefix + "owner") != IntPtr.Zero) return;
            var wp = new Native.WINDOWPLACEMENT(); wp.length = Marshal.SizeOf(wp);
            if (!Native.GetWindowPlacement(hwnd, ref wp)) throw new Exception("Cannot save host window placement");
            uint key, flags; byte alpha;
            Native.GetLayeredWindowAttributes(hwnd, out key, out alpha, out flags);
            int[] values = { wp.flags, wp.showCmd, wp.ptMinPosition.X, wp.ptMinPosition.Y, wp.ptMaxPosition.X, wp.ptMaxPosition.Y,
                wp.rcNormalPosition.Left, wp.rcNormalPosition.Top, wp.rcNormalPosition.Right, wp.rcNormalPosition.Bottom,
                Native.GetWindowLong(hwnd, -20), unchecked((int)key), alpha, unchecked((int)flags) };
            try {
                for (int i = 0; i < values.Length; i++)
                    if (!Native.SetProp(hwnd, CardPrefix + CardFields[i], new IntPtr(values[i]))) throw new Exception("Cannot save host window state");
                // Commit marker is written last, before any window mutation.
                if (!Native.SetProp(hwnd, CardPrefix + "owner", new IntPtr(Process.GetCurrentProcess().Id))) throw new Exception("Cannot save host window owner");
            }
            catch { ClearCard(hwnd); throw; }
        }

        static void ClearCard(IntPtr hwnd)
        {
            Native.RemoveProp(hwnd, CardPrefix + "owner");
            foreach (string field in CardFields) Native.RemoveProp(hwnd, CardPrefix + field);
        }

        public static void RecoverCards(bool own)
        {
            int self = Process.GetCurrentProcess().Id;
            Native.EnumWindowsProc cb = delegate(IntPtr hwnd, IntPtr data) {
                int owner = Native.GetProp(hwnd, CardPrefix + "owner").ToInt32();
                if (owner == 0) return true;
                bool restore = own && owner == self;
                if (!own && owner != self) {
                    try { using (var p = Process.GetProcessById(owner)) restore = p.HasExited; }
                    catch (ArgumentException) { restore = true; }
                    catch (Exception) { return true; } // do not touch a live/inaccessible helper
                }
                if (restore) { try { Uncard(hwnd); } catch (Exception) { } }
                return true;
            };
            Native.EnumWindows(cb, IntPtr.Zero); GC.KeepAlive(cb);
        }

        /// Shrink a window into an always-on-top card; Uncard restores it exactly.
        public static object Card(IntPtr hwnd, int x, int y, int w, int h)
        {
            if (!Native.IsWindow(hwnd)) throw new Exception("window no longer exists");
            SaveCard(hwnd);
            CardLayer.Attach(hwnd);
            // A minimized window restores to its previous state, which may be maximized: restore until normal.
            for (int i = 0; i < 2 && (Native.IsIconic(hwnd) || Native.IsZoomed(hwnd)); i++) { Native.ShowWindow(hwnd, 9); Thread.Sleep(150); }
            Native.SetWindowPos(hwnd, new IntPtr(-1), x, y, w, h, 0x0010 | 0x0040); // TOPMOST, NOACTIVATE | SHOWWINDOW
            // Apps enforce a minimum size (Electron does): keep the card anchored bottom-right.
            Native.RECT rc;
            if (Native.GetWindowRect(hwnd, out rc) && (rc.Right - rc.Left != w || rc.Bottom - rc.Top != h))
            {
                int nx = x + w - (rc.Right - rc.Left), ny = y + h - (rc.Bottom - rc.Top);
                Native.SetWindowPos(hwnd, new IntPtr(-1), nx, ny, 0, 0, 0x0001 | 0x0010); // NOSIZE | NOACTIVATE
            }
            return Describe(hwnd);
        }

        public static object Uncard(IntPtr hwnd)
        {
            if (CardLayer.Hwnd == hwnd) CardLayer.Detach();
            if (!Native.IsWindow(hwnd)) return null;
            if (Native.GetProp(hwnd, CardPrefix + "owner") != IntPtr.Zero)
            {
                int[] v = new int[CardFields.Length];
                for (int i = 0; i < v.Length; i++) v[i] = Native.GetProp(hwnd, CardPrefix + CardFields[i]).ToInt32();
                var wp = new Native.WINDOWPLACEMENT(); wp.length = Marshal.SizeOf(wp);
                wp.flags = v[0]; wp.showCmd = v[1];
                wp.ptMinPosition = new Native.POINT(v[2], v[3]); wp.ptMaxPosition = new Native.POINT(v[4], v[5]);
                wp.rcNormalPosition = new Native.RECT { Left = v[6], Top = v[7], Right = v[8], Bottom = v[9] };
                Native.SetWindowLong(hwnd, -20, v[10]);
                if ((v[10] & 0x80000) != 0 && v[13] != 0) Native.SetLayeredWindowAttributes(hwnd, unchecked((uint)v[11]), (byte)v[12], unchecked((uint)v[13]));
                if (!Native.SetWindowPos(hwnd, new IntPtr((v[10] & 8) != 0 ? -1 : -2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010)) throw new Exception("Cannot restore host window style");
                // Restore the normal rectangle first, then the original show state (maximized etc.).
                int show = wp.showCmd;
                wp.showCmd = 1; // SW_SHOWNORMAL
                if (!Native.SetWindowPlacement(hwnd, ref wp)) throw new Exception("Cannot restore host window placement");
                if (show == 3) Native.ShowWindow(hwnd, 3);
                else if (show == 2) Native.ShowWindow(hwnd, 6);
                ClearCard(hwnd);
            }
            return Describe(hwnd);
        }

        public static object Command(IntPtr hwnd, string op)
        {
            if (!Native.IsWindow(hwnd)) throw new Exception("window no longer exists");
            switch (op)
            {
                case "minimize": Native.ShowWindow(hwnd, 6); break;
                case "maximize": Native.ShowWindow(hwnd, 3); break;
                case "restore": Native.ShowWindow(hwnd, 9); break;
                case "close": Native.PostMessage(hwnd, 0x0010, IntPtr.Zero, IntPtr.Zero); break;
                default: throw new Exception("unknown window op: " + op);
            }
            Thread.Sleep(150);
            return Describe(hwnd);
        }
    }

    /**
     * Bring a program that lives in the system tray back the way the user
     * would: click its notification-area icon (opening the "show hidden icons"
     * overflow first). Launching it again would start a second instance (QQ
     * shows a second login), and showing its hidden window directly leaves
     * Electron / Qt apps frozen.
     */
    internal static class Tray
    {
        [StructLayout(LayoutKind.Sequential)]
        struct NOTIFYICONIDENTIFIER { public int cbSize; public IntPtr hWnd; public uint uID; public Guid guidItem; }
        [DllImport("shell32.dll")] static extern int Shell_NotifyIconGetRect(ref NOTIFYICONIDENTIFIER id, out Native.RECT rect);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);

        static bool IconRect(IntPtr hwnd, uint id, out Rectangle rect)
        {
            var n = new NOTIFYICONIDENTIFIER(); n.cbSize = Marshal.SizeOf(typeof(NOTIFYICONIDENTIFIER)); n.hWnd = hwnd; n.uID = id;
            Native.RECT rc;
            bool ok = Shell_NotifyIconGetRect(ref n, out rc) == 0 && rc.Right > rc.Left;
            rect = ok ? new Rectangle(rc.Left, rc.Top, rc.Right - rc.Left, rc.Bottom - rc.Top) : Rectangle.Empty;
            return ok;
        }

        /** Top-level and message-only windows per process: tray icons are registered on one of them. */
        public static Dictionary<uint, List<IntPtr>> WindowsByPid()
        {
            var map = new Dictionary<uint, List<IntPtr>>();
            Action<IntPtr> add = delegate (IntPtr h)
            {
                uint pid; Native.GetWindowThreadProcessId(h, out pid);
                List<IntPtr> list;
                if (!map.TryGetValue(pid, out list)) map[pid] = list = new List<IntPtr>();
                list.Add(h);
            };
            Native.EnumWindowsProc cb = delegate (IntPtr h, IntPtr data) { add(h); return true; };
            Native.EnumWindows(cb, IntPtr.Zero);
            GC.KeepAlive(cb);
            IntPtr m = IntPtr.Zero;
            while ((m = FindWindowEx(new IntPtr(-3), m, null, null)) != IntPtr.Zero) add(m); // HWND_MESSAGE
            return map;
        }

        /** The icon's owner window and id. */
        static bool Find(HashSet<uint> pids, Dictionary<uint, List<IntPtr>> byPid, out IntPtr owner, out uint id)
        {
            var windows = new List<IntPtr>();
            foreach (var pid in pids) { List<IntPtr> list; if (byPid.TryGetValue(pid, out list)) windows.AddRange(list); }
            foreach (var h in windows)
            {
                // Icon ids are small; scan further only on windows that look like tray hosts.
                var cls = new StringBuilder(256); Native.GetClassName(h, cls, cls.Capacity);
                string c = cls.ToString().ToLowerInvariant();
                uint ids = c.Contains("tray") || c.Contains("notify") || c.Contains("icon") ? 128u : 16u;
                for (uint i = 0; i < ids; i++)
                {
                    Rectangle r;
                    if (IconRect(h, i, out r)) { owner = h; id = i; return true; }
                }
            }
            owner = IntPtr.Zero; id = 0;
            return false;
        }

        public static bool HasIcon(string exe, Dictionary<uint, List<IntPtr>> byPid, Dictionary<uint, string> exeOf)
        {
            // Process.GetProcessesByName is slow; the processes owning windows are enough here.
            var pids = new HashSet<uint>();
            foreach (var pair in exeOf)
                if (string.Equals(pair.Value, exe, StringComparison.OrdinalIgnoreCase)) pids.Add(pair.Key);
            IntPtr owner; uint id;
            return pids.Count > 0 && Find(pids, byPid, out owner, out id);
        }

        static HashSet<uint> Pids(string exe)
        {
            var pids = new HashSet<uint>();
            foreach (var p in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(exe))) { pids.Add((uint)p.Id); p.Dispose(); }
            return pids;
        }

        /** The taskbar's "show hidden icons" button. */
        static Rectangle Chevron()
        {
            Rectangle found = Rectangle.Empty;
            var worker = new Thread(delegate ()
            {
                try
                {
                    var tray = AutomationElement.RootElement.FindFirst(TreeScope.Children, new PropertyCondition(AutomationElement.ClassNameProperty, "Shell_TrayWnd"));
                    if (tray == null) return;
                    var buttons = tray.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
                    AutomationElement pick = null;
                    foreach (AutomationElement b in buttons)
                    {
                        string name = b.Current.Name ?? "";
                        if (name.Contains("隐藏的图标") || name.ToLowerInvariant().Contains("hidden icons") || b.Current.ClassName == "NotifyIconOverflowButton") { pick = b; break; }
                    }
                    if (pick == null)
                        foreach (AutomationElement b in buttons)
                            if (b.Current.ClassName == "SystemTray.NormalButton") { pick = b; break; }
                    if (pick == null) return;
                    var r = pick.Current.BoundingRectangle;
                    found = new Rectangle((int)r.X, (int)r.Y, (int)r.Width, (int)r.Height);
                }
                catch (Exception) { }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            worker.Join(4000);
            return found;
        }

        static void Click(Rectangle r, int count)
        {
            var d = new Dictionary<string, object>();
            d["x"] = r.X + r.Width / 2; d["y"] = r.Y + r.Height / 2; d["count"] = count;
            using (new PassThrough()) Input.Click(d);
        }

        static IntPtr WaitShown(HashSet<uint> pids, int ms)
        {
            var until = DateTime.UtcNow.AddMilliseconds(ms);
            do
            {
                IntPtr h = Windows.ShownWindowOf(pids);
                if (h != IntPtr.Zero) return h;
                Thread.Sleep(120);
            } while (DateTime.UtcNow < until);
            return IntPtr.Zero;
        }

        public static object Restore(string exe)
        {
            var result = new Dictionary<string, object>();
            var pids = Pids(exe);
            result["running"] = pids.Count > 0;
            IntPtr owner; uint id;
            if (pids.Count == 0 || !Find(pids, WindowsByPid(), out owner, out id)) { result["icon"] = false; return result; }
            result["icon"] = true;
            Rectangle icon; IconRect(owner, id, out icon);
            // An icon in the overflow reports the chevron's rectangle until the overflow is open.
            Rectangle chevron = Chevron();
            if (!chevron.IsEmpty && Math.Abs(chevron.X - icon.X) <= 2 && Math.Abs(chevron.Y - icon.Y) <= 2)
            {
                Click(chevron, 1);
                Thread.Sleep(450);
                IconRect(owner, id, out icon);
                result["overflow"] = true;
            }
            Click(icon, 1);
            IntPtr shown = WaitShown(pids, 1500);
            if (shown == IntPtr.Zero)
            {
                // Some apps restore on a double click only.
                Rectangle again;
                if (IconRect(owner, id, out again) && !(Math.Abs(chevron.X - again.X) <= 2 && Math.Abs(chevron.Y - again.Y) <= 2)) Click(again, 2);
                shown = WaitShown(pids, 1500);
            }
            if (shown != IntPtr.Zero) { result["window"] = Windows.Focus(shown); }
            return result;
        }
    }

    internal static class Apps
    {
        [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
        static extern int AssocQueryString(uint flags, uint str, string association, string verb, StringBuilder output, ref uint length);

        public static object OpenUrl(string value)
        {
            Uri url;
            if (!Uri.TryCreate(value, UriKind.Absolute, out url) || (url.Scheme != "http" && url.Scheme != "https"))
                throw new Exception("Expected an HTTP(S) URL");
            const uint executable = 2;
            var path = new StringBuilder(32768);
            uint length = (uint)path.Capacity;
            if (AssocQueryString(0, executable, url.Scheme, "open", path, ref length) != 0)
                throw new Exception("Could not resolve the default browser for " + url.Scheme);
            string exe = Path.GetFileName(path.ToString()).ToLowerInvariant();
            string flag;
            switch (exe)
            {
                case "chrome.exe": case "msedge.exe": case "brave.exe": case "vivaldi.exe": case "chromium.exe":
                    flag = "--new-window"; break;
                case "firefox.exe": flag = "-new-window"; break;
                default: throw new Exception("Cannot safely open a new window in the default browser (" + exe + ")");
            }
            string escapedUrl = url.AbsoluteUri.Replace("\"", "%22").Replace("\\", "%5C");
            using (var process = Process.Start(new ProcessStartInfo(path.ToString(), flag + " \"" + escapedUrl + "\"") { UseShellExecute = false })) { }
            return new Dictionary<string, object> { { "exe", exe } };
        }
        static List<KeyValuePair<string, string>> cache;
        static DateTime cachedAt;
        static readonly object Gate = new object();

        /// <summary>
        /// Listing the Start menu takes about two seconds the first time. Do it
        /// while the model is still thinking, not inside its first open_application.
        /// </summary>
        public static void Warm()
        {
            var worker = new Thread(delegate () { try { Windows.List(); } catch (Exception) { } try { All(); } catch (Exception) { } });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.STA);
            worker.Start();
        }

        static List<KeyValuePair<string, string>> All()
        {
            lock (Gate) { return Load(); }
        }

        static void AddIfNew(List<KeyValuePair<string, string>> list, HashSet<string> seen, string name, string id)
        {
            if (string.IsNullOrEmpty(name) || string.IsNullOrEmpty(id)) return;
            string key = name.Trim().ToLowerInvariant() + "\u0000" + id.Trim().ToLowerInvariant();
            if (seen.Add(key)) list.Add(new KeyValuePair<string, string>(name.Trim(), id.Trim()));
        }

        static string ExtractExePath(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            string s = raw.Trim();
            if (s.StartsWith("\""))
            {
                int end = s.IndexOf('"', 1);
                if (end > 1) s = s.Substring(1, end - 1);
            }
            else
            {
                int comma = s.IndexOf(',');
                if (comma > 0) s = s.Substring(0, comma);
            }
            s = s.Trim();
            if (!s.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return "";
            return File.Exists(s) ? s : "";
        }

        static void ScanStartFolder(string dir, int depth, List<KeyValuePair<string, string>> list, HashSet<string> seen)
        {
            if (depth > 3 || string.IsNullOrEmpty(dir) || !Directory.Exists(dir)) return;
            try
            {
                foreach (var f in Directory.GetFiles(dir, "*.lnk"))
                {
                    string name = Path.GetFileNameWithoutExtension(f);
                    if (name.IndexOf("uninstall", StringComparison.OrdinalIgnoreCase) >= 0 || name.IndexOf("卸载", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                    AddIfNew(list, seen, name, "lnk:" + f);
                }
                foreach (var sub in Directory.GetDirectories(dir))
                    ScanStartFolder(sub, depth + 1, list, seen);
            }
            catch (Exception) { }
        }

        static void ScanRegistryApps(List<KeyValuePair<string, string>> list, HashSet<string> seen)
        {
            var roots = new RegistryKey[] { Registry.CurrentUser, Registry.LocalMachine };
            foreach (var root in roots)
            {
                // 1. App Paths (e.g. WeChat.exe, chrome.exe, code.exe)
                try
                {
                    using (var ap = root.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths"))
                    {
                        if (ap != null)
                        {
                            foreach (var subName in ap.GetSubKeyNames())
                            {
                                try
                                {
                                    using (var sub = ap.OpenSubKey(subName))
                                    {
                                        if (sub == null) continue;
                                        string exe = ExtractExePath(Convert.ToString(sub.GetValue(null)) ?? "");
                                        if (exe.Length > 0) AddIfNew(list, seen, Path.GetFileNameWithoutExtension(subName), "exe:" + exe);
                                    }
                                }
                                catch (Exception) { }
                            }
                        }
                    }
                }
                catch (Exception) { }

                // 2. Uninstall table DisplayName + DisplayIcon (.exe)
                var uninstallPaths = new string[] {
                    @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
                    @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
                };
                foreach (var upath in uninstallPaths)
                {
                    try
                    {
                        using (var uk = root.OpenSubKey(upath))
                        {
                            if (uk == null) continue;
                            foreach (var subName in uk.GetSubKeyNames())
                            {
                                try
                                {
                                    using (var sub = uk.OpenSubKey(subName))
                                    {
                                        if (sub == null) continue;
                                        string displayName = Convert.ToString(sub.GetValue("DisplayName")) ?? "";
                                        if (displayName.Length == 0) continue;
                                        string iconExe = ExtractExePath(Convert.ToString(sub.GetValue("DisplayIcon")) ?? "");
                                        if (iconExe.Length == 0) continue;
                                        if (iconExe.IndexOf("unins", StringComparison.OrdinalIgnoreCase) >= 0 || iconExe.IndexOf("setup", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                                        AddIfNew(list, seen, displayName, "exe:" + iconExe);
                                    }
                                }
                                catch (Exception) { }
                            }
                        }
                    }
                    catch (Exception) { }
                }
            }
        }

        static List<KeyValuePair<string, string>> Load()
        {
            if (cache != null && (DateTime.UtcNow - cachedAt).TotalSeconds < 600) return cache;
            var list = new List<KeyValuePair<string, string>>();
            var seen = new HashSet<string>();
            Type t = Type.GetTypeFromProgID("Shell.Application");
            dynamic shell = Activator.CreateInstance(t);
            try
            {
                dynamic folder = shell.NameSpace("shell:AppsFolder");
                foreach (dynamic item in folder.Items())
                {
                    string name = item.Name; string path = item.Path;
                    AddIfNew(list, seen, name, path);
                }
            }
            finally { Marshal.FinalReleaseComObject(shell); }
            // Desktop & Start Menu shortcuts: portable and classic apps often only live there.
            foreach (var folder in new[] {
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory),
                Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms),
            })
            {
                ScanStartFolder(folder, 0, list, seen);
            }
            // Registry App Paths & Uninstall executable locations.
            ScanRegistryApps(list, seen);
            cache = list; cachedAt = DateTime.UtcNow;
            return list;
        }

        public static List<object> Search(string query, int limit)
        {
            string q = query.Trim().ToLowerInvariant();
            var scored = new List<KeyValuePair<int, KeyValuePair<string, string>>>();
            foreach (var app in All())
            {
                string n = app.Key.ToLowerInvariant();
                int score = n == q ? 0 : n.StartsWith(q) ? 1 : n.Contains(q) ? 2 : (q.Length > 0 && q.Contains(n)) ? 3 : app.Value.ToLowerInvariant().Contains(q) ? 4 : -1;
                if (q.Length == 0) score = 5;
                if (score >= 0) scored.Add(new KeyValuePair<int, KeyValuePair<string, string>>(score * 1000 + Math.Min(n.Length, 999), app));
            }
            scored.Sort(delegate (KeyValuePair<int, KeyValuePair<string, string>> a, KeyValuePair<int, KeyValuePair<string, string>> b) { return a.Key.CompareTo(b.Key); });
            var result = new List<object>();
            for (int i = 0; i < scored.Count && i < limit; i++)
            {
                var d = new Dictionary<string, object>();
                d["name"] = scored[i].Value.Key; d["id"] = scored[i].Value.Value;
                result.Add(d);
            }
            return result;
        }

        public static object Launch(Dictionary<string, object> r)
        {
            string appId = Args.Str(r, "appId", "");
            string target = Args.Str(r, "target", "");
            string args = Args.Str(r, "args", "");
            ProcessStartInfo psi;
            if (appId.StartsWith("lnk:")) psi = new ProcessStartInfo(appId.Substring(4));
            else if (appId.StartsWith("exe:")) psi = new ProcessStartInfo(appId.Substring(4));
            else if (appId.Length > 0) psi = new ProcessStartInfo("explorer.exe", "shell:AppsFolder\\" + appId);
            else { psi = new ProcessStartInfo(target); if (args.Length > 0) psi.Arguments = args; }
            psi.UseShellExecute = true;
            using (var p = Process.Start(psi)) { }
            return null;
        }
    }

    internal static class Uia
    {
        static readonly ControlType[] Interactive = {
            ControlType.Button, ControlType.Edit, ControlType.Hyperlink, ControlType.MenuItem, ControlType.ListItem,
            ControlType.TabItem, ControlType.CheckBox, ControlType.RadioButton, ControlType.ComboBox, ControlType.TreeItem,
            ControlType.DataItem, ControlType.SplitButton, ControlType.Slider, ControlType.Spinner, ControlType.Document,
            ControlType.MenuBar, ControlType.Menu, ControlType.ScrollBar, ControlType.Group };

        // Wake the renderer, but keep collecting the window too: browser tabs,
        // toolbars and the address bar are outside the renderer's subtree.
        static IntPtr ChromiumRoot(IntPtr hwnd)
        {
            try
            {
                var cls = new StringBuilder(256);
                Native.GetClassName(hwnd, cls, cls.Capacity);
                if (!cls.ToString().StartsWith("Chrome_WidgetWin", StringComparison.Ordinal)) return hwnd;
                IntPtr render = IntPtr.Zero;
                while ((render = Native.FindWindowEx(hwnd, render, "Chrome_RenderWidgetHostHWND", null)) != IntPtr.Zero)
                    if (Native.IsWindowVisible(render)) return render;
                return hwnd;
            }
            catch { return hwnd; }
        }

        static bool IsEditorClass(string cls)
        {
            if (string.IsNullOrEmpty(cls)) return false;
            string[] marks = { "ProseMirror", "tiptap", "CodeMirror", "monaco-editor", "ql-editor" };
            foreach (var mark in marks)
                if (cls.IndexOf(mark, StringComparison.OrdinalIgnoreCase) >= 0) return true;
            return false;
        }

        // Chromium builds its accessibility tree lazily. A standard AT request
        // (WM_GETOBJECT/OBJID_CLIENT) wakes it; without this, apps such as
        // VS Code expose only a few nodes even though the render host exists.
        static void WakeAccessibility(IntPtr hwnd)
        {
            try
            {
                IntPtr result;
                Native.SendMessageTimeout(hwnd, 0x003D /* WM_GETOBJECT */, IntPtr.Zero,
                    new IntPtr(-4) /* OBJID_CLIENT */, 0x0002 /* SMTO_ABORTIFHUNG */, 1000, out result);
            }
            catch { }
        }

        // A broken provider may never return. Bound background queries rather
        // than creating an unbounded number of stuck threads on repeated reads.
        static readonly SemaphoreSlim WindowCollectors = new SemaphoreSlim(4, 4);

        static bool SameWindow(IntPtr hwnd, uint expectedPid)
        {
            uint pid;
            return expectedPid != 0 && Native.GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == expectedPid;
        }

        static bool IsActionWindow(IntPtr hwnd, uint pid, Native.POINT point)
        {
            if (!SameWindow(hwnd, pid) || Native.GetForegroundWindow() != hwnd) return false;
            var hit = Windows.At(point.X, point.Y);
            return hit.ContainsKey("hwnd") && Convert.ToInt64(hit["hwnd"]) == hwnd.ToInt64();
        }

        public static object Act(Dictionary<string, object> r)
        {
            var hwnd = new IntPtr(Convert.ToInt64(r["hwnd"]));
            uint pid = Convert.ToUInt32(r["pid"]);
            var point = new Native.POINT(Args.Int(r, "x", 0), Args.Int(r, "y", 0));
            string runtimeId = Args.Str(r, "runtimeId", "");
            string action = Args.Str(r, "action", "");
            var result = new Dictionary<string, object> { { "performed", false } };
            if (runtimeId.Length == 0 || !IsActionWindow(hwnd, pid, point))
                throw new Exception("The named target window changed");

            // FromPoint is scoped to the visible hit. Ancestors are searched only
            // for the exact listed element; no action is attempted on a substitute.
            var hit = AutomationElement.FromPoint(new System.Windows.Point(point.X, point.Y));
            AutomationElement target = null;
            for (var el = hit; el != null; el = TreeWalker.ControlViewWalker.GetParent(el))
            {
                if (String.Join(",", el.GetRuntimeId()) == runtimeId) { target = el; break; }
                if (el.Current.ControlType == ControlType.Window) break;
            }
            // Some providers stop the hit test at a host pane. The caller can
            // re-resolve the control and verify its window before a pointer click.
            if (target == null) return result;
            if (target.Current.IsOffscreen) throw new Exception("The named target is offscreen");
            if (!target.Current.IsEnabled)
                throw new Exception("The named target is disabled");
            object pattern = null;
            if (action == "invoke" && !target.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) return result;
            if (action == "focus" && !target.Current.IsKeyboardFocusable) return result;
            if (action != "invoke" && action != "focus") return result;
            if (!IsActionWindow(hwnd, pid, point))
                throw new Exception("The named target window changed");

            // A provider error after dispatch is indeterminate. Let it surface
            // rather than claiming the host can safely click again.
            if (action == "invoke") ((InvokePattern)pattern).Invoke();
            else
            {
                target.SetFocus();
                for (int i = 0; i < 10 && !target.Current.HasKeyboardFocus; i++) Thread.Sleep(25);
                if (!target.Current.HasKeyboardFocus) throw new Exception("Could not verify focus on the named control");
            }
            result["performed"] = true;
            return result;
        }

        static bool BrowserChrome(AutomationElement element)
        {
            // Page content can supply arbitrary UIA names and IDs.
            for (var parent = TreeWalker.ControlViewWalker.GetParent(element); parent != null; parent = TreeWalker.ControlViewWalker.GetParent(parent))
            {
                if (parent.Current.ControlType == ControlType.Document) return false;
                if (parent.Current.ControlType == ControlType.Window) return true;
            }
            return false;
        }

        static bool BrowserContentFocused()
        {
            for (var el = AutomationElement.FocusedElement; el != null; el = TreeWalker.ControlViewWalker.GetParent(el))
            {
                if (el.Current.ControlType == ControlType.Document) return true;
                if (el.Current.ControlType == ControlType.Window) return false;
            }
            return false;
        }

        public static object OpenBrowserTab(Dictionary<string, object> r)
        {
            var hwnd = new IntPtr(Convert.ToInt64(r["hwnd"]));
            uint pid = Convert.ToUInt32(r["pid"]);
            string expected = Args.Str(r, "tab", "");
            Uri url;
            if (!Uri.TryCreate(Args.Str(r, "url", ""), UriKind.Absolute, out url) || (url.Scheme != "http" && url.Scheme != "https"))
                throw new Exception("Expected an HTTP(S) URL");
            Func<bool> current = delegate { return SameWindow(hwnd, pid) && Native.GetForegroundWindow() == hwnd; };
            Func<Dictionary<string, object>> read = delegate { return BrowserTab(r) as Dictionary<string, object>; };
            var initial = new Dictionary<string, object>(r) { { "listTabs", true } };
            var before = current() ? BrowserTab(initial) as Dictionary<string, object> : null;
            object tabIds;
            if (expected.Length == 0 || before == null || Args.Str(before, "tab", "") != expected || !current())
                throw new Exception("The browser window or active tab changed before opening a new tab");
            if (!before.TryGetValue("tabs", out tabIds) || !(tabIds is List<string>))
                throw new Exception("Could not verify the browser's existing tabs");
            var existing = new HashSet<string>((List<string>)tabIds);
            if (!existing.Contains(expected)) throw new Exception("The active browser tab could not be verified");

            Input.Keys(new Dictionary<string, object> { { "combos", new[] { new[] { 0x11, 0x54 } } } });
            var clock = Stopwatch.StartNew();
            string created = "";
            while (clock.ElapsedMilliseconds < 2400 && current())
            {
                var fresh = read();
                if (fresh != null && !existing.Contains(Args.Str(fresh, "tab", ""))
                    && Args.Str(fresh, "url", "unavailable") == "")
                {
                    created = Args.Str(fresh, "tab", "");
                    if (created.Length > 0) break;
                }
                Thread.Sleep(65);
            }
            if (created.Length == 0 || !current())
                throw new Exception("Could not confirm a new blank tab in the original browser window");
            Input.Keys(new Dictionary<string, object> { { "combos", new[] { new[] { 0x11, 0x4C } } } });
            clock.Restart();
            bool addressReady = false;
            while (clock.ElapsedMilliseconds < 1200 && current())
            {
                var blank = read();
                if (blank != null)
                {
                    if (Args.Str(blank, "tab", "") != created || Args.Str(blank, "url", "unavailable") != "") break;
                    if (Args.Bool(blank, "addressFocused", false)) { addressReady = true; break; }
                }
                Thread.Sleep(65);
            }
            if (!addressReady || !current()) throw new Exception("Could not verify focus in the new tab's address bar");
            Input.Paste(url.AbsoluteUri, true, 120);
            clock.Restart();
            while (clock.ElapsedMilliseconds < 1200 && current())
            {
                var address = read();
                if (address != null)
                {
                    if (Args.Str(address, "tab", "") != created || !Args.Bool(address, "addressFocused", false)) break;
                    if (Args.Str(address, "url", "") == url.AbsoluteUri && current())
                    {
                        Input.Keys(new Dictionary<string, object> { { "combos", new[] { new[] { 0x0D } } } });
                        return new Dictionary<string, object> { { "tab", created } };
                    }
                }
                Thread.Sleep(65);
            }
            throw new Exception("Could not verify the new tab's address before navigation");
        }

        public static object BrowserTab(Dictionary<string, object> r)
        {
            IntPtr hwnd = new IntPtr(Convert.ToInt64(r["hwnd"]));
            uint pid = Convert.ToUInt32(r["pid"]);
            string select = Args.Str(r, "select", "");
            if (!SameWindow(hwnd, pid) || !WindowCollectors.Wait(0)) return null;
            var clock = Stopwatch.StartNew();
            Dictionary<string, object> result = null;
            var worker = new Thread(delegate ()
            {
                try
                {
                    var root = AutomationElement.FromHandle(hwnd);
                    var controls = root.FindAll(TreeScope.Descendants, new OrCondition(
                        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
                        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem)));
                    var state = new Dictionary<string, object>();
                    var tabs = Args.Bool(r, "listTabs", false) ? new List<string>() : null;
                    foreach (AutomationElement el in controls)
                    {
                        if (el.Current.IsOffscreen && (tabs == null || el.Current.ControlType != ControlType.TabItem)) continue;
                        object pattern;
                        if (el.Current.ControlType == ControlType.Edit)
                        {
                            string id = el.Current.AutomationId;
                            string name = el.Current.Name;
                            if (id != "view_1012" && id != "urlbar-input" && name != "Address and search bar" && name != "地址和搜索栏") continue;
                            if (BrowserChrome(el) && el.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
                            {
                                state["url"] = ((ValuePattern)pattern).Current.Value;
                                state["addressFocused"] = el.Current.HasKeyboardFocus;
                            }
                        }
                        else if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern) && BrowserChrome(el))
                        {
                            var tab = (SelectionItemPattern)pattern;
                            string id = String.Join(",", el.GetRuntimeId());
                            if (tabs != null) tabs.Add(id);
                            if (select.Length > 0 && id == select)
                            {
                                if (clock.ElapsedMilliseconds < 1200 && SameWindow(hwnd, pid) && Native.GetForegroundWindow() == hwnd)
                                {
                                    if (!tab.Current.IsSelected) tab.Select();
                                    state["selected"] = true;
                                }
                                break;
                            }
                            if (tab.Current.IsSelected) state["tab"] = id;
                        }
                    }
                    if (tabs != null) state["tabs"] = tabs;
                    if (Args.Bool(r, "details", false) && Native.GetForegroundWindow() == hwnd)
                    {
                        var render = ChromiumRoot(hwnd);
                        Native.RECT rect;
                        if (render != hwnd && Native.GetWindowRect(render, out rect) && rect.Right > rect.Left && rect.Bottom > rect.Top)
                            state["content"] = new Dictionary<string, object> {
                                { "x", rect.Left }, { "y", rect.Top }, { "width", rect.Right - rect.Left }, { "height", rect.Bottom - rect.Top },
                            };
                        state["contentFocused"] = BrowserContentFocused();
                    }
                    result = state;
                }
                catch (Exception) { }
                finally { WindowCollectors.Release(); }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            return worker.Join(1250) ? result : null;
        }

        static List<object> CollectWindow(IntPtr hwnd, int max, bool includeText)
        {
            IntPtr render = ChromiumRoot(hwnd);
            if (render == hwnd) return Collect(hwnd, max, includeText);
            WakeAccessibility(render);
            List<object> window = null;
            Exception windowError = null;
            Thread windowWorker = null;
            if (WindowCollectors.Wait(0))
            {
                windowWorker = new Thread(delegate ()
                {
                    try { window = Collect(hwnd, max, includeText); }
                    catch (Exception ex) { windowError = ex; }
                    finally { WindowCollectors.Release(); }
                });
                windowWorker.IsBackground = true;
                windowWorker.SetApartmentState(ApartmentState.MTA);
                windowWorker.Start();
            }
            // Electron can take >16s at the top level while its renderer takes
            // <1s. Read independently; a slow/failed window must not lose DOM controls.
            List<object> content = null;
            Exception contentError = null;
            try { content = Collect(render, max, includeText); }
            catch (Exception ex) { contentError = ex; }
            bool windowReady = windowWorker != null && windowWorker.Join(1000);
            var result = windowReady && window != null ? window : new List<object>();
            if (content == null && result.Count == 0 && contentError != null)
                throw windowReady && windowError != null ? windowError : contentError;
            if (content != null && result.Count < max)
            {
                foreach (Dictionary<string, object> extra in content)
                {
                    bool duplicate = false;
                    foreach (Dictionary<string, object> item in result)
                        if (Equals(item["role"], extra["role"]) && Equals(item["name"], extra["name"])
                            && Equals(item["x"], extra["x"]) && Equals(item["y"], extra["y"])
                            && Equals(item["width"], extra["width"]) && Equals(item["height"], extra["height"]))
                        { duplicate = true; break; }
                    if (!duplicate) result.Add(extra);
                    if (result.Count >= max) break;
                }
            }
            return result;
        }

        public static object Elements(Dictionary<string, object> r)
        {
            IntPtr hwnd = Args.Has(r, "hwnd") ? new IntPtr(Convert.ToInt64(r["hwnd"])) : Native.GetForegroundWindow();
            int max = Args.Int(r, "maxNodes", 150);
            bool all = Args.Bool(r, "includeText", false);
            bool popups = Args.Bool(r, "popups", false);
            bool popupsOnly = Args.Bool(r, "popupsOnly", false);
            List<object> result = null; Exception error = null;
            var worker = new Thread(delegate ()
            {
                try
                {
                    if (popupsOnly) result = new List<object>();
                    else
                    {
                        result = CollectWindow(hwnd, max, all);
                        if (result.Count < 4) { Thread.Sleep(400); result = CollectWindow(hwnd, max, all); } // Chromium builds its tree lazily
                        foreach (Dictionary<string, object> item in result) item["windowHwnd"] = hwnd.ToInt64();
                    }
                    // An open menu or flyout is a window of its own, not a descendant of the one it belongs to.
                    if (popups || popupsOnly) foreach (var extra in Popups(hwnd))
                    {
                        if (result.Count >= max) break;
                        try
                        {
                            var popup = CollectWindow(extra, max - result.Count, all);
                            foreach (Dictionary<string, object> item in popup) item["windowHwnd"] = extra.ToInt64();
                            result.AddRange(popup);
                        }
                        catch (Exception) { }
                    }
                }
                catch (Exception ex) { error = ex; }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            if (!worker.Join(Args.Int(r, "timeoutMs", 8000))) throw new Exception("UI Automation timed out on this window");
            if (error != null) throw error;
            var d = Windows.Describe(hwnd);
            d["elements"] = result;
            return d;
        }

        /// <summary>Other visible top-level windows of the same process: menus, flyouts, dropdown lists.</summary>
        static List<IntPtr> Popups(IntPtr hwnd)
        {
            var list = new List<IntPtr>();
            uint owner; Native.GetWindowThreadProcessId(hwnd, out owner);
            Native.EnumWindowsProc cb = delegate (IntPtr h, IntPtr data)
            {
                if (h == hwnd || !Native.IsWindowVisible(h) || Native.IsIconic(h)) return true;
                uint pid; Native.GetWindowThreadProcessId(h, out pid);
                if (pid == owner && list.Count < 6) list.Add(h);
                return true;
            };
            Native.EnumWindows(cb, IntPtr.Zero);
            GC.KeepAlive(cb);
            return list;
        }

        /// <summary>
        /// What a window says, as text: the document or edit control's own text
        /// when it offers one, else its value, else the visible labels in order.
        /// </summary>
        public static object Text(Dictionary<string, object> r)
        {
            IntPtr hwnd = Args.Has(r, "hwnd") ? new IntPtr(Convert.ToInt64(r["hwnd"])) : Native.GetForegroundWindow();
            int tail = Math.Max(200, Math.Min(20000, Args.Int(r, "tail", 4000)));
            string text = ""; string source = "none"; Exception error = null;
            var worker = new Thread(delegate ()
            {
                try { text = Read(hwnd, out source); }
                catch (Exception ex) { error = ex; }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            if (!worker.Join(Args.Int(r, "timeoutMs", 8000))) throw new Exception("UI Automation timed out on this window");
            if (error != null) throw error;
            var d = Windows.Describe(hwnd);
            d["length"] = text.Length;
            d["truncated"] = text.Length > tail;
            d["text"] = text.Length > tail ? text.Substring(text.Length - tail) : text;
            d["source"] = source;
            return d;
        }

        const int ReadLimit = 200000;

        static string Read(IntPtr hwnd, out string source)
        {
            var root = AutomationElement.FromHandle(hwnd);
            var visible = new PropertyCondition(AutomationElement.IsOffscreenProperty, false);

            // 1. The largest element with a text pattern: an editor's document, a browser's page.
            var withText = root.FindAll(TreeScope.Subtree, new AndCondition(visible, new PropertyCondition(AutomationElement.IsTextPatternAvailableProperty, true)));
            string best = ""; double bestArea = -1;
            int looked = 0;
            foreach (AutomationElement el in withText)
            {
                if (++looked > 40) break;
                try
                {
                    var rect = el.Current.BoundingRectangle;
                    double area = rect.IsEmpty ? 0 : rect.Width * rect.Height;
                    if (area <= bestArea) continue;
                    object pattern;
                    if (!el.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) continue;
                    string got = ((TextPattern)pattern).DocumentRange.GetText(ReadLimit);
                    if (got == null || got.Trim().Length == 0) continue;
                    best = got; bestArea = area;
                }
                catch (Exception) { }
            }
            if (best.Length > 0) { source = "text"; return best; }

            // 2. The longest value of an edit or document control.
            var withValue = root.FindAll(TreeScope.Subtree, new AndCondition(visible, new PropertyCondition(AutomationElement.IsValuePatternAvailableProperty, true)));
            looked = 0;
            foreach (AutomationElement el in withValue)
            {
                if (++looked > 200) break;
                try
                {
                    if (IsPasswordElement(el)) continue;
                    object pattern;
                    if (!el.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) continue;
                    string got = ((ValuePattern)pattern).Current.Value;
                    if (got != null && got.Length > best.Length) best = got;
                }
                catch (Exception) { }
            }
            if (best.Trim().Length > 0) { source = "value"; return best.Length > ReadLimit ? best.Substring(best.Length - ReadLimit) : best; }

            // 3. Whatever labels are showing, in tree (reading) order.
            var cache = new CacheRequest();
            cache.Add(AutomationElement.NameProperty);
            cache.AutomationElementMode = AutomationElementMode.None;
            cache.TreeScope = TreeScope.Element;
            AutomationElementCollection labels;
            using (cache.Activate()) { labels = root.FindAll(TreeScope.Descendants, visible); }
            var sb = new StringBuilder();
            string last = null;
            foreach (AutomationElement el in labels)
            {
                string name = el.GetCachedPropertyValue(AutomationElement.NameProperty) as string;
                if (string.IsNullOrEmpty(name) || name == last) continue;
                last = name;
                sb.Append(name).Append('\n');
                if (sb.Length > ReadLimit) break;
            }
            source = sb.Length > 0 ? "labels" : "none";
            return sb.ToString();
        }

        static bool IsWin32PasswordHwnd(IntPtr h)
        {
            if (h == IntPtr.Zero || !Native.IsWindow(h)) return false;
            var cls = new StringBuilder(64);
            Native.GetClassName(h, cls, cls.Capacity);
            string c = cls.ToString();
            if (c.IndexOf("Edit", StringComparison.OrdinalIgnoreCase) < 0 && c.IndexOf("RichEdit", StringComparison.OrdinalIgnoreCase) < 0)
                return false;
            int style = Native.GetWindowLong(h, -16); // GWL_STYLE
            return (style & 0x0020) != 0; // ES_PASSWORD
        }

        static bool IsPasswordElement(AutomationElement el)
        {
            if (el == null) return false;
            try
            {
                if (el.Current.IsPassword) return true;
                int nh = el.Current.NativeWindowHandle;
                if (nh != 0 && IsWin32PasswordHwnd(new IntPtr(nh))) return true;
            }
            catch (Exception) { }
            return false;
        }

        /** Check whether keyboard focus is currently inside a password input (UIA IsPassword or Win32 ES_PASSWORD). */
        public static object PasswordFocus()
        {
            bool isPwd = false;
            string reason = "";
            string name = "";
            try
            {
                IntPtr fg = Native.GetForegroundWindow();
                if (fg != IntPtr.Zero)
                {
                    uint pid;
                    uint tid = Native.GetWindowThreadProcessId(fg, out pid);
                    var gti = new Native.GUITHREADINFO();
                    gti.cbSize = Marshal.SizeOf(typeof(Native.GUITHREADINFO));
                    if (Native.GetGUIThreadInfo(tid, ref gti) && gti.hwndFocus != IntPtr.Zero && IsWin32PasswordHwnd(gti.hwndFocus))
                    {
                        isPwd = true;
                        reason = "win32_es_password";
                    }
                }
            }
            catch (Exception) { }
            if (!isPwd)
            {
                var worker = new Thread(delegate ()
                {
                    try
                    {
                        var focused = AutomationElement.FocusedElement;
                        if (focused != null && IsPasswordElement(focused))
                        {
                            isPwd = true;
                            reason = "uia_is_password";
                            name = focused.Current.Name ?? "";
                        }
                    }
                    catch (Exception) { }
                });
                worker.IsBackground = true;
                worker.SetApartmentState(ApartmentState.MTA);
                worker.Start();
                worker.Join(500);
            }
            var d = new Dictionary<string, object>();
            d["password"] = isPwd;
            d["reason"] = reason;
            d["name"] = name;
            return d;
        }

        /** Lightweight bounded lookup of the UIA control at physical point (x, y) for user-takeover feedback. */
        public static void DescribeAtPoint(int x, int y, out string role, out string name, out bool isPassword)
        {
            string r = "", n = "";
            bool pwd = false;
            var worker = new Thread(delegate ()
            {
                try
                {
                    var el = AutomationElement.FromPoint(new System.Windows.Point(x, y));
                    if (el == null) return;
                    pwd = IsPasswordElement(el);
                    var ct = el.Current.ControlType;
                    r = pwd ? "PasswordField" : (ct != null ? ct.ProgrammaticName.Replace("ControlType.", "") : "");
                    string raw = pwd ? "" : (el.Current.Name ?? "").Trim();
                    n = raw.Length > 60 ? raw.Substring(0, 60) + "…" : raw;
                }
                catch (Exception) { }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            worker.Join(260);
            role = r; name = n; isPassword = pwd;
        }

        /** Lightweight bounded lookup of the focused UIA control for privacy-safe typing feedback. */
        public static void DescribeFocused(out string role, out string name, out bool isPassword)
        {
            string r = "", n = "";
            bool pwd = false;
            var worker = new Thread(delegate ()
            {
                try
                {
                    var el = AutomationElement.FocusedElement;
                    if (el == null) return;
                    pwd = IsPasswordElement(el);
                    var ct = el.Current.ControlType;
                    r = pwd ? "PasswordField" : (ct != null ? ct.ProgrammaticName.Replace("ControlType.", "") : "");
                    string raw = pwd ? "" : (el.Current.Name ?? "").Trim();
                    n = raw.Length > 60 ? raw.Substring(0, 60) + "…" : raw;
                }
                catch (Exception) { }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            worker.Join(240);
            role = r; name = n; isPassword = pwd;
        }

        /**
         * Try to invoke/toggle/select an enabled native UIA control directly under
         * physical point (x, y) without moving the physical cursor or stealing focus.
         */
        public static object ClickAtPoint(Dictionary<string, object> r)
        {
            int x = Args.Int(r, "x", 0);
            int y = Args.Int(r, "y", 0);
            long expectedHwnd = Args.Has(r, "hwnd") ? Convert.ToInt64(r["hwnd"]) : 0;
            bool ok = false;
            string mechanism = "";
            string role = "";
            string name = "";
            var worker = new Thread(delegate ()
            {
                try
                {
                    var el = AutomationElement.FromPoint(new System.Windows.Point(x, y));
                    if (el == null) return;
                    if (!el.Current.IsEnabled || IsPasswordElement(el)) return;
                    var ct = el.Current.ControlType;
                    // Only intercept clearly semantic, single-click invocable controls;
                    // never intercept Edit/Document/Pane/Custom/Group where cursor placement matters.
                    bool allowed = ct == ControlType.Button || ct == ControlType.CheckBox || ct == ControlType.RadioButton
                        || ct == ControlType.MenuItem || ct == ControlType.TabItem || ct == ControlType.Hyperlink;
                    if (!allowed) return;
                    if (expectedHwnd != 0)
                    {
                        int nh = el.Current.NativeWindowHandle;
                        IntPtr root = nh != 0 ? Native.GetAncestor(new IntPtr(nh), 2) : IntPtr.Zero;
                        if (root != IntPtr.Zero && root.ToInt64() != expectedHwnd) return;
                    }
                    role = ct.ProgrammaticName.Replace("ControlType.", "");
                    name = el.Current.Name ?? "";
                    object pat;
                    if (el.TryGetCurrentPattern(InvokePattern.Pattern, out pat))
                    {
                        ((InvokePattern)pat).Invoke();
                        ok = true;
                        mechanism = "invoke";
                        return;
                    }
                    if (el.TryGetCurrentPattern(TogglePattern.Pattern, out pat))
                    {
                        ((TogglePattern)pat).Toggle();
                        ok = true;
                        mechanism = "toggle";
                        return;
                    }
                    if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat))
                    {
                        ((SelectionItemPattern)pat).Select();
                        ok = true;
                        mechanism = "select";
                        return;
                    }
                }
                catch (Exception) { }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            worker.Join(900);
            var d = new Dictionary<string, object>();
            d["ok"] = ok;
            d["mechanism"] = mechanism;
            d["role"] = role;
            d["name"] = name;
            return d;
        }

        /**
         * Set-of-Marks annotated screenshot: capture the display, draw crisp numbered
         * badges [1..N] over interactive UIA controls of the target window, and return
         * both the JPEG image and the indexed element list.
         */
        public static object Marks(Dictionary<string, object> r)
        {
            int sx = Args.Int(r, "x", 0), sy = Args.Int(r, "y", 0);
            int sw = Args.Int(r, "width", 0), sh = Args.Int(r, "height", 0);
            int outW = Args.Int(r, "outWidth", sw), outH = Args.Int(r, "outHeight", sh);
            int quality = Math.Max(30, Math.Min(100, Args.Int(r, "quality", 75)));
            if (sw <= 0 || sh <= 0) throw new Exception("marks needs display width and height");
            var ui = Elements(r) as Dictionary<string, object>;
            var rawElements = ui != null && ui.ContainsKey("elements") ? ui["elements"] as List<object> : new List<object>();
            if (rawElements == null) rawElements = new List<object>();

            string via;
            using (var rawBmp = Screen2.Grab(sx, sy, sw, sh, out via))
            using (var canvas = new Bitmap(outW, outH, PixelFormat.Format24bppRgb))
            using (var g = Graphics.FromImage(canvas))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                g.DrawImage(rawBmp, 0, 0, outW, outH);

                double scaleX = (double)outW / sw;
                double scaleY = (double)outH / sh;
                var placed = new List<RectangleF>();
                using (var font = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Bold, GraphicsUnit.Pixel))
                using (var fmt = new StringFormat(StringFormat.GenericTypographic))
                using (var bgBrush = new SolidBrush(Color.FromArgb(228, 217, 119, 87)))
                using (var borderPen = new Pen(Color.FromArgb(245, 255, 255, 255), 1.3f))
                using (var boxPen = new Pen(Color.FromArgb(140, 217, 119, 87), 1.1f))
                {
                    fmt.FormatFlags |= StringFormatFlags.NoWrap;
                    int drawn = 0;
                    for (int i = 0; i < rawElements.Count && drawn < 120; i++)
                    {
                        var el = rawElements[i] as Dictionary<string, object>;
                        if (el == null) continue;
                        int ex = Convert.ToInt32(el["x"]), ey = Convert.ToInt32(el["y"]);
                        int ew = Convert.ToInt32(el["width"]), eh = Convert.ToInt32(el["height"]);
                        float rx = (float)((ex - sx) * scaleX);
                        float ry = (float)((ey - sy) * scaleY);
                        float rw = (float)(ew * scaleX);
                        float rh = (float)(eh * scaleY);
                        if (rx + rw < 0 || ry + rh < 0 || rx >= outW || ry >= outH) continue;
                        if (rw < 4 || rh < 4) continue;
                        el["mark"] = i + 1;
                        drawn++;
                        if (rw <= outW * 0.85f && rh <= outH * 0.85f)
                            g.DrawRectangle(boxPen, rx, ry, rw, rh);
                        string tag = (i + 1).ToString();
                        SizeF ts = g.MeasureString(tag, font, 1000, fmt);
                        float bw = Math.Max(16f, ts.Width + 6f);
                        float bh = Math.Max(15f, ts.Height + 2f);
                        float bx = Math.Max(1f, Math.Min(outW - bw - 1f, rx));
                        float by = Math.Max(1f, Math.Min(outH - bh - 1f, ry - bh * 0.35f));
                        var badge = new RectangleF(bx, by, bw, bh);
                        for (int attempt = 0; attempt < 3; attempt++)
                        {
                            bool overlap = false;
                            for (int j = 0; j < placed.Count; j++)
                                if (placed[j].IntersectsWith(badge)) { overlap = true; break; }
                            if (!overlap) break;
                            badge.X = Math.Min(outW - bw - 1f, badge.X + bw + 2f);
                        }
                        placed.Add(badge);
                        g.FillRectangle(bgBrush, badge);
                        g.DrawRectangle(borderPen, badge.X, badge.Y, badge.Width, badge.Height);
                        g.DrawString(tag, font, Brushes.White, badge.X + (badge.Width - ts.Width) / 2f, badge.Y + (badge.Height - ts.Height) / 2f - 0.5f, fmt);
                    }
                }

                using (var ms = new MemoryStream())
                {
                    ImageCodecInfo jpeg = null;
                    foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") { jpeg = c; break; }
                    if (jpeg != null)
                    {
                        using (var ep = new EncoderParameters(1))
                        {
                            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                            canvas.Save(ms, jpeg, ep);
                        }
                    }
                    else canvas.Save(ms, ImageFormat.Jpeg);

                    var outDict = new Dictionary<string, object>();
                    if (ui != null) foreach (var kv in ui) outDict[kv.Key] = kv.Value;
                    outDict["data"] = Convert.ToBase64String(ms.ToArray());
                    outDict["width"] = outW;
                    outDict["height"] = outH;
                    outDict["via"] = via;
                    return outDict;
                }
            }
        }

        static List<object> Collect(IntPtr hwnd, int max, bool includeText)
        {
            var root = AutomationElement.FromHandle(hwnd);
            var types = new List<Condition>();
            foreach (var t in Interactive) types.Add(new PropertyCondition(AutomationElement.ControlTypeProperty, t));
            if (includeText) types.Add(new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text));
            var cond = new AndCondition(new PropertyCondition(AutomationElement.IsOffscreenProperty, false), new OrCondition(types.ToArray()));
            var cache = new CacheRequest();
            cache.Add(AutomationElement.NameProperty);
            cache.Add(AutomationElement.ControlTypeProperty);
            cache.Add(AutomationElement.BoundingRectangleProperty);
            cache.Add(AutomationElement.IsEnabledProperty);
            cache.Add(AutomationElement.AutomationIdProperty);
            cache.Add(AutomationElement.RuntimeIdProperty);
            cache.Add(AutomationElement.ClassNameProperty);
            cache.Add(AutomationElement.IsKeyboardFocusableProperty);
            cache.Add(AutomationElement.IsPasswordProperty);
            cache.Add(AutomationElement.NativeWindowHandleProperty);
            cache.Add(ValuePattern.ValueProperty);
            cache.Add(TogglePattern.ToggleStateProperty);
            cache.AutomationElementMode = AutomationElementMode.None;
            cache.TreeScope = TreeScope.Element;
            AutomationElementCollection found;
            using (cache.Activate()) { found = root.FindAll(TreeScope.Descendants, cond); }
            var list = new List<object>();
            foreach (AutomationElement el in found)
            {
                if (list.Count >= max) break;
                var rect = (System.Windows.Rect)el.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty);
                if (rect.IsEmpty || rect.Width < 2 || rect.Height < 2) continue;
                var type = (ControlType)el.GetCachedPropertyValue(AutomationElement.ControlTypeProperty);
                string name = (el.GetCachedPropertyValue(AutomationElement.NameProperty) as string) ?? "";
                string cls = (el.GetCachedPropertyValue(AutomationElement.ClassNameProperty) as string) ?? "";
                // Web 编辑器的 contenteditable 常是 Group（ProseMirror/tiptap 等），
                // 不是 Edit；保留这类 Group，其余 Group 跳过，避免淹没按钮。
                if (type == ControlType.Group && !IsEditorClass(cls)) continue;
                bool isPwd = false;
                try
                {
                    object pwdProp = el.GetCachedPropertyValue(AutomationElement.IsPasswordProperty, true);
                    if (pwdProp is bool && (bool)pwdProp) isPwd = true;
                    if (!isPwd)
                    {
                        object nhProp = el.GetCachedPropertyValue(AutomationElement.NativeWindowHandleProperty, true);
                        if (nhProp is int && (int)nhProp != 0 && IsWin32PasswordHwnd(new IntPtr((int)nhProp))) isPwd = true;
                    }
                }
                catch (Exception) { }
                var d = new Dictionary<string, object>();
                d["role"] = type == ControlType.Group ? "Edit" : type.ProgrammaticName.Replace("ControlType.", "");
                if (type == ControlType.Group) d["editable"] = true;
                if (isPwd) d["password"] = true;
                d["name"] = name.Length > 120 ? name.Substring(0, 120) + "…" : name;
                string aid = (el.GetCachedPropertyValue(AutomationElement.AutomationIdProperty) as string) ?? "";
                if (aid.Length > 0) d["automationId"] = aid;
                var runtimeId = el.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty, true) as int[];
                if (runtimeId != null && runtimeId.Length > 0) d["runtimeId"] = String.Join(",", runtimeId);
                d["focusable"] = (bool)el.GetCachedPropertyValue(AutomationElement.IsKeyboardFocusableProperty);
                object value = el.GetCachedPropertyValue(ValuePattern.ValueProperty, true);
                if (isPwd) { d["value"] = "[password]"; }
                else if (value is string && ((string)value).Length > 0) { var v = (string)value; d["value"] = v.Length > 120 ? v.Substring(0, 120) + "…" : v; }
                object toggle = el.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
                if (toggle is ToggleState) d["checked"] = (ToggleState)toggle == ToggleState.On;
                if (!(bool)el.GetCachedPropertyValue(AutomationElement.IsEnabledProperty)) d["disabled"] = true;
                if (type == ControlType.Document && name.Length == 0 && !d.ContainsKey("value")) continue;
                d["x"] = (int)rect.X; d["y"] = (int)rect.Y; d["width"] = (int)rect.Width; d["height"] = (int)rect.Height;
                list.Add(d);
            }
            return list;
        }
    }

    // ---------------------------------------------------------------- overlay

    internal class LayeredForm : Form
    {
        readonly bool clickThrough;
        public Rectangle Physical;

        public LayeredForm(bool clickThrough)
        {
            this.clickThrough = clickThrough;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            AutoScaleMode = AutoScaleMode.None;
            TopMost = true;
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= 0x80000 | 0x80 | 0x8000000 | 0x8; // LAYERED | TOOLWINDOW | NOACTIVATE | TOPMOST
                if (clickThrough) cp.ExStyle |= 0x20;         // TRANSPARENT
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            // Keep the overlay out of every screenshot, including our own.
            if (Overlay.ExcludeFromCapture) { try { Native.SetWindowDisplayAffinity(Handle, 0x11); } catch (Exception) { } }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == 0x21) { m.Result = new IntPtr(3); return; } // WM_MOUSEACTIVATE -> MA_NOACTIVATE
            base.WndProc(ref m);
        }

        public void SetBitmap(Bitmap bmp, Rectangle bounds, byte alpha)
        {
            Physical = bounds;
            IntPtr screenDc = Native.GetDC(IntPtr.Zero);
            IntPtr memDc = Native.CreateCompatibleDC(screenDc);
            IntPtr hBitmap = IntPtr.Zero, old = IntPtr.Zero;
            try
            {
                hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
                old = Native.SelectObject(memDc, hBitmap);
                var size = new Native.SIZE(bmp.Width, bmp.Height);
                var src = new Native.POINT(0, 0);
                var dst = new Native.POINT(bounds.X, bounds.Y);
                var blend = new Native.BLENDFUNCTION(); blend.BlendOp = 0; blend.SourceConstantAlpha = alpha; blend.AlphaFormat = 1;
                Native.UpdateLayeredWindow(Handle, screenDc, ref dst, ref size, memDc, ref src, 0, ref blend, 2);
            }
            finally
            {
                Native.ReleaseDC(IntPtr.Zero, screenDc);
                if (hBitmap != IntPtr.Zero) { Native.SelectObject(memDc, old); Native.DeleteObject(hBitmap); }
                Native.DeleteDC(memDc);
            }
        }

        public void SetAlpha(byte alpha)
        {
            var blend = new Native.BLENDFUNCTION(); blend.BlendOp = 0; blend.SourceConstantAlpha = alpha; blend.AlphaFormat = 1;
            Native.UpdateLayeredWindow(Handle, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0, ref blend, 2);
        }

        public void KeepOnTop()
        {
            Native.SetWindowPos(Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010 | 0x0200); // NOSIZE|NOMOVE|NOACTIVATE|NOOWNERZORDER
        }

        public void SetCapturable(bool capturable)
        {
            try { Native.SetWindowDisplayAffinity(Handle, capturable ? 0u : 0x11u); } catch (Exception) { }
        }
    }

    /** The progress card's instruction box: a small focusable window laid over the card's field. */
    internal class InputBox : Form
    {
        public readonly TextBox Box;
        public event Action<string> Submitted;
        public event Action Cancelled;
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr w, string l);

        public InputBox(Font font, Color back, Color fore, string cue)
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            AutoScaleMode = AutoScaleMode.None;
            TopMost = true;
            BackColor = back;
            Box = new TextBox();
            Box.BorderStyle = BorderStyle.None;
            Box.Font = font;
            Box.BackColor = back;
            Box.ForeColor = fore;
            Controls.Add(Box);
            Box.HandleCreated += delegate { SendMessage(Box.Handle, 0x1501, new IntPtr(1), cue); }; // EM_SETCUEBANNER
            Box.KeyDown += delegate (object s, KeyEventArgs e)
            {
                if (e.KeyCode == System.Windows.Forms.Keys.Enter && !e.Shift) { e.SuppressKeyPress = true; if (Submitted != null) Submitted(Box.Text); }
                else if (e.KeyCode == System.Windows.Forms.Keys.Escape) { e.SuppressKeyPress = true; if (Cancelled != null) Cancelled(); }
            };
        }

        protected override CreateParams CreateParams
        {
            get { var cp = base.CreateParams; cp.ExStyle |= 0x80 | 0x8; return cp; } // TOOLWINDOW | TOPMOST
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            if (Overlay.ExcludeFromCapture) { try { Native.SetWindowDisplayAffinity(Handle, 0x11); } catch (Exception) { } }
        }

        public void Place(Rectangle r)
        {
            Bounds = r;
            Box.Width = r.Width;
            Box.Location = new Point(0, Math.Max(0, (r.Height - Box.PreferredHeight) / 2));
        }
    }

    internal static class Overlay
    {
        static readonly Color Accent = Color.FromArgb(217, 119, 87);    // #D97757
        static readonly Color AccentHi = Color.FromArgb(240, 160, 106); // #F0A06A

        public static volatile bool ExcludeFromCapture = true;
        static Thread thread;
        static Control invoker;
        static readonly List<LayeredForm> glows = new List<LayeredForm>();
        static LayeredForm pill;
        static Rectangle pillRect;
        static readonly List<KeyValuePair<Rectangle, string>> buttons = new List<KeyValuePair<Rectangle, string>>();
        static bool pillAtBottom;
        static string label = "", status = "", rendered = "";
        static Image icon, iconLight;
        static string iconPath = "", iconLightPath = "";
        static int idleMs = 1500;
        static System.Windows.Forms.Timer timer;
        static DateTime shownAt;
        static IntPtr hook = IntPtr.Zero;
        static Native.LowLevelKeyboardProc hookProc;
        static IntPtr mouseHook = IntPtr.Zero;
        static Native.LowLevelMouseProc mouseHookProc;
        static readonly object UserActionLock = new object();
        static int lastClickTick = int.MinValue / 2;
        static int lastClickX, lastClickY;
        static int lastScrollTick = int.MinValue / 2;
        static int lastKeySummaryTick = int.MinValue / 2;
        static int keyBurstCount;
        static volatile bool visible;
        static volatile bool paused;
        static volatile bool clickTargetEnabled = true;
        static LayeredForm markForm;
        static DateTime markExpiresAt = DateTime.MinValue;
        static bool markActive;
        static int lastTyping = int.MinValue / 2;
        static int lastEmit;
        static readonly object RectLock = new object();

        // The progress card ("pet"): replaces the pill while DeepSeek Harness is minimized.
        static bool petMode;
        static string petSize = "standard";
        static string hoveredBtn = "";
        static string pressedBtn = "";
        static LayeredForm pet;
        public static volatile IntPtr PetHwnd = IntPtr.Zero;
        static string petThinking = "";
        static List<string> petSteps = new List<string>();
        /** Bottom-right corner of the card body; the card grows upward when expanded. */
        static Point petAnchor = Point.Empty;
        static int petShadow;
        static Rectangle petBody;
        static byte petAlpha = 230;
        static bool petDragged, petExpanded, petFinished;
        static DateTime finishedAt;
        static int finishHoldMs = 4000;
        // The instruction box under the card (a real, focusable window over the card's field).
        static InputBox input;
        public static volatile IntPtr InputHwnd = IntPtr.Zero;
        /** The window that had the focus before the instruction box opened. */
        public static volatile IntPtr InputReturnsTo = IntPtr.Zero;
        static bool pausedByInput;
        static IntPtr beforeInput = IntPtr.Zero;
        static Rectangle inputBounds;
        static string iconFont;

        static void Ensure()
        {
            if (thread != null) return;
            var ready = new ManualResetEvent(false);
            thread = new Thread(delegate ()
            {
                invoker = new Control();
                var force = invoker.Handle;
                timer = new System.Windows.Forms.Timer();
                timer.Interval = 40;
                timer.Tick += delegate { Tick(); };
                ready.Set();
                Application.Run();
            });
            thread.IsBackground = true;
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
            ready.WaitOne();
        }

        static void Ui(MethodInvoker action) { invoker.Invoke(action); }

        public static void Show(Dictionary<string, object> r)
        {
            Ensure();
            Ui(delegate
            {
                label = Args.Str(r, "label", "");
                status = Args.Str(r, "status", "");
                idleMs = Args.Int(r, "idleMs", 1500);
                string path = Args.Str(r, "icon", "");
                string light = Args.Str(r, "iconLight", "");
                if (light != iconLightPath)
                {
                    iconLightPath = light;
                    if (iconLight != null) { iconLight.Dispose(); iconLight = null; }
                    try
                    {
                        if (light.Length > 0 && File.Exists(light))
                            using (var raw = Image.FromFile(light)) iconLight = new Bitmap(raw);
                    }
                    catch (Exception) { iconLight = null; }
                }
                if (path != iconPath)
                {
                    iconPath = path;
                    if (icon != null) { icon.Dispose(); icon = null; }
                    try
                    {
                        if (path.Length > 0 && File.Exists(path))
                            using (var raw = Image.FromFile(path)) icon = new Bitmap(raw);
                    }
                    catch (Exception) { icon = null; }
                }
                petAlpha = (byte)Math.Max(90, Math.Min(255, Args.Int(r, "petOpacity", 90) * 255 / 100));
                string reqSize = Args.Str(r, "petSize", "");
                if (reqSize == "compact" || reqSize == "standard" || reqSize == "detailed") petSize = reqSize;
                clickTargetEnabled = Args.Bool(r, "glow", true);
                if (visible && !petFinished) { RenderPill(); return; }
                if (visible) HideCore(); // the previous run's "done" card is still up
                petMode = Args.Bool(r, "pet", false);
                hoveredBtn = "";
                pressedBtn = "";
                petThinking = Args.Str(r, "thinking", "");
                petSteps = new List<string>();
                if (status.Length > 0) petSteps.Add(status);
                pillAtBottom = false;
                paused = false;
                foreach (var g in glows) g.Close();
                glows.Clear();
                if (Args.Bool(r, "glow", true))
                {
                    foreach (Dictionary<string, object> d in Screen2.Displays())
                    {
                        var bounds = new Rectangle((int)d["x"], (int)d["y"], (int)d["width"], (int)d["height"]);
                        var form = new LayeredForm(true);
                        form.Show();
                        using (var bmp = DrawGlow(bounds.Width, bounds.Height, (int)d["dpi"] / 96f)) form.SetBitmap(bmp, bounds, 255);
                        glows.Add(form);
                    }
                }
                if (petMode)
                {
                    if (pet == null)
                    {
                        pet = new LayeredForm(false);
                        pet.MouseMove += delegate (object s, MouseEventArgs e)
                        {
                            string hit = "";
                            foreach (var b in buttons) if (b.Key.Contains(e.Location)) { hit = b.Value; break; }
                            pet.Cursor = hit.Length > 0 ? Cursors.Hand : Cursors.SizeAll;
                            if (hit != hoveredBtn)
                            {
                                hoveredBtn = hit;
                                RenderPill();
                            }
                        };
                        pet.MouseLeave += delegate
                        {
                            if (hoveredBtn.Length > 0 || pressedBtn.Length > 0)
                            {
                                hoveredBtn = "";
                                pressedBtn = "";
                                RenderPill();
                            }
                        };
                        pet.MouseDown += delegate (object s, MouseEventArgs e)
                        {
                            if (e.Button != MouseButtons.Left) return;
                            foreach (var b in buttons)
                            {
                                if (b.Key.Contains(e.Location))
                                {
                                    pressedBtn = b.Value;
                                    RenderPill();
                                    return;
                                }
                            }
                            // Drag the card anywhere; it keeps that place until the next run.
                            Native.ReleaseCapture();
                            Native.SendMessage(pet.Handle, 0xA1, new IntPtr(2), IntPtr.Zero); // WM_NCLBUTTONDOWN, HTCAPTION
                            Native.RECT rc;
                            if (pet != null && Native.GetWindowRect(pet.Handle, out rc)) petAnchor = new Point(rc.Right - petShadow, rc.Bottom - petShadow);
                            petDragged = true;
                            RenderPill();
                        };
                        pet.MouseUp += delegate (object s, MouseEventArgs e)
                        {
                            bool hadPressed = pressedBtn.Length > 0;
                            pressedBtn = "";
                            if (petDragged) { petDragged = false; return; }
                            foreach (var b in buttons)
                                if (b.Key.Contains(e.Location)) { Press(b.Value); return; }
                            if (hadPressed) RenderPill();
                        };
                        pet.Show();
                        PetHwnd = pet.Handle;
                    }
                }
                else if (pill == null)
                {
                    pill = new LayeredForm(false);
                    pill.MouseUp += delegate (object s, MouseEventArgs e)
                    {
                        foreach (var b in buttons)
                            if (b.Key.Contains(e.Location)) { Press(b.Value); break; }
                    };
                    pill.Show();
                }
                RenderPill();
                InstallHook();
                shownAt = DateTime.UtcNow;
                visible = true;
                timer.Start();
            });
        }

        public static void Status(string newStatus)
        {
            if (thread == null || !visible) return;
            Ui(delegate { status = newStatus; RenderPill(); });
        }

        /** Latest host-provided reasoning and recent operations, oldest first. */
        public static void PetUpdate(string thinking, List<string> steps)
        {
            if (thread == null || !visible || !petMode || petFinished) return;
            invoker.BeginInvoke((MethodInvoker)delegate
            {
                if (petFinished) return;
                petThinking = thinking;
                if (steps.Count > 0) petSteps = steps;
                RenderPill();
            });
        }

        /** The run ended: the card says so for a moment (longer while the pointer rests on it), then everything hides. */
        public static void Finish(int holdMs)
        {
            if (thread == null) return;
            Ui(delegate
            {
                if (!visible || !petMode) { HideCore(); return; }
                HideMark();
                CloseInput(false);
                foreach (var g in glows) g.Close();
                glows.Clear();
                RemoveHook();
                paused = false;
                petFinished = true;
                finishedAt = DateTime.UtcNow;
                finishHoldMs = holdMs;
                RenderPill();
            });
        }

        public static void SetPaused(bool value)
        {
            if (thread == null) return;
            Ui(delegate { paused = value; RenderPill(); });
        }

        public static void Hide()
        {
            if (thread == null) return;
            Ui(delegate { HideCore(); });
        }

        static void HideCore()
        {
            {
                HideMark();
                CloseInput(false);
                petFinished = false;
                visible = false;
                paused = false;
                timer.Stop();
                foreach (var g in glows) g.Close();
                glows.Clear();
                if (pill != null) { pill.Close(); pill = null; }
                if (pet != null) { PetHwnd = IntPtr.Zero; pet.Close(); pet = null; }
                petMode = false;
                rendered = "";
                lock (RectLock) pillRect = Rectangle.Empty;
                RemoveHook();
            }
        }

        public static void Shutdown()
        {
            if (thread == null) return;
            try { Hide(); Ui(delegate { Application.ExitThread(); }); } catch (Exception) { }
        }

        public static bool ShowClickTarget { get { return visible && clickTargetEnabled; } }

        static void MonitorAt(int x, int y, out float scale, out Rectangle bounds)
        {
            scale = 1f;
            bounds = Rectangle.Empty;
            bool found = false;
            foreach (Dictionary<string, object> d in Screen2.Displays())
            {
                var r = new Rectangle((int)d["x"], (int)d["y"], (int)d["width"], (int)d["height"]);
                float s = (int)d["dpi"] / 96f;
                if (r.Contains(x, y)) { scale = s; bounds = r; return; }
                if (!found || (bool)d["primary"]) { scale = s; bounds = r; found = true; }
            }
        }

        /**
         * Collaborative Codex-style cursor badge: the corner nearest the pointer
         * tip stays tight (2px), while the other three corners are smoothly rounded.
         */
        static GraphicsPath TagShape(RectangleF r, bool flipX, bool flipY, float scale)
        {
            float tight = 2f * scale;
            float round = 7f * scale;
            float tl = (!flipX && !flipY) ? tight : round;
            float tr = (flipX && !flipY) ? tight : round;
            float br = (flipX && flipY) ? tight : round;
            float bl = (!flipX && flipY) ? tight : round;
            var p = new GraphicsPath();
            p.AddArc(r.X, r.Y, tl * 2f, tl * 2f, 180, 90);
            p.AddArc(r.Right - tr * 2f, r.Y, tr * 2f, tr * 2f, 270, 90);
            p.AddArc(r.Right - br * 2f, r.Bottom - br * 2f, br * 2f, br * 2f, 0, 90);
            p.AddArc(r.X, r.Bottom - bl * 2f, bl * 2f, bl * 2f, 90, 90);
            p.CloseFigure();
            return p;
        }

        /**
         * Draw a sleek Codex-style collaborative AI pointer cursor whose tip sits
         * pixel-exact at (cx, cy): soft radial spotlight glow, crisp filled vector
         * arrow with white outline, attached rounded name-tag pill (auto-flipping
         * at all 4 screen edges), and a subtle click ripple ring on post-click.
         */
        static Bitmap DrawMark(string text, Color color, float scale, bool flipX, bool flipY, bool ripple, out int cx, out int cy)
        {
            float s = Math.Max(0.75f, Math.Min(3f, scale));
            float px = 1.333f * s;
            float glowR = (ripple ? 20f : 16f) * s;
            float pad = 4f * s;
            using (var font = new Font("Microsoft YaHei UI", 8f * px, FontStyle.Bold, GraphicsUnit.Pixel))
            using (var probe = new Bitmap(1, 1))
            using (var mg = Graphics.FromImage(probe))
            using (var fmt = new StringFormat(StringFormat.GenericTypographic))
            {
                mg.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                fmt.FormatFlags |= StringFormatFlags.MeasureTrailingSpaces | StringFormatFlags.NoWrap;
                SizeF textSize = string.IsNullOrEmpty(text) ? SizeF.Empty : mg.MeasureString(text, font, 10000, fmt);
                float pillPadX = 7f * s;
                float pillW = textSize.Width > 0 ? (float)Math.Ceiling(textSize.Width + 2f * pillPadX) : 0f;
                float pillH = textSize.Height > 0 ? Math.Max(19f * s, (float)Math.Ceiling(textSize.Height + 5f * s)) : 0f;

                // Offsets relative to the pointer tip at (0, 0).
                float tagX = flipX ? (-10f * s - pillW) : (13f * s);
                float tagY = flipY ? (-10f * s - pillH) : (15f * s);

                float minX = Math.Min(-glowR, pillW > 0 ? tagX : 0f) - pad;
                float maxX = Math.Max(glowR, Math.Max(14f * s, pillW > 0 ? tagX + pillW : 0f)) + pad;
                float minY = Math.Min(-glowR, pillH > 0 ? tagY : 0f) - pad;
                float maxY = Math.Max(glowR, Math.Max(22f * s, pillH > 0 ? tagY + pillH : 0f)) + pad;

                int W = Math.Max(1, (int)Math.Ceiling(maxX - minX));
                int H = Math.Max(1, (int)Math.Ceiling(maxY - minY));
                cx = (int)Math.Round(-minX);
                cy = (int)Math.Round(-minY);

                var bmp = new Bitmap(W, H, PixelFormat.Format32bppArgb);
                using (var g = Graphics.FromImage(bmp))
                {
                    g.Clear(Color.Transparent);
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;

                    // 1. Soft radial spotlight centered right under the tip (cx, cy).
                    using (var spot = new GraphicsPath())
                    {
                        spot.AddEllipse(cx - glowR, cy - glowR, glowR * 2f, glowR * 2f);
                        using (var glow = new PathGradientBrush(spot))
                        {
                            glow.CenterPoint = new PointF(cx, cy);
                            glow.CenterColor = Color.FromArgb(ripple ? 130 : 95, color);
                            glow.SurroundColors = new Color[] { Color.FromArgb(0, color) };
                            g.FillPath(glow, spot);
                        }
                    }

                    // 2. Post-click delicate ripple ring so exact placement reads cleanly in screenshots.
                    if (ripple)
                    {
                        float rr = 11.5f * s;
                        using (var ringHalo = new Pen(Color.FromArgb(140, 255, 255, 255), Math.Max(2.5f, 3.2f * s)))
                            g.DrawEllipse(ringHalo, cx - rr, cy - rr, rr * 2f, rr * 2f);
                        using (var ring = new Pen(Color.FromArgb(230, color), Math.Max(1.6f, 2f * s)))
                            g.DrawEllipse(ring, cx - rr, cy - rr, rr * 2f, rr * 2f);
                    }

                    // 3. Attached collaborative name-tag pill.
                    if (pillW > 0 && pillH > 0)
                    {
                        float bx = cx + tagX;
                        float by = cy + tagY;
                        var shadowRect = new RectangleF(bx, by + 1.5f * s, pillW, pillH);
                        using (var sp = TagShape(shadowRect, flipX, flipY, s))
                        using (var sb = new SolidBrush(Color.FromArgb(62, 0, 0, 0)))
                            g.FillPath(sb, sp);

                        var pillRect = new RectangleF(bx, by, pillW, pillH);
                        using (var pp = TagShape(pillRect, flipX, flipY, s))
                        {
                            using (var fill = new SolidBrush(Color.FromArgb(245, color))) g.FillPath(fill, pp);
                            using (var border = new Pen(Color.FromArgb(235, 255, 255, 255), Math.Max(1f, 1.25f * s))) g.DrawPath(border, pp);
                        }
                        using (var fg = new SolidBrush(Color.White))
                            g.DrawString(text, font, fg, bx + (pillW - textSize.Width) / 2f, by + (pillH - textSize.Height) / 2f - 0.5f * s, fmt);
                    }

                    // 4. Crisp vector cursor arrow whose tip sits pixel-exact at (cx, cy).
                    var arrow = new PointF[]
                    {
                        new PointF(cx, cy),
                        new PointF(cx, cy + 16.5f * s),
                        new PointF(cx + 4.3f * s, cy + 12.8f * s),
                        new PointF(cx + 7.4f * s, cy + 19.2f * s),
                        new PointF(cx + 10.0f * s, cy + 17.9f * s),
                        new PointF(cx + 6.9f * s, cy + 11.7f * s),
                        new PointF(cx + 12.4f * s, cy + 11.4f * s),
                    };
                    var arrowShadow = new PointF[arrow.Length];
                    for (int i = 0; i < arrow.Length; i++)
                        arrowShadow[i] = new PointF(arrow[i].X + 0.8f * s, arrow[i].Y + 1.5f * s);
                    using (var sb = new SolidBrush(Color.FromArgb(72, 0, 0, 0))) g.FillPolygon(sb, arrowShadow);
                    using (var fill = new SolidBrush(Color.FromArgb(255, color))) g.FillPolygon(fill, arrow);
                    using (var outline = new Pen(Color.FromArgb(248, 255, 255, 255), Math.Max(1.2f, 1.5f * s)))
                    {
                        outline.LineJoin = LineJoin.Round;
                        g.DrawPolygon(outline, arrow);
                    }
                }
                return bmp;
            }
        }

        static int lastMarkX, lastMarkY;
        static bool hasLastMark;

        public static void MarkPointer(int x, int y, string text, int holdMs)
        {
            GlideMark(x, y, text, Accent, holdMs, false, false);
        }

        /** Smooth single-segment EaseOutCubic glide (~160ms) to (x, y) before holding the Codex cursor. */
        public static void GlideMark(int x, int y, string text, Color color, int holdMs, bool capturable, bool ripple)
        {
            int startX, startY;
            if (hasLastMark)
            {
                startX = lastMarkX;
                startY = lastMarkY;
            }
            else
            {
                Native.POINT cur;
                if (Native.GetCursorPos(out cur)) { startX = cur.X; startY = cur.Y; }
                else { startX = x; startY = y; }
            }
            double dist = Math.Sqrt((double)(x - startX) * (x - startX) + (double)(y - startY) * (y - startY));
            if (dist >= 40.0)
            {
                int steps = Math.Max(5, Math.Min(10, (int)(dist / 90.0) + 5));
                for (int i = 1; i < steps; i++)
                {
                    double t = (double)i / steps;
                    double ease = 1.0 - Math.Pow(1.0 - t, 3.0); // EaseOutCubic
                    int ix = startX + (int)Math.Round((x - startX) * ease);
                    int iy = startY + (int)Math.Round((y - startY) * ease);
                    Mark(ix, iy, text, color, holdMs, capturable, false);
                    Thread.Sleep(16);
                }
            }
            Mark(x, y, text, color, holdMs, capturable, ripple);
        }

        public static void Mark(int x, int y, string text, Color color, int holdMs, bool capturable, bool ripple)
        {
            lastMarkX = x;
            lastMarkY = y;
            hasLastMark = true;
            Ensure();
            Ui(delegate
            {
                if (markForm == null)
                {
                    markForm = new LayeredForm(true);
                    markForm.Show();
                }
                markForm.SetCapturable(capturable || !ExcludeFromCapture);
                float scale; Rectangle mon;
                MonitorAt(x, y, out scale, out mon);
                float s = Math.Max(0.75f, Math.Min(3f, scale));
                int estW = (int)((Math.Max(6, (text ?? "").Length) * 11 + 36) * s);
                bool flipX = !mon.IsEmpty && x + estW > mon.Right;
                bool flipY = !mon.IsEmpty && y + (int)(52 * s) > mon.Bottom;
                int cx, cy;
                using (var bmp = DrawMark(text, color, scale, flipX, flipY, ripple, out cx, out cy))
                {
                    markForm.SetBitmap(bmp, new Rectangle(x - cx, y - cy, bmp.Width, bmp.Height), 255);
                }
                markForm.KeepOnTop();
                markActive = true;
                markExpiresAt = holdMs > 0 ? DateTime.UtcNow.AddMilliseconds(holdMs) : DateTime.MaxValue;
                if (!timer.Enabled) timer.Start();
            });
        }

        public static void MarkResult(int x, int y, string button, int count, string coordLabel)
        {
            Color color;
            string verb;
            if (count >= 3) { color = Color.FromArgb(249, 115, 22); verb = "已三击"; }
            else if (count == 2) { color = Color.FromArgb(139, 92, 246); verb = "已双击"; }
            else if (button == "right") { color = Color.FromArgb(16, 185, 129); verb = "已右键"; }
            else if (button == "middle") { color = Color.FromArgb(6, 182, 212); verb = "已中键"; }
            else { color = Color.FromArgb(59, 130, 246); verb = "已单击"; }
            Mark(x, y, verb + " " + coordLabel, color, 4000, true, true);
        }

        static void HideMark()
        {
            markActive = false;
            markExpiresAt = DateTime.MinValue;
            if (markForm != null)
            {
                markForm.SetCapturable(false);
                markForm.Close();
                markForm = null;
            }
        }

        /// Move the status pill out of the way when an injected pointer action
        /// targets it: the pill is clickable for the user but invisible to the model.
        public static void Dodge(int x, int y)
        {
            Rectangle r;
            lock (RectLock) r = pillRect;
            if (r.IsEmpty) return;
            var inflated = Rectangle.Inflate(r, 12, 12);
            if (!inflated.Contains(x, y)) return;
            Ui(delegate { pillAtBottom = !pillAtBottom; RenderPill(); });
            Thread.Sleep(30);
        }

        // pause / resume / stop, from Esc or the pill buttons.
        static void Press(string action)
        {
            if (action == "stop") { paused = false; Program.EmitEvent("stop", "button"); }
            else if (action == "pause") { paused = true; Program.EmitEvent("pause", "user"); }
            else if (action == "resume") { paused = false; pausedByInput = false; Program.EmitEvent("resume", "user"); }
            else if (action == "expand") petExpanded = !petExpanded;
            else if (action == "input") { if (input == null) OpenInput(); else CloseInput(true); return; }
            else if (action == "send") { if (input != null) SubmitInput(input.Box.Text); return; }
            else if (action == "close") { HideCore(); return; }
            RenderPill();
        }

        static void OpenInput()
        {
            beforeInput = Native.GetForegroundWindow();
            // Typing an instruction pauses the agent, so its keys cannot land in the box.
            if (!paused) { paused = true; pausedByInput = true; Program.EmitEvent("pause", "input"); }
            bool dark = DarkTheme();
            float px = 1.333f * Scale();
            input = new InputBox(new Font("Microsoft YaHei UI", 10f * px, FontStyle.Regular, GraphicsUnit.Pixel),
                dark ? Color.FromArgb(52, 51, 49) : Color.White, dark ? Color.FromArgb(244, 243, 241) : Color.FromArgb(31, 30, 29),
                "告诉 DeepSeek 接下来做什么（Enter 发送，Esc 取消）");
            input.Submitted += SubmitInput;
            input.Cancelled += delegate { CloseInput(true); };
            inputBounds = Rectangle.Empty;
            RenderPill(); // makes room for the field and places the box over it
            input.Show();
            InputHwnd = input.Handle;
            var handle = input.Handle;
            ThreadPool.QueueUserWorkItem(delegate
            {
                try { Windows.Focus(handle); } catch (Exception) { }
                try { invoker.BeginInvoke((MethodInvoker)delegate { if (input != null) input.Box.Focus(); }); } catch (Exception) { }
            });
        }

        static void SubmitInput(string text)
        {
            text = (text ?? "").Trim();
            if (text.Length > 0) Program.EmitEvent("message", text);
            CloseInput(true);
        }

        static void CloseInput(bool restoreFocus)
        {
            if (input == null) return;
            var box = input;
            input = null;
            InputReturnsTo = restoreFocus ? beforeInput : IntPtr.Zero;
            InputHwnd = IntPtr.Zero;
            inputBounds = Rectangle.Empty;
            box.Close();
            if (pausedByInput) { paused = false; pausedByInput = false; Program.EmitEvent("resume", "input"); }
            var target = beforeInput;
            beforeInput = IntPtr.Zero;
            if (restoreFocus && target != IntPtr.Zero && Native.IsWindow(target))
                ThreadPool.QueueUserWorkItem(delegate { try { Windows.Focus(target); } catch (Exception) { } });
            if (visible) RenderPill();
        }

        static bool Typing() { return unchecked(Environment.TickCount - lastTyping) < idleMs; }

        static void Tick()
        {
            if (markActive && DateTime.UtcNow >= markExpiresAt) HideMark();
            if (!visible)
            {
                if (!markActive) timer.Stop();
                return;
            }
            if (petFinished)
            {
                Native.POINT p; Native.GetCursorPos(out p);
                bool hovered = petBody.Contains(p.X, p.Y);
                if (hovered) finishedAt = DateTime.UtcNow;
                if ((DateTime.UtcNow - finishedAt).TotalMilliseconds >= finishHoldMs) HideCore();
                return;
            }
            double t = (DateTime.UtcNow - shownAt).TotalSeconds;
            double fadeIn = Math.Min(1.0, t / 0.35);
            double breathe = paused ? 0.55 : 0.72 + 0.28 * (0.5 + 0.5 * Math.Sin(t * Math.PI * 2 / 2.6));
            byte alpha = (byte)Math.Max(0, Math.Min(255, 255 * fadeIn * breathe));
            foreach (var g in glows) g.SetAlpha(alpha);
            if (Key() != rendered) RenderPill(); // typing started or stopped
            if ((int)(t * 25) % 50 == 0)
            {
                foreach (var g in glows) g.KeepOnTop();
                if (pill != null) pill.KeepOnTop();
                if (pet != null) pet.KeepOnTop();
                if (markForm != null) markForm.KeepOnTop();
                if (input != null) Native.SetWindowPos(input.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
            }
        }

        static Bitmap DrawGlow(int w, int h, float scale)
        {
            var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(bmp))
            {
                g.Clear(Color.Transparent);
                int depth = Math.Max(14, (int)(30 * scale));
                for (int i = 0; i < depth; i++)
                {
                    double f = 1.0 - (double)i / depth;
                    int a = (int)(185 * Math.Pow(f, 1.9));
                    if (a <= 0) continue;
                    using (var pen = new Pen(Color.FromArgb(a, Accent), 1))
                        g.DrawRectangle(pen, i, i, w - 1 - 2 * i, h - 1 - 2 * i);
                }
                int line = Math.Max(2, (int)Math.Round(2.5 * scale));
                using (var pen = new Pen(Color.FromArgb(235, AccentHi), line))
                {
                    pen.Alignment = PenAlignment.Inset;
                    g.DrawRectangle(pen, 0, 0, w, h);
                }
            }
            return bmp;
        }

        static GraphicsPath Rounded(RectangleF r, float radius)
        {
            var p = new GraphicsPath();
            float d = radius * 2;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        // What the pill should say right now; it is re-rendered whenever this changes.
        static void Content(out string main, out string sub, out string[] actions, out string[] captions)
        {
            if (paused)
            {
                main = "已暂停"; sub = "按 Esc 继续";
                actions = new[] { "resume", "stop" }; captions = new[] { "继续", "停止" };
                return;
            }
            main = label;
            sub = Typing() ? "你正在操作，已暂停" : status.Length > 0 ? status : "Esc 暂停";
            actions = new[] { "stop" }; captions = new[] { "停止" };
        }

        static string Key()
        {
            string main, sub; string[] actions, captions;
            Content(out main, out sub, out actions, out captions);
            return main + "|" + sub + "|" + string.Join(",", actions) + "|" + pillAtBottom + "|" + Typing();
        }

        static bool DarkTheme()
        {
            try
            {
                using (var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    object v = key == null ? null : key.GetValue("AppsUseLightTheme");
                    return v is int && (int)v == 0;
                }
            }
            catch (Exception) { return false; }
        }

        /** The end of `s` that fits `width`, led by "…": a ticker that scrolls as text streams in. */
        static string Tail(Graphics g, string s, Font font, float width, StringFormat fmt)
        {
            if (s.Length == 0 || g.MeasureString(s, font, 100000, fmt).Width <= width) return s;
            int lo = 1, hi = s.Length - 1;
            while (lo < hi)
            {
                int mid = (lo + hi) / 2;
                if (g.MeasureString("…" + s.Substring(mid), font, 100000, fmt).Width <= width) hi = mid; else lo = mid + 1;
            }
            if (lo < s.Length && char.IsLowSurrogate(s[lo])) lo++;
            return "…" + s.Substring(Math.Min(lo, s.Length));
        }

        static float Scale()
        {
            float scale = 1f; bool found = false;
            foreach (Dictionary<string, object> d in Screen2.Displays())
                if (!found || (bool)d["primary"]) { scale = (int)d["dpi"] / 96f; found = true; }
            return scale;
        }

        static string IconFont()
        {
            if (iconFont != null) return iconFont;
            iconFont = "";
            foreach (var name in new[] { "Segoe Fluent Icons", "Segoe MDL2 Assets" })
                using (var f = new Font(name, 10f)) if (f.Name == name) { iconFont = name; break; }
            return iconFont;
        }

        /** The end of `s` that fits in `width` x `height` when wrapped, led by "…". */
        static string TailWrapped(Graphics g, string s, Font font, float width, float height, StringFormat fmt)
        {
            Func<string, bool> fits = delegate (string t) { return g.MeasureString(t, font, new SizeF(width, 100000), fmt).Height <= height; };
            if (s.Length == 0 || fits(s)) return s;
            int lo = 1, hi = s.Length - 1;
            while (lo < hi)
            {
                int mid = (lo + hi) / 2;
                if (fits("…" + s.Substring(mid))) hi = mid; else lo = mid + 1;
            }
            if (lo < s.Length && char.IsLowSurrogate(s[lo])) lo++;
            return "…" + s.Substring(Math.Min(lo, s.Length));
        }

        static string ButtonTip(string act)
        {
            if (act == "stop") return "停止本轮";
            if (act == "pause") return "暂停操控";
            if (act == "resume") return "继续操控";
            if (act == "expand") return petExpanded ? "收起详情" : "展开详情";
            if (act == "input") return input != null ? "关闭输入框" : "输入新指令";
            if (act == "close") return "关闭卡片";
            if (act == "send") return "发送指令";
            return "";
        }

        static void RenderPet()
        {
            if (pet == null) return;
            Rectangle work = Rectangle.Empty; float scale = 1f;
            foreach (Dictionary<string, object> d in Screen2.Displays())
            {
                if (work.IsEmpty || (bool)d["primary"])
                {
                    work = new Rectangle((int)d["workX"], (int)d["workY"], (int)d["workWidth"], (int)d["workHeight"]);
                    scale = (int)d["dpi"] / 96f;
                }
            }
            rendered = Key();
            bool dark = DarkTheme();
            Color bg = dark ? Color.FromArgb(petAlpha, 30, 30, 32) : Color.FromArgb(petAlpha, 252, 252, 251);
            Color ink = dark ? Color.FromArgb(244, 243, 241) : Color.FromArgb(31, 30, 29);
            Color muted = dark ? Color.FromArgb(168, 165, 160) : Color.FromArgb(112, 110, 106);
            Color edge = dark ? Color.FromArgb(64, 255, 255, 255) : Color.FromArgb(38, 0, 0, 0);
            Color chip = dark ? Color.FromArgb(64, 63, 66) : Color.FromArgb(236, 234, 230);
            Color chipHover = dark ? Color.FromArgb(92, 86, 82) : Color.FromArgb(224, 214, 206);
            Color chipPress = dark ? Color.FromArgb(110, 96, 88) : Color.FromArgb(212, 198, 188);
            Color field = dark ? Color.FromArgb(50, 50, 52) : Color.White;

            bool isCompact = petSize == "compact";
            bool isDetailed = petSize == "detailed";
            string title = petFinished ? "已完成" : (isCompact && label.Length > 12 ? label.Substring(0, 11) + "…" : label);
            string hoverTip = ButtonTip(hoveredBtn);
            string state = hoverTip.Length > 0 ? hoverTip
                : petFinished ? "" : paused ? (input != null ? "输入指令中…" : "已暂停 · Esc 继续")
                : Typing() ? "你正在操作，已暂停" : (isCompact ? "" : "Esc 暂停");
            // Header buttons, right to left.
            var actions = new List<string>(); var glyphs = new List<string>();
            if (petFinished) { actions.Add("close"); glyphs.Add("\uE711"); }
            else
            {
                actions.Add("stop"); glyphs.Add("\uE71A");
                if (paused) { actions.Add("resume"); glyphs.Add("\uE768"); } else { actions.Add("pause"); glyphs.Add("\uE769"); }
            }
            actions.Add("expand"); glyphs.Add(petExpanded ? "\uE70D" : "\uE70E");
            if (!petFinished) { actions.Add("input"); glyphs.Add("\uE70F"); }

            float s = scale, px = 1.333f * scale;
            int shadow = (int)(14 * s);
            petShadow = shadow;
            float bodyW = (isCompact ? 320f : isDetailed ? 484f : 420f) * s;
            float pad = (isCompact ? 13f : 16f) * s;
            float headH = (isCompact ? 40f : 44f) * s;
            bool showThinking = !isCompact || petExpanded;
            bool showTimeline = petExpanded || isDetailed;
            float replyH = showThinking ? (isDetailed && !petExpanded ? 42f * s : 26f * s) : 0f;
            string progress = petFinished ? "已交还电脑控制" : petThinking.Length > 0 ? "思考 · " + petThinking : "正在操作，等待下一步…";
            if (showThinking && (petExpanded || isDetailed))
            {
                using (var probe = new Bitmap(1, 1))
                using (var pg = Graphics.FromImage(probe))
                using (var pf = new Font("Microsoft YaHei UI", (isCompact ? 9.5f : 10.5f) * 1.333f * scale, FontStyle.Regular, GraphicsUnit.Pixel))
                {
                    float need = pg.MeasureString(progress, pf, new SizeF(bodyW - 2 * pad, 100000), new StringFormat(StringFormat.GenericTypographic)).Height + 6 * scale;
                    float cap = petExpanded ? (isDetailed ? 210f : 172f) * scale : 44f * scale;
                    replyH = Math.Max(26f * scale, Math.Min(cap, need));
                }
            }
            int maxSteps = petExpanded ? (isDetailed ? 8 : 5) : (isDetailed ? 3 : 0);
            int stepRows = showTimeline ? Math.Min(maxSteps, Math.Max(1, petSteps.Count)) : 0;
            float listH = showTimeline ? 10 * s + stepRows * 22 * s : 24 * s;
            float inputH = input != null ? 46 * s : 0;
            float bodyH = headH + replyH + listH + inputH + (isCompact ? 10f : 12f) * s;
            int W = (int)Math.Ceiling(bodyW) + 2 * shadow, H = (int)Math.Ceiling(bodyH) + 2 * shadow;
            if (petAnchor.IsEmpty) petAnchor = new Point(work.Right - (int)(16 * s), work.Bottom - (int)(16 * s));
            int x = petAnchor.X - (int)bodyW - shadow, y = petAnchor.Y - (int)bodyH - shadow;
            y = Math.Max(work.Y - shadow, y);
            petBody = new Rectangle(x + shadow, y + shadow, (int)bodyW, (int)bodyH);

            string glyphFont = IconFont();
            using (var fHead = new Font("Microsoft YaHei UI", 8.5f * px, FontStyle.Bold, GraphicsUnit.Pixel))
            using (var fState = new Font("Microsoft YaHei UI", 8.2f * px, FontStyle.Regular, GraphicsUnit.Pixel))
            using (var fText = new Font("Microsoft YaHei UI", (isCompact ? 9.5f : 10.2f) * px, FontStyle.Regular, GraphicsUnit.Pixel))
            using (var fAct = new Font("Microsoft YaHei UI", 8.5f * px, FontStyle.Regular, GraphicsUnit.Pixel))
            using (var fGlyph = new Font(glyphFont.Length > 0 ? glyphFont : "Segoe UI Symbol", 8.5f * px, FontStyle.Regular, GraphicsUnit.Pixel))
            using (var bmp = new Bitmap(W, H, PixelFormat.Format32bppArgb))
            using (var g = Graphics.FromImage(bmp))
            {
                g.Clear(Color.Transparent);
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.TextRenderingHint = TextRenderingHint.AntiAlias;
                var fmt = new StringFormat(StringFormat.GenericTypographic);
                fmt.FormatFlags |= StringFormatFlags.MeasureTrailingSpaces | StringFormatFlags.NoWrap;
                var wrap = new StringFormat(StringFormat.GenericTypographic);
                wrap.Trimming = StringTrimming.None;
                var center = new StringFormat(); center.Alignment = StringAlignment.Center; center.LineAlignment = StringAlignment.Center;

                var body = new RectangleF(shadow, shadow, bodyW, bodyH);
                float radius = (isCompact ? 15f : 18f) * s;
                for (int i = shadow; i > 0; i--)
                {
                    double f = 1.0 - (double)i / shadow;
                    using (var path = Rounded(RectangleF.Inflate(body, i, i - 2 * s), radius + i))
                    using (var brush = new SolidBrush(Color.FromArgb((int)(16 * f * f), 0, 0, 0))) g.FillPath(brush, path);
                }
                using (var path = Rounded(body, radius))
                {
                    using (var brush = new SolidBrush(bg)) g.FillPath(brush, path);
                    using (var pen = new Pen(petFinished ? Color.FromArgb(145, 46, 160, 67) : edge, Math.Max(1f, s))) g.DrawPath(pen, path);
                }

                // Header: logo, title, state / button hover tooltip, tactile round icon buttons.
                float hy = body.Y + (isCompact ? 8f : 10f) * s, hh = 26 * s;
                float iconSize = 18 * s;
                var iconRect = new RectangleF(body.X + pad, hy + (hh - iconSize) / 2f, iconSize, iconSize);
                Image logo = dark ? icon : (iconLight ?? icon);
                if (petFinished)
                {
                    using (var brush = new SolidBrush(Color.FromArgb(46, 160, 67))) g.FillEllipse(brush, iconRect);
                    using (var b = new SolidBrush(Color.White)) g.DrawString(glyphFont.Length > 0 ? "\uE73E" : "✓", fGlyph, b, iconRect, center);
                }
                else if (logo != null) g.DrawImage(logo, iconRect);
                else using (var brush = new SolidBrush(Accent)) g.FillEllipse(brush, RectangleF.Inflate(iconRect, -3 * s, -3 * s));
                float tx = iconRect.Right + 8 * s;
                SizeF headSize = g.MeasureString(title, fHead, 100000, fmt);
                using (var b = new SolidBrush(ink)) g.DrawString(title, fHead, b, tx, hy + (hh - headSize.Height) / 2f, fmt);
                tx += headSize.Width + 8 * s;

                buttons.Clear();
                float d = (isCompact ? 24f : 26f) * s, bx = body.Right - pad;
                for (int i = 0; i < actions.Count; i++)
                {
                    string act = actions[i];
                    bx -= d;
                    var hitRect = new RectangleF(bx, hy + (hh - d) / 2f, d, d);
                    bool stop = act == "stop";
                    bool on = (act == "input" && input != null) || (act == "resume");
                    bool hover = hoveredBtn == act;
                    bool press = pressedBtn == act;
                    float inflate = press ? -0.8f * s : hover ? 1.1f * s : 0f;
                    var circle = RectangleF.Inflate(hitRect, inflate, inflate);
                    if (hover && stop)
                    {
                        using (var halo = new SolidBrush(Color.FromArgb(65, Accent)))
                            g.FillEllipse(halo, RectangleF.Inflate(circle, 2.6f * s, 2.6f * s));
                    }
                    Color btnFill = stop
                        ? (press ? Color.FromArgb(190, 92, 62) : hover ? AccentHi : Accent)
                        : on
                            ? Color.FromArgb(dark ? (hover ? 145 : 115) : (hover ? 95 : 65), Accent)
                            : (press ? chipPress : hover ? chipHover : chip);
                    using (var brush = new SolidBrush(btnFill)) g.FillEllipse(brush, circle);
                    if (hover && !stop)
                    {
                        using (var ring = new Pen(Color.FromArgb(dark ? 150 : 120, Accent), Math.Max(1f, 1.2f * s)))
                            g.DrawEllipse(ring, circle);
                    }
                    string glyph = glyphFont.Length > 0 ? glyphs[i] : (stop ? "■" : act == "pause" ? "❚❚" : act == "resume" ? "▶" : act == "expand" ? (petExpanded ? "˅" : "˄") : act == "close" ? "✕" : "✎");
                    Color glyphColor = stop ? Color.White : (hover || on) ? (dark ? Color.White : Color.FromArgb(168, 72, 42)) : ink;
                    using (var b = new SolidBrush(glyphColor)) g.DrawString(glyph, fGlyph, b, circle, center);
                    buttons.Add(new KeyValuePair<Rectangle, string>(Rectangle.Round(hitRect), act));
                    bx -= 6 * s;
                }
                if (state.Length > 0)
                {
                    string st = Tail(g, state, fState, Math.Max(0, bx - tx - 4 * s), fmt);
                    SizeF stSize = g.MeasureString(st, fState, 100000, fmt);
                    Color stColor = (hoverTip.Length > 0 || paused) ? Accent : muted;
                    using (var b = new SolidBrush(stColor)) g.DrawString(st, fState, b, tx, hy + (hh - stSize.Height) / 2f, fmt);
                }

                // Reasoning and operations use separate rows throughout.
                float lineW = bodyW - 2 * pad;
                float ry = body.Y + headH;
                if (showThinking)
                {
                    using (var b = new SolidBrush(petThinking.Length > 0 && !petFinished ? ink : muted))
                    {
                        if (petExpanded || isDetailed)
                            g.DrawString(TailWrapped(g, progress, fText, lineW, replyH, wrap), fText, b, new RectangleF(body.X + pad, ry, lineW, replyH), wrap);
                        else
                        {
                            string shown = petThinking.Length > 0 && !petFinished
                                ? "思考 · " + Tail(g, petThinking, fText, lineW - g.MeasureString("思考 · ", fText, 100000, fmt).Width, fmt)
                                : Tail(g, progress, fText, lineW, fmt);
                            SizeF size = g.MeasureString(shown.Length > 0 ? shown : " ", fText, 100000, fmt);
                            g.DrawString(shown, fText, b, body.X + pad, ry + (replyH - size.Height) / 2f, fmt);
                        }
                    }
                }

                // Thinking and the step timeline.
                float ly = ry + replyH;
                if (showTimeline)
                {
                    ly += 4 * s;
                    using (var pen = new Pen(edge, Math.Max(1f, s))) g.DrawLine(pen, body.X + pad, ly, body.Right - pad, ly);
                    ly += 5 * s;
                    int first = Math.Max(0, petSteps.Count - stepRows);
                    for (int i = first; i < petSteps.Count; i++)
                    {
                        bool current = i == petSteps.Count - 1 && !petFinished;
                        float cy = ly + 11 * s;
                        if (current)
                        {
                            using (var halo = new SolidBrush(Color.FromArgb(60, Accent))) g.FillEllipse(halo, body.X + pad, cy - 5 * s, 10 * s, 10 * s);
                            using (var brush = new SolidBrush(Accent)) g.FillEllipse(brush, body.X + pad + 2 * s, cy - 3 * s, 6 * s, 6 * s);
                        }
                        else using (var b = new SolidBrush(Color.FromArgb(46, 160, 67))) g.DrawString(glyphFont.Length > 0 ? "\uE73E" : "✓", fGlyph, b, new RectangleF(body.X + pad - 2 * s, ly, 14 * s, 22 * s), center);
                        string line = Tail(g, petSteps[i], fAct, lineW - 16 * s, fmt);
                        using (var b = new SolidBrush(current ? ink : muted)) g.DrawString(line, fAct, b, body.X + pad + 16 * s, ly + 3 * s, fmt);
                        ly += 22 * s;
                    }
                }
                else
                {
                    string act;
                    if (petFinished) act = petSteps.Count > 0 ? "最后操作 · " + petSteps[petSteps.Count - 1] : "";
                    else if (isCompact) act = petSteps.Count > 0 ? petSteps[petSteps.Count - 1] : "准备操作…";
                    else
                    {
                        var parts = new List<string>();
                        for (int i = Math.Max(0, petSteps.Count - 4); i < petSteps.Count; i++) parts.Add(i < petSteps.Count - 1 ? "✓ " + petSteps[i] : petSteps[i]);
                        act = string.Join("  ›  ", parts);
                    }
                    if (!petFinished) using (var halo = new SolidBrush(Color.FromArgb(55, Accent))) g.FillEllipse(halo, body.X + pad - 2 * s, ly + 6 * s, 10 * s, 10 * s);
                    using (var brush = new SolidBrush(petFinished ? Color.FromArgb(46, 160, 67) : Accent)) g.FillEllipse(brush, body.X + pad, ly + 8 * s, 6 * s, 6 * s);
                    string shown = Tail(g, act, fAct, lineW - 14 * s, fmt);
                    using (var b = new SolidBrush(isCompact ? ink : muted)) g.DrawString(shown, fAct, b, body.X + pad + 14 * s, ly + 3 * s, fmt);
                    ly += 24 * s;
                }

                // The instruction field: the card draws its frame and send button, a real text box sits on top.
                if (input != null)
                {
                    ly += 6 * s;
                    float sendD = 32 * s;
                    var fieldRect = new RectangleF(body.X + pad, ly, lineW - sendD - 8 * s, 34 * s);
                    using (var path = Rounded(fieldRect, 17 * s))
                    {
                        using (var brush = new SolidBrush(field)) g.FillPath(brush, path);
                        using (var pen = new Pen(Color.FromArgb(150, Accent), Math.Max(1f, 1.2f * s))) g.DrawPath(pen, path);
                    }
                    bool sendHover = hoveredBtn == "send";
                    bool sendPress = pressedBtn == "send";
                    var sendHit = new RectangleF(body.Right - pad - sendD, ly + (34 * s - sendD) / 2f, sendD, sendD);
                    var send = RectangleF.Inflate(sendHit, sendPress ? -0.8f * s : sendHover ? 1.1f * s : 0f, sendPress ? -0.8f * s : sendHover ? 1.1f * s : 0f);
                    if (sendHover) using (var halo = new SolidBrush(Color.FromArgb(65, Accent))) g.FillEllipse(halo, RectangleF.Inflate(send, 2.5f * s, 2.5f * s));
                    using (var brush = new SolidBrush(sendPress ? Color.FromArgb(190, 92, 62) : sendHover ? AccentHi : Accent)) g.FillEllipse(brush, send);
                    using (var b = new SolidBrush(Color.White)) g.DrawString(glyphFont.Length > 0 ? "\uE724" : "➤", fGlyph, b, send, center);
                    buttons.Add(new KeyValuePair<Rectangle, string>(Rectangle.Round(sendHit), "send"));
                    var boxRect = new Rectangle(x + (int)(fieldRect.X + 14 * s), y + (int)(fieldRect.Y + 3 * s), (int)(fieldRect.Width - 28 * s), (int)(fieldRect.Height - 6 * s));
                    if (boxRect != inputBounds) { inputBounds = boxRect; input.Place(boxRect); }
                }

                pet.SetBitmap(bmp, new Rectangle(x, y, W, H), 255);
            }
            pet.KeepOnTop();
            if (input != null) Native.SetWindowPos(input.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
        }

        static void RenderPill()
        {
            if (petMode) { RenderPet(); return; }
            if (pill == null) return;
            // The pill lives on the primary display (or the first one).
            Rectangle work = Rectangle.Empty; float scale = 1f;
            foreach (Dictionary<string, object> d in Screen2.Displays())
            {
                if (work.IsEmpty || (bool)d["primary"])
                {
                    work = new Rectangle((int)d["workX"], (int)d["workY"], (int)d["workWidth"], (int)d["workHeight"]);
                    scale = (int)d["dpi"] / 96f;
                }
            }
            string main, sub; string[] actions, captions;
            Content(out main, out sub, out actions, out captions);
            rendered = Key();
            if (sub.Length > 48) sub = sub.Substring(0, 47) + "…";

            float px = 1.333f * scale; // points -> physical pixels
            using (var fMain = new Font("Microsoft YaHei UI", 10f * px, FontStyle.Bold, GraphicsUnit.Pixel))
            using (var fSub = new Font("Microsoft YaHei UI", 9f * px, FontStyle.Regular, GraphicsUnit.Pixel))
            using (var fBtn = new Font("Microsoft YaHei UI", 9f * px, FontStyle.Bold, GraphicsUnit.Pixel))
            using (var measureBmp = new Bitmap(1, 1))
            using (var mg = Graphics.FromImage(measureBmp))
            {
                mg.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                var fmt = StringFormat.GenericTypographic;
                fmt.FormatFlags |= StringFormatFlags.MeasureTrailingSpaces;
                SizeF mainSize = mg.MeasureString(main, fMain, 10000, fmt);
                SizeF subSize = mg.MeasureString(sub, fSub, 10000, fmt);
                float pad = 14 * scale, gap = 11 * scale, iconSize = 24 * scale;
                float height = 40 * scale, btnH = 26 * scale, btnGap = 6 * scale;
                var btnSizes = new SizeF[captions.Length];
                float btnsW = 0;
                for (int i = 0; i < captions.Length; i++)
                {
                    btnSizes[i] = mg.MeasureString(captions[i], fBtn, 10000, fmt);
                    btnsW += btnSizes[i].Width + 22 * scale + (i > 0 ? btnGap : 0);
                }
                float width = pad + iconSize + gap + mainSize.Width + gap + 1 * scale + gap + subSize.Width + gap + btnsW + (pad - 7 * scale);
                int W = (int)Math.Ceiling(width), H = (int)Math.Ceiling(height);
                int x = work.X + (work.Width - W) / 2;
                int y = pillAtBottom ? work.Bottom - H - (int)(18 * scale) : work.Y + (int)(14 * scale);

                using (var bmp = new Bitmap(W, H, PixelFormat.Format32bppArgb))
                using (var g = Graphics.FromImage(bmp))
                {
                    g.Clear(Color.Transparent);
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    var body = new RectangleF(0.5f, 0.5f, W - 1, H - 1);
                    using (var path = Rounded(body, (H - 1) / 2f))
                    {
                        using (var brush = new SolidBrush(Color.FromArgb(242, 31, 30, 29))) g.FillPath(brush, path);
                        using (var pen = new Pen(Color.FromArgb(200, Accent), Math.Max(1f, 1.2f * scale))) g.DrawPath(pen, path);
                    }
                    var iconRect = new RectangleF(pad, (H - iconSize) / 2f, iconSize, iconSize);
                    if (icon != null) g.DrawImage(icon, iconRect);
                    else using (var brush = new SolidBrush(Accent)) g.FillEllipse(brush, RectangleF.Inflate(iconRect, -5 * scale, -5 * scale));
                    float tx = pad + iconSize + gap;
                    using (var b = new SolidBrush(Color.FromArgb(250, 250, 249))) g.DrawString(main, fMain, b, tx, (H - mainSize.Height) / 2f, fmt);
                    tx += mainSize.Width + gap;
                    using (var pen = new Pen(Color.FromArgb(90, 255, 255, 255), Math.Max(1f, scale))) g.DrawLine(pen, tx, H * 0.3f, tx, H * 0.7f);
                    tx += 1 * scale + gap;
                    using (var b = new SolidBrush(Color.FromArgb(175, 172, 168))) g.DrawString(sub, fSub, b, tx, (H - subSize.Height) / 2f, fmt);
                    tx += subSize.Width + gap;
                    buttons.Clear();
                    for (int i = 0; i < captions.Length; i++)
                    {
                        float bw = btnSizes[i].Width + 22 * scale;
                        var btn = new RectangleF(tx, (H - btnH) / 2f, bw, btnH);
                        bool primary = i == 0;
                        using (var path = Rounded(btn, btnH / 2f))
                        using (var brush = new SolidBrush(primary ? Accent : Color.FromArgb(70, 68, 66))) g.FillPath(brush, path);
                        using (var b = new SolidBrush(Color.White)) g.DrawString(captions[i], fBtn, b, btn.X + (bw - btnSizes[i].Width) / 2f, btn.Y + (btnH - btnSizes[i].Height) / 2f, fmt);
                        buttons.Add(new KeyValuePair<Rectangle, string>(Rectangle.Round(btn), actions[i]));
                        tx += bw + btnGap;
                    }
                    pill.SetBitmap(bmp, new Rectangle(x, y, W, H), 255);
                }
                lock (RectLock) pillRect = new Rectangle(x, y, W, H);
            }
            pill.KeepOnTop();
        }

        static void InstallHook()
        {
            if (hook == IntPtr.Zero)
            {
                hookProc = HookCallback;
                hook = Native.SetWindowsHookEx(13, hookProc, Native.GetModuleHandle(null), 0);
            }
            if (mouseHook == IntPtr.Zero)
            {
                mouseHookProc = MouseHookCallback;
                mouseHook = Native.SetWindowsHookEx(14, mouseHookProc, Native.GetModuleHandle(null), 0);
            }
        }

        static void RemoveHook()
        {
            if (hook != IntPtr.Zero)
            {
                Native.UnhookWindowsHookEx(hook);
                hook = IntPtr.Zero;
            }
            if (mouseHook != IntPtr.Zero)
            {
                Native.UnhookWindowsHookEx(mouseHook);
                mouseHook = IntPtr.Zero;
            }
        }

        static bool IsOnOwnUi(int x, int y)
        {
            lock (RectLock)
            {
                if (!pillRect.IsEmpty && pillRect.Contains(x, y)) return true;
                if (pet != null && !pet.Physical.IsEmpty && pet.Physical.Contains(x, y)) return true;
                if (!inputBounds.IsEmpty && inputBounds.Contains(x, y)) return true;
            }
            IntPtr card = CardLayer.Hwnd;
            if (card != IntPtr.Zero && Native.IsWindow(card))
            {
                Native.RECT rc;
                if (Native.GetWindowRect(card, out rc) && x >= rc.Left && x < rc.Right && y >= rc.Top && y < rc.Bottom)
                    return true;
            }
            return false;
        }

        static void RecordUserMouseAsync(string kind, string button, string direction, int x, int y)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    var win = Windows.At(x, y);
                    string exe = win.ContainsKey("exe") ? Convert.ToString(win["exe"]) ?? "" : "";
                    string title = win.ContainsKey("title") ? Convert.ToString(win["title"]) ?? "" : "";
                    string exeLower = exe.ToLowerInvariant();
                    // Clicking the DSH chat window itself is the user reading/chatting, not taking over target apps.
                    if (exeLower == "cu-helper.exe" || exeLower == "deepseek harness.exe") return;
                    string role = "", name = "";
                    bool isPassword = false;
                    if (kind == "click" || kind == "double_click")
                        Uia.DescribeAtPoint(x, y, out role, out name, out isPassword);
                    var data = new Dictionary<string, object>();
                    data["kind"] = kind;
                    if (!string.IsNullOrEmpty(button)) data["button"] = button;
                    if (!string.IsNullOrEmpty(direction)) data["direction"] = direction;
                    data["x"] = x;
                    data["y"] = y;
                    if (exe.Length > 0) data["exe"] = exe;
                    if (title.Length > 0) data["title"] = title.Length > 80 ? title.Substring(0, 80) + "…" : title;
                    if (role.Length > 0) data["role"] = role;
                    if (name.Length > 0) data["name"] = name;
                    if (isPassword) data["password"] = true;
                    Program.EmitDataEvent("user_action", data);
                }
                catch (Exception) { }
            });
        }

        static void RecordUserKeyAsync(int count)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    IntPtr fg = Native.GetForegroundWindow();
                    var win = Windows.Describe(fg);
                    string exe = win.ContainsKey("exe") ? Convert.ToString(win["exe"]) ?? "" : "";
                    string title = win.ContainsKey("title") ? Convert.ToString(win["title"]) ?? "" : "";
                    string exeLower = exe.ToLowerInvariant();
                    if (exeLower == "cu-helper.exe" || exeLower == "deepseek harness.exe") return;
                    string role, name;
                    bool isPassword;
                    Uia.DescribeFocused(out role, out name, out isPassword);
                    var data = new Dictionary<string, object>();
                    data["kind"] = "type";
                    data["keys"] = count;
                    if (exe.Length > 0) data["exe"] = exe;
                    if (title.Length > 0) data["title"] = title.Length > 80 ? title.Substring(0, 80) + "…" : title;
                    if (role.Length > 0) data["role"] = role;
                    if (name.Length > 0) data["name"] = name;
                    if (isPassword) data["password"] = true;
                    Program.EmitDataEvent("user_action", data);
                }
                catch (Exception) { }
            });
        }

        static IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && visible)
            {
                int msg = wParam.ToInt32();
                // Deliberately ignore WM_MOUSEMOVE (0x0200): nudging the mouse never triggers takeover.
                bool isClick = msg == 0x0201 || msg == 0x0204 || msg == 0x0207;
                bool isWheel = msg == 0x020A || msg == 0x020E;
                if (isClick || isWheel)
                {
                    var ms = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.MSLLHOOKSTRUCT));
                    // Ignore synthetic clicks injected by our own SendInput (LLMHF_INJECTED = 0x01, lower IL = 0x02).
                    if ((ms.flags & 0x03) == 0 && ms.dwExtraInfo != Native.Marker && !IsOnOwnUi(ms.pt.X, ms.pt.Y))
                    {
                        int now = Environment.TickCount;
                        lastTyping = now;
                        if (isClick)
                        {
                            string button = msg == 0x0204 ? "right" : msg == 0x0207 ? "middle" : "left";
                            string kind = "click";
                            lock (UserActionLock)
                            {
                                if (button == "left" && unchecked(now - lastClickTick) <= 500
                                    && Math.Abs(ms.pt.X - lastClickX) <= 6 && Math.Abs(ms.pt.Y - lastClickY) <= 6)
                                {
                                    kind = "double_click";
                                    lastClickTick = int.MinValue / 2;
                                }
                                else
                                {
                                    lastClickTick = now;
                                    lastClickX = ms.pt.X;
                                    lastClickY = ms.pt.Y;
                                }
                            }
                            RecordUserMouseAsync(kind, button, "", ms.pt.X, ms.pt.Y);
                        }
                        else
                        {
                            bool shouldEmit = false;
                            lock (UserActionLock)
                            {
                                if (unchecked(now - lastScrollTick) > 600) { lastScrollTick = now; shouldEmit = true; }
                            }
                            if (shouldEmit)
                            {
                                short delta = (short)((ms.mouseData >> 16) & 0xFFFF);
                                string dir = msg == 0x020E ? (delta >= 0 ? "right" : "left") : (delta >= 0 ? "up" : "down");
                                RecordUserMouseAsync("scroll", "", dir, ms.pt.X, ms.pt.Y);
                            }
                        }
                    }
                }
            }
            return Native.CallNextHookEx(mouseHook, nCode, wParam, lParam);
        }

        static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && visible)
            {
                int msg = wParam.ToInt32();
                var kb = (Native.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.KBDLLHOOKSTRUCT));
                // Only physical keys count: our own SendInput sets LLKHF_INJECTED (0x10).
                if ((kb.flags & 0x10) == 0 && !(InputHwnd != IntPtr.Zero && Native.GetForegroundWindow() == InputHwnd))
                {
                    bool down = msg == 0x100 || msg == 0x104;
                    if (kb.vkCode == 0x1B)
                    {
                        // Esc toggles pause and is swallowed, so the focused app
                        // (DeepSeek Harness included) never turns it into "stop".
                        if (down) invoker.BeginInvoke((MethodInvoker)delegate { Press(paused ? "resume" : "pause"); });
                        return new IntPtr(1);
                    }
                    // Modifier-only presses (Shift to switch the IME, Ctrl, Alt, Win)
                    // and synthetic packets are not typing.
                    int vk = (int)kb.vkCode;
                    bool modifier = vk == 0x10 || vk == 0x11 || vk == 0x12 || (vk >= 0xA0 && vk <= 0xA5) || vk == 0x5B || vk == 0x5C || vk == 0x14 || vk == 0xE7 || vk == 0xFF;
                    if (down && !modifier)
                    {
                        // The user is typing: the host waits. Mouse movement is
                        // deliberately ignored (too easy to nudge).
                        int now = Environment.TickCount;
                        lastTyping = now;
                        if (unchecked(now - lastEmit) > 250) { lastEmit = now; Program.EmitEvent("user_input", "vk=0x" + vk.ToString("X2")); }
                        int emitCount = 0;
                        lock (UserActionLock)
                        {
                            keyBurstCount++;
                            if (unchecked(now - lastKeySummaryTick) > 900)
                            {
                                lastKeySummaryTick = now;
                                emitCount = keyBurstCount;
                                keyBurstCount = 0;
                            }
                        }
                        if (emitCount > 0) RecordUserKeyAsync(emitCount);
                    }
                }
            }
            return Native.CallNextHookEx(hook, nCode, wParam, lParam);
        }
    }
}
