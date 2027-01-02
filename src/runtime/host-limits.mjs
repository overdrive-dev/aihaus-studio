import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { clockSkewMs, preferenceMs, refreshPreference, refreshReservations, sharedReserveMs, testQueue, withQueueState } from "./gates.mjs";
import { checkResources, ramThresholds, recheckHolds, refreshHolds, trackRam } from "./holds.mjs";
import { readJson } from "./state-file.mjs";
import { checkWorktreeCapacity } from "./watchdog.mjs";

export { hostLimits } from "./host-config.mjs";

function availableMac(run) {
  const output = run("vm_stat", [], { encoding: "utf8", timeout: 5000 });
  const page = Number(output.match(/page size of (\d+) bytes/)?.[1]);
  return ["free", "inactive", "speculative"].reduce((total, key) =>
    total + Number(output.match(new RegExp("Pages " + key + ":\\s+(\\d+)"))?.[1]) * page, 0);
}

export function sampleHost({ system = os, platform = process.platform, run = execFileSync, now = Date.now } = {}) {
  const at = now();
  let ram = null, total_bytes;
  let cpu = null;
  try {
    const total = system.totalmem();
    const free = platform === "darwin" ? availableMac(run) : system.freemem();
    if (Number.isFinite(total) && total > 0 && Number.isFinite(free) && free >= 0 && free <= total) {
      ram = 100 * (total - free) / total;
      total_bytes = total;
    }
  } catch { /* RAM indisponível */ }
  try {
    const counters = system.cpus().map(({ times: t }) => [t.user, t.nice, t.sys, t.idle, t.irq]);
    if (counters.length && counters.every((row) => row.every((n) => Number.isFinite(n) && n >= 0))) cpu = counters;
  } catch { /* CPU indisponível */ }
  return { at, cpu, ram, total_bytes };
}

export function cpuDelta(first, last) {
  if (!first.cpu || !last.cpu || first.cpu.length !== last.cpu.length) return null;
  let total = 0;
  let idle = 0;
  for (const [index, row] of last.cpu.entries()) {
    for (const [column, value] of row.entries()) {
      const change = value - first.cpu[index][column];
      if (change < 0) return null;
      total += change;
      if (column === 3) idle += change;
    }
  }
  return total > 0 ? 100 * (total - idle) / total : null;
}

export function hostUsage(samples, current, limits, held = false) {
  const window = limits.cpu_window_seconds * 1000;
  const age = (sample) => current.at - sample.at;
  const history = samples.filter((s) => age(s) > 0 && age(s) <= 180_000);
  const minimum = Math.min(window, 15_000);
  const useful = history.filter((s) => age(s) >= minimum && cpuDelta(s, current) !== null);
  const distance = (s) => Math.abs(window - age(s));
  const full = useful.filter((s) => age(s) >= window);
  let start = (held && full.length ? full : useful).sort((a, b) => distance(a) - distance(b))[0];
  let cpu = start ? cpuDelta(start, current) : null;
  if (cpu > limits.max_cpu_percent && age(start) < window && full.length) {
    start = full.sort((a, b) => distance(a) - distance(b))[0];
    cpu = cpuDelta(start, current);
  }
  const elapsed = start ? age(start) : 0;
  const ram = current.ram;
  const high = cpu > limits.max_cpu_percent && elapsed >= window ? "cpu" :
    ram >= limits.max_ram_percent ? "ram" : null;
  // Uma falha pontual dos contadores não basta para trocar a métrica de recuperação.
  const ramStart = !current.cpu && history.findLast((s) => age(s) >= window);
  const recovered = Number.isFinite(ram) && (ramStart
    ? ram < limits.max_ram_percent && history.every((s) => s.at < ramStart.at ||
      (!s.cpu && Number.isFinite(s.ram) && s.ram < limits.max_ram_percent))
    : elapsed >= window && cpu !== null && cpu < limits.max_cpu_percent);
  return { at: current.at, cpu, ram, elapsed, high, recovered };
}

export function recordSample(samples, current) {
  const previous = samples.at(-1);
  if (!previous || current.at - previous.at >= 10_000) samples.push(current);
  // Uma leitura boa no mesmo intervalo impede a recuperação só pela RAM.
  else if (current.at >= previous.at && current.cpu && !previous.cpu) samples[samples.length - 1] = current;
}

