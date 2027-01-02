/* Zero-LLM silent watchdog (Flow + Hygiene + Capacity/Pipeline).
 * Deduplicates alerts via SHA-256 fingerprints + cooldown windows.
 * In dry-run mode, evaluates strictly read-only without persisting changes.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readlinkSync, renameSync, statSync, statfsSync } from "node:fs";
import { readJson, withFileLock, writeJsonAtomic } from "./state-file.mjs";
import path from "node:path";
import { validateAutonomyConfig } from "./autonomy-policy.mjs";
import { hostLimits } from "./host-config.mjs";
import { listLinkedWorktrees } from "./gates.mjs";

// A autorização é pontual. O cooldown de notificações nunca libera uma operação.
export function checkWorktreeCapacity({ worktreePath, repo, config = {}, limits = hostLimits(), statfs = statfsSync }) {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("--config: ficha inválida.");
  const { min_free_gb: min = 10, max_worktrees: max = limits.max_worktrees } = config;
  if (!Number.isSafeInteger(min) || min < 1) throw new Error("--config: min_free_gb deve ser inteiro positivo.");
  if (!Number.isSafeInteger(max) || max < 1) throw new Error("--config: max_worktrees deve ser inteiro positivo.");
  if (typeof worktreePath !== "string" || !worktreePath.trim() ||
      (repo !== undefined && (typeof repo !== "string" || !repo.trim()))) {
    throw new Error("Uso: watchdog --worktree <diretório existente> [--repo <repo>] [--config <ficha>]");
  }

  const result = {
    path: path.resolve(worktreePath), min_free_gb: min, free_bytes: null,
    max_worktrees: max, worktree_count: null, model_calls: 0, network_calls: 0,
  };
  const hold = (reason) => ({
    ...result, ok: false, status: "hold", reason,
    action: "Pause por ask, não encerre em silêncio e retome só após nova checagem verde.",
  });
  try {
    const { bavail, bsize } = statfs(result.path, { bigint: true });
    if (typeof bavail !== "bigint" || typeof bsize !== "bigint" || bavail < 0n || bsize <= 0n) return hold("disk_unavailable");
    const bytes = bavail * bsize;
    result.free_bytes = Number(bytes);
    if (bytes < BigInt(min) * 1024n ** 3n) return hold("disk_low");
  } catch {
    return hold("disk_unavailable");
  }
  if (repo) {
    try {
      result.worktree_count = listLinkedWorktrees(repo).length;
    } catch {
      return hold("worktree_count_unavailable");
    }
    if (result.worktree_count >= max) return hold("worktree_limit");
  }
  return { ...result, ok: true, status: "clean" };
}

function sha256(obj) {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

function parseMs(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`Timestamp ISO inválido: "${iso}".`);
  return ms;
}

function findCycles(targets) {
  const byId = new Map(targets.map((t) => [t.id, Array.isArray(t.dependencies) ? t.dependencies : []]));
  const inCycle = new Set();
  const visiting = new Map();
  const visited = new Set();
  const stack = [];
  function enter(id) {
    visiting.set(id, stack.length);
    stack.push({ id, next: 0 });
  }
  for (const root of byId.keys()) {
    if (visited.has(root)) continue;
    enter(root);
    while (stack.length) {
      const frame = stack.at(-1);
      const deps = byId.get(frame.id);
      if (frame.next === deps.length) {
        stack.pop();
        visiting.delete(frame.id);
        visited.add(frame.id);
        continue;
      }
      const id = deps[frame.next++];
      if (!byId.has(id) || visited.has(id)) continue;
      if (visiting.has(id)) {
        for (let i = visiting.get(id); i < stack.length; i++) inCycle.add(stack[i].id);
      } else enter(id);
    }
  }
  return inCycle;
}

function evaluateFlow(flow, nowMs) {
  if (!flow || !Array.isArray(flow.targets)) return [];
  const alerts = [];
  const maxCycles = flow.policy?.max_cycles_alert ?? 3;
  const cycles = findCycles(flow.targets);

  for (const t of flow.targets) {
    const elapsedMin = t.blocked_since ? (nowMs - parseMs(t.blocked_since)) / 60_000 : 0;
    if (t.status === "migration_waiting" && elapsedMin > 120) {
      alerts.push({
        domain: "flow",
        rule_id: "queue_freeze",
        target_id: t.id,
        elapsed_minutes: Math.round(elapsedMin),
        autonomy_action: "notify_po_sm",
        owner: t.owner ?? "Tech Lead",
        reanchor_head: flow.destination_head ?? null,
        fingerprint: sha256(["queue_freeze", t.id, t.status, t.blocked_since]),
      });
    }
    if ((cycles.has(t.id) || t.status === "paused") && !t.decision_id && elapsedMin > 60) {
      const reason = cycles.has(t.id) ? "dependency_cycle" : "paused_without_decision";
      alerts.push({
        domain: "flow",
        rule_id: "queue_deadlock",
        target_id: t.id,
        elapsed_minutes: Math.round(elapsedMin),
        reason,
        autonomy_action: "notify_po_sm",
        owner: "PO + Scrum Master",
        fingerprint: sha256(["queue_deadlock", t.id, reason, t.blocked_since]),
      });
    }
    const docs = scalar(t.principal_docs_count) ? t.principal_docs_count ?? 0 : 0;
    const cycle = scalar(t.cycle) ? t.cycle ?? 0 : 0;
    if (docs > 2 || cycle > maxCycles) {
      alerts.push({
        domain: "flow",
        rule_id: "review_limits",
        target_id: t.id,
        document_excess: docs > 2,
        cycle_excess: cycle > maxCycles,
        autonomy_action: "notify_po_sm",
        owner: t.owner ?? "Tech Lead",
        fingerprint: sha256(["review_limits", t.id, t.principal_docs_count ?? 0, t.cycle ?? 0, maxCycles]),
      });
    }
  }
  return alerts;
}

function evaluateHygiene(hygiene) {
  if (!hygiene) return [];
  const alerts = [];
  for (const task of hygiene.tasks ?? []) {
    if ((task.status === "doing" || task.status === "Fazendo") && !task.has_active_worker) {
      alerts.push({
        domain: "hygiene",
        rule_id: "ghost_doing",
        target_id: task.id,
        autonomy_action: "notify_po_sm",
        owner: task.owner ?? "Scrum Master",
        fingerprint: sha256(["ghost_doing", task.id, task.status]),
      });
    }
  }
  for (const wt of hygiene.worktrees ?? []) {
    if (["done", "cancelled", "completed"].includes(wt.run_status) && wt.exists) {
      alerts.push({
        domain: "hygiene",
        rule_id: "orphan_worktree",
        target_id: wt.run_id,
        path: wt.path ?? null,
        autonomy_action: "notify_po_sm",
        owner: "Tech Lead",
        fingerprint: sha256(["orphan_worktree", wt.run_id, wt.run_status]),
      });
    }
  }
  for (const chat of hygiene.chats ?? []) {
    if (chat.idle && !chat.has_active_or_queued_job && !chat.has_outcome) {
      alerts.push({
        domain: "hygiene",
        rule_id: "idle_chat_no_outcome",
        target_id: chat.id,
        autonomy_action: chat.safe_to_close ? "silent_fix" : "notify_po_sm",
        owner: chat.owner ?? "Tech Lead",
        fingerprint: sha256(["idle_chat_no_outcome", chat.id, Boolean(chat.safe_to_close)]),
      });
    }
  }
  return alerts;
}

const production = (env) => typeof env === "string" && /^(prod|production)$/i.test(env);
const pipelineKey = (id) => "pipeline_stage_failed/" + id;
const clockSkewMs = 60_000;
const fingerprintOf = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const dayMs = 86400000;
const directInterval = 14 * 60_000;

// O filtro só muda a exibição. O prazo e o recibo usam a identidade original.
function pipelineLabel(value, fallback) {
  if (Number.isSafeInteger(value) || (typeof value === "string" && value.trim() &&
      /^[\p{L}\p{M}\p{N} ._:/#-]{1,128}$/u.test(value))) return value;
  return fallback ?? (value == null ? null : sha256(value));
}

const identifier = (value) => Number.isSafeInteger(value) || (typeof value === "string" && /^[\w:.-]{1,256}$/.test(value));
export const botIdentity = (name) => identifier(name) ? name : sha256(["bot", name]);
// O mapa de migração só vale nesta coleta. Chaves Symbol não vão para o JSON.
export const botAliases = Symbol("botAliases");

// O PowerShell pode serializar sete casas decimais ou retirar o fuso na exibição.
function isoInstant(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value))) return false;
  const date = value.slice(0, 10);
  return new Date(date).toISOString().startsWith(date);
}

export function acknowledgeProduction(file, fingerprint, emitted_at, by) {
  if (typeof file !== "string" || !file.trim() || !fingerprintOf(fingerprint) || by !== "pm_global") {
    throw new Error("Uso: watchdog --ack <fingerprint> --emitted-at <ISO> --by pm_global --state-file <estado.json>");
  }
  if (!isoInstant(emitted_at)) {
    throw new Error("--emitted-at exige ISO 8601 com fuso. Use o texto original, por exemplo '2027-01-01T04:30:37.123Z' ou '2027-01-01T01:30:37.123-03:00'.");
  }
  const stateFile = path.resolve(file);
  return withFileLock(stateFile + ".lock", () => {
    const state = readJson(stateFile);
    const instant = Date.parse(emitted_at);
    const alert = Array.isArray(state.last_alerts) && state.last_alerts.find((a) => validAlert(a) && a.rule_id === "pipeline_stage_failed" && production(a.environment) &&
      a.owner === "PM Global" && a.fingerprint === fingerprint && Date.parse(a.emitted_at) === instant);
    const history = state.capacity_alert_history;
    const entry = history?.[pipelineKey(fingerprint)] ?? (alert && history?.[pipelineKey(alert.target_id)]);
    const known = alert?.emitted_at || (Array.isArray(entry?.emissions) &&
      entry.emissions.find((date) => isoInstant(date) && Date.parse(date) === instant));
    if (!known || entry?.fingerprint !== fingerprint || !isoInstant(entry.emitted_at) ||
        Date.parse(entry.emitted_at) > Date.now() + clockSkewMs || instant > Date.now() + clockSkewMs) {
      throw new Error("Emissão de produção não encontrada.");
    }
    entry.acknowledgement = { fingerprint, emitted_at: known, by, at: new Date().toISOString() };
    delete entry.pending_since;
    if (alert) alert.acknowledgement = entry.acknowledgement;
    if (Array.isArray(state.last_alerts)) state.last_alerts = state.last_alerts.filter(record).map(savedAlert).map(filterAlert);
    writeJsonAtomic(stateFile, state);
    return { ok: true, acknowledgement: entry.acknowledgement };
  });
}

function validReceipt(entry, now) {
  const ack = entry?.acknowledgement;
  return ack?.by === "pm_global" && ack.fingerprint === entry.fingerprint && isoInstant(ack.at) &&
    isoInstant(ack.emitted_at) && Date.parse(ack.at) >= Date.parse(ack.emitted_at) - clockSkewMs &&
    Date.parse(ack.at) <= now + clockSkewMs;
}

function confirmed(entry, now) {
  return validReceipt(entry, now) && now - Date.parse(entry.acknowledgement.at) < 2 * 3600000;
}

function pendingSince(entry) {
  const emitted = Date.parse(entry.emitted_at);
  return isoInstant(entry.pending_since) ? Math.min(Date.parse(entry.pending_since), emitted) : emitted;
}

function evaluateCapacity(cap, nowMs, prevHistory, productionRoute, lastAlerts) {
  const alerts = [];
  const nextHistory = {};

  for (const pool of cap?.pools ?? []) {
    const autoAssignees = new Set(pool.auto_queue_assignees ?? ["auto"]);
    const eligibleCount = Array.isArray(pool.queue_items)
      ? pool.queue_items.filter((i) => !i.held && !i.waiting_owner && autoAssignees.has(i.assignee ?? "auto")).length
      : Number(pool.queue_size ?? 0);
    const freeMin = pool.free_since ? (nowMs - parseMs(pool.free_since)) / 60_000 : 0;
    const minActive = Number(pool.min_active_fronts ?? 1);
    const active = Number(pool.active_fronts ?? 0);
    if (eligibleCount > 0 && active < minActive && freeMin >= 3) {
      const key = `free_slot_replenishment/${pool.pool_id}`;
      const fp = sha256([pool.pool_id, eligibleCount, active, minActive]);
      const prev = prevHistory[key];
      const count = prev?.fingerprint === fp ? (prev.count ?? 1) + 1 : 1;
      const cooldownMin = prev?.fingerprint === fp && (prev.count ?? 0) >= 3 ? 30 : 10;
      const inCooldown = prev?.fingerprint === fp && (nowMs - parseMs(prev.emitted_at)) < cooldownMin * 60_000;
      if (inCooldown) {
        nextHistory[key] = prev;
      } else {
        alerts.push({
          domain: "capacity",
          rule_id: "free_slot_replenishment",
          target_id: pool.pool_id,
          eligible_queue_size: eligibleCount,
          active_fronts: active,
          min_active_fronts: minActive,
          consecutive_count: count,
          cooldown_minutes: cooldownMin,
          autonomy_action: "notify_po_sm",
          owner: "Scrum Master + PO",
          fingerprint: fp,
        });
        nextHistory[key] = { fingerprint: fp, count, emitted_at: new Date(nowMs).toISOString() };
      }
    }
  }

  // Tentativas em andamento e lacunas não comprovam resolução.
  const pipelines = cap?.pipelines ?? [];
  const scopeOf = (p) => sha256([p.pipeline_id, production(p.environment) ? "prod" : p.environment, p.stage]);
  const succeeded = new Set(pipelines.filter((p) => p.status === "Succeeded").map(scopeOf));
  const current = new Set(pipelines.filter((p) => p.status === "Failed").map(scopeOf));
  for (const scope of current) succeeded.delete(scope);
  const pending = new Map();
  const lastDirect = new Map();
  const history = {};
  for (const [oldKey, saved] of Object.entries(prevHistory)) {
    if (!oldKey.startsWith(pipelineKey(""))) continue;
    let key = oldKey;
    const entry = { ...saved };
    // O histórico por pipeline não guardava a etapa. Confira a impressão
    // anterior até quando a primeira leitura da migração já é uma tentativa.
    if (!entry.scope) {
      const prior = Array.isArray(lastAlerts) && lastAlerts.findLast((a) => validAlert(a) &&
        a.rule_id === "pipeline_stage_failed" && pipelineKey(a.target_id) === key && a.fingerprint === entry.fingerprint);
      if (prior) entry.legacy = { environment: prior.environment, execution_id: prior.execution_id ?? "" };
      for (const pipe of pipelines) {
        if (!scalar(pipe.pipeline_id) || pipelineKey(pipe.pipeline_id) !== key) continue;
        const env = production(pipe.environment) ? "prod" : pipe.environment;
        const before = entry.legacy?.environment;
        if (before && (production(before) ? "prod" : before) !== env) continue;
        const identity = [pipe.pipeline_id, pipe.stage, entry.legacy?.execution_id ?? pipe.execution_id ?? ""];
        if (sha256(identity) !== entry.fingerprint) continue;
        entry.scope = scopeOf(pipe);
        if (env !== "prod") entry.fingerprint = sha256([...identity, env]);
        key = pipelineKey(entry.fingerprint);
        delete entry.legacy;
        break;
      }
    }
    if (!validReceipt(entry, nowMs)) delete entry.acknowledgement;
    if (!productionRoute.recipients) delete entry.emissions;
    const seen = isoInstant(entry.last_failed_at) ? Date.parse(entry.last_failed_at) : Date.parse(entry.emitted_at);
    if (!confirmed(entry, nowMs) && (succeeded.has(entry.scope) || seen > nowMs + clockSkewMs || nowMs - seen >= dayMs)) continue;
    history[key] = entry;
    const direct = entry.direct_notice_at ?? (entry.direct_notice === true ? entry.emitted_at : null);
    if (entry.scope && isoInstant(direct) && Date.parse(direct) <= nowMs + clockSkewMs) {
      lastDirect.set(entry.scope, Math.max(lastDirect.get(entry.scope) ?? -Infinity, Date.parse(direct)));
    }
    if (entry.scope && !entry.acknowledgement) {
      pending.set(entry.scope, Math.min(pending.get(entry.scope) ?? Infinity, pendingSince(entry)));
    }
  }
  const checked = new Date(nowMs).toISOString();
  for (const pipe of pipelines) {
    if (pipe.status === "Failed") {
      const prod = production(pipe.environment);
      const env = prod ? "prod" : pipe.environment;
      const scope = scopeOf(pipe);
      const identity = [pipe.pipeline_id, pipe.stage, pipe.execution_id ?? ""];
      // Preserve as impressões de produção já enviadas ao PM Global.
      const fp = sha256(prod ? identity : [...identity, env]);
      const key = pipelineKey(fp);
      if (nextHistory[key]) continue;
      const prev = history[key];
      const acknowledged = confirmed(prev, nowMs);
      const last = prev ? Date.parse(prev.emitted_at) : null;
      const since = prev ? pendingSince(prev) : pending.get(scope);
      const overdue = prod && productionRoute.recipients && !acknowledged && nowMs - since >= directInterval &&
        nowMs - (lastDirect.get(scope) ?? -Infinity) >= directInterval;
      if (overdue) lastDirect.set(scope, nowMs);
      const inCooldown = last !== null && nowMs - last < 20 * 60_000 && !overdue;
      if (inCooldown) {
        nextHistory[key] = { ...prev, fingerprint: fp, scope, last_failed_at: checked };
      } else {
        alerts.push({
          domain: "capacity",
          rule_id: "pipeline_stage_failed",
          target_id: pipelineLabel(pipe.pipeline_id, scope),
          stage: pipelineLabel(pipe.stage),
          environment: pipelineLabel(pipe.environment),
          execution_id: pipelineLabel(pipe.execution_id),
          ...(prod ? productionRoute : { autonomy_action: "notify_po_sm", owner: "Tech Lead + PO" }),
          ...(overdue && { direct_notice: "SRE ou, na ausência dele, PO avisa o titular diretamente. É só aviso, sem pedir decisão nem autorizar ação." }),
          fingerprint: fp,
        });
        nextHistory[key] = { fingerprint: fp, scope, count: 1, emitted_at: checked, last_failed_at: checked,
          ...(overdue && { direct_notice: true }),
          ...(acknowledged && { acknowledgement: prev.acknowledgement }),
          ...(prod && !acknowledged && productionRoute.recipients && Number.isFinite(since) &&
            { pending_since: new Date(since).toISOString() }) };
      }
      if (prod && productionRoute.recipients) {
        // Até 24 h de emissões conhecidas, inclusive as anteriores à migração.
        if (lastDirect.has(scope)) nextHistory[key].direct_notice_at = new Date(lastDirect.get(scope)).toISOString();
        const dates = Array.isArray(prev?.emissions) ? prev.emissions : [];
        const entry = nextHistory[key];
        entry.emissions = [...new Set([...dates, prev?.emitted_at, entry.emitted_at].filter((date) =>
          isoInstant(date) && Date.parse(date) <= nowMs + clockSkewMs && nowMs - Date.parse(date) < dayMs))].slice(-104);
      } else delete nextHistory[key].emissions;
    }
  }
  for (const [key, entry] of Object.entries(history)) {
    if (nextHistory[key]) continue;
    if (confirmed(entry, nowMs) || (!entry.acknowledgement && !current.has(entry.scope))) nextHistory[key] = entry;
  }
  return { alerts, nextHistory };
}

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const timestamp = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
const validAlert = (a) => record(a) && typeof a.rule_id === "string" && a.rule_id.length > 0 &&
  ((typeof a.target_id === "string" && a.target_id.length > 0) || Number.isSafeInteger(a.target_id)) &&
  (a.emitted_at === undefined || isoInstant(a.emitted_at)) && (a.fingerprint === undefined || fingerprintOf(a.fingerprint)) &&
  (a.bot == null || typeof a.bot === "string");

// Os caminhos do validador podem conter chaves arbitrárias fornecidas pelo perfil.
function profileField(field) {
  const known = /^(?:organizations(?:\[\d+\])?|projects(?:\[\d+\])?|needs_you_spoc|spoc|autonomy_policy|operations|hygiene|memory|dev_staging|host_limits)$/;
  const parts = [];
  for (const key of String(field).split(".")) {
    if (!known.test(key)) break;
    parts.push(key);
  }
  return parts.join(".") || "profile";
}

const scalar = (value) => value === null || typeof value !== "object";

// JSON.parse aceita profundidades que JSON.stringify não consegue percorrer.
// Copie só os ramos afetados e nunca grave a cópia reduzida sobre o original.
function boundedState(value, depth = 0) {
  if (scalar(value)) return value;
  if (depth === 256) return null;
  let copy = value;
  for (const key of Object.keys(value)) {
    const child = boundedState(value[key], depth + 1);
    if (child === value[key]) continue;
    if (copy === value) copy = Array.isArray(value) ? [...value] : { ...value };
    copy[key] = child;
  }
  return copy;
}

function fields(entry, keys) {
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(entry, key)).map((key) => [key, entry[key]]));
}

// Valide uma cópia para a avaliação. Os blocos manuais continuam com o autor original.
function checkedState(data, invalid, now, observed) {
  const copy = { ...data };
  for (const [block, keys] of Object.entries({
    flow_watch: ["targets"], hygiene_watch: ["tasks", "worktrees", "chats"], capacity_watch: ["pools", "pipelines"],
  })) {
    if (data[block] == null) continue;
    if (!observed && block === "hygiene_watch" && Array.isArray(data[block])) continue;
    if (!record(data[block])) { invalid(block); delete copy[block]; continue; }
    copy[block] = { ...data[block] };
    if (block === "flow_watch" && !scalar(data[block].policy?.max_cycles_alert)) {
      invalid("flow_watch.policy.max_cycles_alert");
      delete copy[block].policy;
    }
    for (const key of keys) {
      const list = data[block][key];
      if (list == null) continue;
      if (!Array.isArray(list)) { invalid(`${block}.${key}`); delete copy[block][key]; continue; }
      copy[block][key] = list.filter((item, index) => {
        const location = `${block}.${key}[${index}]`;
        if (!observed && block === "hygiene_watch" && item != null && !record(item)) return false;
        if (!record(item)) { invalid(location); return false; }
        if (block === "hygiene_watch") {
          if (scalar(key === "worktrees" ? item.run_id : item.id)) return true;
          invalid(location, "id");
          return false;
        }
        if (key === "targets") {
          if (!scalar(item.id) || (item.blocked_since && !timestamp(item.blocked_since))) {
            invalid(location, !scalar(item.id) ? "id" : "blocked_since");
            return false;
          }
          for (const field of ["cycle", "principal_docs_count"]) {
            if (!scalar(item[field])) invalid(location + "." + field);
          }
          const deps = item.dependencies != null && !Array.isArray(item.dependencies);
          const free = item.free_since != null && !timestamp(item.free_since);
          if (deps || free) invalid(location, [deps, free]);
          return true;
        }
        const bad = [];
        for (const field of ["blocked_since", "free_since"]) {
          if (item[field] != null && !timestamp(item[field])) bad.push(field);
        }
        for (const field of ["dependencies", "auto_queue_assignees", "queue_items"]) {
          if (item[field] != null && !Array.isArray(item[field])) bad.push(field);
        }
        if (Array.isArray(item.queue_items) && !item.queue_items.every(record)) bad.push("queue_items");
        if (key === "pipelines") {
          // O pipeline não depende dos campos de fila, mesmo se estiverem ilegíveis.
          if (!scalar(item.pipeline_id) && typeof item.pipeline_id.toString !== "function") bad.push("pipeline_id");
          for (const field of bad) invalid(location + "." + field);
          return true;
        }
        for (const field of ["pool_id", "queue_size", "min_active_fronts", "active_fronts"]) {
          if (!scalar(item[field])) bad.push(field);
        }
        if (bad.length) invalid(location, bad);
        return !bad.length;
      });
    }
  }
  for (const key of ["alert_history", "capacity_alert_history"]) {
    if (data[key] === undefined) continue;
    if (!record(data[key])) { invalid(key); delete copy[key]; continue; }
    const keys = key === "alert_history" ? ["emitted_at", "fingerprint", "notified"] :
      ["emitted_at", "fingerprint", "scope", "count", "last_failed_at", "pending_since", "direct_notice",
        "direct_notice_at", "emissions", "acknowledgement", "legacy"];
    copy[key] = Object.create(null);
    for (const [name, entry] of Object.entries(data[key])) {
      if (!isoInstant(entry?.emitted_at) || Date.parse(entry.emitted_at) > now + clockSkewMs || !fingerprintOf(entry?.fingerprint)) {
        invalid(key, "entry");
        continue;
      }
      const saved = fields(entry, keys);
      if (key === "alert_history" && name.startsWith("waiting_item/") && Number.isSafeInteger(entry.since) &&
          entry.since <= Date.parse(entry.emitted_at)) saved.since = entry.since;
      if (saved.count != null && (!Number.isSafeInteger(saved.count) || saved.count < 0)) {
        invalid(key, "entry");
        if (!name.startsWith(pipelineKey(""))) continue;
        delete saved.count;
      }
      copy[key][name] = saved;
    }
  }
  if (!observed) return copy;
  for (const key of ["observed_history", "last_alerts"]) {
    if (data[key] === undefined) continue;
    if (!Array.isArray(data[key]) || !data[key].every(record)) {
      invalid(key);
      copy[key] = Array.isArray(data[key]) ? data[key].filter(record) : [];
    }
  }
  if (data.observed !== undefined && !record(data.observed?.sources)) { invalid("observed.sources"); delete copy.observed; }
  const aliases = observed.orca[botAliases];
  const resolveBot = (value) => {
    const name = botIdentity(value);
    return aliases?.get(name) ?? name;
  };
  copy.last_alerts = copy.last_alerts?.map((a) => typeof a.bot === "string" ? { ...a, bot: resolveBot(a.bot) } : a);
  for (const [key, entry] of Object.entries(copy.alert_history ?? {})) {
    const match = /^waiting_item\/([^/]+)\/(.+)$/.exec(key);
    if (!match) continue;
    const [, id, name] = match;
    const bot = resolveBot(name);
    if (bot === name) continue;
    delete copy.alert_history[key];
    copy.alert_history[waitingKey(id, bot)] ??= { ...entry, fingerprint: sha256(["waiting_item", id, bot]) };
  }
  copy.recurring_waits = {};
  for (const [key, at] of Object.entries(data.recurring_waits ?? {})) {
    try {
      const pair = JSON.parse(key);
      if (!Array.isArray(pair) || pair.length !== 2 || !pair.every((v) => typeof v === "string")) { invalid("recurring_waits"); continue; }
      copy.recurring_waits[itemKey(resolveBot(pair[0]), pair[1])] = at;
    } catch { invalid("recurring_waits"); }
  }
  return copy;
}

export const sourceNames = ["cpu", "ram", "processes", "docker", "queue", "disk", "orca", "worktrees", "workers", "bots", "items", "automations", "reads"];
const sourceCodes = new Set(["ETIMEDOUT", "ENOENT", "offline", "not_configured", "invalid_json", "read_failed",
  "incomplete", "scope", "cursor", "bot_failed", "read_limit", "invalid_project", "container_limit", "inspect_failed", "remote",
  "invalid_docker_host"]);

export function safeSource(source) {
  if (!record(source)) return undefined;
  const safe = { status: ["ok", "partial", "timeout", "error", "unavailable"].includes(source.status) ? source.status : "unavailable" };
  if (source.code === null || sourceCodes.has(source.code)) safe.code = source.code;
  if (typeof source.consulted === "boolean") safe.consulted = source.consulted;
  if (source.last_ok_at === null || isoInstant(source.last_ok_at)) safe.last_ok_at = source.last_ok_at;
  for (const key of ["consecutive_failures", "limit_failures", "inspection_failures"]) {
    if (Number.isSafeInteger(source[key]) && source[key] >= 0) safe[key] = source[key];
  }
  if (Array.isArray(source.rejected)) safe.rejected = source.rejected.filter((id) =>
    typeof id === "string" && /^(?:organizations|org-\d+(?:-project-\d+)?)$/.test(id));
  return safe;
}

export function sourceDegraded(name, source) {
  return source.status !== "ok" &&
    !(name === "docker" && source.status === "unavailable" && ["ENOENT", "offline", "remote"].includes(source.code)) &&
    !(name === "reads" && source.status === "partial" && source.code === "read_limit");
}

function idleWorktreeHistory(history = {}, observed, now, invalid) {
  if (!record(history)) { invalid("idle_worktree_history"); return {}; }
  const source = observed.sources.worktrees;
  const complete = source?.status === "ok" && source.consulted !== false && Array.isArray(observed.orca.idle_worktrees);
  const current = observed.orca.worktree_activity ??
    Object.fromEntries((observed.orca.idle_worktrees ?? []).map((w) => [w.id, w.last_activity_at]));
  return Object.fromEntries(Object.entries(history).filter(([id, entry]) => {
    if (!/^[a-f0-9]{64}$/.test(id) || !isoInstant(entry?.emitted_at) || Date.parse(entry.emitted_at) > now + clockSkewMs ||
        !Number.isSafeInteger(entry.last_activity_at) || entry.last_activity_at < 0 || typeof entry.at_limit !== "boolean") {
      invalid("idle_worktree_history", "entry");
      return false;
    }
    return (!complete || current[id] === null || current[id] === entry.last_activity_at) &&
      (complete || now - Date.parse(entry.emitted_at) < 86400000);
  }).map(([id, entry]) => [id, fields(entry, ["last_activity_at", "at_limit", "emitted_at"])]));
}

const itemKey = (bot, id) => JSON.stringify([bot, id]);

function observedAlerts(observed, previous, now, invalid, idleHistory, recurring) {
  const { host, orca, limits, sources } = observed;
  for (const [name, source] of Object.entries(sources)) {
    if (!sourceNames.includes(name) || !record(source)) delete sources[name];
    else sources[name] = safeSource(source);
  }
  const alerts = [];
  function alert(rule_id, target_id, extra = {}, identity = []) {
    alerts.push({ domain: "observed", rule_id, target_id, autonomy_action: "notify_po_sm",
      fingerprint: sha256([rule_id, target_id, ...identity]), ...extra });
  }
  for (const name of new Set([...Object.keys(sources), "worktrees", "workers", "bots", "items", "automations", "reads", "disk"])) {
    let last = previous?.sources?.[name];
    if (observed === previous && last?.consecutive_failures === undefined) last = undefined;
    if (last !== undefined && (!record(last) || (last.last_ok_at !== null && !timestamp(last.last_ok_at)) ||
        !Number.isSafeInteger(last.consecutive_failures) || last.consecutive_failures < 0)) {
      invalid("observed.sources", "entry");
      last = undefined;
    }
    if (last) last = safeSource(last);
    const source = sources[name];
    if (!source) {
      if (last) sources[name] = { ...last, consulted: false };
      continue;
    }
    if (source.consulted === false) {
      if (observed !== previous) sources[name] = { last_ok_at: null, consecutive_failures: 0, ...last, ...source };
      continue;
    }
    const ok = !sourceDegraded(name, source);
    const limit = name === "docker" && (source.code === "container_limit" ||
      host.containers?.inspected + host.containers?.skipped > 128);
    const failed = !ok && source.code !== "container_limit";
    // Reavaliar a própria amostra salva não conta como outra leitura.
    if (observed !== previous) {
      source.code ??= null;
      source.last_ok_at = ok && source.status !== "unavailable" ? observed.collected_at : last?.last_ok_at ?? null;
      source.consecutive_failures = ok ? 0 : (last?.consecutive_failures ?? 0) + 1;
      if (name === "docker") {
        // Com apenas o teto excedido, todo o lote selecionado foi inspecionado.
        const count = (key, active, wasActive) => {
          const previousCount = Number.isSafeInteger(last?.[key]) && last[key] >= 0 ? last[key] :
            wasActive ? last?.consecutive_failures ?? 0 : 0;
          return source.status === "ok" ? 0 : previousCount + Number(active);
        };
        source.limit_failures = count("limit_failures", limit, last?.code === "container_limit");
        source.inspection_failures = source.code === "container_limit" ? 0 :
          count("inspection_failures", failed, last?.code !== "container_limit");
        source.consecutive_failures = failed ? source.inspection_failures : limit ? source.limit_failures : 0;
      }
    }
    if (limit && source.last_ok_at && (source.limit_failures ?? source.consecutive_failures) >= 3) {
      alert("collector_degraded", name, { code: "container_limit" }, ["container_limit"]);
    }
    if (name === "docker" && source.code === "invalid_docker_host") {
      alert("collector_degraded", name, { code: source.code }, [source.code]);
    } else if (failed && source.last_ok_at && source.consecutive_failures >= 3) {
      alert("collector_degraded", name, { code: source.code });
    }
  }
  const containers = host.containers;
  if (containers && ["ok", "partial"].includes(sources.docker?.status)) {
    const count = containers.stopped_over_24h;
    const action = { autonomy_action: "p02", owner: "Tech Lead" };
    if (Number.isSafeInteger(count) && count >= 5) {
      alert("containers_stopped", "docker", { ...action, count, code: "over_24h" });
    }
    const grouped = new Map();
    for (const [key, codes] of [["restart", ["always", "unless-stopped"]], ["unlimited", ["memory", "cpu", "memory_cpu"]]]) {
      for (const item of Array.isArray(containers[key]) ? containers[key] : []) {
        if (typeof item?.id !== "string" || !/^[a-f0-9]{12}$/.test(item.id) || !codes.includes(item.code)) {
          invalid("observed.host.containers." + key);
          continue;
        }
        if (!grouped.has(item.id)) grouped.set(item.id, []);
        grouped.get(item.id).push({ key, code: item.code });
      }
    }
    for (const [id, conditions] of grouped) {
      const target = { ...action, fingerprint: sha256(["container_risk", id]) };
      if (conditions.length > 1) alert("container_risk", id, { ...target, reasons: conditions });
      else alert("container_" + conditions[0].key, id, { ...target, code: conditions[0].code });
    }
  }
  if (sources.disk?.consulted !== false) {
    for (const target of sources.disk?.rejected ?? []) alert("invalid_project", target);
  }
  for (const disk of host.disks) {
    if (disk.reason === "disk_low") alert("disk_low", disk.project_id, { free_bytes: disk.free_bytes, min_free_gb: disk.min_free_gb });
  }
  for (const h of host.holds ?? []) {
    const blocked = (w) => !h.blocked || h.blocked.includes(w.kind ?? "heavy");
    if (h.status === "active" && h.reason === "capacity_high" && now - Date.parse(h.created_at) >= 3600000 &&
        ((h.queue_stuck ?? host.queue_wait_minutes >= 60) || h.waiting?.some((w) => blocked(w) && now - Date.parse(w.since) >= 3600000))) {
      alert("capacity_stuck", h.id, { baseline: host.heavy_running === 0 }, [h.created_at]);
    }
    for (const w of h.waiting ?? []) {
      const status = h.status === "active" && !blocked(w) ? "recovered" : h.status;
      if (["recovered", "expired"].includes(status)) {
        alert("hold_" + status, h.id + "/" + w.id, { hold_id: h.id, session: w.id }, [h.created_at]);
      }
    }
  }
  const collected = Date.parse(observed.collected_at);
  for (const a of orca.agents ?? []) {
    if (a.failed_at !== null) alert("agent_failed", a.id, { bot: a.bot, failed_at: a.failed_at }, [a.failed_at]);
    if (a.state === "working" && !a.monitoring && collected - a.updated_at >= limits.worker_silent_minutes * (a.busy ? 2 : 1) * 60000) {
      alert("worker_silent", a.id, { bot: a.bot, updated_at: a.updated_at });
    }
  }
  for (const dispatch of orca.exited_workers ?? []) alert("worker_exited", dispatch);
  const idle = orca.idle_worktrees ?? [];
  if (idle.length >= 3 || idle.some((w) => w.at_limit)) {
    const worktrees = idle.filter((w) => {
      const last = idleHistory[w.id];
      return !last || last.last_activity_at !== w.last_activity_at || (w.at_limit && !last.at_limit) ||
        now - Date.parse(last.emitted_at) >= 24 * 3600000;
    });
    if (worktrees.length) alert("idle_worktrees", "host", { owner: "Tech Lead", autonomy_action: "p02", worktrees },
      worktrees.map((w) => [w.id, w.last_activity_at, w.at_limit]));
  }
  // A pane não renova o lembrete. Só reaproveite o mesmo vínculo ainda ativo.
  const automations = sources.automations;
  const expires = Date.parse(automations?.last_ok_at) + 3600000;
  const cached = new Map();
  const reuse = automations?.status !== "ok" && expires > now && expires <= now + 3600000 + clockSkewMs;
  if (Array.isArray(previous?.orca?.waiting_items)) {
    for (const [index, row] of previous.orca.waiting_items.entries()) {
      if (row?.wakes_at != null && !Number.isSafeInteger(row.wakes_at)) {
        if (reuse) invalid(`observed.orca.waiting_items[${index}].wakes_at`);
        continue;
      }
      if (!row?.wakes_at && !row?.recurring) continue;
      const bot = botIdentity(row.bot);
      cached.set(itemKey(orca[botAliases]?.get(bot) ?? bot, row.id), row);
    }
  }
  for (const [index, item] of (orca.waiting_items ?? []).entries()) {
    if (item.wakes_at != null && !Number.isSafeInteger(item.wakes_at)) {
      invalid(`observed.orca.waiting_items[${index}].wakes_at`);
      delete item.wakes_at;
    }
    const key = itemKey(item.bot, item.id);
    const prior = cached.get(key);
    // O Orca pode retirar o disparo único da lista antes da leitura seguinte.
    if (prior?.wakes_at <= now) item.wakes_at = Math.max(item.wakes_at ?? 0, prior.wakes_at);
    const scheduled = item.wakes_at > now && (observed !== previous || automations?.status === "ok");
    if (automations?.status !== "ok" && prior && Array.isArray(item.automation_refs) && item.automation_refs.length &&
        (prior.automation_refs === undefined || (Array.isArray(prior.automation_refs) && prior.automation_refs.length &&
          prior.automation_refs.every((ref) => fingerprintOf(ref) && item.automation_refs.includes(ref))))) {
      const until = Math.max(prior.wakes_at ?? 0, prior.recurring && Number.isSafeInteger(recurring[key]) ? recurring[key] + dayMs : 0);
      // Uma hora limita o adiamento, mas não muda a data real do disparo.
      if (until > now) item.wakes_at = Math.max(item.wakes_at ?? 0, until);
    }
    if (item.recurring) {
      // nextRunAt avança a cada disparo e não pode renovar a janela.
      if (!Number.isSafeInteger(recurring[key]) || recurring[key] > now + 60000) recurring[key] = now;
      if (now - recurring[key] < 86400000) continue;
    }
    if (item.since == null || scheduled || (reuse && item.wakes_at > now)) continue;
    if (now - item.since >= limits.waiting_item_hours * 3600000) alert("waiting_item", item.id, { bot: item.bot, since: item.since }, [item.bot]);
  }
  for (const c of orca.decision_candidates ?? []) {
    alert("decision_candidate", c.id, { bot: c.bot, autonomy_action: "review", confidence: "low" }, [c.updated_at]);
  }
  return alerts;
}

const once = (rule) => rule === "agent_failed" || rule === "decision_candidate";
const containerRule = (rule) => ["container_restart", "container_unlimited", "container_risk"].includes(rule);
function containerReasons(a) {
  return (Array.isArray(a.reasons) ? a.reasons : [a]).flatMap((reason) => {
    if (reason?.code === "memory_cpu") return ["memory", "cpu"];
    return ["always", "unless-stopped", "memory", "cpu"].includes(reason?.code) ? [reason.code] : [];
  });
}
// As versões anteriores guardavam só a última causa de cada alvo.
function causeKey(key, fingerprint) {
  return /^(?:invalid_profile\/[^/]+|state_corrupt\/watchdog|collector_degraded\/docker)$/.test(key) && fingerprint
    ? key + "/" + fingerprint : key;
}
const waitingKey = (id, bot) => "waiting_item/" + id + "/" + bot;
function historyKey(a) {
  if (containerRule(a.rule_id)) return "container_risk/" + a.target_id;
  const key = a.rule_id + "/" + a.target_id;
  if (key === "collector_degraded/docker" && a.code === "container_limit") return key + "/container_limit";
  if (a.rule_id === "waiting_item") return waitingKey(a.target_id, a.bot);
  return causeKey(key, a.fingerprint);
}
const dailyDocker = (key) => key.startsWith("collector_degraded/docker/") || key === "containers_stopped/docker" ||
  key.startsWith("container_restart/") || key.startsWith("container_unlimited/") || key.startsWith("container_risk/");
const cleanText = (value) => value.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, "");

function filterAlert(a) {
  if (typeof a.owner === "string") a.owner = cleanText(a.owner).replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .slice(0, 256).replace(/[\uD800-\uDBFF]$/, "");
  else delete a.owner;
  if (a.rule_id === "invalid_profile") a.target_id = profileField(a.target_id);
  else if (a.rule_id === "pipeline_stage_failed") a.target_id = pipelineLabel(a.target_id);
  else if (typeof a.target_id === "string") a.target_id = cleanText(a.target_id);
  else if (a.target_id != null && !Number.isSafeInteger(a.target_id)) a.target_id = null;
  if (typeof a.reanchor_head === "string") {
    a.reanchor_head = cleanText(a.reanchor_head);
    if (path.win32.isAbsolute(a.reanchor_head.trim())) delete a.reanchor_head;
  } else if (a.reanchor_head != null && !identifier(a.reanchor_head)) delete a.reanchor_head;
  if (!Number.isSafeInteger(a.consecutive_count)) delete a.consecutive_count;
  // Nunca ofereça ao p02 um caminho truncado ou alterado pelo filtro.
  if (Object.hasOwn(a, "path") && (typeof a.path !== "string" || a.path.length > 4096 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(a.path))) a.path = null;
  return a;
}

const invalidRecordLimit = 20;
const alertFields = [
  "domain", "rule_id", "target_id", "emitted_at", "fingerprint", "owner", "autonomy_action", "recipients",
  "elapsed_minutes", "reason", "document_excess", "cycle_excess", "eligible_queue_size", "active_fronts",
  "min_active_fronts", "consecutive_count", "cooldown_minutes", "stage", "environment", "execution_id",
  "direct_notice", "acknowledgement", "code", "count", "reasons", "free_bytes", "min_free_gb", "baseline",
  "hold_id", "session", "bot", "failed_at", "updated_at", "worktrees", "since", "confidence", "invalid_records",
];

function savedAlert(alert) {
  const saved = fields(alert, alertFields);
  if (Array.isArray(saved.invalid_records)) {
    saved.count ??= saved.invalid_records.length;
    saved.invalid_records = saved.invalid_records.slice(0, invalidRecordLimit);
  }
  if (saved.rule_id === "pipeline_stage_failed") {
    for (const key of ["stage", "environment", "execution_id"]) {
      if (Object.hasOwn(saved, key)) saved[key] = pipelineLabel(saved[key]);
    }
  }
  return saved;
}

// O precheck não sabe se houve entrega. Preserve a hora original até a leitura do agente.
function recentAlerts(state, alerts, nowMs, checked_at, productionRoute, scheduled) {
  const recent = [];
  for (const a of Array.isArray(state.last_alerts) ? state.last_alerts : []) {
    if (!validAlert(a)) continue;
    if (a.rule_id === "waiting_item" && scheduled.has(itemKey(a.bot, a.target_id))) continue;
    const key = historyKey(a);
    const emitted_at = a.emitted_at ?? state.alert_history?.[key]?.emitted_at ??
      state.capacity_alert_history?.[key]?.emitted_at ?? state.last_checked_at;
    const age = nowMs - Date.parse(emitted_at);
    if (isoInstant(emitted_at) && age >= -clockSkewMs && age < 3600000) recent.push({ ...savedAlert(a), emitted_at });
  }
  for (const a of alerts) recent.push({ ...savedAlert(a), emitted_at: checked_at });
  for (const a of recent) {
    if (a.bot != null) a.bot = botIdentity(a.bot);
    // A entrega pode estar pendente desde outra versão ou configuração.
    if (a.rule_id === "pipeline_stage_failed" && (production(a.environment) || a.owner === "Titular (Needs you)" ||
        ["escalate_needs_you", "notify_pm_global", "notify_po"].includes(a.autonomy_action))) {
      delete a.recipients;
      if (!productionRoute.recipients) delete a.direct_notice;
      Object.assign(a, productionRoute);
      if (!production(a.environment)) a.environment = "prod";
    }
    filterAlert(a);
  }
  return recent.sort(byPriority);
}

const priority = (a) => a.rule_id === "disk_low" ? 0 : a.rule_id === "pipeline_stage_failed" && production(a.environment) ? 1 : 2;
const byPriority = (a, b) => priority(a) - priority(b);

function compact({ collected_at, host, orca }) {
  const { cpu_percent, cpu_window_seconds, ram_percent, capacity, heavy_running, heavy_queued,
    queue_wait_minutes, heavy_observed, containers_running } = host;
  const capacity_high = host.holds?.some((h) => h.status === "active" && h.reason === "capacity_high") ?? false;
  return { collected_at, cpu_percent, cpu_window_seconds, ram_percent, capacity, capacity_high, heavy_running, heavy_queued,
    queue_wait_minutes, heavy_observed, containers_running, workers_active: orca.workers_active };
}

function unavailableState(file) {
  try {
    const info = statSync(file, { throwIfNoEntry: false });
    if (info) return info.isDirectory();
    // No Windows a junção aponta para uma pasta. A troca atômica substitui o link de arquivo.
    if (process.platform === "win32" && lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() &&
        readlinkSync(file).endsWith("\\")) return true;
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      const parent = statSync(dir, { throwIfNoEntry: false });
      if (parent) return !parent.isDirectory();
      if (dir === path.dirname(dir) || lstatSync(dir, { throwIfNoEntry: false })) return true;
    }
  } catch { return true; }
}

export function runWatchdog({
  stateFile = null, snapshot = null, observed = null, profile, profileError, cooldownMinutes = 60,
  now = observed?.collected_at ?? new Date().toISOString(), dryRun = false, stateConflict = false,
} = {}) {
  const absState = stateFile && !(dryRun && snapshot != null) ? path.resolve(stateFile) : null;
  const directory = Boolean(absState && unavailableState(absState));
  dryRun ||= stateConflict || directory;
  const nowMs = parseMs(now);
  const issues = new Map();
  const errors = profile === undefined ? [] : validateAutonomyConfig(profile).issues;
  if (profileError) errors.unshift(profileError);
  for (const issue of errors) {
    const field = profileField(issue.path ?? issue);
    if (!issues.has(field)) issues.set(field, new Set());
    issues.get(field).add(issue.cause ?? "invalid");
  }
  // Sem perfil confirmado, não deduza que a agência opera sem PM Global.
  const productionRoute = profile !== undefined && !issues.size && !Object.hasOwn(profile, "needs_you_spoc")
    ? { owner: "PO", autonomy_action: "notify_po" }
    : { owner: "PM Global", autonomy_action: "notify_pm_global", recipients: ["PM Global", "SRE"] };
  let persist = !dryRun && absState !== null;
  const evaluate = () => {
    let data;
    let corrupt = directory;
    try {
      data = snapshot ?? (absState && !directory ? readJson(absState, {}) : {});
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new SyntaxError("Estado inválido.");
    } catch (err) {
      if ((!observed && !stateConflict) || !(err instanceof SyntaxError) || snapshot || !absState) throw err;
      if (persist) renameSync(absState, absState + ".corrupt-" + nowMs);
      data = {};
      corrupt = Boolean(observed);
    }
    const invalidRecords = [];
    let invalidCount = 0;
    const corruption = new Set();
    const invalid = (location, cause) => {
      corrupt = true;
      corruption.add(JSON.stringify([location.replace(/\[\d+\]/g, "[]"), cause]));
      invalidCount++;
      if (invalidRecords.length < invalidRecordLimit) invalidRecords.push(location);
    };
    try {
      JSON.stringify(data, null, 2);
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      data = boundedState(data);
      invalid("state", "depth");
      persist = false;
      dryRun = true;
    }
    const state = checkedState(data, invalid, nowMs, observed);
    const idleHistory = observed && idleWorktreeHistory(state.idle_worktree_history, observed, nowMs, invalid);
    const recurring = { ...state.recurring_waits };
    const rawAlerts = [
      ...evaluateFlow(state.flow_watch, nowMs),
      ...evaluateHygiene(state.hygiene_watch),
      ...(observed ? observedAlerts(observed, state.observed, nowMs, invalid, idleHistory, recurring) : []),
    ];
    const projectsKnown = Array.isArray(profile?.projects) && profile.projects.length ||
      Array.isArray(profile?.organizations) && profile.organizations.some((org) => Array.isArray(org?.projects) && org.projects.length);
    for (const [field, causes] of issues) for (const code of causes) {
      rawAlerts.push({ domain: "watchdog", rule_id: "invalid_profile", target_id: field, code,
        ...(projectsKnown && { recipients: ["PM Global", "PO", "Scrum Master"] }),
        owner: "PM Global", autonomy_action: "notify_pm_global", fingerprint: sha256(["invalid_profile", field, [code]]) });
    }
    const corruptionAlert = () => ({ domain: "watchdog", rule_id: "state_corrupt", target_id: "watchdog",
      ...(directory && { code: "state_is_directory" }),
      ...(invalidCount && { invalid_records: invalidRecords, count: invalidCount }),
      autonomy_action: "notify_po_sm", fingerprint: sha256(["state_corrupt", directory, [...corruption].sort()]) });
    if (corrupt) rawAlerts.push(corruptionAlert());

    const alerts = [];
    const suppressed = [];
    const nextHistory = {};
    for (const [oldKey, prev] of Object.entries(state.alert_history ?? {})) {
      const key = causeKey(oldKey, prev.fingerprint);
      const rule = key.split("/", 1)[0];
      if (rule === "invalid_profile") {
        if ((profile === undefined || issues.size) && nowMs - Date.parse(prev.emitted_at) < cooldownMinutes * 60000) nextHistory[key] = prev;
      } else if (rule === "waiting_item") {
        if (nowMs - Date.parse(prev.emitted_at) < dayMs) nextHistory[key] = prev;
      } else if (dailyDocker(key)) {
        // Só uma leitura completa pode confirmar que a condição do Docker desapareceu.
        const id = key.slice(rule.length + 1);
        const target = containerRule(rule) ? "container_risk/" + id : key;
        if (nowMs - Date.parse(prev?.emitted_at) < dayMs && (observed?.sources.docker?.status !== "ok" ||
            rawAlerts.some((a) => historyKey(a) === target))) {
          if (containerRule(rule)) {
            // O histórico antigo só contava motivos. Recupere os avisos ainda disponíveis.
            const notified = Array.isArray(prev.notified) ? prev.notified :
              (Array.isArray(state.last_alerts) ? state.last_alerts : [])
                .filter((a) => a?.target_id === id && containerRule(a.rule_id)).flatMap(containerReasons);
            nextHistory[target] = { emitted_at: prev.emitted_at, fingerprint: sha256(["container_risk", id]), notified };
          } else nextHistory[target] = prev;
        }
      } else if (once(rule) || ((observed || rule === "state_corrupt") &&
          nowMs - Date.parse(prev?.emitted_at) < cooldownMinutes * 60000)) {
        nextHistory[key] = prev;
      }
    }
    // Só o aviso emitido após o início da espera e o vencimento do lembrete conta para o intervalo.
    for (const item of observed?.orca.waiting_items ?? []) {
      const key = waitingKey(item.id, item.bot);
      const prev = nextHistory[key];
      if (!prev) continue;
      const emitted = Date.parse(prev.emitted_at);
      const restarted = prev.since == null ? item.since >= emitted : item.since > prev.since;
      if (restarted || (item.wakes_at > emitted && item.wakes_at <= nowMs &&
          nowMs - emitted >= cooldownMinutes * 60000)) delete nextHistory[key];
    }
    for (const a of rawAlerts) {
      const key = historyKey(a);
      const retained = observed || a.rule_id === "invalid_profile" || a.rule_id === "state_corrupt";
      const prev = retained ? nextHistory[key] : state.alert_history?.[key];
      const reasons = containerRule(a.rule_id) ? containerReasons(a) : [];
      const notified = prev?.notified ?? [];
      // As ociosas já foram filtradas por pasta. O cooldown do host ocultaria novas ocorrências.
      if (a.rule_id !== "idle_worktrees" && prev?.fingerprint === a.fingerprint && reasons.every((reason) => notified.includes(reason)) &&
          (retained || nowMs - parseMs(prev.emitted_at) < cooldownMinutes * 60000)) {
        suppressed.push({ ...a, suppressed_by_cooldown: true });
        nextHistory[key] = prev;
      } else {
        alerts.push(a);
        nextHistory[key] = { fingerprint: a.fingerprint, emitted_at: new Date(nowMs).toISOString(),
          ...(a.rule_id === "waiting_item" && { since: a.since }),
          ...(reasons.length && { notified: [...new Set([...notified, ...reasons])] }) };
      }
    }
    const capRes = evaluateCapacity(state.capacity_watch, nowMs, state.capacity_alert_history ?? {}, productionRoute, state.last_alerts);
    alerts.push(...capRes.alerts);
    alerts.sort(byPriority);
    const checked_at = new Date(nowMs).toISOString();
    if (persist) {
      const scheduled = new Set();
      if (observed) {
        const { sources, orca } = observed;
        const itemsComplete = sources.items?.status === "ok" && sources.items.consulted !== false && sources.bots?.status === "ok";
        const complete = itemsComplete && (!sources.automations || sources.automations.status === "ok" || sources.automations.consulted === false);
        const active = new Set();
        for (const item of orca.waiting_items ?? []) {
          const key = itemKey(item.bot, item.id);
          if (complete && item.wakes_at > nowMs) scheduled.add(key);
          if (item.recurring) active.add(key);
        }
        if (complete) for (const key of Object.keys(recurring)) if (!active.has(key)) delete recurring[key];
        for (const a of alerts) {
          if (a.rule_id === "waiting_item" && active.has(itemKey(a.bot, a.target_id))) recurring[itemKey(a.bot, a.target_id)] = nowMs;
        }
        data.recurring_waits = recurring;
        for (const w of alerts.find((a) => a.rule_id === "idle_worktrees")?.worktrees ?? []) {
          const last = idleHistory[w.id];
          const at_limit = w.at_limit || (last?.last_activity_at === w.last_activity_at && last.at_limit);
          idleHistory[w.id] = { last_activity_at: w.last_activity_at, at_limit, emitted_at: checked_at };
        }
        data.idle_worktree_history = idleHistory;
        data.observed = observed;
        if (!itemsComplete && Array.isArray(state.observed?.orca?.waiting_items)) {
          // Guarde o prazo sem repetir a atividade antiga como se fosse uma leitura atual.
          const rows = orca.waiting_items ?? [];
          const seen = new Set(rows.map((item) => waitingKey(item.id, item.bot)));
          const missing = state.observed.orca.waiting_items.filter((row) => {
            if (!identifier(row?.id) || !identifier(row.bot) || !Number.isSafeInteger(row.wakes_at)) return false;
            const key = waitingKey(row.id, row.bot);
            return !seen.has(key) && row.wakes_at > Date.parse(nextHistory[key]?.emitted_at);
          }).map(({ id, bot, wakes_at, automation_refs }) => ({ id, bot, wakes_at,
            ...(Array.isArray(automation_refs) && { automation_refs: automation_refs.filter(fingerprintOf) }) }));
          if (missing.length) data.observed = { ...observed, orca: { ...orca, waiting_items: [...rows, ...missing] } };
        }
        const sample = compact(observed);
        const keys = Object.keys(sample);
        data.observed_history = [...(state.observed_history ?? []).slice(-95).map((row) => fields(row, keys)), sample];
      }
      const last_alerts = recentAlerts(state, alerts, nowMs, checked_at, productionRoute, scheduled);
      try {
        writeJsonAtomic(absState, { ...data, last_alerts, alert_history: nextHistory, capacity_alert_history: capRes.nextHistory,
          last_checked_at: checked_at });
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        persist = false;
        dryRun = true;
        invalid("state", "depth");
        const existing = alerts.find((a) => a.rule_id === "state_corrupt");
        if (existing) Object.assign(existing, corruptionAlert());
        else alerts.push(corruptionAlert());
      }
    }
    const degraded = observed && Object.entries(observed.sources).some(([name, s]) =>
      s.consulted !== false && sourceDegraded(name, s));
    return {
      ok: alerts.length === 0 && !degraded,
      status: alerts.length ? "alerts_emitted" : degraded ? "degraded" : "clean",
      checked_at, dry_run: Boolean(dryRun), persisted: persist,
      alert_count: alerts.length, suppressed_count: suppressed.length, alerts: alerts.map(filterAlert), suppressed: suppressed.map(filterAlert),
      ...(observed ? { observed } : {}), model_calls: 0, network_calls: 0,
    };
  };
  if (!persist) return evaluate();
  mkdirSync(path.dirname(absState), { recursive: true });
  return withFileLock(absState + ".lock", evaluate);
}
