// Mouse/keyboard SendInput synthesis, eased cursor glide, clipboard manager, and pass-through guard (C# 5).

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
            public string Scope;
            public DateTime At;
        }
        static readonly List<ClickRecord> ClickHistory = new List<ClickRecord>();
        static readonly object ClickLock = new object();

        static int NoteClick(int x, int y, string scope)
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
                rec.Scope = scope ?? "";
                rec.At = now;
                ClickHistory.Add(rec);
                int hits = 0;
                for (int i = 0; i < ClickHistory.Count; i++)
                {
                    var item = ClickHistory[i];
                    if (rec.Scope.Length > 0 && item.Scope != rec.Scope) continue;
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
                Commands.Phase = "glide";
                Overlay.GlideMark(x, y, preVerb + " " + coordLabel, Color.FromArgb(217, 119, 87), 2000, false, false);
            }
            if (moved)
            {
                Commands.Phase = "dodge";
                Overlay.Dodge(x, y);
                Commands.Phase = "move";
                Move(x, y);
            }
            // Let the target see the hover before the press (menus and links react to it).
            if (showTarget || moved) Thread.Sleep(40);
            Commands.Phase = "input";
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
                Commands.Phase = "mark";
                Overlay.MarkResult(x, y, button, count, coordLabel);
            }
            Commands.Phase = "done";
            int repeat = NoteClick(x, y, Args.Str(r, "scope", ""));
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
            if (Overlay.ShowClickTarget) Overlay.MarkPointer(x1, y1, "拖动", 1200);
            Move(x1, y1);
            Thread.Sleep(40);
            Send(new List<Native.INPUT> { Mouse(down, 0) });
            try
            {
                Thread.Sleep(60);
                double dist = Math.Sqrt((double)(x2 - x1) * (x2 - x1) + (double)(y2 - y1) * (y2 - y1));
                // Frame-paced, eased path; every step is a real move so the app sees the drag.
                Overlay.AnimatePointer(x1, y1, x2, y2, Math.Max(240.0, Overlay.GlideDurationMs(dist) * 1.4), delegate(int ix, int iy) { Move(ix, iy); });
                Move(x2, y2);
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
            if (hasPos)
            {
                sx = Args.Int(r, "x", 0); sy = Args.Int(r, "y", 0); Overlay.Dodge(sx, sy);
                // Glide first (the badge travels with the pointer), then the real move apps react to.
                if (Overlay.ShowClickTarget) Overlay.MarkPointer(sx, sy, "滚动", 900);
                Move(sx, sy); Thread.Sleep(30);
            }
            else
            {
                Native.POINT p; if (Native.GetCursorPos(out p)) { sx = p.X; sy = p.Y; }
                if (Overlay.ShowClickTarget) Overlay.MarkPointer(sx, sy, "滚动", 900);
            }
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


    /** While the agent moves, clicks or scrolls, the card lets the mouse through. */
    internal sealed class PassThrough : IDisposable
    {
        readonly IntPtr[] hwnds;
        readonly int[] oldEx;
        bool active;

        /** How many PassThroughs are open right now; the overlay heals a stuck capsule only at 0. */
        static int open;
        public static bool Idle { get { return Thread.VolatileRead(ref open) == 0; } }

        // Style changes run one at a time, in order, on one thread: a restore must never
        // overtake the change it undoes (both may wait on a busy overlay UI thread).
        static readonly Queue<KeyValuePair<IntPtr, int>> pending = new Queue<KeyValuePair<IntPtr, int>>();
        static readonly object gate = new object();
        static Thread worker;
        static int applied, queued;

        /**
         * The DSH card and our progress card let injected pointer input through,
         * but only the ones that lie under one of `points`: changing a window's
         * style waits for the thread that owns it (the overlay UI thread), so a
         * click elsewhere must not depend on that thread being free.
         */
        public PassThrough(params Native.POINT[] points)
        {
            hwnds = new[] { CardLayer.Hwnd, Overlay.PetHwnd };
            oldEx = new int[hwnds.Length];
            for (int i = 0; i < hwnds.Length; i++)
            {
                if (hwnds[i] == IntPtr.Zero || !Native.IsWindow(hwnds[i]) || !Under(hwnds[i], points)) { hwnds[i] = IntPtr.Zero; continue; }
                // Neither window is click-through by design: a TRANSPARENT bit found here is one
                // an earlier pass left behind, so it is not what to restore to.
                oldEx[i] = Native.GetWindowLong(hwnds[i], -20) & ~0x20;
                if (!active) { Interlocked.Increment(ref open); active = true; }
                SetExStyle(hwnds[i], oldEx[i] | 0x20 | 0x80000); // WS_EX_TRANSPARENT (layered already)
            }
        }

        static bool Under(IntPtr hwnd, Native.POINT[] points)
        {
            if (points == null || points.Length == 0) return true;
            Native.RECT r;
            if (!Native.GetWindowRect(hwnd, out r)) return false;
            foreach (var p in points)
                if (p.X >= r.Left - 8 && p.X < r.Right + 8 && p.Y >= r.Top - 8 && p.Y < r.Bottom + 8) return true;
            return false;
        }

        /** Queue SetWindowLong on another thread's window and wait at most 200 ms for it to be applied. */
        static void SetExStyle(IntPtr hwnd, int ex)
        {
            int ticket;
            lock (gate)
            {
                pending.Enqueue(new KeyValuePair<IntPtr, int>(hwnd, ex));
                ticket = ++queued;
                if (worker == null)
                {
                    worker = new Thread(Apply);
                    worker.IsBackground = true;
                    worker.Start();
                }
                Monitor.PulseAll(gate);
                var until = Environment.TickCount + 200;
                while (applied < ticket)
                {
                    int left = until - Environment.TickCount;
                    if (left <= 0) break;
                    Monitor.Wait(gate, left);
                }
            }
        }

        static void Apply()
        {
            while (true)
            {
                KeyValuePair<IntPtr, int> job;
                lock (gate)
                {
                    while (pending.Count == 0) Monitor.Wait(gate);
                    job = pending.Dequeue();
                }
                try { if (Native.IsWindow(job.Key)) Native.SetWindowLong(job.Key, -20, job.Value); } catch (Exception) { }
                lock (gate) { applied++; Monitor.PulseAll(gate); }
            }
        }

        /**
         * A capsule or card left click-through (no pass is open, yet the bit is set) would
         * stop taking the user's clicks for good: clear it. Queued, so it never blocks.
         */
        public static void Heal(IntPtr hwnd)
        {
            if (!Idle || hwnd == IntPtr.Zero || !Native.IsWindow(hwnd)) return;
            int ex = Native.GetWindowLong(hwnd, -20);
            if ((ex & 0x20) == 0) return;
            lock (gate)
            {
                if (!Idle) return;
                pending.Enqueue(new KeyValuePair<IntPtr, int>(hwnd, ex & ~0x20));
                ++queued;
                if (worker == null) { worker = new Thread(Apply); worker.IsBackground = true; worker.Start(); }
                Monitor.PulseAll(gate);
            }
            Healed++;
        }

        /** How many times a stuck click-through bit was cleared (diagnostics). */
        public static int Healed;

        public void Dispose()
        {
            if (!active) return;
            Thread.Sleep(60); // let the injected input reach its target first
            for (int i = 0; i < hwnds.Length; i++)
                if (hwnds[i] != IntPtr.Zero && Native.IsWindow(hwnds[i])) SetExStyle(hwnds[i], oldEx[i]);
            Interlocked.Decrement(ref open);
        }
    }

}
