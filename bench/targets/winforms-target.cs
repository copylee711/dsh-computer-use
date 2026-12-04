// Self-contained WinForms bench target (C# 5, in-box csc.exe).
// Reports exact physical pixel rects and ground-truth control events to the matrix bench over localhost HTTP.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace CuBenchWinForms
{
    internal static class Program
    {
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

        static string reportUrl = "";
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        static readonly Dictionary<string, Control> Targets = new Dictionary<string, Control>();
        static readonly Dictionary<string, object> State = new Dictionary<string, object>();
        static Form mainForm;

        [STAThread]
        static void Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch (Exception) { }
            for (int i = 0; i + 1 < args.Length; i++)
                if (args[i] == "--report") reportUrl = args[i + 1];

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            mainForm = new Form();
            mainForm.Text = "CU Matrix WinForms";
            mainForm.StartPosition = FormStartPosition.Manual;
            mainForm.Location = new Point(120, 90);
            mainForm.ClientSize = new Size(640, 480);

            var tabs = new TabControl();
            tabs.Location = new Point(16, 14);
            tabs.Size = new Size(608, 450);

            var tabMain = new TabPage("基础控件");
            var tabAlt = new TabPage("第二页签");
            tabs.TabPages.Add(tabMain);
            tabs.TabPages.Add(tabAlt);
            tabs.SelectedIndexChanged += delegate
            {
                State["tab"] = tabs.SelectedIndex == 0 ? "tab-main" : "tab-alt";
                Report("state", "tab-" + tabs.SelectedIndex, 0, 0);
                SendRects();
            };

            var btnOk = new Button();
            btnOk.Name = "btn-ok";
            btnOk.Text = "确认提交";
            btnOk.Location = new Point(20, 20);
            btnOk.Size = new Size(120, 34);
            btnOk.Click += delegate { State["btnOk"] = true; Report("click", "btn-ok", 0, 0); };
            HookMouse(btnOk, "btn-ok");

            var btnSmall = new Button();
            btnSmall.Name = "btn-small";
            btnSmall.Text = "小";
            btnSmall.Location = new Point(160, 26);
            btnSmall.Size = new Size(22, 22);
            btnSmall.Click += delegate { State["btnSmall"] = true; Report("click", "btn-small", 0, 0); };
            HookMouse(btnSmall, "btn-small");

            var chk = new CheckBox();
            chk.Name = "check-1";
            chk.Text = "启用后台校验";
            chk.AutoSize = true;
            chk.Location = new Point(210, 26);
            chk.CheckedChanged += delegate { State["check1"] = chk.Checked; Report("change", "check-1", 0, 0); };
            HookMouse(chk, "check-1");

            var radioA = new RadioButton();
            radioA.Name = "radio-a";
            radioA.Text = "方案甲";
            radioA.AutoSize = true;
            radioA.Checked = true;
            radioA.Location = new Point(20, 72);
            HookMouse(radioA, "radio-a");

            var radioB = new RadioButton();
            radioB.Name = "radio-b";
            radioB.Text = "方案乙";
            radioB.AutoSize = true;
            radioB.Location = new Point(120, 72);
            radioB.CheckedChanged += delegate { if (radioB.Checked) { State["radioB"] = true; Report("change", "radio-b", 0, 0); } };
            HookMouse(radioB, "radio-b");

            var input = new TextBox();
            input.Name = "input-1";
            input.Location = new Point(20, 110);
            input.Size = new Size(340, 28);
            input.TextChanged += delegate { State["input"] = input.Text; Report("input", "input-1", 0, 0); };
            HookMouse(input, "input-1");

            var list = new ListBox();
            list.Name = "list-1";
            list.Location = new Point(20, 152);
            list.Size = new Size(340, 240);
            for (int i = 1; i <= 40; i++) list.Items.Add("WinForms 列表项 " + i);
            list.SelectedIndexChanged += delegate
            {
                State["selected"] = list.SelectedItem != null ? list.SelectedItem.ToString() : "";
                State["topIndex"] = list.TopIndex;
                Report("select", "list-1", 0, 0);
            };
            list.MouseWheel += delegate
            {
                mainForm.BeginInvoke((MethodInvoker)delegate
                {
                    State["topIndex"] = list.TopIndex;
                    Report("scroll", "list-1", 0, 0);
                });
            };
            HookMouse(list, "list-1");

            var altBtn = new Button();
            altBtn.Name = "btn-alt";
            altBtn.Text = "次页按钮";
            altBtn.Location = new Point(24, 24);
            altBtn.Size = new Size(120, 34);
            altBtn.Click += delegate { State["btnAlt"] = true; Report("click", "btn-alt", 0, 0); };
            HookMouse(altBtn, "btn-alt");

            tabMain.Controls.AddRange(new Control[] { btnOk, btnSmall, chk, radioA, radioB, input, list });
            tabAlt.Controls.Add(altBtn);
            mainForm.Controls.Add(tabs);

            Targets["btn-ok"] = btnOk;
            Targets["btn-small"] = btnSmall;
            Targets["check-1"] = chk;
            Targets["radio-b"] = radioB;
            Targets["input-1"] = input;
            Targets["list-1"] = list;
            Targets["tabs"] = tabs;

            mainForm.Shown += delegate
            {
                State["tab"] = "tab-main";
                State["topIndex"] = list.TopIndex;
                SendRects();
                Report("ready", "main", 0, 0);
            };
            mainForm.Move += delegate { SendRects(); };
            mainForm.Resize += delegate { SendRects(); };

            var poll = new Timer();
            poll.Interval = 250;
            poll.Tick += delegate
            {
                object prev;
                int prevTop = State.TryGetValue("topIndex", out prev) ? Convert.ToInt32(prev) : 0;
                if (list.TopIndex != prevTop)
                {
                    State["topIndex"] = list.TopIndex;
                    Report("scroll", "list-1", 0, 0);
                }
            };
            poll.Start();

            Application.Run(mainForm);
        }

        static void HookMouse(Control ctrl, string id)
        {
            ctrl.MouseDown += delegate (object s, MouseEventArgs e)
            {
                Point p = ctrl.PointToScreen(e.Location);
                Report("mousedown", id, p.X, p.Y);
            };
        }

        static void SendRects()
        {
            if (mainForm == null || !mainForm.IsHandleCreated) return;
            var rects = new Dictionary<string, int[]>();
            foreach (var kv in Targets)
            {
                var c = kv.Value;
                if (!c.Visible || !c.IsHandleCreated) continue;
                Point tl = c.PointToScreen(Point.Empty);
                rects[kv.Key] = new int[] { tl.X, tl.Y, c.Width, c.Height };
            }
            var tabs = Targets["tabs"] as TabControl;
            if (tabs != null && tabs.TabCount >= 2 && tabs.IsHandleCreated)
            {
                Rectangle r0 = tabs.GetTabRect(0);
                Point p0 = tabs.PointToScreen(r0.Location);
                rects["tab-main"] = new int[] { p0.X, p0.Y, r0.Width, r0.Height };
                Rectangle r1 = tabs.GetTabRect(1);
                Point p1 = tabs.PointToScreen(r1.Location);
                rects["tab-alt"] = new int[] { p1.X, p1.Y, r1.Width, r1.Height };
            }
            Post(new Dictionary<string, object> {
                { "kind", "rects" },
                { "hwnd", mainForm.Handle.ToInt64() },
                { "title", mainForm.Text },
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
                { "hwnd", mainForm != null && mainForm.IsHandleCreated ? mainForm.Handle.ToInt64() : 0L },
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
