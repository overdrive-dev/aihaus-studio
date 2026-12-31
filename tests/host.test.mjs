import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { testQueue, withQueueState } from "../src/runtime/gates.mjs";
import { heavyRun } from "../src/runtime/heavy-run.mjs";
import { manageHold, recheckHolds } from "../src/runtime/holds.mjs";
import { admitHost, checkHostCapacity, hostLimits, hostUsage, measureHost, sampleHost } from "../src/runtime/host-limits.mjs";
import { localOwner, pidAlive, readJson, withFileLock, writeJsonAtomic } from "../src/runtime/state-file.mjs";

const limits = hostLimits();
const cli = path.resolve(import.meta.dirname, "../bin/aihaus-studio.mjs");
const nodeVersion = `"${process.execPath}" -v`;
const iso = (ms) => new Date(ms).toISOString();
const disk = (gb) => ({ bavail: BigInt(gb), bsize: 1024n ** 3n });
const counter = (at, cpu = 40, ram = 40) => ({ at, cpu: [[at * cpu, 0, 0, at * (100 - cpu), 0]], ram });

function fixture(t, overrides = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "host test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  let time = 60_000;
  const stateFile = path.join(cwd, "state.json");
  const opts = {
    cwd, worktreePath: cwd, stateFile, limits, statfs: () => disk(10),
    now: () => time, delay: async (ms) => { time += ms; }, sample: () => counter(time),
    ...overrides,
  };
  const queue = (operation, input = {}, args = {}) => testQueue({
    stateFile, now: iso(time), operation, input: { lane: "heavy", priority: "card-dev", cwd, ...input }, ...args,
  });
  const read = () => readJson(stateFile);
  const hold = (operation, args = {}) => manageHold({ stateFile, limits: opts.limits, now: iso(time), operation, ...args });
  return { opts, read, queue, hold, advance: (ms) => { time += ms; } };
}

test("perfil opcional, validação pelo schema e campos inválidos identificados", () => {
  assert.deepEqual(hostLimits(JSON.parse(readFileSync(new URL("../setup/templates/agency-profile.example.json", import.meta.url)))), limits);
  assert.equal(limits.max_workers, null);
  assert.equal(limits.max_heavy_tests, 1);
  assert.deepEqual(hostLimits({ host_limits: { heavy_cost: { cpu: 8 } } }).heavy_cost, { cpu: 8, ram: 10 });
  for (const [key, value] of Object.entries({
    max_cpu_percent: 101, max_ram_percent: "80", resume_percent: 80, worker_cost: { ram: 0 },
    max_workers: 0, max_heavy_tests: 1.1, cpu_window_seconds: 181, state_file: "", extra: true,
  })) assert.throws(() => hostLimits({ host_limits: { [key]: value } }), new RegExp(key));
});

test("limiares independentes, pico curto e 60 segundos de uso alto", () => {
  for (const [cpu, ram, high] of [[80, 79.9, null], [80, 80, "ram"], [80.1, 50, "cpu"], [40, 80.1, "ram"], [90, 20, "cpu"]]) {
    const state = { samples: [counter(0)], jobs: [] };
    const result = admitHost(state, 60_000, { limits, current: counter(60_000, cpu, ram) });
    assert.equal(result.ok, !high);
    if (high) assert.equal(result.metric, high);
  }
  const peak = counter(60_000, (50 * 50 + 100 * 10) / 60);
  assert.equal(hostUsage([counter(0), counter(50_000, 50)], peak, limits).high, null);
});

test("amostra curta alta completa a janela fora da trava e guarda até 20 amostras espaçadas", async (t) => {
  const { opts, read, advance } = fixture(t);
  const waits = [];
  const delay = async (ms) => {
    assert.equal(existsSync(opts.stateFile + ".lock"), false);
    waits.push(ms);
    advance(ms);
  };
  const result = await checkHostCapacity({ ...opts, delay, sample: () => counter(opts.now(), 90) });
  assert.equal(result.reason, "capacity_high");
  assert.deepEqual(waits, [15_000, 45_000]);
  for (let n = 0; n < 43; n++) {
    advance(5000);
    await measureHost(opts);
  }
  const { samples } = read();
  assert.equal(samples.length, 20);
  assert.ok(samples.every((s, i) => !i || s.at - samples[i - 1].at >= 10_000));
});

test("par descartado por suspensão, reinício de contador ou troca de processadores", async (t) => {
  for (const previous of [counter(-540_000), counter(30_000, 99), { ...counter(0), cpu: [[], []] }]) {
    const { opts } = fixture(t);
    withQueueState({ stateFile: opts.stateFile }, (s) => { s.samples = [previous]; });
    const result = await checkHostCapacity(opts);
    assert.equal(result.cpu_percent, 40);
    assert.equal(opts.now(), 75_000);
  }
});

test("recheck com histórico vencido mede uma janela inteira para recuperar", async (t) => {
  const { opts, hold, advance } = fixture(t);
  hold("set", { reason: "capacity_high", metric: "cpu", session: "one" });
  advance(600_000);
  const result = await checkHostCapacity({ ...opts, recheck: true });
  assert.equal(result.cpu_window_seconds, 60);
  assert.equal(result.holds[0].status, "recovered");
});

test("histerese da CPU exige janela inteira, independente da RAM abaixo de 80", () => {
  const state = { jobs: [], samples: [counter(0)] };
  const check = (cpu, at = 60_000, now = at) => admitHost(state, now, { limits, current: counter(at, cpu) });
  for (const cpu of [82, 76, 82, 78, 76]) assert.equal(check(cpu).reason, "capacity_high");
  assert.equal(state.holds.length, 1);
  assert.equal(check(75, 30_000, 90_000).ok, false);
  assert.equal(check(75, 60_000, 90_000).ok, false);
  state.samples.push(counter(30_000, 75, 76));
  assert.equal(check(75, 60_000, 120_000).ok, true);
  assert.equal(state.holds[0].status, "released");
});

