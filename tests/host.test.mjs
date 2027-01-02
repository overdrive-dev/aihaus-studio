import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { recordTestEnd, testQueue, withQueueState } from "../src/runtime/gates.mjs";
import { heavyRun } from "../src/runtime/heavy-run.mjs";
import { manageHold, recheckHolds } from "../src/runtime/holds.mjs";
import { admitHost, checkHostCapacity, hostLimits, hostUsage, measureHost, sampleHost } from "../src/runtime/host-limits.mjs";
import { localOwner, pidAlive, readJson, withFileLock, writeJsonAtomic } from "../src/runtime/state-file.mjs";

const limits = hostLimits();
const cli = path.resolve(import.meta.dirname, "../bin/aihaus-studio.mjs");
const nodeVersion = `"${process.execPath}" -v`;
const iso = (ms) => new Date(ms).toISOString();
const disk = (gb) => ({ bavail: BigInt(gb), bsize: 1024n ** 3n });
const counter = (at, cpu = 40, ram = 40) => ({ at, cpu: [[at * cpu, 0, 0, at * (100 - cpu), 0]], ram, total_bytes: 32 * 1024 ** 3 });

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
  const example = JSON.parse(readFileSync(new URL("../setup/templates/agency-profile.example.json", import.meta.url)));
  assert.deepEqual(hostLimits(example), limits);
  assert.deepEqual(example.host_limits.reviewer_cost, limits.reviewer_cost);
  assert.equal(limits.max_workers, null);
  assert.equal(limits.max_heavy_tests, 1);
  assert.deepEqual(limits.worker_cost, { cpu: 5, ram: 4 });
  assert.deepEqual(limits.reviewer_cost, { cpu: 5, ram: 1 });
  const costs = (reviewer_cost) => hostLimits({ host_limits: { worker_cost: { cpu: 7, ram: 6 }, reviewer_cost } });
  assert.deepEqual(costs().reviewer_cost, { cpu: 7, ram: 1 });
  assert.deepEqual(costs({ ram: 2 }).reviewer_cost, { cpu: 7, ram: 2 });
  assert.deepEqual(costs({ cpu: 9 }).reviewer_cost, { cpu: 9, ram: 1 });
  for (const invalid of [null, [], { cpu: 0 }, { ram: 101 }, { ram: "1" }, { extra: 1 }]) {
    assert.throws(() => costs(invalid), /reviewer_cost/);
  }
  assert.deepEqual(hostLimits({ host_limits: { heavy_cost: { cpu: 8 } } }).heavy_cost, { cpu: 8, ram: 10 });
  for (const [key, value] of Object.entries({
    max_cpu_percent: 101, max_ram_percent: "80", resume_percent: 101, worker_cost: { ram: 0 },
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
  assert.equal((await checkHostCapacity({ ...opts, reserve: "worker" })).reason, "test_waiting");
  queue("complete", { seq: jobs[0] });
  assert.equal((await claim(jobs[1])).job.seq, jobs[1]);
  assert.equal((await checkHostCapacity(opts)).reason, "test_running");
});

test("revisor durante teste compartilha os limites de worker e espera a reserva anterior vencer", async (t) => {
  const { opts, read, queue, advance } = fixture(t);
  const sample = (ram) => () => ({ ...counter(opts.now(), 40, ram), total_bytes: 20 * 1024 ** 3 });
  const review = (extra) => checkHostCapacity({ ...opts, reserve: "reviewer", sample: sample(40), ...extra });
  assert.ok((await checkHostCapacity({ ...opts, reserve: "worker" })).ok);
  assert.equal(read().workers[0].kind, "worker");
  withQueueState(opts, (state) => { delete state.workers[0].kind; }); // Estado anterior.
  const seq = queue("enqueue", { small: true }).job.seq;
  assert.equal((await checkHostCapacity({ ...opts, seq })).job.seq, seq);
  assert.equal((await review({ statfs: () => disk(9) })).reason, "disk_low");
  assert.equal((await review({ repo: opts.cwd })).reason, "worktree_count_unavailable");
  assert.equal((await review({ limits: { ...limits, max_workers: 1 } })).reason, "count_limit");
  assert.equal((await review()).reason, "reviewer_reserved");
  advance(90_000);
  const denied = await review({ sample: sample(85) });
  assert.equal(denied.reason, "ram_reservation");
  assert.equal(denied.projected_ram_percent, 91); // 85 + 5 do pequeno legado + 1 do revisor.
  const pair = await Promise.all([review({ sample: sample(84) }), review({ sample: sample(84) })]);
  assert.deepEqual(pair.map((r) => r.reason).sort(), ["reviewer_reserved", undefined]);
  const reviewer = read().workers[0];
  assert.equal(reviewer.kind, "reviewer");
  assert.equal(reviewer.reserve.ram, 1);
  assert.equal(Date.parse(reviewer.expires_at) - opts.now(), 240_000);
  assert.equal((await checkHostCapacity({ ...opts, reserve: "worker" })).reason, "reviewer_reserved");
  advance(120_000);
  assert.equal((await review()).reason, "reviewer_reserved");
  advance(119_999);
  assert.equal((await review()).reason, "reviewer_reserved");
  advance(1);
  assert.equal((await review()).reason, "reviewer_reserved");
  advance(60_000);
  assert.ok((await review()).ok);
  assert.equal(read().workers.length, 1);
  queue("complete", { seq });
  assert.ok((await review()).ok);
  assert.equal(Date.parse(read().workers[0].expires_at) - opts.now(), 240_000);
  assert.equal(Date.parse(read().workers[1].expires_at) - opts.now(), 240_000);
  advance(240_000);
  assert.ok((await checkHostCapacity({ ...opts, reserve: "worker", sample: sample(89) })).ok);
  advance(90_000);
  assert.ok((await review({ sample: sample(89) })).ok);
});

test("worker durante pequeno soma partida, declaração e custo próprio até o limite exato", () => {
  const config = hostLimits({ host_limits: { worker_cost: { ram: 5, cpu: 7 }, worker_ram_percent: 89 } });
  const job = { lane: "heavy", status: "running", small: true, memory_mb: 768,
    admitted_at: iso(0), reserve: { ...config.heavy_cost, expires_at: iso(90_000) } };
  const check = (ram, at = 60_000, sample = {}) => admitHost({ jobs: [job], samples: [counter(at - 60_000)] }, at, {
    kind: "worker", reserve: "worker", limits: config, current: { ...counter(at, 40, ram), total_bytes: 16 * 1024 ** 3, ...sample },
  });
  assert.deepEqual(check(69.3125).reserve, { ram: 5, cpu: 7, expires_at: iso(300_000) });
  assert.equal(check(69.4375).projected_ram_percent, 89.125);
  assert.equal(check(70).reason, "ram_reservation");
  assert.equal(check(null).reason, "ram_unavailable");
  assert.equal(check(40, 60_000, { total_bytes: 0 }).reason, "ram_unavailable");
  assert.equal(check(40, 60_000, { cpu: null }).reason, "unmeasured_serial");
  assert.equal(check(40, 60_000, counter(60_000, 61)).metric, "cpu");
  assert.ok(check(79.3125, 90_000).ok);
  assert.equal(check(80, 90_000).reason, "ram_reservation");
});

test("worker reserva a vaga compartilhada por 240 s e exige nova leitura mesmo após limpeza por outra consulta", async (t) => {
  const { opts, queue, advance, read } = fixture(t);
  const seq = queue("enqueue").job.seq;
  assert.ok((await checkHostCapacity({ ...opts, seq })).job);
  const start = opts.now();
  const check = (reserve, at = opts.now()) => checkHostCapacity({ ...opts, reserve, sample: () => counter(at) });
  assert.equal((await checkHostCapacity({ ...opts, reserve: "worker", statfs: () => disk(9) })).reason, "disk_low");
  assert.equal((await checkHostCapacity({ ...opts, reserve: "worker", repo: opts.cwd })).reason, "worktree_count_unavailable");
  assert.ok((await check("worker")).ok);
  assert.equal(read().workers[0].expires_at, iso(start + 240_000));
  advance(150_000);
  assert.equal((await check("reviewer")).reason, "reviewer_reserved");
  advance(89_999);
  assert.equal((await check("worker")).reason, "reviewer_reserved");
  advance(1);
  queue("status");
  assert.deepEqual(read().workers, []);
  assert.equal((await check("reviewer", opts.now() - 1)).reason, "reviewer_reserved");
  assert.ok((await check("reviewer")).ok);
  assert.equal((await check("worker")).reason, "reviewer_reserved");
});

test("rodízio dá a próxima vaga a quem esperou e libera a vez abandonada", async (t) => {
  for (const first of ["worker", "reviewer"]) {
    const other = first === "worker" ? "reviewer" : "worker";
    const { opts, queue, advance } = fixture(t, { limits: { ...limits, max_workers: 1 } });
    const { seq } = queue("enqueue", { owner: localOwner }).job;
    queue("claim");
    const check = (reserve) => checkHostCapacity({ ...opts, reserve });
    assert.ok((await check(first)).ok);
    for (const next of [other, first]) {
      queue("heartbeat", { seq });
      advance(120_000);
      assert.equal((await check(next)).reason, "count_limit");
      advance(120_000);
      queue("status");
      assert.equal((await check(next === first ? other : first)).reason, "reviewer_reserved");
      assert.ok((await check(next)).ok);
    }
    advance(120_000);
    assert.equal((await check(other)).reason, "count_limit");
    advance(120_000);
    assert.equal((await check(first)).reason, "reviewer_reserved");
    advance(other === "reviewer" ? 120_000 : 60_000);
    assert.ok((await check(first)).ok);
  }
});

test("consultas raras recuperam RAM pelas leituras que a guarda gravou, sem renovar a janela da CPU", async (t) => {
  for (const seconds of [200, 240, 300]) {
    const { opts, queue, advance, read } = fixture(t, { limits: { ...limits, max_ram_percent: 88, small_ram_percent: 89 } });
    const seq = queue("enqueue", { owner: localOwner }).job.seq;
    assert.ok((await checkHostCapacity({ ...opts, seq })).job);
    const start = opts.now();
    let entries = 0;
    for (let i = 1; i <= 19; i++) {
      advance(start + i * seconds * 1000 - opts.now());
      assert.equal(queue("heartbeat", { seq }).job.status, "running");
      const result = await checkHostCapacity({ ...opts, reserve: "worker",
        sample: () => counter(opts.now(), 40, i === 1 ? 91 : 85) });
      if (result.ok) entries++;
      if (i === 2) assert.equal(read().holds[0].status, "active");
      if (i === 3) {
        assert.equal(result.cpu_window_seconds, 15);
        assert.equal(read().holds[0].status, "released");
      }
    }
    assert.equal(entries, seconds === 200 ? 9 : 17);
  }
});

test("pesado declarado não volta a somar a memória que a guarda já observa", async (t) => {
  for (const reserve of ["worker", "reviewer"]) {
    const { opts, queue, advance, read } = fixture(t);
    const seq = queue("enqueue", { memory_mb: 4096 }).job.seq;
    assert.ok((await checkHostCapacity({ ...opts, seq })).job);
    assert.equal(read().jobs[0].memory_mb, undefined);
    withQueueState(opts, (state) => { state.jobs[0].memory_mb = 4096; }); // Estado anterior.
    advance(240_000);
    const sample = () => ({ ...counter(opts.now(), 40, 85), total_bytes: 28 * 1024 ** 3 });
    assert.ok((await checkHostCapacity({ ...opts, reserve, sample })).ok);
  }
});

test("um revisor a cada cinco minutos consegue a vaga contra workers a cada minuto", async (t) => {
  const { opts, queue, advance } = fixture(t);
  const seq = queue("enqueue", { owner: localOwner }).job.seq;
  assert.ok((await checkHostCapacity({ ...opts, seq })).job);
  const entries = { worker: 0, reviewer: 0 };
  for (let i = 0; i < 60; i++) {
    queue("heartbeat", { seq });
    for (const reserve of i % 5 ? ["worker"] : ["worker", "reviewer"]) {
      if ((await checkHostCapacity({ ...opts, reserve })).ok) entries[reserve]++;
    }
    advance(60_000);
  }
  assert.deepEqual(entries, { worker: 8, reviewer: 4 });
});

test("a vez vale só para a reserva que terminou e sai na tentativa do beneficiado", async (t) => {
  const { opts, queue, advance, read } = fixture(t);
  queue("enqueue");
  queue("claim");
  const check = (reserve) => checkHostCapacity({ ...opts, reserve });
  assert.ok((await check("worker")).ok);
  assert.equal((await check("reviewer")).reason, "reviewer_reserved");
  advance(240_000);
  withQueueState(opts, (state) => { state.jobs[0].next_turn.end--; });
  assert.ok((await check("worker")).ok);
  assert.equal((await check("reviewer")).reason, "reviewer_reserved");
  advance(240_000);
  assert.ok((await check("reviewer")).ok);
  assert.equal(read().jobs[0].next_turn, undefined);
});

test("pequeno que não cabe cede a vaga e recupera a ordem assim que couber", async (t) => {
  const { opts, queue, advance } = fixture(t, { limits: { ...limits, max_ram_percent: 88, small_ram_percent: 89 } });
  const add = (memory_mb) => queue("enqueue", { small: true, memory_mb }).job.seq;
  const first = add(1024), second = add(256), third = add(128);
  const claim = (seq, ram) => checkHostCapacity({ ...opts, seq,
    sample: () => ({ ...counter(opts.now(), 40, ram), total_bytes: 16 * 1024 ** 3 }) });
  assert.equal((await claim(first, 88)).reason, "ram_reservation");
  assert.equal((await claim(third, 88)).reason, "not_next");
  assert.equal((await claim(second, 88)).job.seq, second);
  queue("complete", { seq: second });
  advance(90_000);
  assert.equal((await claim(third, 85.75)).reason, "not_next");
  assert.equal((await claim(first, 85.75)).job.seq, first);
});

test("seleção dos pequenos soma a reserva vigente ao avaliar quem cabe", async (t) => {
  const { opts, queue } = fixture(t);
  assert.ok((await checkHostCapacity({ ...opts, reserve: "reviewer" })).ok);
  const first = queue("enqueue", { small: true, memory_mb: 1024 }).job.seq;
  const second = queue("enqueue", { small: true, memory_mb: 256 }).job.seq;
  const claim = (seq) => checkHostCapacity({ ...opts, seq,
    sample: () => ({ ...counter(opts.now(), 40, 85), total_bytes: 16 * 1024 ** 3 }) });
  assert.equal((await claim(first)).projected_ram_percent, 92.25);
  assert.equal((await claim(second)).job.seq, second);
});

test("pequeno só parte se declaração e reservas couberem até o teto de aborto", async (t) => {
  const { opts, queue, advance } = fixture(t, { limits: { ...limits, small_ram_percent: 89 } });
  const seq = queue("enqueue", { memory_mb: 768, small: true }).job.seq;
  const check = (ram, total_bytes = 16 * 1024 ** 3) => checkHostCapacity({ ...opts, seq,
    sample: () => ({ ...counter(opts.now(), 40, ram), total_bytes }) });
  assert.equal((await check(88)).projected_ram_percent, 92.6875);
  assert.equal((await check(87, 0)).reason, "ram_unavailable");
  assert.ok((await checkHostCapacity({ ...opts, reserve: "reviewer" })).ok);
  assert.equal((await check(87.3125)).projected_ram_percent, 93);
  advance(240_000);
  assert.equal((await check(87.3125)).job.seq, seq);
});

test("claim direto inicia a contagem da partida do pesado", (t) => {
  const { opts, queue, advance, read } = fixture(t);
  queue("enqueue");
  advance(30_000);
  assert.equal(queue("claim").job.admitted_at, iso(opts.now()));
  advance(240_000);
  assert.ok(admitHost({ ...read(), samples: [counter(opts.now() - 60_000)] }, opts.now(),
    { limits, kind: "worker", reserve: "worker", current: counter(opts.now(), 40, 86) }).ok);
});

test("pedido sem prazo para uma janela inteira não impede despacho perto do teto", () => {
  const now = 30 * 60_000;
  const jobs = [{ lane: "heavy", status: "queued", created_at: iso(0), deadline: now + 60_000 }];
  const result = admitHost({ jobs }, now, { kind: "worker", reserve: "worker", limits, current: counter(now, 40, 76) });
  assert.ok(result.ok);
});

test("measureHost não grava nem recupera RAM com uma leitura vencida", async (t) => {
  const { opts, hold, advance, read } = fixture(t);
  hold("set", { reason: "capacity_high", metric: "ram" });
  await measureHost(opts);
  advance(130_000);
  const before = read();
  await measureHost({ ...opts, sample: () => counter(opts.now() - 60_001) });
  assert.deepEqual(read().samples, before.samples);
  assert.deepEqual(read().holds, before.holds);
});

test("admissão recusa RAM vencida ou futura antes de recuperar um bloqueio", () => {
  const state = { jobs: [], samples: [counter(0)] };
  const check = (at) => admitHost(state, 120_000, { limits, current: counter(at) });
  admitHost(state, 0, { limits, current: counter(0, 40, 91) });
  admitHost(state, 1, { limits, current: counter(1) });
  for (const at of [59_999, 120_001, NaN]) assert.equal(check(at).reason, "ram_unavailable");
  assert.equal(state.holds[0].ram_checked_at, 1);
  assert.equal(check(60_000).reason, "capacity_high");
  assert.ok(check(60_001).ok);
});

test("partida do pesado conta uma vez até a leitura de 240 s e respeita a recuperação de RAM", () => {
  const job = { lane: "heavy", status: "running", admitted_at: iso(0), reserve: { ...limits.heavy_cost, expires_at: iso(90_000) } };
  const state = { jobs: [job] };
  const check = (at, ram) => {
    state.samples = [counter(at - 60_000)];
    return admitHost(state, at, { kind: "worker", reserve: "worker", limits, current: counter(at, 40, ram) });
  };
  assert.ok(check(0, 76).ok);
  assert.equal(check(90_000, 77).projected_ram_percent, 91);
  assert.equal(check(239_999, 77).reason, "ram_reservation");
  assert.ok(check(240_000, 86).ok);
  assert.equal(check(241_000, 76).reason, "capacity_high"); // 76 + 4 atinge o teto do pesado.
  assert.equal(check(241_001, 79).reason, "capacity_high");
  assert.ok(check(301_000, 79).ok);
});

test("só o worker prevê a partida do pesado até comprovar os 240 s", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  for (const admitted_at of [undefined, null, "inválido", 0, "0", iso(now - 239_999)]) {
    const job = { lane: "heavy", status: "running" };
    if (admitted_at !== undefined) job.admitted_at = admitted_at;
    const check = (reserve) => admitHost({ jobs: [job], samples: [counter(now - 60_000)] }, now, {
      kind: "worker", reserve, limits, current: counter(now, 40, 80),
    });
    assert.equal(check("worker").projected_ram_percent, 94);
    assert.ok(check("reviewer").ok);
  }
});

