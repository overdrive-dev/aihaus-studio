import path from "node:path";
import { realpathSync, statSync } from "node:fs";
import { listLinkedWorktrees, withQueueState } from "./gates.mjs";
import { checkWorktreeCapacity } from "./watchdog.mjs";
import { readJson } from "./state-file.mjs";

const diskReasons = ["disk_low", "disk_unavailable"];
const repoReasons = ["worktree_limit", "worktree_count_unavailable"];
const iso = (ms) => new Date(ms).toISOString();

// Uma pasta descartável pode desaparecer entre o HOLD e a próxima medição.
function volumeRoot(dir) {
  let root = realpathSync.native(dir);
  const stat = statSync(root);
  if (!stat.isDirectory()) throw new Error("--worktree deve ser uma pasta existente.");
  while (path.dirname(root) !== root && statSync(path.dirname(root)).dev === stat.dev) {
    root = path.dirname(root);
  }
  return root;
}

function resourceFor({ reason, worktreePath, repo, config = {}, metric, scope = "all" }, limits) {
  if (diskReasons.includes(reason) || repoReasons.includes(reason)) {
    const { min_free_gb = 10, max_worktrees = limits.max_worktrees } = config;
    if (![min_free_gb, max_worktrees].every((v) => Number.isSafeInteger(v) && v > 0)) {
      throw new Error("Informe limites válidos.");
    }
    if (diskReasons.includes(reason)) {
      if (!worktreePath) throw new Error("Informe --worktree.");
      return { kind: "disk", path: volumeRoot(worktreePath), min_free_gb };
    }
    if (!repo) throw new Error("Informe --repo.");
    if (!statSync(repo).isDirectory() || (worktreePath && !statSync(worktreePath).isDirectory())) {
      throw new Error("Informe pastas existentes.");
    }
    return { kind: "worktree", repo: path.resolve(repo), max_worktrees };
  }
  if (reason === "capacity_high" && ["cpu", "ram"].includes(metric)) return { kind: "host", metric };
  if (reason === "count_limit" && ((scope === "heavy" && limits.max_heavy_tests) ||
      (scope === "worker" && limits.max_workers))) return { kind: "count", scope };
  if (reason === "manual" && ["all", "heavy", "worker"].includes(scope)) return { kind: "manual", scope };
  throw new Error("Motivo, escopo, limite ou métrica de hold inválido.");
}

function wait(hold, { session, task, kind }, now) {
  if (typeof session !== "string" || !session.trim()) throw new Error("Informe --session.");
  if (kind !== undefined && !["heavy", "small", "worker"].includes(kind)) throw new Error("--kind inválido.");
  const existing = hold.waiting.find((w) => w.session === session);
  if (!existing) hold.waiting.push({ session, task: task ?? null, since: iso(now), kind: kind ?? "heavy" });
  else if (kind) existing.kind = kind;
}

export function setHold(state, input, now, limits) {
  const { reason, expiresAt } = input;
  const resource = resourceFor(input, limits);
  if (reason === "manual" && !(Date.parse(expiresAt) > now)) throw new Error("expires_at futuro obrigatório.");
  state.holds ??= [];
  let hold = state.holds.find((h) => ["active", "recovered"].includes(h.status) &&
    h.reason === reason && JSON.stringify(h.resource) === JSON.stringify(resource));
  if (!hold) {
    hold = {
      id: "h-" + (state.holds.length + 1), status: "active", reason, scope: resource.scope ?? "all", resource,
      created_at: iso(now), expires_at: reason === "manual" ? expiresAt : null,
      recovered_at: null, released_at: null, waiting: [],
    };
    if (resource.metric === "ram" && input.automatic) hold.ram_since = {};
    state.holds.push(hold);
  }
  if (hold.status === "recovered") hold.created_at = iso(now);
  if (resource.metric === "ram" && !input.automatic) {
    hold.ram_since = { heavy: null, small: null, worker: null };
    hold.ram_checked_at = now;
  }
  if (reason === "manual" && Date.parse(expiresAt) > Date.parse(hold.expires_at)) hold.expires_at = expiresAt;
  hold.status = "active";
  hold.recovered_at = null;
  if (input.session !== undefined) wait(hold, input, now);
  return hold;
}

export function refreshHolds(state, now) {
  for (const h of state.holds ?? []) {
    if (Date.parse(h.recovered_at) > now) h.recovered_at = iso(now);
    if (Date.parse(h.created_at) > now) h.created_at = iso(now);
    if (Date.parse(h.last_ram_above_at) > now) h.last_ram_above_at = iso(now);
    if (h.reason === "manual" && h.status === "active" && Date.parse(h.expires_at) <= now) h.status = "expired";
  }
}

