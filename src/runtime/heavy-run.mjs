import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { testQueue } from "./gates.mjs";
import { checkHostCapacity, hostLimits, sampleHost } from "./host-limits.mjs";
import { manageHold } from "./holds.mjs";
import { localOwner } from "./state-file.mjs";
import { checkWorktreeCapacity } from "./watchdog.mjs";

function head(cwd) {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--verify", "HEAD"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
}

function startTree(command, cwd, env, dir) {
  const options = { cwd, stdio: "inherit", env };
  if (process.platform !== "win32") {
    const helper = fileURLToPath(new URL("./command-group.mjs", import.meta.url));
    return spawn(process.execPath, [helper, dir, command], { ...options, detached: true });
  }
  const source = fileURLToPath(new URL("./CommandJob.cs", import.meta.url));
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:AIHAUS_JOB_SOURCE))",
    "$cmd=$env:AIHAUS_JOB_COMMAND", "$dir=$env:AIHAUS_JOB_DIR",
    "Remove-Item Env:AIHAUS_JOB_SOURCE,Env:AIHAUS_JOB_COMMAND,Env:AIHAUS_JOB_DIR",
    "exit [CommandJob]::Run($cmd, $dir)",
  ].join("; ");
  return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    ...options, windowsHide: true,
    env: { ...env, AIHAUS_JOB_COMMAND: command, AIHAUS_JOB_SOURCE: source, AIHAUS_JOB_DIR: dir },
  });
}

export async function heavyRun(options) {
  const { command, cwd = process.cwd(), priority = "card-dev", waitMinutes = 30,
    memoryMb, container = false, limits = hostLimits(), sample = sampleHost,
    now = Date.now, stderr = process.stderr, env = process.env, delay = sleep } = options;
  if (typeof command !== "string" || !command.trim()) throw new Error("Informe --command.");
  if (!Number.isFinite(waitMinutes) || waitMinutes < 0) throw new Error("--wait-minutes inválido.");
  if (memoryMb !== undefined && !(Number.isSafeInteger(memoryMb) && memoryMb > 0)) throw new Error("--memory-mb inválido.");
  const small = !container && memoryMb <= limits.small_max_mb;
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
  let seq, child, dir, timer, monitor, interrupted, heartbeatError;
  let aborted = false;
  const queue = (operation, input) => testQueue({
    ...options, operation, input: { lane: "heavy", seq, ...input },
  });
  function interrupt(signal) {
    interrupted = signal;
    controller.abort();
    if (child?.pid) writeFileSync(path.join(dir, "stop"), "");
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
            priority, cwd, sha, small, project, slot: env.AIHAUS_HEAVY_SLOT, owner: { ...localOwner, child_pid: null },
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
        if (sha !== head(cwd)) return refuse("superseded_sha");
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
    dir = mkdtempSync(path.join(tmpdir(), "command-"));
    child = startTree(command, cwd, { ...env, AIHAUS_HEAVY_SLOT: String(seq ?? env.AIHAUS_HEAVY_SLOT) }, dir);
    if (small) {
      monitor = setInterval(() => {
        if (sample(options).ram > limits.abort_ram_percent) {
          writeFileSync(path.join(dir, "stop"), "");
          aborted = true;
          clearInterval(monitor);
        }
      }, 250);
    }
    if (seq && child.pid) {
      try { queue("heartbeat", { child_pid: child.pid }); } catch (err) { heartbeatError = err; }
    }
    const [code, signal] = await once(child, "exit");
    clearInterval(monitor);
    let peak_bytes = null;
    try { peak_bytes = Number(readFileSync(path.join(dir, "peak"), "utf8")); } catch { /* sem amostra */ }
    const warning = small && peak_bytes > memoryMb * 1024 ** 2 ? "memory_exceeded" : undefined;
    stderr.write(JSON.stringify({ status: aborted ? "aborted" : code === 0 ? "completed" : "failed",
      reason: aborted ? "small_ram_abort" : undefined, peak_bytes, warning }) + "\n");
    if (aborted) {
      try { manageHold({ ...options, limits, operation: "set", reason: "capacity_high", metric: "ram" }); }
      catch (err) { stderr.write(JSON.stringify({ error: err.message }) + "\n"); }
      return 75;
    }
    status = code === 0 ? "completed" : "failed";
    if (heartbeatError) stderr.write(JSON.stringify({ error: heartbeatError.message }) + "\n");
    return interrupted ? 128 + constants.signals[interrupted] : code ?? 128 + constants.signals[signal];
  } catch (err) {
    if (interrupted) return 128 + constants.signals[interrupted];
    throw err;
  } finally {
    clearInterval(timer);
    clearInterval(monitor);
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
      catch (err) { stderr.write(JSON.stringify({ error: err.message }) + "\n"); }
    }
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    if (process.platform !== "win32") process.off("SIGHUP", onTerm);
    // Uma falha na baixa não substitui o resultado do comando.
    for (let attempt = 1; seq && attempt <= 2; attempt++) {
      try {
        queue(status === "cancelled" ? "cancel" : "complete", { status });
        break;
      } catch (err) {
        stderr.write(JSON.stringify({ error: err.message, seq, attempt }) + "\n");
      }
    }
  }
}
