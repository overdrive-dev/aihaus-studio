import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { testQueue, withQueueState } from "./gates.mjs";
import { checkResources, recheckHolds, refreshHolds } from "./holds.mjs";
import { readJson } from "./state-file.mjs";
import { checkWorktreeCapacity } from "./watchdog.mjs";

const schema = JSON.parse(readFileSync(new URL("../../schema/host-limits.schema.json", import.meta.url), "utf8"));

function fields(input, rules, defaults = {}, name = "host_limits") {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(name + " inválido.");
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(rules, key)) throw new Error(name + "." + key + " desconhecido.");
  }
  const result = {};
  for (const [key, rule] of Object.entries(rules)) {
    const field = name + "." + key;
    const value = input[key] === undefined ? defaults[key] ?? rule.default : input[key];
    if (rule.$ref) {
      result[key] = fields(value, schema.$defs.cost.properties, rule.default, field);
      continue;
    }
    if (value === null && rule.type.includes("null")) {
      result[key] = null;
      continue;
    }
    const valid = rule.type.includes("string") ? typeof value === "string" && value.trim() :
      (rule.type.includes("number") ? Number.isFinite(value) : Number.isSafeInteger(value)) &&
        value >= rule.minimum && (rule.maximum === undefined || value <= rule.maximum);
    if (!valid) throw new Error(field + " inválido.");
    result[key] = value;
  }
  return result;
}

export function hostLimits(profile = {}) {
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) throw new Error("--profile inválido.");
  const limits = fields(profile.host_limits === undefined ? {} : profile.host_limits, schema.properties);
  const command = limits.orca_command;
  if (command && /\.(?:bat|cmd)$/i.test(command.trim())) {
    throw new Error("host_limits.orca_command não aceita .cmd ou .bat. Informe o executável diretamente.");
  }
  if (command && (command !== command.trim() || /["\x00-\x1f]/.test(command) ||
      /\s--?\w+(?:\s|=|$)/.test(command.split(/[\\/]/).at(-1)) && !/\.exe$/i.test(command) ||
      (!/[\\/]/.test(command) && /\s/.test(command)))) {
    throw new Error("host_limits.orca_command exige um único executável sem argumentos.");
  }
  if (limits.resume_percent >= Math.min(limits.max_cpu_percent, limits.max_ram_percent)) {
    throw new Error("resume_percent deve ser menor que max_cpu_percent e max_ram_percent.");
  }
  return limits;
}

function availableMac(run) {
  const output = run("vm_stat", [], { encoding: "utf8", timeout: 5000 });
  const page = Number(output.match(/page size of (\d+) bytes/)?.[1]);
  return ["free", "inactive", "speculative"].reduce((total, key) =>
    total + Number(output.match(new RegExp("Pages " + key + ":\\s+(\\d+)"))?.[1]) * page, 0);
}

export function sampleHost({ system = os, platform = process.platform, run = execFileSync, now = Date.now } = {}) {
  let ram = null;
  let cpu = null;
  try {
    const total = system.totalmem();
    const free = platform === "darwin" ? availableMac(run) : system.freemem();
    if (Number.isFinite(total) && total > 0 && Number.isFinite(free) && free >= 0 && free <= total) {
      ram = 100 * (total - free) / total;
    }
  } catch { /* RAM indisponível */ }
  try {
    const counters = system.cpus().map(({ times: t }) => [t.user, t.nice, t.sys, t.idle, t.irq]);
    if (counters.length && counters.every((row) => row.every((n) => Number.isFinite(n) && n >= 0))) cpu = counters;
  } catch { /* CPU indisponível */ }
  return { at: now(), cpu, ram };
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
    ram > limits.max_ram_percent ? "ram" : null;
  // Sem CPU, a própria série de RAM precisa cobrir a janela de retomada.
  const ramStart = history.findLast((s) => age(s) >= window && s.ram !== null);
  const span = elapsed || (ramStart ? age(ramStart) : 0);
  const recovered = span >= window && (cpu !== null || ram !== null) &&
    (cpu === null || cpu <= limits.resume_percent) && (ram === null || ram <= limits.resume_percent) &&
    history.every((s) => age(s) > span || (s.ram === null ? cpu !== null : s.ram <= limits.resume_percent));
  return { cpu, ram, elapsed, high, recovered };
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
      const lastCpu = state.samples.findLast((s) => s.cpu);
      if (lastCpu && current.cpu && current.at - lastCpu.at >= 1000 &&
          (current.at - lastCpu.at > 180_000 || cpuDelta(lastCpu, current) === null)) state.samples = [];
      const held = state.holds?.some((h) => h.status === "active" && h.reason === "capacity_high");
      const usage = hostUsage(state.samples, current, limits, held);
      const previous = state.samples.at(-1);
      if (!previous || current.at - previous.at >= 10_000) {
        state.samples = [...state.samples.slice(-19), current];
      }
      if (usage.high || (usage.recovered && !current.cpu) || attempt >= 2) return 0;
      if (options.recheck && held && (current.cpu || current.ram !== null) &&
          (current.ram === null || current.ram <= limits.resume_percent) &&
          usage.elapsed < window) return window - usage.elapsed;
      if (!current.cpu) return 0;
      if (usage.cpu === null) return attempt ? 0 : Math.min(window, 15_000);
      if (usage.cpu > limits.max_cpu_percent) return window - usage.elapsed;
      return 0;
    });
    if (wait <= 0) return current;
    if (current.at + wait > deadline) return null;
    await delay(wait);
  }
}

