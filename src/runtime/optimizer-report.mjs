import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { checkSpec } from "../spec-check.mjs";
import { hostLimits } from "./host-limits.mjs";
import { scanMemory } from "./memory-prune.mjs";
import { readJson } from "./state-file.mjs";
import { collectTelemetry, profileProjects, projectId } from "./telemetry.mjs";
import { runWatchdog, safeSource, sourceDegraded, sourceNames } from "./watchdog.mjs";

const minute = 60000;
const number = (value) => Number.isFinite(value) && value >= 0 ? value : null;
const percent = (value) => number(value) !== null && value <= 100 ? value : null;
const timestamp = (value) => typeof value === "string" ? Date.parse(value) : NaN;
const record = (value) => value && typeof value === "object" && !Array.isArray(value);

function p95(values) {
  values.sort((a, b) => a - b);
  return values[Math.ceil(values.length * 0.95) - 1] ?? null;
}

function waitStats(values) {
  const queue_wait_p95_min = p95(values);
  return { queue_wait_samples: values.length, queue_wait_p95_min,
    queue_wait_high: values.length >= 48 && queue_wait_p95_min > 30 };
}

const unknown = "desconhecido";
const maxPath = 4096;

function queuePath(value) {
  if (typeof value !== "string" || value.length > maxPath || !path.isAbsolute(value)) return null;
  const root = path.resolve(value);
  return process.platform === "win32" ? root.toLowerCase() : root;
}

function queueResolver({ projects, slots }) {
  const entries = projects.map(({ id, repo_path, report_id }) => {
    const root = queuePath(repo_path);
    return { id, root, prefix: root && path.join(root, path.sep), git: root && path.join(root, ".git"),
      report: id === unknown ? slots.get(id) : report_id };
  });
  return ({ project, cwd }) => {
    if ([project, cwd].some((v) => v != null && (typeof v !== "string" || v.length > maxPath))) return unknown;
    const dir = queuePath(cwd);
    const key = queuePath(project);
    const roots = entries.filter((p) => dir && p.root === dir);
    const matches = project == null ? roots : entries.filter((p) => project === p.id || (key && (key === p.root || key === p.git)));
    if (matches.length !== 1 || roots.some((p) => p !== matches[0])) return unknown;
    const [p] = matches;
    if (!p.root || !slots.get(p.id) || (p.report !== p.id && slots.has(p.report)) ||
        entries.some((other) => other !== p && other.report === p.report)) return unknown;
    // Sem ficha explícita, o Git da pasta externa também atende à subpasta de outro projeto.
    if (key && dir && entries.some((other) => other.root !== p.root && other.root?.startsWith(p.prefix) &&
        dir.startsWith(other.prefix))) return unknown;
    return p.report;
  };
}

function projectWaits(rows, stateFile, inventory, now) {
  const jobs = [];
  const cancelled = [];
  if (rows.length && stateFile) {
    try {
      const saved = readJson(stateFile);
      const resolve = queueResolver(inventory);
      for (const job of Array.isArray(saved?.jobs) ? saved.jobs : []) {
        if (job?.lane !== "heavy") continue;
        const pending = job.status === "queued" && job.admitted_at == null;
        const end = pending ? Infinity : timestamp(job.admitted_at);
        const start = timestamp(job.created_at);
        if (timestamp(job.heartbeat_at) < start || (job.status === "queued" && !pending)) continue;
        if (start < end) jobs.push({ id: resolve(job), start, end });
        else if (job.status === "cancelled" && job.admitted_at == null && Number.isFinite(start)) cancelled.push(start);
      }
    } catch { /* A espera do host independe da disponibilidade da fila detalhada. */ }
  }
  const groups = new Map();
  for (const row of rows) {
    const at = timestamp(row.collected_at);
    const queued = jobs.filter(({ start, end }) => start <= at && at < end);
    const waits = new Map();
    // A fila é lida antes de collected_at. Recupere o instante da medição pela idade do mais antigo.
    const age = Math.round(row.queue_wait_minutes * minute);
    const missing = row.heavy_queued - queued.length;
    const oldest = queued.reduce((min, j) => Math.min(min, j.start), Infinity);
    // O heartbeat pode continuar após o cancelamento. Só a entrada ajuda a reconstituir a medição.
    const possible = missing > 0 ? cancelled.filter((start) => start >= at - age - 1000 && start <= at) : [];
    const first = possible.reduce((min, start) => Math.min(min, start), Infinity);
    const measured = Math.min(oldest, first) + age;
    if (!Number.isFinite(at) || at > now || missing < 0 || measured > at || at - measured > 1000 ||
        queued.some((j) => j.start > measured) || jobs.some((j) => j.start <= measured && measured < j.end && j.end <= at) ||
        possible.filter((start) => start <= measured).length < missing) {
      waits.set(unknown, row.queue_wait_minutes);
    } else {
      for (const { id, start } of queued) {
        waits.set(id, Math.max(waits.get(id) ?? 0, (measured - start) / minute));
      }
      if (missing) waits.set(unknown, Math.max(waits.get(unknown) ?? 0, (measured - first) / minute));
    }
    for (const [id, wait] of waits) {
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(wait);
    }
  }
  return Array.from(groups, ([project_id, values]) => ({ project_id, ...waitStats(values) }));
}