// Só a leitura dos contadores gravados e a atualização da janela usam a trava.
export async function measureHost(options) {
  const { limits, sample = sampleHost, delay = sleep, deadline = Infinity } = options;
  const window = limits.cpu_window_seconds * 1000;
  for (let attempt = 0; ; attempt++) {
    const current = sample(options);
    const wait = withQueueState(options, (state, now) => {
      refreshHolds(state, now);
      state.samples = (state.samples ?? []).filter((s) => s.at <= now);
      if (!freshReading(current, now)) return 0;
      for (const h of state.holds ?? []) {
        if (h.status === "active" && h.resource?.metric === "ram") trackRam(h, limits, current, state.samples);
      }
      const lastCpu = state.samples.findLast((s) => s.cpu);
      if (lastCpu && current.cpu && current.at - lastCpu.at >= 1000 &&
          (current.at - lastCpu.at > 180_000 || cpuDelta(lastCpu, current) === null)) state.samples = [];
      const held = state.holds?.some((h) => h.status === "active" && h.reason === "capacity_high");
      const usage = hostUsage(state.samples, current, limits, held);
      recordSample(state.samples, current);
      state.samples = state.samples.slice(-20);
      const type = options.seq === undefined ? "worker" :
        state.jobs.find((j) => j.seq === options.seq)?.small ? "small" : "heavy";
      if (!Number.isFinite(current.ram) || usage.high === "cpu" || attempt >= 2) return 0;
      if (options.recheck && held) {
        const active = state.holds.filter((h) => h.status === "active" && h.reason === "capacity_high");
        const starts = active.flatMap((h) => Object.values(h.ram_since ?? {})).filter(Number.isFinite);
        const ramWait = starts.length ? Math.max(...starts) + limits.ram_recovery_seconds * 1000 - current.at : 0;
        const cpuWait = !usage.recovered && active.some((h) => h.resource.metric === "cpu") ? window - usage.elapsed : 0;
        return Math.max(cpuWait, ramWait);
      }
      if (current.ram >= ramThresholds(limits)[type] || !current.cpu) return 0;
      if (usage.cpu === null) return attempt ? 0 : Math.min(window, 15_000);
      if (usage.cpu > limits.max_cpu_percent) return window - usage.elapsed;
      return 0;
    });
    if (wait <= 0) return current;
    if (current.at + wait > deadline) return null;
    await delay(wait);
  }
}

function testHasPreference(state, now, limits, running) {
  refreshPreference(state, now);
  const wait = limits.worker_wait_minutes * 60_000;
  const until = state.worker_preference?.until ?? -Infinity;
  if (now < until) return true;
  // Não gaste a única janela de um pedido enquanto a vaga está ocupada.
  if (running) return state.jobs.some((j) => j.lane === "heavy" && j.status === "queued" && !j.small &&
    (j.deadline === undefined || j.deadline >= now));
  if (now < Math.max(until, state.last_test_end ?? -Infinity) + preferenceMs) return false;
  let oldest;
  for (const job of state.jobs) {
    if (job.lane !== "heavy" || job.status !== "queued" || job.preference_used) continue;
    if (job.deadline !== undefined && job.deadline < now + preferenceMs) continue;
    const created = Date.parse(job.created_at);
    if (created + wait <= now && (!oldest || created < Date.parse(oldest.created_at))) oldest = job;
  }
  if (!oldest) return false;
  oldest.preference_used = true;
  state.worker_preference = { seq: oldest.seq, until: now + preferenceMs };
  return true;
}

function freshReading(current, now) {
  return Number.isFinite(current.at) && current.at <= now && now - current.at <= clockSkewMs;
}

function declaredRam(job, current, limits) {
  const mb = Number.isSafeInteger(job.memory_mb) && job.memory_mb > 0 ? job.memory_mb : job.small ? limits.small_max_mb : 0;
  if (!mb) return 0;
  const { total_bytes: total, test_memory: measured } = current;
  if (!Number.isFinite(total) || total <= 0) return Infinity;
  // A variação do uso global não comprova quanto o próprio pesado já ocupa.
  const bytes = !job.small && Number.isSafeInteger(job.seq) && measured?.seq === job.seq && measured.at === current.at &&
    Number.isSafeInteger(measured.bytes) && measured.bytes >= 0 && measured.bytes <= total * current.ram / 100 ? measured.bytes : 0;
  return 100 * Math.max(0, mb * 1024 ** 2 - bytes) / total;
}

