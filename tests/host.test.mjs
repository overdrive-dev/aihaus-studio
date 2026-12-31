import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
  assert.equal(limits.max_heavy_tests, null);
  assert.deepEqual(hostLimits({ host_limits: { heavy_cost: { cpu: 8 } } }).heavy_cost, { cpu: 8, ram: 10 });
  for (const [key, value] of Object.entries({
    max_cpu_percent: 101, max_ram_percent: "80", resume_percent: 80, worker_cost: { ram: 0 },
    max_workers: 0, max_heavy_tests: 1.1, cpu_window_seconds: 181, state_file: "", extra: true,
  })) assert.throws(() => hostLimits({ host_limits: { [key]: value } }), new RegExp(key));
});

test("limiares independentes, pico curto e 60 segundos de uso alto", () => {
  for (const [cpu, ram, high] of [[80, 80, null], [80.1, 50, "cpu"], [40, 80.1, "ram"], [90, 20, "cpu"]]) {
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

test("histerese exige janela inteira e RAM sustentada, sem oscilar entre 76 e 82", () => {
  const state = { jobs: [], samples: [counter(0)] };
  const check = (cpu, at = 60_000, now = at) => admitHost(state, now, { limits, current: counter(at, cpu) });
  for (const cpu of [82, 76, 82, 78, 76]) assert.equal(check(cpu).reason, "capacity_high");
  assert.equal(state.holds.length, 1);
  assert.equal(check(75, 30_000, 90_000).ok, false);
  assert.equal(check(75, 60_000, 90_000).ok, false);
  state.samples.push(counter(30_000, 75, 76));
  assert.equal(check(75, 60_000, 120_000).ok, false);
  state.samples.pop();
  assert.equal(check(75, 60_000, 120_000).ok, true);
  assert.equal(state.holds[0].status, "released");
});

test("CPU ausente e RAM alta retêm, sem excesso serializa, vm_stat usa o tamanho de página", async (t) => {
  const system = { cpus: () => [], freemem: () => 15, totalmem: () => 100 };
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

test("dez pedidos juntos, reserva por 90 s e excesso só por reserva sem hold", async (t) => {
  const { opts, queue, advance, read } = fixture(t);
  withQueueState({ stateFile: opts.stateFile }, (state) => { state.samples = [counter(0)]; });
  const jobs = Array.from({ length: 10 }, () => queue("enqueue").job.seq);
  const claim = (seq) => checkHostCapacity({ ...opts, seq });
  const results = await Promise.all(jobs.map(claim));
  assert.equal(results.filter((r) => r.job).length, 3);
  assert.equal(queue("status").queued_count, 7);
  assert.equal(read().holds, undefined);
  advance(90_000);
  opts.sample = () => counter(150_000, 52); // (52 × 150 - 40 × 60) / 90 = 60
  assert.equal((await Promise.all(jobs.slice(3).map(claim))).filter((r) => r.job).length, 2);
  assert.equal(queue("status").queued_count, 5);
});

test("limites de contagem opcionais e vencimento da reserva de worker", async (t) => {
  for (const max of [null, 2]) {
    const { opts, queue, advance } = fixture(t, {
      limits: { ...limits, max_heavy_tests: max, max_workers: 1, heavy_cost: { cpu: 1, ram: 1 } },
    });
    for (let i = 0; i < 5; i++) {
      const result = await checkHostCapacity({ ...opts, seq: queue("enqueue").job.seq });
      if (max && i === 2) {
        assert.equal(result.reason, "count_limit");
        break;
      }
      assert.equal(result.job.status, "running");
    }
    const worker = () => checkHostCapacity({ ...opts, reserve: "worker" });
    assert.ok((await worker()).reserve);
    assert.equal((await worker()).reason, "count_limit");
    advance(90_000);
    assert.ok((await worker()).reserve);
  }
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
  assert.throws(() => hold("set", { reason: "count_limit", scope: "heavy" }), /limite/);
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
  assert.equal((await checkHostCapacity({ ...opts, seq: next })).reason, "count_limit");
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
    "process.exitCode = await heavyRun({command: 'node -e \"process.exit(7)\"', statfs: () => ({bavail:10n,bsize:1073741824n})})",
  ].join("\n"));
  assert.equal(await run("node nested.mjs"), 7);
  assert.equal(read().jobs.length, 3);
  let message;
  const stderr = { write: (s) => { message = JSON.parse(s); } };
  assert.equal(await run("node -e 0", { stderr, waitMinutes: 0, sample: () => counter(opts.now(), 40, 99) }), 75);
  assert.equal(message.reason, "timeout");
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