export function manageHold({ operation, limits, ...input }) {
  return withQueueState(input, (state, now) => {
    refreshHolds(state, now);
    if (operation === "status") return { holds: state.holds ?? [] };
    if (operation === "set") return setHold(state, input, now, limits);
    const hold = state.holds?.find((h) => h.id === input.id);
    if (!hold) throw new Error("Hold não encontrado.");
    if (operation === "wait" && hold.status === "active") wait(hold, input, now);
    else if (operation === "release" && (["expired", "recovered"].includes(hold.status) ||
             (hold.reason === "manual" && hold.status === "active"))) {
      hold.status = "released";
      hold.released_at = iso(now);
      hold.waiting = [];
    } else throw new Error("Operação ou transição de hold inválida.");
    return hold;
  });
}

// Git e statfs podem demorar. Só aplique resultados ao mesmo ID na transação.
export function checkResources({ stateFile, statfs, repo, config = {}, projects = [], limits }) {
  const results = new Map();
  for (const { id, status, resource } of readJson(stateFile, {}).holds ?? []) {
    if (!["active", "recovered"].includes(status)) continue;
    if (resource.kind === "worktree") {
      const target = repo ?? config.repo_path;
      const project = config.max_worktrees !== undefined && target && path.relative(target, resource.repo) === "" ? config :
        projects.find((p) => p.repo_path && path.relative(p.repo_path, resource.repo) === "");
      const max = project?.max_worktrees ?? limits.max_worktrees;
      try { results.set(id, { clean: listLinkedWorktrees(resource.repo).length < max, max }); }
      catch { results.set(id, false); }
    } else if (resource.kind === "disk") {
      results.set(id, checkWorktreeCapacity({ worktreePath: resource.path, config: resource, statfs }).ok);
    }
  }
  return results;
}

export function ramThresholds(limits) {
  return { heavy: limits.max_ram_percent, small: limits.small_ram_percent, worker: limits.worker_ram_percent };
}

const maxRamGapMs = 6 * 60_000;

// Uma chave presente indica bloqueio. null aguarda a primeira leitura baixa.
export function trackRam(hold, limits, current, history = []) {
  const thresholds = ramThresholds(limits);
  // O formato antigo tinha um único bloqueio global.
  const since = hold.ram_since ??= { heavy: null, small: null, worker: null };
  const window = limits.ram_recovery_seconds * 1000;
  const last = hold.ram_checked_at ?? Date.parse(hold.created_at) - 1;
  const readings = history.filter((s) => s.at > last && s.at < current.at);
  readings.push(current);
  // A lacuna máxima vale entre leituras consecutivas, mesmo com consultas raras.
  const gap = readings.findLastIndex((s, i) => i > 0 && s.at - readings[i - 1].at > maxRamGapMs);
  for (const { at, ram } of readings.slice(Math.max(0, gap))) {
    for (const [kind, threshold] of Object.entries(thresholds)) {
      if (!Number.isFinite(ram) || ram >= threshold) since[kind] = null;
      else if (Object.hasOwn(since, kind)) {
        if (since[kind] === null || since[kind] > at || at - hold.ram_checked_at > maxRamGapMs) since[kind] = at;
        if (at - since[kind] >= window) delete since[kind];
      }
    }
    hold.ram_checked_at = at;
  }
}

export function recheckHolds(state, now, { limits, usage, counts, resources, working = [], createCapacity = true }) {
  refreshHolds(state, now);
  if (createCapacity) {
    if (usage.high === "cpu") setHold(state, { reason: "capacity_high", metric: "cpu" }, now, limits);
    if (usage.ram >= limits.max_ram_percent) setHold(state, { reason: "capacity_high", metric: "ram", automatic: true }, now, limits);
  }
  for (const h of state.holds ?? []) {
    if (working.length) h.waiting = h.waiting.filter((w) => !working.includes(w.session));
    if (!["active", "recovered"].includes(h.status) || h.reason === "manual") continue;
    let clean = resources?.get(h.id);
    if (h.resource?.kind === "worktree" && clean?.max) {
      h.resource.max_worktrees = clean.max;
      clean = clean.clean;
    }
    if (h.reason === "capacity_high") {
      if (h.resource?.metric === "ram") {
        trackRam(h, limits, usage, state.samples);
        clean = !Object.keys(h.ram_since).length;
      } else if (usage.high === "cpu") clean = false;
      else if (usage.recovered && now - Date.parse(h.created_at) >= limits.cpu_window_seconds * 1000) clean = true;
    }
    if (h.reason === "count_limit") {
      const max = h.scope === "heavy" ? limits.max_heavy_tests : limits.max_workers;
      clean = max === null || counts[h.scope] < max;
    }
    if (clean === false && h.status === "recovered") {
      h.status = "active";
      h.created_at = iso(now);
      h.recovered_at = null;
    }
    if (clean && h.status === "active") {
      h.status = "recovered";
      h.recovered_at = iso(now);
    }
    if (h.reason === "capacity_high" && h.status === "recovered" && !h.waiting.length) {
      h.status = "released";
      h.released_at = iso(now);
    }
  }

  return state.holds ?? [];
}
