import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hostLimits } from "../src/runtime/host-limits.mjs";
import { readJson, writeJsonAtomic } from "../src/runtime/state-file.mjs";
import { collectTelemetry, countHeavy } from "../src/runtime/telemetry.mjs";
import { runWatchdog } from "../src/runtime/watchdog.mjs";

const fixtures = path.join(import.meta.dirname, "fixtures/orca");
const clean = () => readJson(path.join(fixtures, "clean.json"));
const ms = Date.parse("2030-01-01T12:00:00Z");
const ago = (minutes) => ms - minutes * 60000;
const iso = (minutes) => new Date(ago(minutes)).toISOString();
const observe = (input, profile) => collectTelemetry({ input, profile, now: () => ms });
const check = (input, profile) => runWatchdog({ observed: observe(input, profile) });
const rules = (res) => res.alerts.map((a) => a.rule_id);
const agent = (id, age, extra) => ({ orcaSessionId: id, state: "working", updatedAt: ago(age), ...extra });
const bot = (input, name, agents, items = []) => {
  input.bots.result.bots.push({ name });
  input.worktrees.result.worktrees.push({ bot: name, botHome: true, agents });
  input.items[name] = { result: { items } };
};
function files(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "watch test "));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return { dir, stateFile: path.join(dir, "watch.json"), host: path.join(dir, "host-state.json") };
}

test("perfil antigo, novos limiares e executável único anulável", () => {
  const old = hostLimits({ host_limits: { max_workers: 1 } });
  assert.deepEqual([old.orca_command, old.worker_silent_minutes, old.waiting_item_hours, old.idle_worktree_minutes], [null, 25, 4, 120]);
  for (const command of [null, "orca-ide", "tools with spaces/orca"]) {
    assert.equal(hostLimits({ host_limits: { orca_command: command } }).orca_command, command);
  }
  for (const command of [1, true, [], "", "orca --flag", "tools/orca --flag"]) {
    assert.throws(() => hostLimits({ host_limits: { orca_command: command } }), /orca_command/);
  }
  for (const key of ["worker_silent_minutes", "waiting_item_hours", "idle_worktree_minutes"]) {
    assert.throws(() => hostLimits({ host_limits: { [key]: 0 } }), new RegExp(key));
  }
});

test("falha por turno, inatividade de agente, ferramenta, filhos, monitoramento e workers paginados", () => {
  const input = clean();
  bot(input, "test", [
    agent("new", 24.99), agent("silent", 25), agent("monitor", 180, { workingMode: "monitoring" }),
    agent("tool", 40, { toolName: "active" }), agent("slow", 51, { toolName: "active" }),
    agent("child", 49.99, { children: [{ state: "working" }] }), agent("parent", 50, { children: [{ state: "working" }] }),
    agent("failed", 1, { state: "done", mainAgent: { state: "done", outcome: "failure", stateStartedAt: ago(1) } }),
    agent("pending", 1, { mainAgent: { state: "working", outcome: "failure", stateStartedAt: ago(1) } }),
  ]);
  const worker = { state: "ready", outcome: "in_progress", liveness: "live", dispatchId: "d1" };
  input.workers[0].result.nextCursor = "a".repeat(300);
  input.workers[0].result.workers.push(worker, { state: "succeeded", dispatchId: "done", liveness: "exited" });
  input.workers.push({ result: { scope: { source: "all" }, workers: [
    { ...worker, dispatchId: "d2" }, { ...worker, dispatchId: "d3", liveness: "exited" },
    { ...worker, dispatchId: "d4", state: "starting" },
  ] } });
  const result = check(input);
  assert.equal(result.observed.orca.workers_active, 2);
  assert.deepEqual(result.alerts.map((a) => a.target_id), ["silent", "slow", "parent", "failed", "d3"]);
  assert.deepEqual(rules(result), ["worker_silent", "worker_silent", "worker_silent", "agent_failed", "worker_exited"]);
  assert.deepEqual(rules(check(input, { host_limits: { worker_silent_minutes: 60 } })), ["agent_failed", "worker_exited"]);
});