function calibrate(history, stateFile, inventory, now) {
  const rows = history.filter((r) => record(r) && (percent(r.cpu_percent) !== null || percent(r.ram_percent) !== null));
  const queue = history.filter((r) => Number.isSafeInteger(r?.heavy_queued) && r.heavy_queued > 0 && number(r.queue_wait_minutes) !== null);
  const cpu = p95(rows.map((r) => percent(r.cpu_percent)).filter((v) => v !== null));
  const ram = p95(rows.map((r) => percent(r.ram_percent)).filter((v) => v !== null));
  const measured = rows.filter((r) => ["held", "open", "high"].includes(r.capacity));
  const held = measured.filter((r) => r.capacity === "held" && r.capacity_high === true);
  let suggestion = "keep";
  if (rows.length >= 48) {
    if (rows.some((r) => number(r.heavy_running) > 0 && (percent(r.cpu_percent) > 95 || percent(r.ram_percent) > 95))) {
      suggestion = "reserve_more";
    } else if (held.some((r) => r.heavy_running === 0)) suggestion = "review_baseline";
    else if (cpu !== null && ram !== null && cpu < 60 && ram < 60 &&
        rows.some((r) => r.capacity !== "held" && number(r.heavy_queued) > 0)) {
      suggestion = "reserve_less";
    }
  }
  return { samples: rows.length, cpu_p95: cpu, ram_p95: ram,
    held_percent: measured.length ? 100 * held.length / measured.length : null,
    ...waitStats(queue.map((r) => r.queue_wait_minutes)), queue_wait_by_project: projectWaits(queue, stateFile, inventory, now), suggestion };
}

// Um byte extra detecta crescimento após o stat sem ler o restante do arquivo.
function readReportFile(file) {
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    if (size > 256 * 1024) return null;
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const bytes = readSync(fd, buffer, offset, buffer.length - offset);
      if (!bytes) break;
      offset += bytes;
    }
    return offset === size ? buffer.toString("utf8", 0, size) : null;
  } finally { closeSync(fd); }
}

function scanSpecs(dir, sources) {
  const result = { checked: 0, failed: [] };
  if (!dir) return result;
  try {
    const names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
    sources.specs = { status: "ok" };
    for (const [i, name] of names.entries()) {
      try {
        const text = readReportFile(path.join(dir, name));
        if (text === null) { sources.specs.status = "partial"; continue; }
        const { ok, missing } = checkSpec(text);
        result.checked++;
        if (!ok) result.failed.push({ id: i + 1, missing: missing.map((code) => code.startsWith("worker_done") ? "lessons" : code) });
      } catch { sources.specs.status = "partial"; }
    }
    return result;
  } catch {
    sources.specs = { status: "unavailable" };
    return null;
  }
}