test("CPU ausente e RAM alta retêm, sem excesso serializa, vm_stat usa o tamanho de página", async (t) => {
  const system = { cpus: () => [], freemem: () => 10, totalmem: () => 100 };
  const sample = () => sampleHost({ platform: "win32", system, now: () => 60_000 });
  const high = fixture(t, { sample });
  assert.equal((await checkHostCapacity(high.opts)).metric, "ram");
  system.freemem = () => 50;
  const { opts } = fixture(t, { sample, reserve: "worker" });
  assert.equal((await checkHostCapacity(opts)).capacity, "unmeasured");
  assert.equal((await checkHostCapacity(opts)).reason, "unmeasured_serial");
  system.totalmem = () => 100 * 16384;
  const run = () => "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 10.\nPages inactive: 20.\nPages speculative: 5.";
  assert.equal(sampleHost({ platform: "darwin", system, run }).ram, 65);
  assert.equal(sampleHost({ platform: "darwin", system, run: () => "" }).ram, null);
});

test("dez pedidos dos dois tipos disputam a mesma vaga até depois de vencer a reserva", async (t) => {
  const { opts, queue, advance, read } = fixture(t);
  withQueueState(opts, (state) => { state.samples = [counter(0)]; });
  const jobs = Array.from({ length: 10 }, (_, i) => queue("enqueue", { small: i % 2 === 1 }).job.seq);
  const claim = (seq) => checkHostCapacity({ ...opts, seq });
  const results = await Promise.all(jobs.map(claim));
  assert.equal(results.filter((r) => r.job).length, 1);
  assert.equal(queue("status").queued_count, 9);
  assert.equal(read().holds, undefined);
  advance(90_000);
  assert.equal((await claim(jobs[1])).reason, "test_running");
  assert.equal(queue("claim").reason, "test_running");
  assert.equal((await checkHostCapacity({ ...opts, reserve: "worker" })).reason, "test_running");
  queue("complete", { seq: jobs[0] });
  assert.equal((await claim(jobs[1])).job.seq, jobs[1]);
  assert.equal((await checkHostCapacity(opts)).reason, "test_running");
});

test("limite opcional de workers e vencimento da reserva", async (t) => {
  const { opts, advance } = fixture(t, { limits: { ...limits, max_workers: 1 } });
  const worker = () => checkHostCapacity({ ...opts, reserve: "worker" });
  assert.ok((await worker()).reserve);
  assert.equal((await worker()).reason, "count_limit");
  advance(90_000);
  assert.ok((await worker()).reserve);
});

test("claim respeita prioridade, FIFO, SHA superado e não interrompe execução a 99%", async (t) => {
  const { opts, queue, read } = fixture(t);
  const enqueue = (priority, sha = "a") => queue("enqueue", { priority, sha, owner: localOwner }).job.seq;
  const claim = (seq) => checkHostCapacity({ ...opts, seq });
  const card = enqueue("card-dev");
  const prod = enqueue("prod");
  const later = enqueue("prod");
  assert.equal((await claim(card)).reason, "not_next");
  assert.equal((await claim(later)).reason, "not_next");
  assert.equal((await claim(prod)).job.seq, prod);
  enqueue("prod", "b");
  assert.equal((await claim(later)).reason, "superseded_sha");
  const high = await checkHostCapacity({ ...opts, sample: () => counter(opts.now(), 40, 99) });
  assert.equal(high.reason, "capacity_high");
  assert.equal(read().jobs.find((j) => j.seq === prod).status, "running");
});

test("recupera fila e execução, respeita filho, plataforma, legado e EPERM", async (t) => {
  assert.equal(pidAlive(1, () => { throw Object.assign(new Error(), { code: "EPERM" }); }), true);
  const { opts, queue, read, advance } = fixture(t);
  const owner = { ...localOwner, pid: 11 };
  const enqueue = (owner) => queue("enqueue", { owner }, { isAlive: () => true }).job.seq;
  const claim = (seq) => checkHostCapacity({ ...opts, seq, isAlive: () => true });
  const running = enqueue(owner);
  await claim(running);
  const child = enqueue({ ...owner, child_pid: 12 });
  assert.equal((await claim(child)).reason, "test_running");
  queue("complete", { seq: running }, { isAlive: () => true });
  await claim(child);
  const dead = enqueue(owner);
  const foreign = enqueue({ ...owner, platform: "other" });
  const live = enqueue({ ...owner, pid: 12 });
  const legacy = enqueue();
  const next = queue("status", {}, { isAlive: (pid) => pid === 12 });
  assert.equal(next.next.seq, foreign);
  const job = (seq) => read().jobs.find((j) => j.seq === seq);
  assert.equal(job(running).reserve, undefined);
  assert.equal(job(dead).cancelled_reason, "owner_dead");
  assert.equal(job(child).status, "running");
  advance(660_000);
  queue("status", {}, { isAlive: () => true });
  for (const seq of [child, foreign, live]) assert.equal(job(seq).cancelled_reason, "owner_dead");
  assert.equal(job(legacy).status, "queued");
});

test("hold persiste sessões únicas, recupera no limiar e reativa ao piorar", async (t) => {
  const { opts, hold, read } = fixture(t);
  const input = { reason: "disk_low", worktreePath: opts.cwd };
  const { id } = hold("set", { ...input, session: "one" });
  hold("set", { ...input, session: "two" });
  hold("wait", { id, session: "two" });
  assert.equal(read().holds.length, 1);
  assert.equal(read().holds[0].waiting.length, 2);
  assert.throws(() => hold("release", { id }), /transição/);
  const recheck = async (gb) => (await checkHostCapacity({
    ...opts, recheck: true, statfs: () => disk(gb), working: ["one"],
  })).holds[0];
  assert.equal((await recheck(9)).status, "active");
  const recovered = await recheck(10);
  assert.deepEqual(recovered.waiting.map((w) => w.session), ["two"]);
  assert.equal(recovered.status, "recovered");
  assert.equal((await recheck(8)).status, "active");
  await recheck(11);
  const released = hold("release", { id });
  assert.equal(released.status, "released");
  assert.deepEqual(released.waiting, []);
  assert.equal((await recheck(9)).status, "released");
});

test("hold manual exige vencimento e deixa de bloquear ao expirar", async (t) => {
  const { opts, hold, advance } = fixture(t);
  assert.throws(() => hold("set", { reason: "manual" }), /expires_at/);
  assert.throws(() => hold("release", { id: "missing" }), /não encontrado/);
  assert.throws(() => hold("set", { reason: "count_limit", scope: "worker" }), /limite/);
  const { id } = hold("set", { reason: "manual", session: "one", expiresAt: iso(opts.now() + 60_000) });
  assert.equal((await checkHostCapacity(opts)).reason, "hold");
  advance(60_000);
  assert.equal((await checkHostCapacity(opts)).ok, true);
  assert.equal(hold("status").holds[0].status, "expired");
  assert.equal(hold("release", { id }).status, "released");
});

