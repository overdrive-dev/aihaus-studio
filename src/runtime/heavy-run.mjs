import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { testQueue } from "./gates.mjs";
import { checkHostCapacity } from "./host-limits.mjs";
import { localOwner } from "./state-file.mjs";
import { checkWorktreeCapacity } from "./watchdog.mjs";

function head(cwd) {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--verify", "HEAD"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
}

function stopTree(pid, signal) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  } else {
    try { process.kill(-pid, signal); } catch (err) {
      if (err.code !== "ESRCH") throw err;
    }
  }
}

export async function heavyRun(options) {
  const { command, cwd = process.cwd(), priority = "card-dev", waitMinutes = 30,
    now = Date.now, stderr = process.stderr, env = process.env, delay = sleep } = options;
  if (typeof command !== "string" || !command.trim()) throw new Error("Informe --command.");
  if (!Number.isFinite(waitMinutes) || waitMinutes < 0) throw new Error("--wait-minutes inválido.");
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
  let seq, child, timer, interrupted, heartbeatError;
  const queue = (operation, input) => testQueue({
    ...options, operation, input: { lane: "heavy", seq, ...input },
  });
  function interrupt(signal) {
    interrupted = signal;
    controller.abort();
    if (child?.pid) stopTree(child.pid, signal);
  }
  const onInt = () => interrupt("SIGINT");
  const onTerm = () => interrupt("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  let status = "cancelled";
  try {
    if (!env.AIHAUS_HEAVY_SLOT) {
      const sha = head(cwd);
      seq = queue("enqueue", { priority, cwd, sha, owner: { ...localOwner, child_pid: null } }).job.seq;
      timer = setInterval(() => {
        try { queue("heartbeat"); } catch (err) { heartbeatError = err; }
      }, 60_000);
      for (;;) {
        if (heartbeatError) throw heartbeatError;
        const result = await checkHostCapacity({ ...options, worktreePath, seq, deadline, delay: pause });
        if (result.job) {
          if (sha !== head(cwd)) return refuse("superseded_sha");
          break;
        }
        if (result.reason === "hold" || result.reason === "superseded_sha" || result.reason === "owner_dead" ||
            result.reason.startsWith("disk_")) return refuse(result.reason, result);
        if (result.reason === "timeout" || now() >= deadline) {
          return refuse("timeout", { last_reason: result.reason, id: result.id });
        }
        await pause(Math.min(5000, deadline - now()));
      }
    }
    status = "failed";
    child = spawn(command, {
      cwd, shell: true, stdio: "inherit", detached: process.platform !== "win32",
      env: { ...env, AIHAUS_HEAVY_SLOT: env.AIHAUS_HEAVY_SLOT || String(seq) },
    });
    if (seq && child.pid) {
      try { queue("heartbeat", { child_pid: child.pid }); } catch (err) { heartbeatError = err; }
    }
    const [code, signal] = await once(child, "exit");
    status = code === 0 ? "completed" : "failed";
    if (heartbeatError) stderr.write(JSON.stringify({ error: heartbeatError.message }) + "\n");
    return interrupted ? 128 + constants.signals[interrupted] : code ?? 128 + constants.signals[signal];
  } catch (err) {
    if (interrupted) return 128 + constants.signals[interrupted];
    throw err;
  } finally {
    clearInterval(timer);
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    if (seq) queue(status === "cancelled" ? "cancel" : "complete", { status });
  }
}
