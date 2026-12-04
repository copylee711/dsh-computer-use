// Self-drawn Canvas bench target (C# 5, in-box csc.exe).
// Renders custom buttons, list rows and small icons purely via GDI+ with ZERO child UIA controls,
// simulating game/canvas/custom-drawn apps (tests OCR target lookup, zoom ruler & physical click accuracy).
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace CuBenchCanvas
{
    internal sealed class HitBox
    {
        public string Id;
        public string Label;
        public Rectangle Rect;
        public Color Fill;
    }

    internal sealed class CanvasSurface : Control
    {
        public readonly List<HitBox> Boxes = new List<HitBox>();
        public string ActiveId = "";
        public event Action<string, int, int> BoxClicked;
        public event Action<int> WheelMoved;

        public CanvasSurface()
        {
            DoubleBuffered = true;
            BackColor = Color.FromArgb(246, 248, 252);
            Font = new Font("Microsoft YaHei UI", 10f);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            var g = e.Graphics;
            g.Clear(BackColor);
            using (var border = new Pen(Color.FromArgb(180, 192, 210), 1f))
            using (var activeBorder = new Pen(Color.FromArgb(37, 99, 235), 2f))
            using (var textBrush = new SolidBrush(Color.FromArgb(24, 32, 48)))
            {
                foreach (var b in Boxes)
                {
                    using (var fill = new SolidBrush(b.Id == ActiveId ? Color.FromArgb(219, 234, 254) : b.Fill))
                        g.FillRectangle(fill, b.Rect);
                    g.DrawRectangle(b.Id == ActiveId ? activeBorder : border, b.Rect);
                    var fmt = new StringFormat();
                    fmt.Alignment = StringAlignment.Center;
                    fmt.LineAlignment = StringAlignment.Center;
                    g.DrawString(b.Label, Font, textBrush, b.Rect, fmt);
                }
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            Point sp = PointToScreen(e.Location);
            string hit = "canvas-bg";
            foreach (var b in Boxes)
            {
                if (b.Rect.Contains(e.Location)) { hit = b.Id; ActiveId = b.Id; break; }
            }
            Invalidate();
            if (BoxClicked != null) BoxClicked(hit, sp.X, sp.Y);
        }

        protected override void OnMouseWheel(MouseEventArgs e)
        {
            base.OnMouseWheel(e);
            if (WheelMoved != null) WheelMoved(e.Delta);
        }
    }

    internal static class Program
    {
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

        static string reportUrl = "";
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        static readonly Dictionary<string, object> State = new Dictionary<string, object>();
        static Form mainForm;
        static CanvasSurface surface;
        static int scrollTotal;

        [STAThread]
        static void Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch (Exception) { }
            for (int i = 0; i + 1 < args.Length; i++)
                if (args[i] == "--report") reportUrl = args[i + 1];

            mainForm = new Form();
            mainForm.Text = "CU Matrix Canvas";
            mainForm.StartPosition = FormStartPosition.Manual;
            mainForm.Location = new Point(160, 110);
            mainForm.ClientSize = new Size(620, 440);

            surface = new CanvasSurface();
            surface.Dock = DockStyle.Fill;
            surface.Boxes.Add(new HitBox { Id = "btn-save", Label = "保存报告", Rect = new Rectangle(24, 24, 130, 38), Fill = Color.White });
            surface.Boxes.Add(new HitBox { Id = "btn-export", Label = "导出文件", Rect = new Rectangle(174, 24, 130, 38), Fill = Color.White });
            surface.Boxes.Add(new HitBox { Id = "btn-small", Label = "+", Rect = new Rectangle(328, 32, 20, 20), Fill = Color.White });
            string[] rows = new string[] { "群助手", "概率论课程群", "我的手机", "物理实验小组", "通知公告" };
            for (int i = 0; i < rows.Length; i++)
            {
                surface.Boxes.Add(new HitBox
                {
                    Id = "row-" + i,
                    Label = rows[i],
                    Rect = new Rectangle(24, 92 + i * 54, 260, 46),
                    Fill = Color.White,
                });
            }
            surface.BoxClicked += delegate (string id, int x, int y)
            {
                State["lastHit"] = id;
                State["hit_" + id] = true;
                Report("mousedown", id, x, y);
            };
            surface.WheelMoved += delegate (int delta)
            {
                scrollTotal += delta;
                State["scroll"] = scrollTotal;
                Report("scroll", "canvas", 0, 0);
            };
            mainForm.Controls.Add(surface);

            mainForm.Shown += delegate
            {
                SendRects();
                Report("ready", "main", 0, 0);
            };
            mainForm.Move += delegate { SendRects(); };
            mainForm.Resize += delegate { SendRects(); };
            Application.Run(mainForm);
        }

        static void SendRects()
        {
            if (mainForm == null || !surface.IsHandleCreated) return;
            var rects = new Dictionary<string, int[]>();
            foreach (var b in surface.Boxes)
            {
                Point tl = surface.PointToScreen(b.Rect.Location);
                rects[b.Id] = new int[] { tl.X, tl.Y, b.Rect.Width, b.Rect.Height };
            }
            Point stl = surface.PointToScreen(Point.Empty);
            rects["canvas"] = new int[] { stl.X, stl.Y, surface.Width, surface.Height };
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
