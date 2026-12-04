// Self-contained WPF bench target (C# 5, in-box csc.exe + WPF Framework assemblies).
// Reports exact physical pixel rects and ground-truth control events to the matrix bench over localhost HTTP.
using System;
using System.Collections.Generic;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;

namespace CuBenchWpf
{
    internal static class Program
    {
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

        static string reportUrl = "";
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        static readonly Dictionary<string, FrameworkElement> Targets = new Dictionary<string, FrameworkElement>();
        static readonly Dictionary<string, object> State = new Dictionary<string, object>();
        static Window mainWin;
        static ScrollViewer listScroller;

        [STAThread]
        static void Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch (Exception) { }
            for (int i = 0; i + 1 < args.Length; i++)
                if (args[i] == "--report") reportUrl = args[i + 1];

            var app = new Application();
            mainWin = new Window();
            mainWin.Title = "CU Matrix WPF";
            mainWin.Left = 140;
            mainWin.Top = 100;
            mainWin.Width = 660;
            mainWin.Height = 520;
            mainWin.WindowStartupLocation = WindowStartupLocation.Manual;

            var tabs = new TabControl();
            tabs.Margin = new Thickness(12);

            var tabMain = new TabItem();
            tabMain.Header = "基础控件";
            var tabAlt = new TabItem();
            tabAlt.Header = "第二页签";

            var panel = new StackPanel();
            panel.Margin = new Thickness(12);

            var row1 = new StackPanel();
            row1.Orientation = Orientation.Horizontal;
            row1.Margin = new Thickness(0, 0, 0, 10);

            var btnOk = new Button();
            btnOk.Name = "btnOk";
            btnOk.Content = "确认提交";
            btnOk.Width = 120;
            btnOk.Height = 34;
            btnOk.Margin = new Thickness(0, 0, 16, 0);
            btnOk.Click += delegate { State["btnOk"] = true; Report("click", "btn-ok", 0, 0); };
            HookMouse(btnOk, "btn-ok");

            var btnSmall = new Button();
            btnSmall.Name = "btnSmall";
            btnSmall.Content = "小";
            btnSmall.Width = 22;
            btnSmall.Height = 22;
            btnSmall.Margin = new Thickness(0, 0, 16, 0);
            btnSmall.Click += delegate { State["btnSmall"] = true; Report("click", "btn-small", 0, 0); };
            HookMouse(btnSmall, "btn-small");

            var chk = new CheckBox();
            chk.Name = "check1";
            chk.Content = "启用后台校验";
            chk.VerticalAlignment = VerticalAlignment.Center;
            chk.Checked += delegate { State["check1"] = true; Report("change", "check-1", 0, 0); };
            chk.Unchecked += delegate { State["check1"] = false; Report("change", "check-1", 0, 0); };
            HookMouse(chk, "check-1");

            row1.Children.Add(btnOk);
            row1.Children.Add(btnSmall);
            row1.Children.Add(chk);

            var row2 = new StackPanel();
            row2.Orientation = Orientation.Horizontal;
            row2.Margin = new Thickness(0, 0, 0, 10);

            var radioA = new RadioButton();
            radioA.Content = "方案甲";
            radioA.GroupName = "g1";
            radioA.IsChecked = true;
            radioA.Margin = new Thickness(0, 0, 20, 0);

            var radioB = new RadioButton();
            radioB.Content = "方案乙";
            radioB.GroupName = "g1";
            radioB.Checked += delegate { State["radioB"] = true; Report("change", "radio-b", 0, 0); };
            HookMouse(radioB, "radio-b");

            row2.Children.Add(radioA);
            row2.Children.Add(radioB);

            var input = new TextBox();
            input.Name = "input1";
            input.Width = 340;
            input.Height = 28;
            input.HorizontalAlignment = HorizontalAlignment.Left;
            input.Margin = new Thickness(0, 0, 0, 10);
            input.TextChanged += delegate { State["input"] = input.Text; Report("input", "input-1", 0, 0); };
            HookMouse(input, "input-1");

            var list = new ListBox();
            list.Name = "list1";
            list.Width = 340;
            list.Height = 220;
            list.HorizontalAlignment = HorizontalAlignment.Left;
            for (int i = 1; i <= 40; i++) list.Items.Add("WPF 列表项 " + i);
            list.SelectionChanged += delegate
            {
                State["selected"] = list.SelectedItem != null ? list.SelectedItem.ToString() : "";
                Report("select", "list-1", 0, 0);
            };
            HookMouse(list, "list-1");