function testRam(job, current, limits, reviewer) {
  const declared = declaredRam(job, current, limits);
  if (job.small) return declared;
  // Só o horário ISO gravado pela fila comprova o fim da partida do pesado.
  const start = typeof job.admitted_at === "string" ? Date.parse(job.admitted_at) : NaN;
  const valid = Number.isFinite(start) && new Date(start).toISOString() === job.admitted_at;
  const startup = reviewer || (valid && current.at - start >= sharedReserveMs) ? 0 : limits.heavy_cost.ram;
  return Math.max(0, Math.max(declared, startup) - (job.reserve?.ram ?? 0));
}

export function admitHost(state, now, { limits, current, resources, kind = "heavy", reserve: request, small = false, memoryMb, working, recheck, repo, createCapacity }) {
  refreshReservations(state, now);
  const running = state.jobs.filter((j) => j.lane === "heavy" && j.status === "running");
  const workers = state.workers ?? [];
  const counts = { heavy: running.length, worker: workers.length };
  const held = state.holds?.some((h) => h.status === "active" && h.reason === "capacity_high");
  const usage = hostUsage(state.samples ?? [], current, limits, held);
  const { cpu, ram } = usage;
  const capacity = cpu === null || ram === null ? "unmeasured" : "open";
  const info = { high_baseline: !workers.length && !running.length && ram > limits.ram_budget.worktrees,
    cpu_percent: cpu, ram_percent: ram, cpu_window_seconds: usage.elapsed / 1000, capacity };
  const deny = (reason, extra) => ({
    ...info, ok: false, status: "hold", reason, capacity: capacity === "open" ? "held" : capacity,
    action: "Aguarde e repita a guarda antes de iniciar.", ...extra,
  });
  const duringTest = kind === "worker" && running.length > 0;
  if (!freshReading(current, now)) {
    if (recheck) return { ...info, capacity: "unmeasured", holds: state.holds ?? [] };
    if (duringTest && current.at < state.last_reviewer_end) return deny("reviewer_reserved");
    return deny("ram_unavailable", { metric: "ram" });
  }
  const holds = recheckHolds(state, now, { limits, usage, counts, resources, working, createCapacity });
  if (recheck) return { ...info, capacity: holds.some((h) => h.status === "active") ? "held" : capacity, holds };
  const type = small ? "small" : kind;
  const active = holds.filter((h) => h.status === "active" && ["all", kind].includes(h.scope) &&
    (!h.ram_since || Object.hasOwn(h.ram_since, type)) &&
    (!h.resource.repo || (repo && h.resource.repo === path.resolve(repo))));
  const blocking = active.find((h) => !["capacity_high", "count_limit"].includes(h.reason)) ?? active[0];
  if (blocking) return deny(["capacity_high", "count_limit"].includes(blocking.reason) ? blocking.reason : "hold",
    { id: blocking.id, hold_reason: blocking.reason, metric: blocking.resource.metric });
  if (!Number.isFinite(ram)) return deny("ram_unavailable", { metric: "ram" });
  const reviewer = kind === "worker" && request === "reviewer";
  if (kind === "worker") {
    if (duringTest && !request) return deny("test_running");
    if (testHasPreference(state, now, limits, running.length)) return deny("test_waiting");
    if (duringTest && workers.length === 1 && workers[0].kind !== request) {
      running[0].next_turn = { kind: request, end: Date.parse(workers[0].expires_at) };
    }
  }
  const max = kind === "heavy" ? limits.max_heavy_tests : limits.max_workers;
  if (max !== null && counts[kind] >= max) return deny("count_limit");
  if (duringTest && (workers.length || current.at < state.last_reviewer_end)) return deny("reviewer_reserved");
  if (duringTest) {
    const turn = running[0].next_turn;
    if (turn && turn.end === state.last_reviewer_end && now < turn.end + 60_000 && turn.kind !== request &&
        ["worker", "reviewer"].includes(turn.kind)) return deny("reviewer_reserved");
    delete running[0].next_turn;
  }
  if (capacity === "unmeasured" && running.length + workers.length) return deny("unmeasured_serial");
  const recent = [...running, ...workers].map((j) => j.reserve).filter(Boolean);
  const reserved = (key) => recent.reduce((sum, r) => sum + r[key], 0);
  if (cpu !== null && cpu + reserved("cpu") > limits.max_cpu_percent) return deny("capacity_high", { metric: "cpu" });
  const projected = ram + reserved("ram");
  const cost = reviewer ? limits.reviewer_cost : limits[kind + "_cost"];
  if (kind === "worker" && request && !duringTest) {
    // Dê à fila uma chance de concluir a recuperação e obter a vaga antes de cruzar o teto de novo.
    const pending = state.jobs.find((j) => {
      const ceiling = j.small ? limits.small_ram_percent : limits.max_ram_percent;
      return j.lane === "heavy" && j.status === "queued" && (j.deadline === undefined || j.deadline >= now) &&
        projected < ceiling && projected + cost.ram >= ceiling &&
        (!j.small || projected + declaredRam(j, current, limits) <= limits.abort_ram_percent);
    });
    if (pending) {
      const grace = limits.ram_recovery_seconds * 1000 + 60_000;
      pending.ram_turn_until ??= now + grace;
      if (now < pending.ram_turn_until && pending.ram_turn_until <= now + grace) return deny("test_waiting");
    }
  }
  if (duringTest) {
    const declared = running.reduce((sum, job) => sum + testRam(job, current, limits, reviewer), 0);
    if (!Number.isFinite(declared)) return deny("ram_unavailable", { metric: "ram" });
    const projected_ram_percent = projected + cost.ram + declared;
    if (projected_ram_percent > limits.worker_ram_percent) return deny("ram_reservation", { metric: "ram", projected_ram_percent });
    // Não interrompa a recuperação de RAM para o próximo pesado.
    if (!reviewer && ram < limits.max_ram_percent && ram + cost.ram >= limits.max_ram_percent &&
        holds.some((h) => h.status === "active" && h.ram_since?.heavy != null)) return deny("capacity_high", { metric: "ram" });
  }
  if (projected >= ramThresholds(limits)[type]) return deny("capacity_high", { metric: "ram" });
  if (small) {
    const declared = declaredRam({ small, memory_mb: memoryMb }, current, limits);
    if (!Number.isFinite(declared)) return deny("ram_unavailable", { metric: "ram" });
    const projected_ram_percent = projected + declared;
    if (projected_ram_percent > limits.abort_ram_percent) return deny("ram_reservation", { metric: "ram", projected_ram_percent });
  }
  const duration = reviewer || duringTest ? sharedReserveMs : (limits.cpu_window_seconds + 30) * 1000;
  const expires_at = new Date(now + duration).toISOString();
  const reserve = { ...cost, expires_at };
  if (small) info.heavy_blocked = projected >= limits.max_ram_percent ||
    holds.some((h) => h.status === "active" && h.ram_since && Object.hasOwn(h.ram_since, "heavy"));
  return { ...info, ok: true, status: "clean", reserve };
}