function memoryReport({ projects, rejected }, now, sources) {
  const memory = projects.map(({ report_id: project_id, repo_path: repoDir }) => {
    try {
      if (statSync(repoDir).isDirectory()) {
        const { status, summary, files_scanned, partial, budget_only } = scanMemory({ repoDir, now, report: true, readText: readReportFile });
        return { project_id, status: partial ? "partial" : files_scanned ? status : "empty", files_scanned, summary,
          ...(budget_only ? { code: "git_budget" } : {}) };
      }
    } catch { /* Um projeto inacessível não interrompe os demais. */ }
    return { project_id, status: "unavailable", files_scanned: 0, summary: null };
  });
  const missing = memory.filter((m) => !m.summary).length;
  const incomplete = missing || rejected.length || memory.some((m) => m.status === "partial");
  sources.memory = { status: incomplete ? (memory.length > missing ? "partial" : "unavailable") : "ok" };
  if (incomplete && !missing && !rejected.length && memory.every((m) => m.status !== "partial" || m.code === "git_budget")) {
    sources.memory.code = "git_budget";
  }
  return memory;
}

const silent = new Set(["queue_deadlock", "queue_freeze", "ghost_doing", "idle_chat_no_outcome", "worker_silent",
  "worker_exited", "decision_candidate", "waiting_item", "hold_expired", "hold_recovered"]);

function finding({ rule_id, target_id, elapsed_minutes, since, updated_at, failed_at, count, code, reasons, autonomy_action }, projects) {
  if (rule_id === "invalid_profile" && /^[\w.\[\]$-]+$/.test(target_id)) return { rule_id, target_id, code };
  const pattern = rule_id === "hold_recovered" || rule_id === "hold_expired" ? /^[\w:.-]+\/[\w:.-]+$/ : /^[\w:.-]+$/;
  const id = rule_id === "disk_low" ? projectId(target_id) ?? projects.find((p) => p.id === target_id)?.report_id ?? null :
    typeof target_id === "string" && pattern.test(target_id) ? target_id : null;
  const result = { rule_id, target_id: id };
  if (rule_id === "container_risk") Object.assign(result, { reasons, autonomy_action });
  if (rule_id === "containers_stopped" || rule_id === "container_restart" || rule_id === "container_unlimited") {
    Object.assign(result, { code, autonomy_action });
    if (count !== undefined) result.count = count;
  }
  if (number(failed_at) !== null) result.failed_at = failed_at;
  if (number(elapsed_minutes) !== null) result.elapsed_minutes = elapsed_minutes;
  if (number(since ?? updated_at) !== null) result.since = since ?? updated_at;
  return result;
}

function telemetrySources(observed, sources) {
  for (const key of sourceNames) {
    const src = safeSource(observed?.sources?.[key]);
    if ((!src || src.consulted === false) && ["reads", "disk", "automations"].includes(key)) continue;
    sources[key] = { status: src?.consulted === false ? "unavailable" : src?.status ?? "unavailable" };
    if (src?.code) sources[key].code = src.code;
  }
}

