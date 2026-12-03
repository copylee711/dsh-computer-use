// Collaboration layers on top of the overlay (C# 5):
//  - Sketch: the person circles things on screen and adds a note; the strokes go to the agent.
//  - Callout: the agent circles something for the person (a hand-drawn ring with a note).

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Threading;
using System.Windows.Forms;

namespace DshComputerUse
{
    /** The full-screen ink layer: unlike the overlay's other layers it takes the mouse. */
    internal class SketchForm : LayeredForm
    {
        public SketchForm() : base(false) { Cursor = Cursors.Cross; }
    }

    internal static partial class Overlay
    {
        // ------------------------------------------------------------ sketch

        static SketchForm sketch;
        static Bitmap sketchBmp;
        static Rectangle sketchBounds;
        static readonly List<List<Point>> strokes = new List<List<Point>>();
        static List<Point> liveStroke;
        /** Parallel to strokes: drawn with the no-go pen (an area the agent must not touch). */
        static readonly List<bool> strokeNoGo = new List<bool>();
        static bool noGoPen;
        static readonly Color NoGoRed = Color.FromArgb(214, 64, 69);
        static bool pausedBySketch;
        static IntPtr beforeSketch = IntPtr.Zero;
        static InputBox sketchNote;
        static Rectangle sketchPanel, sketchField;
        static readonly List<KeyValuePair<Rectangle, string>> sketchButtons = new List<KeyValuePair<Rectangle, string>>();
        static string sketchHover = "";
        static bool sketchDirty;
        static System.Windows.Forms.Timer sketchTimer;
        static float sketchScale = 1f;

        public static bool SketchOpen { get { return sketch != null; } }

        /** The host asked for the ink layer (for example from a slash command). */
        public static void OpenSketchFromHost()
        {
            if (thread == null) return;
            Ui(delegate { if (visible) OpenSketch(); });
        }

        /** Presses a card button as if clicked (scripted demos and tests; physical Esc is the user's own path). */
        public static void PressFromHost(string action)
        {
            if (thread == null) return;
            if (action != "resume" && action != "pause" && action != "sketch" && action != "expand" && action != "demo") throw new Exception("overlay_press: unsupported action " + action);
            Ui(delegate { if (visible) Press(action); });
        }

        /** Draws sent strokes (screen px) into a captured bitmap whose top-left is `origin`, so the agent sees them. */
        public static void PaintInk(Graphics g, List<List<Point>> ink, Point origin, HashSet<int> noGo)
        {
            if (ink.Count == 0 || ink[0].Count == 0) return;
            Rectangle area; float s;
            MonitorAt(ink[0][0].X, ink[0][0].Y, out s, out area);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
            for (int i = 0; i < ink.Count; i++)
            {
                if (ink[i].Count == 0) continue;
                bool red = noGo != null && noGo.Contains(i);
                DrawStroke(g, ink[i], origin, s, red ? NoGoRed : Accent, 4.5f * s);
                var first = ink[i][0];
                NumberBadge(g, i + 1, new PointF(first.X - origin.X - 16f * s, first.Y - origin.Y - 16f * s), s, red ? NoGoRed : Accent);
            }
        }