test("hold de capacidade com sessão espera release até a sessão voltar", () => {
  const state = {};
  const args = { limits: { ...limits, max_workers: 1 }, counts: { worker: 1 }, usage: { high: "cpu" } };
  const [h] = recheckHolds(state, 0, args);
  h.waiting.push({ session: "one" });
  recheckHolds(state, 60_000, { ...args, usage: { recovered: true } });
  assert.equal(h.status, "recovered");
  recheckHolds(state, 70_000, args);
  assert.equal(h.status, "active");
  recheckHolds(state, 130_000, { ...args, usage: { recovered: true }, working: ["one"] });
  assert.equal(h.status, "released");
});

test("trava órfã, vazia, viva, troca de token e pasta inexistente", (t) => {
  const { opts } = fixture(t);
  const lock = opts.stateFile + ".lock";
  const owner = { ...localOwner, token: "old" };
  writeJsonAtomic(lock, owner);
  assert.equal(withFileLock(lock, () => 1, { isAlive: () => false }), 1);
  writeFileSync(lock, "");
  utimesSync(lock, new Date(0), new Date(0));
  assert.equal(withFileLock(lock, () => 2), 2);
  writeJsonAtomic(lock, owner);
  assert.throws(() => withFileLock(lock, assert.fail, { timeoutMs: 30 }), /ocupado/);
  assert.equal(readJson(lock).token, "old");
  const isAlive = () => {
    writeJsonAtomic(lock, { ...owner, token: "new" });
    return false;
  };
  assert.throws(() => withFileLock(lock, assert.fail, { timeoutMs: 0, isAlive }), /ocupado/);
  assert.equal(readJson(lock).token, "new");
  assert.throws(() => withFileLock(path.join(opts.cwd, "absent", "file"), assert.fail), { code: "ENOENT" });
});

test("quatro processos incrementam 25 vezes cada sob a mesma trava", async (t) => {
  const { opts, read } = fixture(t);
  const source = new URL("../src/runtime/state-file.mjs", import.meta.url).href;
  const script = [
    "import { withFileLock, readJson, writeJsonAtomic } from " + JSON.stringify(source),
    "const file = process.argv[1]",
    "for (let i=0; i<25; i++) withFileLock(file+'.lock', () => writeJsonAtomic(file, readJson(file, 0)+1))",
  ].join("\n");
  const results = await Promise.all(Array.from({ length: 4 }, async () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, opts.stateFile], { stdio: "inherit" });
    return (await once(child, "exit"))[0];
  }));
  assert.deepEqual(results, [0, 0, 0, 0]);
  assert.equal(read(), 100);
});

test("processo real morto à força devolve sua vaga de execução", async (t) => {
  const { opts, queue, read } = fixture(t, { limits: { ...limits, max_heavy_tests: 1 } });
  const child = spawn(process.execPath, ["-e", "console.log('ready'); setInterval(()=>{}, 1000)"]);
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  await once(child.stdout, "data");
  const seq = queue("enqueue", { owner: { ...localOwner, pid: child.pid } }).job.seq;
  assert.ok((await checkHostCapacity({ ...opts, seq })).job);
  const next = queue("enqueue").job.seq;
  assert.equal((await checkHostCapacity({ ...opts, seq: next })).reason, "test_running");
  const done = once(child, "exit");
  child.kill("SIGKILL");
  await done;
  assert.ok((await checkHostCapacity({ ...opts, seq: next })).job);
  assert.equal(read().jobs[0].cancelled_reason, "owner_dead");
});

test("heavy-run propaga 0 e 7, retira reservas, aceita aninhamento e encerra espera com JSON e 75", async (t) => {
  const { opts, read, hold } = fixture(t, { env: { ...process.env, AIHAUS_HEAVY_SLOT: "" } });
  const run = (command, extra) => heavyRun({ ...opts, command, ...extra });
  for (const code of [0, 7]) {
    assert.equal(await run('node -e "process.exit(' + code + ')"'), code);
    const job = read().jobs.at(-1);
    assert.equal(job.status, code ? "failed" : "completed");
    assert.equal(job.reserve, undefined);
    assert.ok(job.owner.child_pid);
  }
  const nested = new URL("../src/runtime/heavy-run.mjs", import.meta.url).href;
  writeFileSync(path.join(opts.cwd, "nested.mjs"), [
    "import { heavyRun } from " + JSON.stringify(nested),
    "process.exitCode = await heavyRun({stateFile:'state.json', now:()=>" + opts.now() + ", command: 'node -e \"process.exit(7)\"', statfs: () => ({bavail:10n,bsize:1073741824n})})",
  ].join("\n"));
  assert.equal(await run("node nested.mjs"), 7);
  assert.equal(read().jobs.length, 3);
  let message;
  const stderr = { write: (s) => { message = JSON.parse(s); } };
  assert.equal(await run("node -e 0", { stderr, waitMinutes: 0, sample: () => counter(opts.now(), 40, 99) }), 75);
  assert.equal(message.reason, "timeout");
  assert.equal(message.last_reason, "capacity_high");
  assert.equal(message.id, read().holds[0].id);
  assert.equal(read().jobs.at(-1).status, "cancelled");
  hold("set", { reason: "manual", expiresAt: iso(opts.now() + 20_000) });
  assert.equal(await run("node -e 0", { stderr }), 75);
  assert.equal(message.hold_reason, "manual");
});

