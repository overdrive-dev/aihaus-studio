/* Zero-LLM silent watchdog (Flow + Hygiene + Capacity/Pipeline).
 * Deduplicates alerts via SHA-256 fingerprints + cooldown windows.
 * In dry-run mode, evaluates strictly read-only without persisting changes.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { listLinkedWorktrees } from "./gates.mjs";

// A autorização é pontual. O cooldown de notificações nunca libera uma operação.
export function checkWorktreeCapacity({ worktreePath, repo, config = {}, statfs = statfsSync }) {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("--config: ficha inválida.");
  const { min_free_gb: min = 10, max_worktrees: max = 4 } = config;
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
  const byId = new Map(targets.map((t) => [t.id, t]));
  const inCycle = new Set();
  const visiting = new Set();
  const visited = new Set();

  function dfs(id, stack) {
    visiting.add(id);
    stack.push(id);
    const deps = byId.get(id)?.dependencies ?? [];
    for (const d of deps) {
      if (!byId.has(d)) continue;
      if (visiting.has(d)) {
        const idx = stack.indexOf(d);
        for (let i = idx; i < stack.length; i += 1) inCycle.add(stack[i]);
      } else if (!visited.has(d)) {
        dfs(d, stack);
      }
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of byId.keys()) {
    if (!visited.has(id)) dfs(id, []);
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
    if ((t.principal_docs_count ?? 0) > 2 || (t.cycle ?? 0) > maxCycles) {
      alerts.push({
        domain: "flow",
        rule_id: "review_limits",
        target_id: t.id,
        document_excess: (t.principal_docs_count ?? 0) > 2,
        cycle_excess: (t.cycle ?? 0) > maxCycles,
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

function evaluateCapacity(cap, nowMs, prevHistory) {
  if (!cap) return { alerts: [], nextHistory: {} };
  const alerts = [];
  const nextHistory = {};

  for (const pool of cap.pools ?? []) {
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

  for (const pipe of cap.pipelines ?? []) {
    if (pipe.status === "Failed") {
      const key = `pipeline_stage_failed/${pipe.pipeline_id}`;
      const fp = sha256([pipe.pipeline_id, pipe.stage, pipe.execution_id ?? ""]);
      const prev = prevHistory[key];
      const inCooldown = prev?.fingerprint === fp && (nowMs - parseMs(prev.emitted_at)) < 20 * 60_000;
      if (inCooldown) {
        nextHistory[key] = prev;
      } else {
        alerts.push({
          domain: "capacity",
          rule_id: "pipeline_stage_failed",
          target_id: pipe.pipeline_id,
          stage: pipe.stage,
          execution_id: pipe.execution_id ?? null,
          autonomy_action: pipe.environment === "prod" ? "escalate_needs_you" : "notify_po_sm",
          owner: pipe.environment === "prod" ? "Titular (Needs you)" : "Tech Lead + PO",
          fingerprint: fp,
        });
        nextHistory[key] = { fingerprint: fp, count: 1, emitted_at: new Date(nowMs).toISOString() };
      }
    }
  }
  return { alerts, nextHistory };
}

export function runWatchdog({
  stateFile = null,
  snapshot = null,
  cooldownMinutes = 60,
  now = new Date().toISOString(),
  dryRun = false,
} = {}) {
  const nowMs = parseMs(now);
  const absState = stateFile ? path.resolve(stateFile) : null;
  const data = snapshot ?? (absState && existsSync(absState) ? JSON.parse(readFileSync(absState, "utf8")) : {});
  const prevHistory = data.alert_history ?? {};
  const prevCapHistory = data.capacity_alert_history ?? {};

  const rawAlerts = [
    ...evaluateFlow(data.flow_watch, nowMs),
    ...evaluateHygiene(data.hygiene_watch),
  ];

  const alerts = [];
  const suppressed = [];
  const nextHistory = {};

  for (const a of rawAlerts) {
    const key = `${a.rule_id}/${a.target_id}`;
    const prev = prevHistory[key];
    if (prev?.fingerprint === a.fingerprint && (nowMs - parseMs(prev.emitted_at)) < cooldownMinutes * 60_000) {
      suppressed.push({ ...a, suppressed_by_cooldown: true });
      nextHistory[key] = prev;
    } else {
      alerts.push(a);
      nextHistory[key] = { fingerprint: a.fingerprint, emitted_at: new Date(nowMs).toISOString() };
    }
  }

  const capRes = evaluateCapacity(data.capacity_watch, nowMs, prevCapHistory);
  alerts.push(...capRes.alerts);

  const shouldPersist = !dryRun && absState !== null;
  if (shouldPersist) {
    const updated = {
      ...data,
      alert_history: nextHistory,
      capacity_alert_history: capRes.nextHistory,
      last_checked_at: new Date(nowMs).toISOString(),
    };
    mkdirSync(path.dirname(absState), { recursive: true });
    writeFileSync(absState, JSON.stringify(updated, null, 2) + "\n", "utf8");
  }

  return {
    ok: alerts.length === 0,
    status: alerts.length === 0 ? "clean" : "alerts_emitted",
    checked_at: new Date(nowMs).toISOString(),
    dry_run: Boolean(dryRun),
    persisted: shouldPersist,
    alert_count: alerts.length,
    suppressed_count: suppressed.length,
    alerts,
    suppressed,
    model_calls: 0,
    network_calls: 0,
  };
}