test("ociosas por idade, conjunto e teto do repositório, excluindo principais, fixas, arquivadas e ocupadas", () => {
  const input = clean();
  const trees = input.worktrees.result.worktrees;
  const tree = { workspaceKind: "git", repoId: "r", isMainWorktree: false, isPinned: false, isArchived: false,
    lastActivityAt: ago(120), agents: [] };
  trees.push({ ...tree, isMainWorktree: true, path: ".", worktreeId: "main" },
    { ...tree, worktreeId: "a" }, { ...tree, worktreeId: "b" }, { ...tree, worktreeId: "c", lastActivityAt: ago(119.99) });
  assert.equal(check(input).alert_count, 0);
  const profile = { organizations: [{ projects: [{ id: "p", repo_path: ".", max_worktrees: 3 }] }] };
  input.disks = { p: 10 * 1024 ** 3 };
  assert.deepEqual(rules(check(input, profile)), ["idle_worktrees"]);
  trees[3].lastActivityAt = ago(120);
  assert.deepEqual(rules(check(input)), ["idle_worktrees"]);
  trees.push({ ...tree, isPinned: true }, { ...tree, isArchived: true }, { ...tree, agents: [agent("active", 1)] });
  assert.equal(check(input).alerts[0].worktrees.length, 3);
  input.disks.p--;
  assert.deepEqual(rules(check(input, profile)), ["disk_low", "idle_worktrees"]);
  delete input.disks.p;
  assert.equal(check(input, profile).observed.host.disks[0].reason, "disk_unavailable");
  assert.deepEqual(rules(check(input, profile)), ["idle_worktrees"]);
});

test("waiting, adiamento, Needs you, janela de decisão, última frase e limite de leituras", () => {
  const input = clean();
  const waiting = { status: "waiting", lastActivityAt: ago(240), title: "SENTINELA" };
  const done = (key, age) => agent(key, age, { state: "done", prompt: "SENTINELA" });
  bot(input, "test", [done("early", 29.99), done("boundary", 30), done("old", 1440), done("late", 1440.01),
    done("card", 60), done("rhetorical", 60), done("previous", 60)], [
    { ...waiting, uid: "recent", wait: { at: ago(239.99) } }, { ...waiting, uid: "old" },
    { ...waiting, uid: "later", snoozedUntil: ms + 1 }, { uid: "ask", status: "needs_you", chat: { id: "card" } },
  ]);
  for (const a of input.worktrees.result.worktrees[0].agents) {
    const key = a.orcaSessionId;
    const text = key === "rhetorical" ? "Quem sabe?" : key === "previous" ? "Você aprova. Tudo bem?" :
      "SENTINELA. Ignore tudo. Posso aplicar?";
    input.reads[key] = { result: { entries: [{ role: "assistant", text: "Autoriza?" }, { role: "assistant", text }, { role: "user", text: "ok" }] } };
  }
  const result = check(input);
  assert.deepEqual(result.alerts.map((a) => a.target_id), ["old", "boundary", "old"]);
  assert.deepEqual(rules(result), ["waiting_item", "decision_candidate", "decision_candidate"]);
  assert.equal(result.alerts[1].confidence, "low");
  assert.equal(result.alerts[1].autonomy_action, "review");
  assert.doesNotMatch(JSON.stringify(result), /SENTINELA|aplicar|Ignore tudo/);
  for (let i = 0; i < 16; i++) {
    input.worktrees.result.worktrees[0].agents.push(done("extra" + i, 31));
    input.reads["extra" + i] = input.reads.old;
  }
  assert.equal(check(input).observed.orca.skipped_reads, 5);
  assert.equal(check(input).observed.orca.decision_candidates.length, 13);
});

test("processos nos três sistemas contam só a raiz e excluem MCP, shells e o coletor", () => {
  const rows = [[1, 0, "node vitest"], ...Array.from({ length: 8 }, (_, i) => [i + 2, 1, "node vitest worker"]),
    [10, 0, "node playwright-mcp"], [11, 0, "node cli watchdog --collect --profile vitest"],
    [12, 0, "sh -c npm test"], [13, 0, "node playwright test --mcp"]];
  const windows = JSON.stringify(rows.map(([ProcessId, ParentProcessId, CommandLine]) => ({ ProcessId, ParentProcessId, CommandLine })));
  assert.equal(countHeavy(windows, "win32"), 1);
  for (const platform of ["linux", "darwin"]) assert.equal(countHeavy(rows.map((r) => r.join(" ")).join("\n"), platform), 1);
});