        /** Opens the ink layer (pausing the agent, so its input cannot cross the strokes). */
        static void OpenSketch()
        {
            if (sketch != null || petFinished) return;
            barMenu = false;
            if (input != null) CloseInput(false);
            beforeSketch = Native.GetForegroundWindow();
            if (!paused) { paused = true; pausedBySketch = true; HideMark(); RestoreSystemCursor(false); Program.EmitEvent("pause", "sketch"); }
            strokes.Clear(); strokeNoGo.Clear(); noGoPen = false; liveStroke = null; sketchHover = "";
            sketchBounds = SystemInformation.VirtualScreen;
            Rectangle area; float s;
            Native.POINT cp; Native.GetCursorPos(out cp);
            MonitorAt(petAnchor.IsEmpty ? cp.X : petAnchor.X, petAnchor.IsEmpty ? cp.Y : petAnchor.Y, out s, out area);
            sketchScale = s;
            var work = Screen.FromPoint(new Point(area.X + area.Width / 2, area.Y + area.Height / 2)).WorkingArea;
            int pw = (int)Math.Min(work.Width - 40 * s, 720 * s), ph = (int)(56 * s);
            sketchPanel = new Rectangle(work.X + (work.Width - pw) / 2, work.Bottom - ph - (int)(28 * s), pw, ph);
            sketchBmp = new Bitmap(sketchBounds.Width, sketchBounds.Height, PixelFormat.Format32bppArgb);
            sketch = new SketchForm();
            sketch.MouseDown += SketchDown;
            sketch.MouseMove += SketchMove;
            sketch.MouseUp += SketchUp;
            sketch.Show();
            RenderSketch();
            sketch.SetBitmap(sketchBmp, sketchBounds, 255);
            sketch.KeepOnTop();

            bool dark = true;
            float px = 1.333f * s;
            sketchNote = new InputBox(new Font("Microsoft YaHei UI", 10f * px, FontStyle.Regular, GraphicsUnit.Pixel),
                dark ? Color.FromArgb(52, 51, 49) : Color.White, dark ? Color.FromArgb(244, 243, 241) : Color.FromArgb(31, 30, 29),
                "圈出来，再写一句要 AI 怎么做（Enter 发送）");
            sketchNote.Submitted += delegate (string t) { SendSketch(t); };
            sketchNote.Cancelled += delegate { CloseSketch(false); };
            sketchNote.Place(Rectangle.Inflate(sketchField, -(int)(12 * s), -(int)(6 * s)));
            sketchNote.Show();
            InputHwnd = sketchNote.Handle;
            var handle = sketchNote.Handle;
            ThreadPool.QueueUserWorkItem(delegate
            {
                try { Windows.Focus(handle); } catch (Exception) { }
                try { invoker.BeginInvoke((MethodInvoker)delegate { if (sketchNote != null) sketchNote.Box.Focus(); }); } catch (Exception) { }
            });
            if (sketchTimer == null)
            {
                sketchTimer = new System.Windows.Forms.Timer();
                sketchTimer.Interval = 16;
                sketchTimer.Tick += delegate { if (sketch != null && sketchDirty) { sketchDirty = false; RenderSketch(); sketch.SetBitmap(sketchBmp, sketchBounds, 255); } };
            }
            sketchTimer.Start();
            if (visible) RenderPill();
        }

        static Point ToLayer(Point screen) { return new Point(screen.X - sketchBounds.X, screen.Y - sketchBounds.Y); }

        static string SketchHit(Point screen)
        {
            foreach (var b in sketchButtons) if (b.Key.Contains(screen)) return b.Value;
            return "";
        }

        static void SketchDown(object sender, MouseEventArgs e)
        {
            var p = new Point(e.X + sketchBounds.X, e.Y + sketchBounds.Y);
            if (e.Button == MouseButtons.Right) { SketchAction("undo"); return; }
            if (e.Button != MouseButtons.Left) return;
            if (sketchPanel.Contains(p))
            {
                string hit = SketchHit(p);
                if (hit.Length > 0) SketchAction(hit);
                else if (sketchNote != null) sketchNote.Box.Focus();
                return;
            }
            liveStroke = new List<Point> { p };
            strokes.Add(liveStroke);
            strokeNoGo.Add(noGoPen);
            sketchDirty = true;
        }

        static void SketchMove(object sender, MouseEventArgs e)
        {
            var p = new Point(e.X + sketchBounds.X, e.Y + sketchBounds.Y);
            if (liveStroke != null)
            {
                var last = liveStroke[liveStroke.Count - 1];
                if (Math.Abs(last.X - p.X) + Math.Abs(last.Y - p.Y) >= 2) { liveStroke.Add(p); sketchDirty = true; }
                return;
            }
            string hover = SketchHit(p);
            if (hover != sketchHover) { sketchHover = hover; sketchDirty = true; }
            sketch.Cursor = sketchPanel.Contains(p) ? (hover.Length > 0 ? Cursors.Hand : Cursors.Default) : Cursors.Cross;
        }

        static void SketchUp(object sender, MouseEventArgs e)
        {
            if (liveStroke == null) return;
            // A click without a drag is a dot: keep it, so "this one" can be a single tap.
            liveStroke = null;
            sketchDirty = true;
            if (sketchNote != null) sketchNote.Box.Focus();
        }