test("CLI preserva a guarda sem perfil, rejeita combinações e usa estado relativo ao perfil", (t) => {
  const { opts } = fixture(t);
  const run = (code, ...args) => {
    const res = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.equal(res.status, code, res.stderr || res.stdout);
    return JSON.parse(res.stdout);
  };
  const profile = path.join(opts.cwd, "profile.json");
  writeFileSync(profile, "{}");
  const missing = path.join(opts.cwd, "missing");
  const guard = ["watchdog", "--worktree", missing];
  const legacy = run(3, ...guard);
  assert.equal(legacy.reason, "disk_unavailable");
  assert.deepEqual(run(3, ...guard, "--profile", profile, "--reserve", "worker"), legacy);
  run(2, ...guard, "--reserve", "worker");
  run(2, ...guard, "--profile", profile, "--state-file", profile);
  run(2, ...guard, "--profile", profile, "--reserve", "wrong");
  const args = ["hold", "--profile", profile, "--operation"];
  const created = run(0, ...args, "set", "--reason", "manual");
  assert.ok(Math.abs(Date.parse(created.expires_at) - Date.parse(created.created_at) - 7200000) < 5000);
  assert.equal(run(0, ...args, "status").holds[0].id, created.id);
  assert.ok(existsSync(path.join(opts.cwd, "host-state.json")));
});

test("heavy-run retoma automaticamente, consulta a cada 5 s e rejeita SHA superado", async (t) => {
  const { opts, advance, queue, read } = fixture(t, { env: { ...process.env, AIHAUS_HEAVY_SLOT: "" } });
  const run = (extra) => heavyRun({ ...opts, command: "node -e 0", ...extra });
  const sample = () => counter(opts.now(), 40, opts.now() < 70_000 ? 85 : 50);
  const waits = [];
  assert.equal(await run({ sample, delay: async (ms) => { waits.push(ms); advance(ms); } }), 0);
  assert.equal(waits.at(-1), 5000);
  assert.ok(opts.now() >= 130_000);
  assert.equal(read().holds[0].status, "released");
  const first = queue("enqueue", { priority: "prod" }).job.seq;
  let message;
  const code = await run({
    delay: async (ms) => {
      advance(ms);
      queue("enqueue", { sha: "b" });
      queue("cancel", { seq: first });
    },
    stderr: { write: (s) => { message = JSON.parse(s); } },
  });
  assert.equal(code, 75);
  assert.equal(message.reason, "superseded_sha");
});

test("hold de contagem de workers não bloqueia outra lane e recupera no vencimento", async (t) => {
  const { opts, hold, queue, advance } = fixture(t, { limits: { ...limits, max_workers: 1 } });
  assert.ok((await checkHostCapacity({ ...opts, reserve: "worker" })).ok);
  const h = hold("set", { reason: "count_limit", scope: "worker" });
  assert.equal((await checkHostCapacity(opts)).id, h.id);
  const seq = queue("enqueue").job.seq;
  assert.equal((await checkHostCapacity({ ...opts, seq })).job.seq, seq);
  advance(90_000);
  const result = await checkHostCapacity({ ...opts, recheck: true });
  assert.equal(result.holds[0].status, "recovered");
});

