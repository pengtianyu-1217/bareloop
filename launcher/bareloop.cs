// bareloop 启动器：把「装在哪、用哪个 node、起哪条命令」收进一个 exe。
// 只做转发，不碰模型配置——真正的逻辑都在 mini/ 里，改内核不用重新编译它。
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

        // 数据目录跟着生效目录走：双击时就是安装目录，命令行里就是你所在的目录
        string workDir = Directory.GetCurrentDirectory();
        if (dir != null)
        {
            workDir = Path.GetFullPath(dir);
            if (!Directory.Exists(workDir)) return Fail("目录不存在：" + workDir, false);
        }

        string node = FindNode();
        if (node == null)
            return Fail("没找到 node。装一个 LTS：winget install OpenJS.NodeJS.LTS\n装完重开一个窗口再试。", false);

        ProcessStartInfo psi = new ProcessStartInfo(node, "\"" + entry + "\"");
        psi.WorkingDirectory = workDir;
        psi.UseShellExecute = false;

        Process p;
        try { p = Process.Start(psi); }
        catch (Exception e) { return Fail("起不来：" + e.Message, false); }

        if (web)
        {
            string port = Environment.GetEnvironmentVariable("MINI_PORT");
            if (port == null || port.Trim().Length == 0) port = "8787";
            string host = Environment.GetEnvironmentVariable("MINI_HOST");
            if (host == null || host.Trim().Length == 0 || host == "0.0.0.0" || host == "::") host = "127.0.0.1";
            System.Threading.Thread.Sleep(1500);
            try
            {
                ProcessStartInfo open = new ProcessStartInfo("http://" + host + ":" + port + "/");
                open.UseShellExecute = true;
                Process.Start(open);
            }
            catch { }
        }

        p.WaitForExit();
        return p.ExitCode;
    }

    static void Help()
    {
        Console.WriteLine();
        Console.WriteLine("  bareloop              终端里跑");
        Console.WriteLine("  bareloop web          网页界面，起来后自动开浏览器");
        Console.WriteLine("  bareloop --dir D:\\x  指定工作目录，产物和会话都生成在那里");
        Console.WriteLine("  bareloop --help       这份说明");
        Console.WriteLine();
        Console.WriteLine("  模型配置：环境变量 MINI_BASE_URL / MINI_API_KEY / MINI_MODEL，");
        Console.WriteLine("  或 bareloop web 之后在设置面板里填。");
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
