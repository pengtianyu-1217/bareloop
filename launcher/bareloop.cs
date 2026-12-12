// bareloop launcher: resolves the install location, Node binary and command to run.
// It only forwards. The setup wizard and provider writes live in src/config.js,
// so kernel changes do not require recompiling this launcher. Setup runs before the
// kernel; otherwise a configuration error exits at once and a double-clicked console
// window closes before the message can be read.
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
        bool setup = false;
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
            else if (a == "setup") setup = true;
            else if (a == "-h" || a == "--help") { Help(); return 0; }
            else return Fail("不认识的参数：" + a, true);
        }

        string entry = web
            ? Path.Combine(here, "src", "server.js")
            : Path.Combine(here, "src", "index.js");
        if (!File.Exists(entry))
            return Fail("找不到 " + entry + "\n安装不完整，把仓库重新拉一遍。", false);

        // Data lives next to the executable so double-click, shortcuts and calls
        // from other directories all resolve to the same place. --dir overrides it.
        string workDir = here;
        if (dir != null)
        {
            workDir = Path.GetFullPath(dir);
            if (!Directory.Exists(workDir)) return Fail("目录不存在：" + workDir, false);
        }

        string node = FindNode();
        if (node == null)
            return Fail("没找到 node。装一个 LTS：winget install OpenJS.NodeJS.LTS\n装完重开一个窗口再试。", false);

        // 没有 .mini\\models.json 就先问一遍：脚本自己判断有没有配好，配好了立刻返回。
        // bareloop setup 是强制重问。问答就在这个窗口里，双击的人不用去配环境变量。
        int setupCode = RunSetup(node, here, workDir, setup);
        // 双击起的时候窗口会跟着进程关掉：问答没填对时先停住，让人看到那句提示
        if (setupCode != 0) { Pause(); return setupCode; }
        if (setup) return 0;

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
            // Open the browser only after the port is actually bound; a bad config
            // exits the process early and should not leave a blank page open.
            if (WaitPort(host, portNum, 10000)) OpenBrowser(webUrl);
            else if (!p.HasExited) OpenBrowser(webUrl); // Not bound yet but alive; let it start.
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
        Console.WriteLine("  bareloop setup        重填模型服务（首次启动会自动问一次）");
        Console.WriteLine("  bareloop --dir D:\\x  指定工作目录，产物和会话都生成在那里");
        Console.WriteLine("  bareloop --help       这份说明");
        Console.WriteLine();
        Console.WriteLine("  启动会先看 .mini\\models.json：没有就问服务地址、密钥、模型名，写完不再问。");
        Console.WriteLine("  也可以不用问答，设环境变量 MINI_BASE_URL / MINI_API_KEY / MINI_MODEL；本地服务密钥可留空。");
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

    // 配置问答全在 src/config.js 里：这里只管起它、等它、把退出码带回去。
    // 已经配好时脚本立刻返回 0，所以每次启动都调一遍也不需要额外的判断。
    static int RunSetup(string node, string here, string workDir, bool force)
    {
        string script = Path.Combine(here, "src", "config.js");
        if (!File.Exists(script))
            return Fail("找不到 " + script + "\n安装不完整，把仓库重新拉一遍。", false);

        ProcessStartInfo psi = new ProcessStartInfo(node, "\"" + script + "\"" + (force ? " --force" : ""));
        psi.WorkingDirectory = workDir;
        psi.UseShellExecute = false;
        try
        {
            Process p = Process.Start(psi);
            p.WaitForExit();
            return p.ExitCode;
        }
        catch (Exception e) { return Fail("配置引导起不来：" + e.Message, false); }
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

    // A double-clicked window closes immediately after an error; a command-line
    // run should stay open. The parent process distinguishes the two cases.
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
