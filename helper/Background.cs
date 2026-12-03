// Acting on a window without bringing it forward (C# 5): the quiet and background
// work modes press, type and scroll through UI Automation (or the control's own
// window messages) inside that window's tree, so a window behind the user's own
// windows can be worked on while they keep using the mouse and keyboard.

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace DshComputerUse
{
    internal static class Background
    {
        [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageW")]
        static extern IntPtr SendText(IntPtr hwnd, uint msg, IntPtr w, string l);
        [DllImport("user32.dll")]
        static extern IntPtr ChildWindowFromPointEx(IntPtr parent, Native.POINT p, uint flags);
        [DllImport("user32.dll")]
        static extern bool ScreenToClient(IntPtr hwnd, ref Native.POINT p);

        const uint EM_SETSEL = 0x00B1, EM_REPLACESEL = 0x00C2, WM_SETTEXT = 0x000C, WM_MOUSEWHEEL = 0x020A, WM_MOUSEHWHEEL = 0x020E;

        static readonly ControlType[] Pressable = {
            ControlType.Button, ControlType.CheckBox, ControlType.RadioButton, ControlType.MenuItem, ControlType.TabItem,
            ControlType.Hyperlink, ControlType.ListItem, ControlType.TreeItem, ControlType.SplitButton, ControlType.DataItem,
            ControlType.ComboBox,
        };
        static readonly ControlType[] Typable = { ControlType.Edit, ControlType.Document, ControlType.ComboBox };
        static readonly ControlType[] Clickable = Concat(Pressable, new[] { ControlType.Edit, ControlType.Document });

        static ControlType[] Concat(ControlType[] a, ControlType[] b)
        {
            var all = new ControlType[a.Length + b.Length];
            a.CopyTo(all, 0); b.CopyTo(all, a.Length);
            return all;
        }

        /**
         * act_bg {hwnd, action: click | type | scroll, runtimeId? | x,y, text?, replace?, dx?, dy?}
         * Finds the control inside `hwnd` (by runtimeId, else the smallest suitable
         * control containing the point) without hit-testing the screen, so the
         * window may be covered. Never moves the pointer or the foreground.
         */
        public static object Act(Dictionary<string, object> r)
        {
            var hwnd = new IntPtr(Convert.ToInt64(r["hwnd"]));
            if (!Native.IsWindow(hwnd)) throw new Exception("window no longer exists");
            string action = Args.Str(r, "action", "");
            string runtimeId = Args.Str(r, "runtimeId", "");
            int x = Args.Int(r, "x", int.MinValue), y = Args.Int(r, "y", int.MinValue);
            var result = new Dictionary<string, object>();
            result["performed"] = false;
            Exception error = null;
            var worker = new Thread(delegate ()
            {
                try { Run(hwnd, action, runtimeId, x, y, r, result); }
                catch (Exception e) { error = e; }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            if (!worker.Join(Args.Int(r, "timeoutMs", 6000))) throw new Exception("UI Automation timed out on this window");
            if (error != null) throw error;
            return result;
        }

        static void Run(IntPtr hwnd, string action, string runtimeId, int x, int y, Dictionary<string, object> r, Dictionary<string, object> result)
        {
            var root = AutomationElement.FromHandle(hwnd);
            if (root == null) return;
            AutomationElement target = null;
            if (runtimeId.Length > 0) target = ByRuntimeId(root, runtimeId);
            else if (x != int.MinValue && y != int.MinValue)
                target = action == "click" ? AtPoint(root, x, y, Clickable, null)
                    : action == "type" ? AtPoint(root, x, y, Typable, null)
                    : AtPoint(root, x, y, null, AutomationElement.IsScrollPatternAvailableProperty);
            if (action == "scroll")
            {
                Scroll(hwnd, target, x, y, Args.Int(r, "dx", 0), Args.Int(r, "dy", 0), result);
                return;
            }
            if (target == null) return;
            if (!target.Current.IsEnabled) throw new Exception("The control is disabled");
            result["role"] = target.Current.ControlType.ProgrammaticName.Replace("ControlType.", "");
            result["name"] = Trim(target.Current.Name);
            var ct = target.Current.ControlType;
            if (action == "click" && (ct == ControlType.Edit || ct == ControlType.Document))
            {
                // A text field: clicking it only picks where the next text goes (typed in the background).
                result["editable"] = true;
                Done(result, "field");
                return;
            }
            if (action == "click") Press(target, result);
            else if (action == "type") Type(target, Args.Str(r, "text", ""), Args.Bool(r, "replace", false), result);
        }

        static string Trim(string s) { s = s ?? ""; return s.Length > 60 ? s.Substring(0, 60) : s; }

        internal static AutomationElement ByRuntimeId(AutomationElement root, string runtimeId)
        {
            var parts = runtimeId.Split(',');
            var ids = new int[parts.Length];
            for (int i = 0; i < parts.Length; i++) ids[i] = int.Parse(parts[i].Trim());
            return root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.RuntimeIdProperty, ids));
        }

        /** The smallest enabled, on-screen control of the wanted kind whose box contains (x, y). */
        static AutomationElement AtPoint(AutomationElement root, int x, int y, ControlType[] types, AutomationProperty flag)
        {
            Condition kind;
            if (types != null)
            {
                var ors = new Condition[types.Length];
                for (int i = 0; i < types.Length; i++) ors[i] = new PropertyCondition(AutomationElement.ControlTypeProperty, types[i]);
                kind = new OrCondition(ors);
            }
            else kind = new PropertyCondition(flag, true);
            var cond = new AndCondition(kind, new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
            var all = root.FindAll(TreeScope.Subtree, cond);
            AutomationElement best = null; double bestArea = double.MaxValue;
            foreach (AutomationElement el in all)
            {
                System.Windows.Rect b;
                try { b = el.Current.BoundingRectangle; } catch (Exception) { continue; }
                if (b.IsEmpty || x < b.Left || x >= b.Right || y < b.Top || y >= b.Bottom) continue;
                double a = b.Width * b.Height;
                if (a < bestArea) { bestArea = a; best = el; }
            }
            return best;
        }

        static void Press(AutomationElement el, Dictionary<string, object> result)
        {
            if (Uia.IsPassword(el)) throw new Exception("Refused to act on a password field");
            var ct = el.Current.ControlType;
            object p;
            // A list or tree row is chosen by selecting it; buttons and links are invoked.
            bool row = ct == ControlType.ListItem || ct == ControlType.TreeItem || ct == ControlType.DataItem || ct == ControlType.TabItem;
            if (row && el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) { ((SelectionItemPattern)p).Select(); Done(result, "select"); return; }
            if (el.TryGetCurrentPattern(InvokePattern.Pattern, out p)) { ((InvokePattern)p).Invoke(); Done(result, "invoke"); return; }
            if (el.TryGetCurrentPattern(TogglePattern.Pattern, out p)) { ((TogglePattern)p).Toggle(); Done(result, "toggle"); return; }
            if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) { ((SelectionItemPattern)p).Select(); Done(result, "select"); return; }
            if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p))
            {
                var ec = (ExpandCollapsePattern)p;
                if (ec.Current.ExpandCollapseState == ExpandCollapseState.Expanded) ec.Collapse(); else ec.Expand();
                Done(result, "expand");
            }
        }

        static void Type(AutomationElement el, string text, bool replace, Dictionary<string, object> result)
        {
            if (Uia.IsPassword(el)) throw new Exception("Refused to type into a password field");
            object p;
            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out p) && !((ValuePattern)p).Current.IsReadOnly)
            {
                var vp = (ValuePattern)p;
                string before = vp.Current.Value ?? "";
                vp.SetValue(replace ? text : before + text);
                string after = "";
                try { after = vp.Current.Value ?? ""; } catch (Exception) { }
                result["verified"] = after.EndsWith(text, StringComparison.Ordinal) || after.Replace("\r\n", "\n").EndsWith(text.Replace("\r\n", "\n"), StringComparison.Ordinal);
                Done(result, "value");
                return;
            }
            // Classic edit controls take the text by message, focus or not.
            int native = el.Current.NativeWindowHandle;
            if (native != 0)
            {
                var h = new IntPtr(native);
                var cls = new StringBuilder(64);
                Native.GetClassName(h, cls, 64);
                string c = cls.ToString();
                if (c == "Edit" || c.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase) || c.StartsWith("RICHEDIT", StringComparison.Ordinal))
                {
                    if (replace) SendText(h, WM_SETTEXT, IntPtr.Zero, text);
                    else
                    {
                        Native.SendMessage(h, EM_SETSEL, new IntPtr(-1), new IntPtr(-1));
                        SendText(h, EM_REPLACESEL, new IntPtr(1), text);
                    }
                    Done(result, "message");
                }
            }
        }

        static void Scroll(IntPtr hwnd, AutomationElement el, int x, int y, int dx, int dy, Dictionary<string, object> result)
        {
            object p;
            if (el != null && el.TryGetCurrentPattern(ScrollPattern.Pattern, out p))
            {
                var sp = (ScrollPattern)p;
                bool can = (dy != 0 && sp.Current.VerticallyScrollable) || (dx != 0 && sp.Current.HorizontallyScrollable);
                if (can)
                {
                    for (int i = 0; i < Math.Abs(dy); i++) sp.ScrollVertical(dy > 0 ? ScrollAmount.SmallIncrement : ScrollAmount.SmallDecrement);
                    for (int i = 0; i < Math.Abs(dx); i++) sp.ScrollHorizontal(dx > 0 ? ScrollAmount.SmallIncrement : ScrollAmount.SmallDecrement);
                    result["role"] = el.Current.ControlType.ProgrammaticName.Replace("ControlType.", "");
                    result["name"] = Trim(el.Current.Name);
                    Done(result, "scroll_pattern");
                    return;
                }
            }
            if (x == int.MinValue || y == int.MinValue) return;
            // Otherwise post wheel messages to the child window under the point (the window itself may be covered).
            IntPtr child = hwnd;
            for (int depth = 0; depth < 8; depth++)
            {
                var cp = new Native.POINT(x, y);
                ScreenToClient(child, ref cp);
                IntPtr next = ChildWindowFromPointEx(child, cp, 0x0001 | 0x0002 | 0x0004); // skip invisible, disabled, transparent
                if (next == IntPtr.Zero || next == child) break;
                child = next;
            }
            IntPtr l = new IntPtr(((y & 0xFFFF) << 16) | (x & 0xFFFF));
            for (int i = 0; i < Math.Abs(dy); i++) Native.PostMessage(child, WM_MOUSEWHEEL, new IntPtr((dy > 0 ? -120 : 120) << 16), l);
            for (int i = 0; i < Math.Abs(dx); i++) Native.PostMessage(child, WM_MOUSEHWHEEL, new IntPtr((dx > 0 ? 120 : -120) << 16), l);
            Done(result, "wheel_message");
        }

        static void Done(Dictionary<string, object> result, string how) { result["performed"] = true; result["mechanism"] = how; }

        [DllImport("gdi32.dll")] static extern IntPtr CreateRectRgn(int l, int t, int r, int b);
        [DllImport("gdi32.dll")] static extern int CombineRgn(IntPtr dest, IntPtr a, IntPtr b, int mode);
        [DllImport("gdi32.dll")] static extern int GetRgnBox(IntPtr rgn, out Native.RECT box);
        [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);

        static Native.RECT Frame(IntPtr hwnd)
        {
            Native.RECT r;
            if (Native.DwmGetWindowAttribute(hwnd, 9, out r, Marshal.SizeOf(typeof(Native.RECT))) != 0) Native.GetWindowRect(hwnd, out r);
            return r;
        }

        /**
         * Whether other windows cover all of `hwnd`, the way Chromium judges it:
         * a fully covered Chromium window pauses its page, so input sent to it in
         * the background waits until it shows again. Cloaked, click-through and
         * layered windows (overlays) do not count.
         */
        public static object Occluded(IntPtr hwnd)
        {
            var d = new Dictionary<string, object>();
            d["occluded"] = false;
            if (!Native.IsWindow(hwnd)) return d;
            if (Native.IsIconic(hwnd)) { d["occluded"] = true; return d; }
            var f = Frame(hwnd);
            IntPtr rgn = CreateRectRgn(f.Left, f.Top, f.Right, f.Bottom);
            try
            {
                for (IntPtr h = Native.GetWindow(hwnd, 3); h != IntPtr.Zero; h = Native.GetWindow(h, 3)) // GW_HWNDPREV: the windows above
                {
                    if (!Native.IsWindowVisible(h) || Native.IsIconic(h)) continue;
                    int cloaked;
                    if (Native.DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) continue;
                    int ex = Native.GetWindowLong(h, -20);
                    if ((ex & 0x20) != 0 || (ex & 0x80000) != 0) continue; // WS_EX_TRANSPARENT, WS_EX_LAYERED
                    var o = Frame(h);
                    IntPtr hr = CreateRectRgn(o.Left, o.Top, o.Right, o.Bottom);
                    CombineRgn(rgn, rgn, hr, 4); // RGN_DIFF
                    DeleteObject(hr);
                }
                Native.RECT box;
                d["occluded"] = GetRgnBox(rgn, out box) == 1; // NULLREGION
            }
            finally { DeleteObject(rgn); }
            return d;
        }

        /** Show a minimized window again without activating it (SW_SHOWNOACTIVATE). */
        public static object Restore(IntPtr hwnd)
        {
            if (!Native.IsWindow(hwnd)) throw new Exception("window no longer exists");
            if (Native.IsIconic(hwnd))
            {
                Native.ShowWindow(hwnd, 4);
                // Under the user's windows (HWND_BOTTOM; NOMOVE | NOSIZE | NOACTIVATE): PrintWindow still draws it.
                Native.SetWindowPos(hwnd, new IntPtr(1), 0, 0, 0, 0, 0x0002 | 0x0001 | 0x0010);
                Thread.Sleep(150);
            }
            return null;
        }
    }
}
