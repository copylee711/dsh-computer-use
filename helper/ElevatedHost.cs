// On-demand elevated (UAC) helper mode: launched via ShellExecute "runas" only
// when the non-elevated plugin needs to operate an administrator window (UIPI).
//
// Security model:
// - The non-elevated Node.js plugin owns the named pipe server and writes a
//   one-time 32-byte random secret to a user-local key file.
// - This elevated child reads and immediately deletes that key file, connects
//   to the named pipe, and performs mutual HMAC-SHA256 challenge-response
//   authentication before entering the standard JSON-lines command loop.
// - When the parent closes the pipe (or exits), the loop hits EOF and exits,
//   leaving no lingering elevated process behind.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

namespace DshComputerUse
{
    internal static class ElevatedHost
    {
        static bool IsValidPipeName(string pipe)
        {
            if (pipe == null || pipe.Length < 8 || pipe.Length > 96) return false;
            for (int i = 0; i < pipe.Length; i++)
            {
                char c = pipe[i];
                bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
                if (!ok) return false;
            }
            return true;
        }

        public static bool IsLaunch(string[] argv)
        {
            return argv != null && argv.Length >= 3 && argv[0] == "--elevated";
        }

        public static Dictionary<string, object> Launch(Dictionary<string, object> r)
        {
            string pipe = Args.Str(r, "pipe", "");
            string keyFile = Args.Str(r, "keyFile", "");
            if (!IsValidPipeName(pipe)) throw new Exception("invalid elevated pipe name");
            if (keyFile.Length == 0 || !File.Exists(keyFile)) throw new Exception("elevated key file not found");
            string exe = Args.Str(r, "exe", "");
            if (exe.Length == 0) exe = Assembly.GetExecutingAssembly().Location;
            if (exe.Length == 0 || !File.Exists(exe)) throw new Exception("helper executable path unavailable");

            var psi = new ProcessStartInfo();
            psi.FileName = exe;
            psi.Arguments = "--elevated " + pipe + " \"" + keyFile.Replace("\"", "") + "\"";
            psi.UseShellExecute = true;
            psi.Verb = "runas";
            psi.WindowStyle = ProcessWindowStyle.Hidden;

            var res = new Dictionary<string, object>();
            try
            {
                Process.Start(psi);
                res["started"] = true;
                res["cancelled"] = false;
                return res;
            }
            catch (Win32Exception ex)
            {
                if (ex.NativeErrorCode == 1223) // ERROR_CANCELLED: user clicked No on UAC prompt
                {
                    res["started"] = false;
                    res["cancelled"] = true;
                    return res;
                }
                throw;
            }
        }

        public static int Run(string[] argv)
        {
            string pipeName = argv[1] ?? "";
            string keyFile = argv[2] ?? "";
            if (!IsValidPipeName(pipeName) || keyFile.Length == 0) return 1;

            byte[] secret;
            try
            {
                string hex = File.ReadAllText(keyFile, Encoding.UTF8).Trim();
                secret = FromHex(hex);
            }
            catch (Exception)
            {
                return 1;
            }
            finally
            {
                try { if (File.Exists(keyFile)) File.Delete(keyFile); } catch (Exception) { }
            }
            if (secret == null || secret.Length < 16) return 1;

            try { if (!Native.SetProcessDpiAwarenessContext(new IntPtr(-4))) Native.SetProcessDPIAware(); }
            catch (Exception) { try { Native.SetProcessDPIAware(); } catch (Exception) { } }

            using (var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut))
            {
                try { pipe.Connect(15000); }
                catch (Exception) { return 1; }

                var utf8 = new UTF8Encoding(false);
                var reader = new StreamReader(pipe, utf8);
                var writer = new StreamWriter(pipe, utf8);
                writer.AutoFlush = true;

                if (!Handshake(reader, writer, secret)) return 1;
                return Program.RunLoop(reader, writer, true);
            }
        }

        static bool Handshake(TextReader reader, TextWriter writer, byte[] secret)
        {
            try
            {
                var json = new JavaScriptSerializer();
                string first = reader.ReadLine();
                if (first == null) return false;
                var challenge = json.Deserialize<Dictionary<string, object>>(first);
                string serverNonce = Str(challenge, "nonce");
                if (Str(challenge, "type") != "challenge" || serverNonce.Length == 0) return false;

                string clientNonce = Nonce();
                var hello = new Dictionary<string, object>();
                hello["type"] = "hello";
                hello["mac"] = Mac(secret, serverNonce);
                hello["nonce"] = clientNonce;
                writer.WriteLine(json.Serialize(hello));
                writer.Flush();

                string second = reader.ReadLine();
                if (second == null) return false;
                var welcome = json.Deserialize<Dictionary<string, object>>(second);
                if (Str(welcome, "type") != "welcome") return false;
                return Same(Str(welcome, "mac"), Mac(secret, clientNonce));
            }
            catch (Exception)
            {
                return false;
            }
        }

        static string Str(Dictionary<string, object> d, string k)
        {
            object v;
            return d != null && d.TryGetValue(k, out v) && v != null ? Convert.ToString(v) : "";
        }

        static string Nonce()
        {
            var b = new byte[16];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(b);
            return BitConverter.ToString(b).Replace("-", "").ToLowerInvariant();
        }

        static string Mac(byte[] key, string text)
        {
            using (var h = new HMACSHA256(key))
                return BitConverter.ToString(h.ComputeHash(Encoding.UTF8.GetBytes(text))).Replace("-", "").ToLowerInvariant();
        }

        static byte[] FromHex(string hex)
        {
            if (hex.Length == 0 || (hex.Length % 2) != 0) return null;
            var b = new byte[hex.Length / 2];
            for (int i = 0; i < b.Length; i++) b[i] = Convert.ToByte(hex.Substring(i * 2, 2), 16);
            return b;
        }

        static bool Same(string a, string b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            int diff = 0;
            for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
            return diff == 0;
        }
    }
}
