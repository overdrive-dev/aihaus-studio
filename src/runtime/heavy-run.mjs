import { fork, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { constants } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { preferenceMs, testQueue } from "./gates.mjs";
import { checkHostCapacity, hostLimits, sampleHost } from "./host-limits.mjs";
import { manageHold } from "./holds.mjs";
import { localOwner } from "./state-file.mjs";
import { checkWorktreeCapacity } from "./watchdog.mjs";

function head(cwd) {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--verify", "HEAD"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
}

async function startTree(command, cwd, env) {
  const options = { cwd, stdio: "inherit", env };
  if (process.platform !== "win32") {
    const child = fork(new URL("./command-group.mjs", import.meta.url), [command],
      { ...options, execArgv: [], detached: true });
    let report;
    child.on("message", (message) => { report = message; });
    return { child, stop: (signal) => child.connected && child.send(signal, () => {}), result: () => report };
  }

  // Canal privado fora da pasta temporária. Os fluxos do comando continuam herdados.
  const name = "aihaus-" + randomUUID();
  let socket, pending = false, report = "";
  const stop = () => {
    pending = true;
    socket?.write("!");
  };
  const server = createServer((connection) => {
    if (socket) return connection.destroy();
    socket = connection;
    server.close();
    socket.on("error", () => {}); // A morte do auxiliar é tratada na saída.
    socket.on("data", (data) => { report += data; });
    if (pending) stop();
  });
  server.listen("\\\\.\\pipe\\" + name);
  await once(server, "listening");
  const source = fileURLToPath(new URL("./CommandJob.cs", import.meta.url));
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:AIHAUS_JOB_SOURCE))",
    "$cmd=$env:AIHAUS_JOB_COMMAND", "$pipe=$env:AIHAUS_JOB_PIPE",
    "Remove-Item Env:AIHAUS_JOB_SOURCE,Env:AIHAUS_JOB_COMMAND,Env:AIHAUS_JOB_PIPE",
    "exit [CommandJob]::Run($cmd, $pipe)",
  ].join("; ");
  const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const close = () => {
    if (server.listening) server.close();
    socket?.destroy();
  };
  let child;
  try {
    child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      ...options, windowsHide: true,
      env: { ...env, AIHAUS_JOB_COMMAND: command, AIHAUS_JOB_SOURCE: source, AIHAUS_JOB_PIPE: name },
    });
  } catch (err) {
    close();
    throw err;
  }
  child.once("error", close);
  child.once("exit", close);
  return { child, stop, result: () => {
    if (!/^\d+ [01] [01]$/.test(report)) return;
    const [peak_bytes, leftovers, aborted] = report.split(" ").map(Number);
    return { code: child.exitCode, peak_bytes, leftovers, aborted };
  } };
}

