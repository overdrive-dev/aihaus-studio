using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

// O shell só começa depois de entrar no Job Object privado. Nenhuma busca por PID.
public static class CommandJob {
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr process, thread;
        public uint pid, tid;
    }
    [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool CreateProcess(string app, string command, IntPtr pa, IntPtr ta, bool inherit,
        uint flags, IntPtr env, string cwd, byte[] startup, out ProcessInfo info);
    [DllImport("kernel32", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,
        int type, [Out] byte[] data, int length, out int returned);
    [DllImport("kernel32", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);

    public static int Run(string command, string dir) {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        // STARTUPINFO sem opções, com cb definido para a arquitetura local.
        byte[] startup = new byte[IntPtr.Size == 8 ? 104 : 68];
        startup[0] = (byte)startup.Length;
        ProcessInfo child = new ProcessInfo();
        try {
            string shell = Environment.GetEnvironmentVariable("ComSpec");
            string line = "\"" + shell + "\" /d /s /c \"" + command + "\"";
            const uint CREATE_SUSPENDED = 4;
            if (!CreateProcess(shell, line, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED,
                    IntPtr.Zero, null, startup, out child)) throw new Win32Exception();
            if (!AssignProcessToJobObject(job, child.process) || ResumeThread(child.thread) == uint.MaxValue) {
                var error = new Win32Exception();
                TerminateProcess(child.process, 1);
                throw error;
            }
            byte[] data = new byte[256];
            int size, code;
            bool aborted = false;
            for (;;) {
                // ActiveProcesses em JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, inclusive após a saída do shell.
                if (!QueryInformationJobObject(job, 1, data, 48, out size)) throw new Win32Exception();
                if (BitConverter.ToUInt32(data, 40) == 0) break;
                if (!aborted && File.Exists(Path.Combine(dir, "stop"))) {
                    if (!TerminateJobObject(job, 75)) throw new Win32Exception();
                    aborted = true;
                }
                Thread.Sleep(50);
            }
            if (!GetExitCodeProcess(child.process, out code)) throw new Win32Exception();
            // Último SIZE_T de JOBOBJECT_EXTENDED_LIMIT_INFORMATION: PeakJobMemoryUsed.
            if (!QueryInformationJobObject(job, 9, data, IntPtr.Size == 8 ? 144 : 112, out size)) throw new Win32Exception();
            long peak = IntPtr.Size == 8 ? BitConverter.ToInt64(data, size - 8) : BitConverter.ToUInt32(data, size - 4);
            File.WriteAllText(Path.Combine(dir, "peak"), peak.ToString());
            return code;
        } finally {
            CloseHandle(child.thread);
            CloseHandle(child.process);
            CloseHandle(job);
        }
    }
}