        static void SketchAction(string act)
        {
            if (act == "undo") { if (strokes.Count > 0) { strokes.RemoveAt(strokes.Count - 1); strokeNoGo.RemoveAt(strokeNoGo.Count - 1); } liveStroke = null; sketchDirty = true; }
            else if (act == "clear") { strokes.Clear(); strokeNoGo.Clear(); liveStroke = null; sketchDirty = true; }
            else if (act == "nogo") { noGoPen = !noGoPen; sketchDirty = true; if (sketchNote != null) sketchNote.Box.Focus(); }
            else if (act == "cancel") CloseSketch(false);
            else if (act == "send") SendSketch(sketchNote != null ? sketchNote.Box.Text : "");
        }

        static void SendSketch(string note)
        {
            note = (note ?? "").Trim();
            if (note.Length == 0 && strokes.Count == 0) { CloseSketch(false); return; }
            var list = new List<object>();
            foreach (var st in strokes)
            {
                var flat = new List<object>();
                foreach (var p in st) { flat.Add(p.X); flat.Add(p.Y); }
                list.Add(flat);
            }
            var data = new Dictionary<string, object>();
            data["note"] = note;
            data["strokes"] = list;
            var noGo = new List<object>();
            for (int i = 0; i < strokeNoGo.Count; i++) if (strokeNoGo[i]) noGo.Add(i);
            data["nogo"] = noGo;
            // The feedback first, then the resume: the host holds the agent from the first event
            // until it has the note and the no-go zones, so nothing runs in between.
            Program.EmitDataEvent("sketch", data);
            CloseSketch(true);
        }

        /** sent: the strokes go to the agent, so it resumes even if the person had paused it first. */
        static void CloseSketch(bool sent)
        {
            if (sketch == null) return;
            if (sketchTimer != null) sketchTimer.Stop();
            var layer = sketch; sketch = null;
            var note = sketchNote; sketchNote = null;
            InputReturnsTo = beforeSketch;
            InputHwnd = IntPtr.Zero;
            if (note != null) note.Close();
            layer.Close();
            if (sketchBmp != null) { sketchBmp.Dispose(); sketchBmp = null; }
            strokes.Clear(); strokeNoGo.Clear(); liveStroke = null; sketchButtons.Clear();
            if (paused && (pausedBySketch || sent))
            {
                paused = false; handoff = "";
                if (visible && clickTargetEnabled && !petFinished) { ApplyCustomCursor(); Native.POINT cp; if (Native.GetCursorPos(out cp)) ShowRestingMarkOnUi(cp.X, cp.Y); }
                Program.EmitEvent("resume", "sketch");
            }
            pausedBySketch = false;
            var target = beforeSketch; beforeSketch = IntPtr.Zero;
            if (target != IntPtr.Zero && Native.IsWindow(target))
                ThreadPool.QueueUserWorkItem(delegate { try { Windows.Focus(target); } catch (Exception) { } });
            if (visible) RenderPill();
        }

        static void DrawStroke(Graphics g, List<Point> st, Point origin, float s, Color color, float width)
        {
            if (st.Count == 0) return;
            var pts = new PointF[st.Count];
            for (int i = 0; i < st.Count; i++) pts[i] = new PointF(st[i].X - origin.X, st[i].Y - origin.Y);
            if (pts.Length == 1)
            {
                float r = width * 0.9f;
                using (var halo = new SolidBrush(Color.FromArgb(150, 255, 255, 255))) g.FillEllipse(halo, pts[0].X - r - 2 * s, pts[0].Y - r - 2 * s, 2 * r + 4 * s, 2 * r + 4 * s);
                using (var b = new SolidBrush(color)) g.FillEllipse(b, pts[0].X - r, pts[0].Y - r, 2 * r, 2 * r);
                return;
            }
            using (var halo = new Pen(Color.FromArgb(150, 255, 255, 255), width + 4f * s))
            using (var pen = new Pen(color, width))
            {
                foreach (var p in new[] { halo, pen }) { p.StartCap = LineCap.Round; p.EndCap = LineCap.Round; p.LineJoin = LineJoin.Round; }
                if (pts.Length > 2) { g.DrawCurve(halo, pts, 0.4f); g.DrawCurve(pen, pts, 0.4f); }
                else { g.DrawLines(halo, pts); g.DrawLines(pen, pts); }
            }
        }

