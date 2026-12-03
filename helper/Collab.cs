// More collaboration layers on top of the overlay (C# 5):
//  - Pick: the agent rings a few candidates and the person clicks the one they mean.
//  - No-go zones: areas the person marked off-limits, outlined in red while they apply.
//  - Demo: the person shows the agent how to do a step; their clicks go to the agent.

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
    internal static partial class Overlay
    {
        // -------------------------------------------------------------- pick

        static SketchForm pick;
        static Bitmap pickBmp;
        static Rectangle pickBounds;
        static readonly List<Rectangle> pickRects = new List<Rectangle>();
        static readonly List<string> pickLabels = new List<string>();
        static string pickQuestion = "";
        static int pickHover = -1;
        static string pickBtnHover = "";
        static InputBox pickNote;
        static Rectangle pickPanel, pickNone;
        static IntPtr beforePick = IntPtr.Zero;
        static float pickScale = 1f;
        static bool pickDirty;
        static System.Windows.Forms.Timer pickTimer;

        /** Ring the candidates (physical px) and let the person click one; emits "pick" {index, note}, index -1 = none of them. */
        public static void PickShow(List<List<int>> rects, List<string> labels, string question)
        {
            Ensure();
            Ui(delegate { OpenPick(rects, labels, question); });
        }

        public static void PickClear()
        {
            if (thread == null) return;
            Ui(delegate { ClosePick(false, -1, ""); });
        }

        static void OpenPick(List<List<int>> rects, List<string> labels, string question)
        {
            if (pick != null) ClosePick(false, -1, "");
            if (sketch != null) CloseSketch(false);
            if (input != null) CloseInput(false);
            barMenu = false;
            pickRects.Clear(); pickLabels.Clear();
            for (int i = 0; i < rects.Count; i++)
            {
                var r = rects[i];
                if (r.Count < 4) continue;
                pickRects.Add(new Rectangle(r[0], r[1], Math.Max(8, r[2]), Math.Max(8, r[3])));
                pickLabels.Add(i < labels.Count ? labels[i] ?? "" : "");
            }
            if (pickRects.Count == 0) throw new Exception("pick_show needs at least one rectangle");
            pickQuestion = question ?? "";
            pickHover = -1; pickBtnHover = "";
            beforePick = Native.GetForegroundWindow();
            if (!paused) { paused = true; HideMark(); RestoreSystemCursor(false); }
            pickBounds = SystemInformation.VirtualScreen;
            Rectangle area; float s;
            MonitorAt(pickRects[0].X + pickRects[0].Width / 2, pickRects[0].Y + pickRects[0].Height / 2, out s, out area);
            pickScale = s;
            var work = Screen.FromPoint(new Point(area.X + area.Width / 2, area.Y + area.Height / 2)).WorkingArea;
            int pw = (int)Math.Min(work.Width - 40 * s, 760 * s), ph = (int)(56 * s);
            pickPanel = new Rectangle(work.X + (work.Width - pw) / 2, work.Bottom - ph - (int)(28 * s), pw, ph);
            pickBmp = new Bitmap(pickBounds.Width, pickBounds.Height, PixelFormat.Format32bppArgb);
            pick = new SketchForm();
            pick.Cursor = Cursors.Default;
            pick.MouseDown += PickDown;
            pick.MouseMove += PickMove;
            pick.Show();

            float px = 1.333f * s;
            pickNote = new InputBox(new Font("Microsoft YaHei UI", 10f * px, FontStyle.Regular, GraphicsUnit.Pixel),
                Color.FromArgb(52, 51, 49), Color.FromArgb(244, 243, 241), "都不对？写一句你的意思（Enter 发送）");
            pickNote.Submitted += delegate (string t) { if ((t ?? "").Trim().Length > 0) ClosePick(true, -1, t.Trim()); };
            pickNote.Cancelled += delegate { ClosePick(true, -1, ""); };
            RenderPick();
            pick.SetBitmap(pickBmp, pickBounds, 255);
            pick.KeepOnTop();
            pickNote.Show();
            InputHwnd = pickNote.Handle;
            var handle = pickNote.Handle;
            ThreadPool.QueueUserWorkItem(delegate
            {
                try { Windows.Focus(handle); } catch (Exception) { }
                try { invoker.BeginInvoke((MethodInvoker)delegate { if (pickNote != null) pickNote.Box.Focus(); }); } catch (Exception) { }
            });
            if (pickTimer == null)
            {
                pickTimer = new System.Windows.Forms.Timer();
                pickTimer.Interval = 16;
                pickTimer.Tick += delegate { if (pick != null && pickDirty) { pickDirty = false; RenderPick(); pick.SetBitmap(pickBmp, pickBounds, 255); } };
            }
            pickTimer.Start();
            if (visible) RenderPill();
        }

        /** The ring around a candidate, in screen px. */
        static RectangleF PickRing(Rectangle r, float s)
        {
            float pad = 10f * s;
            return RectangleF.FromLTRB(r.Left - pad - 4f * s, r.Top - pad, r.Right + pad + 4f * s, r.Bottom + pad);
        }

        static int PickHit(Point p)
        {
            int best = -1; float bestArea = float.MaxValue;
            for (int i = 0; i < pickRects.Count; i++)
            {
                var ring = PickRing(pickRects[i], pickScale);
                if (!ring.Contains(p)) continue;
                float a = ring.Width * ring.Height;
                if (a < bestArea) { bestArea = a; best = i; }
            }
            return best;
        }

        static void PickDown(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            var p = new Point(e.X + pickBounds.X, e.Y + pickBounds.Y);
            if (pickPanel.Contains(p))
            {
                if (pickNone.Contains(p)) ClosePick(true, -1, pickNote != null ? pickNote.Box.Text.Trim() : "");
                else if (pickNote != null) pickNote.Box.Focus();
                return;
            }
            int hit = PickHit(p);
            if (hit >= 0) ClosePick(true, hit, pickNote != null ? pickNote.Box.Text.Trim() : "");
        }

        static void PickMove(object sender, MouseEventArgs e)
        {
            var p = new Point(e.X + pickBounds.X, e.Y + pickBounds.Y);
            int hit = pickPanel.Contains(p) ? -1 : PickHit(p);
            string btn = pickNone.Contains(p) ? "none" : "";
            if (hit != pickHover || btn != pickBtnHover) { pickHover = hit; pickBtnHover = btn; pickDirty = true; }
            pick.Cursor = hit >= 0 || btn.Length > 0 ? Cursors.Hand : Cursors.Default;
        }

        /** emit: the person answered (index -1 = none of them, with or without a note), so the agent resumes. */
        static void ClosePick(bool emit, int index, string note)
        {
            if (pick == null) return;
            if (pickTimer != null) pickTimer.Stop();
            var layer = pick; pick = null;
            var box = pickNote; pickNote = null;
            InputReturnsTo = beforePick;
            InputHwnd = IntPtr.Zero;
            if (box != null) box.Close();
            layer.Close();
            if (pickBmp != null) { pickBmp.Dispose(); pickBmp = null; }
            string label = index >= 0 && index < pickLabels.Count ? pickLabels[index] : "";
            pickRects.Clear(); pickLabels.Clear();
            var target = beforePick; beforePick = IntPtr.Zero;
            if (target != IntPtr.Zero && Native.IsWindow(target))
                ThreadPool.QueueUserWorkItem(delegate { try { Windows.Focus(target); } catch (Exception) { } });
            if (emit)
            {
                var data = new Dictionary<string, object>();
                data["index"] = index;
                data["label"] = label;
                data["note"] = note ?? "";
                Program.EmitDataEvent("pick", data);
                if (paused && !demo)
                {
                    paused = false; handoff = "";
                    if (visible && clickTargetEnabled && !petFinished) { ApplyCustomCursor(); Native.POINT cp; if (Native.GetCursorPos(out cp)) ShowRestingMarkOnUi(cp.X, cp.Y); }
                    Program.EmitEvent("resume", "pick");
                }
            }
            if (visible) RenderPill();
        }

        static void RenderPick()
        {
            float s = pickScale;
            var o = pickBounds.Location;
            using (var g = Graphics.FromImage(pickBmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                g.CompositingMode = CompositingMode.SourceCopy;
                g.Clear(Color.FromArgb(56, 20, 16, 12));
                g.CompositingMode = CompositingMode.SourceOver;
                using (var fl = new Font("Microsoft YaHei UI", 9.5f * s * 1.333f, FontStyle.Bold, GraphicsUnit.Pixel))
                {
                    for (int i = 0; i < pickRects.Count; i++)
                    {
                        var ring = PickRing(pickRects[i], s);
                        ring.Offset(-o.X, -o.Y);
                        bool hot = i == pickHover;
                        if (hot) using (var b = new SolidBrush(Color.FromArgb(46, Accent))) g.FillEllipse(b, ring);
                        using (var glow = new Pen(Color.FromArgb(hot ? 120 : 60, Accent), (hot ? 14f : 10f) * s))
                        using (var halo = new Pen(Color.FromArgb(170, 255, 255, 255), (hot ? 9f : 7.5f) * s))
                        using (var pen = new Pen(Accent, (hot ? 5f : 3.5f) * s))
                        {
                            g.DrawEllipse(glow, ring); g.DrawEllipse(halo, ring); g.DrawEllipse(pen, ring);
                        }
                        // "1 label" chip at the ring's top-left.
                        var badge = new PointF(ring.X + 12f * s, ring.Y - 12f * s);
                        string lab = pickLabels[i];
                        if (lab.Length > 18) lab = lab.Substring(0, 17) + "…";
                        if (lab.Length > 0)
                        {
                            var sz = g.MeasureString(lab, fl);
                            var chip = new RectangleF(badge.X + 6f * s, badge.Y - 11f * s, sz.Width + 22f * s, 22f * s);
                            using (var path = Rounded(chip, 11f * s)) using (var b = new SolidBrush(hot ? Accent : Color.FromArgb(235, 31, 30, 29))) g.FillPath(b, path);
                            using (var b = new SolidBrush(Color.White)) g.DrawString(lab, fl, b, chip.X + 14f * s, chip.Y + (chip.Height - sz.Height) / 2f);
                        }
                        NumberBadge(g, i + 1, badge, s, Accent);
                    }
                }

                var panel = new RectangleF(pickPanel.X - o.X, pickPanel.Y - o.Y, pickPanel.Width, pickPanel.Height);
                DrawSoftShadow(g, panel, panel.Height / 2f, 6f * s, 18f * s, 0.35);
                using (var path = Rounded(panel, panel.Height / 2f)) using (var b = new SolidBrush(Color.FromArgb(245, 31, 30, 29))) g.FillPath(b, path);
                using (var path = Rounded(panel, panel.Height / 2f)) using (var p = new Pen(Color.FromArgb(60, 255, 255, 255), 1f)) g.DrawPath(p, path);
                float cy = panel.Y + panel.Height / 2f;
                using (var f = new Font("Microsoft YaHei UI", 10.5f * s * 1.333f, FontStyle.Regular, GraphicsUnit.Pixel))
                using (var fb = new Font("Microsoft YaHei UI", 10.5f * s * 1.333f, FontStyle.Bold, GraphicsUnit.Pixel))
                using (var fmt = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                using (var fmtL = new StringFormat { Alignment = StringAlignment.Near, LineAlignment = StringAlignment.Center, Trimming = StringTrimming.EllipsisCharacter, FormatFlags = StringFormatFlags.NoWrap })
                {
                    float bw = 72f * s, bh = 34f * s;
                    var none = new RectangleF(panel.Right - 10f * s - bw, cy - bh / 2f, bw, bh);
                    using (var path = Rounded(none, bh / 2f))
                    {
                        if (pickBtnHover == "none") using (var b = new SolidBrush(Color.FromArgb(36, 255, 255, 255))) g.FillPath(b, path);
                        using (var p = new Pen(Color.FromArgb(90, 255, 255, 255), 1f * s)) g.DrawPath(p, path);
                    }
                    using (var b = new SolidBrush(Color.FromArgb(232, 230, 226))) g.DrawString("都不是", f, b, none, fmt);
                    pickNone = Rectangle.Round(new RectangleF(none.X + o.X, none.Y + o.Y, none.Width, none.Height));

                    // The question on the left, the note field between it and the button.
                    float qx = panel.X + 22f * s;
                    float qMax = Math.Min(300f * s, panel.Width * 0.42f);
                    float qw = Math.Min(qMax, g.MeasureString(pickQuestion, fb).Width + 4f * s);
                    using (var b = new SolidBrush(Color.White)) g.DrawString(pickQuestion, fb, b, new RectangleF(qx, cy - 14f * s, qw, 28f * s), fmtL);
                    var field = new RectangleF(qx + qw + 12f * s, cy - 19f * s, none.X - 8f * s - (qx + qw + 12f * s), 38f * s);
                    using (var path = Rounded(field, 19f * s)) using (var b = new SolidBrush(Color.FromArgb(255, 52, 51, 49))) g.FillPath(b, path);
                    if (pickNote != null) pickNote.Place(Rectangle.Inflate(Rectangle.Round(new RectangleF(field.X + o.X, field.Y + o.Y, field.Width, field.Height)), -(int)(12 * s), -(int)(6 * s)));

                    string hint = "点一个圈选它 · 都不对就在框里写你的意思 · Esc 取消";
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

        // ---------------------------------------------------------- no-go zones

        static LayeredForm noGoLayer;

        /** Outline areas the agent must not touch (physical px), until cleared. */
        public static void NoGoShow(List<List<int>> rects)
        {
            Ensure();
            Ui(delegate { ShowNoGo(rects); });
        }

        public static void NoGoClear()
        {
            if (thread == null) return;
            Ui(delegate { CloseNoGo(); });
        }

        static void CloseNoGo()
        {
            if (noGoLayer != null) { noGoLayer.Close(); noGoLayer = null; }
        }

        static void ShowNoGo(List<List<int>> rects)
        {
            var list = new List<Rectangle>();
            foreach (var r in rects) if (r.Count >= 4 && r[2] > 0 && r[3] > 0) list.Add(new Rectangle(r[0], r[1], r[2], r[3]));
            if (list.Count == 0) { CloseNoGo(); return; }
            Rectangle area; float s;
            MonitorAt(list[0].X + list[0].Width / 2, list[0].Y + list[0].Height / 2, out s, out area);
            const string label = "禁区 · AI 不会碰这里";
            float pad = 6f * s, chipH = 24f * s;
            RectangleF all = RectangleF.Empty;
            foreach (var r in list)
            {
                var box = RectangleF.FromLTRB(r.Left - pad, r.Top - pad - chipH - 4f * s, Math.Max(r.Right + pad, r.Left + 190f * s), r.Bottom + pad);
                all = all.IsEmpty ? box : RectangleF.Union(all, box);
            }
            int ox = (int)Math.Floor(all.X), oy = (int)Math.Floor(all.Y);
            using (var bmp = new Bitmap((int)Math.Ceiling(all.Width) + 4, (int)Math.Ceiling(all.Height) + 4, PixelFormat.Format32bppArgb))
            {
                using (var g = Graphics.FromImage(bmp))
                using (var f = new Font("Microsoft YaHei UI", 9f * s * 1.333f, FontStyle.Bold, GraphicsUnit.Pixel))
                {
                    g.Clear(Color.Transparent);
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    g.TranslateTransform(-ox, -oy);
                    foreach (var r in list)
                    {
                        var box = RectangleF.FromLTRB(r.Left - pad, r.Top - pad, r.Right + pad, r.Bottom + pad);
                        using (var path = Rounded(box, 8f * s))
                        {
                            using (var b = new SolidBrush(Color.FromArgb(34, NoGoRed))) g.FillPath(b, path);
                            using (var halo = new Pen(Color.FromArgb(150, 255, 255, 255), 5f * s)) g.DrawPath(halo, path);
                            using (var p = new Pen(NoGoRed, 2.5f * s)) { p.DashStyle = DashStyle.Dash; g.DrawPath(p, path); }
                        }
                        var sz = g.MeasureString(label, f);
                        var chip = new RectangleF(box.X, box.Y - chipH - 4f * s, sz.Width + 18f * s, chipH);
                        using (var path = Rounded(chip, chipH / 2f)) using (var b = new SolidBrush(NoGoRed)) g.FillPath(b, path);
                        using (var b = new SolidBrush(Color.White)) g.DrawString(label, f, b, chip.X + 9f * s, chip.Y + (chipH - sz.Height) / 2f);
                    }
                }
                if (noGoLayer == null) { noGoLayer = new LayeredForm(true); noGoLayer.Show(); }
                noGoLayer.SetBitmap(bmp, new Rectangle(ox, oy, bmp.Width, bmp.Height), 255);
                noGoLayer.KeepOnTop();
            }
        }

        // -------------------------------------------------------------- demo

        static bool demo;

        /** The person shows the agent a step: the agent is paused and every click they make is recorded for it. */
        static void StartDemo()
        {
            if (demo || petFinished) return;
            barMenu = false;
            if (input != null) CloseInput(false);
            if (sketch != null) CloseSketch(false);
            demo = true;
            handoff = "";
            if (!paused) { paused = true; HideMark(); RestoreSystemCursor(false); }
            Program.EmitEvent("demo_start", "button");
            Program.EmitEvent("pause", "demo");
            if (visible) RenderPill();
        }

        /** done: the person finished, so the agent gets the recording and resumes; otherwise it is dropped. */
        static void EndDemo(bool done)
        {
            if (!demo) return;
            demo = false;
            if (!done) return;
            Program.EmitEvent("demo_done", "button");
            paused = false; pausedByInput = false; handoff = "";
            if (visible && clickTargetEnabled && !petFinished) { ApplyCustomCursor(); Native.POINT cp; if (Native.GetCursorPos(out cp)) ShowRestingMarkOnUi(cp.X, cp.Y); }
            Program.EmitEvent("resume", "demo");
            if (visible) RenderPill();
        }
    }
}
