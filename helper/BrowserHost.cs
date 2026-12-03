// Native-messaging host of the DeepSeek Harness browser extension.
//
// The browser starts the helper exe copied next to host.json (browser-host.exe)
// with the extension's origin as its first argument, and talks to it over
// stdio: each message is a 4-byte little-endian length and that many bytes of
// JSON. The host serves a named pipe that the DSH plugin connects to, and
// relays those messages to it as JSON lines, once both sides have proved they
// hold the secret written at install time (an HMAC over each other's nonce).
//
// The host owns the pipe, not DSH: DSH may run elevated, and a pipe an
// elevated process creates refuses the browser's ordinary-rights processes,
// while an elevated client can still open a pipe the user's own process made.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace DshComputerUse
{
    internal static class BrowserHost
    {
        static readonly object outLock = new object();
        static readonly object pipeLock = new object();
        static Stream stdout;
        static volatile Stream pipe;
        static volatile bool trusted;
        static volatile string hello; // the extension's hello, sent again on every (re)connect
        static byte[] secret;
        static string pipeName;
        static string lastState = "";

        public static bool IsLaunch(string[] argv)
        {
            return argv.Length > 0 && (argv[0].StartsWith("chrome-extension://", StringComparison.OrdinalIgnoreCase));
        }

        public static int Run()
        {
            string dir = AppDomain.CurrentDomain.BaseDirectory;
            var json = new JavaScriptSerializer();
            var config = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(dir, "host.json")));
            string full = Convert.ToString(config["pipe"]);
            pipeName = full.Substring(full.LastIndexOf('\\') + 1);
            secret = FromHex(File.ReadAllText(Path.Combine(dir, "secret.key")).Trim());
            stdout = Console.OpenStandardOutput();
            State("waiting");
            var server = new Thread(Serve);
            server.IsBackground = true;
            server.Start();

            var stdin = Console.OpenStandardInput();
            var head = new byte[4];
            while (true)
            {
                if (!ReadFull(stdin, head, 4)) break;
                int size = BitConverter.ToInt32(head, 0);
                if (size < 0 || size > 64 * 1024 * 1024) break;
                var body = new byte[size];
                if (!ReadFull(stdin, body, size)) break;
                // The browser's JSON writer escapes newlines, so a message is already one line.
                string text = Encoding.UTF8.GetString(body);
                if (text.IndexOf("extension-hello", StringComparison.Ordinal) >= 0)
                {
                    try
                    {
                        var message = json.Deserialize<Dictionary<string, object>>(text);
                        object type;
                        if (message.TryGetValue("type", out type) && Convert.ToString(type) == "extension-hello") hello = text;
                    }
                    catch (Exception) { }
                }
                if (trusted) WriteLine(text);
            }
            // The browser closed the port: the extension was reloaded, or the browser quit.
            return 0;
        }

        static void Serve()
        {
            while (true)
            {
                NamedPipeServerStream server = null;
                try
                {
                    var security = new PipeSecurity();
                    security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
                    // One instance: a second browser's host waits until the first one goes.
                    server = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, security);
                }
                catch (Exception)
                {
                    Thread.Sleep(2000);
                    continue;
                }
                try
                {
                    server.WaitForConnection();
                    Relay(server);
                }
                catch (Exception) { }
                lock (pipeLock) { trusted = false; pipe = null; }
                State("waiting");
                try { server.Dispose(); } catch (Exception) { }
                Thread.Sleep(200);
            }
        }

        static void Relay(NamedPipeServerStream server)
        {
            var reader = new StreamReader(server, new UTF8Encoding(false));
            var json = new JavaScriptSerializer();
            json.MaxJsonLength = int.MaxValue;
            lock (pipeLock) pipe = server;
            string nonce = Nonce();

            var challenge = json.Deserialize<Dictionary<string, object>>(reader.ReadLine() ?? "{}");
            if (Str(challenge, "type") != "challenge" || Str(challenge, "nonce").Length == 0) return;
            WriteLine(json.Serialize(new Dictionary<string, object> { { "type", "hello" }, { "mac", Mac(Str(challenge, "nonce")) }, { "nonce", nonce } }));
            var welcome = json.Deserialize<Dictionary<string, object>>(reader.ReadLine() ?? "{}");
            if (Str(welcome, "type") != "welcome" || !Same(Str(welcome, "mac"), Mac(nonce))) return;
            trusted = true;
            State("connected");
            string again = hello;
            if (again != null) WriteLine(again);

            string line;
            while ((line = reader.ReadLine()) != null)
            {
                if (line.Length > 0) ToExtension(Encoding.UTF8.GetBytes(line));
            }
        }

        static void WriteLine(string text)
        {
            lock (pipeLock)
            {
                var target = pipe;
                if (target == null) return;
                try
                {
                    var bytes = Encoding.UTF8.GetBytes(text + "\n");
                    target.Write(bytes, 0, bytes.Length);
                    target.Flush();
                }
                catch (Exception) { }
            }
        }

        static void State(string next)
        {
            if (next == lastState) return;
            lastState = next;
            ToExtension(Encoding.UTF8.GetBytes("{\"type\":\"state\",\"state\":\"" + next + "\"}"));
        }

        static void ToExtension(byte[] body)
        {
            lock (outLock)
            {
                try
                {
                    stdout.Write(BitConverter.GetBytes(body.Length), 0, 4);
                    stdout.Write(body, 0, body.Length);
                    stdout.Flush();
                }
                catch (Exception) { Environment.Exit(0); }
            }
        }

        static bool ReadFull(Stream stream, byte[] buffer, int count)
        {
            int at = 0;
            while (at < count)
            {
                int n = stream.Read(buffer, at, count - at);
                if (n <= 0) return false;
                at += n;
            }
            return true;
        }

        static string Str(Dictionary<string, object> map, string key)
        {
            object value;
            return map != null && map.TryGetValue(key, out value) && value is string ? (string)value : "";
        }

        static string Mac(string nonce)
        {
            using (var h = new HMACSHA256(secret)) return ToHex(h.ComputeHash(Encoding.UTF8.GetBytes(nonce)));
        }

        static bool Same(string a, string b)
        {
            if (a.Length != b.Length) return false;
            int diff = 0;
            for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
            return diff == 0;
        }

        static string Nonce()
        {
            var bytes = new byte[16];
            using (var rng = new RNGCryptoServiceProvider()) rng.GetBytes(bytes);
            return ToHex(bytes);
        }

        static string ToHex(byte[] bytes)
        {
            var sb = new StringBuilder(bytes.Length * 2);
            foreach (var b in bytes) sb.Append(b.ToString("x2"));
            return sb.ToString();
        }

        static byte[] FromHex(string hex)
        {
            var bytes = new byte[hex.Length / 2];
            for (int i = 0; i < bytes.Length; i++) bytes[i] = Convert.ToByte(hex.Substring(i * 2, 2), 16);
            return bytes;
        }
    }
}
