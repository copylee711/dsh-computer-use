// UI Automation tree reading, text extraction, Set-of-Marks rendering, password guard, and semantic actions (C# 5).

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

        static readonly HashSet<long> Awake = new HashSet<long>();

        /**
         * Wake a Chromium / Electron window's accessibility tree and, the first time,
         * give it a moment to build: the first query otherwise sees only the frame,
         * so a click finds no control and a search finds nothing.
         */
        internal static void EnsureAwake(IntPtr hwnd)
        {
            IntPtr render = ChromiumRoot(hwnd);
            if (render == hwnd) return;
            WakeAccessibility(render);
            WakeAccessibility(hwnd);
            bool first;
            lock (Awake) first = Awake.Add(hwnd.ToInt64());
            if (first) Thread.Sleep(400);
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

        /** Run work on its own thread; false when it is still running after ms. Its error, if it finished, is thrown here. */
        static bool Bounded(Action work, int ms)
        {
            Exception error = null;
            var t = new Thread(delegate () { try { work(); } catch (Exception e) { error = e; } });
            t.IsBackground = true;
            t.SetApartmentState(ApartmentState.MTA);
            t.Start();
            if (!t.Join(ms)) return false;
            if (error != null) throw error;
            return true;
        }

        public static object Act(Dictionary<string, object> r)
        {
            var hwnd = new IntPtr(Convert.ToInt64(r["hwnd"]));
            uint pid = Convert.ToUInt32(r["pid"]);
            var point = new Native.POINT(Args.Int(r, "x", 0), Args.Int(r, "y", 0));
            string runtimeId = Args.Str(r, "runtimeId", "");
            string action = Args.Str(r, "action", "");
            var result = new Dictionary<string, object> { { "performed", false } };
            // background: the window may be covered or not in front (quiet / background work
            // modes); the control is found by its runtimeId inside that window instead of by hit test.
            bool bg = Args.Bool(r, "background", false);
            if (runtimeId.Length == 0 || (bg ? !SameWindow(hwnd, pid) : !IsActionWindow(hwnd, pid, point)))
                throw new Exception("The named target window changed");

            AutomationElement target = null;
            if (bg) target = Background.ByRuntimeId(AutomationElement.FromHandle(hwnd), runtimeId);
            else
            {
                // FromPoint is scoped to the visible hit. Ancestors are searched only
                // for the exact listed element; no action is attempted on a substitute.
                var hit = AutomationElement.FromPoint(new System.Windows.Point(point.X, point.Y));
                for (var el = hit; el != null; el = TreeWalker.ControlViewWalker.GetParent(el))
                {
                    if (String.Join(",", el.GetRuntimeId()) == runtimeId) { target = el; break; }
                    if (el.Current.ControlType == ControlType.Window) break;
                }
            }
            // Some providers stop the hit test at a host pane. The caller can
            // re-resolve the control and verify its window before a pointer click.
            if (target == null) return result;
            if (target.Current.IsOffscreen) throw new Exception("The named target is offscreen");
            if (!target.Current.IsEnabled)
                throw new Exception("The named target is disabled");
            object pattern = null;
            if (action == "invoke")
            {
                if (!target.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) return result;
            }
            else if (action == "focus")
            {
                // Focusing would bring the window forward.
                if (bg || !target.Current.IsKeyboardFocusable) return result;
            }
            else if (action == "set_checked")
            {
                if (!target.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) return result;
            }
            else if (action == "expand" || action == "collapse")
            {
                if (!target.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern)) return result;
            }
            else if (action == "select")
            {
                if (!target.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) return result;
            }
            else if (action == "set_value")
            {
                if (IsPasswordElement(target)) throw new Exception("Refused to set value on a password field");
                if (!target.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) return result;
                if (((ValuePattern)pattern).Current.IsReadOnly) throw new Exception("The named target is read-only");
            }
            else return result;

            if (bg ? !SameWindow(hwnd, pid) : !IsActionWindow(hwnd, pid, point))
                throw new Exception("The named target window changed");

            // A provider error after dispatch is indeterminate. Let it surface
            // rather than claiming the host can safely click again.
            if (action == "invoke")
            {
                // Invoke returns only when the control's handler does: a button that
                // opens a modal box (an error, a confirmation) would hold the helper
                // until the box closes. Past a short wait it counts as done.
                var p = (InvokePattern)pattern;
                if (!Bounded(delegate { p.Invoke(); }, 1500)) result["pending"] = true;
            }
            else if (action == "focus")
            {
                target.SetFocus();
                for (int i = 0; i < 10 && !target.Current.HasKeyboardFocus; i++) Thread.Sleep(25);
                if (!target.Current.HasKeyboardFocus) throw new Exception("Could not verify focus on the named control");
            }
            else if (action == "set_checked")
            {
                bool want = Args.Bool(r, "checked", true);
                ToggleState desired = want ? ToggleState.On : ToggleState.Off;
                var tp = (TogglePattern)pattern;
                ToggleState initial = tp.Current.ToggleState;
                bool changed = false;
                // Handle tri-state checkboxes (Indeterminate -> On -> Off) with up to 2 toggles.
                for (int attempt = 0; attempt < 2 && tp.Current.ToggleState != desired; attempt++)
                {
                    tp.Toggle();
                    changed = true;
                    Thread.Sleep(20);
                }
                ToggleState actual = tp.Current.ToggleState;
                result["changed"] = changed || actual != initial;
                result["checked"] = actual == ToggleState.On;
                result["toggleState"] = actual.ToString();
                result["verified"] = actual == desired;
            }
            else if (action == "expand" || action == "collapse")
            {
                var ec = (ExpandCollapsePattern)pattern;
                var cur = ec.Current.ExpandCollapseState;
                bool wantExpand = action == "expand";
                bool already = wantExpand ? (cur == ExpandCollapseState.Expanded) : (cur == ExpandCollapseState.Collapsed);
                if (!already)
                {
                    if (wantExpand) ec.Expand();
                    else ec.Collapse();
                    Thread.Sleep(25);
                }
                var actual = ec.Current.ExpandCollapseState;
                bool verified = wantExpand
                    ? (actual == ExpandCollapseState.Expanded || actual == ExpandCollapseState.PartiallyExpanded)
                    : (actual == ExpandCollapseState.Collapsed);
                result["changed"] = !already;
                result["state"] = actual.ToString();
                result["verified"] = verified;
            }
            else if (action == "select")
            {
                var sp = (SelectionItemPattern)pattern;
                bool already = sp.Current.IsSelected;
                if (!already)
                {
                    sp.Select();
                    Thread.Sleep(20);
                }
                bool actual = sp.Current.IsSelected;
                result["changed"] = !already;
                result["selected"] = actual;
                result["verified"] = actual;
            }
            else if (action == "set_value")
            {
                string val = Args.Str(r, "value", "");
                var vp = (ValuePattern)pattern;
                vp.SetValue(val);
                Thread.Sleep(20);
                string actual = "";
                try { actual = vp.Current.Value ?? ""; } catch (Exception) { actual = ""; }
                result["changed"] = true;
                result["verified"] = actual == val;
                result["actualLength"] = actual.Length;
            }
            result["performed"] = true;
            return result;
        }

        static ControlType ControlTypeByName(string role)
        {
            if (string.IsNullOrEmpty(role)) return null;
            string k = role.Trim().ToLowerInvariant();
            if (k == "button") return ControlType.Button;
            if (k == "edit" || k == "textbox" || k == "input") return ControlType.Edit;
            if (k == "hyperlink" || k == "link") return ControlType.Hyperlink;
            if (k == "menuitem") return ControlType.MenuItem;
            if (k == "listitem") return ControlType.ListItem;
            if (k == "tabitem" || k == "tab") return ControlType.TabItem;
            if (k == "checkbox") return ControlType.CheckBox;
            if (k == "radiobutton" || k == "radio") return ControlType.RadioButton;
            if (k == "combobox") return ControlType.ComboBox;
            if (k == "treeitem") return ControlType.TreeItem;
            if (k == "text") return ControlType.Text;
            if (k == "document") return ControlType.Document;
            if (k == "slider") return ControlType.Slider;
            if (k == "dataitem") return ControlType.DataItem;
            return null;
        }

        /**
         * Targeted UIA lookup in C#: pushes AutomationId / ControlType / Name
         * predicates down into UI Automation so matching a control avoids
         * serializing hundreds of unrelated nodes across stdio.
         */
        public static object Find(Dictionary<string, object> r)
        {
            IntPtr hwnd = Args.Has(r, "hwnd") ? new IntPtr(Convert.ToInt64(r["hwnd"])) : Native.GetForegroundWindow();
            string automationId = Args.Str(r, "automationId", "").Trim();
            string role = Args.Str(r, "role", "").Trim();
            string exactName = Args.Str(r, "name", "").Trim();
            string query = Args.Str(r, "query", "").Trim();
            int maxMatches = Math.Max(1, Math.Min(120, Args.Int(r, "maxMatches", 24)));
            List<object> result = null;
            bool truncated = false;
            Exception error = null;

            var worker = new Thread(delegate ()
            {
                try
                {
                    EnsureAwake(hwnd);
                    WakeAccessibility(hwnd);
                    var conds = new List<Condition>();
                    conds.Add(new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
                    var ct = ControlTypeByName(role);
                    if (ct != null) conds.Add(new PropertyCondition(AutomationElement.ControlTypeProperty, ct));
                    if (automationId.Length > 0) conds.Add(new PropertyCondition(AutomationElement.AutomationIdProperty, automationId));
                    if (exactName.Length > 0) conds.Add(new PropertyCondition(AutomationElement.NameProperty, exactName));
                    Condition cond = conds.Count == 1 ? conds[0] : new AndCondition(conds.ToArray());

                    var cache = new CacheRequest();
                    cache.Add(AutomationElement.NameProperty);
                    cache.Add(AutomationElement.ControlTypeProperty);
                    cache.Add(AutomationElement.ClassNameProperty);
                    cache.Add(AutomationElement.AutomationIdProperty);
                    cache.Add(AutomationElement.RuntimeIdProperty);
                    cache.Add(AutomationElement.BoundingRectangleProperty);
                    cache.Add(AutomationElement.IsEnabledProperty);
                    cache.Add(AutomationElement.IsKeyboardFocusableProperty);
                    cache.Add(AutomationElement.IsPasswordProperty);
                    cache.Add(AutomationElement.NativeWindowHandleProperty);
                    cache.Add(ValuePattern.ValueProperty);
                    cache.Add(TogglePattern.ToggleStateProperty);
                    cache.AutomationElementMode = AutomationElementMode.None;
                    cache.TreeScope = TreeScope.Element;

                    var root = AutomationElement.FromHandle(hwnd);
                    AutomationElementCollection found;
                    using (cache.Activate()) { found = root.FindAll(TreeScope.Descendants, cond); }

                    var list = new List<object>();
                    string qLower = query.ToLowerInvariant();
                    foreach (AutomationElement el in found)
                    {
                        var rect = (System.Windows.Rect)el.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty);
                        if (rect.IsEmpty || rect.Width < 2 || rect.Height < 2) continue;
                        var type = (ControlType)el.GetCachedPropertyValue(AutomationElement.ControlTypeProperty);
                        string elName = (el.GetCachedPropertyValue(AutomationElement.NameProperty) as string) ?? "";
                        string elAid = (el.GetCachedPropertyValue(AutomationElement.AutomationIdProperty) as string) ?? "";
                        if (qLower.Length > 0
                            && elName.ToLowerInvariant().IndexOf(qLower, StringComparison.Ordinal) < 0
                            && elAid.ToLowerInvariant().IndexOf(qLower, StringComparison.Ordinal) < 0)
                            continue;
                        if (list.Count >= maxMatches) { truncated = true; break; }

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
                        d["role"] = type.ProgrammaticName.Replace("ControlType.", "");
                        if (isPwd) d["password"] = true;
                        d["name"] = elName.Length > 120 ? elName.Substring(0, 120) + "…" : elName;
                        if (elAid.Length > 0) d["automationId"] = elAid;
                        var runtimeId = el.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty, true) as int[];
                        if (runtimeId != null && runtimeId.Length > 0) d["runtimeId"] = String.Join(",", runtimeId);
                        d["focusable"] = (bool)el.GetCachedPropertyValue(AutomationElement.IsKeyboardFocusableProperty);
                        object value = el.GetCachedPropertyValue(ValuePattern.ValueProperty, true);
                        if (isPwd) d["value"] = "[password]";
                        else if (value is string && ((string)value).Length > 0) { var v = (string)value; d["value"] = v.Length > 120 ? v.Substring(0, 120) + "…" : v; }
                        object toggle = el.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
                        if (toggle is ToggleState) d["checked"] = (ToggleState)toggle == ToggleState.On;
                        if (!(bool)el.GetCachedPropertyValue(AutomationElement.IsEnabledProperty)) d["disabled"] = true;
                        d["x"] = (int)rect.X; d["y"] = (int)rect.Y; d["width"] = (int)rect.Width; d["height"] = (int)rect.Height;
                        d["windowHwnd"] = hwnd.ToInt64();
                        list.Add(d);
                    }
                    result = list;
                }
                catch (Exception ex) { error = ex; }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            if (!worker.Join(Args.Int(r, "timeoutMs", 4000))) throw new Exception("UI Automation targeted lookup timed out");
            if (error != null) throw error;
            var outMap = Windows.Describe(hwnd);
            outMap["elements"] = result ?? new List<object>();
            outMap["truncated"] = truncated;
            return outMap;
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
            // Its own slots: a slow ui_elements read of a big page must never leave the tab unverifiable.
            if (!SameWindow(hwnd, pid) || !TabReaders.Wait(400)) return null;
            var clock = Stopwatch.StartNew();
            Dictionary<string, object> result = null;
            var worker = new Thread(delegate ()
            {
                try
                {
                    var root = AutomationElement.FromHandle(hwnd);
                    var state = new Dictionary<string, object>();
                    var tabs = Args.Bool(r, "listTabs", false) ? new List<string>() : null;
                    foreach (AutomationElement el in BrowserControls(root))
                    {
                        if (el.Current.IsOffscreen && (tabs == null || el.Current.ControlType != ControlType.TabItem)) continue;
                        object pattern;
                        if (el.Current.ControlType == ControlType.Edit)
                        {
                            string id = el.Current.AutomationId;
                            string name = el.Current.Name;
                            if (id != "view_1012" && id != "urlbar-input" && name != "Address and search bar" && name != "地址和搜索栏") continue;
                            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
                            {
                                state["url"] = ((ValuePattern)pattern).Current.Value;
                                state["addressFocused"] = el.Current.HasKeyboardFocus;
                            }
                        }
                        else if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern))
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
                finally { TabReaders.Release(); }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            return worker.Join(1250) ? result : null;
        }

        static readonly SemaphoreSlim TabReaders = new SemaphoreSlim(3, 3);

        /**
         * The browser's own edits and tabs (address bar, tab strip), breadth first.
         * Page content (a Document) is never entered: it can hold thousands of
         * elements, and pages can supply any UIA name or ID.
         */
        static IEnumerable<AutomationElement> BrowserControls(AutomationElement root)
        {
            var cache = new CacheRequest();
            cache.Add(AutomationElement.ControlTypeProperty);
            cache.Add(AutomationElement.IsOffscreenProperty);
            cache.TreeScope = TreeScope.Element;
            cache.AutomationElementMode = AutomationElementMode.Full;
            var walker = TreeWalker.ControlViewWalker;
            var queue = new Queue<AutomationElement>();
            queue.Enqueue(root);
            int visited = 0;
            while (queue.Count > 0 && visited < 3000)
            {
                var node = queue.Dequeue();
                AutomationElement child;
                try { child = walker.GetFirstChild(node, cache); }
                catch (Exception) { continue; }
                while (child != null)
                {
                    visited++;
                    ControlType type = null;
                    try { type = child.Cached.ControlType; } catch (Exception) { }
                    if (type == ControlType.Edit || type == ControlType.TabItem) yield return child;
                    if (type != ControlType.Document) queue.Enqueue(child);
                    try { child = walker.GetNextSibling(child, cache); }
                    catch (Exception) { child = null; }
                }
            }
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
                            foreach (Dictionary<string, object> item in popup)
                            {
                                item["windowHwnd"] = extra.ToInt64();
                                // WinUI 3 flyouts (Paint's shape gallery) also show up in the owner's
                                // tree: the copy there names the owner, yet the pixels belong to the
                                // popup window. Keep one entry, naming the window that draws it.
                                var same = SameElement(result, item);
                                if (same != null) same["windowHwnd"] = extra.ToInt64();
                                else result.Add(item);
                            }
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

        /// <summary>
        /// Open menus and flyouts of the window's app: visible top-level windows of
        /// its process without a caption (dialogs and the app's other main windows
        /// have one). A press outside one only closes it (light dismiss).
        /// </summary>
        public static object PopupRects(Dictionary<string, object> r)
        {
            IntPtr hwnd = Args.Has(r, "hwnd") ? new IntPtr(Convert.ToInt64(r["hwnd"])) : Native.GetForegroundWindow();
            var list = new List<object>();
            foreach (var h in Popups(hwnd))
            {
                int style = Native.GetWindowLong(h, -16);
                if ((style & 0x00C00000) == 0x00C00000 || (style & 0x40000000) != 0) continue; // WS_CAPTION, WS_CHILD
                int cloaked;
                if (Native.DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) continue;
                Native.RECT rc;
                if (!Native.GetWindowRect(h, out rc) || rc.Right - rc.Left < 8 || rc.Bottom - rc.Top < 8) continue;
                list.Add(new Dictionary<string, object> {
                    { "hwnd", h.ToInt64() }, { "x", rc.Left }, { "y", rc.Top }, { "width", rc.Right - rc.Left }, { "height", rc.Bottom - rc.Top },
                });
            }
            return list;
        }

        static Dictionary<string, object> SameElement(List<object> list, Dictionary<string, object> item)
        {
            foreach (Dictionary<string, object> other in list)
            {
                if (Equals(other["role"], item["role"]) && Equals(other["name"], item["name"])
                    && Equals(other["x"], item["x"]) && Equals(other["y"], item["y"])
                    && Equals(other["width"], item["width"]) && Equals(other["height"], item["height"])) return other;
            }
            return null;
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
                try
                {
                    // Chromium and Electron build their page tree only once a client asks for it.
                    IntPtr render = ChromiumRoot(hwnd);
                    if (render != hwnd) WakeAccessibility(render);
                    text = Read(hwnd, out source);
                    if (render != hwnd && text.Trim().Length < 40)
                    {
                        Thread.Sleep(500);
                        text = Read(hwnd, out source);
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
            d["length"] = text.Length;
            d["truncated"] = text.Length > tail;
            d["text"] = text.Length > tail ? text.Substring(text.Length - tail) : text;
            d["source"] = source;
            return d;
        }

        const int ReadLimit = 200000;

        static bool IsAddressBar(AutomationElement el)
        {
            try
            {
                if (el.Current.ControlType != ControlType.Edit) return false;
                string aid = el.Current.AutomationId ?? "";
                if (aid.Equals("addressEditBox", StringComparison.OrdinalIgnoreCase)) return true;
                string name = el.Current.Name ?? "";
                return name.IndexOf("地址和搜索栏", StringComparison.OrdinalIgnoreCase) >= 0
                    || name.IndexOf("Address and search bar", StringComparison.OrdinalIgnoreCase) >= 0
                    || name.IndexOf("Search or enter web address", StringComparison.OrdinalIgnoreCase) >= 0
                    || name.IndexOf("搜索或输入网址", StringComparison.OrdinalIgnoreCase) >= 0;
            }
            catch (Exception) { return false; }
        }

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
                    if (IsAddressBar(el)) continue;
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

            // 2. The longest value of an edit or document control (excluding browser URL address bars).
            var withValue = root.FindAll(TreeScope.Subtree, new AndCondition(visible, new PropertyCondition(AutomationElement.IsValuePatternAvailableProperty, true)));
            looked = 0;
            foreach (AutomationElement el in withValue)
            {
                if (++looked > 200) break;
                try
                {
                    if (IsPasswordElement(el) || IsAddressBar(el)) continue;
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

        internal static bool IsPassword(AutomationElement el) { return IsPasswordElement(el); }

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

        /**
         * The focused control's ValuePattern value (capped), so a `type` can be checked
         * against what the field now holds. Never reads password fields.
         */
        public static object FocusedValue(int maxChars)
        {
            bool readable = false;
            string value = "", role = "", name = "";
            System.Windows.Rect bounds = System.Windows.Rect.Empty;
            var worker = new Thread(delegate ()
            {
                try
                {
                    var focused = AutomationElement.FocusedElement;
                    if (focused != null) { try { bounds = focused.Current.BoundingRectangle; } catch (Exception) { } }
                    if (focused == null || IsPasswordElement(focused)) return;
                    role = focused.Current.ControlType.ProgrammaticName.Replace("ControlType.", "");
                    name = focused.Current.Name ?? "";
                    object pattern;
                    if (focused.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
                    {
                        string v = ((ValuePattern)pattern).Current.Value ?? "";
                        value = v.Length > maxChars ? v.Substring(v.Length - maxChars) : v;
                        readable = true;
                    }
                }
                catch (Exception) { }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            worker.Join(800);
            var d = new Dictionary<string, object>();
            d["readable"] = readable;
            d["value"] = readable ? value : "";
            d["role"] = role;
            d["name"] = name.Length > 60 ? name.Substring(0, 60) : name;
            if (!bounds.IsEmpty && bounds.Width > 0 && bounds.Height > 0)
            {
                d["x"] = (int)Math.Round(bounds.X); d["y"] = (int)Math.Round(bounds.Y);
                d["width"] = (int)Math.Round(bounds.Width); d["height"] = (int)Math.Round(bounds.Height);
            }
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
            bool dispatched = false;
            string mechanism = "";
            string role = "";
            string name = "";
            string err = "";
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
                    if (expectedHwnd != 0)
                    {
                        int nh = el.Current.NativeWindowHandle;
                        IntPtr root = nh != 0 ? Native.GetAncestor(new IntPtr(nh), 2) : IntPtr.Zero;
                        if (root != IntPtr.Zero && root.ToInt64() != expectedHwnd) return;
                    }
                    role = ct.ProgrammaticName.Replace("ControlType.", "");
                    name = el.Current.Name ?? "";
                    if (!allowed) return;
                    object pat;
                    if (el.TryGetCurrentPattern(InvokePattern.Pattern, out pat))
                    {
                        dispatched = true;
                        mechanism = "invoke";
                        ((InvokePattern)pat).Invoke();
                        ok = true;
                        return;
                    }
                    if (el.TryGetCurrentPattern(TogglePattern.Pattern, out pat))
                    {
                        dispatched = true;
                        mechanism = "toggle";
                        ((TogglePattern)pat).Toggle();
                        ok = true;
                        return;
                    }
                    if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat))
                    {
                        dispatched = true;
                        mechanism = "select";
                        ((SelectionItemPattern)pat).Select();
                        ok = true;
                        return;
                    }
                }
                catch (Exception e) { err = e.Message ?? "uia_error"; }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            bool joined = worker.Join(900);
            var d = new Dictionary<string, object>();
            d["ok"] = ok;
            d["mechanism"] = mechanism;
            d["role"] = role;
            d["name"] = name;
            // Tri-state guarantee: if Invoke/Toggle/Select was dispatched and then timed out or threw,
            // report uncertain=true so the caller does NOT fall back to a duplicate physical click.
            if (!ok && dispatched && (!joined || err.Length > 0))
            {
                d["uncertain"] = true;
                d["reason"] = !joined ? "uia_invoke_timeout" : err;
            }
            return d;
        }

        static bool IsClickable(ControlType ct)
        {
            return ct == ControlType.Button || ct == ControlType.CheckBox || ct == ControlType.RadioButton
                || ct == ControlType.MenuItem || ct == ControlType.TabItem || ct == ControlType.Hyperlink
                || ct == ControlType.ListItem || ct == ControlType.TreeItem || ct == ControlType.SplitButton
                || ct == ControlType.ComboBox || ct == ControlType.Edit;
        }

        /** The clickable control at or just above a hit element (a link's text run, a button's label). */
        static AutomationElement ClickableAt(AutomationElement el)
        {
            for (int i = 0; el != null && i < 3; i++)
            {
                var ct = el.Current.ControlType;
                if (IsClickable(ct)) return el;
                if (ct == ControlType.Window || ct == ControlType.Document || ct == ControlType.Pane) return null;
                el = TreeWalker.ControlViewWalker.GetParent(el);
            }
            return null;
        }

        static Dictionary<string, object> Describe(AutomationElement el)
        {
            var b = el.Current.BoundingRectangle;
            var d = new Dictionary<string, object>();
            d["role"] = el.Current.ControlType.ProgrammaticName.Replace("ControlType.", "");
            string n = (el.Current.Name ?? "").Trim();
            d["name"] = n.Length > 60 ? n.Substring(0, 60) : n;
            d["x"] = (int)b.X; d["y"] = (int)b.Y; d["width"] = (int)b.Width; d["height"] = (int)b.Height;
            d["enabled"] = el.Current.IsEnabled;
            return d;
        }

        /**
         * What a click at physical (x, y) would hit, and, when that is not a clickable
         * control, the clickable controls whose edge is within `radius` px: probed by hit
         * tests on two rings around the point, so only what is really on top there counts.
         */
        public static object PointProbe(Dictionary<string, object> r)
        {
            int x = Args.Int(r, "x", 0), y = Args.Int(r, "y", 0);
            int radius = Math.Max(2, Math.Min(40, Args.Int(r, "radius", 12)));
            long expectedHwnd = Args.Has(r, "hwnd") ? Convert.ToInt64(r["hwnd"]) : 0;
            var result = new Dictionary<string, object>();
            var near = new List<object>();
            var worker = new Thread(delegate ()
            {
                try
                {
                    var hit = AutomationElement.FromPoint(new System.Windows.Point(x, y));
                    if (hit == null) return;
                    if (expectedHwnd != 0)
                    {
                        int nh = hit.Current.NativeWindowHandle;
                        for (var el = hit; nh == 0 && el != null; el = TreeWalker.ControlViewWalker.GetParent(el)) nh = el.Current.NativeWindowHandle;
                        IntPtr root = nh != 0 ? Native.GetAncestor(new IntPtr(nh), 2) : IntPtr.Zero;
                        if (root != IntPtr.Zero && root.ToInt64() != expectedHwnd) { result["otherWindow"] = true; return; }
                    }
                    var at = ClickableAt(hit);
                    if (at != null) { result["hit"] = Describe(at); result["clickable"] = true; return; }
                    var hd = Describe(hit);
                    result["hit"] = hd;
                    result["clickable"] = false;
                    // Only bare background can be a near miss: text, fields and images were aimed at.
                    var hct = hit.Current.ControlType;
                    if (hct != ControlType.Pane && hct != ControlType.Group && hct != ControlType.Document && hct != ControlType.Custom) return;
                    var seen = new HashSet<string>();
                    int[] radii = new int[] { (radius + 1) / 2, radius };
                    foreach (int rr in radii)
                    {
                        for (int k = 0; k < 12; k++)
                        {
                            double a = Math.PI * 2 * k / 12;
                            int px = x + (int)Math.Round(rr * Math.Cos(a)), py = y + (int)Math.Round(rr * Math.Sin(a));
                            var e = AutomationElement.FromPoint(new System.Windows.Point(px, py));
                            var c = e == null ? null : ClickableAt(e);
                            if (c == null) continue;
                            string id = String.Join(",", c.GetRuntimeId());
                            if (!seen.Add(id)) continue;
                            near.Add(Describe(c));
                        }
                    }
                }
                catch (Exception e) { result["error"] = e.Message ?? "uia_error"; }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            if (!worker.Join(600)) result["timeout"] = true;
            lock (near) result["near"] = near.ToArray();
            return result;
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

}