            panel.Children.Add(row1);
            panel.Children.Add(row2);
            panel.Children.Add(input);
            panel.Children.Add(list);
            tabMain.Content = panel;

            var altBtn = new Button();
            altBtn.Content = "次页按钮";
            altBtn.Width = 120;
            altBtn.Height = 34;
            altBtn.Margin = new Thickness(20);
            altBtn.HorizontalAlignment = HorizontalAlignment.Left;
            altBtn.VerticalAlignment = VerticalAlignment.Top;
            altBtn.Click += delegate { State["btnAlt"] = true; Report("click", "btn-alt", 0, 0); };
            tabAlt.Content = altBtn;

            tabs.Items.Add(tabMain);
            tabs.Items.Add(tabAlt);
            tabs.SelectionChanged += delegate (object s, SelectionChangedEventArgs e)
            {
                if (e.Source != tabs) return;
                State["tab"] = tabs.SelectedIndex == 0 ? "tab-main" : "tab-alt";
                Report("state", "tab-" + tabs.SelectedIndex, 0, 0);
                SendRects();
            };

            mainWin.Content = tabs;

            Targets["btn-ok"] = btnOk;
            Targets["btn-small"] = btnSmall;
            Targets["check-1"] = chk;
            Targets["radio-b"] = radioB;
            Targets["input-1"] = input;
            Targets["list-1"] = list;
            Targets["tab-main"] = tabMain;
            Targets["tab-alt"] = tabAlt;

            mainWin.ContentRendered += delegate
            {
                State["tab"] = "tab-main";
                listScroller = FindScrollViewer(list);
                if (listScroller != null)
                {
                    State["scrollOffset"] = listScroller.VerticalOffset;
                    listScroller.ScrollChanged += delegate
                    {
                        State["scrollOffset"] = listScroller.VerticalOffset;
                        if (listScroller.VerticalOffset > 0) Report("scroll", "list-1", 0, 0);
                    };
                }
                SendRects();
                Report("ready", "main", 0, 0);
            };
            mainWin.LocationChanged += delegate { SendRects(); };
            mainWin.SizeChanged += delegate { SendRects(); };

            app.Run(mainWin);
        }

        static ScrollViewer FindScrollViewer(DependencyObject root)
        {
            if (root == null) return null;
            if (root is ScrollViewer) return (ScrollViewer)root;
            int n = VisualTreeHelper.GetChildrenCount(root);
            for (int i = 0; i < n; i++)
            {
                var found = FindScrollViewer(VisualTreeHelper.GetChild(root, i));
                if (found != null) return found;
            }
            return null;
        }

        static void HookMouse(UIElement el, string id)
        {
            el.PreviewMouseDown += delegate (object s, MouseButtonEventArgs e)
            {
                Point p = el.PointToScreen(e.GetPosition(el));
                Report("mousedown", id, (int)Math.Round(p.X), (int)Math.Round(p.Y));
            };
        }

        static void SendRects()
        {
            if (mainWin == null || !mainWin.IsLoaded) return;
            var helper = new WindowInteropHelper(mainWin);
            var rects = new Dictionary<string, int[]>();
            foreach (var kv in Targets)
            {
                var el = kv.Value;
                if (!el.IsVisible || el.ActualWidth <= 0 || el.ActualHeight <= 0) continue;
                try
                {
                    Point tl = el.PointToScreen(new Point(0, 0));
                    Point br = el.PointToScreen(new Point(el.ActualWidth, el.ActualHeight));
                    rects[kv.Key] = new int[] {
                        (int)Math.Round(tl.X), (int)Math.Round(tl.Y),
                        (int)Math.Round(br.X - tl.X), (int)Math.Round(br.Y - tl.Y)
                    };
                }
                catch (Exception) { }
            }
            Post(new Dictionary<string, object> {
                { "kind", "rects" },
                { "hwnd", helper.Handle.ToInt64() },
                { "title", mainWin.Title },
                { "rects", rects },
                { "state", new Dictionary<string, object>(State) },
            });
        }

        static void Report(string kind, string target, int x, int y)
        {
            long hwnd = mainWin != null ? new WindowInteropHelper(mainWin).Handle.ToInt64() : 0L;
            Post(new Dictionary<string, object> {
                { "kind", kind },
                { "target", target },
                { "x", x },
                { "y", y },
                { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() },
                { "hwnd", hwnd },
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