test("recuperação só do pequeno não barra o worker no teto do pesado", () => {
  const hold = { id: "h", status: "active", reason: "capacity_high", scope: "all", resource: { metric: "ram" },
    ram_since: { small: null }, created_at: iso(300_000), waiting: [] };
  const state = { jobs: [{ lane: "heavy", status: "running", admitted_at: iso(0) }], holds: [hold], samples: [counter(240_000)] };
  assert.ok(admitHost(state, 300_000, { kind: "worker", reserve: "worker", limits, current: counter(300_000, 40, 76) }).ok);
  assert.deepEqual(hold.ram_since, { small: 300_000 });
});

test("revisor mantém 17 de 19 entradas durante o pesado com cinco minutos sem leituras entre pedidos", async (t) => {
  const config = hostLimits({ host_limits: { max_cpu_percent: 85, max_ram_percent: 88, small_ram_percent: 89, reviewer_cost: { ram: 2 } } });
  const { opts, queue, advance } = fixture(t, { limits: config });
  const seq = queue("enqueue", { owner: localOwner }).job.seq;
  assert.ok((await checkHostCapacity({ ...opts, seq })).job);
  const start = opts.now();
  let admitted = 0;
  for (let i = 1; i <= 19; i++) {
    advance(start + i * 300_000 - opts.now());
    assert.equal(queue("heartbeat", { seq }).job.status, "running");
    const ram = i <= 2 ? 89 : 86 + i % 2;
    const result = await checkHostCapacity({ ...opts, reserve: "reviewer", sample: () => counter(opts.now(), 40, ram) });
    if (result.ok) admitted++;
  }
  assert.equal(admitted, 17);
});

test("sem teste na concessão, revisor mantém 240 s independentemente da janela de CPU", () => {
  for (const cpu_window_seconds of [30, 60, 120]) {
    const check = (reserve) => admitHost({ jobs: [], samples: [counter(0)] }, 60_000, {
      kind: "worker", reserve, limits: { ...limits, cpu_window_seconds }, current: counter(60_000),
    });
    const worker = check("worker").reserve;
    assert.deepEqual(worker, { cpu: 5, ram: 4, expires_at: iso(60_000 + (cpu_window_seconds + 30) * 1000) });
    assert.deepEqual(check("reviewer").reserve, { cpu: 5, ram: 1, expires_at: iso(300_000) });
  }
});

test("revisor com partida de 3 min antes do pequeno em host de 28 GiB", () => {
  const total_bytes = 28 * 1024 ** 3;
  for (const memory_mb of [768, 1024]) for (const cost of [1, 2]) {
    const aborted = [];
    for (let base = 85; base <= 88; base += 0.5) {
      const state = { jobs: [], samples: [counter(-60_000)] };
      const current = { ...counter(0, 40, base), total_bytes };
      const { reserve } = admitHost(state, 0, { limits, current, kind: "worker", reserve: "reviewer" });
      state.workers = [{ kind: "reviewer", admitted_at: iso(0), reserve, expires_at: reserve.expires_at }];
      state.jobs.push({ seq: 1, lane: "heavy", status: "queued", created_at: iso(60_000), small: true, memory_mb });
      // O pequeno permanece em execução até o revisor aparecer na RAM.
      for (let now = 60_000; now <= 240_000; now += 5000) {
        state.samples = [counter(now - 60_000)];
        const sample = { ...counter(now, 40, base + (now >= 180_000 ? cost : 0)), total_bytes };
        const result = admitHost(state, now, { limits, current: sample, small: true, memoryMb: memory_mb });
        if (base === 85) assert.ok(result.ok);
        if (!result.ok) continue;
        const peak = base + cost + 100 * memory_mb * 1024 ** 2 / total_bytes;
        if (peak > limits.abort_ram_percent) aborted.push(base);
        break;
      }
    }
    // A base não aborta. O único limite aceito é 86,5% com 1024 MiB e uso real de 2 pontos.
    const allowed = memory_mb === 1024 && cost === 2 ? [86.5] : [];
    if (aborted.length) assert.deepEqual(aborted, allowed, `memória=${memory_mb} uso=${cost}`);
  }
});

