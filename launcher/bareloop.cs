// bareloop 启动器：把「装在哪、用哪个 node、起哪条命令」收进一个 exe。
// 只做转发，不碰模型配置——真正的逻辑都在 mini/ 里，改内核不用重新编译它。
// 例外是首次填模型服务：这一步按设计要在「双击之后、内核之前」发生，
// 否则没有配置时内核会打印一行然后退出，双击的窗口跟着一闪就关，用户什么也看不到。
using System;
using System.Diagnostics;
using System.IO;
using System.Text;

class Program
{
    static int Main(string[] args)
    {
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        try { Console.Title = "bareloop"; } catch { }

        string here = AppDomain.CurrentDomain.BaseDirectory;
        bool web = false;
        string dir = null;

        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i];
            if (a == "web" || a == "--web") web = true;
            else if (a == "--dir" || a == "-d")
            {
                if (i + 1 >= args.Length) return Fail("--dir 后面要跟一个目录", true);
                dir = args[++i];
            }
            else if (a.StartsWith("--dir=")) dir = a.Substring(6);
            else if (a == "-h" || a == "--help") { Help(); return 0; }
            else return Fail("不认识的参数：" + a, true);
        }

        string entry = Path.Combine(here, "mini", web ? "server.js" : "index.js");
        if (!File.Exists(entry))
            return Fail("找不到 " + entry + "\n安装不完整，重跑一次安装脚本。", false);

        // 数据目录锚在程序目录：双击、快捷方式、从别的目录调用都落在同一处，
        // 整个文件夹拷走就能接着用。要换地方用 --dir。
        string workDir = here;
        if (dir != null)
        {
            workDir = Path.GetFullPath(dir);
            if (!Directory.Exists(workDir)) return Fail("目录不存在：" + workDir, false);
        }

        string node = FindNode();
        if (node == null)
            return Fail("没找到 node。装一个 LTS：winget install OpenJS.NodeJS.LTS\n装完重开一个窗口再试。", false);

        // 第一次用：在这儿问齐，写进 .mini\\provider.json，以后直接进。
        // 比让用户去配三个环境变量现实得多——双击的人没有终端。
        if (NeedSetup(workDir) && !RunSetup(workDir)) return 1;

        // 网页模式：端口上已经有服务就直接开浏览器，不再起第二个
        // 否则第二次双击只会看到一个 EADDRINUSE 然后窗口就没了
        string webUrl = null;
        string host = null;
        int portNum = 0;
        if (web)
        {
            string port = Environment.GetEnvironmentVariable("MINI_PORT");
            if (port == null || port.Trim().Length == 0) port = "8787";
            host = Environment.GetEnvironmentVariable("MINI_HOST");
            if (host == null || host.Trim().Length == 0 || host == "0.0.0.0" || host == "::") host = "127.0.0.1";
            webUrl = "http://" + host + ":" + port + "/";
            if (!int.TryParse(port.Trim(), out portNum)) portNum = 0;
            if (PortOpen(host, portNum))
            {
                Console.WriteLine();
                Console.WriteLine("  " + port + " 端口上已经有一个 bareloop 在跑，直接开它：");
                Console.WriteLine("  " + webUrl);
                Console.WriteLine();
                OpenBrowser(webUrl);
                return 0;
            }
        }

        ProcessStartInfo psi = new ProcessStartInfo(node, "\"" + entry + "\"");
        psi.WorkingDirectory = workDir;
        psi.UseShellExecute = false;

        Process p;
        try { p = Process.Start(psi); }
        catch (Exception e) { return Fail("起不来：" + e.Message, false); }

        if (webUrl != null)
        {
            // 端口真的绑上再开浏览器。以前固定睡 1.5 秒，配置不对时 node 早就退出了，
            // 浏览器还是照样弹一个连不上的空白页。
            if (WaitPort(host, portNum, 10000)) OpenBrowser(webUrl);
            else if (!p.HasExited) OpenBrowser(webUrl); // 还没绑上但进程活着，让它慢慢起
        }

        p.WaitForExit();
        // 内核报错退出（比如配置不完整）时，双击的窗口不该立刻消失
        if (p.ExitCode != 0) Pause();
        return p.ExitCode;
    }

    static void Help()
    {
        Console.WriteLine();
        Console.WriteLine("  bareloop              终端里跑（双击也是这个）");
        Console.WriteLine("  bareloop web          网页界面，起来后自动开浏览器（同目录的 bareloop-web.cmd 双击就是这个）");
        Console.WriteLine("  bareloop --dir D:\\x  指定工作目录，产物和会话都生成在那里");
        Console.WriteLine("  bareloop --help       这份说明");
        Console.WriteLine();
        Console.WriteLine("  第一次运行会问服务地址、密钥、模型名，存进 .mini\\provider.json，以后不再问。");
        Console.WriteLine("  也可以不用问答，设环境变量 MINI_BASE_URL / MINI_API_KEY / MINI_MODEL。");
        Console.WriteLine();
    }

    static int Fail(string msg, bool showHelp)
    {
        Console.Error.WriteLine();
        Console.Error.WriteLine("  " + msg.Replace("\n", "\n  "));
        if (showHelp) Help();
        Console.Error.WriteLine();
        Pause();
        return 1;
    }

    static bool Empty(string s) { return s == null || s.Trim().Length == 0; }

    // 有没有能用的模型配置。判据和 mini/config.js 的顺序对齐：
    // 环境变量 → .mini\provider.json → ~/.minimax/config.yaml 里的 custom_provider。
    // 只判「大概齐有没有」，真正的校验交给内核。
    static bool NeedSetup(string workDir)
    {
        if (!Empty(Environment.GetEnvironmentVariable("MINI_BASE_URL")) &&
            !Empty(Environment.GetEnvironmentVariable("MINI_API_KEY")) &&
            !Empty(Environment.GetEnvironmentVariable("MINI_MODEL"))) return false;

        try
        {
            string pj = Path.Combine(Path.Combine(workDir, ".mini"), "provider.json");
            if (File.Exists(pj))
            {
                string t = File.ReadAllText(pj);
                if (t.IndexOf("\"baseURL\"", StringComparison.Ordinal) >= 0 &&
                    t.IndexOf("\"apiKey\"", StringComparison.Ordinal) >= 0) return false;
            }
        }
        catch { }

        try
        {
            string cfg = Environment.GetEnvironmentVariable("MINI_CONFIG");
            if (Empty(cfg))
                cfg = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".minimax", "config.yaml");
            if (File.Exists(cfg))
            {
                string name = Environment.GetEnvironmentVariable("MINI_PROVIDER");
                if (Empty(name)) name = "commandcode";
                string t = File.ReadAllText(cfg);
                int i = t.IndexOf("custom_provider", StringComparison.Ordinal);
                if (i >= 0 && t.IndexOf(name, i, StringComparison.Ordinal) >= 0) return false;
            }
        }
        catch { }

        return true;
    }

    static bool RunSetup(string workDir)
    {
        Console.WriteLine();
        Console.WriteLine("  还没有模型配置，填三行就行（中文输入法记得切回来）：");
        Console.WriteLine("  OpenAI 兼容接口，模型要支持 tools 调用和流式返回。");
        Console.WriteLine();

        string baseURL = null, apiKey = null, model = null;
        for (int attempt = 0; attempt < 3; attempt++)
        {
            baseURL = Ask("    服务地址  例 https://api.example.com/v1 : ", false);
            apiKey = Ask("    密钥 : ", true);
            model = Ask("    模型名  例 deepseek-chat : ", false);

            if (Empty(baseURL) || Empty(apiKey) || Empty(model))
            {
                Console.WriteLine();
                Console.WriteLine("  三项都要填，再来一次。");
                continue;
            }
            if (!baseURL.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
                !baseURL.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                Console.WriteLine();
                Console.WriteLine("  服务地址要以 http:// 或 https:// 开头，再来一次。");
                continue;
            }

            string file = Path.Combine(Path.Combine(workDir, ".mini"), "provider.json");
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(file));
                string json = "{\n  \"baseURL\": " + Json(baseURL) + ",\n  \"apiKey\": " + Json(apiKey) + ",\n  \"model\": " + Json(model) + "\n}\n";
                File.WriteAllText(file, json, new UTF8Encoding(false));
            }
            catch (Exception e)
            {
                Console.WriteLine();
                Console.WriteLine("  写不进 " + file + "：" + e.Message);
                return false;
            }

            Console.WriteLine();
            Console.WriteLine("  配置已存：" + file);
            Console.WriteLine("  以后双击就直接进，不用再填。要改就删掉这个文件再双击。");
            return true;
        }

        Console.WriteLine();
        Console.WriteLine("  三次都没填对。也可以设环境变量 MINI_BASE_URL / MINI_API_KEY / MINI_MODEL 后重来。");
        Pause();
        return false;
    }

    static string Ask(string prompt, bool secret)
    {
        Console.Write(prompt);
        if (!secret) return (Console.ReadLine() ?? "").Trim();
        try
        {
            if (Console.IsInputRedirected) return (Console.ReadLine() ?? "").Trim();
            StringBuilder sb = new StringBuilder();
            while (true)
            {
                ConsoleKeyInfo k = Console.ReadKey(true);
                if (k.Key == ConsoleKey.Enter) { Console.WriteLine(); break; }
                if (k.Key == ConsoleKey.Backspace)
                {
                    if (sb.Length > 0) { sb.Length--; Console.Write("\b \b"); }
                    continue;
                }
                if (char.IsControl(k.KeyChar)) continue;
                sb.Append(k.KeyChar);
                Console.Write('*'); // 密钥不回显
            }
            return sb.ToString().Trim();
        }
        catch { return (Console.ReadLine() ?? "").Trim(); }
    }

    static string Json(string s)
    {
        StringBuilder sb = new StringBuilder("\"");
        foreach (char c in s)
        {
            if (c == '"') sb.Append("\\\"");
            else if (c == '\\') sb.Append("\\\\");
            else if (c == '\n') sb.Append("\\n");
            else if (c == '\r') sb.Append("\\r");
            else if (c == '\t') sb.Append("\\t");
            else if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }

    // 端口上是不是已经有人在听（上一次双击留下的服务）
    static bool PortOpen(string host, int port)
    {
        if (port <= 0) return false;
        try
        {
            using (System.Net.Sockets.TcpClient c = new System.Net.Sockets.TcpClient())
            {
                IAsyncResult r = c.BeginConnect(host, port, null, null);
                if (!r.AsyncWaitHandle.WaitOne(400)) return false;
                c.EndConnect(r);
                return true;
            }
        }
        catch { return false; }
    }

    static bool WaitPort(string host, int port, int timeoutMs)
    {
        int waited = 0;
        while (waited < timeoutMs)
        {
            if (PortOpen(host, port)) return true;
            System.Threading.Thread.Sleep(200);
            waited += 200;
        }
        return false;
    }

    static void OpenBrowser(string url)
    {
        try
        {
            ProcessStartInfo open = new ProcessStartInfo(url);
            open.UseShellExecute = true;
            Process.Start(open);
        }
        catch { }
    }

    static string FindNode()
    {
        string path = Environment.GetEnvironmentVariable("PATH");
        if (path != null)
        {
            foreach (string raw in path.Split(';'))
            {
                string d = raw.Trim();
                if (d.Length == 0) continue;
                try
                {
                    string exe = Path.Combine(d, "node.exe");
                    if (File.Exists(exe)) return exe;
                }
                catch { }
            }
        }
        try
        {
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string guess = Path.Combine(pf, "nodejs", "node.exe");
            if (File.Exists(guess)) return guess;
        }
        catch { }
        return null;
    }

    // 双击运行时窗口会在报错后立刻关掉，看不到原因；从命令行跑则不该停。
    // 用父进程是不是 explorer 来区分这两种情况，比猜 TTY 可靠。
    static void Pause()
    {
        if (!FromExplorer()) return;
        Console.Error.Write("  按回车关闭窗口…");
        try { Console.ReadLine(); } catch { }
    }

    static bool FromExplorer()
    {
        try
        {
            int pid = Process.GetCurrentProcess().Id;
            using (System.Management.ManagementObjectSearcher q =
                new System.Management.ManagementObjectSearcher("SELECT ParentProcessId FROM Win32_Process WHERE ProcessId = " + pid))
            {
                foreach (System.Management.ManagementObject mo in q.Get())
                {
                    int ppid = Convert.ToInt32(mo["ParentProcessId"]);
                    try
                    {
                        using (Process parent = Process.GetProcessById(ppid))
                            return parent.ProcessName.ToLowerInvariant().StartsWith("explorer");
                    }
                    catch { return false; }
                }
            }
        }
        catch { }
        return false;
    }
}