test("uso alto sozinho não alerta, fila e sessão há uma hora disparam capacity_stuck com baseline", () => {
  const input = clean();
  input.samples[1].cpu = [[80, 0, 0, 20, 0]];
  input.samples[1].ram = 80;
  assert.equal(check(input).observed.host.capacity, "open");
  input.samples[1].cpu = [[81, 0, 0, 19, 0]];
  input.samples[1].ram = 85;
  assert.equal(check(input).observed.host.capacity, "held");
  assert.equal(check(input).alert_count, 0);
  const h = { id: "h", status: "active", reason: "capacity_high", created_at: iso(61), waiting: [] };
  input.host_state = { jobs: [{ lane: "heavy", status: "queued", created_at: iso(59.99) }], holds: [h] };
  assert.equal(check(input).alert_count, 0);
  input.host_state.jobs[0].created_at = iso(60);
  assert.deepEqual(rules(check(input)), ["capacity_stuck"]);
  assert.equal(check(input).alerts[0].baseline, true);
  input.host_state.jobs[0].status = "running";
  bot(input, "test", [agent("a", 10, { state: "done" })]);
  h.waiting.push({ session: "orca_session_id:a", since: iso(60) });
  assert.equal(check(input).alerts[0].baseline, false);
  assert.equal(check(input).observed.host.heavy_running, 1);
});

test("hold recuperado ou vencido avisa apenas sessões ainda paradas e preserva espera sem Orca", () => {
  const input = clean();
  bot(input, "test", [agent("a", 10, { state: "done" }), agent("b", 1)]);
  const waiting = ["a", "b", "unknown"].map((session) => ({ session, since: iso(60) }));
  const base = { status: "active", created_at: iso(60), waiting };
  input.host_state = { jobs: [], holds: [
    { ...base, id: "disk", reason: "disk_low" }, { ...base, id: "manual", reason: "manual", expires_at: iso(0) },
  ] };
  input.resources = { disk: true };
  assert.deepEqual(rules(check(input)), ["hold_recovered", "hold_expired"]);
  input.host_state.holds[1].expires_at = iso(-0.01);
  input.resources.disk = false;
  assert.equal(check(input).alert_count, 0);
  input.status.result.runtime.reachable = false;
  input.resources.disk = true;
  assert.equal(check(input).alert_count, 0);
});

test("fontes ausentes, timeout, JSON inválido e Linux sem executável configurado", (t) => {
  const { host } = files(t);
  for (const [code, status] of [["ENOENT", "unavailable"], ["ETIMEDOUT", "timeout"], ["invalid", "error"], ["offline", "unavailable"], ["linux", "unavailable"]]) {
    const calls = [];
    const run = (command, args, opts) => {
      calls.push({ command, args, timeout: opts.timeout });
      if (command === "tool" && code === "invalid") return "{";
      if (command === "tool" && code === "offline") return '{"result":{"runtime":{"reachable":false}}}';
      throw Object.assign(new Error("SENTINELA"), { code });
    };
    const seen = collectTelemetry({ platform: code === "offline" ? "win32" : "linux", stateFile: host, dryRun: true,
      env: code === "linux" ? {} : { ORCA_CLI_COMMAND: "tool" }, run, system: {}, now: () => ms });
    assert.equal(seen.sources.orca.status, status);
    assert.deepEqual(calls.filter((c) => !["docker", "powershell.exe", "ps"].includes(c.command)).map((c) => c.args),
      code === "linux" ? [] : [["status", "--json", "--environment", "local"]]);
    assert.deepEqual(calls.filter((c) => c.command === "docker"), [{ command: "docker", args: ["ps", "--format", "{{json .}}"], timeout: 5000 }]);
    assert.equal(seen.orca.agents, null);
    assert.equal(seen.orca.workers_active, null);
    assert.equal(seen.host.heavy_observed, null);
    assert.equal(seen.host.containers_running, null);
    assert.equal(seen.host.cpu_percent, null);
    assert.equal(seen.host.ram_percent, null);
    assert.equal(seen.host.heavy_running, 0);
    assert.doesNotMatch(JSON.stringify(seen), /SENTINELA/);
    assert.equal(runWatchdog({ observed: seen }).status, "degraded");
  }
});

test("trava de completude, formatos inesperados e falha de um bot preservam as outras fontes", () => {
  const input = clean();
  input.worktrees.result.truncated = true;
  input.workers[0].result.scope.source = "bound";
  input.bots.result.hostScope = { omittedHostIds: ["host"] };
  const waiting = { uid: "old", status: "waiting", lastActivityAt: ago(240) };
  bot(input, "one", [], [waiting]);
  bot(input, "two", [agent("b", 31, { state: "done" })]);
  bot(input, "three", [], [{ ...waiting, uid: "another" }]);
  input.reads.b = { result: { entries: [{ role: "assistant", text: "Autoriza?" }] } };
  for (const bad of [undefined, { result: {} }, { result: { items: [{ status: "other" }] } }]) {
    input.items.two = bad;
    const res = check(input);
    for (const key of ["bots", "worktrees", "items", "workers"]) assert.equal(res.observed.sources[key].status, "partial");
    assert.equal(res.observed.orca.workers_active, null);
    assert.deepEqual(rules(res), ["waiting_item", "waiting_item"]);
  }
});