export function admitHost(state, now, { limits, current, resources, kind = "heavy", working, recheck, repo, createCapacity }) {
  const running = state.jobs.filter((j) => j.lane === "heavy" && j.status === "running");
  const workers = state.workers ?? [];
  const counts = { heavy: running.length, worker: workers.length };
  const held = state.holds?.some((h) => h.status === "active" && h.reason === "capacity_high");
  const usage = hostUsage(state.samples ?? [], current, limits, held);
  const holds = recheckHolds(state, now, { limits, usage, counts, resources, working, createCapacity });
  const { cpu, ram } = usage;
  const capacity = cpu === null || ram === null ? "unmeasured" : "open";
  const info = { cpu_percent: cpu, ram_percent: ram, cpu_window_seconds: usage.elapsed / 1000, capacity };
  if (recheck) return { ...info, capacity: holds.some((h) => h.status === "active") ? "held" : capacity, holds };
  const deny = (reason, extra) => ({
    ...info, ok: false, status: "hold", reason, capacity: capacity === "open" ? "held" : capacity,
    action: "Aguarde e repita a guarda antes de iniciar.", ...extra,
  });
  const active = holds.filter((h) => h.status === "active" && ["all", kind].includes(h.scope) &&
    (!h.resource.repo || (repo && h.resource.repo === path.resolve(repo))));
  const blocking = active.find((h) => !["capacity_high", "count_limit"].includes(h.reason)) ?? active[0];
  if (blocking) return deny(["capacity_high", "count_limit"].includes(blocking.reason) ? blocking.reason : "hold",
    { id: blocking.id, hold_reason: blocking.reason, metric: blocking.resource.metric });
  const max = kind === "heavy" ? limits.max_heavy_tests : limits.max_workers;
  if (max !== null && counts[kind] >= max) return deny("count_limit");
  if (capacity === "unmeasured" && running.length + workers.length) return deny("unmeasured_serial");
  const recent = [...running, ...workers].map((j) => j.reserve).filter((r) => r && Date.parse(r.expires_at) > now);
  const reserved = (key) => recent.reduce((sum, r) => sum + r[key], 0);
  if ((cpu !== null && cpu + reserved("cpu") > limits.max_cpu_percent) ||
      (ram !== null && ram + reserved("ram") > limits.max_ram_percent)) return deny("capacity_high");
  const expires_at = new Date(now + (limits.cpu_window_seconds + 30) * 1000).toISOString();
  const reserve = { ...limits[kind + "_cost"], expires_at };
  return { ...info, ok: true, status: "clean", reserve };
}

export async function checkHostCapacity(options) {
  const { reserve, seq, recheck, deadline = Infinity, now = Date.now } = options;
  const timeout = (state) => {
    const h = state.holds?.find((item) => item.status === "active" && ["all", "heavy"].includes(item.scope));
    return { ok: false, reason: "timeout", last_reason: h?.reason ?? "measurement", id: h?.id };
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
  const admit = (state, ms) => ms > deadline ? timeout(state) :
    admitHost(state, ms, { ...options, current, resources, kind });
  if (seq !== undefined) {
    return testQueue({ ...options, operation: "claim", input: { lane: "heavy", seq }, admit });
  }
  return withQueueState(options, (state, ms) => {
    const result = admit(state, ms);
    if (recheck) return result;
    if (reserve && result.ok) {
      state.workers ??= [];
      state.workers.push({ admitted_at: new Date(ms).toISOString(), reserve: result.reserve, expires_at: result.reserve.expires_at });
    } else delete result.reserve;
    return { ...disk, ...result };
  });
}
