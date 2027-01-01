using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Text;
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

    [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, byte[] data, int length);
    [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);

    public static int Run(string command, string name) {
        using (var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous)) {
            pipe.Connect(5000);
            return RunJob(command, pipe);
        }
    }

    static int RunJob(string command, NamedPipeClientStream pipe) {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        // STARTUPINFO sem opções, com cb definido para a arquitetura local.
        byte[] startup = new byte[IntPtr.Size == 8 ? 104 : 68];
        startup[0] = (byte)startup.Length;
        ProcessInfo child = new ProcessInfo();
        try {
            // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE pertence ao único handle, mantido pelo auxiliar.
            byte[] data = new byte[IntPtr.Size == 8 ? 144 : 112];
            BitConverter.GetBytes(0x2000).CopyTo(data, 16);
            if (!SetInformationJobObject(job, 9, data, data.Length)) throw new Win32Exception();
            var stop = pipe.ReadAsync(new byte[1], 0, 1);
            string shell = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            string line = "\"" + shell + "\" /d /s /c \"" + command + "\"";
            const uint CREATE_SUSPENDED = 4;
            if (!CreateProcess(shell, line, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED,
                    IntPtr.Zero, null, startup, out child)) throw new Win32Exception();
            if (!AssignProcessToJobObject(job, child.process) || ResumeThread(child.thread) == uint.MaxValue) {
                var error = new Win32Exception();
                TerminateProcess(child.process, 1);
                throw error;
            }
            int size, code;
            Stopwatch grace = null;
            bool killed = false, leftovers = false;
            for (;;) {
                // ActiveProcesses em JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, inclusive após a saída do shell.
                if (!QueryInformationJobObject(job, 1, data, 48, out size)) throw new Win32Exception();
                if (BitConverter.ToUInt32(data, 40) == 0) break;
                if (grace == null && WaitForSingleObject(child.process, 0) == 0) grace = Stopwatch.StartNew();
                // EOF ou falha do pipe: o finally fecha o único handle e encerra o Job.
                if (stop.IsCompleted && (stop.IsFaulted || stop.IsCanceled || stop.Result == 0)) return 75;
                bool cancel = grace == null && stop.IsCompleted;
                if (!killed && (cancel || (grace != null && grace.ElapsedMilliseconds >= 5000))) {
                    leftovers = !cancel;
                    if (!TerminateJobObject(job, 75)) throw new Win32Exception();
                    killed = true;
                }
                Thread.Sleep(50);
            }
            if (!GetExitCodeProcess(child.process, out code)) throw new Win32Exception();
            // Último SIZE_T de JOBOBJECT_EXTENDED_LIMIT_INFORMATION: PeakJobMemoryUsed.
            if (!QueryInformationJobObject(job, 9, data, data.Length, out size)) throw new Win32Exception();
            long peak = IntPtr.Size == 8 ? BitConverter.ToInt64(data, size - 8) : BitConverter.ToUInt32(data, size - 4);
            byte[] result = Encoding.ASCII.GetBytes(peak + " " + (leftovers ? 1 : 0) + " " + (killed && !leftovers && code == 75 ? 1 : 0));
            pipe.Write(result, 0, result.Length);
            pipe.WaitForPipeDrain();
            return code;
        } finally {
            CloseHandle(child.thread);
            CloseHandle(child.process);
            CloseHandle(job);
        }
    }
}
