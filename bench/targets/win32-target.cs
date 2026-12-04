// Pure Win32 native HWND bench target (C# 5, in-box csc.exe — ZERO WinForms/WPF wrappers).
// Creates raw Win32 BUTTON / CHECKBOX / EDIT / LISTBOX controls via CreateWindowEx to test
// classic Win32 UIA + WM_SETTEXT/EM_REPLACESEL/BM_CLICK/WM_MOUSEWHEEL coverage.
using System;
using System.Collections.Generic;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

namespace CuBenchWin32
{
    internal static class Program
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct WNDCLASSEX
        {
            public uint cbSize, style;
            public WndProc lpfnWndProc;
            public int cbClsExtra, cbWndExtra;
            public IntPtr hInstance, hIcon, hCursor, hbrBackground;
            public string lpszMenuName, lpszClassName;
            public IntPtr hIconSm;
        }
        [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public POINT pt; }

        delegate IntPtr WndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string lpModuleName);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern ushort RegisterClassEx(ref WNDCLASSEX wc);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr CreateWindowEx(uint exStyle, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
        [DllImport("user32.dll")] static extern bool UpdateWindow(IntPtr hWnd);
        [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
        [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
        [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG msg);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr DefWindowProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] static extern void PostQuitMessage(int code);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr w, string l);
        [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT pt);

        const uint WS_OVERLAPPEDWINDOW = 0x00CF0000, WS_VISIBLE = 0x10000000, WS_CHILD = 0x40000000, WS_BORDER = 0x00800000, WS_VSCROLL = 0x00200000, WS_TABSTOP = 0x00010000;
        const uint BS_PUSHBUTTON = 0x0000, BS_AUTOCHECKBOX = 0x0003, ES_AUTOHSCROLL = 0x0080, LBS_NOTIFY = 0x0001;
        const uint WM_COMMAND = 0x0111, WM_DESTROY = 0x0002, WM_MOVE = 0x0003, WM_SIZE = 0x0005;
        const uint LB_ADDSTRING = 0x0180, LB_GETCURSEL = 0x0188, LB_GETTOPINDEX = 0x018E, BM_GETCHECK = 0x00F0;

        static string reportUrl = "";
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        static readonly Dictionary<string, IntPtr> Controls = new Dictionary<string, IntPtr>();
        static readonly Dictionary<string, object> State = new Dictionary<string, object>();
        static IntPtr mainHwnd;
        static WndProc procDelegate;

        static void Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch (Exception) { }
            for (int i = 0; i + 1 < args.Length; i++)
                if (args[i] == "--report") reportUrl = args[i + 1];

            IntPtr inst = GetModuleHandle(null);
            procDelegate = new WndProc(WndProcImpl);
            var wc = new WNDCLASSEX();
            wc.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX));
            wc.lpfnWndProc = procDelegate;
            wc.hInstance = inst;
            wc.hbrBackground = new IntPtr(6); // COLOR_WINDOW + 1
            wc.lpszClassName = "CuMatrixWin32Class";
            RegisterClassEx(ref wc);

            mainHwnd = CreateWindowEx(0, wc.lpszClassName, "CU Matrix Win32", WS_OVERLAPPEDWINDOW | WS_VISIBLE, 180, 120, 620, 460, IntPtr.Zero, IntPtr.Zero, inst, IntPtr.Zero);

            Controls["btn-ok"] = CreateWindowEx(0, "BUTTON", "确认提交", WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON, 20, 20, 120, 34, mainHwnd, new IntPtr(101), inst, IntPtr.Zero);
            Controls["btn-small"] = CreateWindowEx(0, "BUTTON", "小", WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON, 160, 26, 22, 22, mainHwnd, new IntPtr(102), inst, IntPtr.Zero);
            Controls["check-1"] = CreateWindowEx(0, "BUTTON", "启用后台校验", WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX, 210, 24, 150, 28, mainHwnd, new IntPtr(103), inst, IntPtr.Zero);
            Controls["input-1"] = CreateWindowEx(0x200, "EDIT", "", WS_CHILD | WS_VISIBLE | WS_BORDER | WS_TABSTOP | ES_AUTOHSCROLL, 20, 74, 340, 28, mainHwnd, new IntPtr(104), inst, IntPtr.Zero);
            IntPtr list = CreateWindowEx(0x200, "LISTBOX", "", WS_CHILD | WS_VISIBLE | WS_BORDER | WS_VSCROLL | LBS_NOTIFY, 20, 118, 340, 240, mainHwnd, new IntPtr(105), inst, IntPtr.Zero);
            Controls["list-1"] = list;
            for (int i = 1; i <= 40; i++) SendMessage(list, LB_ADDSTRING, IntPtr.Zero, "Win32 列表项 " + i);

            ShowWindow(mainHwnd, 5);
            UpdateWindow(mainHwnd);
            SendRects();
            Report("ready", "main", 0, 0);

            MSG msg;
            while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
            {
                TranslateMessage(ref msg);
                DispatchMessage(ref msg);
            }
        }

        static IntPtr WndProcImpl(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam)
        {
            if (msg == WM_COMMAND)
            {
                int id = wParam.ToInt32() & 0xFFFF;
                int code = (wParam.ToInt32() >> 16) & 0xFFFF;
                POINT pt;
                GetCursorPos(out pt);
                if (id == 101) { State["btnOk"] = true; Report("click", "btn-ok", pt.X, pt.Y); }
                else if (id == 102) { State["btnSmall"] = true; Report("click", "btn-small", pt.X, pt.Y); }
                else if (id == 103)
                {
                    bool chk = SendMessage(Controls["check-1"], BM_GETCHECK, IntPtr.Zero, IntPtr.Zero).ToInt32() != 0;
                    State["check1"] = chk;
                    Report("change", "check-1", pt.X, pt.Y);
                }
                else if (id == 104 && code == 0x0300) // EN_CHANGE
                {
                    var sb = new StringBuilder(512);
                    GetWindowText(Controls["input-1"], sb, sb.Capacity);
                    State["input"] = sb.ToString();
                    Report("input", "input-1", 0, 0);
                }
                else if (id == 105 && code == 1) // LBN_SELCHANGE
                {
                    int sel = SendMessage(Controls["list-1"], LB_GETCURSEL, IntPtr.Zero, IntPtr.Zero).ToInt32();
                    int top = SendMessage(Controls["list-1"], LB_GETTOPINDEX, IntPtr.Zero, IntPtr.Zero).ToInt32();
                    State["selectedIndex"] = sel;
                    State["topIndex"] = top;
                    Report("select", "list-1", pt.X, pt.Y);
                }
            }
            else if (msg == WM_MOVE || msg == WM_SIZE)
            {
                if (mainHwnd != IntPtr.Zero) SendRects();
            }
            else if (msg == WM_DESTROY)
            {
                PostQuitMessage(0);
            }
            return DefWindowProc(hWnd, msg, wParam, lParam);
        }

        static void SendRects()
        {
            var rects = new Dictionary<string, int[]>();
            foreach (var kv in Controls)
            {
                RECT rc;
                if (GetWindowRect(kv.Value, out rc))
                    rects[kv.Key] = new int[] { rc.Left, rc.Top, rc.Right - rc.Left, rc.Bottom - rc.Top };
            }
            if (Controls.ContainsKey("list-1"))
                State["topIndex"] = SendMessage(Controls["list-1"], LB_GETTOPINDEX, IntPtr.Zero, IntPtr.Zero).ToInt32();
            Post(new Dictionary<string, object> {
                { "kind", "rects" },
                { "hwnd", mainHwnd.ToInt64() },
                { "title", "CU Matrix Win32" },
                { "rects", rects },
                { "state", new Dictionary<string, object>(State) },
            });
        }

        static void Report(string kind, string target, int x, int y)
        {
            Post(new Dictionary<string, object> {
                { "kind", kind },
                { "target", target },
                { "x", x },
                { "y", y },
                { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() },
                { "hwnd", mainHwnd.ToInt64() },
                { "state", new Dictionary<string, object>(State) },
            });
        }

        static void Post(Dictionary<string, object> payload)
        {
            if (string.IsNullOrEmpty(reportUrl)) return;
            try
            {
                byte[] bytes = Encoding.UTF8.GetBytes(Json.Serialize(payload));
                var req = (HttpWebRequest)WebRequest.Create(reportUrl);
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Timeout = 1000;
                using (var s = req.GetRequestStream()) s.Write(bytes, 0, bytes.Length);
                using (var resp = req.GetResponse()) { }
            }
            catch (Exception) { }
        }
    }
}