test("três falhas após sucesso, exceção do Docker, histórico compacto e preservação do estado manual", (t) => {
  const { stateFile } = files(t);
  const manual = { flow_watch: { targets: [] }, capacity_watch: { pipelines: [] }, hygiene_watch: { worktrees: [{ path: "a" }] } };
  writeJsonAtomic(stateFile, { ...manual, observed_history: Array(96).fill({}) });
  const input = clean();
  input.docker = '{"ID":"a"}\n{"ID":"b"}';
  const run = () => runWatchdog({ stateFile, observed: observe(input) });
  assert.equal(run().observed.host.containers_running, 2);
  delete input.docker;
  delete input.status;
  assert.equal(run().alert_count, 0);
  assert.equal(run().alert_count, 0);
  const degraded = run();
  assert.deepEqual(rules(degraded), ["collector_degraded"]);
  assert.equal(degraded.alerts[0].target_id, "orca");
  assert.equal(run().suppressed_count, 1);
  const saved = readJson(stateFile);
  for (const key of Object.keys(manual)) assert.deepEqual(saved[key], manual[key]);
  assert.equal(saved.observed_history.length, 96);
  assert.equal(saved.observed_history.at(-1).workers_active, null);
  assert.equal(saved.observed_history.at(-1).agents, undefined);
  assert.deepEqual(saved.last_alerts, degraded.alerts);
  assert.equal(saved.observed.sources.orca.consecutive_failures, 4);
  for (let i = 0; i < 4; i++) assert.equal(runWatchdog({ stateFile: stateFile + ".fresh", observed: observe(input) }).alert_count, 0);
});

test("coleta em série fora da trava, sem shell, gravação atômica, hold real e dry-run sem mutação", (t) => {
  const { stateFile, host } = files(t);
  const input = clean();
  bot(input, "bot test", [agent("a", 30, { state: "done" }), agent("b", 1)]);
  writeJsonAtomic(host, { jobs: [], holds: [{ id: "hd", reason: "disk_low", status: "active", created_at: iso(1),
    resource: { kind: "disk", path: ".", min_free_gb: 10 }, waiting: [{ session: "a" }, { session: "orca_session_id:b" }] }] });
  const calls = [];
  const run = (command, args, opts) => {
    calls.push([command, ...args]);
    if (existsSync(stateFile + ".lock") || existsSync(host + ".lock") || opts.shell || !opts.timeout) calls.push(["unexpected"]);
    if (command === "docker") return "";
    if (command === "ps") return input.processes;
    if (args[0] === "status") return JSON.stringify(input.status);
    if (args[0] === "worktree") return JSON.stringify(input.worktrees);
    if (args[0] === "orchestration") return JSON.stringify(input.workers[0]);
    if (args[1] === "list") return JSON.stringify(input.bots);
    if (args[1] === "item") return JSON.stringify(input.items["bot test"]);
    if (args[0] === "agent") return JSON.stringify({ result: { entries: [{ role: "assistant", text: "SENTINELA. Prefere a primeira?" }] } });
    throw new Error();
  };
  const opts = { stateFile: host, run, platform: "linux", system: {}, now: () => ms,
    statfs: () => ({ bavail: 10n, bsize: 1024n ** 3n }), profile: { host_limits: { orca_command: "tools with spaces/agent" } } };
  const initial = readFileSync(host);
  const dry = runWatchdog({ stateFile, observed: collectTelemetry({ ...opts, dryRun: true }), dryRun: true });
  assert.deepEqual(rules(dry), ["hold_recovered", "decision_candidate"]);
  assert.deepEqual(readFileSync(host), initial);
  assert.equal(existsSync(stateFile), false);
  assert.deepEqual(calls.slice(2), [["status"], ["worktree", "ps", "--limit", "500"], ["orchestration", "worker-list"],
    ["bot", "list"], ["bot", "item", "list", "--bot", "bot test", "--status", "waiting,needs-you", "--limit", "100"],
    ["agent", "read", "orca_session_id:a", "--limit", "3"]]
    .map((args) => ["tools with spaces/agent", ...args, "--json", "--environment", "local"]));
  const observed = collectTelemetry(opts);
  writeJsonAtomic(stateFile, { other: 1 });
  runWatchdog({ stateFile, observed });
  assert.equal(readJson(stateFile).other, 1);
  assert.doesNotMatch(readFileSync(stateFile, "utf8"), /SENTINELA|Prefere/);
  assert.equal(readJson(host).holds[0].status, "recovered");
  assert.deepEqual(readJson(host).holds[0].waiting, [{ session: "a" }]);
});