export async function heavyRun(options) {
  const { command, cwd = process.cwd(), priority = "card-dev", waitMinutes = 120,
    memoryMb, container = false, limits = hostLimits(), sample = sampleHost,
    now = Date.now, stderr = process.stderr, env = process.env, delay = sleep } = options;
  if (typeof command !== "string" || !command.trim()) throw new Error("Informe --command.");
  if (!Number.isFinite(waitMinutes) || waitMinutes < 0) throw new Error("--wait-minutes inválido.");
  if (memoryMb !== undefined && !(Number.isSafeInteger(memoryMb) && memoryMb > 0)) throw new Error("--memory-mb inválido.");
  const inferred = !container && /\b(?:docker|podman)\b/i.test(command);
  if (inferred) stderr.write(JSON.stringify({ warning: "container_inferred" }) + "\n");
  if (waitMinutes <= limits.worker_wait_minutes + preferenceMs / 60_000) {
    stderr.write(JSON.stringify({ warning: "worker_preference_unreachable", wait_minutes: waitMinutes,
      worker_wait_minutes: limits.worker_wait_minutes }) + "\n");
  }
  const small = !container && !inferred && memoryMb <= limits.small_max_mb;
  const refuse = (reason, extra = {}) => {
    stderr.write(JSON.stringify({ ...extra, ok: false, status: "hold", reason }) + "\n");
    return 75;
  };
  const worktreePath = cwd;
  const disk = checkWorktreeCapacity({ ...options, worktreePath });
  if (!disk.ok) return refuse(disk.reason, disk);
  const deadline = now() + waitMinutes * 60_000;
  const controller = new AbortController();
  const pause = (ms) => delay(ms, undefined, { signal: controller.signal });
  let seq, tree, timer, monitor, interrupted, heartbeatError, cancelReason;
  let abortRequested = false;
  const queue = (operation, input) => testQueue({
    ...options, operation, input: { lane: "heavy", seq, ...input },
  });
  function interrupt(signal) {
    interrupted = signal;
    controller.abort();
    tree?.stop(signal);
  }
  const onInt = () => interrupt("SIGINT");
  const onTerm = () => interrupt("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  if (process.platform !== "win32") process.on("SIGHUP", onTerm);
  let status = "cancelled";
  try {
    const sha = head(cwd);
    const project = options.config?.project_id || spawnSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8" }).stdout?.trim() || cwd;
    let last;
    for (;;) {
      let result;
      try {
        if (!seq) {
          const entry = queue("enqueue", {
            priority, cwd, sha, small, memory_mb: memoryMb, project, deadline, slot: env.AIHAUS_HEAVY_SLOT, owner: { ...localOwner, child_pid: null },
          });
          if (entry.nested) break;
          seq = entry.job.seq;
          timer = setInterval(() => {
            try { queue("heartbeat"); } catch (err) { heartbeatError = err; }
          }, 60_000);
        }
        if (heartbeatError && heartbeatError.code !== "LOCK_BUSY") throw heartbeatError;
        result = await checkHostCapacity({ ...options, limits, worktreePath, seq, deadline, delay: pause });
      } catch (err) {
        if (err.code !== "LOCK_BUSY") throw err;
        result = { reason: "lock_busy" };
      }
      if (result.job) {
        if (sha !== head(cwd)) {
          cancelReason = "superseded_sha";
          return refuse(cancelReason);
        }
        break;
      }
      if (result.reason === "hold" || result.reason === "superseded_sha" || result.reason === "owner_dead" ||
          result.reason.startsWith("disk_")) return refuse(result.reason, result);
      if (result.reason !== "timeout") last = result;
      if (result.reason === "timeout" || now() >= deadline) {
        const cause = result.last_reason && result.last_reason !== "measurement" ? result : last ?? result;
        const reason = cause.last_reason ?? cause.reason;
        return refuse("timeout", { last_reason: reason === "not_next" ? "test_ahead" : reason,
          metric: cause.metric, id: cause.id });
      }
      await pause(Math.min(5000, deadline - now()));
    }
    status = "failed";
    tree = await startTree(command, cwd, { ...env, AIHAUS_HEAVY_SLOT: String(seq ?? env.AIHAUS_HEAVY_SLOT) });
    const { child } = tree;
    if (interrupted) tree.stop(interrupted);
    if (small) {
      monitor = setInterval(() => {
        if (sample(options).ram > limits.abort_ram_percent) {
          tree.stop("abort");
          abortRequested = true;
          clearInterval(monitor);
        }
      }, 250);
    }
    if (seq && child.pid) {
      try { queue("heartbeat", { child_pid: child.pid }); } catch (err) { heartbeatError = err; }
    }
    await once(child, "close");
    clearInterval(monitor);
    const result = await tree.result();
    const { code, peak_bytes = null, leftovers } = result ?? {};
    const aborted = abortRequested && result?.aborted;
    const warning = small && peak_bytes > memoryMb * 1024 ** 2 ? "memory_exceeded" : undefined;
    const reason = aborted ? "small_ram_abort" : !result ? "helper_failed" : leftovers ? "descendants_terminated" : undefined;
    stderr.write(JSON.stringify({ status: aborted ? "aborted" : code === 0 ? "completed" : "failed",
      reason, peak_bytes, warning }) + "\n");
    if (aborted) {
      try { manageHold({ ...options, limits, operation: "set", reason: "capacity_high", metric: "ram" }); }
      catch (err) { stderr.write(JSON.stringify({ error: err.message }) + "\n"); }
      return 75;
    }
    status = code === 0 ? "completed" : "failed";
    if (heartbeatError) stderr.write(JSON.stringify({ error: heartbeatError.message }) + "\n");
    return interrupted ? 128 + constants.signals[interrupted] : code ?? 75;
  } catch (err) {
    if (interrupted) return 128 + constants.signals[interrupted];
    if (status === "failed" && !tree?.child.pid) return refuse("helper_failed");
    throw err;
  } finally {
    clearInterval(timer);
    clearInterval(monitor);
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    if (process.platform !== "win32") process.off("SIGHUP", onTerm);
    // Uma falha na baixa não substitui o resultado do comando.
    for (let attempt = 1; seq && attempt <= 2; attempt++) {
      try {
        queue(status === "cancelled" ? "cancel" : "complete", { status, reason: cancelReason });
        break;
      } catch (err) {
        stderr.write(JSON.stringify({ error: err.message, seq, attempt }) + "\n");
      }
    }
  }
}
