// Líder de uma sessão POSIX privada. Só o próprio líder sinaliza o grupo,
// portanto o ID do grupo não pode ter sido reutilizado.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [dir, command] = process.argv.slice(2);
const child = spawn(command, { shell: true, stdio: "inherit" });
let done = false;
child.on("exit", (code, signal) => {
  process.exitCode = code ?? 128 + constants.signals[signal];
  done = true;
});
let peak = 0;
for (;;) {
  const ps = spawnSync("ps", ["-axo", "pgid=,pid=,rss="], { encoding: "utf8", timeout: 2000 });
  let bytes = 0;
  for (const row of (ps.stdout ?? "").trim().split("\n")) {
    const [group, pid, rss] = row.trim().split(/\s+/).map(Number);
    if (group === process.pid && pid !== process.pid && pid !== ps.pid) bytes += rss * 1024;
  }
  if (bytes > peak) {
    peak = bytes;
    writeFileSync(path.join(dir, "peak"), String(peak));
  }
  if (done && !bytes) break;
  if (existsSync(path.join(dir, "stop"))) process.kill(-process.pid, "SIGKILL");
  await sleep(250);
}