function cliFixture(t) {
  const { opts, read } = fixture(t);
  const { cwd } = opts;
  writeFileSync(path.join(cwd, "profile.json"), JSON.stringify({ host_limits: { state_file: "state.json", max_heavy_tests: 1 } }));
  // CLI e processos reais. Somente as leituras de carga e espaço livre são sintéticas.
  writeFileSync(path.join(cwd, "sample.mjs"), [
    'import fs from "node:fs"',
    'import os from "node:os"',
    'import { syncBuiltinESMExports } from "node:module"',
    'os.cpus = () => []',
    'import cp from "node:child_process"',
    'os.totalmem = () => 100 * 4096',
    'os.freemem = () => 60 * 4096',
    'const exec = cp.execFileSync',
    'cp.execFileSync = (cmd, ...args) => cmd === "vm_stat" ? "page size of 4096 bytes Pages free: 60. Pages inactive: 0. Pages speculative: 0." : exec(cmd, ...args)',
    'fs.statfsSync = (dir) => { fs.statSync(dir); return { bavail: 10n, bsize: 1073741824n } }',
    'syncBuiltinESMExports()',
  ].join("\n"));
  const options = { cwd, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" }, encoding: "utf8" };
  const args = (cmd, ...rest) => ["--import", "./sample.mjs", cli, cmd, "--profile", "profile.json", ...rest];
  function run(code, ...argv) {
    const res = spawnSync(process.execPath, args(...argv), { ...options, timeout: 15_000 });
    assert.equal(res.status, code, res.stderr || res.stdout || res.error?.message);
    return res.stdout.trim();
  }
  const hold = (op, ...rest) => JSON.parse(run(0, "hold", "--operation", op, ...rest));
  return { cwd, read, options, args, run, hold };
}

for (const after of [false, true]) {
  test("G1 CLI mantém o volume quando a pasta some " + (after ? "após" : "antes de") + " recovered", (t) => {
    const { cwd, hold, run } = cliFixture(t);
    const dir = path.join(cwd, "aux");
    mkdirSync(dir);
    const h = hold("set", "--reason", "disk_low", "--worktree", dir, "--session", "one");
    if (after) assert.equal(hold("recheck").holds[0].status, "recovered");
    rmSync(dir, { recursive: true });
    assert.equal(hold("recheck").holds[0].status, "recovered");
    assert.notEqual(h.resource.path, dir);
    assert.equal(hold("release", "--id", h.id).status, "released");
    assert.equal(run(0, "heavy-run", "--command", nodeVersion), process.version);
    run(2, "hold", "--operation", "set", "--reason", "disk_low", "--worktree", dir);
  });
}

test("G1 holds de worktree consultam apenas o repositório", async (t) => {
  const { opts, hold } = fixture(t);
  const repo = opts.cwd;
  assert.equal(spawnSync("git", ["init", repo]).status, 0);
  const dir = path.join(repo, "aux");
  mkdirSync(dir);
  for (const reason of ["worktree_limit", "worktree_count_unavailable"]) {
    hold("set", { reason, repo, worktreePath: dir });
  }
  rmSync(dir, { recursive: true });
  const result = await checkHostCapacity({ ...opts, recheck: true, statfs: () => disk(0) });
  assert.deepEqual(result.holds.map((h) => h.status), ["recovered", "recovered"]);
});

test("G2 janela máxima tolera atraso sem ultrapassar o descarte de 180 s", async (t) => {
  const schema = readJson(new URL("../schema/host-limits.schema.json", import.meta.url));
  const max = schema.properties.cpu_window_seconds.maximum;
  const { opts, advance, hold } = fixture(t, { limits: hostLimits({ host_limits: { cpu_window_seconds: max } }) });
  hold("set", { reason: "capacity_high", metric: "cpu" });
  const result = await checkHostCapacity({ ...opts, recheck: true, delay: async (ms) => advance(ms + 7) });
  assert.equal(result.holds[0].status, "released");
  assert.equal(max, 120);
  assert.throws(() => hostLimits({ host_limits: { cpu_window_seconds: 121 } }), /cpu_window_seconds/);
});

test("60 s a 78% ainda não liberam um hold de capacidade", async (t) => {
  const { opts, hold } = fixture(t);
  hold("set", { reason: "capacity_high", metric: "cpu" });
  const result = await checkHostCapacity({ ...opts, recheck: true, sample: () => counter(opts.now(), 78) });
  assert.equal(result.cpu_window_seconds, 60);
  assert.equal(result.cpu_percent, 78);
  assert.equal(result.holds[0].status, "active");
});

for (const missing of ["cpu", "ram"]) {
  test("G2 só admite com leitura de RAM, falta de " + missing, async (t) => {
    const { opts, hold, queue, advance } = fixture(t);
    hold("set", { reason: "capacity_high", metric: missing, session: "one" });
    opts.sample = () => ({ ...counter(opts.now(), 75, 75), [missing]: null });
    await measureHost(opts);
    advance(60_000);
    const result = await checkHostCapacity({ ...opts, recheck: true });
    if (missing === "ram") {
      assert.equal(result.holds[0].status, "active");
      assert.equal((await checkHostCapacity(opts)).ok, false);
      return;
    }
    assert.equal(result.holds[0].status, "recovered");
    assert.equal(result.capacity, "unmeasured");
    const claim = () => checkHostCapacity({ ...opts, seq: queue("enqueue").job.seq });
    assert.equal((await claim()).job.status, "running");
    assert.equal((await claim()).reason, "test_running");
  });
}

test("G3 Windows preserva a vaga do comando após morte forçada do heavy-run", { skip: process.platform !== "win32" }, async (t) => {
  const { cwd, read, args, options, run } = cliFixture(t);
  const ready = path.join(cwd, "ready");
  writeFileSync(path.join(cwd, "child.cjs"), [
    'const fs = require("node:fs")',
    'fs.writeFileSync("ready", String(process.pid))',
    'setInterval(() => { if (fs.existsSync("stop")) process.exit() }, 100)',
    'setTimeout(() => process.exit(), 30000)',
  ].join("\n"));
  const wrapper = spawn(process.execPath, args("heavy-run", "--command", "node child.cjs"), { ...options, stdio: "ignore" });
  const done = once(wrapper, "exit");
  try {
    for (let i = 0; i < 200 && (!existsSync(ready) || !read().jobs[0].owner.child_pid); i++) await sleep(50);
    const pid = Number(readFileSync(ready));
    const job = read().jobs[0];
    assert.equal(job.owner.pid, wrapper.pid);
    assert.ok(job.owner.child_pid);
    wrapper.kill("SIGKILL");
    await done;
    await sleep(300);
    assert.ok(pidAlive(pid));
    run(75, "heavy-run", "--command", nodeVersion, "--wait-minutes", "0.005");
    assert.equal(read().jobs[0].status, "running");
    const state = read();
    state.jobs[0].heartbeat_at = iso(Date.now() - 601_000);
    writeJsonAtomic(path.join(cwd, "state.json"), state);
    assert.equal(run(0, "heavy-run", "--command", nodeVersion), process.version);
  } finally {
    if (wrapper.exitCode === null && !wrapper.signalCode) wrapper.kill();
    writeFileSync(path.join(cwd, "stop"), "");
    await sleep(300);
  }
});

test("hold manual aceita release antecipado e preserva o maior vencimento", (t) => {
  const { hold, opts } = fixture(t);
  const set = (ms) => hold("set", { reason: "manual", expiresAt: iso(opts.now() + ms) });
  const first = set(60_000);
  assert.equal(set(120_000).id, first.id);
  assert.equal(set(30_000).expires_at, iso(opts.now() + 120_000));
  assert.equal(hold("release", { id: first.id }).status, "released");
});

test("CLI recusa argumentos soltos e só reutiliza vaga realmente em execução", (t) => {
  const { run, read, cwd, options, hold } = cliFixture(t);
  run(2, "heavy-run", "--command", "node", "arquivo.js");
  run(2, "hold", "--operation", "status", "extra");
  assert.equal(existsSync(path.join(cwd, "state.json")), false);
  options.env.AIHAUS_HEAVY_SLOT = "inválido";
  writeFileSync(path.join(cwd, "slot.cjs"), "console.log(process.env.AIHAUS_HEAVY_SLOT)");
  assert.equal(run(0, "heavy-run", "--command", "node slot.cjs"), "1");
  assert.equal(read().jobs[0].status, "completed");
  options.env.AIHAUS_HEAVY_SLOT = "1";
  hold("set", "--reason", "manual");
  run(75, "heavy-run", "--command", "node slot.cjs");
  assert.equal(read().jobs[1].status, "cancelled");
});

test("a soma de RAM bloqueia até 89.999 ms e libera exatamente em 90 s", async (t) => {
  const { opts, queue, advance, read } = fixture(t);
  opts.sample = () => counter(opts.now(), 10, 76);
  const claim = (seq) => checkHostCapacity({ ...opts, seq });
  assert.ok((await checkHostCapacity({ ...opts, reserve: "worker" })).ok);
  const second = queue("enqueue").job.seq;
  advance(89_999);
  assert.equal((await claim(second)).reason, "capacity_high");
  assert.equal(read().holds, undefined);
  advance(1);
  assert.ok((await claim(second)).job);
});

test("recuo do relógio descarta amostras e reservas futuras e corrige tempos do hold", async (t) => {
  const { opts, queue, advance, hold, read } = fixture(t);
  const seq = queue("enqueue").job.seq;
  await checkHostCapacity({ ...opts, reserve: "worker" });
  await checkHostCapacity({ ...opts, seq });
  hold("set", { reason: "disk_low", worktreePath: opts.cwd });
  await checkHostCapacity({ ...opts, recheck: true });
  hold("set", { reason: "capacity_high", metric: "cpu" });
  advance(-30_000);
  const result = await checkHostCapacity({ ...opts, recheck: true });
  const state = read();
  assert.equal(result.holds[1].status, "released");
  assert.ok(Date.parse(state.holds[0].recovered_at) <= 45_000);
  assert.deepEqual(state.samples.map((s) => s.at), [45_000, 105_000]);
  assert.equal(state.workers.length, 0);
  assert.equal(state.jobs[0].reserve, undefined);
});

test("uma trava .steal viva impede outro roubo da trava órfã", (t) => {
  const { opts } = fixture(t);
  const file = opts.stateFile + ".lock";
  writeJsonAtomic(file, { ...localOwner, pid: process.pid + 1, token: "old" });
  writeJsonAtomic(file + ".steal", { ...localOwner, token: "guard" });
  assert.throws(() => withFileLock(file, assert.fail, { timeoutMs: 20, isAlive: (pid) => pid === process.pid }), /ocupado/);
  assert.equal(readJson(file).token, "old");
  assert.equal(readJson(file + ".steal").token, "guard");
});

test("heartbeat renova o dono a cada minuto e espera esgotada preserva o motivo", async (t) => {
  const { opts, queue, advance, read } = fixture(t);
  let tick, message;
  t.mock.method(globalThis, "setInterval", (callback, ms) => {
    assert.equal(ms, 60_000);
    tick = callback;
  });
  queue("enqueue", { priority: "prod" });
  const code = await heavyRun({
    ...opts, command: "node -v", waitMinutes: 1, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" },
    delay: async (ms) => { advance(ms); if (opts.now() >= 120_000) tick(); },
    stderr: { write: (s) => { message = JSON.parse(s); } },
  });
  assert.equal(code, 75);
  assert.equal(message.last_reason, "test_ahead");
  assert.equal(read().jobs[1].heartbeat_at, iso(120_000));
});

test("trava ocupada na fila espera, na baixa avisa e mantém o código do filho", async (t) => {
  const { opts, advance, read } = fixture(t);
  const lock = opts.stateFile + ".lock";
  const owner = { ...localOwner, token: "busy" };
  writeJsonAtomic(lock, owner);
  writeFileSync(path.join(opts.cwd, "lock.cjs"), [
    "require('node:fs').writeFileSync('state.json.lock', " + JSON.stringify(JSON.stringify(owner)) + ")",
    "process.exitCode=7",
  ].join("\n"));
  const warnings = [];
  const code = await heavyRun({
    ...opts, command: "node lock.cjs", env: { ...process.env, AIHAUS_HEAVY_SLOT: "" },
    delay: async (ms) => { advance(ms); if (existsSync(lock)) rmSync(lock); },
    stderr: { write: (s) => { warnings.push(JSON.parse(s)); } },
  });
  assert.equal(code, 7);
  assert.deepEqual(warnings.filter((w) => w.attempt).map((w) => w.attempt), [1, 2]);
  assert.equal(read().jobs[0].status, "running");
});

test("sinal no invólucro encerra o comando real e devolve a reserva", async (t) => {
  const { cwd, read, args, options } = cliFixture(t);
  const signal = process.platform === "win32" ? "SIGINT" : "SIGHUP";
  // No Windows kill() é forçado. Acione o mesmo handler usado pelo console.
  writeFileSync(path.join(cwd, "signal.mjs"), [
    'import fs from "node:fs"',
    'const timer = setInterval(() => { if (fs.existsSync("started")) {',
    '  clearInterval(timer)',
    process.platform === "win32" ? '  process.emit("SIGINT")' : '  process.kill(process.pid, "SIGHUP")',
    '} }, 50)',
    'timer.unref()',
  ].join("\n"));
  writeFileSync(path.join(cwd, "wait.cjs"), 'require("node:fs").writeFileSync("started","");setTimeout(()=>{},15000)');
  const res = spawnSync(process.execPath, ["--import", "./signal.mjs", ...args("heavy-run", "--command", "node wait.cjs")],
    { ...options, timeout: 20_000 });
  assert.equal(res.status, signal === "SIGINT" ? 130 : 143, res.stderr);
  assert.equal(read().jobs[0].reserve, undefined);
  assert.equal(read().jobs[0].status, "failed");
});

test("perfil antigo, tetos ordenados, orçamento e parâmetros da guarda", () => {
  const profile = (host_limits) => hostLimits({ host_limits });
  for (const max_heavy_tests of [null, 1, 4]) {
    assert.equal(profile({ max_heavy_tests }).max_heavy_tests, 1);
  }
  assert.equal(profile({ max_ram_percent: 95 }).small_ram_percent, 95);
  assert.equal(limits.max_worktrees, 12);
  assert.equal(limits.small_max_mb, 1024);
  assert.equal(limits.worker_wait_minutes, 30);
  assert.equal(limits.ram_recovery_seconds, 60);
  assert.deepEqual(limits.ram_budget, { worktrees: 70, tests: 20, reserve: 10 });
  for (const invalid of [
    { max_worktrees: 0 }, { small_ram_percent: 79 }, { worker_ram_percent: 87 },
    { abort_ram_percent: 89 }, { abort_ram_percent: 101 }, { small_max_mb: 0 },
    { worker_wait_minutes: -1 }, { ram_recovery_seconds: 0 }, { ram_recovery_seconds: 121 },
    { ram_budget: { tests: 19 } }, { ram_budget: { reserve: 11 } }, { ram_budget: { extra: 0 } },
  ]) assert.throws(() => profile(invalid), /host_limits/);
  assert.equal(profile({ ram_budget: { worktrees: 60, tests: 30 } }).ram_budget.reserve, 10);
});

test("80/88/90 são exclusivos, CPU 80 é inclusiva e RAM desconhecida nunca admite", () => {
  for (const [kind, small, threshold] of [["heavy", false, 80], ["heavy", true, 88], ["worker", false, 90]]) {
    const check = (ram, cpu = 80) => admitHost({ jobs: [], samples: [counter(0)] }, 60_000,
      { kind, small, current: counter(60_000, cpu, ram), limits });
    for (const delta of [-0.01, 0, 0.01]) {
      assert.equal(check(threshold + delta).ok, delta < 0);
      assert.equal(check(50, 80 + delta).ok, delta <= 0);
      assert.equal(check(70 + delta).high_baseline, delta > 0);
    }
    assert.equal(check(null).reason, "ram_unavailable");
  }
  const result = admitHost({ jobs: [], workers: [{}] }, 0, { limits, current: counter(0, 40, 71) });
  assert.equal(result.high_baseline, false);
});

test("bloqueio de cada classe exige 60 s limpos inclusive após uma leitura intermediária inválida", () => {
  for (const [kind, small, threshold] of [["heavy", false, 80], ["heavy", true, 88], ["worker", false, 90]]) {
    for (const elapsed of [59_999, 60_000, 60_001]) {
      const state = { jobs: [] };
      const check = (at, ram) => admitHost(state, at, { kind, small, current: counter(at, 20, ram), limits });
      assert.equal(check(0, threshold).metric, "ram");
      assert.equal(check(1, threshold - 1).ok, false);
      assert.equal(check(59_999, null).ok, false);
      assert.equal(check(60_000, threshold - 1).ok, false);
      assert.equal(check(60_000 + elapsed, threshold - 1).ok, elapsed >= 60_000);
    }
  }
});

test("13 horas entre 80 e 87 na cópia legada liberam o pequeno à frente do pesado", async (t) => {
  const { opts, queue, advance, read } = fixture(t);
  advance(13 * 3600_000);
  const now = opts.now();
  writeJsonAtomic(opts.stateFile, {
    schema_version: 1, seq: 9, lanes: {},
    jobs: Array.from({ length: 9 }, (_, i) => ({ seq: i + 1, lane: "heavy", status: "cancelled", created_at: iso(i) })),
    holds: [{ id: "h-1", scope: "all", reason: "capacity_high", status: "active", resource: { kind: "host", metric: "ram" },
      created_at: iso(60_000), last_ram_above_at: iso(now), waiting: [] }],
    samples: Array.from({ length: 7 }, (_, i) => counter(now - (7 - i) * 10_000, 40, i % 2 ? 80 : 87)),
  });
  opts.sample = () => counter(opts.now(), 40, 85);
  const heavy = queue("enqueue", { priority: "prod" }).job.seq;
  const small = queue("enqueue", { small: true }).job.seq;
  const claim = (seq) => checkHostCapacity({ ...opts, seq });
  assert.equal((await claim(heavy)).metric, "ram");
  assert.equal((await claim(small)).job.seq, small);
  assert.equal(read().jobs.filter((j) => j.status === "cancelled").length, 9);
  queue("complete", { seq: small });
  assert.equal((await claim(heavy)).id, "h-1");
  opts.sample = () => counter(opts.now(), 40, 79);
  assert.equal((await claim(heavy)).metric, "ram");
  advance(60_000);
  assert.equal((await claim(heavy)).job.seq, heavy);
  assert.equal(read().holds[0].status, "released");
});

test("worker cede ao pedido mais antigo aos 30 min, inclusive com outros pedidos novos", () => {
  for (const age of [1_799_999, 1_800_000, 1_800_001]) {
    const jobs = [
      { lane: "heavy", status: "cancelled", created_at: iso(-1_000_000) },
      { lane: "heavy", status: "queued", created_at: iso(age) },
      { lane: "heavy", status: "queued", created_at: iso(0) },
    ];
    const result = admitHost({ jobs }, age, { kind: "worker", limits, current: counter(age) });
    assert.equal(result.ok, age < 1_800_000);
    if (!result.ok) assert.equal(result.reason, "test_waiting");
  }
});

test("retorno ocupa a vez do projeto e mantém a cota de três integrações", (t) => {
  const { queue, advance } = fixture(t);
  const add = (project, priority = "card-dev") => queue("enqueue", { project, priority }).job.seq;
  const take = () => {
    const { job } = queue("claim");
    queue("complete", { seq: job.seq });
    return job.seq;
  };
  const other = add("b");
  const normal = add("a");
  const returned = add("a", "card-return");
  assert.equal(take(), other);
  assert.equal(take(), returned);
  const integrations = Array.from({ length: 4 }, () => add("a", "dev-int"));
  advance(30 * 60_000);
  assert.deepEqual([take(), take(), take(), take(), take()], [...integrations.slice(0, 3), normal, integrations[3]]);
});

test("CLI classifica 1023/1024/1025 MiB, container e ausência de declaração", (t) => {
  const { run, read, hold } = cliFixture(t);
  const args = ["heavy-run", "--command", nodeVersion];
  for (const invalid of ["0", "-1", "1.5", "NaN"]) run(2, ...args, "--memory-mb", invalid);
  run(2, ...args, "--container=false");
  hold("set", "--reason", "manual");
  for (const [small, ...flags] of [[true, "--memory-mb", "1023"], [true, "--memory-mb", "1024"],
    [false, "--memory-mb", "1025"], [false, "--memory-mb", "1", "--container"], [false]]) {
    run(75, ...args, ...flags);
    assert.equal(read().jobs.at(-1).small, small);
  }
});

test("espera esgotada distingue RAM e CPU mesmo com outro pedido prioritário à frente", async (t) => {
  for (const metric of ["ram", "cpu"]) {
    const { opts, queue } = fixture(t);
    withQueueState(opts, (state) => { state.samples = [counter(0)]; });
    queue("enqueue", { priority: "prod" });
    let message;
    const code = await heavyRun({ ...opts, command: nodeVersion, waitMinutes: 0, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" },
      sample: () => counter(opts.now(), metric === "cpu" ? 81 : 40, metric === "ram" ? 85 : 40),
      stderr: { write: (s) => { message = JSON.parse(s); } } });
    assert.equal(code, 75);
    assert.equal(message.last_reason, "capacity_high");
    assert.equal(message.metric, metric);
  }
});

test("pico acima da declaração avisa sem abortar a 91,99% e 92%", async (t) => {
  const { opts } = fixture(t);
  let message;
  let samples = 0;
  const code = await heavyRun({ ...opts, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" }, memoryMb: 1,
    command: '"' + process.execPath + '" -e "setTimeout(()=>{},850)"',
    sample: () => counter(opts.now(), 40, ++samples <= 2 ? 50 : samples === 3 ? 91.99 : 92),
    stderr: { write: (s) => { message = JSON.parse(s); } } });
  assert.equal(code, 0);
  assert.ok(samples >= 4);
  assert.ok(message.peak_bytes > 1024 ** 2);
  assert.equal(message.warning, "memory_exceeded");
});

test("92,01% encerra só o grupo próprio, inclusive filho e neto, sem confiar no PID salvo", async (t) => {
  const { opts, read } = fixture(t);
  const outsider = spawn(process.execPath, ["-e", "console.log('ready');setTimeout(()=>{},20000)"]);
  t.after(() => { if (outsider.exitCode === null && !outsider.signalCode) outsider.kill(); });
  await once(outsider.stdout, "data");
  const file = (name) => path.join(opts.cwd, name);
  writeFileSync(file("family.cjs"), [
    'const n = Number(process.argv[2])',
    'require("node:fs").writeFileSync("pid" + n, String(process.pid))',
    'if (n) require("node:child_process").spawn(process.execPath, [__filename, n - 1], { stdio: "ignore" })',
    'setTimeout(() => {}, 10000)',
  ].join("\n"));
  let message;
  const code = await heavyRun({ ...opts, memoryMb: 1024, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" },
    command: '"' + process.execPath + '" family.cjs 2',
    sample: () => {
      if (!existsSync(file("pid0"))) return counter(opts.now());
      // Simula PID reaproveitado no estado, apontando para processo alheio vivo.
      withQueueState(opts, (state) => { state.jobs[0].owner.child_pid = outsider.pid; });
      return counter(opts.now(), 40, 92.01);
    },
    stderr: { write: (s) => { message = JSON.parse(s); } } });
  assert.equal(code, 75);
  assert.equal(message.reason, "small_ram_abort");
  assert.ok(message.peak_bytes > 0);
  assert.equal(read().jobs[0].status, "failed");
  assert.equal(read().holds[0].resource.metric, "ram");
  assert.equal(read().jobs[0].owner.child_pid, outsider.pid);
  assert.ok(pidAlive(outsider.pid));
  for (const i of [0, 1, 2]) {
    const pid = Number(readFileSync(file("pid" + i)));
    for (let n = 0; n < 20 && pidAlive(pid); n++) await sleep(50);
    assert.equal(pidAlive(pid), false);
  }
});

test("duas sessões em processos distintos só conseguem uma admissão na fila compartilhada", async (t) => {
  const { opts, queue, read } = fixture(t);
  withQueueState(opts, (state) => { state.samples = [counter(0)]; });
  const jobs = [true, false].map((small) => queue("enqueue", { small }).job.seq);
  const source = new URL("../src/runtime/host-limits.mjs", import.meta.url).href;
  const script = [
    "import { checkHostCapacity, hostLimits } from " + JSON.stringify(source),
    "const res = await checkHostCapacity({ stateFile: 'state.json', worktreePath: '.', limits: hostLimits(),",
    "  seq: Number(process.argv[1]), now: () => 60000, statfs: () => ({ bavail: 10n, bsize: 1073741824n }),",
    "  sample: () => (" + JSON.stringify(counter(60_000)) + ") })",
    "process.exitCode = res.job ? 0 : 75",
  ].join("\n");
  const codes = await Promise.all(jobs.map(async (seq) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, String(seq)], { cwd: opts.cwd, stdio: "inherit" });
    return (await once(child, "exit"))[0];
  }));
  assert.deepEqual(codes, [0, 75]);
  assert.equal(read().jobs.filter((j) => j.status === "running").length, 1);
});