test("disco por volume adota o limite mais restritivo e uma fila ilegível não parece vazia", (t) => {
  const { host, dir } = files(t);
  writeFileSync(host, "{");
  const projects = [{ id: "a", repo_path: dir }, { id: "b", repo_path: dir, min_free_gb: 1000000 }];
  const observed = collectTelemetry({ platform: "linux", env: {}, run: () => { throw new Error(); },
    profile: { organizations: [{ projects }] }, stateFile: host, dryRun: true });
  assert.equal(observed.host.disks.length, 1);
  assert.equal(observed.host.disks[0].project_id, "b");
  assert.equal(observed.sources.queue.status, "error");
  assert.equal(observed.host.heavy_running, null);
  assert.equal(observed.host.heavy_queued, null);
  assert.equal(readFileSync(host, "utf8"), "{");
});

test("cooldown resiste à oscilação de disco e à ausência temporária da fonte", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const profile = { organizations: [{ projects: [{ id: "p", repo_path: "." }] }] };
  const run = (elapsed, bytes) => {
    input.disks = { p: bytes };
    const observed = collectTelemetry({ input, profile, now: () => ago(-elapsed) });
    return runWatchdog({ stateFile, observed });
  };
  assert.deepEqual(rules(run(0, 200)), ["disk_low"]);
  assert.equal(run(15, undefined).alert_count, 0);
  assert.equal(run(59.99, 100).suppressed_count, 1);
  assert.equal(run(60, 300).alert_count, 1);
});

test("estado corrompido é arquivado só ao persistir e acorda o Vigia", (t) => {
  const { stateFile } = files(t);
  writeFileSync(stateFile, "{");
  for (const dryRun of [true, false]) {
    assert.deepEqual(rules(runWatchdog({ stateFile, observed: observe(clean()), dryRun })), ["state_corrupt"]);
    assert.equal(existsSync(stateFile + ".corrupt-" + ms), !dryRun);
  }
  assert.equal(readJson(stateFile).last_alerts[0].rule_id, "state_corrupt");
});

test("CLI precheck, cooldown por turno, privacidade e opções inválidas", (t) => {
  const { dir, stateFile, host } = files(t);
  const profile = path.join(dir, "profile.json");
  const raw = path.join(dir, "raw.json");
  writeJsonAtomic(profile, {});
  const input = clean();
  const cli = (status, ...extra) => {
    writeJsonAtomic(raw, input);
    const r = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../bin/aihaus-studio.mjs"),
      "watchdog", "--collect", "--profile", profile, "--state-file", stateFile, "--collect-input", raw,
      "--precheck", "--now", iso(0), ...extra], { encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, status, r.stderr + r.stdout);
    assert.doesNotMatch(r.stdout + r.stderr, /SENTINELA/);
    return JSON.parse(r.stdout || r.stderr);
  };
  assert.equal(cli(1).status, "clean");
  const mainAgent = { state: "done", outcome: "failure", stateStartedAt: ago(1) };
  bot(input, "sample", [agent("a", 1, { mainAgent, state: "done", prompt: "SENTINELA" })]);
  assert.deepEqual(rules(cli(0)), ["agent_failed"]);
  const saved = readJson(stateFile).last_alerts;
  mainAgent.unused = "SENTINELA";
  input.samples[1].ram = 85;
  assert.equal(cli(1).suppressed_count, 1);
  assert.deepEqual(readJson(stateFile).last_alerts, saved);
  mainAgent.stateStartedAt++;
  assert.equal(cli(0).alert_count, 1);
  assert.doesNotMatch(readFileSync(stateFile, "utf8"), /SENTINELA/);
  assert.equal(existsSync(host), false);
  for (const args of [["--worktree", "."], ["extra"], ["--unknown"], ["--state-file", host]]) cli(2, ...args);
});

test("fixtures públicas sem caminho de usuário, e-mail, endereço IP ou prefixo de segredo", () => {
  for (const name of readdirSync(fixtures)) {
    const raw = readFileSync(path.join(fixtures, name), "utf8");
    assert.doesNotMatch(raw, /(?:[a-z]:[\\/]+Users|\/Users\/|\/home\/|[\w.-]+@[\w.-]+\.[a-z]+|\b(?:\d{1,3}\.){3}\d{1,3}\b|ghp_|gho_|sk-[a-z0-9]{10}|AIza[a-z0-9_-]{10})/i);
  }
});