        static void NumberBadge(Graphics g, int n, PointF c, float s, Color ring)
        {
            float r = 11f * s;
            using (var b = new SolidBrush(Color.FromArgb(31, 30, 29))) g.FillEllipse(b, c.X - r, c.Y - r, 2 * r, 2 * r);
            using (var p = new Pen(ring, 2f * s)) g.DrawEllipse(p, c.X - r, c.Y - r, 2 * r, 2 * r);
            using (var f = new Font("Microsoft YaHei UI", 11f * s, FontStyle.Bold, GraphicsUnit.Pixel))
            using (var fmt = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
            using (var b = new SolidBrush(Color.White))
                g.DrawString(n.ToString(), f, b, new RectangleF(c.X - r, c.Y - r + 0.5f * s, 2 * r, 2 * r), fmt);
        }

        static void RenderSketch()
        {
            float s = sketchScale;
            var o = sketchBounds.Location;
            using (var g = Graphics.FromImage(sketchBmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                g.CompositingMode = CompositingMode.SourceCopy;
                // A faint veil: it tells "drawing mode" and keeps every pixel hit-testable (alpha 0 would click through).
                g.Clear(Color.FromArgb(28, 20, 16, 12));
                g.CompositingMode = CompositingMode.SourceOver;
                foreach (var scr in Screen.AllScreens)
                {
                    var r = scr.Bounds; r.Offset(-o.X, -o.Y);
                    using (var p = new Pen(Color.FromArgb(200, Accent), 3f * s)) g.DrawRectangle(p, r.X + 1.5f * s, r.Y + 1.5f * s, r.Width - 3f * s, r.Height - 3f * s);
                }
                for (int i = 0; i < strokes.Count; i++)
                {
                    Color ink = strokeNoGo[i] ? NoGoRed : Accent;
                    DrawStroke(g, strokes[i], o, s, ink, 4.5f * s);
                    var first = strokes[i][0];
                    NumberBadge(g, i + 1, new PointF(first.X - o.X - 16f * s, first.Y - o.Y - 16f * s), s, ink);
                }

                // The panel: hint, note field, undo / clear / cancel / send.
                var panel = new RectangleF(sketchPanel.X - o.X, sketchPanel.Y - o.Y, sketchPanel.Width, sketchPanel.Height);
                DrawSoftShadow(g, panel, panel.Height / 2f, 6f * s, 18f * s, 0.35);
                using (var path = Rounded(panel, panel.Height / 2f)) using (var b = new SolidBrush(Color.FromArgb(245, 31, 30, 29))) g.FillPath(b, path);
                using (var path = Rounded(panel, panel.Height / 2f)) using (var p = new Pen(Color.FromArgb(60, 255, 255, 255), 1f)) g.DrawPath(p, path);
                sketchButtons.Clear();
                float cy = panel.Y + panel.Height / 2f;
                BarIcon(g, "ink", new PointF(panel.X + 26f * s, cy), 16f * s, Accent);
                using (var f = new Font("Microsoft YaHei UI", 10.5f * s * 1.333f, FontStyle.Regular, GraphicsUnit.Pixel))
                using (var fb = new Font("Microsoft YaHei UI", 10.5f * s * 1.333f, FontStyle.Bold, GraphicsUnit.Pixel))
                using (var fmt = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                {
                    string[][] acts = { new[] { "send", "发送" }, new[] { "cancel", "取消" }, new[] { "clear", "清除" }, new[] { "undo", "撤销" }, new[] { "nogo", "禁区笔" } };
                    float bx = panel.Right - 10f * s;
                    foreach (var a in acts)
                    {
                        bool primary = a[0] == "send";
                        bool toggle = a[0] == "nogo";
                        float bw = (primary ? 64f : toggle ? 74f : 52f) * s, bh = 34f * s;
                        bx -= bw;
                        var r = new RectangleF(bx, cy - bh / 2f, bw, bh);
                        bool hover = sketchHover == a[0];
                        bool disabled = (a[0] == "undo" || a[0] == "clear") && strokes.Count == 0;
                        using (var path = Rounded(r, bh / 2f))
                        {
                            if (primary) using (var b = new SolidBrush(hover ? AccentHi : Accent)) g.FillPath(b, path);
                            else if (toggle && noGoPen) using (var b = new SolidBrush(NoGoRed)) g.FillPath(b, path);
                            else if (toggle) using (var p = new Pen(Color.FromArgb(hover ? 255 : 180, NoGoRed), 1.5f * s)) g.DrawPath(p, path);
                            else if (hover && !disabled) using (var b = new SolidBrush(Color.FromArgb(36, 255, 255, 255))) g.FillPath(b, path);
                        }
                        Color ink = toggle ? (noGoPen ? Color.White : Color.FromArgb(240, 150, 150)) : primary ? Color.White : disabled ? Color.FromArgb(110, 244, 243, 241) : Color.FromArgb(232, 230, 226);
                        using (var b = new SolidBrush(ink)) g.DrawString(a[1], primary ? fb : f, b, r, fmt);
                        if (!disabled) sketchButtons.Add(new KeyValuePair<Rectangle, string>(Rectangle.Round(new RectangleF(r.X + o.X, r.Y + o.Y, r.Width, r.Height)), a[0]));
                        bx -= 4f * s;
                    }
                    var field = new RectangleF(panel.X + 46f * s, cy - 19f * s, bx - 6f * s - (panel.X + 46f * s), 38f * s);
                    using (var path = Rounded(field, 19f * s)) using (var b = new SolidBrush(Color.FromArgb(255, 52, 51, 49))) g.FillPath(b, path);
                    sketchField = Rectangle.Round(new RectangleF(field.X + o.X, field.Y + o.Y, field.Width, field.Height));

                    // The hint above the panel.
                    string hint = noGoPen
                        ? "禁区笔：圈出的区域 AI 本轮不会点击、输入或滚动 · 再点「禁区笔」换回普通笔"
                        : strokes.Count == 0
                        ? "按住鼠标圈出要 AI 看的地方 · 右键撤销上一笔 · Esc 取消"
                        : "已圈 " + strokes.Count + " 处 · 备注里可以写「圈 1」「圈 2」 · Enter 发送";
                    using (var fs = new Font("Microsoft YaHei UI", 9.5f * s * 1.333f, FontStyle.Regular, GraphicsUnit.Pixel))
                    {
                        var sz = g.MeasureString(hint, fs);
                        var chip = new RectangleF(panel.X + (panel.Width - sz.Width - 28f * s) / 2f, panel.Y - 12f * s - 30f * s, sz.Width + 28f * s, 30f * s);
                        using (var path = Rounded(chip, 15f * s)) using (var b = new SolidBrush(Color.FromArgb(225, 31, 30, 29))) g.FillPath(b, path);
                        using (var b = new SolidBrush(Color.FromArgb(232, 230, 226))) g.DrawString(hint, fs, b, chip, fmt);
                    }
                }
            }
        }

        // ----------------------------------------------------------- callout

        static LayeredForm callout;
        static Rectangle calloutTarget;
        static string calloutText = "";
        static DateTime calloutStart, calloutUntil;
        static System.Windows.Forms.Timer calloutTimer;
        /** The text the paused bar shows while the agent waits for the person (set with a callout's wait). */
        static string handoff = "";

        /** Circle a screen rectangle (physical px) with a note for the person; holdMs 0 = until cleared. */
        public static void Callout(int x, int y, int w, int h, string text, int holdMs)
        {
            Ensure();
            Ui(delegate
            {
                calloutTarget = new Rectangle(x, y, Math.Max(8, w), Math.Max(8, h));
                calloutText = text ?? "";
                calloutStart = DateTime.UtcNow;
                calloutUntil = holdMs > 0 ? calloutStart.AddMilliseconds(holdMs) : DateTime.MaxValue;
                if (callout == null) { callout = new LayeredForm(true); callout.Show(); }
                if (calloutTimer == null)
                {
                    calloutTimer = new System.Windows.Forms.Timer();
                    calloutTimer.Interval = 16;
                    calloutTimer.Tick += delegate { CalloutTick(); };
                }
                calloutTimer.Start();
                CalloutTick();
            });
        }

        public static void ClearCallout()
        {
            if (thread == null) return;
            Ui(delegate { CloseCallout(); });
        }

        static void CloseCallout()
        {
            if (calloutTimer != null) calloutTimer.Stop();
            if (callout != null) { callout.Close(); callout = null; }
        }

        /** Hold the agent until the person continues, with the bar saying what they should do. */
        public static void SetHandoff(string text)
        {
            if (thread == null) return;
            Ui(delegate
            {
                handoff = text ?? "";
                if (handoff.Length > 0 && !paused) { paused = true; HideMark(); RestoreSystemCursor(false); }
                if (visible) RenderPill();
            });
        }

        static void CalloutTick()
        {
            if (callout == null) return;
            var now = DateTime.UtcNow;
            if (now >= calloutUntil) { CloseCallout(); return; }
            double t = (now - calloutStart).TotalSeconds;
            Rectangle area; float s;
            MonitorAt(calloutTarget.X + calloutTarget.Width / 2, calloutTarget.Y + calloutTarget.Height / 2, out s, out area);
            int cx, cy;
            using (var bmp = DrawCallout(calloutTarget, calloutText, s, area, t, out cx, out cy))
            {
                callout.SetBitmap(bmp, new Rectangle(cx, cy, bmp.Width, bmp.Height), 255);
                callout.SetCapturable(!ExcludeFromCapture);
                callout.KeepOnTop();
            }
            // Draw in, then breathe slowly so it stays noticeable without flickering.
            if (t > 0.9) calloutTimer.Interval = 50;
            else calloutTimer.Interval = 16;
        }

        /** A hand-drawn ring around the target that draws itself in, and a note bubble beside it. */
        static Bitmap DrawCallout(Rectangle target, string text, float s, Rectangle monitor, double t, out int ox, out int oy)
        {
            float pad = 12f * s;
            float rx = target.Width / 2f + pad + 6f * s, ry = target.Height / 2f + pad;
            // Wide flat targets get a rounder ring than a pure ellipse would give.
            rx = Math.Max(rx, ry * 1.15f); ry = Math.Max(ry, Math.Min(rx * 0.45f, ry + 14f * s));
            float ccx = target.X + target.Width / 2f, ccy = target.Y + target.Height / 2f;
            using (var mf = new Font("Microsoft YaHei UI", 10.5f * s * 1.333f, FontStyle.Bold, GraphicsUnit.Pixel))
            {
                SizeF textSize;
                float maxW = 360f * s;
                using (var probe = new Bitmap(1, 1)) using (var pg = Graphics.FromImage(probe)) textSize = text.Length > 0 ? pg.MeasureString(text, mf, (int)maxW) : SizeF.Empty;
                float bw = textSize.Width + 28f * s, bh = textSize.Height + 16f * s;
                // Beside the ring when there is room (above or below would cover the neighbouring fields of a form).
                float gap = 18f * s;
                string side = ccx + rx + gap + bw < monitor.Right - 8f * s ? "right"
                    : ccx - rx - gap - bw > monitor.Left + 8f * s ? "left"
                    : ccy - ry - bh - 16f * s > monitor.Top + 8f * s ? "above" : "below";
                bool above = side == "above";
                float bxs, bys;
                if (side == "right" || side == "left")
                {
                    bxs = side == "right" ? ccx + rx + gap : ccx - rx - gap - bw;
                    bys = Math.Max(monitor.Top + 8f * s, Math.Min(monitor.Bottom - bh - 8f * s, ccy - bh / 2f));
                }
                else
                {
                    bxs = Math.Max(monitor.Left + 8f * s, Math.Min(monitor.Right - bw - 8f * s, ccx - bw / 2f));
                    bys = above ? ccy - ry - 14f * s - bh : ccy + ry + 14f * s;
                }
                var ringBox = RectangleF.FromLTRB(ccx - rx - 14f * s, ccy - ry - 14f * s, ccx + rx + 14f * s, ccy + ry + 14f * s);
                var all = text.Length > 0 ? RectangleF.Union(ringBox, new RectangleF(bxs - 12f * s, bys - 12f * s, bw + 24f * s, bh + 24f * s)) : ringBox;
                ox = (int)Math.Floor(all.X); oy = (int)Math.Floor(all.Y);
                var bmp = new Bitmap((int)Math.Ceiling(all.Width) + 2, (int)Math.Ceiling(all.Height) + 2, PixelFormat.Format32bppArgb);
                using (var g = Graphics.FromImage(bmp))
                {
                    g.Clear(Color.Transparent);
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    g.TranslateTransform(-ox, -oy);
                    double draw = Math.Min(1.0, t / 0.55);
                    draw = 1 - Math.Pow(1 - draw, 3);
                    // 1.08 turns: the end overshoots the start like a quick pen loop.
                    double start = -2.4, sweep = Math.PI * 2 * 1.06 * draw;
                    int n = Math.Max(2, (int)(160 * draw));
                    var pts = new PointF[n];
                    for (int i = 0; i < n; i++)
                    {
                        double a = start + sweep * i / (n - 1);
                        double wob = 1 + 0.035 * Math.Sin(3 * a + 0.7) + 0.03 * (a - start) / (Math.PI * 2);
                        pts[i] = new PointF(ccx + (float)(Math.Cos(a) * rx * wob), ccy + (float)(Math.Sin(a) * ry * wob));
                    }
                    double breathe = t > 0.9 ? 0.5 + 0.5 * Math.Sin((t - 0.9) * Math.PI * 2 / 1.8) : 1;
                    using (var glow = new Pen(Color.FromArgb((int)(40 + 50 * breathe), Accent), 12f * s))
                    using (var halo = new Pen(Color.FromArgb(170, 255, 255, 255), 8f * s))
                    using (var pen = new Pen(Accent, 4.5f * s))
                    {
                        foreach (var p in new[] { glow, halo, pen }) { p.StartCap = LineCap.Round; p.EndCap = LineCap.Round; p.LineJoin = LineJoin.Round; }
                        g.DrawLines(glow, pts); g.DrawLines(halo, pts); g.DrawLines(pen, pts);
                    }
                    if (text.Length > 0 && t > 0.25)
                    {
                        float a = (float)Math.Min(1.0, (t - 0.25) / 0.25);
                        float slide = (1 - a) * 6f * s;
                        var bubble = side == "right" ? new RectangleF(bxs + slide, bys, bw, bh)
                            : side == "left" ? new RectangleF(bxs - slide, bys, bw, bh)
                            : new RectangleF(bxs, bys + slide * (above ? 1 : -1), bw, bh);
                        DrawSoftShadow(g, bubble, 10f * s, 4f * s, 12f * s, 0.3 * a);
                        using (var path = Rounded(bubble, 10f * s)) using (var b = new SolidBrush(Color.FromArgb((int)(250 * a), Accent))) g.FillPath(b, path);
                        float tipX = Math.Max(bubble.X + 16f * s, Math.Min(bubble.Right - 16f * s, ccx));
                        float tipY = Math.Max(bubble.Y + 12f * s, Math.Min(bubble.Bottom - 12f * s, ccy));
                        var tip = side == "right"
                            ? new[] { new PointF(bubble.X + 1, tipY - 7f * s), new PointF(bubble.X + 1, tipY + 7f * s), new PointF(bubble.X - 7f * s, tipY) }
                            : side == "left"
                            ? new[] { new PointF(bubble.Right - 1, tipY - 7f * s), new PointF(bubble.Right - 1, tipY + 7f * s), new PointF(bubble.Right + 7f * s, tipY) }
                            : above
                            ? new[] { new PointF(tipX - 7f * s, bubble.Bottom - 1), new PointF(tipX + 7f * s, bubble.Bottom - 1), new PointF(tipX, bubble.Bottom + 7f * s) }
                            : new[] { new PointF(tipX - 7f * s, bubble.Top + 1), new PointF(tipX + 7f * s, bubble.Top + 1), new PointF(tipX, bubble.Top - 7f * s) };
                        using (var b = new SolidBrush(Color.FromArgb((int)(250 * a), Accent))) g.FillPolygon(b, tip);
                        using (var b = new SolidBrush(Color.FromArgb((int)(255 * a), Color.White)))
                            g.DrawString(text, mf, b, new RectangleF(bubble.X + 14f * s, bubble.Y + 8f * s, textSize.Width + 2, textSize.Height + 2));
                    }
                }
                return bmp;
            }
        }
    }
}
