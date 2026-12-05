// Orange border glow, Codex cursor indicator, 3-size tactile Pet progress card, CardLayer, and low-level hooks (C# 5).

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


    // ---------------------------------------------------------------- overlay

    internal class LayeredForm : Form
    {
        readonly bool clickThrough;
        public Rectangle Physical;
        int affinityState = -1;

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
            affinityState = Overlay.ExcludeFromCapture ? 1 : 0;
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
            int want = capturable ? 0 : 1;
            if (affinityState == want) return;
            affinityState = want;
            try { Native.SetWindowDisplayAffinity(Handle, capturable ? 0u : 0x11u); } catch (Exception) { }
        }
    }

    /** The progress card's instruction box: a small focusable window laid over the card's field. */
    internal class InputBox : Form
    {
        public readonly TextBox Box;
        readonly Label Cue;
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
            // EM_SETCUEBANNER needs visual styles, which the helper does not enable: draw the hint as a label instead.
            Cue = new Label();
            Cue.Text = cue; Cue.Font = font; Cue.AutoSize = false; Cue.BackColor = back;
            Cue.ForeColor = Color.FromArgb((fore.R + back.R * 2) / 3, (fore.G + back.G * 2) / 3, (fore.B + back.B * 2) / 3);
            Cue.Click += delegate { Box.Focus(); };
            Controls.Add(Cue);
            Cue.BringToFront();
            Box.TextChanged += delegate { Cue.Visible = Box.TextLength == 0; };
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
            // Leave room for the caret at the left so the hint does not hide it.
            Cue.Bounds = new Rectangle(Box.Left + 2, Box.Top, Math.Max(0, Box.Width - 2), Box.PreferredHeight);
        }
    }

    internal static partial class Overlay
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
        static bool userPauses = true;
        static System.Windows.Forms.Timer timer;
        static DateTime shownAt;
        static int shownTick = int.MinValue / 2;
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
        static volatile bool petWaiting;
        static DateTime petWaitingSince = DateTime.UtcNow;
        static string petPhase = "";
        static string petPhaseDetail = "";
        static DateTime petPhaseSince = DateTime.UtcNow;
        static int lastPhaseSec = -1;
        public static volatile bool SkipWaitRequested;
        static volatile bool clickTargetEnabled = true;
        static volatile bool customCursorActive;
        static volatile bool disabledMouseVanish;
        static string cursorBadge = "DSH";
        static LayeredForm markForm;
        static DateTime markExpiresAt = DateTime.MinValue;
        static bool markActive;
        static bool markIsResting;
        static float cachedMarkScale;
        static bool cachedMarkFlipX, cachedMarkFlipY, cachedMarkRipple, cachedMarkArrow;
        static string cachedMarkText = "";
        static Color cachedMarkColor = Color.Empty;
        static int cachedMarkCx, cachedMarkCy;
        static bool hasCachedMarkBitmap;
        static volatile int latestMouseX, latestMouseY;
        static int mouseMovePending;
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
        static string petReply = "";
        static List<string> petSteps = new List<string>();
        /** Bottom-right corner of the card body; the card grows upward when expanded. */
        static Point petAnchor = Point.Empty;
        static int petShadow;
        static Rectangle petBody;
        static byte petAlpha = 230;
        static bool petDragged, petDragging, dragSwallowClick, petExpanded, petFinished;
        static Point dragFrom;
        static Rectangle dragBody;

        /** A drag ended: keep the card where it was drawn (inside the work area). */
        static void EndPetDrag()
        {
            petDragging = false;
            if (pet != null && pet.Capture) pet.Capture = false;
            if (!petDragged) return;
            petDragged = false;
            dragSwallowClick = true; // the release that ends a drag is not a click
            if (BarStyle()) barPos = petBody.Location;
            else petAnchor = new Point(petBody.Right, petBody.Bottom);
        }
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

        /** Tracing: log every UI-thread stall over 300 ms (how long a posted no-op waited). */
        public static void WatchUi(string trace)
        {
            var t = new Thread(delegate ()
            {
                while (true)
                {
                    Thread.Sleep(200);
                    if (thread == null || invoker == null) continue;
                    var sw = Stopwatch.StartNew();
                    try { invoker.BeginInvoke((MethodInvoker)delegate { }).AsyncWaitHandle.WaitOne(60000); } catch (Exception) { continue; }
                    long ms = sw.ElapsedMilliseconds;
                    if (ms > 300)
                    {
                        long now = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
                        try { File.AppendAllText(trace, (now - ms) + " UISTALL " + ms + " phase=" + petPhase + "\n"); } catch (Exception) { }
                    }
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        /** Post to the UI thread and wait at most ms for it: feedback on the input path must never hold the input. */
        static void UiWithin(MethodInvoker action, int ms)
        {
            IAsyncResult done = invoker.BeginInvoke(action);
            if (ms > 0) done.AsyncWaitHandle.WaitOne(ms);
        }

        public static void Show(Dictionary<string, object> r)
        {
            Ensure();
            Ui(delegate
            {
                label = Args.Str(r, "label", "");
                status = Args.Str(r, "status", "");
                idleMs = Args.Int(r, "idleMs", 1500);
                userPauses = Args.Bool(r, "userPauses", true);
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
                if (reqSize == "bar" || reqSize == "compact" || reqSize == "standard" || reqSize == "detailed") petSize = reqSize;
                clickTargetEnabled = Args.Bool(r, "glow", true);
                string badgeSrc = label.Replace("正在操控你的电脑", "").Replace("正在操控", "").Trim();
                if (badgeSrc.Length == 0 || badgeSrc.StartsWith("DeepSeek", StringComparison.OrdinalIgnoreCase) || string.Equals(badgeSrc, "DSH", StringComparison.OrdinalIgnoreCase)) cursorBadge = "DSH";
                else cursorBadge = badgeSrc.Length > 10 ? badgeSrc.Substring(0, 10) : badgeSrc;
                if (visible && !petFinished)
                {
                    if (clickTargetEnabled && !paused) ApplyCustomCursor(); else RestoreSystemCursor(false);
                    RenderPill();
                    return;
                }
                if (visible) HideCore(); // the previous run's "done" card is still up
                petMode = Args.Bool(r, "pet", false);
                hoveredBtn = "";
                pressedBtn = "";
                barMenu = false; barHover = false; hoverAnim.Clear(); tickerText = ""; tickerLag = 0; petTotal = 0;
                petThinkingAt = DateTime.MinValue;
                petThinking = Args.Str(r, "thinking", "");
                petReply = "";
                petSteps = new List<string>();
                if (status.Length > 0) petSteps.Add(status);
                pillAtBottom = false;
                paused = false;
                // A new run starts where the card belongs (the bar: top center); a drag lasts one run.
                barPos = Point.Empty; petAnchor = Point.Empty;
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
                            if (petDragging)
                            {
                                Point cp = pet.PointToScreen(e.Location);
                                int dx = cp.X - dragFrom.X, dy = cp.Y - dragFrom.Y;
                                if (!petDragged && Math.Abs(dx) + Math.Abs(dy) < 4) return;
                                petDragged = true;
                                // Move by re-rendering at the new place: one UpdateLayeredWindow per move, never two writers.
                                if (BarStyle()) barPos = new Point(dragBody.X + dx, dragBody.Y + dy);
                                else petAnchor = new Point(dragBody.Right + dx, dragBody.Bottom + dy);
                                RenderPill();
                                return;
                            }
                            string hit = "";
                            foreach (var b in buttons) if (b.Key.Contains(e.Location)) { hit = b.Value; break; }
                            pet.Cursor = hit.Length > 0 ? Cursors.Hand : Cursors.SizeAll;
                            barHover = true;
                            if (hit != hoveredBtn)
                            {
                                hoveredBtn = hit;
                                hoverSince = DateTime.UtcNow;
                                RenderPill();
                            }
                        };
                        pet.MouseLeave += delegate
                        {
                            barHover = false;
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
                            dragSwallowClick = false;
                            foreach (var b in buttons)
                            {
                                if (b.Key.Contains(e.Location))
                                {
                                    pressedBtn = b.Value;
                                    RenderPill();
                                    return;
                                }
                            }
                            // Drag the card anywhere; it keeps that place until the next run. The drag is
                            // ours (mouse capture), not the system's modal move loop: in that loop the
                            // animation timer kept redrawing the card at its old place, so it flickered.
                            dragFrom = pet.PointToScreen(e.Location);
                            dragBody = petBody;
                            petDragging = true;
                            petDragged = false;
                            dragSwallowClick = false;
                            pet.Capture = true;
                        };
                        pet.MouseCaptureChanged += delegate { if (petDragging && !pet.Capture) EndPetDrag(); };
                        pet.MouseUp += delegate (object s, MouseEventArgs e)
                        {
                            bool hadPressed = pressedBtn.Length > 0;
                            pressedBtn = "";
                            if (petDragging) EndPetDrag();
                            if (dragSwallowClick) { dragSwallowClick = false; return; }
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
                shownTick = Environment.TickCount;
                visible = true;
                if (clickTargetEnabled)
                {
                    ApplyCustomCursor();
                    Native.POINT cp;
                    if (Native.GetCursorPos(out cp)) ShowRestingMarkOnUi(cp.X, cp.Y);
                }
                timer.Start();
            });
        }

        /**
         * Replace Windows' hardware pointer (Normal / IBeam / Hand) with our crisp,
         * DPI-scaled stylized DSH cursor while controlling. Hardware-composited at
         * full refresh rate with zero double-arrow overlap, and always restored via
         * SystemParametersInfo(SPI_SETCURSORS) on pause, hide, exit, or crash recovery.
         */
        static void ApplyCustomCursor()
        {
            if (customCursorActive) return;
            IntPtr hCursor = IntPtr.Zero;
            try
            {
                float s = Math.Max(1f, Math.Min(3f, Scale()));
                int size = Math.Max(32, Math.Min(96, (int)Math.Round(32f * s)));
                int tipX = Math.Max(1, (int)Math.Round(2f * s));
                int tipY = Math.Max(1, (int)Math.Round(2f * s));
                using (var bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb))
                {
                    using (var g = Graphics.FromImage(bmp))
                    {
                        g.Clear(Color.Transparent);
                        g.SmoothingMode = SmoothingMode.AntiAlias;
                        var arrow = new PointF[]
                        {
                            new PointF(tipX, tipY),
                            new PointF(tipX, tipY + 19.2f * s),
                            new PointF(tipX + 5.0f * s, tipY + 14.8f * s),
                            new PointF(tipX + 8.6f * s, tipY + 22.4f * s),
                            new PointF(tipX + 11.8f * s, tipY + 20.9f * s),
                            new PointF(tipX + 8.2f * s, tipY + 13.5f * s),
                            new PointF(tipX + 14.5f * s, tipY + 13.1f * s),
                        };
                        var shadow = new PointF[arrow.Length];
                        for (int i = 0; i < arrow.Length; i++)
                            shadow[i] = new PointF(arrow[i].X + 1.0f * s, arrow[i].Y + 1.6f * s);
                        using (var sb = new SolidBrush(Color.FromArgb(88, 0, 0, 0)))
                            g.FillPolygon(sb, shadow);
                        using (var grad = new LinearGradientBrush(
                            new PointF(tipX, tipY),
                            new PointF(tipX + 15f * s, tipY + 23f * s),
                            AccentHi, Accent))
                            g.FillPolygon(grad, arrow);
                        using (var outline = new Pen(Color.FromArgb(250, 255, 255, 255), Math.Max(1.4f, 1.6f * s)))
                        {
                            outline.LineJoin = LineJoin.Round;
                            g.DrawPolygon(outline, arrow);
                        }
                    }
                    // Build a clean 32-bit premultiplied ARGB DIB cursor + all-zero monochrome AND mask
                    // so Windows DWM composites it purely on the hardware cursor plane without flicker.
                    IntPtr hbmColor = IntPtr.Zero;
                    IntPtr hbmMask = IntPtr.Zero;
                    try
                    {
                        var bmi = new Native.BITMAPINFOHEADER();
                        bmi.biSize = (uint)Marshal.SizeOf(typeof(Native.BITMAPINFOHEADER));
                        bmi.biWidth = size;
                        bmi.biHeight = -size; // top-down DIB
                        bmi.biPlanes = 1;
                        bmi.biBitCount = 32;
                        bmi.biCompression = 0; // BI_RGB
                        IntPtr bits = IntPtr.Zero;
                        IntPtr screenDc = Native.GetDC(IntPtr.Zero);
                        try { hbmColor = Native.CreateDIBSection(screenDc, ref bmi, 0, out bits, IntPtr.Zero, 0); }
                        finally { Native.ReleaseDC(IntPtr.Zero, screenDc); }
                        hbmMask = Native.CreateBitmap(size, size, 1, 1, IntPtr.Zero);
                        if (hbmColor != IntPtr.Zero && hbmMask != IntPtr.Zero && bits != IntPtr.Zero)
                        {
                            var rect = new Rectangle(0, 0, size, size);
                            BitmapData data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
                            try
                            {
                                int totalBytes = size * size * 4;
                                byte[] buf = new byte[totalBytes];
                                for (int row = 0; row < size; row++)
                                {
                                    Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)row * data.Stride), buf, row * size * 4, size * 4);
                                }
                                Marshal.Copy(buf, 0, bits, totalBytes);
                            }
                            finally { bmp.UnlockBits(data); }
                            var ii = new Native.ICONINFO();
                            ii.fIcon = false;
                            ii.xHotspot = tipX;
                            ii.yHotspot = tipY;
                            ii.hbmColor = hbmColor;
                            ii.hbmMask = hbmMask;
                            hCursor = Native.CreateIconIndirect(ref ii);
                        }
                    }
                    finally
                    {
                        if (hbmColor != IntPtr.Zero) Native.DeleteObject(hbmColor);
                        if (hbmMask != IntPtr.Zero) Native.DeleteObject(hbmMask);
                    }
                }
                if (hCursor == IntPtr.Zero) return;
                // Disable Windows' "Hide pointer while typing" (SPI_SETMOUSEVANISH) temporarily so
                // synthetic keyboard typing never makes our hardware cursor vanish for 1-2 seconds.
                if (!disabledMouseVanish)
                {
                    bool vanishOn = false;
                    if (Native.SystemParametersInfo(Native.SPI_GETMOUSEVANISH, 0, out vanishOn, 0) && vanishOn)
                    {
                        if (Native.SystemParametersInfo(Native.SPI_SETMOUSEVANISH, 0, IntPtr.Zero, 0))
                            disabledMouseVanish = true;
                    }
                }
                uint[] ids = new uint[] { Native.OCR_NORMAL, Native.OCR_IBEAM, Native.OCR_HAND, Native.OCR_APPSTARTING, Native.OCR_WAIT };
                bool anyApplied = false;
                for (int i = 0; i < ids.Length; i++)
                {
                    IntPtr dup = Native.CopyIcon(hCursor);
                    if (dup == IntPtr.Zero) continue;
                    if (Native.SetSystemCursor(dup, ids[i])) anyApplied = true;
                    else Native.DestroyIcon(dup);
                }
                if (anyApplied) customCursorActive = true;
            }
            catch (Exception) { }
            finally
            {
                if (hCursor != IntPtr.Zero) Native.DestroyIcon(hCursor);
            }
        }

        /** Reload the user's native Windows cursor scheme and mouse-vanish setting (idempotent & crash-safe). */
        public static void RestoreSystemCursor(bool force)
        {
            if (disabledMouseVanish)
            {
                try { Native.SystemParametersInfo(Native.SPI_SETMOUSEVANISH, 0, new IntPtr(1), 0); } catch (Exception) { }
                disabledMouseVanish = false;
            }
            if (!force && !customCursorActive) return;
            try { Native.SystemParametersInfo(Native.SPI_SETCURSORS, 0, IntPtr.Zero, 0); } catch (Exception) { }
            customCursorActive = false;
        }

        public static void Status(string newStatus)
        {
            if (thread == null || !visible) return;
            UiWithin(delegate { status = newStatus; RenderPill(); }, 0);
        }

        /** Latest host-provided reasoning, brief reply text, and recent operations, oldest first. */
        public static void PetUpdate(string thinking, string reply, List<string> steps, int total)
        {
            if (thread == null || !visible || !petMode || petFinished) return;
            invoker.BeginInvoke((MethodInvoker)delegate
            {
                if (petFinished) return;
                if (thinking != petThinking && thinking.Length > petThinking.Length) petThinkingAt = DateTime.UtcNow;
                if (total > 0) petTotal = total;
                petThinking = thinking;
                petReply = reply ?? "";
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
                RestoreSystemCursor(false);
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
            Ui(delegate
            {
                paused = value;
                if (!value) handoff = "";
                if (paused) { HideMark(); RestoreSystemCursor(false); }
                else if (visible && clickTargetEnabled && !petFinished) { ApplyCustomCursor(); Native.POINT cp; if (Native.GetCursorPos(out cp)) ShowRestingMarkOnUi(cp.X, cp.Y); }
                RenderPill();
            });
        }

        /** `continued`: another wait right after the previous one, so the pill keeps counting from where it was. */
        public static void SetWaiting(bool value, bool continued)
        {
            if (thread == null) return;
            if (value) SkipWaitRequested = false;
            UiWithin(delegate
            {
                petWaiting = value;
                if (value) { if (!continued) petWaitingSince = DateTime.UtcNow; lastPhaseSec = -1; }
                if (visible) RenderPill();
            }, 0);
        }

        public static void SetPhase(string phase, string detail)
        {
            if (thread == null) return;
            UiWithin(delegate
            {
                string next = phase ?? "";
                string nextDetail = detail ?? "";
                bool changed = petPhase != next || petPhaseDetail != nextDetail;
                if (petPhase != next)
                {
                    petPhase = next;
                    petPhaseSince = DateTime.UtcNow;
                    lastPhaseSec = -1;
                }
                petPhaseDetail = nextDetail;
                if (visible && !petFinished && changed) RenderPill();
            }, 0);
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
                RestoreSystemCursor(false);
                CloseInput(false);
                CloseSketch(false);
                CloseCallout();
                ClosePick(false, -1, "");
                EndDemo(false);
                CloseNoGo();
                handoff = "";
                petFinished = false;
                barMenu = false;
                hoverAnim.Clear();
                tickerText = "";
                tickerLag = 0;
                petWaiting = false;
                petPhase = "";
                petPhaseDetail = "";
                lastPhaseSec = -1;
                SkipWaitRequested = false;
                petReply = "";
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
            RestoreSystemCursor(false);
            if (thread == null) return;
            try { Hide(); Ui(delegate { Application.ExitThread(); }); } catch (Exception) { }
            RestoreSystemCursor(false);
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
        static Bitmap DrawMark(string text, Color color, float scale, bool flipX, bool flipY, bool ripple, bool drawArrow, out int cx, out int cy)
        {
            float s = Math.Max(0.75f, Math.Min(3f, scale));
            float px = 1.333f * s;
            float glowR = (ripple ? 20f : 17f) * s;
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

                // Offsets relative to the pointer tip at (0, 0). When not showing a click ripple,
                // keep the layered pill strictly outside the hardware cursor's bounding box so
                // Windows DWM never flickers the hardware cursor plane over WDA_EXCLUDEFROMCAPTURE.
                float tagX = flipX ? (-10f * s - pillW) : (ripple ? 14f * s : 16f * s);
                float tagY = flipY ? (-10f * s - pillH) : (ripple ? 16f * s : 21f * s);

                float minX = ripple ? Math.Min(-glowR, pillW > 0 ? tagX : 0f) - pad : (pillW > 0 ? tagX - pad : 0f);
                float maxX = ripple ? Math.Max(glowR, Math.Max(14f * s, pillW > 0 ? tagX + pillW : 0f)) + pad : (pillW > 0 ? tagX + pillW + pad : 1f);
                float minY = ripple ? Math.Min(-glowR, pillH > 0 ? tagY : 0f) - pad : (pillH > 0 ? tagY - pad : 0f);
                float maxY = ripple ? Math.Max(glowR, Math.Max(22f * s, pillH > 0 ? tagY + pillH : 0f)) + pad : (pillH > 0 ? tagY + pillH + pad + 2f * s : 1f);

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

                    // 1. Soft radial spotlight ONLY on post-click ripples (avoid overlapping the live hardware cursor).
                    if (ripple)
                    {
                        using (var spot = new GraphicsPath())
                        {
                            spot.AddEllipse(cx - glowR, cy - glowR, glowR * 2f, glowR * 2f);
                            using (var glow = new PathGradientBrush(spot))
                            {
                                glow.CenterPoint = new PointF(cx, cy);
                                glow.CenterColor = Color.FromArgb(135, color);
                                glow.SurroundColors = new Color[] { Color.FromArgb(0, color) };
                                g.FillPath(glow, spot);
                            }
                        }
                    }

                    // 2. Post-click delicate ripple ring + crisp center dot so exact placement
                    // reads cleanly in screenshots without drawing a duplicate frozen arrow.
                    if (ripple)
                    {
                        float rr = 11.5f * s;
                        using (var ringHalo = new Pen(Color.FromArgb(145, 255, 255, 255), Math.Max(2.5f, 3.2f * s)))
                            g.DrawEllipse(ringHalo, cx - rr, cy - rr, rr * 2f, rr * 2f);
                        using (var ring = new Pen(Color.FromArgb(235, color), Math.Max(1.6f, 2f * s)))
                            g.DrawEllipse(ring, cx - rr, cy - rr, rr * 2f, rr * 2f);
                        float dr = 3.2f * s;
                        using (var dotHalo = new SolidBrush(Color.FromArgb(245, 255, 255, 255)))
                            g.FillEllipse(dotHalo, cx - dr - 1.2f * s, cy - dr - 1.2f * s, (dr + 1.2f * s) * 2f, (dr + 1.2f * s) * 2f);
                        using (var dot = new SolidBrush(Color.FromArgb(255, color)))
                            g.FillEllipse(dot, cx - dr, cy - dr, dr * 2f, dr * 2f);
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

                    // 4. Vector cursor arrow ONLY for capturable post-click markers (screenshots do not
                    // capture Windows' hardware cursor). Live resting/gliding states omit the fake arrow
                    // so Windows' native cursor never double-renders on top of a duplicate arrow.
                    if (drawArrow)
                    {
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

        /** Move or render the mark form: uses ultra-fast SetWindowPos when only (x, y) changed. */
        static void PlaceMarkOnUi(int x, int y, string text, Color color, int holdMs, bool capturable, bool ripple, bool resting)
        {
            lastMarkX = x;
            lastMarkY = y;
            hasLastMark = true;
            if (markForm == null)
            {
                markForm = new LayeredForm(true);
                markForm.Show();
                hasCachedMarkBitmap = false;
            }
            markForm.SetCapturable(capturable || !ExcludeFromCapture);
            NoteFeedback(markForm.Handle);
            float scale; Rectangle mon;
            MonitorAt(x, y, out scale, out mon);
            float s = Math.Max(0.75f, Math.Min(3f, scale));
            string labelText = text ?? "";
            int estW = (int)((Math.Max(6, labelText.Length) * 11 + 36) * s);
            bool flipX = !mon.IsEmpty && x + estW > mon.Right;
            bool flipY = !mon.IsEmpty && y + (int)(52 * s) > mon.Bottom;
            // The live hardware pointer itself is styled via SetSystemCursor (no duplicate frozen arrow).
            bool drawArrow = false;

            bool sameVisual = hasCachedMarkBitmap
                && Math.Abs(scale - cachedMarkScale) < 0.01f
                && flipX == cachedMarkFlipX && flipY == cachedMarkFlipY
                && ripple == cachedMarkRipple && drawArrow == cachedMarkArrow
                && labelText == cachedMarkText && color.ToArgb() == cachedMarkColor.ToArgb();

            if (sameVisual)
            {
                // Pure DWM sprite move (< 0.05ms, zero GDI+ redraw) for native-smooth cursor tracking.
                Native.SetWindowPos(markForm.Handle, IntPtr.Zero, x - cachedMarkCx, y - cachedMarkCy, 0, 0, 0x0001 | 0x0004 | 0x0010);
            }
            else
            {
                int cx, cy;
                using (var bmp = DrawMark(labelText, color, scale, flipX, flipY, ripple, drawArrow, out cx, out cy))
                {
                    markForm.SetBitmap(bmp, new Rectangle(x - cx, y - cy, bmp.Width, bmp.Height), 255);
                }
                cachedMarkScale = scale;
                cachedMarkFlipX = flipX;
                cachedMarkFlipY = flipY;
                cachedMarkRipple = ripple;
                cachedMarkArrow = drawArrow;
                cachedMarkText = labelText;
                cachedMarkColor = color;
                cachedMarkCx = cx;
                cachedMarkCy = cy;
                hasCachedMarkBitmap = true;
                markForm.KeepOnTop();
            }
            NoteFeedback(markForm.Handle);
            markActive = true;
            markIsResting = resting;
            markExpiresAt = holdMs > 0 ? DateTime.UtcNow.AddMilliseconds(holdMs) : DateTime.MaxValue;
            if (!timer.Enabled) timer.Start();
        }

        static void SyncRestingCursorOnUi()
        {
            Interlocked.Exchange(ref mouseMovePending, 0);
            if (!visible || !clickTargetEnabled || petFinished || paused || !markActive || !markIsResting) return;
            PlaceMarkOnUi(latestMouseX, latestMouseY, cursorBadge, Accent, 0, false, false, true);
        }

        /**
         * Glide the OS cursor and the DSH badge to (x, y) together. Frames are
         * locked to the display's refresh (DwmFlush), positions follow a
         * minimum-jerk curve sampled from a stopwatch, and the duration grows
         * with the distance, so the pointer moves like a hand, not in steps.
         */
        public static void GlideMark(int x, int y, string text, Color color, int holdMs, bool capturable, bool ripple)
        {
            int startX, startY;
            Native.POINT cur;
            if (Native.GetCursorPos(out cur)) { startX = cur.X; startY = cur.Y; }
            else if (hasLastMark) { startX = lastMarkX; startY = lastMarkY; }
            else { startX = x; startY = y; }
            Ensure();
            gliding = true;
            try
            {
                AnimatePointer(startX, startY, x, y, 0, delegate(int ix, int iy)
                {
                    try { Native.SetCursorPos(ix, iy); } catch (Exception) { }
                    // Never wait for the UI thread mid-glide: the latest point wins, older ones are dropped.
                    glideX = ix; glideY = iy; glideText = text; glideColor = color; glideHold = holdMs;
                    if (Interlocked.Exchange(ref glidePending, 1) == 0)
                    {
                        try { invoker.BeginInvoke((MethodInvoker)PlaceGlideOnUi); }
                        catch (Exception) { Interlocked.Exchange(ref glidePending, 0); }
                    }
                });
            }
            finally { gliding = false; }
            try { Native.SetCursorPos(x, y); } catch (Exception) { }
            Mark(x, y, text, color, holdMs, false, false);
        }

        static volatile bool gliding;
        static volatile int glideX, glideY, glideHold;
        static volatile string glideText = "";
        static Color glideColor;
        static int glidePending;

        static void PlaceGlideOnUi()
        {
            Interlocked.Exchange(ref glidePending, 0);
            if (!gliding) return;
            PlaceMarkOnUi(glideX, glideY, glideText, glideColor, glideHold, false, false, false);
        }

        /** Glide duration for a move of `dist` pixels: short hops stay quick, long sweeps stay readable. */
        public static double GlideDurationMs(double dist)
        {
            // Quick but still readable: ~120 ms for a short hop, at most 240 ms across the screen.
            return Math.Max(90.0, Math.Min(240.0, 60.0 + Math.Sqrt(dist) * 5.0));
        }

        /** Minimum-jerk position profile (10t^3 - 15t^4 + 6t^5): zero velocity and acceleration at both ends. */
        public static double MinimumJerk(double t)
        {
            if (t <= 0) return 0;
            if (t >= 1) return 1;
            return t * t * t * (10.0 + t * (-15.0 + 6.0 * t));
        }

        /**
         * Drive `step` once per displayed frame from (x0, y0) to (x1, y1), stopping
         * just before the end (callers place the final point themselves).
         * durationMs <= 0 picks GlideDurationMs. Moves under 10 px are not animated.
         */
        public static void AnimatePointer(int x0, int y0, int x1, int y1, double durationMs, Action<int, int> step)
        {
            double dist = Math.Sqrt((double)(x1 - x0) * (x1 - x0) + (double)(y1 - y0) * (y1 - y0));
            if (dist < 10.0) return;
            if (durationMs <= 0) durationMs = GlideDurationMs(dist);
            bool highRes = false;
            bool vsync = true;
            int lastX = x0, lastY = y0;
            try
            {
                highRes = Native.timeBeginPeriod(1) == 0;
                var sw = Stopwatch.StartNew();
                while (true)
                {
                    // Wait for the next composed frame first, then place the pointer for that frame's time.
                    if (vsync)
                    {
                        try { vsync = Native.DwmFlush() == 0; } catch (Exception) { vsync = false; }
                    }
                    if (!vsync) Thread.Sleep(4);
                    double elapsed = sw.Elapsed.TotalMilliseconds;
                    if (elapsed >= durationMs) break;
                    double e = MinimumJerk(elapsed / durationMs);
                    int ix = x0 + (int)Math.Round((x1 - x0) * e);
                    int iy = y0 + (int)Math.Round((y1 - y0) * e);
                    if (ix == lastX && iy == lastY) continue;
                    lastX = ix; lastY = iy;
                    step(ix, iy);
                }
            }
            finally
            {
                if (highRes) { try { Native.timeEndPeriod(1); } catch (Exception) { } }
            }
        }

        static void ShowRestingMarkOnUi(int x, int y)
        {
            PlaceMarkOnUi(x, y, cursorBadge, Accent, 0, false, false, true);
        }

        public static void Mark(int x, int y, string text, Color color, int holdMs, bool capturable, bool ripple)
        {
            Ensure();
            UiWithin(delegate { PlaceMarkOnUi(x, y, text, color, holdMs, capturable, ripple, false); }, 250);
        }

        // ---- Click feedback: animated on its own thread so a busy UI thread never makes it stutter. ----
        // Where our click feedback drew recently: rectangle and the tick until which it counts.
        static readonly List<KeyValuePair<Rectangle, int>> feedbackSpots = new List<KeyValuePair<Rectangle, int>>();
        const int FeedbackSpotMs = 250;

        static void NoteFeedback(IntPtr hwnd)
        {
            Native.RECT r;
            if (hwnd == IntPtr.Zero || !Native.GetWindowRect(hwnd, out r) || r.Right <= r.Left) return;
            var rect = Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom);
            int until = Environment.TickCount + FeedbackSpotMs;
            lock (feedbackSpots)
            {
                feedbackSpots.RemoveAll(delegate (KeyValuePair<Rectangle, int> e) { return e.Key == rect || unchecked(e.Value - Environment.TickCount) < 0; });
                feedbackSpots.Add(new KeyValuePair<Rectangle, int>(rect, until));
            }
        }

        /**
         * Screen rectangles where our own click feedback (pointer badge, click
         * ripple) moved, animated or disappeared in the last moment. Both are
         * capturable on purpose, so the model sees where it clicked, but their
         * animation must not count as the app still changing. A badge resting
         * in place is not listed, so changes next to it still count.
         */
        public static List<Rectangle> FeedbackBounds()
        {
            var list = new List<Rectangle>();
            int now = Environment.TickCount;
            lock (feedbackSpots)
                foreach (var e in feedbackSpots)
                    if (unchecked(e.Value - now) >= 0) list.Add(e.Key);
            return list;
        }

        static Thread fxThread;
        static Control fxInvoker;
        static System.Windows.Forms.Timer fxTimer;
        static LayeredForm fxForm;
        static readonly Stopwatch fxClock = new Stopwatch();
        static int fxX, fxY, fxHold, fxCx, fxCy;
        static string fxText = "";
        static Color fxColor;
        static float fxScale = 1f;
        static bool fxFlipX, fxFlipY, fxHighRes;

        static void OnFxThread(MethodInvoker action)
        {
            if (fxThread == null)
            {
                var ready = new ManualResetEvent(false);
                fxThread = new Thread(delegate ()
                {
                    fxInvoker = new Control();
                    var force = fxInvoker.Handle;
                    fxTimer = new System.Windows.Forms.Timer();
                    fxTimer.Interval = 10;
                    fxTimer.Tick += delegate { FxFrame(); };
                    ready.Set();
                    Application.Run();
                });
                fxThread.IsBackground = true;
                fxThread.Priority = ThreadPriority.AboveNormal;
                fxThread.SetApartmentState(ApartmentState.STA);
                fxThread.Start();
                ready.WaitOne();
            }
            try { fxInvoker.BeginInvoke(action); } catch (Exception) { }
        }

        /** The click marker stays capturable, so the next screenshot still shows the model where it clicked. */
        static void ShowClickRippleOnUi(int x, int y, string text, Color color, int holdMs)
        {
            float scale; Rectangle mon;
            MonitorAt(x, y, out scale, out mon);
            float s = Math.Max(0.75f, Math.Min(3f, scale));
            string labelText = text ?? "";
            int estW = (int)((Math.Max(6, labelText.Length) * 11 + 36) * s);
            bool flipX = !mon.IsEmpty && x + estW > mon.Right;
            bool flipY = !mon.IsEmpty && y + (int)(52 * s) > mon.Bottom;
            OnFxThread(delegate
            {
                if (fxForm == null)
                {
                    fxForm = new LayeredForm(true);
                    fxForm.SetCapturable(true);
                    fxForm.Show();
                }
                fxX = x; fxY = y; fxText = labelText; fxColor = color; fxHold = Math.Max(420, holdMs);
                fxScale = scale; fxFlipX = flipX; fxFlipY = flipY;
                fxClock.Restart();
                if (!fxHighRes) { try { fxHighRes = Native.timeBeginPeriod(1) == 0; } catch (Exception) { } }
                FxFrame();
                fxForm.KeepOnTop();
                fxTimer.Start();
            });
        }

        static void HideClickRipple() { if (fxThread != null) OnFxThread(EndFx); }

        static void EndFx()
        {
            if (fxTimer != null) fxTimer.Stop();
            if (fxHighRes) { try { Native.timeEndPeriod(1); } catch (Exception) { } fxHighRes = false; }
            if (fxForm != null) { NoteFeedback(fxForm.Handle); fxForm.Close(); fxForm = null; }
        }

        static void FxFrame()
        {
            if (fxForm == null) { EndFx(); return; }
            double ms = fxClock.Elapsed.TotalMilliseconds;
            if (ms >= fxHold) { EndFx(); return; }
            double fadeOut = Math.Min(1.0, (fxHold - ms) / 180.0);
            using (var bmp = DrawClickFx(fxText, fxColor, fxScale, fxFlipX, fxFlipY, ms / 1000.0, out fxCx, out fxCy))
                fxForm.SetBitmap(bmp, new Rectangle(fxX - fxCx, fxY - fxCy, bmp.Width, bmp.Height), (byte)(255 * fadeOut));
            NoteFeedback(fxForm.Handle);
            // Once the motion settles only the fade remains: slow the timer down.
            fxTimer.Interval = ms < 600 ? 10 : 30;
        }

        static float EaseOutCubic(double t) { t = Math.Max(0, Math.Min(1, t)); return (float)(1 - Math.Pow(1 - t, 3)); }

        /** One frame of the click feedback, `t` seconds after the click: two rings spread and fade, the dot pops, the tag slides in. */
        static Bitmap DrawClickFx(string text, Color color, float scale, bool flipX, bool flipY, double t, out int cx, out int cy)
        {
            float s = Math.Max(0.75f, Math.Min(3f, scale));
            float px = 1.333f * s;
            float maxR = 30f * s, pad = 4f * s;
            using (var font = new Font("Microsoft YaHei UI", 7.8f * px, FontStyle.Bold, GraphicsUnit.Pixel))
            using (var fmt = new StringFormat(StringFormat.GenericTypographic))
            {
                fmt.FormatFlags |= StringFormatFlags.MeasureTrailingSpaces | StringFormatFlags.NoWrap;
                SizeF textSize;
                using (var probe = new Bitmap(1, 1)) using (var mg = Graphics.FromImage(probe))
                    textSize = string.IsNullOrEmpty(text) ? SizeF.Empty : mg.MeasureString(text, font, 10000, fmt);
                float pillW = textSize.Width > 0 ? (float)Math.Ceiling(textSize.Width + 16f * s) : 0f;
                float pillH = textSize.Height > 0 ? Math.Max(20f * s, (float)Math.Ceiling(textSize.Height + 7f * s)) : 0f;
                float tagX = flipX ? (-12f * s - pillW) : 13f * s;
                float tagY = flipY ? (-12f * s - pillH) : 15f * s;
                float minX = Math.Min(-maxR, pillW > 0 ? tagX : 0f) - pad, maxX = Math.Max(maxR, pillW > 0 ? tagX + pillW : 0f) + pad;
                float minY = Math.Min(-maxR, pillH > 0 ? tagY - 6f * s : 0f) - pad, maxY = Math.Max(maxR, pillH > 0 ? tagY + pillH + 8f * s : 0f) + pad;
                int W = Math.Max(1, (int)Math.Ceiling(maxX - minX)), H = Math.Max(1, (int)Math.Ceiling(maxY - minY));
                cx = (int)Math.Round(-minX); cy = (int)Math.Round(-minY);
                var bmp = new Bitmap(W, H, PixelFormat.Format32bppArgb);
                using (var g = Graphics.FromImage(bmp))
                {
                    g.Clear(Color.Transparent);
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    // A soft press shadow that blooms and fades.
                    float pb = EaseOutCubic(t / 0.35);
                    float fr = (5f + 13f * pb) * s;
                    using (var b = new SolidBrush(Color.FromArgb((int)(60 * (1 - pb)), color))) g.FillEllipse(b, cx - fr, cy - fr, 2 * fr, 2 * fr);
                    // Two rings, the second a beat later.
                    for (int i = 0; i < 2; i++)
                    {
                        double p = (t - i * 0.09) / 0.52;
                        if (p <= 0 || p >= 1) continue;
                        float e = EaseOutCubic(p);
                        float r = (6f + (maxR - 8f * s) / s * e) * s;
                        int a = (int)((i == 0 ? 210 : 140) * Math.Pow(1 - p, 1.6));
                        using (var pen = new Pen(Color.FromArgb(a, color), Math.Max(1f, (2.6f - 1.6f * e) * s))) g.DrawEllipse(pen, cx - r, cy - r, 2 * r, 2 * r);
                    }
                    // The dot: pops slightly past full size, then settles.
                    double dp = t / 0.22;
                    float pop = dp >= 1 ? 1f : dp < 0.55 ? (float)(0.35 + 0.95 * EaseOutCubic(dp / 0.55)) : (float)(1.3 - 0.3 * EaseOutCubic((dp - 0.55) / 0.45));
                    float dr = 3.6f * s * pop;
                    using (var halo = new SolidBrush(Color.FromArgb(240, 255, 255, 255))) g.FillEllipse(halo, cx - dr - 1.6f * s, cy - dr - 1.6f * s, 2 * (dr + 1.6f * s), 2 * (dr + 1.6f * s));
                    using (var dot = new SolidBrush(color)) g.FillEllipse(dot, cx - dr, cy - dr, 2 * dr, 2 * dr);
                    // The tag fades in and slides toward the point.
                    if (pillW > 0)
                    {
                        float ta = EaseOutCubic((t - 0.05) / 0.18);
                        if (ta > 0.01f)
                        {
                            float slide = (1 - ta) * 5f * s * (flipY ? -1 : 1);
                            var rect = new RectangleF(cx + tagX, cy + tagY + slide, pillW, pillH);
                            using (var sp = Rounded(new RectangleF(rect.X, rect.Y + 2f * s, rect.Width, rect.Height), pillH / 2f))
                            using (var sb = new SolidBrush(Color.FromArgb((int)(50 * ta), 0, 0, 0))) g.FillPath(sb, sp);
                            using (var pp = Rounded(rect, pillH / 2f))
                            {
                                using (var fill = new SolidBrush(Color.FromArgb((int)(242 * ta), color))) g.FillPath(fill, pp);
                                using (var border = new Pen(Color.FromArgb((int)(200 * ta), 255, 255, 255), Math.Max(1f, s))) g.DrawPath(border, pp);
                            }
                            using (var fg = new SolidBrush(Color.FromArgb((int)(255 * ta), 255, 255, 255)))
                                g.DrawString(text, font, fg, rect.X + (pillW - textSize.Width) / 2f, rect.Y + (pillH - textSize.Height) / 2f - 0.5f * s, fmt);
                        }
                    }
                }
                return bmp;
            }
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
            Ensure();
            UiWithin(delegate
            {
                ShowClickRippleOnUi(x, y, verb + " " + coordLabel, color, 750);
                // Keep the live DSH badge immediately tracking the pointer without freezing at the click spot.
                if (visible && clickTargetEnabled && !petFinished && !paused)
                {
                    Native.POINT cp;
                    if (Native.GetCursorPos(out cp)) ShowRestingMarkOnUi(cp.X, cp.Y);
                    else ShowRestingMarkOnUi(x, y);
                }
            }, 0);
        }

        static void HideMark()
        {
            HideClickRipple();
            markActive = false;
            markIsResting = false;
            hasCachedMarkBitmap = false;
            markExpiresAt = DateTime.MinValue;
            if (markForm != null)
            {
                NoteFeedback(markForm.Handle);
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
            UiWithin(delegate { pillAtBottom = !pillAtBottom; RenderPill(); }, 300);
            Thread.Sleep(30);
        }

        // pause / resume / stop, from Esc or the pill buttons.
        static void Press(string action)
        {
            if (action == "menu") { barMenu = !barMenu; barMenuAt = DateTime.UtcNow; barOutsideTick = Environment.TickCount; RenderPill(); return; }
            if (action.StartsWith("m_")) { barMenu = false; Press(action.Substring(2)); return; }
            barMenu = false;
            if (action == "steps") action = "expand";
            if (action == "open_host") { Program.EmitEvent("open_host", "button"); RenderPill(); return; }
            if (action == "sketch") { if (pick != null || demo) return; if (sketch == null) OpenSketch(); else CloseSketch(false); return; }
            if (action == "demo") { if (pick != null) return; if (demo) EndDemo(true); else StartDemo(); return; }
            if (action == "resume" && demo) { EndDemo(true); return; }
            if (action == "resume" && pick != null) { ClosePick(true, -1, ""); return; }
            if (action == "stop") { CloseSketch(false); CloseCallout(); ClosePick(false, -1, ""); EndDemo(false); CloseNoGo(); handoff = ""; paused = false; petWaiting = false; SkipWaitRequested = true; RestoreSystemCursor(false); Program.EmitEvent("stop", "button"); }
            else if (action == "skip_wait") { petWaiting = false; SkipWaitRequested = true; Program.EmitEvent("skip_wait", "button"); }
            else if (action == "pause") { paused = true; HideMark(); RestoreSystemCursor(false); Program.EmitEvent("pause", "user"); }
            else if (action == "resume")
            {
                paused = false; pausedByInput = false; handoff = "";
                if (visible && clickTargetEnabled && !petFinished) { ApplyCustomCursor(); Native.POINT cp; if (Native.GetCursorPos(out cp)) ShowRestingMarkOnUi(cp.X, cp.Y); }
                Program.EmitEvent("resume", "user");
            }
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
            if (!paused) { paused = true; pausedByInput = true; HideMark(); RestoreSystemCursor(false); Program.EmitEvent("pause", "input"); }
            bool dark = DarkTheme() || (petMode && BarStyle());
            float px = 1.333f * Scale();
            input = new InputBox(new Font("Microsoft YaHei UI", 10f * px, FontStyle.Regular, GraphicsUnit.Pixel),
                dark ? Color.FromArgb(52, 51, 49) : Color.White, dark ? Color.FromArgb(244, 243, 241) : Color.FromArgb(31, 30, 29),
                "告诉 AI 接下来做什么（Enter 发送，Esc 取消）");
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
            if (pausedByInput)
            {
                paused = false; pausedByInput = false;
                if (visible && clickTargetEnabled && !petFinished) { ApplyCustomCursor(); Native.POINT cp; if (Native.GetCursorPos(out cp)) ShowRestingMarkOnUi(cp.X, cp.Y); }
                Program.EmitEvent("resume", "input");
            }
            var target = beforeInput;
            beforeInput = IntPtr.Zero;
            if (restoreFocus && target != IntPtr.Zero && Native.IsWindow(target))
                ThreadPool.QueueUserWorkItem(delegate { try { Windows.Focus(target); } catch (Exception) { } });
            if (visible) RenderPill();
        }

        /** The user is at the keyboard or mouse, so the agent holds (never in quiet / background modes, where it works beside them). */
        static bool Typing() { return userPauses && unchecked(Environment.TickCount - lastTyping) < idleMs; }

        static int lastHealTick;

        static void Tick()
        {
            if (unchecked(Environment.TickCount - lastHealTick) > 1000)
            {
                lastHealTick = Environment.TickCount;
                PassThrough.Heal(PetHwnd);
                PassThrough.Heal(CardLayer.Hwnd);
            }
            if (markActive && DateTime.UtcNow >= markExpiresAt)
            {
                if (visible && clickTargetEnabled && !petFinished && !paused)
                {
                    Native.POINT cp;
                    if (Native.GetCursorPos(out cp)) ShowRestingMarkOnUi(cp.X, cp.Y);
                    else if (hasLastMark) ShowRestingMarkOnUi(lastMarkX, lastMarkY);
                }
                else
                    HideMark();
            }
            if (!visible)
            {
                if (!markActive) timer.Stop();
                return;
            }
            if (visible && clickTargetEnabled && !petFinished && !paused && !markActive)
            {
                Native.POINT cp;
                if (Native.GetCursorPos(out cp)) ShowRestingMarkOnUi(cp.X, cp.Y);
            }
            else if (visible && clickTargetEnabled && !petFinished && !paused && markActive && markIsResting)
            {
                Native.POINT cp;
                if (Native.GetCursorPos(out cp) && (Math.Abs(cp.X - lastMarkX) > 2 || Math.Abs(cp.Y - lastMarkY) > 2))
                    ShowRestingMarkOnUi(cp.X, cp.Y);
            }
            if (petMode && BarStyle() && pet != null)
            {
                if (barMenu)
                {
                    Native.POINT mp; Native.GetCursorPos(out mp);
                    if (pet.Physical.Contains(mp.X, mp.Y)) barOutsideTick = Environment.TickCount;
                    else if (unchecked(Environment.TickCount - barOutsideTick) > 1200 || (Native.GetAsyncKeyState(0x01) & 0x8000) != 0) { barMenu = false; RenderPill(); }
                }
                // While the frame pump runs it draws every frame; this 25 fps tick only keeps the ambient pulse going.
                if (!gliding && !pumpRun && BarAnimating()) RenderPill();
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
            else if (!paused && (petWaiting || petPhase == "llm"))
            {
                int sec = (int)Math.Max(0, Math.Floor((DateTime.UtcNow - (petWaiting ? petWaitingSince : petPhaseSince)).TotalSeconds));
                if (sec != lastPhaseSec) { lastPhaseSec = sec; RenderPill(); }
            }
            if ((int)(t * 25) % 50 == 0)
            {
                foreach (var g in glows) g.KeepOnTop();
                if (pill != null) pill.KeepOnTop();
                if (pet != null) pet.KeepOnTop();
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
                main = demo ? "正在示范" : pick != null ? "等你选择" : sketch != null ? "正在圈画" : handoff.Length > 0 ? "等你操作" : "已暂停";
                sub = demo ? "你来做一遍，AI 看着学" : pick != null ? pickQuestion + " · 点一个圈" : sketch != null ? "Enter 发送，Esc 取消" : handoff.Length > 0 ? handoff + " · 完成后点继续" : "按 Esc 继续";
                actions = new[] { "resume", "stop" }; captions = new[] { demo ? "完成示范" : pick != null ? "都不是" : "继续", "停止控制" };
                return;
            }
            main = label;
            sub = Typing() ? "你正在操作，已暂停" : status.Length > 0 ? status : "Esc 暂停";
            if (petWaiting)
            {
                actions = new[] { "skip_wait", "stop" }; captions = new[] { "跳过等待", "停止控制" };
                return;
            }
            actions = new[] { "sketch", "stop" }; captions = new[] { "圈画", "停止控制" };
        }

        static string Key()
        {
            string main, sub; string[] actions, captions;
            Content(out main, out sub, out actions, out captions);
            return main + "|" + sub + "|" + string.Join(",", actions) + "|" + pillAtBottom + "|" + Typing() + "|" + petWaiting + "|" + (sketch != null) + "|" + handoff + "|" + demo + "|" + (pick != null);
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
            if (act == "stop") return "停止控制并回到 DSH";
            if (act == "skip_wait") return "跳过等待，立即继续";
            if (act == "pause") return "暂停操控";
            if (act == "resume") return "继续操控";
            if (act == "expand") return petExpanded ? "收起详情" : "展开详情";
            if (act == "input") return input != null ? "关闭输入框" : "输入新指令";
            if (act == "close") return "关闭卡片";
            if (act == "send") return "发送指令";
            return "";
        }

        // ---- The top progress bar ("bar" pet style): one pill at the top of the screen. ----
        static readonly Color BarBlue = Color.FromArgb(77, 107, 254);   // #4D6BFE
        static readonly Color BarGreen = Color.FromArgb(93, 187, 122);  // #5DBB7A
        static bool barMenu;
        static DateTime barMenuAt = DateTime.MinValue;
        static int barOutsideTick;
        static bool barHover;
        static Point barPos = Point.Empty;
        static DateTime barLastFrame = DateTime.UtcNow;
        static DateTime hoverSince = DateTime.UtcNow;
        static readonly Dictionary<string, float> hoverAnim = new Dictionary<string, float>();
        static string tickerText = "";
        static float tickerLag;
        static DateTime petThinkingAt = DateTime.MinValue;
        static int petTotal;

        static bool BarStyle() { return petSize == "bar"; }

        /** Test hook: open the menu and/or pretend the pointer rests on a button. */
        public static void BarDebug(bool menu, string hover, bool expand)
        {
            if (thread == null) return;
            Ui(delegate { petExpanded = expand; barMenu = menu; barMenuAt = DateTime.UtcNow.AddSeconds(-1); barOutsideTick = Environment.TickCount + 600000; hoveredBtn = hover; hoverSince = DateTime.UtcNow.AddSeconds(-1); barHover = hover.Length > 0 || menu; if (visible) RenderPill(); });
        }

        /** Animation clock in seconds since the bar showed. */
        static double BarClock() { return (DateTime.UtcNow - shownAt).TotalSeconds; }

        /** The model is producing reasoning right now (or the request is in flight). */
        static bool BarThinking()
        {
            if (petFinished || paused || petWaiting || Typing()) return false;
            if (petReply.Length > 0) return false;
            if (petPhase == "llm" || petPhase == "typing") return true;
            return (DateTime.UtcNow - petThinkingAt).TotalMilliseconds < 1600;
        }

        /** Eased per-button hover amount, 0..1, advanced by real time. */
        static float HoverAmount(string act, float dt)
        {
            float cur;
            if (!hoverAnim.TryGetValue(act, out cur)) cur = 0;
            float target = hoveredBtn == act ? 1f : 0f;
            float k = (float)(1 - Math.Exp(-dt / 0.07));
            cur += (target - cur) * k;
            if (Math.Abs(target - cur) < 0.01f) cur = target;
            hoverAnim[act] = cur;
            return cur;
        }

        /**
         * A short-lived animation the user is watching (hover easing, the menu
         * opening, the ticker catching up): drawn at the display's refresh rate.
         * The ambient pulse and shimmer stay on the 25 fps tick to spare the CPU.
         */
        static bool BarTransient()
        {
            foreach (var kv in hoverAnim)
                if (kv.Value > 0.001f && kv.Value < 0.999f) return true;
            if (tickerLag > 0.5f) return true;
            if (barMenu && (DateTime.UtcNow - barMenuAt).TotalMilliseconds < 220) return true;
            if (hoveredBtn.Length > 0 && (DateTime.UtcNow - hoverSince).TotalMilliseconds < 450) return true;
            return false;
        }

        // ---- Frame pump: one bar frame per composed display frame while a transient animation runs. ----
        static Thread pumpThread;
        static readonly AutoResetEvent pumpWake = new AutoResetEvent(false);
        static volatile bool pumpRun;
        static int pumpPending;
        public static int pumpFrames; // frames the pump drew (pet_debug)
        public static int pumpKicks;
        public static int pumpSkipped;
        public static bool PumpRunning { get { return pumpRun; } }
        public static bool Transient { get { return BarTransient(); } }

        /** Start the pump (UI thread). It stops itself once nothing transient is left. */
        static void KickFrames()
        {
            if (pumpRun) return;
            pumpKicks++;
            pumpRun = true;
            if (pumpThread == null)
            {
                pumpThread = new Thread(PumpLoop);
                pumpThread.IsBackground = true;
                pumpThread.Name = "bar frames";
                pumpThread.Start();
            }
            pumpWake.Set();
        }

        static void PumpLoop()
        {
            bool vsync = true;
            var sw = new Stopwatch();
            while (true)
            {
                pumpWake.WaitOne();
                bool highRes = false;
                try { highRes = Native.timeBeginPeriod(1) == 0; } catch (Exception) { }
                try
                {
                    while (pumpRun)
                    {
                        sw.Restart();
                        if (vsync) { try { vsync = Native.DwmFlush() == 0; } catch (Exception) { vsync = false; } }
                        // No composition to wait on (or DwmFlush returned at once): pace at ~120 Hz instead of spinning.
                        if (!vsync || sw.Elapsed.TotalMilliseconds < 2) Thread.Sleep(8);
                        // A frame still queued on the UI thread: skip this one rather than pile them up.
                        if (Interlocked.CompareExchange(ref pumpPending, 1, 0) != 0) continue;
                        try { invoker.BeginInvoke((MethodInvoker)PumpFrame); }
                        catch (Exception) { Interlocked.Exchange(ref pumpPending, 0); pumpRun = false; }
                    }
                }
                finally
                {
                    if (highRes) { try { Native.timeEndPeriod(1); } catch (Exception) { } }
                }
            }
        }

        static void PumpFrame()
        {
            Interlocked.Exchange(ref pumpPending, 0);
            if (!visible || !petMode || pet == null || !BarStyle() || !BarTransient()) { pumpRun = false; return; }
            if (gliding) return;
            // Posted messages run before input: with a frame queued every refresh, a click would
            // wait for the animation to end. Input first; the next refresh draws the frame.
            if ((Native.GetQueueStatus(0x0407) >> 16) != 0) { pumpSkipped++; return; }
            pumpFrames++;
            RenderPet();
        }

        static bool BarAnimating()
        {
            foreach (var kv in hoverAnim)
                if (kv.Value > 0.001f && kv.Value < 0.999f) return true;
            if (tickerLag > 0.5f) return true;
            if (barMenu && (DateTime.UtcNow - barMenuAt).TotalMilliseconds < 220) return true;
            if (hoveredBtn.Length > 0 && (DateTime.UtcNow - hoverSince).TotalMilliseconds < 450) return true;
            return !petFinished; // the pulsing dot, the thinking bubble and the shimmer
        }

        static Color Mix(Color a, Color b, float t)
        {
            t = Math.Max(0, Math.Min(1, t));
            return Color.FromArgb((int)(a.A + (b.A - a.A) * t), (int)(a.R + (b.R - a.R) * t), (int)(a.G + (b.G - a.G) * t), (int)(a.B + (b.B - a.B) * t));
        }

        static string Elapsed(TimeSpan span)
        {
            int sec = (int)Math.Max(0, span.TotalSeconds);
            if (sec < 60) return sec + " 秒";
            return (sec / 60) + " 分 " + (sec % 60) + " 秒";
        }

        /** Fade the first `fade` columns of a transparent text strip to nothing (newest text stays on the right). */
        static void FadeLeft(Bitmap strip, int fade)
        {
            fade = Math.Min(fade, strip.Width);
            if (fade <= 0) return;
            var data = strip.LockBits(new Rectangle(0, 0, fade, strip.Height), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
            try
            {
                var row = new byte[fade * 4];
                for (int y = 0; y < strip.Height; y++)
                {
                    IntPtr p = new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride);
                    Marshal.Copy(p, row, 0, row.Length);
                    for (int x = 0; x < fade; x++)
                    {
                        double f = (double)x / fade;
                        row[x * 4 + 3] = (byte)(row[x * 4 + 3] * f * f);
                    }
                    Marshal.Copy(row, 0, p, row.Length);
                }
            }
            finally { strip.UnlockBits(data); }
        }

        // Fixed dark palette of the top bar (the approved design).
        static readonly Color BarInk = Color.FromArgb(241, 239, 235);   // #F1EFEB
        static readonly Color BarMuted = Color.FromArgb(168, 165, 160); // #A8A5A0
        static readonly Color BarOrange = Color.FromArgb(232, 135, 95); // #E8875F
        static readonly Color BarPress = Color.FromArgb(192, 96, 63);   // #C0603F
        static readonly Color BarDone = Color.FromArgb(46, 160, 67);    // #2EA043

        /** A 16x16-viewbox vector icon (the design's SVGs), drawn `size` px wide centred on `c`. */
        static void BarIcon(Graphics g, string name, PointF c, float size, Color color)
        {
            var state = g.Save();
            g.TranslateTransform(c.X - size / 2f, c.Y - size / 2f);
            g.ScaleTransform(size / 16f, size / 16f);
            using (var pen = new Pen(color, name == "check" ? 2.2f : name == "close" || name == "up" ? 1.8f : 1.6f))
            using (var brush = new SolidBrush(color))
            {
                pen.StartCap = LineCap.Round; pen.EndCap = LineCap.Round; pen.LineJoin = LineJoin.Round;
                switch (name)
                {
                    case "dots":
                        g.FillEllipse(brush, 2.1f, 6.6f, 2.8f, 2.8f); g.FillEllipse(brush, 6.6f, 6.6f, 2.8f, 2.8f); g.FillEllipse(brush, 11.1f, 6.6f, 2.8f, 2.8f);
                        break;
                    case "play":
                        g.FillPolygon(brush, new[] { new PointF(5, 3.5f), new PointF(5, 12.5f), new PointF(13, 8) });
                        break;
                    case "pause":
                        using (var p = Rounded(new RectangleF(4, 3, 3, 10), 1)) g.FillPath(brush, p);
                        using (var p = Rounded(new RectangleF(9, 3, 3, 10), 1)) g.FillPath(brush, p);
                        break;
                    case "skip":
                        g.DrawPolygon(pen, new[] { new PointF(3, 3.5f), new PointF(9, 8), new PointF(3, 12.5f) });
                        g.DrawLine(pen, 12.5f, 3.5f, 12.5f, 12.5f);
                        break;
                    case "expand":
                        g.DrawLines(pen, new[] { new PointF(2, 5.5f), new PointF(2, 3), new PointF(4.5f, 3) });
                        g.DrawLines(pen, new[] { new PointF(11.5f, 3), new PointF(14, 3), new PointF(14, 5.5f) });
                        g.DrawLines(pen, new[] { new PointF(14, 10.5f), new PointF(14, 13), new PointF(11.5f, 13) });
                        g.DrawLines(pen, new[] { new PointF(4.5f, 13), new PointF(2, 13), new PointF(2, 10.5f) });
                        break;
                    case "ink":
                        // A marker tip over a hand-drawn squiggle.
                        g.FillPolygon(brush, new[] { new PointF(12.2f, 1.6f), new PointF(14.4f, 3.8f), new PointF(8.2f, 10f), new PointF(5.4f, 10.6f), new PointF(6f, 7.8f) });
                        g.DrawCurve(pen, new[] { new PointF(1.8f, 13.2f), new PointF(4.2f, 11.8f), new PointF(6.4f, 14f), new PointF(9f, 12.6f), new PointF(11.6f, 14.2f), new PointF(14.2f, 13f) }, 0.5f);
                        break;
                    case "hand":
                        // An arrow pointer with a click burst: "do it, I watch".
                        g.FillPolygon(brush, new[] { new PointF(5f, 4.5f), new PointF(5f, 14.5f), new PointF(7.6f, 12f), new PointF(9.4f, 15.6f), new PointF(11f, 14.8f), new PointF(9.3f, 11.3f), new PointF(12.8f, 11.1f) });
                        g.DrawLine(pen, 2.2f, 2.2f, 3.6f, 3.6f); g.DrawLine(pen, 6.2f, 0.8f, 6.2f, 2.6f); g.DrawLine(pen, 0.8f, 6.4f, 2.6f, 6.4f);
                        break;
                    case "pencil":
                        g.DrawPolygon(pen, new[] { new PointF(10.5f, 2.5f), new PointF(13.5f, 5.5f), new PointF(6, 13), new PointF(3, 13), new PointF(3, 10) });
                        break;
                    case "window":
                        using (var p = Rounded(new RectangleF(2, 3, 12, 8), 1.5f)) g.DrawPath(pen, p);
                        g.DrawLine(pen, 6, 14, 10, 14);
                        break;
                    case "stop":
                        using (var p = Rounded(new RectangleF(3, 3, 10, 10), 2.5f)) g.FillPath(brush, p);
                        break;
                    case "close":
                        g.DrawLine(pen, 4, 4, 12, 12); g.DrawLine(pen, 12, 4, 4, 12);
                        break;
                    case "up":
                        g.DrawLines(pen, new[] { new PointF(4, 10), new PointF(8, 6), new PointF(12, 10) });
                        break;
                    case "chevron":
                        g.DrawLines(pen, new[] { new PointF(6, 3), new PointF(11, 8), new PointF(6, 13) });
                        break;
                    case "check":
                        g.DrawLines(pen, new[] { new PointF(3, 8.5f), new PointF(6, 11.5f), new PointF(13, 4.5f) });
                        break;
                }
            }
            g.Restore(state);
        }

        /** A 32px round button: hover lifts 1px and lights the chip, press shrinks; the stop button glows orange. */
        static void BarButton(Graphics g, string act, RectangleF hit, string iconName, bool on, float s, float dt)
        {
            float h = HoverAmount(act, dt);
            bool press = pressedBtn == act;
            bool stop = act == "stop";
            float scale = press ? (stop ? 0.86f : 0.88f) : 1f;
            float lift = press ? 0 : -1f * s * h;
            var c = new PointF(hit.X + hit.Width / 2f, hit.Y + hit.Height / 2f + lift);
            float r = hit.Width / 2f * scale;
            var circle = new RectangleF(c.X - r, c.Y - r, 2 * r, 2 * r);
            if (stop)
            {
                float ring = press ? 7f * s : 4f * s * h;
                int ringA = press ? 41 : (int)(71 * h);
                if (ringA > 0) using (var halo = new SolidBrush(Color.FromArgb(ringA, Accent))) g.FillEllipse(halo, RectangleF.Inflate(circle, ring, ring));
                using (var b = new SolidBrush(press ? BarPress : Mix(Accent, BarOrange, h))) g.FillEllipse(b, circle);
                using (var p = Rounded(new RectangleF(c.X - 5f * s * scale, c.Y - 5f * s * scale, 10f * s * scale, 10f * s * scale), 2.5f * s)) using (var b = new SolidBrush(Color.White)) g.FillPath(b, p);
            }
            else
            {
                int a = press ? 51 : (int)(Math.Max(on ? 1f : 0f, h) * 33);
                if (a > 0) using (var b = new SolidBrush(Color.FromArgb(a, 255, 255, 255))) g.FillEllipse(b, circle);
                float iconSize = iconName == "dots" ? 16f : iconName == "close" ? 13f : 14f;
                BarIcon(g, iconName, c, iconSize * s * scale, BarInk);
            }
            buttons.Add(new KeyValuePair<Rectangle, string>(Rectangle.Round(hit), act));
        }

        static void RenderBar()
        {
            if (pet == null) return;
            Rectangle work = Rectangle.Empty; float scale = 1f;
            foreach (Dictionary<string, object> dd in Screen2.Displays())
            {
                if (work.IsEmpty || (bool)dd["primary"])
                {
                    work = new Rectangle((int)dd["workX"], (int)dd["workY"], (int)dd["workWidth"], (int)dd["workHeight"]);
                    scale = (int)dd["dpi"] / 96f;
                }
            }
            rendered = Key();
            var now = DateTime.UtcNow;
            float dt = (float)Math.Max(0.0, Math.Min(0.2, (now - barLastFrame).TotalSeconds));
            barLastFrame = now;
            double clock = BarClock();
            float s = scale, px = s; // CSS px -> physical px
            bool lifted = barHover || barMenu || input != null;
            Color bg = Color.FromArgb(255, 26, 25, 24);
            Color edge = Color.FromArgb(26, 255, 255, 255);

            bool typing = !petFinished && !paused && Typing();
            bool waiting = !petFinished && !paused && !typing && petWaiting;
            bool hasReply = !petFinished && petReply.Length > 0;
            bool llmWait = !petFinished && !paused && !typing && !waiting && petPhase == "llm" && !hasReply && petThinking.Length == 0;
            bool thinkingNow = BarThinking();
            int waitSec = (int)Math.Max(0, Math.Floor((now - petWaitingSince).TotalSeconds));
            int llmSec = (int)Math.Max(0, Math.Floor((now - petPhaseSince).TotalSeconds));
            int stepsTotal = Math.Max(petTotal, petSteps.Count);

            int sh = (int)(30f * s); // room for the 0 8px 28px shadow
            float bodyW = Math.Min(640f * s, work.Width - 40f * s);
            float headH = 44f * s;
            float innerW = bodyW - 32f * s;

            string fullText = hasReply ? petReply : petThinking;
            float expandTextH = 0, expandListH = 0;
            int listRows = 0;
            if (petExpanded)
            {
                using (var probe = new Bitmap(1, 1))
                using (var pg = Graphics.FromImage(probe))
                using (var pf = new Font("Microsoft YaHei UI", 13f * px, FontStyle.Regular, GraphicsUnit.Pixel))
                {
                    string t = fullText.Length > 0 ? "思考 · " + fullText : "还没有思考内容";
                    float need = pg.MeasureString(t, pf, new SizeF(innerW, 100000), new StringFormat(StringFormat.GenericTypographic)).Height + 2 * s;
                    expandTextH = Math.Max(22f * s, Math.Min(124f * s, need));
                }
                listRows = Math.Min(6, Math.Max(1, petSteps.Count));
                expandListH = listRows * 19f * s - 7f * s;
            }
            float expandH = petExpanded ? 2f * s + expandTextH + 10f * s + 1f * s + 10f * s + expandListH + 14f * s : 0;
            float inputH = input != null ? 48f * s : 0;
            float bodyH = headH + expandH + inputH;

            // The menu (and the tooltip) hang under the bar inside the same layered window.
            var menuItems = new List<string[]>(); // act, icon, label, kbd, enabled
            if (barMenu && !petFinished)
            {
                menuItems.Add(new[] { paused ? "resume" : "pause", paused ? "play" : "pause", paused ? "继续操控" : "暂停操控", "Esc", "1" });
                menuItems.Add(new[] { "skip_wait", "skip", "跳过等待", petWaiting ? "" : "等待时可用", petWaiting && !paused ? "1" : "0" });
                menuItems.Add(new[] { "expand", "expand", petExpanded ? "收起思考与步骤" : "展开思考与步骤", "", "1" });
                menuItems.Add(new[] { "input", "pencil", input != null ? "关闭输入框" : "输入新指令", "", "1" });
                menuItems.Add(new[] { "sketch", "ink", sketch != null ? "结束圈画" : "圈画屏幕告诉 AI", "", pick != null || demo ? "0" : "1" });
                menuItems.Add(new[] { "demo", "hand", demo ? "示范完了，交给 AI" : "示范给 AI 看", "", pick != null ? "0" : "1" });
                menuItems.Add(new[] { "open_host", "window", "打开 DeepSeek Harness 窗口", "", "1" });
                menuItems.Add(new[] { "-", "", "", "", "0" });
                menuItems.Add(new[] { "stop", "stop", "停止控制并回到 DSH", "", "1" });
            }
            float itemH = 36f * s, menuPad = 6f * s, menuW = 236f * s;
            float menuH = 0;
            foreach (var it in menuItems) menuH += it[0] == "-" ? 9f * s : itemH + 2f * s;
            if (menuH > 0) menuH += 2 * menuPad - 2f * s;
            string tip = barMenu ? "" : BarTip(hoveredBtn);
            bool showTip = tip.Length > 0 && (now - hoverSince).TotalMilliseconds >= 250;
            float below = Math.Max(menuH > 0 ? menuH + 8f * s : 0, showTip ? 34f * s : 0);

            int W = (int)Math.Ceiling(bodyW) + 2 * sh;
            int H = (int)Math.Ceiling(bodyH + below) + 2 * sh;
            if (barPos.IsEmpty) barPos = new Point(work.X + (int)((work.Width - bodyW) / 2), work.Y + (int)(14 * s));
            int x = Math.Max(work.X - sh, Math.Min(work.Right - W + sh, barPos.X - sh));
            int y = Math.Max(work.Y - sh, Math.Min(work.Bottom - (int)bodyH - sh, barPos.Y - sh));
            petBody = new Rectangle(x + sh, y + sh, (int)bodyW, (int)bodyH);
            petShadow = sh;

            using (var fText = new Font("Microsoft YaHei UI", 13f * px, FontStyle.Regular, GraphicsUnit.Pixel))
            using (var fBold = new Font("Microsoft YaHei UI", 13f * px, FontStyle.Bold, GraphicsUnit.Pixel))
            using (var fSmall = new Font("Microsoft YaHei UI", 12f * px, FontStyle.Regular, GraphicsUnit.Pixel))
            using (var fKbd = new Font("Microsoft YaHei UI", 11f * px, FontStyle.Regular, GraphicsUnit.Pixel))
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
                var center = new StringFormat(); center.Alignment = StringAlignment.Center; center.LineAlignment = StringAlignment.Center;
                buttons.Clear();

                var body = new RectangleF(sh, sh, bodyW, bodyH);
                float radius = petExpanded || input != null ? 20f * s : bodyH / 2f;
                DrawSoftShadow(g, body, radius, (lifted ? 10f : 8f) * s, (lifted ? 32f : 28f) * s, lifted ? 0.34 : 0.28);
                Color ring = petFinished ? Color.FromArgb(153, 93, 187, 122)
                    : (typing || paused) ? Color.FromArgb(140, Accent)
                    : lifted ? Color.FromArgb(46, 255, 255, 255) : edge;
                using (var path = Rounded(body, radius))
                {
                    using (var brush = new SolidBrush(bg)) g.FillPath(brush, path);
                    using (var pen = new Pen(ring, Math.Max(1f, s))) g.DrawPath(pen, path);
                }

                float cy = body.Y + headH / 2f;
                // Logo: the white whale of the classic bar; a green check when done; faded while paused.
                var logo = new RectangleF(body.X + 7f * s, cy - 15f * s, 30f * s, 30f * s);
                if (petFinished)
                {
                    using (var b = new SolidBrush(BarDone)) g.FillEllipse(b, logo);
                    BarIcon(g, "check", new PointF(logo.X + logo.Width / 2f, cy), 16f * s, Color.White);
                }
                else if (icon != null)
                {
                    var ir = RectangleF.Inflate(logo, -3f * s, -3f * s);
                    var cm = new ColorMatrix(); cm.Matrix33 = typing || paused ? 0.45f : 1f;
                    using (var ia = new ImageAttributes())
                    {
                        ia.SetColorMatrix(cm);
                        g.DrawImage(icon, Rectangle.Round(ir), 0, 0, icon.Width, icon.Height, GraphicsUnit.Pixel, ia);
                    }
                }
                else using (var b = new SolidBrush(Accent)) g.FillEllipse(b, RectangleF.Inflate(logo, -8f * s, -8f * s));

                // Right side, right to left (10px gaps): stop / close, menu, a state button, the steps.
                float gap = 10f * s, btnD = 32f * s;
                float bx = body.Right - 6f * s;
                Func<string, string, bool, RectangleF> button = delegate (string act, string iconName, bool on)
                {
                    bx -= btnD;
                    var hit = new RectangleF(bx, cy - btnD / 2f, btnD, btnD);
                    BarButton(g, act, hit, iconName, on, s, dt);
                    bx -= gap;
                    return hit;
                };
                if (petFinished) button("close", "close", false);
                else
                {
                    button("stop", "stop", false);
                    button("menu", "dots", barMenu);
                    button("sketch", "ink", sketch != null);
                    if (petExpanded) button("expand", "up", true);
                    else if (paused || typing) button("resume", "play", true);
                    else if (waiting) button("skip_wait", "skip", true);
                }

                // Steps: ✓ previous  ›  ● current (at most 230px), then a divider.
                if (!petFinished && !petExpanded)
                {
                    string cur = petSteps.Count > 0 ? petSteps[petSteps.Count - 1] : "准备操作…";
                    string prev = petSteps.Count > 1 ? petSteps[petSteps.Count - 2] : "";
                    float maxW = 230f * s;
                    float checkW = 12f * s + 4f * s, chevW = 10f * s + 12f * s, dotW = 7f * s + 6f * s;
                    float curNat = g.MeasureString(cur, fSmall, 100000, fmt).Width;
                    float prevNat = prev.Length > 0 ? g.MeasureString(prev, fSmall, 100000, fmt).Width : 0;
                    float room = maxW - dotW - (prev.Length > 0 ? checkW + chevW : 0);
                    float curW = Math.Min(curNat, Math.Max(room * 0.62f, room - prevNat));
                    float prevW = prev.Length > 0 ? Math.Min(prevNat, room - curW) : 0;
                    string curShown = Ellipsize(g, cur, fSmall, curW, fmt);
                    string prevShown = prev.Length > 0 && prevW > 24f * s ? Ellipsize(g, prev, fSmall, prevW, fmt) : "";
                    curW = g.MeasureString(curShown, fSmall, 100000, fmt).Width;
                    prevW = prevShown.Length > 0 ? g.MeasureString(prevShown, fSmall, 100000, fmt).Width : 0;
                    float stepsW = dotW + curW + (prevShown.Length > 0 ? checkW + prevW + chevW : 0);
                    float sx = bx - stepsW;
                    // The steps are a button: one click opens the full thought and step list.
                    var stepsHit = new RectangleF(sx - 8f * s, cy - 14f * s, stepsW + 16f * s, 28f * s);
                    float stepsHover = HoverAmount("steps", dt);
                    int stepsA = pressedBtn == "steps" ? 46 : (int)(28 * stepsHover);
                    if (stepsA > 0) using (var path = Rounded(stepsHit, 14f * s)) using (var b = new SolidBrush(Color.FromArgb(stepsA, 255, 255, 255))) g.FillPath(b, path);
                    buttons.Add(new KeyValuePair<Rectangle, string>(Rectangle.Round(stepsHit), "steps"));
                    float ty = cy - g.MeasureString("国", fSmall, 100000, fmt).Height / 2f;
                    if (prevShown.Length > 0)
                    {
                        BarIcon(g, "check", new PointF(sx + 6f * s, cy), 12f * s, Color.FromArgb(93, 187, 122));
                        using (var b = new SolidBrush(BarMuted)) g.DrawString(prevShown, fSmall, b, sx + checkW, ty, fmt);
                        BarIcon(g, "chevron", new PointF(sx + checkW + prevW + 6f * s + 5f * s, cy), 10f * s, BarMuted);
                        sx += checkW + prevW + chevW;
                    }
                    // The current step's dot breathes like the design's pulse.
                    var dc = new PointF(sx + 3.5f * s, cy);
                    double ph = (clock % 1.4) / 1.4;
                    double grow = ph < 0.5 ? ph * 2 : 0;
                    if (grow > 0)
                    {
                        float hr = 3.5f * s + 5f * s * (float)grow;
                        using (var b = new SolidBrush(Color.FromArgb((int)(140 * (1 - grow)), Accent))) g.FillEllipse(b, dc.X - hr, dc.Y - hr, 2 * hr, 2 * hr);
                    }
                    using (var b = new SolidBrush(Accent)) g.FillEllipse(b, dc.X - 3.5f * s, dc.Y - 3.5f * s, 7f * s, 7f * s);
                    using (var b = new SolidBrush(BarInk)) g.DrawString(curShown, fSmall, b, sx + dotW, ty, fmt);
                    float divX = bx - stepsW - gap - 6f * s;
                    using (var pen = new Pen(edge, Math.Max(1f, s))) g.DrawLine(pen, divX, cy - 9f * s, divX, cy + 9f * s);
                    bx = divX - gap;
                }

                // The middle line.
                float tx = logo.Right + gap;
                float avail = Math.Max(20f * s, bx - tx);
                float lineH = g.MeasureString("国", fText, 100000, fmt).Height;
                float ly = cy - lineH / 2f;
                string lead = "", rest = "";
                Color leadColor = BarOrange;
                bool ticker = false, shimmer = false;
                string tickPrefix = "", tickText = "";
                if (petFinished) { lead = "已交还电脑控制"; leadColor = BarInk; rest = " · 共 " + stepsTotal + " 步，用时 " + Elapsed(finishedAt - shownAt); }
                else if (petExpanded) { rest = "第 " + stepsTotal + " 步 · " + Elapsed(now - shownAt); }
                else if (paused && demo) { lead = "正在示范"; rest = " · 你来做一遍，AI 看着学 · 做完点 ▶ 完成"; }
                else if (paused && pick != null) { lead = "等你选择"; rest = " · " + pickQuestion + " · 点一个圈"; }
                else if (paused && sketch != null) { lead = "正在圈画"; rest = " · 圈出地方再写一句，Enter 发送"; }
                else if (paused && handoff.Length > 0) { lead = "等你操作"; leadColor = BarOrange; rest = " · " + handoff + " · 完成后点 ▶ 继续"; }
                else if (paused) { lead = input != null ? "正在输入新指令" : "已暂停"; rest = input != null ? " · Enter 发送，Esc 取消" : " · 按 Esc 或点 ▶ 继续"; }
                else if (typing) { lead = "你正在操作，已暂停"; rest = " · 停手 " + (idleMs / 1000.0).ToString("0.#") + " 秒后继续"; }
                else if (petPhase == "typing") { shimmer = true; tickText = petPhaseDetail.Length > 0 ? "正在输入 · " + petPhaseDetail : "正在输入文本…"; }
                else if (waiting) { shimmer = true; tickText = "等待页面加载完成 · " + waitSec + "s"; }
                else if (llmWait) { shimmer = true; tickText = "等待模型响应 · " + llmSec + "s"; }
                else if (hasReply) { ticker = true; tickPrefix = "回复 · "; tickText = petReply; }
                else if (petThinking.Length > 0) { ticker = true; tickPrefix = "思考 · "; tickText = petThinking; }
                else { rest = "正在操作…"; }

                if (!ticker && !shimmer)
                {
                    float lx = tx;
                    if (lead.Length > 0)
                    {
                        string l = Ellipsize(g, lead, fBold, avail, fmt);
                        using (var b = new SolidBrush(leadColor)) g.DrawString(l, petFinished ? fText : fBold, b, lx, ly, fmt);
                        lx += g.MeasureString(l, petFinished ? fText : fBold, 100000, fmt).Width;
                    }
                    if (rest.Length > 0 && tx + avail - lx > 12f * s)
                    {
                        string r = Ellipsize(g, rest, petExpanded ? fSmall : fText, tx + avail - lx, fmt);
                        float ry = petExpanded ? cy - g.MeasureString("国", fSmall, 100000, fmt).Height / 2f : ly;
                        using (var b = new SolidBrush(BarMuted)) g.DrawString(r, petExpanded ? fSmall : fText, b, lx, ry, fmt);
                    }
                }
                else
                {
                    if (tickPrefix.Length > 0)
                    {
                        using (var b = new SolidBrush(BarMuted)) g.DrawString(tickPrefix, fText, b, tx, ly, fmt);
                        float pw = g.MeasureString(tickPrefix, fText, 100000, fmt).Width;
                        tx += pw; avail -= pw;
                    }
                    // Newest text on the right, sliding in as it streams; older text fades out on the left.
                    string key = tickPrefix + tickText;
                    if (key != tickerText)
                    {
                        string old = tickerText;
                        tickerText = key;
                        float add = 0;
                        if (ticker && old.Length >= 6)
                        {
                            string tail = old.Substring(old.Length - 6);
                            int at = key.LastIndexOf(tail, StringComparison.Ordinal);
                            if (at >= 0 && at + 6 < key.Length) add = g.MeasureString(key.Substring(at + 6), fText, 100000, fmt).Width;
                        }
                        tickerLag = Math.Min(avail, tickerLag + add);
                    }
                    tickerLag *= (float)Math.Exp(-dt / 0.09);
                    if (tickerLag < 0.5f) tickerLag = 0;
                    int stripW = (int)Math.Max(1, Math.Ceiling(avail)), stripH = (int)Math.Ceiling(lineH + 4 * s);
                    using (var strip = new Bitmap(stripW, stripH, PixelFormat.Format32bppArgb))
                    {
                        bool overflow;
                        using (var sg = Graphics.FromImage(strip))
                        {
                            sg.Clear(Color.Transparent);
                            sg.TextRenderingHint = TextRenderingHint.AntiAlias;
                            string shown = Tail(sg, tickText, fText, avail * 1.6f + 40 * s, fmt);
                            float w = sg.MeasureString(shown, fText, 100000, fmt).Width;
                            overflow = w > avail;
                            float dx = overflow ? avail - w + tickerLag : 0;
                            if (shimmer)
                            {
                                // The design's shimmer: a bright band sweeping across muted text.
                                double phase = (clock % 1.8) / 1.8;
                                float band = 0.45f * Math.Max(w, 60f * s), cxs = (float)(w * 1.25 - (w * 1.5 + band) * phase + band * 0.5);
                                using (var b = new SolidBrush(BarMuted)) sg.DrawString(shown, fText, b, dx, 2 * s, fmt);
                                var rect = new RectangleF(cxs - band, 0, band * 2, stripH);
                                using (var lg = new LinearGradientBrush(new RectangleF(rect.X - 1, 0, rect.Width + 2, stripH), BarMuted, BarMuted, LinearGradientMode.Horizontal))
                                {
                                    var blend = new ColorBlend(3);
                                    blend.Colors = new[] { BarMuted, BarInk, BarMuted };
                                    blend.Positions = new[] { 0f, 0.5f, 1f };
                                    lg.InterpolationColors = blend;
                                    sg.SetClip(rect);
                                    sg.DrawString(shown, fText, lg, dx, 2 * s, fmt);
                                    sg.ResetClip();
                                }
                            }
                            else using (var b = new SolidBrush(BarInk)) sg.DrawString(shown, fText, b, dx, 2 * s, fmt);
                        }
                        if (overflow) FadeLeft(strip, (int)(28 * s));
                        g.DrawImageUnscaled(strip, (int)Math.Round(tx), (int)Math.Round(ly - 2 * s));
                    }
                }

                // A "…" thought bubble on the whale while the model is thinking: the line is reasoning, not a reply.
                if (thinkingNow)
                {
                    var bub = new RectangleF(logo.Right - 10f * s, logo.Y - 6f * s, 19f * s, 12f * s);
                    using (var path = Rounded(bub, 6f * s))
                    {
                        using (var b = new SolidBrush(BarInk)) g.FillPath(b, path);
                        using (var pen = new Pen(Color.FromArgb(255, 26, 25, 24), Math.Max(1f, 1.4f * s))) g.DrawPath(pen, path);
                    }
                    using (var b = new SolidBrush(BarInk)) g.FillEllipse(b, bub.X + 1.2f * s, bub.Bottom - 0.2f * s, 3.4f * s, 3.4f * s);
                    for (int i = 0; i < 3; i++)
                    {
                        double ph = clock * Math.PI * 2 / 1.1 - i * 0.9;
                        float up = (float)Math.Max(0, Math.Sin(ph)) * 1.4f * s;
                        int a = (int)(120 + 135 * Math.Max(0, Math.Sin(ph)));
                        using (var b = new SolidBrush(Color.FromArgb(a, 31, 30, 29)))
                            g.FillEllipse(b, bub.X + 4.4f * s + i * 4f * s - 1.3f * s, bub.Y + bub.Height / 2f - 1.3f * s - up, 2.6f * s, 2.6f * s);
                    }
                }

                // Expanded: the whole thought, a divider, then the step list.
                if (petExpanded)
                {
                    float ex = body.X + 16f * s, ey = body.Y + headH + 2f * s;
                    string t = fullText.Length > 0 ? fullText : "还没有思考内容";
                    string pre = fullText.Length > 0 ? (hasReply ? "回复 · " : "思考 · ") : "";
                    string shownT = TailWrapped(g, pre + t, fText, innerW, expandTextH, wrap);
                    using (var b = new SolidBrush(fullText.Length > 0 ? BarInk : BarMuted))
                        g.DrawString(shownT, fText, b, new RectangleF(ex, ey, innerW, expandTextH), wrap);
                    if (pre.Length > 0 && shownT.StartsWith(pre))
                        using (var b = new SolidBrush(BarMuted)) g.DrawString(pre, fText, b, ex, ey, fmt);
                    ey += expandTextH + 10f * s;
                    using (var pen = new Pen(edge, Math.Max(1f, s))) g.DrawLine(pen, ex, ey, ex + innerW, ey);
                    ey += 1f * s + 10f * s;
                    // The step list (and the header line) fold the card back up when clicked.
                    var listHit = new RectangleF(ex - 8f * s, ey - 6f * s, innerW + 16f * s, listRows * 19f * s - 1f * s);
                    float listHover = HoverAmount("steps", dt);
                    int listA = pressedBtn == "steps" ? 30 : (int)(16 * listHover);
                    if (listA > 0) using (var path = Rounded(listHit, 10f * s)) using (var b = new SolidBrush(Color.FromArgb(listA, 255, 255, 255))) g.FillPath(b, path);
                    buttons.Add(new KeyValuePair<Rectangle, string>(Rectangle.Round(listHit), "steps"));
                    buttons.Add(new KeyValuePair<Rectangle, string>(Rectangle.Round(new RectangleF(logo.Right, body.Y + 6f * s, Math.Max(0, bx - logo.Right), headH - 12f * s)), "steps"));
                    int first = Math.Max(0, petSteps.Count - listRows);
                    float rowH = 12f * s;
                    for (int i = first; i < petSteps.Count; i++)
                    {
                        bool isCur = i == petSteps.Count - 1 && !petFinished;
                        float rcy = ey + rowH / 2f;
                        if (isCur) using (var b = new SolidBrush(Accent)) g.FillEllipse(b, ex + 2f * s, rcy - 3.5f * s, 7f * s, 7f * s);
                        else BarIcon(g, "check", new PointF(ex + 6f * s, rcy), 12f * s, Color.FromArgb(93, 187, 122));
                        string st = Ellipsize(g, petSteps[i], fSmall, innerW - 24f * s, fmt);
                        float sty = rcy - g.MeasureString("国", fSmall, 100000, fmt).Height / 2f;
                        using (var b = new SolidBrush(isCur ? BarInk : BarMuted)) g.DrawString(st, fSmall, b, ex + 20f * s, sty, fmt);
                        ey += 19f * s;
                    }
                }

                // The instruction field: framed here, a real text box sits on top.
                if (input != null)
                {
                    float fy = body.Bottom - inputH + 6f * s;
                    float sendD = 32f * s;
                    var fieldRect = new RectangleF(body.X + 12f * s, fy, bodyW - 24f * s - sendD - 8f * s, 34f * s);
                    using (var path = Rounded(fieldRect, 17f * s))
                    {
                        using (var b = new SolidBrush(Color.FromArgb(52, 51, 49))) g.FillPath(b, path);
                        using (var pen = new Pen(Color.FromArgb(160, Accent), Math.Max(1f, 1.2f * s))) g.DrawPath(pen, path);
                    }
                    var sendHit = new RectangleF(body.Right - 12f * s - sendD, fy + (34f * s - sendD) / 2f, sendD, sendD);
                    float sh2 = HoverAmount("send", dt);
                    bool sp = pressedBtn == "send";
                    var send = sp ? RectangleF.Inflate(sendHit, -2f * s, -2f * s) : new RectangleF(sendHit.X, sendHit.Y - sh2 * s, sendHit.Width, sendHit.Height);
                    if (sh2 > 0.01f) using (var halo = new SolidBrush(Color.FromArgb((int)(71 * sh2), Accent))) g.FillEllipse(halo, RectangleF.Inflate(send, 4f * s * sh2, 4f * s * sh2));
                    using (var b = new SolidBrush(sp ? BarPress : Mix(Accent, BarOrange, sh2))) g.FillEllipse(b, send);
                    BarIcon(g, "play", new PointF(send.X + send.Width / 2f + 1f * s, send.Y + send.Height / 2f), 14f * s, Color.White);
                    buttons.Add(new KeyValuePair<Rectangle, string>(Rectangle.Round(sendHit), "send"));
                    var boxRect = new Rectangle(x + (int)(fieldRect.X + 14f * s), y + (int)(fieldRect.Y + 4f * s), (int)(fieldRect.Width - 28f * s), (int)(fieldRect.Height - 8f * s));
                    if (boxRect != inputBounds) { inputBounds = boxRect; input.Place(boxRect); }
                }

                // The menu drops from under the ⋯ button (right edge 38px in from the bar's).
                if (menuH > 0)
                {
                    double age = (now - barMenuAt).TotalMilliseconds;
                    float t = (float)Math.Min(1.0, age / 160.0);
                    float ease = 1 - (1 - t) * (1 - t) * (1 - t);
                    float mx = body.Right - 38f * s - menuW;
                    float my = body.Bottom + 8f * s - (1 - ease) * 6f * s;
                    int mw = (int)Math.Ceiling(menuW) + 2, mh = (int)Math.Ceiling(menuH) + 2;
                    using (var mb = new Bitmap(mw, mh, PixelFormat.Format32bppArgb))
                    {
                        using (var mg = Graphics.FromImage(mb))
                        {
                            mg.Clear(Color.Transparent);
                            mg.SmoothingMode = SmoothingMode.AntiAlias;
                            mg.TextRenderingHint = TextRenderingHint.AntiAlias;
                            var local = new RectangleF(0.5f, 0.5f, menuW, menuH);
                            using (var path = Rounded(local, 14f * s))
                            {
                                using (var b = new SolidBrush(Color.FromArgb(255, 26, 25, 24))) mg.FillPath(b, path);
                                using (var pen = new Pen(edge, Math.Max(1f, s))) mg.DrawPath(pen, path);
                            }
                            float iy = menuPad;
                            foreach (var it in menuItems)
                            {
                                if (it[0] == "-")
                                {
                                    using (var pen = new Pen(edge, Math.Max(1f, s))) mg.DrawLine(pen, menuPad + 6f * s, iy + 4f * s, menuW - menuPad - 6f * s, iy + 4f * s);
                                    iy += 9f * s;
                                    continue;
                                }
                                string act = it[0];
                                bool enabled = it[4] == "1";
                                bool danger = act == "stop";
                                float h = enabled ? HoverAmount("m_" + act, dt) : 0;
                                bool pressed = enabled && pressedBtn == "m_" + act;
                                var row = new RectangleF(menuPad, iy, menuW - 2 * menuPad, itemH);
                                int ha = pressed ? 51 : (int)(33 * h);
                                if (ha > 0) using (var path = Rounded(row, 9f * s)) using (var b = new SolidBrush(Color.FromArgb(ha, 255, 255, 255))) mg.FillPath(b, path);
                                Color rowInk = danger ? BarOrange : BarInk;
                                if (!enabled) rowInk = Color.FromArgb(107, rowInk);
                                BarIcon(mg, it[1], new PointF(row.X + 10f * s + 7.5f * s, row.Y + itemH / 2f), 15f * s, rowInk);
                                float lty = row.Y + (itemH - mg.MeasureString("国", fText, 100000, fmt).Height) / 2f;
                                using (var b = new SolidBrush(rowInk)) mg.DrawString(it[2], fText, b, row.X + 35f * s, lty, fmt);
                                if (it[3].Length > 0)
                                {
                                    SizeF ks = mg.MeasureString(it[3], fKbd, 100000, fmt);
                                    var kb = new RectangleF(row.Right - 10f * s - ks.Width - 12f * s, row.Y + (itemH - ks.Height - 4f * s) / 2f, ks.Width + 12f * s, ks.Height + 4f * s);
                                    using (var path = Rounded(kb, 5f * s)) using (var b = new SolidBrush(Color.FromArgb(enabled ? 20 : 9, 255, 255, 255))) mg.FillPath(b, path);
                                    using (var b = new SolidBrush(enabled ? BarMuted : Color.FromArgb(107, BarMuted))) mg.DrawString(it[3], fKbd, b, kb.X + 6f * s, kb.Y + 2f * s, fmt);
                                }
                                if (enabled) buttons.Add(new KeyValuePair<Rectangle, string>(Rectangle.Round(new RectangleF(row.X + mx, row.Y + my, row.Width, row.Height)), "m_" + act));
                                iy += itemH + 2f * s;
                            }
                        }
                        DrawSoftShadow(g, new RectangleF(mx, my, menuW, menuH), 14f * s, 14f * s * ease, 36f * s, 0.32 * ease);
                        if (ease >= 0.999f) g.DrawImageUnscaled(mb, (int)mx, (int)my); // open: the plain (fast) copy
                        else
                        {
                            var cm = new ColorMatrix(); cm.Matrix33 = ease;
                            using (var ia = new ImageAttributes())
                            {
                                ia.SetColorMatrix(cm);
                                g.DrawImage(mb, new Rectangle((int)mx, (int)my, mw, mh), 0, 0, mw, mh, GraphicsUnit.Pixel, ia);
                            }
                        }
                    }
                }
                else if (showTip)
                {
                    // The design's tooltip: light chip 8px under the button, fading in after 250 ms.
                    Rectangle hitR = Rectangle.Empty;
                    foreach (var b in buttons) if (b.Value == hoveredBtn) { hitR = b.Key; break; }
                    if (!hitR.IsEmpty)
                    {
                        SizeF ts = g.MeasureString(tip, fSmall, 100000, fmt);
                        float tw = ts.Width + 20f * s, th = ts.Height + 14f * s;
                        float tipX = Math.Max(4f * s, Math.Min(W - tw - 4f * s, hitR.X + hitR.Width / 2f - tw / 2f));
                        float age = (float)Math.Min(1.0, ((now - hoverSince).TotalMilliseconds - 250) / 150.0);
                        var tr = new RectangleF(tipX, hitR.Y + 40f * s - (1 - age) * 3f * s, tw, th);
                        DrawSoftShadow(g, tr, 8f * s, 4f * s, 14f * s, 0.25 * age);
                        using (var path = Rounded(tr, 8f * s)) using (var b = new SolidBrush(Color.FromArgb((int)(255 * age), BarInk))) g.FillPath(b, path);
                        using (var b = new SolidBrush(Color.FromArgb((int)(255 * age), 31, 30, 29))) g.DrawString(tip, fSmall, b, tr.X + 10f * s, tr.Y + 7f * s, fmt);
                    }
                }

                pet.SetBitmap(bmp, new Rectangle(x, y, W, H), 255);
            }
            pet.KeepOnTop();
            if (input != null) Native.SetWindowPos(input.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
        }

        /** Tooltips of the bar's buttons. */
        static string BarTip(string act)
        {
            if (act == "stop") return "停止控制并回到 DSH";
            if (act == "menu") return "更多操作";
            if (act == "sketch") return sketch != null ? "结束圈画" : "圈画屏幕告诉 AI";
            if (act == "skip_wait") return "跳过等待，立即继续";
            if (act == "resume") return demo ? "示范完了，交给 AI · Esc" : pick != null ? "都不是 · Esc" : "继续操控 · Esc";
            if (act == "expand") return "收起详情";
            if (act == "steps") return petExpanded ? "" : "展开思考与步骤";
            if (act == "close") return "关闭";
            return "";
        }

        /** CSS-like box shadow: offset `dy`, blur `blur`, peak opacity `opacity`. */
        /** The last few shadows drawn, as bitmaps: the bar redraws many times a second with the same shape. */
        static readonly Dictionary<string, Bitmap> shadowCache = new Dictionary<string, Bitmap>();

        static void DrawSoftShadow(Graphics g, RectangleF r, float radius, float dy, float blur, double opacity)
        {
            if (opacity <= 0.01) return;
            int pad = (int)Math.Ceiling(blur * 0.5f + Math.Abs(dy)) + 2;
            int ox = (int)Math.Floor(r.X) - pad, oy = (int)Math.Floor(r.Y) - pad;
            string key = string.Join("|", new[] { (r.X - ox).ToString("F2"), (r.Y - oy).ToString("F2"), r.Width.ToString("F2"), r.Height.ToString("F2"), radius.ToString("F2"), dy.ToString("F2"), blur.ToString("F2"), opacity.ToString("F3") });
            Bitmap cached;
            if (!shadowCache.TryGetValue(key, out cached))
            {
                if (shadowCache.Count > 24) { foreach (var b in shadowCache.Values) b.Dispose(); shadowCache.Clear(); }
                cached = new Bitmap((int)Math.Ceiling(r.Width) + 2 * pad + 2, (int)Math.Ceiling(r.Height) + 2 * pad + 2, PixelFormat.Format32bppPArgb);
                using (var sg = Graphics.FromImage(cached))
                {
                    sg.SmoothingMode = SmoothingMode.AntiAlias;
                    PaintSoftShadow(sg, new RectangleF(r.X - ox, r.Y - oy, r.Width, r.Height), radius, dy, blur, opacity);
                }
                shadowCache[key] = cached;
            }
            g.DrawImageUnscaled(cached, ox, oy);
        }

        /** The card's layered shadow, drawn once per size and kept like the bar's. */
        static void DrawCardShadow(Graphics g, RectangleF body, float radius, int shadow, float s)
        {
            string key = "card|" + body.Width.ToString("F2") + "|" + body.Height.ToString("F2") + "|" + radius.ToString("F2") + "|" + shadow + "|" + s.ToString("F2");
            Bitmap cached;
            if (!shadowCache.TryGetValue(key, out cached))
            {
                if (shadowCache.Count > 24) { foreach (var b in shadowCache.Values) b.Dispose(); shadowCache.Clear(); }
                cached = new Bitmap((int)Math.Ceiling(body.Width) + 2 * shadow + 2, (int)Math.Ceiling(body.Height) + 2 * shadow + 2, PixelFormat.Format32bppPArgb);
                using (var sg = Graphics.FromImage(cached))
                {
                    sg.SmoothingMode = SmoothingMode.AntiAlias;
                    var local = new RectangleF(shadow, shadow, body.Width, body.Height);
                    for (int i = shadow; i > 0; i--)
                    {
                        double f = 1.0 - (double)i / shadow;
                        using (var path = Rounded(RectangleF.Inflate(local, i, i - 2 * s), radius + i))
                        using (var brush = new SolidBrush(Color.FromArgb((int)(16 * f * f), 0, 0, 0))) sg.FillPath(brush, path);
                    }
                }
                shadowCache[key] = cached;
            }
            g.DrawImageUnscaled(cached, (int)Math.Round(body.X) - shadow, (int)Math.Round(body.Y) - shadow);
        }

        static void PaintSoftShadow(Graphics g, RectangleF r, float radius, float dy, float blur, double opacity)
        {
            int steps = Math.Max(6, (int)(blur / 2f));
            for (int i = steps; i >= 1; i--)
            {
                float f = (float)i / steps;      // 1 = outermost
                float grow = blur * 0.5f * f;
                int a = (int)(255 * opacity * (1 - f) * (1 - f) / steps * 3.2);
                if (a <= 0) continue;
                var rr = new RectangleF(r.X - grow, r.Y - grow + dy, r.Width + 2 * grow, r.Height + 2 * grow);
                using (var path = Rounded(rr, Math.Min(rr.Height / 2f, radius + grow)))
                using (var b = new SolidBrush(Color.FromArgb(Math.Min(255, a), 0, 0, 0))) g.FillPath(b, path);
            }
        }

        /** `s` cut to `width` with a trailing "…". */
        static string Ellipsize(Graphics g, string s, Font font, float width, StringFormat fmt)
        {
            if (s.Length == 0 || g.MeasureString(s, font, 100000, fmt).Width <= width) return s;
            int lo = 0, hi = s.Length;
            while (lo < hi)
            {
                int mid = (lo + hi + 1) / 2;
                if (g.MeasureString(s.Substring(0, mid) + "…", font, 100000, fmt).Width <= width) lo = mid; else hi = mid - 1;
            }
            if (lo > 0 && char.IsHighSurrogate(s[lo - 1])) lo--;
            return s.Substring(0, lo) + "…";
        }

        static void RenderPet()
        {
            if (pet == null) return;
            if (BarStyle()) { RenderBar(); return; }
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
            int waitSec = petWaiting ? (int)Math.Max(0, Math.Floor((DateTime.UtcNow - petWaitingSince).TotalSeconds)) : 0;
            int llmSec = petPhase == "llm" ? (int)Math.Max(0, Math.Floor((DateTime.UtcNow - petPhaseSince).TotalSeconds)) : 0;
            bool hasReply = !petFinished && petReply.Length > 0;
            bool showAiTyping = !petFinished && !paused && !petWaiting && petPhase == "typing";
            bool showLlmWait = !petFinished && !paused && !petWaiting && petPhase == "llm" && !hasReply && petThinking.Length == 0;
            string hoverTip = ButtonTip(hoveredBtn);
            string title = hoverTip.Length > 0
                ? (isCompact ? "" : "DSH")
                : petFinished ? "已完成" : (isCompact && label.Length > 12 ? label.Substring(0, 11) + "…" : label);
            string state = hoverTip.Length > 0 ? hoverTip
                : petFinished ? "" : paused ? (input != null ? "输入指令中…" : "已暂停 · Esc 继续")
                : Typing() ? "你正在操作，已暂停"
                : showAiTyping ? "正在输入"
                : petWaiting ? (isCompact ? ("等待 " + waitSec + "s") : ("等待画面 " + waitSec + "s"))
                : showLlmWait ? (isCompact ? ("模型响应 " + llmSec + "s") : ("等待模型响应 " + llmSec + "s"))
                : (isCompact ? "" : "Esc 暂停");
            // Header buttons, right to left.
            var actions = new List<string>(); var glyphs = new List<string>();
            if (petFinished) { actions.Add("close"); glyphs.Add("\uE711"); }
            else
            {
                actions.Add("stop"); glyphs.Add("\uE71A");
                if (paused) { actions.Add("resume"); glyphs.Add("\uE768"); } else { actions.Add("pause"); glyphs.Add("\uE769"); }
                if (petWaiting && !paused) { actions.Add("skip_wait"); glyphs.Add("\uE893"); }
            }
            actions.Add("expand"); glyphs.Add(petExpanded ? "\uE70D" : "\uE70E");
            if (!petFinished) { actions.Add("input"); glyphs.Add("\uE70F"); actions.Add("sketch"); glyphs.Add("\uE76D"); }

            float s = scale, px = 1.333f * scale;
            int shadow = (int)(14 * s);
            petShadow = shadow;
            float bodyW = (isCompact ? 320f : isDetailed ? 484f : 420f) * s;
            float pad = (isCompact ? 13f : 16f) * s;
            float headH = (isCompact ? 40f : 44f) * s;
            bool showThinking = !isCompact || petExpanded || hasReply || petWaiting || showAiTyping || showLlmWait;
            bool showTimeline = petExpanded || isDetailed;
            float replyH = showThinking ? (isDetailed && !petExpanded ? 42f * s : 26f * s) : 0f;
            string progressPrefix = hasReply ? "说明 · " : "思考 · ";
            string progressBody = hasReply ? petReply : petThinking;
            string progress = petFinished ? "已交还电脑控制"
                : showAiTyping ? (petPhaseDetail.Length > 0 ? "正在输入 · " + petPhaseDetail : "正在输入文本…")
                : petWaiting ? ("等待画面变化… " + waitSec + "s（点右上角 ⏭ 可提前继续）")
                : progressBody.Length > 0 ? progressPrefix + progressBody
                : showLlmWait ? ("等待模型响应中… " + llmSec + "s")
                : "正在操作，等待下一步…";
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
                DrawCardShadow(g, body, radius, shadow, s);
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
                if (title.Length > 0)
                {
                    SizeF headSize = g.MeasureString(title, fHead, 100000, fmt);
                    using (var b = new SolidBrush(ink)) g.DrawString(title, fHead, b, tx, hy + (hh - headSize.Height) / 2f, fmt);
                    tx += headSize.Width + 8 * s;
                }

                buttons.Clear();
                float d = (isCompact ? 24f : 26f) * s, bx = body.Right - pad;
                for (int i = 0; i < actions.Count; i++)
                {
                    string act = actions[i];
                    bx -= d;
                    var hitRect = new RectangleF(bx, hy + (hh - d) / 2f, d, d);
                    bool stop = act == "stop";
                    bool on = (act == "input" && input != null) || (act == "resume") || (act == "skip_wait");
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
                    string glyph = glyphFont.Length > 0 ? glyphs[i] : (stop ? "■" : act == "skip_wait" ? "⏭" : act == "pause" ? "❚❚" : act == "resume" ? "▶" : act == "expand" ? (petExpanded ? "˅" : "˄") : act == "close" ? "✕" : "✎");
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
                    using (var b = new SolidBrush(progressBody.Length > 0 && !petFinished ? ink : muted))
                    {
                        if (petExpanded || isDetailed)
                            g.DrawString(TailWrapped(g, progress, fText, lineW, replyH, wrap), fText, b, new RectangleF(body.X + pad, ry, lineW, replyH), wrap);
                        else
                        {
                            string shown = progressBody.Length > 0 && !petFinished
                                ? progressPrefix + Tail(g, progressBody, fText, lineW - g.MeasureString(progressPrefix, fText, 100000, fmt).Width, fmt)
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
            if (petMode)
            {
                RenderPet();
                if (BarStyle() && BarTransient()) KickFrames();
                return;
            }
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

        static Thread hookThread;
        static Control hookInvoker;

        /**
         * Low-level hooks get their own thread and message loop: Windows waits for
         * the hook callback on every physical mouse move and key press, so a hook on
         * the busy UI thread (drawing the card, the glow) would make the whole
         * system's pointer stutter.
         */
        static void OnHookThread(MethodInvoker action)
        {
            if (hookThread == null)
            {
                var ready = new ManualResetEvent(false);
                hookThread = new Thread(delegate ()
                {
                    hookInvoker = new Control();
                    var force = hookInvoker.Handle;
                    ready.Set();
                    Application.Run();
                });
                hookThread.IsBackground = true;
                hookThread.Priority = ThreadPriority.Highest;
                hookThread.SetApartmentState(ApartmentState.STA);
                hookThread.Start();
                ready.WaitOne();
            }
            try { hookInvoker.BeginInvoke(action); } catch (Exception) { }
        }

        static void InstallHook() { OnHookThread(InstallHookCore); }

        static void RemoveHook() { OnHookThread(RemoveHookCore); }

        static void InstallHookCore()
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

        static void RemoveHookCore()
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
            if (pick != null) return true; // choosing on the pick layer is answering the agent
            if (sketch != null) return true; // drawing on the ink layer is talking to the agent, not using the desktop
            lock (RectLock)
            {
                if (!pillRect.IsEmpty && pillRect.Contains(x, y)) return true;
                if (pet != null) { Rectangle pr = pet.Physical; if (!pr.IsEmpty && pr.Contains(x, y)) return true; }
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
                // Native-rate cursor tracking on WM_MOUSEMOVE: Interlocked.Exchange coalesces bursts
                // directly to the UI message loop rate (60Hz/120Hz/144Hz+) with zero 15.6ms TickCount lag.
                if (msg == 0x0200)
                {
                    if (clickTargetEnabled && !petFinished && !paused && markActive && markIsResting && invoker != null)
                    {
                        var mm = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.MSLLHOOKSTRUCT));
                        latestMouseX = mm.pt.X;
                        latestMouseY = mm.pt.Y;
                        if (Interlocked.Exchange(ref mouseMovePending, 1) == 0)
                        {
                            try { invoker.BeginInvoke((MethodInvoker)SyncRestingCursorOnUi); }
                            catch (Exception) { Interlocked.Exchange(ref mouseMovePending, 0); }
                        }
                    }
                    return Native.CallNextHookEx(mouseHook, nCode, wParam, lParam);
                }
                bool isClick = msg == 0x0201 || msg == 0x0204 || msg == 0x0207;
                bool isWheel = msg == 0x020A || msg == 0x020E;
                if (isClick || isWheel)
                {
                    var ms = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.MSLLHOOKSTRUCT));
                    // Ignore synthetic clicks injected by our own SendInput (LLMHF_INJECTED = 0x01, lower IL = 0x02),
                    // and ignore trailing clicks during the first 350ms after control mode begins.
                    int now = Environment.TickCount;
                    if ((ms.flags & 0x03) == 0 && ms.dwExtraInfo != Native.Marker && unchecked(now - shownTick) >= 350 && !IsOnOwnUi(ms.pt.X, ms.pt.Y))
                    {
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