test("tetos do perfil chegam à guarda, ao hold e à recuperação, com precedência da ficha", async (t) => {
  const custom = hostLimits({ host_limits: { max_worktrees: 7, small_ram_percent: 87, ram_recovery_seconds: 10,
    worker_wait_minutes: 1, ram_budget: { worktrees: 75, tests: 15 } } });
  const { opts, queue, hold, advance } = fixture(t, { limits: custom });
  opts.sample = () => counter(opts.now(), 20, 75);
  const worker = await checkHostCapacity(opts);
  assert.equal(worker.max_worktrees, 7);
  assert.equal(worker.high_baseline, false);
  assert.equal((await checkHostCapacity({ ...opts, config: { max_worktrees: 5 } })).max_worktrees, 5);
  const seq = queue("enqueue", { small: true }).job.seq;
  advance(60_000);
  assert.equal((await checkHostCapacity(opts)).reason, "test_waiting");
  const claim = (ram) => checkHostCapacity({ ...opts, seq, sample: () => counter(opts.now(), 20, ram) });
  assert.equal((await claim(87)).metric, "ram");
  assert.equal((await claim(86)).metric, "ram");
  advance(10_000);
  assert.equal((await claim(86)).job.seq, seq);
  const input = { repo: opts.cwd, reason: "worktree_limit" };
  assert.equal(hold("set", input).resource.max_worktrees, 7);
  assert.equal(hold("set", { ...input, config: { max_worktrees: 5 } }).resource.max_worktrees, 5);
});