export async function checkHostCapacity(options) {
  const { reserve, seq, recheck, deadline = Infinity, now = Date.now } = options;
  const timeout = (state) => {
    const kind = state.jobs?.find((j) => j.seq === seq)?.small ? "small" : "heavy";
    const h = state.holds?.find((item) => item.status === "active" && ["all", "heavy"].includes(item.scope) &&
      (!item.ram_since || Object.hasOwn(item.ram_since, kind)) && !item.resource?.repo);
    const running = state.jobs?.some((j) => j.lane === "heavy" && j.status === "running");
    return { ok: false, reason: "timeout", last_reason: h?.reason ?? (running ? "test_running" : "measurement"),
      metric: h?.resource?.metric, id: h?.id };
  };
  if (!recheck && seq === undefined) {
    const disk = checkWorktreeCapacity(options);
    if (!disk.ok) return disk;
  }
  const current = await measureHost(options);
  if (!current || now() > deadline) return timeout(readJson(options.stateFile, {}));
  const resources = checkResources(options);
  const disk = recheck ? {} : checkWorktreeCapacity(options);
  if (!recheck && !disk.ok) return disk;
  const kind = seq === undefined ? "worker" : "heavy";
  const admit = (state, ms, job) => ms > deadline ? timeout(state) :
    admitHost(state, ms, { ...options, current, resources, kind, small: job?.small, memoryMb: job?.memory_mb });
  if (seq !== undefined) {
    return testQueue({ ...options, operation: "claim", input: { lane: "heavy", seq }, admit });
  }
  return withQueueState(options, (state, ms) => {
    const result = admit(state, ms);
    if (recheck) return result;
    if (reserve && result.ok) {
      state.workers ??= [];
      state.workers.push({ kind: reserve, admitted_at: new Date(ms).toISOString(), reserve: result.reserve, expires_at: result.reserve.expires_at });
    } else delete result.reserve;
    return { ...disk, ...result };
  });
}
