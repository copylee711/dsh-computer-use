// Display enumeration, BitBlt/Magnification screenshots, settle detection, and Windows WinRT OCR (C# 5).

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

        static readonly Dictionary<string, byte[]> lastFrames = new Dictionary<string, byte[]>();

        /**
         * Share of sampled pixels that changed since the previous call with the
         * same key (1 on the first call). Lets a long poll notice a still screen.
         */
        public static Dictionary<string, object> FrameDelta(Dictionary<string, object> r)
        {
            int x = Args.Int(r, "x", 0), y = Args.Int(r, "y", 0), w = Args.Int(r, "width", 0), h = Args.Int(r, "height", 0);
            string key = Args.Str(r, "key", "") + "|" + RectKey(x, y, w, h);
            if (w <= 0 || h <= 0) throw new Exception("invalid frame rect");
            byte[] cur = Sample(x, y, w, h);
            byte[] prev;
            double delta = 1;
            bool busy = true;
            lock (lastFrames)
            {
                if (lastFrames.TryGetValue(key, out prev) && prev.Length == cur.Length) {
                    int cols = (w + 7) / 8, rows = (h + 7) / 8;
                    var mask = new bool[cols * rows];
                    MaskFeedback(mask, x, y, cols, rows);
                    delta = Changed(prev, cur);
                    busy = Busy(Diff(prev, cur, cols, mask));
                }
                if (lastFrames.Count > 16) lastFrames.Clear();
                lastFrames[key] = cur;
            }
            var d = new Dictionary<string, object>();
            d["changed"] = delta;
            d["busy"] = busy;
            return d;
        }

        /** What changed between two samples: how many sample points, and the box they lie in (sample-grid cells). */
        struct Delta
        {
            public int Count, MinX, MinY, MaxX, MaxY;
            public int Width { get { return Count == 0 ? 0 : MaxX - MinX + 1; } }
            public int Height { get { return Count == 0 ? 0 : MaxY - MinY + 1; } }
        }

        // Sum of the B, G and R differences that counts as a change. Screen pixels
        // carry no noise, and a skeleton placeholder's shimmer is only ~30.
        const int DiffThreshold = 12;

        static Delta Diff(byte[] a, byte[] b, int cols) { return Diff(a, b, cols, null); }

        // The last frame a settle ended on (about what the model was shown last).
        static byte[] lastSettled;
        static string lastSettledKey = "";

        /** Like Diff, skipping sample cells set in `mask` (our own click feedback). */
        static Delta Diff(byte[] a, byte[] b, int cols, bool[] mask)
        {
            var d = new Delta();
            d.MinX = int.MaxValue; d.MinY = int.MaxValue; d.MaxX = -1; d.MaxY = -1;
            if (a.Length != b.Length || cols <= 0)
            {
                d.Count = Math.Max(a.Length, b.Length) / 3; d.MinX = 0; d.MinY = 0; d.MaxX = Math.Max(0, cols - 1); d.MaxY = cols > 0 ? d.Count / cols : 0;
                return d;
            }
            for (int i = 0, k = 0; i < a.Length; i += 3, k++)
            {
                if (Math.Abs(a[i] - b[i]) + Math.Abs(a[i + 1] - b[i + 1]) + Math.Abs(a[i + 2] - b[i + 2]) <= DiffThreshold) continue;
                if (mask != null && k < mask.Length && mask[k]) continue;
                d.Count++;
                int cx = k % cols, cy = k / cols;
                if (cx < d.MinX) d.MinX = cx;
                if (cx > d.MaxX) d.MaxX = cx;
                if (cy < d.MinY) d.MinY = cy;
                if (cy > d.MaxY) d.MaxY = cy;
            }
            return d;
        }

        static void MaskFeedback(bool[] mask, int x, int y, int cols, int rows)
        {
            List<Rectangle> rects;
            try { rects = Overlay.FeedbackBounds(); } catch (Exception) { return; }
            foreach (var r in rects)
            {
                int c0 = Math.Max(0, (r.Left - x - 8) / 8), c1 = Math.Min(cols - 1, (r.Right - x + 8) / 8);
                int r0 = Math.Max(0, (r.Top - y - 8) / 8), r1 = Math.Min(rows - 1, (r.Bottom - y + 8) / 8);
                for (int cy = r0; cy <= r1; cy++)
                    for (int cx = c0; cx <= c1; cx++) mask[cy * cols + cx] = true;
            }
        }

        /**
         * Something is still happening: a few sample points changed and they span
         * more than one sample column. A blinking text caret (one column) does not
         * count; streamed text, a spinner or a page that redraws does.
         */
        static bool Busy(Delta d) { return d.Count >= 3 && d.Width >= 2; }

        /** A change big enough to be worth showing mid-wait (new content, not a spinner or one more line). */
        static bool Large(Delta d, int cols, int rows)
        {
            long cells = (long)cols * rows;
            return d.Count >= cells * 0.002 || (long)d.Width * d.Height >= cells * 0.02;
        }

        /**
         * Wait until the screen stops changing: at least minMs, then until nothing
         * has been busy for a while, or maxMs passes. "A while" is quickQuietMs
         * after a short burst (a page that loaded, a dialog that opened) and
         * quietMs after a long one (an answer streaming in), whose short pauses
         * are not the end.
         * When waitForChange is true (explicit multi-second waits for async replies),
         * never exit early until the screen actually updates relative to t=0, then
         * settle as soon as the activity ends (or the user skips the wait). A
         * checkpoint returns mid-wait only after a large change, so a spinner or a
         * growing answer keeps waiting up to maxMs instead of handing back a
         * half-finished screen.
         */
        public static Dictionary<string, object> Settle(Dictionary<string, object> r)
        {
            int x = Args.Int(r, "x", 0), y = Args.Int(r, "y", 0), w = Args.Int(r, "width", 0), h = Args.Int(r, "height", 0);
            int minMs = Args.Int(r, "minMs", 300), maxMs = Args.Int(r, "maxMs", 2500), interval = Math.Max(30, Args.Int(r, "intervalMs", 80)), quietMs = Args.Int(r, "quietMs", 240);
            int quickQuietMs = Math.Min(quietMs, Args.Int(r, "quickQuietMs", 350));
            bool waitForChange = Args.Bool(r, "waitForChange", false);
            int checkpointMs = Args.Int(r, "checkpointMs", 0);
            int noChangeMaxMs = Args.Int(r, "noChangeMaxMs", 0);
            // After this long, only large changes keep it waiting: a GIF, a spinner or a blinking badge
            // somewhere in the window must not hold every action for the full maxMs (0 = always count).
            int smallCapMs = Args.Int(r, "smallCapMs", 0);
            if (w <= 0 || h <= 0) throw new Exception("invalid settle rect");
            int cols = (w + 7) / 8, rows = (h + 7) / 8;
            var watch = System.Diagnostics.Stopwatch.StartNew();
            // Cells our click feedback has covered at any point of this wait (it moves and fades).
            var mask = new bool[cols * rows];
            var stepMask = new bool[cols * rows];
            MaskFeedback(mask, x, y, cols, rows);
            byte[] initial = Sample(x, y, w, h);
            byte[] prev = initial;
            long lastBusy = -1, burstStart = -1, firstChangeAt = -1;
            bool stable = false, skipped = false, sawChange = false, sawLarge = false, lastLarge = false, checkpoint = false;
            // The screen already changed since the last settle (between two tool calls, while
            // the model was thinking): nothing more to wait for but quiet.
            string key = RectKey(x, y, w, h);
            bool changedBefore = false;
            if (waitForChange && lastSettled != null && lastSettledKey == key && lastSettled.Length == initial.Length)
            {
                var before = Diff(lastSettled, initial, cols, mask);
                if (Busy(before)) { sawChange = true; firstChangeAt = 0; changedBefore = true; if (Large(before, cols, rows)) sawLarge = true; }
            }
            while (true)
            {
                if (Overlay.SkipWaitRequested) { skipped = true; break; }
                Thread.Sleep(interval);
                if (Overlay.SkipWaitRequested) { skipped = true; break; }
                byte[] cur = Sample(x, y, w, h);
                long now = watch.ElapsedMilliseconds;
                // Step-to-step: only where the feedback is animating now. Against the
                // starting frame: anywhere it has been during this wait.
                Array.Clear(stepMask, 0, stepMask.Length);
                MaskFeedback(stepMask, x, y, cols, rows);
                MaskFeedback(mask, x, y, cols, rows);
                var step = Diff(prev, cur, cols, stepMask);
                bool busy = Busy(step) && (smallCapMs <= 0 || now <= smallCapMs || Large(step, cols, rows));
                if (!sawChange && (busy || Busy(Diff(initial, cur, cols, mask)))) { sawChange = true; firstChangeAt = now; }
                if (busy)
                {
                    if (lastBusy < 0 || now - lastBusy > quietMs) burstStart = now - interval;
                    lastBusy = now;
                    lastLarge = Large(step, cols, rows);
                    if (lastLarge) sawLarge = true;
                }
                prev = cur;
                long quietFor = lastBusy < 0 ? now : now - lastBusy;
                long burst = lastBusy < 0 ? 0 : lastBusy - burstStart;
                // A long run of small changes that just stopped is a stream that may only be pausing;
                // a long run that ended in a large change (a spinner giving way to the result) is done.
                int need = burst > 1000 && !lastLarge ? quietMs : quickQuietMs;
                if (now >= minMs && quietFor >= need && (!waitForChange || sawChange))
                {
                    stable = true;
                    break;
                }
                if (sawChange && sawLarge && checkpointMs > 0 && firstChangeAt >= 0 && now - firstChangeAt >= checkpointMs)
                {
                    checkpoint = true;
                    break;
                }
                if (waitForChange && !sawChange && noChangeMaxMs > 0 && now >= noChangeMaxMs)
                {
                    checkpoint = true;
                    break;
                }
                if (now >= maxMs) break;
            }
            lastSettled = prev;
            lastSettledKey = key;
            var d = new Dictionary<string, object>();
            d["ms"] = (int)watch.ElapsedMilliseconds;
            d["stable"] = stable;
            d["changed"] = sawChange;
            if (checkpoint) d["checkpoint"] = true;
            if (skipped) d["skipped"] = true;
            if (changedBefore) d["changedBefore"] = true;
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

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern uint GetDpiForWindow(IntPtr hwnd);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);

        /**
         * How much larger the window is on screen than PrintWindow draws it: a
         * DPI-unaware (or system-aware) window is rendered at its own DPI and
         * stretched by Windows on a higher-DPI monitor.
         */
        static double PrintScale(IntPtr hwnd)
        {
            try
            {
                uint own = GetDpiForWindow(hwnd);
                uint mx, my;
                if (own == 0 || Native.GetDpiForMonitor(MonitorFromWindow(hwnd, 2), 0, out mx, out my) != 0 || mx == 0) return 1;
                return mx == own ? 1 : (double)mx / own;
            }
            catch (Exception) { return 1; }
        }

        /** Renders a (possibly covered) window with PrintWindow and draws its visible frame at its place. */
        static void PaintWindow(Bitmap bmp, IntPtr hwnd, int x, int y)
        {
            if (!Native.IsWindow(hwnd) || Native.IsIconic(hwnd)) return;
            Native.RECT wr;
            if (!Native.GetWindowRect(hwnd, out wr)) return;
            int ww = wr.Right - wr.Left, wh = wr.Bottom - wr.Top;
            if (ww <= 0 || wh <= 0 || ww > 16384 || wh > 16384) return;
            Native.RECT frame;
            // DWMWA_EXTENDED_FRAME_BOUNDS: without the invisible resize borders.
            if (Native.DwmGetWindowAttribute(hwnd, 9, out frame, System.Runtime.InteropServices.Marshal.SizeOf(typeof(Native.RECT))) != 0) frame = wr;
            using (var win = new Bitmap(ww, wh, PixelFormat.Format32bppArgb))
            {
                using (var g = Graphics.FromImage(win))
                {
                    IntPtr hdc = g.GetHdc();
                    bool ok;
                    try { ok = PrintWindow(hwnd, hdc, 2); } // PW_RENDERFULLCONTENT
                    finally { g.ReleaseHdc(hdc); }
                    if (!ok) return;
                }
                double k = PrintScale(hwnd);
                var src = new Rectangle((int)Math.Round((frame.Left - wr.Left) / k), (int)Math.Round((frame.Top - wr.Top) / k),
                    (int)Math.Round((frame.Right - frame.Left) / k), (int)Math.Round((frame.Bottom - frame.Top) / k));
                using (var g = Graphics.FromImage(bmp))
                {
                    if (k != 1) g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBilinear;
                    g.DrawImage(win, new Rectangle(frame.Left - x, frame.Top - y, frame.Right - frame.Left, frame.Bottom - frame.Top), src, GraphicsUnit.Pixel);
                }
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
                // printHwnd: the window being worked on in the background, drawn over whatever covers it.
                if (Args.Has(r, "printHwnd")) PaintWindow(bmp, new IntPtr(Convert.ToInt64(r["printHwnd"])), x, y);
                // ink: strokes the person drew ([[x, y, x, y, ...], ...] in screen px), painted in so the agent sees them.
                if (r.ContainsKey("ink") && r["ink"] is System.Collections.IEnumerable)
                {
                    var ink = new List<List<Point>>();
                    foreach (var st in (System.Collections.IEnumerable)r["ink"])
                    {
                        var pts = new List<Point>();
                        var nums = new List<int>();
                        if (st is System.Collections.IEnumerable) foreach (var v in (System.Collections.IEnumerable)st) nums.Add(Convert.ToInt32(v));
                        for (int i = 0; i + 1 < nums.Count; i += 2) pts.Add(new Point(nums[i], nums[i + 1]));
                        ink.Add(pts);
                    }
                    var noGo = new HashSet<int>();
                    if (r.ContainsKey("inkNoGo") && r["inkNoGo"] is System.Collections.IEnumerable)
                        foreach (var v in (System.Collections.IEnumerable)r["inkNoGo"]) noGo.Add(Convert.ToInt32(v));
                    using (var gi = Graphics.FromImage(bmp)) Overlay.PaintInk(gi, ink, new Point(x, y), noGo);
                }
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
                        && Changed(prev.Sample, sample) < Args.Double(r, "threshold", 0.0005)
                        // A small but real change (a checkbox ticked, a short "saved" note) still counts;
                        // a text caret blinking in one column does not.
                        && !Busy(Diff(prev.Sample, sample, (w + 7) / 8)))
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
                    // Optional full-screenshot coordinate ruler on zoomed crops (drawn post-scale so labels stay crisp
                    // and never affect SampleBitmap unchanged comparison).
                    if (r.ContainsKey("ruler") && r["ruler"] is System.Collections.IEnumerable)
                    {
                        var rv = new List<double>();
                        foreach (var v in (System.Collections.IEnumerable)r["ruler"]) rv.Add(Convert.ToDouble(v));
                        if (rv.Count == 4 && rv[2] > rv[0] && rv[3] > rv[1])
                        {
                            // Avoid mutating the original bmp if ow==w && oh==h and someone later reads it (here bmp is local).
                            DrawRuler(output, rv[0], rv[1], rv[2], rv[3]);
                        }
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

        static double ChooseRulerStep(double span, int outPixels, int targetSpacingPx)
        {
            if (span <= 0 || outPixels <= 0) return 20;
            double raw = span * targetSpacingPx / Math.Max(1, outPixels);
            double[] steps = new double[] { 5, 10, 20, 25, 40, 50, 100, 200, 250, 500 };
            for (int i = 0; i < steps.Length; i++)
                if (steps[i] >= raw) return steps[i];
            return 500;
        }

        /** Draw translucent full-screenshot coordinate ticks along top/left edges of a zoomed crop. */
        static void DrawRuler(Bitmap bmp, double x1, double y1, double x2, double y2)
        {
            int w = bmp.Width, h = bmp.Height;
            if (w < 60 || h < 36) return;
            double spanX = x2 - x1, spanY = y2 - y1;
            double stepX = ChooseRulerStep(spanX, w, 52);
            double stepY = ChooseRulerStep(spanY, h, 36);
            using (var g = Graphics.FromImage(bmp))
            using (var stripBrush = new SolidBrush(Color.FromArgb(150, 18, 24, 34)))
            using (var textBrush = new SolidBrush(Color.FromArgb(245, 255, 255, 255)))
            using (var tickPen = new Pen(Color.FromArgb(200, 255, 210, 80), 1f))
            using (var gridPen = new Pen(Color.FromArgb(38, 255, 180, 0), 1f))
            using (var font = new Font("Consolas", 7.5f, FontStyle.Bold, GraphicsUnit.Point))
            {
                g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
                gridPen.DashStyle = DashStyle.Dot;
                int topH = 13, leftW = 28;
                g.FillRectangle(stripBrush, 0, 0, w, topH);
                g.FillRectangle(stripBrush, 0, topH, leftW, Math.Max(0, h - topH));

                double firstX = Math.Ceiling(x1 / stepX) * stepX;
                for (double vx = firstX; vx <= x2; vx += stepX)
                {
                    int px = (int)Math.Round((vx - x1) / spanX * w);
                    if (px < leftW + 4 || px > w - 18) continue;
                    g.DrawLine(gridPen, px, topH, px, h);
                    g.DrawLine(tickPen, px, 0, px, topH);
                    g.DrawString(((int)Math.Round(vx)).ToString(), font, textBrush, px + 1, 0);
                }
                double firstY = Math.Ceiling(y1 / stepY) * stepY;
                for (double vy = firstY; vy <= y2; vy += stepY)
                {
                    int py = (int)Math.Round((vy - y1) / spanY * h);
                    if (py < topH + 3 || py > h - 10) continue;
                    g.DrawLine(gridPen, leftW, py, w, py);
                    g.DrawLine(tickPen, 0, py, leftW, py);
                    g.DrawString(((int)Math.Round(vy)).ToString(), font, textBrush, 1, py - 5);
                }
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

}
