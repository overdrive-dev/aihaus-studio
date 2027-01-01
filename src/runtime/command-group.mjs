// Líder de sessão privada. Só ele sinaliza o grupo, enquanto seu PID ainda está em uso.
import { spawn, spawnSync } from "node:child_process";
import { constants } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

const child = spawn(process.argv[2], { shell: true, stdio: "inherit" });
let code, deadline = Infinity, peak = 0, abort = false, psWorked = false;
child.on("exit", (status, signal) => {
  code = status ?? 128 + constants.signals[signal];
  deadline = Math.min(deadline, Date.now() + 5000);
});
const signalGroup = (signal) => process.kill(-process.pid, signal);
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
process.on("disconnect", () => signalGroup("SIGKILL"));
process.on("message", (signal) => {
  if (signal === "abort") {
    if (code !== undefined) return;
    abort = true;
    finish(true);
  } else if (signal === "SIGINT" || signal === "SIGTERM") {
    deadline = Math.min(deadline, Date.now() + 5000);
    signalGroup(signal);
  }
});

function finish(kill, leftovers = kill && !abort) {
  const end = () => {
    if (kill) signalGroup("SIGKILL");
    process.exit(code);
  };
  if (process.connected) process.send({ code, peak_bytes: peak || null, leftovers, aborted: abort }, end);
  else end();
}

while (!abort) {
  const ps = spawnSync("ps", ["-axo", "pgid=,pid=,rss="], { encoding: "utf8", timeout: 2000 });
  let bytes = 0;
  for (const row of (ps.stdout ?? "").trim().split("\n")) {
    const [group, pid, rss] = row.trim().split(/\s+/).map(Number);
    if (group === process.pid && pid !== process.pid && pid !== ps.pid) bytes += rss * 1024;
  }
  peak = Math.max(peak, bytes);
  if (ps.status === 0) psWorked = true;
  if (code !== undefined && (ps.status === 0 ? !bytes : !psWorked || ps.error?.code === "ENOENT")) {
    // Sem ps, encerre o grupo por segurança, sem anunciar sobras não observadas.
    finish(ps.status !== 0, false);
    break;
  }
  if (Date.now() >= deadline) { finish(true); break; }
  await sleep(Math.min(250, deadline - Date.now()));
}