export function optimizerReport({ profile, stateFile, watchdogFile, specDir, now = Date.now, collect = collectTelemetry }) {
  const limits = hostLimits(profile);
  const inventory = profileProjects(profile);
  const sources = {};
  let state = {};
  try {
    const saved = readJson(watchdogFile);
    if (!record(saved)) throw new SyntaxError();
    state = saved;
    sources.watchdog = { status: "ok" };
  } catch (err) {
    sources.watchdog = { status: err.code === "ENOENT" ? "unavailable" : "error" };
  }
  let observed = state.observed;
  const age = now() - timestamp(observed?.collected_at);
  if (!(age >= 0 && age <= 20 * minute && record(observed.host) && record(observed.orca) && record(observed.sources))) {
    try { observed = collect({ profile, stateFile, watchdogFile, dryRun: true, now }); }
    catch { observed = null; sources.collector = { status: "error" }; }
  }
  const ms = now();
  const generated_at = new Date(ms).toISOString();
  const bottlenecks = [];
  const silent_waits = [];
  const elapsed = ms - timestamp(state.last_checked_at);
  const collectionAge = ms - timestamp(state.observed?.collected_at);
  if (!Number.isFinite(elapsed) || elapsed < 0 || collectionAge < 0) {
    if (sources.watchdog.status === "ok") sources.watchdog.status = "unavailable";
  }
  const stale = Math.max(elapsed || 0, collectionAge || 0);
  if (!Number.isFinite(collectionAge) || stale > 45 * minute) {
    bottlenecks.push({ rule_id: "watcher_stalled", elapsed_minutes: stale > 45 * minute ? Math.floor(stale / minute) : null });
  }

  // A análise inclui problemas em cooldown sem consumir a próxima notificação.
  try {
    const snapshot = { ...state, alert_history: {}, capacity_alert_history: {}, idle_worktree_history: {} };
    const watch = runWatchdog({ snapshot, observed, profile, now: generated_at, dryRun: true });
    for (const alert of watch.alerts) {
      if (alert.rule_id === "state_corrupt") sources.watchdog.status = "error";
      (silent.has(alert.rule_id) ? silent_waits : bottlenecks).push(finding(alert, inventory.projects));
    }
  } catch { sources.watchdog.status = "error"; }
  telemetrySources(observed, sources);
  const host = observed?.host;
  const orca = observed?.orca;
  const containers = { running: number(host?.containers_running), inspected: number(host?.containers?.inspected),
    marked: number(host?.containers?.marked), skipped: number(host?.containers?.skipped),
    stopped_over_24h: number(host?.containers?.stopped_over_24h) };
  function metric(key, value) {
    if (sources[key].status !== "ok") return null;
    if (value === null) sources[key].status = "unavailable";
    return value;
  }
  const cpu_percent = metric("cpu", percent(host?.cpu_percent));
  const ram_percent = metric("ram", percent(host?.ram_percent));
  const parallelism = {
    workers: { current: metric("workers", number(orca?.workers_active)), limit: limits.max_workers },
    heavy: { running: metric("queue", number(host?.heavy_running)), queued: metric("queue", number(host?.heavy_queued)),
      observed: metric("processes", number(host?.heavy_observed)), limit: limits.max_heavy_tests },
    worktrees: { idle: metric("worktrees", Array.isArray(orca?.idle_worktrees) ? orca.idle_worktrees.length : null) },
  };
  const capacity = host?.capacity === "held" ? "held" :
    cpu_percent > limits.max_cpu_percent || ram_percent >= limits.max_ram_percent ? "high" :
    cpu_percent === null || ram_percent === null || host?.capacity !== "open" ? "unmeasured" : "open";
  const history = Array.isArray(state.observed_history) ? state.observed_history.slice(-96) : [];
  const calibration = calibrate(history, stateFile, inventory, ms);
  if (state.observed_history !== undefined && (!Array.isArray(state.observed_history) || (history.length && !calibration.samples))) {
    sources.history = { status: "partial" };
  }
  const memory = memoryReport(inventory, generated_at, sources);
  const specs = scanSpecs(specDir, sources);
  const degraded = Object.entries(sources).some(([key, s]) => sourceDegraded(key, s) && s.code !== "git_budget");
  const active = bottlenecks.filter((a) => a.rule_id !== "agent_failed" || a.failed_at === undefined || ms - a.failed_at <= 1440 * minute);
  const attention = active.length || silent_waits.length || specs?.failed.length ||
    memory.some((m) => !["healthy", "empty"].includes(m.status)) || calibration.suggestion !== "keep" || capacity === "held" ||
    calibration.queue_wait_high;
  const status = degraded ? "degraded" : attention ? "attention" : "healthy";
  const queueP95 = calibration.queue_wait_p95_min;
  return {
    schema_version: 1, kind: "optimizer_report", status, generated_at,
    summary_line: `${status} cpu=${cpu_percent} ram=${ram_percent} capacity=${capacity} bottlenecks=${active.length} silent_waits=${silent_waits.length} suggestion=${calibration.suggestion}` +
      ` queue_p95_min=${queueP95 === null ? null : Number(queueP95.toFixed(2))} queue_n=${calibration.queue_wait_samples} queue_high=${calibration.queue_wait_high}`,
    capacity: { cpu_percent, ram_percent, max: limits.max_cpu_percent === limits.max_ram_percent ? limits.max_cpu_percent : null,
      max_cpu_percent: limits.max_cpu_percent, max_ram_percent: limits.max_ram_percent, state: capacity },
    containers, parallelism, calibration, bottlenecks, silent_waits, memory, specs, sources, model_calls: 0, network_calls: 0,
  };
}
