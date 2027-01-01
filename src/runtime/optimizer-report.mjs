import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { checkSpec } from "../spec-check.mjs";
import { hostLimits } from "./host-limits.mjs";
import { scanMemory } from "./memory-prune.mjs";
import { readJson } from "./state-file.mjs";
import { collectTelemetry, profileProjects, projectId } from "./telemetry.mjs";
import { runWatchdog, sourceDegraded } from "./watchdog.mjs";

const minute = 60000;
const number = (value) => Number.isFinite(value) && value >= 0 ? value : null;
const percent = (value) => number(value) !== null && value <= 100 ? value : null;
const timestamp = (value) => typeof value === "string" ? Date.parse(value) : NaN;
const record = (value) => value && typeof value === "object" && !Array.isArray(value);

function calibrate(history) {
  const rows = history.filter((r) => record(r) && (percent(r.cpu_percent) !== null || percent(r.ram_percent) !== null));
  function p95(key, valid = percent) {
    const values = rows.map((r) => valid(r[key])).filter((v) => v !== null).sort((a, b) => a - b);
    return values[Math.ceil(values.length * 0.95) - 1] ?? null;
  }
  const cpu = p95("cpu_percent");
  const ram = p95("ram_percent");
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
    queue_wait_p95_min: p95("queue_wait_minutes", number), suggestion };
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
  if (rule_id === "invalid_profile" && /^[\w.\[\]$-]+$/.test(target_id)) return { rule_id, target_id };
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

const sourceCodes = new Set(["ETIMEDOUT", "ENOENT", "offline", "not_configured", "invalid_json", "read_failed",
  "incomplete", "scope", "cursor", "bot_failed", "read_limit", "invalid_project", "container_limit", "inspect_failed", "remote",
  "invalid_docker_host"]);

function telemetrySources(observed, sources) {
  for (const key of ["cpu", "ram", "processes", "docker", "queue", "disk", "orca", "worktrees", "workers", "bots", "items", "automations", "reads"]) {
    const src = observed?.sources?.[key];
    if ((!src || src.consulted === false) && ["reads", "disk", "automations"].includes(key)) continue;
    const status = ["ok", "partial", "timeout", "error", "unavailable"].includes(src?.status) ? src.status : "unavailable";
    sources[key] = { status: src?.consulted === false ? "unavailable" : status };
    if (sourceCodes.has(src?.code)) sources[key].code = src.code;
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
  const calibration = calibrate(history);
  if (state.observed_history !== undefined && (!Array.isArray(state.observed_history) || (history.length && !calibration.samples))) {
    sources.history = { status: "partial" };
  }
  const memory = memoryReport(inventory, generated_at, sources);
  const specs = scanSpecs(specDir, sources);
  const degraded = Object.entries(sources).some(([key, s]) => sourceDegraded(key, s) && s.code !== "git_budget");
  const active = bottlenecks.filter((a) => a.rule_id !== "agent_failed" || a.failed_at === undefined || ms - a.failed_at <= 1440 * minute);
  const attention = active.length || silent_waits.length || specs?.failed.length ||
    memory.some((m) => !["healthy", "empty"].includes(m.status)) || calibration.suggestion !== "keep" || capacity === "held";
  const status = degraded ? "degraded" : attention ? "attention" : "healthy";
  return {
    schema_version: 1, kind: "optimizer_report", status, generated_at,
    summary_line: `${status} cpu=${cpu_percent} ram=${ram_percent} capacity=${capacity} bottlenecks=${active.length} silent_waits=${silent_waits.length} suggestion=${calibration.suggestion}`,
    capacity: { cpu_percent, ram_percent, max: limits.max_cpu_percent === limits.max_ram_percent ? limits.max_cpu_percent : null,
      max_cpu_percent: limits.max_cpu_percent, max_ram_percent: limits.max_ram_percent, state: capacity },
    containers, parallelism, calibration, bottlenecks, silent_waits, memory, specs, sources, model_calls: 0, network_calls: 0,
  };
}