test("sem RAM nem a primeira reserva ou o primeiro teste conseguem a vaga", async (t) => {
  const { opts, queue, read } = fixture(t);
  opts.sample = () => counter(opts.now(), 30, null);
  assert.equal((await checkHostCapacity({ ...opts, reserve: "worker" })).reason, "ram_unavailable");
  for (const small of [true, false]) {
    const seq = queue("enqueue", { small }).job.seq;
    assert.equal((await checkHostCapacity({ ...opts, seq })).reason, "ram_unavailable");
  }
  assert.equal(read().workers, undefined);
  assert.ok(read().jobs.every((j) => j.status === "queued"));
});

test("pequeno respeita disco, pausa de testes e execução em curso", async (t) => {
  const { opts, hold, queue } = fixture(t);
  let message;
  const run = (extra) => heavyRun({ ...opts, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" },
    command: nodeVersion, memoryMb: 1024, waitMinutes: 0, stderr: { write: (s) => { message = JSON.parse(s); } }, ...extra });
  assert.equal(await run({ statfs: () => disk(9) }), 75);
  assert.equal(message.reason, "disk_low");
  withQueueState(opts, (state) => { state.samples = [counter(0)]; });
  const pause = hold("set", { reason: "manual", scope: "heavy", expiresAt: iso(opts.now() + 5_000) });
  assert.equal(await run(), 75);
  assert.equal(message.hold_reason, "manual");
  hold("release", { id: pause.id });
  queue("enqueue");
  queue("claim");
  assert.equal(await run(), 75);
  assert.equal(message.last_reason, "test_running");
});