test("custo personalizado do revisor vale com e sem teste, sem recalcular reservas antigas", () => {
  const config = hostLimits({ host_limits: { reviewer_cost: { cpu: 9, ram: 2 } } });
  const expires_at = iso(240_000);
  const legacy = { kind: "reviewer", admitted_at: iso(0), expires_at, reserve: { cpu: 5, ram: 4, expires_at } };
  const state = { jobs: [], workers: [legacy] };
  const check = (now, ram) => {
    state.samples = [counter(now - 60_000)];
    return admitHost(state, now, { limits: config, kind: "worker", reserve: "reviewer", current: counter(now, 40, ram) });
  };
  assert.equal(check(100_000, 86).reason, "capacity_high");
  assert.deepEqual(check(100_000, 85).reserve, { cpu: 9, ram: 2, expires_at: iso(340_000) });
  state.jobs.push({ lane: "heavy", status: "running" });
  assert.equal(check(239_999, 88).reason, "reviewer_reserved");
  assert.deepEqual(check(240_000, 88).reserve, { cpu: 9, ram: 2, expires_at: iso(480_000) });
  assert.equal(check(240_000, 88.1).reason, "ram_reservation");
});

test("revisor com teste exige medição, respeita CPU, holds e custo configurado", () => {
  const check = (current, state = {}, config = {}) => admitHost({
    jobs: [{ lane: "heavy", status: "running" }], samples: [counter(0)], ...state,
  }, 60_000, { kind: "worker", reserve: "reviewer", current, limits: { ...limits, ...config } });
  assert.equal(check(counter(60_000, 40, null)).reason, "ram_unavailable");
  assert.equal(check({ ...counter(60_000), cpu: null }).reason, "unmeasured_serial");
  assert.equal(check(counter(60_000, 81)).metric, "cpu");
  const reserve = { cpu: 5, ram: 4, expires_at: iso(61_000) };
  assert.equal(check(counter(60_000, 76), { jobs: [{ lane: "heavy", status: "running", reserve }] }).metric, "cpu");
  for (const metric of ["cpu", "ram"]) {
    const hold = { id: "h", status: "active", scope: "all", reason: "capacity_high",
      resource: { metric }, created_at: iso(59_000), waiting: [] };
    assert.equal(check(counter(60_000), { holds: [hold] }).id, "h");
  }
  assert.ok(check(counter(60_000, 40, 89)).ok);
  assert.equal(check(counter(60_000, 40, 89.1)).reason, "ram_reservation");
  const config = { reviewer_cost: { ram: 6, cpu: 5 }, worker_ram_percent: 89 };
  assert.ok(check(counter(60_000, 80, 83), {}, config).ok);
  assert.equal(check(counter(60_000, 80, 83.1), {}, config).reason, "ram_reservation");
});

for (const reserve of ["worker", "reviewer"]) test(reserve + " respeita a janela vigente sem gastar a preferência do pesado durante um pequeno", () => {
  const heavy = { lane: "heavy", seq: 1, status: "queued", created_at: iso(0) };
  const small = { lane: "heavy", seq: 2, status: "running", small: true };
  const state = { jobs: [heavy, small] };
  const review = (minute) => {
    const now = minute * 60_000;
    state.samples = [counter(now - 60_000)];
    const current = { ...counter(now, 40, 81), total_bytes: 20 * 1024 ** 3 };
    return admitHost(state, now, { kind: "worker", reserve, limits, current });
  };
  assert.equal(review(1).reason, "test_waiting");
  assert.equal(review(30).reason, "test_waiting");
  assert.equal(heavy.preference_used, undefined);
  small.status = "completed";
  assert.equal(review(65).reason, "test_waiting");
  assert.equal(state.worker_preference.until, 95 * 60_000);
  state.jobs.push({ lane: "heavy", seq: 3, status: "running", small: true });
  assert.equal(review(94).reason, "test_waiting");
  assert.equal(review(95).reason, "test_waiting");
  heavy.deadline = 95 * 60_000 - 1;
  assert.ok(review(95).ok);
  delete heavy.deadline;
  heavy.small = true;
  assert.ok(review(96).ok);
});

test("revisor conta a declaração inteira do pequeno mesmo após vencer a reserva de partida", async (t) => {
  const { opts, queue, advance, read } = fixture(t);
  const seq = queue("enqueue", { small: true, memory_mb: 1024 }).job.seq;
  assert.ok((await checkHostCapacity({ ...opts, seq })).job);
  advance(100_000);
  assert.equal(read().jobs[0].memory_mb, 1024);
  const review = (ram, total_bytes = 16 * 1024 ** 3) => checkHostCapacity({ ...opts, reserve: "reviewer",
    sample: () => ({ ...counter(opts.now(), 40, ram), total_bytes }) });
  assert.equal((await review(83)).projected_ram_percent, 90.25);
  assert.equal((await review(83, 0)).reason, "ram_unavailable");
  assert.ok((await review(82.75)).ok);
});

test("pequeno legado ou com memória inválida reserva o teto configurado", () => {
  const job = { lane: "heavy", status: "running", small: true };
  const state = { jobs: [job], samples: [counter(0)] };
  const review = (total_bytes) => admitHost(state, 60_000, { kind: "worker", reserve: "reviewer",
    limits: { ...limits, small_max_mb: 512 }, current: { ...counter(60_000, 40, 87), total_bytes } });
  for (const mb of [undefined, null, 0, -1, 1.5, "256", Number.MAX_SAFE_INTEGER + 1]) {
    if (mb !== undefined) job.memory_mb = mb;
    assert.equal(review(16 * 1024 ** 3).projected_ram_percent, 91.125);
    assert.equal(review().reason, "ram_unavailable");
  }
  job.memory_mb = 256;
  assert.ok(review(16 * 1024 ** 3).ok);
});

test("revisor atrasado aparece antes da próxima reserva e exige RAM lida após o vencimento", async (t) => {
  const { opts, queue, advance, read } = fixture(t);
  const seq = queue("enqueue").job.seq;
  assert.ok((await checkHostCapacity({ ...opts, seq })).job);
  advance(90_000);
  const start = opts.now();
  const review = (at = opts.now()) => checkHostCapacity({ ...opts, reserve: "reviewer",
    sample: () => counter(at, 40, at < start + 180_000 ? 76 : 90) });
  assert.ok((await review()).ok);
  advance(90_000);
  assert.equal((await review()).reason, "reviewer_reserved");
  const stale = opts.now();
  withQueueState(opts, (state) => { state.last_reviewer_end = start + 301_000; });
  advance(150_000);
  queue("status"); // Outra consulta já descartou a primeira reserva.
  assert.equal(read().workers.length, 0);
  assert.equal(read().last_reviewer_end, opts.now());
  assert.equal((await review(stale)).reason, "reviewer_reserved");
  assert.equal((await review()).metric, "ram");
});

test("fila descarta horário inválido do último revisor e tolera até um minuto de avanço", (t) => {
  const { opts, queue, read } = fixture(t);
  for (const end of [opts.now() + 60_000, opts.now() + 60_001, "inválido", null]) {
    withQueueState(opts, (state) => { state.last_reviewer_end = end; });
    queue("status");
    assert.equal(read().last_reviewer_end, end === opts.now() + 60_000 ? end : undefined);
  }
});

test("a hora da amostra precede a leitura da RAM mesmo se a coleta cruzar o vencimento", () => {
  let now = 239_999;
  const system = { totalmem: () => 100, freemem: () => 14, cpus: () => {
    now++;
    return [{ times: { user: 40, nice: 0, sys: 0, idle: 60, irq: 0 } }];
  } };
  const current = sampleHost({ system, platform: "linux", now: () => now });
  assert.equal(current.total_bytes, 100);
  assert.equal(current.at, 239_999);
  const state = { jobs: [{ lane: "heavy", status: "running" }], samples: [{ ...counter(0), at: 180_000 }], last_reviewer_end: now };
  const review = (at) => admitHost(state, now, { kind: "worker", reserve: "reviewer", limits, current: { ...current, at } });
  assert.equal(review(current.at).reason, "reviewer_reserved");
  assert.ok(review(now).ok);
  state.last_reviewer_end = now + 60_000;
  assert.equal(review(now).reason, "reviewer_reserved");
  state.last_reviewer_end++;
  assert.ok(review(now).ok);
});

test("reservas inválidas não apagam vizinhas válidas nem contaminam a projeção do revisor", async (t) => {
  const { opts, queue, read } = fixture(t);
  const start = opts.now();
  const entry = (duration, cost = { cpu: 5, ram: 4 }) => {
    const expires_at = iso(start + duration);
    return { admitted_at: iso(start), expires_at, reserve: { ...cost, expires_at } };
  };
  const valid = entry(90_000);
  const seq = queue("enqueue").job.seq;
  queue("claim");
  withQueueState(opts, (s) => {
    Object.assign(s.jobs[0], entry(150_001));
    s.samples = [counter(0)];
    s.workers = [null, entry(90_000, { cpu: 1 }), entry(90_000, { ram: 1 }), valid,
      entry(90_000, { cpu: -5, ram: 1 }), entry(90_000, { cpu: 5, ram: -20 }),
      entry(150_001), { ...entry(239_999), kind: "worker" }, { ...entry(240_001), kind: "reviewer" },
      { ...valid, expires_at: iso(start + 999_999) }];
  });
  const review = () => checkHostCapacity({ ...opts, reserve: "reviewer", sample: () => counter(start, 40, 76) });
  assert.equal((await review()).reason, "reviewer_reserved");
  assert.deepEqual(read().workers, [valid]);
  assert.equal(read().jobs.find((j) => j.seq === seq).reserve, undefined);
  withQueueState(opts, (s) => { s.workers = {}; });
  assert.ok((await review()).ok);
});

test("limite opcional de workers e vencimento da reserva sem teste em execução", async (t) => {
  const { opts, advance, read, queue } = fixture(t, { limits: { ...limits, max_workers: 1 } });
  const worker = () => checkHostCapacity({ ...opts, reserve: "worker" });
  assert.ok((await worker()).reserve);
  assert.equal((await worker()).reason, "count_limit");
  advance(90_000);
  assert.ok((await worker()).reserve);
  assert.equal(read().last_reviewer_end, undefined);
  queue("enqueue");
  advance(90_000);
  assert.equal(queue("status").queued_count, 1);
  assert.equal(read().last_reviewer_end, undefined);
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
  for (const seq of [foreign, legacy]) assert.equal(job(seq).cancelled_reason, "owner_dead");
  assert.equal(job(child).status, "running");
  assert.equal(job(live).status, "queued");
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
  assert.deepEqual(run(3, ...guard, "--profile", profile, "--reserve", "reviewer"), legacy);
  run(2, ...guard, "--reserve", "reviewer");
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

test("CPU recupera com a média da janela abaixo do teto, ignorando o antigo resume_percent", async (t) => {
  for (const cpu of [78, 79.99, 80, 80.01]) {
    const { opts, hold } = fixture(t, { limits: hostLimits({ host_limits: { resume_percent: 70 } }) });
    assert.deepEqual(opts.limits.warnings, ["resume_percent_ignored"]);
    hold("set", { reason: "capacity_high", metric: "cpu" });
    const result = await checkHostCapacity({ ...opts, recheck: true, sample: () => counter(opts.now(), cpu) });
    assert.equal(result.cpu_window_seconds, 60);
    assert.equal(result.holds[0].status, cpu < 80 ? "released" : "active");
  }
  for (const burst of [0, 2, 5]) {
    const samples = [counter(0)];
    let sum = 0;
    for (let i = 0; i < 6; i++) {
      sum += i === burst ? 100 : 70;
      samples.push(counter((i + 1) * 10_000, sum / (i + 1)));
    }
    const current = samples.pop();
    const { opts, hold } = fixture(t);
    hold("set", { reason: "capacity_high", metric: "cpu" });
    withQueueState(opts, (state) => {
      state.samples = samples;
      state.holds[0].created_at = iso(0);
      const result = admitHost(state, current.at, { limits, current });
      assert.equal(result.cpu_percent, 75);
      assert.equal(result.ok, true);
      assert.equal(state.holds[0].status, "released");
    });
  }
  for (const at of [59_999, 60_000, 60_001]) {
    assert.equal(hostUsage([counter(0)], counter(at, 79), limits, true).recovered, at >= 60_000);
  }
});

test("sem CPU por uma janela inteira, só o histórico de RAM baixa libera o hold", async (t) => {
  const { opts, hold, advance, read } = fixture(t);
  hold("set", { reason: "capacity_high", metric: "cpu" });
  const sample = (at, ram = 75) => ({ at, cpu: null, ram });
  const check = () => checkHostCapacity({ ...opts, sample: () => sample(opts.now()) });
  assert.equal((await check()).ok, false);
  advance(59_999);
  assert.equal((await check()).ok, false);
  advance(1);
  assert.equal((await check()).ok, true);
  assert.equal(read().holds[0].status, "released");
  for (const bad of [counter(30_000), sample(30_000, null), sample(30_000, 80)]) {
    assert.equal(hostUsage([sample(0), bad], sample(60_000), limits, true).recovered, false);
  }
  assert.equal(hostUsage([counter(0)], sample(60_000), limits, true).recovered, false);
  assert.equal(hostUsage([sample(0)], sample(59_999), limits, true).recovered, false);
  assert.equal(hostUsage([sample(0), sample(30_000)], counter(60_000), limits, true).recovered, false);
  assert.equal(hostUsage([sample(0)], sample(60_000, 80), limits, true).recovered, false);
  assert.equal(hostUsage([sample(0)], sample(60_000, null), limits, true).recovered, false);
  hold("set", { reason: "capacity_high", metric: "ram", session: "one" });
  opts.sample = () => counter(opts.now(), 75, null);
  assert.equal((await checkHostCapacity({ ...opts, recheck: true })).holds.at(-1).status, "active");
  assert.equal((await checkHostCapacity(opts)).ok, false);
});

test("a leitura boa de CPU entre duas falhas conta mesmo dentro dos 10 s", async (t) => {
  const { opts, hold, advance, read } = fixture(t);
  hold("set", { reason: "capacity_high", metric: "cpu" });
  const missing = () => ({ at: opts.now(), cpu: null, ram: 40 });
  const check = () => checkHostCapacity({ ...opts, sample: missing });
  await check();
  advance(30_000);
  await check();
  advance(5_000);
  await measureHost({ ...opts, deadline: opts.now() });
  advance(25_000);
  assert.equal((await check()).metric, "cpu");
  assert.equal(read().holds[0].status, "active");
  advance(60_000);
  assert.equal((await check()).ok, true);
});

test("a morte forçada do heavy-run encerra o teste antes de reutilizar a vaga", async (t) => {
  const { cwd, read, args, options, run } = cliFixture(t);
  const ready = path.join(cwd, "ready");
  writeFileSync(path.join(cwd, "child.cjs"), [
    'const fs = require("node:fs")',
    'fs.writeFileSync("ready", String(process.pid))',
    'setInterval(() => { if (fs.existsSync("stop")) process.exit() }, 100)',
    'setTimeout(() => process.exit(), 30000)',
  ].join("\n"));
  const wrapper = spawn(process.execPath, args("heavy-run", "--command", '"' + process.execPath + '" child.cjs'), { ...options, stdio: "ignore" });
  const done = once(wrapper, "exit");
  try {
    for (let i = 0; i < 200 && (!existsSync(ready) || !read().jobs[0].owner.child_pid); i++) await sleep(50);
    const pid = Number(readFileSync(ready));
    const job = read().jobs[0];
    assert.equal(job.owner.pid, wrapper.pid);
    assert.ok(job.owner.child_pid);
    wrapper.kill("SIGKILL");
    await done;
    for (let n = 0; n < 60 && (pidAlive(pid) || pidAlive(job.owner.child_pid)); n++) await sleep(50);
    assert.equal(pidAlive(pid), false);
    assert.equal(pidAlive(job.owner.child_pid), false);
    assert.equal(run(0, "heavy-run", "--command", nodeVersion), process.version);
    assert.equal(read().jobs[0].cancelled_reason, "owner_dead");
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

test("recuo do relógio não torna válida uma reserva com vencimentos divergentes", async (t) => {
  const { opts, queue, advance, read } = fixture(t);
  assert.ok((await checkHostCapacity({ ...opts, reserve: "worker" })).ok);
  withQueueState(opts, (state) => {
    const valid = state.workers[0];
    state.workers.push({ ...valid, expires_at: iso(Date.parse(valid.expires_at) + 1) });
  });
  advance(-60_001);
  queue("status");
  assert.equal(read().workers.length, 1);
  assert.equal(read().workers[0].expires_at, iso(opts.now() + 90_000));
});

test("recuo do relógio descarta amostras futuras e preserva reservas por no máximo uma duração original", async (t) => {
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
  assert.equal(state.workers.length, 1);
  assert.ok(state.jobs[0].reserve);
  advance(-90_000);
  queue("status");
  assert.equal(read().workers.length, 1);
  assert.ok(read().jobs[0].reserve);
  advance(-1);
  queue("status");
  assert.equal(read().workers[0].expires_at, iso(opts.now() + 90_000));
  assert.equal(read().jobs[0].reserve.expires_at, iso(opts.now() + 90_000));
  advance(90_000);
  queue("status");
  assert.equal(read().workers.length, 0);
  assert.equal(read().jobs[0].reserve, undefined);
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
  const old = profile({ max_ram_percent: 95 });
  assert.deepEqual([old.max_ram_percent, old.small_ram_percent, old.worker_ram_percent, old.abort_ram_percent], [80, 88, 90, 92]);
  assert.deepEqual(old.warnings, ["legacy_max_ram_reset"]);
  for (const [key, max] of [["abort_ram_percent", 95], ["small_max_mb", 1024], ["worker_wait_minutes", 240]]) {
    for (const n of [max - 1, max]) assert.equal(profile({ [key]: n })[key], n);
    assert.throws(() => profile({ [key]: max + 1 }), new RegExp(key));
  }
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
  const reserve = { cpu: 5, ram: 4, expires_at: iso(90_000) };
  const result = admitHost({ jobs: [], workers: [{ reserve, expires_at: reserve.expires_at }] }, 0, { limits, current: counter(0, 40, 71) });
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
  const add = (project, priority = "card-dev") => queue("enqueue", { project, priority, owner: localOwner }).job.seq;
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
    assert.equal(read().jobs.at(-1).memory_mb, small ? Number(flags[1]) : undefined);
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

test("92,01% encerra só o grupo próprio, inclusive filho e neto, sem confiar no PID salvo", { timeout: 8000 }, async (t) => {
  const { opts, read } = fixture(t);
  const outsider = spawn(process.execPath, ["-e", "console.log('ready');setTimeout(()=>{},20000)"]);
  t.after(() => { if (outsider.exitCode === null && !outsider.signalCode) outsider.kill(); });
  await once(outsider.stdout, "data");
  const file = (name) => path.join(opts.cwd, name);
  writeFileSync(file("family.cjs"), [
    'const n = Number(process.argv[2])',
    'require("node:fs").writeFileSync("pid" + n, String(process.pid))',
    'if (n) require("node:child_process").spawn(process.execPath, [__filename, n - 1], {',
    '  stdio: "ignore", windowsHide: true, detached: process.platform === "win32" })',
    'setTimeout(() => {}, 30000)',
  ].join("\n"));
  let message, pressureAt;
  const code = await heavyRun({ ...opts, memoryMb: 1024, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" },
    command: '"' + process.execPath + '" family.cjs 2',
    sample: () => {
      if (!existsSync(file("pid0"))) return counter(opts.now());
      pressureAt = Date.now();
      // Simula PID reaproveitado no estado, apontando para processo alheio vivo.
      withQueueState(opts, (state) => { state.jobs[0].owner.child_pid = outsider.pid; });
      return counter(opts.now(), 40, 92.01);
    },
    stderr: { write: (s) => { message = JSON.parse(s); } } });
  assert.equal(code, 75);
  assert.equal(message.reason, "small_ram_abort");
  assert.ok(Date.now() - pressureAt < 3000);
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

test("heavy-run padrão dá preferência à fila aos 30 minutos e expira em 120", async (t) => {
  const { opts, advance, read } = fixture(t);
  const start = opts.now();
  const messages = [];
  let tick;
  t.mock.method(globalThis, "setInterval", (callback) => { tick = callback; });
  const steps = [1_799_999, 1_800_000, 1_800_001, 3_599_999, 3_600_000, 3_600_001, 7_199_999, 7_200_000];
  opts.sample = () => ({ at: opts.now(), ram: 85, cpu: null });
  const result = await heavyRun({ ...opts, command: nodeVersion, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" },
    stderr: { write: (s) => messages.push(JSON.parse(s)) },
    delay: async () => {
      const elapsed = steps.shift();
      assert.ok(elapsed);
      while (start + elapsed - opts.now() >= 60_000) {
        advance(60_000);
        tick();
      }
      advance(start + elapsed - opts.now());
      const guard = await checkHostCapacity(opts);
      assert.equal(guard.reason, elapsed >= 1_800_000 && elapsed < 3_600_000 ? "test_waiting" : undefined);
    } });
  assert.equal(result, 75);
  assert.equal(opts.now() - start, 7_200_000);
  assert.equal(read().jobs[0].status, "cancelled");
  assert.equal(read().jobs[0].deadline, start + 7_200_000);
  assert.deepEqual(messages.map((m) => m.reason), ["timeout"]);
  assert.equal(messages[0].metric, "ram");
});

test("prazo curto avisa e Docker ou Podman no comando força a classe pesada", async (t) => {
  const { opts, read, hold } = fixture(t);
  hold("set", { reason: "manual", expiresAt: iso(opts.now() + 3600000) });
  for (const [waitMinutes, command, container, inferred] of [
    [29, "echo docker compose version", false, true], [30, "echo Podman.exe info", false, true],
    [31, "echo docker version", true, false], [31, "node test.cjs", false, false],
    [59, "node test.cjs", false, false], [60, "node test.cjs", false, false],
    [61, "node test.cjs", false, false],
  ]) {
    const messages = [];
    assert.equal(await heavyRun({ ...opts, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" },
      command, waitMinutes, memoryMb: 1, container, stderr: { write: (s) => messages.push(JSON.parse(s)) } }), 75);
    assert.equal(messages.some((m) => m.warning === "worker_preference_unreachable"), waitMinutes <= 60);
    assert.equal(messages.some((m) => m.warning === "container_inferred"), inferred);
    assert.equal(read().jobs.at(-1).small, !container && !inferred);
    assert.equal(messages.at(-1).hold_reason, "manual");
  }
});

test("retornos contínuos só trocam uma posição, sem furar projetos, urgências nem cota", (t) => {
  const { queue, advance } = fixture(t);
  const add = (project, priority = "card-dev") => queue("enqueue", { project, priority, owner: localOwner }).job.seq;
  const take = (seq) => {
    assert.equal(queue("status").next.seq, seq);
    assert.equal(queue("claim").job.seq, seq);
    queue("complete", { seq });
  };
  add("a");
  const other = add("b");
  const first = add("a", "card-return");
  const staging = add("a", "staging");
  const prod = add("a", "prod");
  const integrations = Array.from({ length: 4 }, () => add("a", "dev-int"));
  advance(30 * 60_000);
  for (const seq of [prod, staging, ...integrations.slice(0, 3), first, integrations[3], other]) {
    add("a", "card-return");
    take(seq);
  }
});

test("estado malformado vence só depois de dez minutos e preserva dono ou filho vivo", (t) => {
  const { opts, read, advance, queue } = fixture(t);
  const base = { lane: "heavy", created_at: iso(opts.now()), heartbeat_at: "inválido", priority: "card-dev" };
  const owner = { ...localOwner, pid: 11 };
  const jobs = [{}, { owner: {} }, { owner }, { owner: { ...owner, pid: 12, child_pid: 11 } },
    { created_at: "inválido" }].flatMap((fields) => ["queued", "running"].map((status) => ({ ...base, ...fields, status })));
  withQueueState(opts, (state) => { state.jobs = jobs; });
  const refresh = () => queue("status", {}, { isAlive: (pid) => pid === 11 });
  refresh();
  advance(600_000);
  refresh();
  assert.equal(read().jobs.filter((j) => j.status === "cancelled").length, 0);
  advance(1);
  refresh();
  assert.deepEqual(read().jobs.filter((j) => j.status !== "cancelled").map((j) => j.owner.pid), [11, 11, 12, 12]);
});

test("hold legado não recupera RAM com duas leituras baixas anteriores à lacuna", async (t) => {
  const { opts, hold, advance, read } = fixture(t);
  hold("set", { reason: "capacity_high", metric: "ram" });
  withQueueState(opts, (state, now) => {
    delete state.holds[0].ram_since;
    delete state.holds[0].ram_checked_at;
    state.samples = [counter(now), counter(now + 60_000)];
  });
  advance(420_001);
  const start = opts.now();
  assert.equal((await checkHostCapacity(opts)).reason, "capacity_high");
  assert.equal(read().holds[0].ram_since.worker, start);
  advance(start + 60_000 - opts.now());
  assert.ok((await checkHostCapacity(opts)).ok);
});

test("lacuna acima de seis minutos reinicia recuperação e teste em curso não conta como base alta", () => {
  for (const gap of [359_999, 360_000, 360_001]) {
    const state = { jobs: [] };
    const check = (at, ram) => admitHost(state, at, { limits, current: counter(at, 20, ram) });
    check(0, 80);
    check(1, 79);
    assert.equal(check(1 + gap, 79).ok, gap <= 360_000);
    state.jobs.push({ lane: "heavy", status: "running", small: true });
    assert.equal(check(2 + gap, 79).high_baseline, false);
  }
});

test("hold de worktree legado é medido com a ficha atual ou o padrão", async (t) => {
  const { opts, hold } = fixture(t);
  const repo = opts.cwd;
  assert.equal(spawnSync("git", ["init", repo]).status, 0);
  hold("set", { reason: "worktree_limit", repo, config: { max_worktrees: 4 } });
  for (const [config, expected] of [[{ max_worktrees: 8 }, 8], [{}, 12]]) {
    const result = await checkHostCapacity({ ...opts, repo, config, recheck: true });
    assert.equal(result.holds[0].resource.max_worktrees, expected);
    assert.equal(result.holds[0].status, "recovered");
  }
});

test("hold wait aceita a classe pela CLI e recusa classe inválida", (t) => {
  const { hold, run } = cliFixture(t);
  const { id } = hold("set", "--reason", "capacity_high", "--metric", "ram");
  assert.equal(hold("wait", "--id", id, "--session", "one", "--kind", "worker").waiting[0].kind, "worker");
  assert.equal(hold("wait", "--id", id, "--session", "two").waiting[1].kind, "heavy");
  run(2, "hold", "--operation", "wait", "--id", id, "--session", "three", "--kind", "unknown");
});

test("comando que deixa filho vivo conserva o código, avisa e libera após 5 s", { timeout: 15000 }, async (t) => {
  const { opts, read } = fixture(t);
  const file = path.join(opts.cwd, "left.cjs");
  writeFileSync(file, [
    'const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore", detached: process.platform === "win32", windowsHide: true })',
    'require("node:fs").writeFileSync("left.pid", String(child.pid))',
    'child.unref()',
    'process.exitCode = 7',
  ].join("\n"));
  let message, afterExit = 0;
  const start = Date.now();
  const code = await heavyRun({ ...opts, command: '"' + process.execPath + '" left.cjs', memoryMb: 1024,
    sample: () => {
      if (existsSync(path.join(opts.cwd, "left.pid"))) afterExit++;
      return counter(opts.now(), 40, afterExit >= 4 ? 95 : 40);
    },
    env: { ...process.env, AIHAUS_HEAVY_SLOT: "" }, stderr: { write: (s) => { message = JSON.parse(s); } } });
  assert.ok(Date.now() - start >= 5000, JSON.stringify({ code, message }));
  assert.equal(code, 7);
  assert.ok(afterExit >= 4);
  assert.equal(read().holds?.length ?? 0, 0);
  assert.equal(message.reason, "descendants_terminated");
  assert.equal(read().jobs[0].status, "failed");
  const pid = Number(readFileSync(path.join(opts.cwd, "left.pid")));
  for (let n = 0; n < 20 && pidAlive(pid); n++) await sleep(50);
  assert.equal(pidAlive(pid), false);
  assert.ok((await checkHostCapacity({ ...opts, reserve: "worker" })).ok);
});

test("Windows ignora powershell.exe da worktree sem proteção de busca no diretório atual",
  { skip: process.platform !== "win32" }, async (t) => {
    const { opts } = fixture(t);
    copyFileSync(process.execPath, path.join(opts.cwd, "powershell.exe"));
    const search = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    t.after(() => { if (search !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = search; });
    const env = { ...process.env, AIHAUS_HEAVY_SLOT: "" };
    const code = await heavyRun({ ...opts, env, command: '"' + process.execPath + '" -e "process.exit(7)"' });
    assert.equal(code, 7);
  });

test("Windows encerra o Job quando só o canal do invólucro se perde",
  { skip: process.platform !== "win32", timeout: 15000 }, async (t) => {
    const { opts } = fixture(t);
    const create = net.createServer;
    let socket, message;
    const listen = t.mock.method(net, "createServer", (callback) => create((connection) => {
      socket = connection;
      callback(connection);
    }));
    syncBuiltinESMExports();
    t.after(() => { listen.mock.restore(); syncBuiltinESMExports(); });
    const ready = path.join(opts.cwd, "alive");
    writeFileSync(path.join(opts.cwd, "wait.cjs"), [
      'const fs = require("node:fs")',
      'fs.writeFileSync("alive", String(process.pid))',
      'setInterval(() => { if (fs.existsSync("stop")) process.exit() }, 100)',
      'setTimeout(() => process.exit(), 10000)',
    ].join("\n"));
    const run = heavyRun({ ...opts, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" },
      command: '"' + process.execPath + '" wait.cjs', stderr: { write: (s) => { message = JSON.parse(s); } } });
    try {
      for (let i = 0; i < 150 && !existsSync(ready); i++) await sleep(50);
      const pid = Number(readFileSync(ready));
      assert.ok(pidAlive(pid));
      socket.destroy();
      for (let i = 0; i < 60 && pidAlive(pid); i++) await sleep(50);
      assert.equal(pidAlive(pid), false);
    } finally {
      writeFileSync(path.join(opts.cwd, "stop"), "");
      await run;
    }
    assert.equal(message.reason, "helper_failed");
  });

test("Windows fecha o Job e sinaliza falha quando só o auxiliar morre",
  { skip: process.platform !== "win32", timeout: 12000 }, async (t) => {
    const { opts, read } = fixture(t);
    const ready = path.join(opts.cwd, "alive");
    let helper, message;
    const start = childProcess.spawn;
    const mock = t.mock.method(childProcess, "spawn", (...args) => {
      const child = start(...args);
      if (/powershell\.exe$/i.test(args[0])) helper = child;
      return child;
    });
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    writeFileSync(path.join(opts.cwd, "long.cjs"),
      'require("node:fs").writeFileSync("alive", String(process.pid));setTimeout(()=>{},30000)');
    const run = heavyRun({ ...opts, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" },
      command: '"' + process.execPath + '" long.cjs', stderr: { write: (s) => { message = JSON.parse(s); } } });
    for (let i = 0; i < 100 && !existsSync(ready); i++) await sleep(50);
    const pid = Number(readFileSync(ready));
    assert.equal(helper.pid, read().jobs[0].owner.child_pid);
    helper.kill("SIGKILL");
    assert.equal(await run, 75);
    assert.equal(message.reason, "helper_failed");
    for (let i = 0; i < 20 && pidAlive(pid); i++) await sleep(50);
    assert.equal(pidAlive(pid), false);
    assert.equal(read().jobs[0].status, "failed");
  });

test("apagar a pasta temporária preserva o sucesso do pesado e o aborto do pequeno",
  { timeout: 15000 }, async (t) => {
    const { opts } = fixture(t);
    const scratch = path.join(opts.cwd, "scratch");
    const ready = path.join(opts.cwd, "ready");
    const mock = t.mock.method(os, "tmpdir", () => scratch);
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    writeFileSync(path.join(opts.cwd, "temp.cjs"), [
      'const fs = require("node:fs")',
      'fs.rmSync("scratch", { recursive: true, force: true })',
      'fs.writeFileSync("ready", String(process.pid))',
      'setTimeout(()=>{}, Number(process.argv[2]))',
    ].join("\n"));
    for (const small of [false, true]) {
      mkdirSync(scratch);
      rmSync(ready, { force: true });
      let message;
      const code = await heavyRun({ ...opts, memoryMb: small ? 128 : 1025, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" },
        command: '"' + process.execPath + '" temp.cjs ' + (small ? 30000 : 900),
        sample: () => counter(opts.now(), 40, existsSync(ready) ? 99 : 40),
        stderr: { write: (s) => { message = JSON.parse(s); } } });
      assert.equal(code, small ? 75 : 0);
      assert.equal(message.reason, small ? "small_ram_abort" : undefined);
      assert.ok(message.peak_bytes > 0);
      assert.equal(pidAlive(Number(readFileSync(ready))), false);
    }
  });

for (const signal of ["SIGINT", "SIGTERM"]) {
  test("POSIX repassa " + signal + " e permite limpeza antes do encerramento",
    { skip: process.platform === "win32", timeout: 12000 }, async (t) => {
      const { opts } = fixture(t);
      const ready = path.join(opts.cwd, "ready");
      const cleaned = path.join(opts.cwd, "cleaned");
      writeFileSync(path.join(opts.cwd, "wait.cjs"), [
        'const fs = require("node:fs")',
        'process.on("' + signal + '", () => setTimeout(()=>{ fs.writeFileSync("cleaned","");process.exit() }, 300))',
        'fs.writeFileSync("ready", "")',
        'setTimeout(()=>{},30000)',
      ].join("\n"));
      const run = heavyRun({ ...opts, command: '"' + process.execPath + '" wait.cjs', env: { ...process.env, AIHAUS_HEAVY_SLOT: "" } });
      for (let i = 0; i < 100 && !existsSync(ready); i++) await sleep(50);
      assert.ok(existsSync(ready));
      process.emit(signal);
      assert.equal(await run, signal === "SIGINT" ? 130 : 143);
      assert.ok(existsSync(cleaned));
    });
}

test("PID alheio vivo só dá dez minutos desde a primeira observação, inclusive ao auxiliar", async (t) => {
  const { opts, queue, read, advance } = fixture(t);
  const unrelated = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore", windowsHide: true });
  t.after(() => unrelated.kill());
  await once(unrelated, "spawn");
  const owner = { ...localOwner, pid: unrelated.pid };
  queue("enqueue", { owner });
  queue("claim");
  queue("enqueue", { owner });
  queue("enqueue", { owner: { ...localOwner, pid: 0, child_pid: unrelated.pid } });
  advance(2 * 86_400_000);
  const first = iso(opts.now());
  queue("status");
  advance(599_999);
  queue("status");
  assert.deepEqual(read().jobs.map((j) => j.status), ["running", "queued", "queued"]);
  assert.ok(read().jobs.every((j) => j.stale_seen_at === first));
  advance(1);
  assert.equal(queue("status").queued_count, 0);
  assert.ok(read().jobs.every((j) => j.cancelled_reason === "owner_dead"));
  assert.equal(pidAlive(unrelated.pid), true);
});

test("heartbeat após suspensão renova o dono e a morte de ambos libera a vaga imediatamente", (t) => {
  const { queue, read, advance } = fixture(t);
  const owner = { ...localOwner, child_pid: process.pid };
  const { seq } = queue("enqueue", { owner }).job;
  queue("claim");
  advance(600_000);
  queue("status");
  assert.equal(read().jobs[0].stale_seen_at, undefined);
  advance(1);
  queue("status");
  advance(599_999);
  queue("heartbeat", { seq });
  advance(2);
  queue("status");
  assert.equal(read().jobs[0].status, "running");
  assert.equal(read().jobs[0].stale_seen_at, undefined);
  queue("status", {}, { isAlive: () => false });
  assert.equal(read().jobs[0].cancelled_reason, "owner_dead");
});

test("recuo do relógio reinicia o prazo de um PID observado com heartbeat vencido", (t) => {
  const { opts, queue, advance, read } = fixture(t);
  queue("enqueue", { owner: localOwner });
  advance(1_200_000);
  queue("status");
  advance(-300_000);
  queue("status");
  assert.equal(read().jobs[0].stale_seen_at, iso(opts.now()));
  advance(599_999);
  assert.equal(queue("status").queued_count, 1);
  advance(1);
  assert.equal(queue("status").queued_count, 0);
});

test("24 h de teste pequeno com pedido de revisor a cada 5 min e revisões de 30 min", (t) => {
  const counts = { 1: [288, 240, 48, 0, 0, 0], 4: [144, 48, 0, 0, 0, 0], 6: [96, 0, 0, 0, 0, 0] };
  for (const cost of [1, 4, 6]) for (const [i, base] of [70, 80, 84, 86, 87, 89].entries()) {
    const config = hostLimits({ host_limits: { reviewer_cost: { ram: cost } } });
    const state = { jobs: [{ lane: "heavy", status: "running", small: true, seq: 1, memory_mb: 1024 }], samples: [counter(-60_000, 40, base)] };
    let active = [], admitted = 0, peak = base, above = 0;
    for (let minute = 0; minute < 1440; minute++) {
      const now = minute * 60_000;
      active = active.filter((end) => end > minute);
      const ram = base + active.length * cost;
      const current = { ...counter(now, 40, ram), total_bytes: 20 * 1024 ** 3 };
      state.samples = [...state.samples.slice(-3), current];
      // A cada pedido a reserva de 240 s já venceu.
      if (minute % 5) continue;
      const result = admitHost(state, now, { limits: config, kind: "worker", reserve: "reviewer", current });
      if (result.ok) {
        active.push(minute + 30);
        admitted++;
      } else {
        assert.equal(result.metric, "ram");
        assert.ok(["ram_reservation", "capacity_high"].includes(result.reason));
      }
      const after = base + active.length * cost;
      peak = Math.max(peak, after);
      if (after > config.abort_ram_percent) above++;
    }
    t.diagnostic(`RAM=${base} custo=${cost} admitidos=${admitted} pico=${peak} acima=${above}`);
    const slots = Math.min(6, Math.max(0, Math.floor((config.worker_ram_percent - base - 5) / cost)));
    assert.equal(admitted, counts[cost][i]);
    assert.equal(peak, base + slots * cost);
    assert.equal(above, 0);
  }
});

function retention(interval, timeout, runtime, smallInterval = 240, first = 60) {
  const state = { jobs: [] };
  let stopped = 0, consecutive = 0, longest = 0, running, last, windows = 0;
  for (let minute = 0; minute < 1440; minute++) {
    const now = minute * 60_000;
    const expired = state.jobs.find((job) => job.deadline === now);
    if (expired) expired.status = "cancelled";
    if (minute % interval === 0) {
      state.jobs.push({ seq: state.jobs.length + 1, lane: "heavy", created_at: iso(now), status: "queued",
        deadline: Number.isFinite(timeout) ? now + timeout * 60_000 : undefined });
    }
    // A 84% de RAM só os pequenos podem rodar.
    if (runtime && (minute - first) % smallInterval === 0) {
      running = { seq: state.jobs.length + 1, lane: "heavy", small: true, status: "running" };
      state.jobs.push(running);
    }
    if (running && (minute - first) % smallInterval === runtime) {
      recordTestEnd(state, running, now);
      running.status = "completed";
      running = undefined;
    }
    const current = counter(now, 40, 84);
    assert.equal(admitHost(state, now, { limits, current }).metric, "ram");
    const worker = admitHost(state, now, { kind: "worker", limits, current });
    if (running) assert.equal(worker.reason, "test_running");
    else if (!worker.ok) {
      assert.equal(worker.reason, "test_waiting");
      const window = state.worker_preference;
      if (window !== last) {
        windows++;
        assert.ok(!state.jobs[window.seq - 1].small);
        assert.equal(window.until, now + 30 * 60_000);
        assert.ok(now >= Math.max(last?.until ?? 0, state.last_test_end ?? 0) + 30 * 60_000);
        assert.ok((state.jobs[window.seq - 1].deadline ?? Infinity) >= window.until);
        last = window;
      }
      stopped++;
    }
    consecutive = worker.ok ? 0 : consecutive + 1;
    longest = Math.max(longest, consecutive);
    state.samples = [current];
  }
  return { stopped, longest, windows };
}

function reviewDay(config, interval, smallMinutes, reserve, phase) {
  const base = smallMinutes ? 70 : 60;
  const state = { jobs: [], workers: [], samples: [counter(-60_000, 40, base)] };
  let running, reviews = [], completed = 0, expired = 0, duringSmall = 0;
  // Durante 24 h variamos a chegada do pesado em cada par. Depois escoamos a fila.
  for (let minute = 0; minute < 1440 || running || state.jobs.some((j) => j.status === "queued"); minute++) {
    const now = minute * 60_000;
    if (running?.end === minute) {
      recordTestEnd(state, running, now);
      running.status = "completed";
      if (!running.small) completed++;
      running = null;
    }
    for (const j of state.jobs) if (j.status === "queued" && now >= j.deadline) {
      j.status = "cancelled";
      if (!j.small) expired++;
    }
    if (minute < 1440) {
      for (const small of smallMinutes ? [true, false] : [false]) {
        if (minute % (smallMinutes ? 120 : 60) !== (small ? 0 : phase)) continue;
        state.jobs.push({ seq: state.jobs.length + 1, lane: "heavy", status: "queued", created_at: iso(now),
          deadline: now + 120 * 60_000, small, memory_mb: small ? 1024 : undefined });
      }
    }
    state.workers = state.workers.filter((w) => Date.parse(w.expires_at) > now);
    reviews = reviews.filter((end) => end > minute);
    // Host de 20 GiB. O pequeno ocupa 1 GiB, o pesado 2 GiB e cada revisão usa 4 pontos reais.
    const ram = base + reviews.length * 4 + (running ? running.small ? 5 : 10 : 0);
    const current = { ...counter(now, 40, ram), total_bytes: 20 * 1024 ** 3 };
    if (!running) {
      for (const job of state.jobs.filter((j) => j.status === "queued")) {
        const result = admitHost(state, now, { limits: config, current, small: job.small, memoryMb: job.memory_mb });
        if (!result.ok) continue;
        running = Object.assign(job, { status: "running", admitted_at: iso(now), reserve: result.reserve,
          end: minute + (job.small ? smallMinutes : 30) });
        break;
      }
    }
    if (minute < 1440 && minute % interval === 0) {
      const result = admitHost(state, now, { limits: config, current, kind: "worker", reserve });
      if (result.ok) {
        if (running?.small) duringSmall++;
        reviews.push(minute + 30);
        state.workers.push({ kind: reserve, admitted_at: iso(now), reserve: result.reserve, expires_at: result.reserve.expires_at });
      }
    }
    state.samples = [current];
  }
  return { completed, expired, duringSmall };
}

test("prazos dos pesados em 24 h com RAM variável e revisores antes do pesado", (t) => {
  for (const config of [limits, { ...limits, max_ram_percent: 86, small_ram_percent: 89 }]) {
    for (const interval of [5, 15]) for (const small of [20, 40, 60, 100, 0]) {
      const phases = small ? [small / 4, small / 2, 3 * small / 4, small - 1, 0] : [0];
      for (const phase of phases) {
        const worker = reviewDay(config, interval, small, "worker", phase);
        const reviewer = reviewDay(config, interval, small, "reviewer", phase);
        const scenario = `teto=${config.max_ram_percent} intervalo=${interval} pequeno=${small} fase=${phase}`;
        const baseline = small === 100 ? { 0: 4, 25: 3, 50: 2, 75: 1, 99: 0 }[phase] : 0;
        assert.equal(worker.expired, baseline, scenario);
        for (const result of [worker, reviewer]) assert.equal(result.completed + result.expired, small ? 12 : 24, scenario);
        // Só no fim do pequeno de 100 min, com limites padrão, admite-se uma perda adicional.
        const extra = config === limits && small === 100 && phase === 99 && interval === 5 ? 1 : 0;
        assert.ok(reviewer.expired <= worker.expired + extra, `${scenario} perdas=${reviewer.expired} base=${worker.expired}`);
        if (phase) assert.ok(reviewer.duringSmall > 0, scenario);
        if (extra) t.diagnostic(`${scenario} perdas=${reviewer.expired} base=${worker.expired}`);
      }
    }
  }
});

test("pequenos frequentes não tiram a preferência dos pesados em 24 h a 84% de RAM", (t) => {
  for (const interval of [31, 120]) for (const smallInterval of [10, 20, 25, 29, 45]) {
    const counts = [];
    for (const runtime of [1, 2, 3, 4, 5]) {
      const { windows, stopped, longest } = retention(interval, 120, runtime, smallInterval, 0);
      assert.ok(windows >= (interval === 31 ? 23 : 12));
      assert.ok(stopped > 0 && stopped <= windows * 30 && windows * 30 <= 720);
      assert.equal(longest, 30 + runtime);
      counts.push([windows, stopped, longest]);
    }
    t.diagnostic(`pesado=${interval} pequeno=${smallInterval} janelas/retenção/máximo=${JSON.stringify(counts)}`);
  }
});

for (const interval of [5, 10, 31, 120]) test("24 h a 84% com um pesado a cada " + interval + " min", (t) => {
  for (const timeout of [120, Infinity]) for (const runtime of [0, 25, 70]) {
    const { stopped, longest } = retention(interval, timeout, runtime);
    t.diagnostic(`intervalo=${interval} prazo=${timeout} execução=${runtime} preferência=${stopped} máximo seguido=${longest} min`);
    assert.ok(stopped > 0 && stopped <= 720);
    // Um pequeno longo pode ocupar todo o intervalo entre duas janelas.
    assert.equal(longest, runtime === 70 && interval < 120 ? 130 : 30 + runtime);
    if (!runtime) assert.equal(stopped, interval === 120 ? 360 : 720);
  }
});

test("a janela vizinha é adiada e cada pedido só retém uma vez", () => {
  const jobs = [0, 15, 30, 65].map((minute, seq) => ({
    seq: seq + 1, lane: "heavy", status: "queued", created_at: iso(minute * 60_000),
  }));
  const state = { jobs };
  const allows = (minute) => admitHost(state, minute * 60_000,
    { kind: "worker", limits, current: counter(minute * 60_000) }).ok;
  for (const minute of [30, 45, 59]) assert.equal(allows(minute), false);
  for (const minute of [60, 61, 74, 75, 89]) assert.ok(allows(minute));
  for (const [seq, start] of [[2, 125], [3, 185], [4, 245]]) {
    assert.equal(allows(start), false);
    assert.equal(state.worker_preference.seq, seq);
    assert.equal(allows(start + 29), false);
    assert.ok(allows(start + 30));
    assert.ok(allows(start + 59));
  }
  assert.ok(allows(305));
});

test("a concessão tardia escolhe o mais antigo com prazo e preserva pedidos legados", () => {
  const minute = 60_000;
  const jobs = [0, 2, 1, 3].map((age, i) => ({
    seq: i + 1, lane: "heavy", status: "queued", created_at: iso(age * minute),
  }));
  jobs[0].deadline = 89 * minute - 1;
  jobs[2].deadline = 89 * minute;
  const state = { jobs };
  const guard = (m) => admitHost(state, m * minute, { kind: "worker", limits, current: counter(m * minute) });
  assert.equal(guard(59).reason, "test_waiting");
  assert.deepEqual(state.worker_preference, { seq: 3, until: 89 * minute });
  assert.equal(guard(88).reason, "test_waiting");
  assert.ok(guard(89).ok);
  assert.equal(guard(160).reason, "test_waiting");
  assert.equal(state.worker_preference.seq, 2);
});

test("a CLI consulta o relógio dentro da trava e respeita --now", (t) => {
  const { opts } = fixture(t);
  writeFileSync(path.join(opts.cwd, "clock.mjs"), [
    'import { existsSync } from "node:fs"',
    'Date.now = () => existsSync("state.json.lock") ? 60000 : 0',
  ].join("\n"));
  writeJsonAtomic(path.join(opts.cwd, "job.json"), { lane: "heavy", priority: "card-dev" });
  for (const explicit of [false, true]) {
    const run = spawnSync(process.execPath, ["--import", "./clock.mjs", cli, "test-queue", "--state-file", "state.json",
      "--operation", "enqueue", "--input", "job.json", ...(explicit ? ["--now", iso(90_000)] : [])],
      { cwd: opts.cwd, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).job.created_at, iso(explicit ? 90_000 : 60_000));
  }
});

test("a guarda tolera até um minuto de avanço na janela e no fim do pesado", () => {
  const now = 600_000;
  for (const skew of [1, 60_000, 60_001]) {
    const jobs = [{ seq: 1, lane: "heavy", status: "queued", created_at: iso(now) }];
    const window = { seq: 1, until: now + 1_800_000 + skew };
    const state = { jobs, worker_preference: window, last_test_end: now + skew };
    const result = admitHost(state, now, { kind: "worker", limits, current: counter(now) });
    assert.equal(result.ok, skew > 60_000);
    assert.equal(state.worker_preference, skew > 60_000 ? undefined : window);
    assert.equal(state.last_test_end, skew > 60_000 ? undefined : now + skew);
  }
});

test("a janela legada marca o pedido atendido antes de dar vez ao vizinho", () => {
  const jobs = [1, 2].map((seq) => ({ seq, lane: "heavy", status: "queued", created_at: iso(0) }));
  const state = { jobs, worker_preference: { seq: 1, until: 3_600_000 } };
  const guard = (now) => admitHost(state, now, { kind: "worker", limits, current: counter(now) });
  assert.equal(guard(1_800_000).reason, "test_waiting");
  assert.equal(jobs[0].preference_used, true);
  assert.equal(guard(5_400_000).reason, "test_waiting");
  assert.equal(state.worker_preference.seq, 2);
  assert.ok(guard(9_000_000).ok);
});

test("recuo de horas com janela aberta ou vencida descarta o futuro sem excluir o vizinho", () => {
  const minute = 60_000;
  for (const elapsed of [10, 40]) {
    const jobs = [1, 2].map((seq) => ({ seq, lane: "heavy", status: "queued", created_at: iso(0) }));
    const state = { jobs };
    const guard = (m) => admitHost(state, m * minute, { kind: "worker", limits, current: counter(m * minute) });
    assert.equal(guard(240).reason, "test_waiting");
    assert.equal(guard(240 + elapsed).ok, elapsed >= 30);
    state.last_test_end = 200 * minute;
    assert.ok(guard(5).ok);
    assert.equal(state.worker_preference, undefined);
    assert.equal(guard(30).reason, "test_waiting");
    assert.equal(state.worker_preference.seq, 2);
    assert.ok(guard(90).ok);
  }
  for (const [seq, until] of [[0, 1], [-1, 1], ["1", 1], [1, "10"], [1, NaN], [1, Infinity], [1, 31 * minute + 1]]) {
    const state = { jobs: [{ seq, lane: "heavy", status: "queued", created_at: iso(0) }], worker_preference: { seq, until } };
    assert.ok(admitHost(state, 0, { kind: "worker", limits, current: counter(0) }).ok);
    assert.equal(state.worker_preference, undefined);
  }
});

test("só o pesado reinicia o intervalo na baixa, no cancelamento ou na morte do dono", (t) => {
  for (const operation of ["complete", "cancel", "status"]) for (const small of [false, true]) {
    const { opts, queue, read, advance } = fixture(t);
    const { seq } = queue("enqueue", { owner: localOwner, small }).job;
    queue("claim");
    advance(60_000);
    queue(operation, { seq }, { isAlive: () => operation !== "status" });
    const state = read();
    assert.equal(state.jobs[0].status, operation === "complete" ? "completed" : "cancelled");
    if (operation === "status") assert.equal(state.jobs[0].cancelled_reason, "owner_dead");
    assert.equal(state.last_test_end, small ? undefined : opts.now());
  }
});

test("o intervalo começa na saída da fila, mesmo sem consulta de worker na hora", async (t) => {
  for (const operation of ["cancel", "claim"]) {
    const { opts, queue, advance } = fixture(t);
    opts.sample = () => ({ at: opts.now(), ram: 40, cpu: null });
    const { seq } = queue("enqueue", { owner: localOwner }).job;
    queue("enqueue", { owner: localOwner });
    const step = (minutes, ...waiting) => {
      while (minutes > 0) {
        advance(Math.min(minutes, 10) * 60_000);
        for (const id of waiting) queue("heartbeat", { seq: id });
        minutes -= 10;
      }
    };
    step(30, seq, seq + 1);
    assert.equal((await checkHostCapacity(opts)).reason, "test_waiting");
    step(5, seq, seq + 1);
    queue(operation, { seq });
    if (operation === "claim") {
      step(25, seq, seq + 1);
      queue("complete", { seq });
    }
    step(29, seq + 1);
    assert.ok((await checkHostCapacity(opts)).ok);
    step(1, seq + 1);
    assert.equal((await checkHostCapacity(opts)).reason, "test_waiting");
  }
});

test("posição deslocada rege a cota, mas só a idade real rege a espera do worker", (t) => {
  const { opts, queue, advance, read } = fixture(t);
  const add = (project, priority = "card-dev") => queue("enqueue", { project, priority, owner: localOwner }).job;
  const take = (seq) => {
    assert.equal(queue("claim").job.seq, seq);
    queue("complete", { seq });
  };
  const common = add("a");
  advance(60_000);
  const other = add("b");
  advance(60_000);
  const returned = add("a", "card-return");
  assert.equal(read().jobs[0].position_at, returned.created_at);
  advance(28 * 60_000);
  const worker = admitHost(read(), opts.now(), { kind: "worker", current: counter(opts.now()), limits });
  assert.equal(worker.reason, "test_waiting");
  take(returned.seq);
  take(other.seq);
  const integrations = Array.from({ length: 5 }, () => add("a", "dev-int"));
  for (const item of integrations.slice(0, 4)) take(item.seq);
  advance(2 * 60_000);
  take(common.seq);
});

test("cada comum só cede uma vez e cancelamento ou troca de SHA devolve a posição certa", (t) => {
  const { opts, queue, advance, read } = fixture(t);
  const add = (label, sha = "", priority = "card-dev") => {
    advance(1000);
    return queue("enqueue", { cwd: path.join(opts.cwd, label), project: "a", sha, priority, owner: localOwner }).job;
  };
  const a = add("a"), b = add("b");
  const first = add("r", "abc", "card-return");
  const second = add("s", "abc", "card-return");
  assert.equal(queue("status").next.seq, first.seq);
  const retry = add("r", "def", "card-return");
  assert.equal(queue("status").next.seq, retry.seq);
  assert.equal(read().jobs[1].position, second.seq);
  queue("cancel", { seq: retry.seq });
  assert.equal(queue("status").next.seq, a.seq);
  const retrySecond = add("s", "def", "card-return");
  assert.equal(retrySecond.position, b.seq);
  assert.equal(queue("status").next.seq, a.seq);
  assert.equal(read().jobs[1].position_at, second.created_at);
  const third = add("t", "abc", "card-return");
  assert.equal(queue("claim").job.seq, third.seq);
  queue("complete", { seq: third.seq });
  assert.equal(queue("claim").job.seq, retrySecond.seq);
  queue("complete", { seq: retrySecond.seq });
  add("u", "abc", "card-return");
  assert.equal(queue("claim").job.seq, b.seq);
  queue("complete", { seq: b.seq });
  assert.equal(queue("status").next.seq, a.seq);
});

test("retorno refeito sem troca herda o lugar original e não desloca o vizinho", (t) => {
  const { opts, queue, read, advance } = fixture(t);
  const add = (sha) => queue("enqueue", { priority: "card-return", sha, project: "a" }).job;
  const original = add("a");
  queue("enqueue", { project: "a", cwd: path.join(opts.cwd, "common") });
  advance(1000);
  add("b");
  const retry = add("c");
  assert.equal(retry.position, original.seq);
  assert.equal(retry.position_at, original.created_at);
  assert.equal(queue("status").next.seq, retry.seq);
  assert.equal(read().jobs[1].position, undefined);
});

test("cancelar um retorno já iniciado não devolve a vez ao comum", (t) => {
  const { queue, read } = fixture(t);
  queue("enqueue");
  const { seq } = queue("enqueue", { priority: "card-return", owner: localOwner }).job;
  queue("claim");
  queue("heartbeat", { seq, child_pid: process.pid });
  queue("cancel", { seq });
  assert.equal(read().jobs[0].position, seq);
});

test("recusar SHA superado preserva a cota e o último fim de teste em qualquer prioridade", (t) => {
  for (const priority of ["dev-int", "card-dev", "prod", "staging", "card-return"]) {
    const { queue, read, advance } = fixture(t);
    const prior = queue("enqueue", { priority: "dev-int" }).job;
    queue("claim");
    queue("complete", { seq: prior.seq });
    const end = read().last_test_end;
    advance(1000);
    const { seq } = queue("enqueue", { priority, project: "a", sha: "a" }).job;
    queue("claim");
    const result = queue("cancel", { seq, reason: "superseded_sha" });
    assert.equal(result.dev_int_streak, 1, priority);
    assert.equal(read().last_test_end, end, priority);
    const retry = queue("enqueue", { priority: "card-return", project: "a", sha: "b" }).job;
    assert.equal(retry.position, priority === "card-return" ? seq : undefined, priority);
  }
});

test("herança exige outro SHA, mesmo projeto e no máximo 120 min desde a recusa", (t) => {
  const limit = 120 * 60_000;
  for (const [sha, project, delay, inherits] of [
    ["b", "a", limit, true], ["b", "a", limit + 1, false], ["a", "a", 1, false], ["b", "b", 1, false],
  ]) {
    const { queue, advance } = fixture(t);
    const original = queue("enqueue", { priority: "card-return", project: "a", sha: "a" }).job;
    advance(1000);
    queue("claim");
    advance(1000);
    queue("cancel", { seq: original.seq, reason: "superseded_sha" });
    advance(delay);
    const retry = queue("enqueue", { priority: "card-return", project, sha }).job;
    assert.equal(retry.position, inherits ? original.seq : undefined);
    assert.equal(retry.position_at, inherits ? original.created_at : undefined);
  }
});

test("SHA superado na admissão do retorno devolve a vez e preserva cota e lugar ao refazer", async (t) => {
  const { opts, queue, read, advance } = fixture(t);
  for (let i = 0; i < 3; i++) {
    const { seq } = queue("enqueue", { priority: "dev-int" }).job;
    queue("claim");
    queue("complete", { seq });
  }
  const lastEnd = read().last_test_end;
  advance(1000);
  const common = queue("enqueue", { project: "a", cwd: path.join(opts.cwd, "common") }).job;
  queue("enqueue", { project: "b", cwd: path.join(opts.cwd, "other") });
  let sha = "a", message;
  const git = t.mock.method(childProcess, "spawnSync", () => ({ status: 0, stdout: sha }));
  syncBuiltinESMExports();
  t.after(() => { git.mock.restore(); syncBuiltinESMExports(); });
  const code = await heavyRun({ ...opts, command: nodeVersion, priority: "card-return", config: { project_id: "a" },
    env: { ...process.env, AIHAUS_HEAVY_SLOT: "" }, stderr: { write: (s) => { message = JSON.parse(s); } },
    sample: () => { sha = "b"; return counter(opts.now()); } });
  assert.equal(code, 75);
  assert.equal(message.reason, "superseded_sha");
  const refused = read().jobs.at(-1);
  assert.ok(refused.admitted_at);
  assert.equal(read().last_test_end, lastEnd);
  assert.equal(queue("status").next.seq, common.seq);
  assert.equal(read().jobs.find((j) => j.seq === common.seq).position_at, undefined);
  assert.equal(queue("status").dev_int_streak, 3);
  advance(1000);
  const retry = queue("enqueue", { priority: "card-return", project: "a", sha: "b" }).job;
  assert.equal(retry.position, common.seq);
  assert.equal(retry.position_at, common.created_at);
  const displaced = read().jobs.find((j) => j.seq === common.seq);
  assert.equal(displaced.position, refused.seq);
  assert.equal(displaced.position_at, refused.created_at);
  assert.equal(queue("status").next.seq, retry.seq);
  assert.equal(queue("claim").dev_int_streak, 0);
});

test("a recusa sem troca não permite deslocar outro pedido ao refazer o retorno", (t) => {
  const { opts, queue, read, advance } = fixture(t);
  const original = queue("enqueue", { priority: "card-return", project: "a", sha: "a" }).job;
  queue("claim");
  queue("cancel", { seq: original.seq, reason: "superseded_sha" });
  advance(1000);
  queue("enqueue", { project: "a", cwd: path.join(opts.cwd, "common") });
  const retry = queue("enqueue", { priority: "card-return", project: "a", sha: "b" }).job;
  assert.equal(retry.position, original.seq);
  assert.equal(retry.position_at, original.created_at);
  assert.equal(read().jobs[1].position, undefined);
});

test("refazer o retorno recusado não desfaz uma troca posterior do mesmo comum", (t) => {
  const { opts, queue, read } = fixture(t);
  const common = queue("enqueue", { project: "a", cwd: path.join(opts.cwd, "common") }).job;
  const original = queue("enqueue", { priority: "card-return", project: "a", sha: "a" }).job;
  queue("claim");
  queue("cancel", { seq: original.seq, reason: "superseded_sha" });
  const other = queue("enqueue", { priority: "card-return", project: "a", cwd: path.join(opts.cwd, "other") }).job;
  const retry = queue("enqueue", { priority: "card-return", project: "a", sha: "b" }).job;
  assert.equal(other.position, common.seq);
  assert.equal(retry.position, original.seq);
  queue("cancel", { seq: retry.seq });
  assert.equal(read().jobs[0].position, other.seq);
});

test("falha isolada do ps preserva o prazo, salvo ENOENT ou ausência de resposta desde o início", () => {
  const source = new URL("../src/runtime/command-group.mjs", import.meta.url).href;
  const script = [
    'import cp from "node:child_process"',
    'import { syncBuiltinESMExports } from "node:module"',
    'let calls = 0',
    'cp.spawn = () => { const child = new cp.ChildProcess(); setImmediate(() => child.emit("exit", 7)); return child }',
    'const mode = process.argv[1]',
    'cp.spawnSync = () => ({ status: ++calls === 2 || mode === "never" ? 1 : 0, stdout: "", error: calls === 2 ? { code: mode } : null })',
    'process.kill = () => console.log("kill")',
    'syncBuiltinESMExports()',
    'process.on("exit", () => console.log(calls))',
    'await import(' + JSON.stringify(source) + ')',
  ].join("\n");
  for (const mode of ["EAGAIN", "ENOENT", "never"]) {
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, mode], { encoding: "utf8", timeout: 4000 });
    assert.equal(run.status, 7, run.stderr);
    assert.deepEqual(run.stdout.trim().split(/\r?\n/), mode === "EAGAIN" ? ["3"] : ["kill", "2"]);
  }
});

test("sem ps, o líder preserva a saída sem aguardar nem anunciar sobras",
  { skip: process.platform === "win32" }, async (t) => {
    const { opts } = fixture(t);
    let message;
    const start = Date.now();
    const code = await heavyRun({ ...opts, command: "exit 7", env: { ...process.env, PATH: "", AIHAUS_HEAVY_SLOT: "" },
      stderr: { write: (s) => { message = JSON.parse(s); } } });
    assert.equal(code, 7);
    assert.equal(message.peak_bytes, null);
    assert.equal(message.reason, undefined);
    assert.ok(Date.now() - start < 4000);
  });

test("canal do Windows só aceita uma conexão e fecha na saída ou erro ao iniciar",
  { skip: process.platform !== "win32" }, async (t) => {
    const { opts } = fixture(t);
    const create = net.createServer;
    let server, fail = false, closedOnConnect;
    const first = new net.Socket(), second = new net.Socket();
    const listen = t.mock.method(net, "createServer", (callback) => {
      server = create(callback);
      return server;
    });
    const start = t.mock.method(childProcess, "spawn", () => {
      if (fail === "throw") throw new Error("falha simulada");
      const helper = new childProcess.ChildProcess();
      setImmediate(() => {
        if (fail === "error") return helper.emit("error", new Error("falha assíncrona"));
        server.emit("connection", first);
        closedOnConnect = !server.listening;
        server.emit("connection", second);
        helper.emit("exit", 1);
        helper.emit("close", 1);
      });
      return helper;
    });
    syncBuiltinESMExports();
    t.after(() => {
      if (server.listening) server.close();
      first.destroy();
      second.destroy();
      start.mock.restore();
      listen.mock.restore();
      syncBuiltinESMExports();
    });
    const run = () => heavyRun({ ...opts, command: nodeVersion, env: { ...process.env, AIHAUS_HEAVY_SLOT: "" },
      stderr: { write: (s) => assert.equal(JSON.parse(s).reason, "helper_failed") } });
    assert.equal(await run(), 75);
    assert.equal(closedOnConnect, true);
    assert.equal(first.destroyed, true);
    assert.equal(second.destroyed, true);
    for (fail of ["throw", "error"]) {
      assert.equal(await run(), 75);
      assert.equal(server.listening, false);
    }
  });
