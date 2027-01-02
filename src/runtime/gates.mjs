/* Zero-LLM deterministic operational gates:
 * - verifyGate (1 reviewer for quick/common changes, Tribunal 3/3 + Cycle 3+ PO Waiver)
 * - planBundle (topological batching, migration/isolated separation, cycles)
 * - verifyBundle (strict Git commit + final tree check against approved manifest)
 * - testQueue (atomic lock FIFO per lane, prod>staging>dev-int/card-dev, 3:1 quota)
 * - cleanupWorktreeP02 (safe disposable worktree removal preserving branch + receipt)
 */
import { spawnSync } from "node:child_process";
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { brief, inspectNestedRepositories } from "./nested-repositories.mjs";
import { hasAssumeUnchanged, LEVEL_RANK } from "./diff-check.mjs";
import { localOwner, pidAlive, readJson, withFileLock, writeJsonAtomic } from "./state-file.mjs";

const SHA40_RE = /^[0-9a-f]{40}$/i;
const PRIORITIES = ["prod", "staging", "dev-int", "card-dev"];
const DEFAULT_MIGRATION_RE = /(?:^|\/)(?:migrations|alembic\/versions|db\/migrate)\//i;

function git(repo, args, opts = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  if (opts.cleanup) {
    env.GIT_NO_LAZY_FETCH = "1";
    env.GIT_OPTIONAL_LOCKS = "0";
  }
  const res = spawnSync("git", ["-C", repo, ...args], {
    encoding: opts.binary ? null : "utf8", env, input: opts.input, maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0 && opts.check !== false) {
    const command = args.join(" ");
    const detail = String(res.error?.message || res.stderr || res.stdout || "").trim();
    if (opts.cleanup) throw new Error(`git ${brief(command)} falhou: ${brief(detail)}`);
    throw new Error(`git ${command} falhou: ${detail}`);
  }
  return res;
}

function actorId(value) {
  if (typeof value !== "string") return "";
  // A junção entre letras persas ou após o virama hindi não distingue autores.
  const name = value.replace(/(?<=[\p{L}&&\p{Script=Arabic}]\p{M}*)\u200c(?=[\p{L}&&\p{Script=Arabic}])/gv, "")
    .replace(/(?<=[\p{L}&&\p{Script=Devanagari}]\u094d)[\u200c\u200d](?=[\p{L}&&\p{Script=Devanagari}])/gv, "");
  // Sequências de emoji válidas podem conter seletores e caracteres de junção.
  if (/(?! )[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Z}\p{Default_Ignorable_Code_Point}\u2800\ufffc\u{1d159}]/u.test(name.replace(/\p{RGI_Emoji}/gv, ""))) return "";
  return name.replace(/\ufe0f/g, "").trim().replace(/ +/g, " ").toLowerCase().normalize("NFC");
}

const verdictText = (value) => typeof value === "string" ? brief(value) : null;

export function verifyGate({
  repo = null,
  expectedSha,
  reviewLevel = "tribunal_3_3",
  devActor,
  verdicts = [],
  waiver = null,
  cycle = 1,
  diffReport = null,
} = {}) {
  const violations = [];
  const sha = typeof expectedSha === "string" ? expectedSha.toLowerCase() : "";
  const baseSha = diffReport?.base_sha;
  const matchesSha = (value) => typeof value === "string" && value.toLowerCase() === sha;
  if (!SHA40_RE.test(sha)) {
    violations.push({ code: "invalid_expected_sha", message: "Informe o SHA completo do candidato em expectedSha." });
  }
  if (repo) {
    const head = git(path.resolve(repo), ["--no-replace-objects", "rev-parse", "HEAD"]).stdout.trim();
    if (!matchesSha(head)) {
      violations.push({ code: "head_mismatch", head, expected: expectedSha, message: "Confira o candidato em HEAD e atualize expectedSha." });
    }
    const dirty = git(path.resolve(repo), ["--no-replace-objects", "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]).stdout.trim();
    if (dirty.length > 0 || hasAssumeUnchanged(path.resolve(repo))) {
      violations.push({ code: "dirty_worktree", message: "Resolva as alterações locais, remova assume-unchanged e confira o SHA com a árvore limpa." });
    }
  }

  if (!diffReport) {
    violations.push({ code: "missing_diff_report", message: "Anexe a saída de diff-check em diffReport." });
  } else {
    if (diffReport.dirty) {
      violations.push({ code: "dirty_diff", message: "O diff inclui alterações locais. Faça commit e repita diff-check no candidato." });
    } else if (!matchesSha(diffReport.head_sha)) {
      violations.push({ code: "diff_sha_mismatch", message: "Refaça diff-check no candidato. head_sha deve ser igual a expectedSha." });
    }
    if (typeof baseSha !== "string" || !SHA40_RE.test(baseSha) || matchesSha(baseSha)) {
      violations.push({ code: "invalid_base_sha", message: "Refaça diff-check com --base <branch de destino>. Informe um base_sha completo e diferente do candidato." });
    }
    if (diffReport.checks_green !== true) {
      violations.push({ code: "checks_not_green", message: "Após build e testes verdes, repita diff-check com --base <branch de destino> --checks-green." });
    }
    const level = diffReport.level;
    if (typeof level !== "string" || !Object.hasOwn(LEVEL_RANK, level) ||
        typeof reviewLevel !== "string" || !Object.hasOwn(LEVEL_RANK, reviewLevel)) {
      violations.push({ code: "invalid_review_level", message: "Use quick_path, single_reviewer ou tribunal_3_3 em reviewLevel e diffReport.level." });
    } else if (LEVEL_RANK[reviewLevel] < LEVEL_RANK[level]) {
      violations.push({ code: "review_level_too_low", diff_level: level, message: `Eleve reviewLevel para pelo menos ${level} e reúna os pareceres exigidos.` });
    }
  }

  const roles = ["reviewer", "qa", "cybersec"];
  const requiredRoles = reviewLevel === "tribunal_3_3" ? roles : ["reviewer"];
  const dev = actorId(devActor);
  if (!dev) violations.push({ code: "missing_dev_actor", message: "Identifique o executor em devActor sem caracteres invisíveis ou de controle." });
  const seenActors = new Set([dev]);
  const byRole = new Map();
  for (const v of Array.isArray(verdicts) ? verdicts : []) {
    const role = v?.role;
    if (!roles.includes(role) || !["pass", "pass_with_notes", "fail"].includes(v.verdict)) {
      violations.push({ code: "invalid_verdict", role: verdictText(role), message: "Informe o papel (reviewer, qa ou cybersec) e o veredito pass, pass_with_notes ou fail." });
      continue;
    }
    if (byRole.has(role)) {
      violations.push({ code: "duplicate_verdict", role, message: `Envie apenas um parecer de ${role} para o candidato.` });
      continue;
    }
    if (!matchesSha(v.sha)) {
      violations.push({ code: "verdict_sha_mismatch", role, sha: verdictText(v.sha), message: `Obtenha parecer de ${role} no SHA completo do candidato.` });
      continue;
    }
    const actor = actorId(v.actor);
    if (!actor || seenActors.has(actor)) {
      violations.push({ code: "review_not_independent", role, actor: verdictText(v.actor),
        message: `Identifique um autor de ${role} distinto do Dev e dos demais revisores, sem caracteres invisíveis ou de controle.` });
      continue;
    }
    seenActors.add(actor);
    byRole.set(role, v);
  }

  for (const role of requiredRoles) {
    if (!byRole.has(role)) violations.push({ code: "missing_verdict", role, message: `Inclua um parecer válido de ${role}.` });
  }

  const blocking = [];
  const notes = [];
  for (const v of byRole.values()) {
    if (v.findings != null && !Array.isArray(v.findings)) {
      violations.push({ code: "invalid_findings", role: v.role, message: "Envie os achados em uma lista em findings." });
      continue;
    }
    const before = blocking.length;
    for (const f of v.findings ?? []) {
      const severity = typeof f?.severity === "string" ? f.severity.trim().toUpperCase() : "";
      if (!["P0", "P1", "P2", "P3"].includes(severity)) {
        violations.push({ code: "invalid_severity", role: v.role, id: f?.id, message: "Informe a severidade de cada achado como P0, P1, P2 ou P3." });
        continue;
      }
      const finding = { role: v.role, severity, id: f.id ?? null, summary: f.summary ?? "" };
      if (severity === "P0" || severity === "P1") {
        blocking.push({ ...finding, owner_reserved: Boolean(f.owner_reserved) });
      } else {
        notes.push(finding);
      }
    }
    if (v.verdict === "fail" && blocking.length === before) {
      blocking.push({ role: v.role, severity: null, id: null, summary: "fail_without_finding" });
    }
  }

  let waiverApplied = false;
  if (blocking.length > 0) {
    const canWaive = Number.isInteger(cycle) && cycle >= 3
      && waiver?.approved_by === "po"
      && matchesSha(waiver.sha)
      && blocking.every((b) => b.severity === "P1" && !b.owner_reserved);
    if (canWaive) {
      waiverApplied = violations.length === 0;
    } else {
      violations.push({ code: "blocking_findings", count: blocking.length, blocking,
        message: "Resolva os bloqueios e justifique cada fail com P0 ou P1. Só P1 fora das reservas do titular admite waiver do PO no mesmo SHA a partir do ciclo 3." });
    }
  }

  const status = violations.length > 0 ? "fail" : (notes.length > 0 || waiverApplied) ? "pass_with_notes" : "pass";
  return {
    ok: violations.length === 0,
    status,
    review_level: reviewLevel,
    expected_sha: expectedSha,
    base_sha: baseSha ?? null,
    waiver_applied: waiverApplied,
    warnings: diffReport && !Array.isArray(diffReport.config_sensitive_paths) ? ["missing_config"] : [],
    violations,
    notes,
    model_calls: 0,
  };
}

export function planBundle({ environment = "staging", round_id = "round-1", cards = [], batch_policy = {} } = {}) {
  const maxBatch = batch_policy.max_tier3_per_batch ?? 5;
  const byId = new Map(cards.map((c) => [c.id, c]));
  const excluded = [];
  const eligible = [];

  for (const c of cards) {
    if (c.status && c.status !== "clean") {
      excluded.push({ id: c.id, reason: c.status });
      continue;
    }
    if ((c.dependencies ?? []).some((d) => !byId.has(d) || (byId.get(d).status && byId.get(d).status !== "clean"))) {
      excluded.push({ id: c.id, reason: "blocked_dependency" });
      continue;
    }
    eligible.push(c);
  }

  // Topological order + cycle detection
  const eligibleMap = new Map(eligible.map((c) => [c.id, c]));
  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  const ordered = [];
  const cycles = new Set();

  function visit(id) {
    const st = state.get(id) ?? 0;
    if (st === 1) {
      cycles.add(id);
      return;
    }
    if (st === 2) return;
    state.set(id, 1);
    for (const dep of eligibleMap.get(id)?.dependencies ?? []) {
      if (eligibleMap.has(dep)) visit(dep);
    }
    state.set(id, 2);
    ordered.push(eligibleMap.get(id));
  }
  for (const c of eligible) visit(c.id);

  if (cycles.size > 0) {
    return { ok: false, code: "dependency_cycle", environment, round_id, cycle_cards: [...cycles], batches: [], isolated_lots: [], excluded, model_calls: 0 };
  }

  const lots = [];
  for (const c of ordered) {
    const files = (c.touched_files ?? c.functional_files ?? []).map((f) => f.replace(/\\/g, "/").toLowerCase());
    const hasMigration = Boolean(c.has_migration) || files.some((f) => DEFAULT_MIGRATION_RE.test(f));
    const isolated = Boolean(c.isolated) || hasMigration;

    if (isolated) {
      lots.push({ order: lots.length + 1, card_ids: [c.id], isolated: true, reasons: [...(hasMigration ? ["migration"] : []), ...(c.isolated ? ["isolated"] : [])] });
      continue;
    }
    const fit = lots.find((lot) => !lot.isolated
      && lot.card_ids.length < maxBatch
      && files.every((f) => !lot._files.has(f)));
    if (fit) {
      fit.card_ids.push(c.id);
      for (const f of files) fit._files.add(f);
    } else {
      lots.push({ order: lots.length + 1, card_ids: [c.id], isolated: false, reasons: [], _files: new Set(files) });
    }
  }

  return {
    ok: true,
    environment,
    round_id,
    batches: lots.filter((l) => !l.isolated).map(({ order, card_ids }) => ({ order, card_ids })),
    isolated_lots: lots.filter((l) => l.isolated).map(({ order, card_ids, reasons }) => ({ order, card_ids, reasons })),
    excluded,
    model_calls: 0,
  };
}

function parseRawTree(buffer) {
  const txt = buffer.toString("latin1");
  if (!txt) return [];
  const parts = txt.split("\0");
  parts.pop();
  const out = [];
  for (let i = 0; i < parts.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z])$/.exec(parts[i]);
    if (!m) continue;
    out.push({ path: parts[i + 1], pair: `${m[2]}:${m[4]}` });
  }
  return out;
}

export function verifyBundle({ repo, baseRef, candidateRef = "HEAD", manifest } = {}) {
  const repoDir = path.resolve(repo);
  const violations = [];
  if (!baseRef) return { ok: false, code: "bundle_base_required", violations: [{ code: "bundle_base_required" }], model_calls: 0 };
  if (!manifest || !Array.isArray(manifest.cards) || manifest.cards.length === 0) {
    return { ok: false, code: "bundle_manifest_invalid", violations: [{ code: "bundle_manifest_invalid" }], model_calls: 0 };
  }

  const baseSha = git(repoDir, ["rev-parse", "--verify", `${baseRef}^{commit}`]).stdout.trim();
  const candSha = git(repoDir, ["rev-parse", "--verify", `${candidateRef}^{commit}`]).stdout.trim();

  const approvedCommits = new Set();
  const allowedEntries = new Map();
  for (const card of manifest.cards) {
    for (const c of card.commits ?? []) {
      approvedCommits.add(c.toLowerCase());
      const raw = git(repoDir, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", `${c}^`, c], { binary: true, check: false });
      const buf = raw.status === 0 ? raw.stdout : git(repoDir, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", "--root", "--no-commit-id", c], { binary: true }).stdout;
      for (const rec of parseRawTree(buf)) {
        if (!allowedEntries.has(rec.path)) allowedEntries.set(rec.path, new Set());
        allowedEntries.get(rec.path).add(rec.pair);
      }
    }
  }

  const rangeCommits = git(repoDir, ["rev-list", `${baseSha}..${candSha}`]).stdout.trim().split(/\r?\n/).filter(Boolean);
  for (const sha of rangeCommits) {
    if (!approvedCommits.has(sha.toLowerCase())) {
      violations.push({ code: "unapproved_commit", sha });
    }
  }

  const finalDiff = parseRawTree(git(repoDir, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", baseSha, candSha], { binary: true }).stdout);
  for (const rec of finalDiff) {
    const okSet = allowedEntries.get(rec.path);
    if (!okSet || !okSet.has(rec.pair)) {
      violations.push({ code: "unauthorized_tree_entry", path: rec.path, pair: rec.pair });
    }
  }

  return {
    ok: violations.length === 0,
    status: violations.length === 0 ? "verified" : "rejected",
    base_sha: baseSha,
    candidate_sha: candSha,
    commits_checked: rangeCommits.length,
    violations,
    model_calls: 0,
  };
}

const validPid = (pid) => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff;

export const preferenceMs = 30 * 60_000;
export const clockSkewMs = 60_000;
export const sharedReserveMs = 240_000;

export function refreshReservations(state, now) {
  let changed = false;
  const last = state.last_reviewer_end;
  if (last !== undefined && (!Number.isFinite(last) || last > now + clockSkewMs)) {
    delete state.last_reviewer_end;
    changed = true;
  }
  function expiry(entry, kind) {
    const r = entry?.reserve;
    if (!r || ![r.cpu, r.ram].every((n) => Number.isFinite(n) && n >= 1 && n <= 100)) return;
    const end = Date.parse(r.expires_at);
    const start = Date.parse(entry.admitted_at);
    // A janela configurável de CPU dura no máximo 120 s, mais 30 s de reserva.
    if (entry.admitted_at === undefined) return end <= now + 90_000 ? end : undefined;
    const extended = kind === "reviewer" || (kind === "worker" && end - start === sharedReserveMs);
    if (!(end > start && end - start <= (extended ? sharedReserveMs : 150_000))) return;
    if (start <= now + clockSkewMs) return end;
    // Após recuo, preserve no máximo a duração original a partir da primeira observação.
    if (entry.expires_at !== undefined && Date.parse(entry.expires_at) !== end) return;
    entry.admitted_at = new Date(now).toISOString();
    r.expires_at = new Date(now + (end - start)).toISOString();
    if (entry.expires_at !== undefined) entry.expires_at = r.expires_at;
    changed = true;
    return Date.parse(r.expires_at);
  }
  for (const job of state.jobs) {
    if (job.reserve !== undefined && !(expiry(job) > now)) {
      delete job.reserve;
      changed = true;
    }
  }
  if (state.workers === undefined) return changed;
  if (!Array.isArray(state.workers)) {
    state.workers = [];
    return true;
  }
  const running = state.jobs.some((j) => j.lane === "heavy" && j.status === "running");
  const active = state.workers.filter((w) => {
    const end = expiry(w, w?.kind);
    if (end === undefined || end !== Date.parse(w.expires_at)) return false;
    // Outra consulta pode limpar a reserva entre a leitura da RAM e a admissão.
    if (end <= now && (running || w.kind === "reviewer")) state.last_reviewer_end = Math.max(state.last_reviewer_end ?? 0, end);
    return end > now;
  });
  if (active.length === state.workers.length) return changed;
  state.workers = active;
  return true;
}

export function refreshPreference(state, now) {
  let changed = false;
  if (state.last_test_end > now + clockSkewMs || (state.last_test_end !== undefined && !Number.isFinite(state.last_test_end))) {
    delete state.last_test_end;
    changed = true;
  }
  const window = state.worker_preference;
  if (window === undefined) return changed;
  if (!Number.isSafeInteger(window?.seq) || window.seq <= 0 || !Number.isSafeInteger(window.until) ||
      window.until <= 0 || window.until > now + preferenceMs + clockSkewMs) {
    delete state.worker_preference;
    return true;
  }
  const job = state.jobs.find((j) => j.seq === window.seq && j.lane === "heavy");
  if (!job) {
    delete state.worker_preference;
    return true;
  }
  if (job.status !== "queued" && window.until > now) {
    window.until = now;
    return true;
  }
  // Preserve também a janela concedida por uma versão anterior.
  if (job.status === "queued" && !job.preference_used) {
    job.preference_used = true;
    return true;
  }
  return changed;
}

export function recordTestEnd(state, job, now) {
  if (job.lane === "heavy" && job.status === "running" && !job.small) state.last_test_end = now;
}

function cancelJob(state, job, reason, now, transfer = false) {
  // O SHA pode mudar entre a admissão e o início do auxiliar.
  const pending = job.status === "queued" || (job.status === "running" && !job.owner?.child_pid);
  if (pending && job.status === "running" && reason === "superseded_sha") {
    job.refused_at = now;
    if (job.streak_before !== undefined) state.lanes[job.lane].dev_int_streak = job.streak_before;
  } else recordTestEnd(state, job, now);
  if (!transfer && job.returning && job.position && pending) {
    const displaced = state.jobs.find((j) => j.seq === job.position && j.status === "queued" && !j.returning);
    if (displaced) {
      if (job.refused_at !== undefined) {
        job.displaced_position = displaced.position;
        job.displaced_at = displaced.position_at;
      }
      delete displaced.position;
      delete displaced.position_at;
    }
  }
  job.status = "cancelled";
  if (reason) job.cancelled_reason = reason;
  delete job.reserve;
}

export function withQueueState({ stateFile, now = Date.now, isAlive = pidAlive, operation }, fn) {
  const abs = path.resolve(stateFile);
  mkdirSync(path.dirname(abs), { recursive: true });
  return withFileLock(abs + ".lock", () => {
    const nowMs = typeof now === "function" ? now() : Date.parse(now);
    const state = readJson(abs, { schema_version: 1, seq: 0, lanes: {}, jobs: [] });
    let dirty = refreshReservations(state, nowMs) || operation !== "status";
    for (const job of state.jobs) {
      const owner = job.owner;
      if (!["running", "queued"].includes(job.status) || (!owner && job.lane !== "heavy")) continue;
      let heartbeat = Date.parse(job.heartbeat_at);
      if (!Number.isFinite(heartbeat) || heartbeat > nowMs) {
        const fallback = Date.parse(job.admitted_at ?? job.created_at);
        heartbeat = !Number.isFinite(heartbeat) && fallback <= nowMs ? fallback : nowMs;
        job.heartbeat_at = new Date(heartbeat).toISOString();
        dirty = true;
      }
      const local = owner?.host === localOwner.host && owner.platform === localOwner.platform;
      const expired = nowMs - heartbeat > 600_000;
      const alive = local && validPid(owner.pid) && isAlive(owner.pid);
      const child = local && validPid(owner.child_pid) && isAlive(owner.child_pid);
      // Um PID ainda existente pode ter sido reutilizado. Só um novo heartbeat renova o prazo.
      if (expired && (alive || child)) {
        const seen = Date.parse(job.stale_seen_at);
        if (!Number.isFinite(seen) || seen > nowMs) {
          job.stale_seen_at = new Date(nowMs).toISOString();
          dirty = true;
          continue;
        }
        if (nowMs - seen < 600_000) continue;
      }
      if (expired || (!alive && !child && local && validPid(owner.pid))) {
        cancelJob(state, job, "owner_dead", nowMs);
        dirty = true;
      }
    }
    const result = fn(state, nowMs);
    if (refreshPreference(state, nowMs)) dirty = true;
    if (dirty) writeJsonAtomic(abs, state);
    return result;
  });
}

function queueOrder(a, b) {
  return Date.parse(a.position_at ?? a.created_at) - Date.parse(b.position_at ?? b.created_at) ||
    (a.position ?? a.seq) - (b.position ?? b.seq);
}

export function testQueue({ stateFile, operation, input = {}, now, isAlive, admit } = {}) {
  return withQueueState({ stateFile, now, isAlive, operation }, (state, nowMs) => {
    const nowIso = new Date(nowMs).toISOString();
    const lane = String(input.lane || "default").toLowerCase();
    const laneCfg = state.lanes[lane] ?? {
      lane_config: { quota_dev_int_limit: 3, quota_min_wait_s: 30 * 60, escalate_wait_s: 90 * 60 },
      dev_int_streak: 0,
    };
    const save = (res) => {
      state.lanes[lane] = laneCfg;
      return { ok: true, lane, dev_int_streak: laneCfg.dev_int_streak, ...res, model_calls: 0 };
    };

    if (operation === "configure-lane") {
      laneCfg.lane_config = { ...laneCfg.lane_config, ...(input.lane_config ?? {}) };
      return save({ lane_config: laneCfg.lane_config });
    }
    if (operation === "enqueue") {
      if (!PRIORITIES.includes(input.priority) && !(lane === "heavy" && input.priority === "card-return")) throw new Error(`Prioridade inválida: ${input.priority}`);
      if (lane === "heavy" && input.slot && state.jobs.some((j) =>
        j.lane === lane && j.status === "running" && String(j.seq) === input.slot)) {
        return save({ nested: true });
      }
      const sha = String(input.sha || "").toLowerCase();
      const cwd = path.resolve(input.cwd || ".");
      const sameRequest = (j) => j.lane === lane && ((input.run_id && j.run_id === input.run_id) || j.cwd === cwd);
      const cancelled = [];
      let replaced;
      for (const j of state.jobs) {
        if (sameRequest(j) && j.status === "queued" && j.sha !== sha) {
          if (!replaced && j.returning && input.priority === "card-return" && j.project === (input.project || cwd)) {
            replaced = j;
          }
          cancelJob(state, j, "superseded_sha", nowMs, j === replaced);
          cancelled.push(j.seq);
        }
      }
      const job = { seq: ++state.seq, lane, run_id: input.run_id ?? null, cwd, sha, priority: input.priority === "card-return" ? "card-dev" : input.priority, status: "queued", created_at: nowIso };
      if (lane === "heavy") {
        job.small = input.small === true;
        if (job.small && Number.isSafeInteger(input.memory_mb) && input.memory_mb > 0) job.memory_mb = input.memory_mb;
        if (Number.isFinite(input.deadline)) job.deadline = input.deadline;
        job.project = input.project || cwd;
        if (input.priority === "card-return") {
          job.returning = true;
          const last = state.jobs.findLast(sameRequest);
          if (!replaced && last?.returning && last.project === job.project && last.sha !== sha &&
              last.refused_at <= nowMs && nowMs - last.refused_at <= 120 * 60_000) {
            replaced = last;
            // A recusa desfez a troca. Só o mesmo comum pode voltar a ceder.
            const common = state.jobs.find((j) => j.seq === last.position && j.status === "queued");
            if (common && last.displaced_position) {
              if (common.position) {
                // Outra devolução já assumiu essa troca. Preserve o lugar próprio do retorno.
                replaced = { position: last.displaced_position, position_at: last.displaced_at };
              } else {
                common.position = last.displaced_position;
                common.position_at = last.displaced_at;
              }
            }
          }
          // Mesmo sem troca, o SHA novo conserva o lugar do primeiro retorno.
          if (replaced) {
            job.position = replaced.position ?? replaced.seq;
            job.position_at = replaced.position_at ?? replaced.created_at;
          } else {
            const first = state.jobs.filter((j) => j.lane === lane && j.status === "queued" &&
              j.priority === "card-dev" && !j.returning && !j.position && (j.project ?? j.cwd) === job.project)
              .sort(queueOrder)[0];
            if (first) {
              job.position = first.seq;
              job.position_at = first.created_at;
              first.position = job.seq;
              first.position_at = job.created_at;
            }
          }
        }
      }
      if (input.owner) Object.assign(job, { owner: input.owner, heartbeat_at: nowIso });
      state.jobs.push(job);
      return save({ job, cancelled });
    }
    const job = state.jobs.find((j) => j.lane === lane && j.seq === Number(input.seq));
    if (operation === "heartbeat") {
      if (!job?.owner) throw new Error("Job sem dono.");
      job.heartbeat_at = nowIso;
      delete job.stale_seen_at;
      if (input.child_pid) job.owner.child_pid = input.child_pid;
      return save({ job });
    }
    if (operation === "claim" || operation === "status") {
      let result;
      if (operation === "claim") {
        if (admit && job?.status !== "queued") return save({ job: null, reason: job?.cancelled_reason ?? "not_next" });
        if (lane === "heavy" && state.jobs.some((j) => j.lane === lane && j.status === "running")) {
          return save({ job: null, reason: "test_running" });
        }
        // Verifique a causa sob a mesma trava, antes de escolher entre os elegíveis.
        if (admit) {
          result = admit(state, nowMs, job);
          if (!result.ok) return save({ ...result, job: null });
        }
      }
      const queued = state.jobs.filter((j) => j.lane === lane && j.status === "queued" &&
          (j.small ? result?.fitsSmall?.(j) !== false : !result?.heavy_blocked))
        .sort(queueOrder);
      const urgent = queued.find((j) => j.priority === "prod") ?? queued.find((j) => j.priority === "staging");
      let picked = urgent ?? null;
      if (!picked && queued.length) {
        const waitS = (j) => (nowMs - Date.parse(j.position_at ?? j.created_at)) / 1000;
        const cfg = laneCfg.lane_config;
        const escalatedCard = queued.find((j) => j.priority === "card-dev" && waitS(j) >= cfg.escalate_wait_s);
        const quotaCard = queued.find((j) => j.priority === "card-dev" && laneCfg.dev_int_streak >= cfg.quota_dev_int_limit && waitS(j) >= cfg.quota_min_wait_s);
        picked = quotaCard ?? escalatedCard ?? queued.find((j) => j.priority === "dev-int") ?? queued[0];
      }
      if (result) {
        if (picked !== job) return save({ job: null, reason: "not_next" });
        Object.assign(picked, { reserve: result.reserve, capacity: result.capacity });
      }
      if (operation === "claim" && picked) {
        picked.status = "running";
        if (lane === "heavy") Object.assign(picked, { admitted_at: nowIso, streak_before: laneCfg.dev_int_streak });
        if (picked.priority === "dev-int") laneCfg.dev_int_streak += 1;
        else if (picked.priority === "card-dev") laneCfg.dev_int_streak = 0;
        return save({ job: picked });
      }
      return { ok: true, lane, dev_int_streak: laneCfg.dev_int_streak, next: picked, queued_count: queued.length, model_calls: 0 };
    }
    if (operation === "complete" || operation === "cancel") {
      if (!job) throw new Error(`Job não encontrado: seq=${input.seq}`);
      if (operation === "cancel") cancelJob(state, job, input.reason, nowMs);
      else {
        recordTestEnd(state, job, nowMs);
        job.status = input.status || "completed";
        delete job.reserve;
      }
      return save({ job });
    }
    throw new Error(`Operação inválida na fila de testes: ${operation}`);
  });
}

function canonicalPath(value) {
  try {
    return realpathSync.native(value);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return path.resolve(value);
  }
}

function worktreeGit(repo, args, opts) {
  // A remoção também consulta o índice. Preserve o caminho de hooks usado pelos filtros.
  return git(repo, ["-c", "core.longpaths=true", "-c", "core.fsmonitor=false",
    "-c", "log.showSignature=false", ...args], { ...opts, cleanup: true });
}

function inventory(repo, includePrunable = false) {
  const output = worktreeGit(repo, ["worktree", "list", "--porcelain", "-z"]).stdout;
  if (!output.startsWith("worktree ")) throw new Error("Inventário Git indisponível.");
  // A primeira entrada é sempre a raiz principal, mesmo a partir de uma auxiliar.
  const linked = [];
  for (const block of output.split("\0\0").slice(1).filter(Boolean)) {
    const [root, ...fields] = block.split("\0");
    if (!includePrunable && fields.some((f) => f.startsWith("prunable"))) continue;
    linked.push({
      path: canonicalPath(root.slice("worktree ".length)),
      branch: fields.find((f) => f.startsWith("branch "))?.slice(7) ?? null,
      head: fields.find((f) => f.startsWith("HEAD "))?.slice(5),
      locked: fields.some((f) => f === "locked" || f.startsWith("locked ")),
    });
  }
  return linked;
}

export function listLinkedWorktrees(repo) {
  return inventory(repo);
}

const REGENERABLE_DIRS = ["node_modules", "__pycache__", ".next", "vendor", "dist"];

// Confira os dois sentidos do vínculo antes de abrir o Git no alvo.
function registeredGitDir(repo, dir) {
  const common = worktreeGit(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim();
  const parent = path.join(common, "worktrees");
  const marker = path.join(dir, ".git");
  function read(file) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.size <= 1024 * 1024 ? readFileSync(file, "utf8").replace(/\r?\n$/, "") : "";
  }
  const pointer = /^gitdir: (.+)$/.exec(read(marker))?.[1];
  const target = pointer && path.resolve(dir, pointer);
  function indirect(value) {
    return value.replace(/^(?:\.\.(?:[\\/]|$))+/, "").split(/[\\/]/).includes("..");
  }
  function matches(file, expected) {
    const value = read(path.join(target, file));
    return value && !indirect(value) && !path.relative(expected, path.resolve(target, value));
  }
  if (!target || indirect(pointer) ||
      path.relative(parent, path.dirname(target)) ||
      !lstatSync(parent).isDirectory() || !lstatSync(target, { throwIfNoEntry: false })?.isDirectory() ||
      !matches("gitdir", marker) || !matches("commondir", common)) {
    throw new Error("Recusado: diretório Git da worktree não corresponde ao registro. Confira o vínculo da pasta.");
  }
  checkWorktreeConfig(repo, target);
  return target;
}

function checkWorktreeConfig(repo, gitDir) {
  const file = path.join(gitDir, "config.worktree");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  const invalid = "Recusado: config.worktree inválido ou ilegível.";
  const extension = worktreeGit(repo, ["config", "--local", "--no-includes", "--type=bool", "--get", "extensions.worktreeConfig"],
    { check: false });
  if (extension.stderr || ![0, 1].includes(extension.status)) throw new Error(invalid);
  if (extension.status === 1 || extension.stdout.trim() === "false") return;
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error(invalid);
  const input = readFileSync(file);
  if (input.includes(0)) throw new Error(invalid);
  // Use o parser no repositório principal, sem abrir o alvo nem seguir inclusões.
  const keys = worktreeGit(repo, ["config", "--file", "-", "--no-includes", "--name-only", "--null", "--list"],
    { input, check: false });
  if (keys.status !== 0 || keys.stderr) throw new Error(invalid);
  const names = new Set(keys.stdout.split("\0").filter(Boolean));
  for (const key of names) {
    if (!["core.bare", "core.sparsecheckout", "core.sparsecheckoutcone", "index.sparse"].includes(key)) {
      throw new Error("Recusado: chave não aceita em config.worktree — " + brief(key.replace(/\..*\./s, ".*.")));
    }
    const values = worktreeGit(repo, ["config", "--file", "-", "--no-includes", "--type=bool", "--get-all", key],
      { input, check: false });
    if (values.status !== 0 || values.stderr) {
      throw new Error("Recusado: config.worktree exige valor booleano para " + key);
    }
    if (key === "core.bare" && !/^(false\n)+$/.test(values.stdout)) {
      throw new Error("Recusado: config.worktree só aceita false para core.bare");
    }
  }
}

const PRIVATE_REFS = ["refs/worktree/", "refs/bisect/", "refs/rewritten/"];
const SHARED_REFS = ["refs/heads/", "refs/remotes/"];
const GIT_MESSAGES = new Set(["COMMIT_EDITMSG", "MERGE_MSG", "SQUASH_MSG", "TAG_EDITMSG", "NOTES_EDITMSG", "EDIT_DESCRIPTION",
  "GITGUI_MSG", "LAZYGIT_PENDING_COMMIT"]);

function rootRefs(gitDir) {
  // Leia só o prefixo, mesmo em arquivos grandes como o índice.
  const header = Buffer.alloc(66);
  return readdirSync(gitDir).filter((name) => {
    if (!/^[A-Za-z0-9_-]+$/.test(name) || GIT_MESSAGES.has(name) || name === "HEAD" || name === "FETCH_HEAD") return false;
    const file = path.join(gitDir, name);
    if (!lstatSync(file).isFile()) return false;
    const fd = openSync(file, "r");
    try {
      const value = header.toString("utf8", 0, readSync(fd, header));
      return value.startsWith("ref:") || /^(?:[a-f0-9]{40}|[a-f0-9]{64})(?:[\s\0]|$)/i.test(value);
    } finally { closeSync(fd); }
  });
}

function sharedRefError(stderr) {
  const broken = stderr?.match(/refs\/(?:heads|remotes)\/[^\r\n]+/)?.[0];
  if (broken) throw new Error("Recusado: referência compartilhada inválida — " + brief(broken));
}

function dependsOnPrivateRef(dir, name, target) {
  // %(symref) mostra só o destino final. Cada elo precisa sobreviver à remoção.
  if (!target) return false;
  const shared = (ref) => ref.startsWith("refs/") && !PRIVATE_REFS.some((prefix) => ref.startsWith(prefix));
  if (!shared(target)) return true;
  const seen = new Set();
  while (name !== target) {
    if (seen.has(name)) throw new Error("Recusado: ciclo de referências simbólicas.");
    seen.add(name);
    name = worktreeGit(dir, ["symbolic-ref", "--no-recurse", name]).stdout.trim();
    if (!shared(name)) return true;
  }
  return false;
}

function worktreeRefs(dir, gitDir) {
  // Com referências em arquivos, --include-root-refs também examina as compartilhadas.
  const reftable = existsSync(path.join(gitDir, "reftable"));
  const refs = worktreeGit(dir, ["for-each-ref", "--format=%(refname)%09%(symref)",
    ...(reftable ? ["--include-root-refs", "[A-Z]*"] : []),
    ...PRIVATE_REFS, ...SHARED_REFS], { check: false });
  if (refs.status !== 0 || refs.stderr) {
    sharedRefError(refs.stderr);
    const broken = refs.stderr?.match(/refs\/(?:worktree|bisect|rewritten)\/[^\r\n]+/)?.[0];
    if (broken) throw new Error("Recusado: referência privada inválida — " + brief(broken));
    throw new Error("Recusado: não foi possível conferir as referências privadas da worktree.");
  }
  const local = reftable ? [] : rootRefs(gitDir);
  const excluded = [];
  for (const line of refs.stdout.split("\n")) {
    const [name, target] = line.split("\t");
    if (SHARED_REFS.some((prefix) => name.startsWith(prefix))) {
      if (dependsOnPrivateRef(dir, name, target)) excluded.push(name);
    } else if (name && name !== "HEAD" && name !== "FETCH_HEAD") local.push(name);
  }
  const commits = new Map();
  if (!local.length) return { commits, excluded };
  // O prefixo evita resolver uma tag homônima quando uma referência de raiz está quebrada.
  const prefix = "worktrees/" + path.basename(gitDir) + "/";
  // Os nomes locais já vêm do Git ou da seleção de raízes. O ID do registro vem do disco.
  if (worktreeGit(dir, ["check-ref-format", prefix + local[0]], { check: false }).status !== 0) {
    throw new Error("Recusado: nome do registro da worktree inválido para uma referência privada. " +
      "Preserve o trabalho e recrie a worktree com um nome simples, sem espaços ou pontos consecutivos.");
  }
  const input = local.map((name) => prefix + name + "^{}\n").join("");
  const batch = worktreeGit(dir, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input, check: false });
  if (batch.status !== 0) throw new Error("Recusado: não foi possível conferir as referências privadas da worktree.");
  const ids = batch.stdout.split("\n");
  local.forEach((name, i) => {
    const commit = /^([a-f0-9]{40}|[a-f0-9]{64}) commit$/i.exec(ids[i]);
    if (commit) commits.set(commit[1], name);
    else if (name.startsWith("refs/")) throw new Error("Recusado: referência privada " + brief(name) + " sem commit verificável.");
  });
  return { commits, excluded };
}

function inspectWorktree(dir, gitDir, allowed, head) {
  if (["MERGE_HEAD", "rebase-apply", "rebase-merge"].some((file) => existsSync(path.join(gitDir, file)))) {
    throw new Error("Recusado: merge ou rebase em andamento.");
  }
  const blocked = [];
  const discarded = [];
  const submodules = new Set();
  const checked = new Set();
  const files = worktreeGit(dir, ["ls-files", "-v", "--stage", "-z"]).stdout.split("\0");
  for (const entry of files) {
    const name = entry.slice(entry.indexOf("\t") + 1);
    if (/^. 160000 /.test(entry)) submodules.add(path.join(dir, name));
    else {
      for (let i = name.indexOf("/"); i !== -1; i = name.indexOf("/", i + 1)) {
        const parent = name.slice(0, i);
        if (checked.has(parent)) continue;
        if (lstatSync(path.join(dir, parent), { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error("Recusado: " + brief(parent) + " é link ou junção no caminho rastreado.");
        }
        checked.add(parent);
      }
    }
    if (/^[a-zS] /.test(entry) && lstatSync(path.join(dir, name), { throwIfNoEntry: false })) blocked.push(name);
  }
  inspectNestedRepositories(dir, submodules, gitDir);
  const status = worktreeGit(dir, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all",
    "--ignored=matching", "--ignore-submodules=none"]);
  if (status.stderr) {
    const warning = brief(status.stderr.split(/[\r\n]/, 1)[0]);
    throw new Error("Recusado: conferência incompleta. Aviso do git status: " + warning);
  }
  for (const entry of status.stdout.split("\0").filter(Boolean)) {
    const name = entry.slice(3);
    if (entry.startsWith("!! ") && name.endsWith("/") && allowed.includes(path.posix.basename(name)) &&
        lstatSync(path.join(dir, name.slice(0, -1))).isDirectory()) {
      discarded.push(name);
    } else {
      blocked.push(name);
    }
  }
  if (blocked.length) throw new Error("Recusado: alterações locais ou ignorados protegidos: " + blocked.map(brief).join(", "));

  const { commits, excluded } = worktreeRefs(dir, gitDir);
  const history = worktreeGit(dir, ["reflog", "show", "--format=%H %gD", "HEAD",
    ...PRIVATE_REFS.map((ref) => "--glob=" + ref + "*")]).stdout.split("\n").filter(Boolean);
  const input = [...history.map((line) => line.split(" ", 1)[0]), ...commits.keys()].join("\n");
  // Cada --glob consome suas exclusões. Um destino privado desaparece com a worktree.
  const shared = SHARED_REFS.flatMap((prefix) => [
    ...excluded.filter((name) => name.startsWith(prefix)).map((name) => "--exclude=" + name), "--glob=" + prefix + "*",
  ]);
  const result = worktreeGit(dir, ["rev-list", "-1", "HEAD", "--not", ...shared, "--stdin"],
    { input, check: false });
  if (result.status !== 0) {
    sharedRefError(result.stderr);
    throw new Error("Recusado: não foi possível conferir os commits da worktree.");
  }
  const sha = result.stdout.trim();
  if (commits.has(sha)) {
    const retained = sha === head || history.some((line) => line.startsWith(sha + " "));
    throw new Error("Recusado: referência privada " + brief(commits.get(sha)) + " com commit sem branch local ou referência remota. " +
      "Crie uma branch com " + sha + (retained ? "." : " ou apague a referência se puder descartar o commit."));
  }
  if (sha) {
    if (sha !== head && history.some((line) => line.startsWith(sha + " refs/")) &&
        !history.some((line) => line.startsWith(sha + " HEAD@"))) {
      throw new Error("Recusado: commit só no reflog de referência privada. Crie uma branch com " + sha + ".");
    }
    throw new Error("Recusado: commit de HEAD ou do reflog sem branch local ou referência remota.");
  }
  if (process.platform === "win32") {
    // O Windows testa o compartilhamento de exclusão mesmo sem mudar o nome.
    try { renameSync(dir, dir); } catch {
      throw new Error("Worktree em uso ou sem acesso. Encerre os terminais concluídos do alvo antes do p02.");
    }
  }
  return discarded;
}

// O Git para Windows pode deixar junctions para trás. Desvincule só os links,
// sem descer no destino, depois de verificar novamente a árvore e os workers.
function unlinkGeneratedLinks(dir) {
  if (!lstatSync(dir).isDirectory()) throw new Error("Pasta regenerável substituída durante a limpeza.");
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) unlinkSync(child);
    else if (entry.isDirectory()) unlinkGeneratedLinks(child);
  }
}

export function cleanupWorktreeP02(options) {
  try { return cleanupWorktree(options); }
  catch (err) {
    if (err.syscall) err.message = brief(err.message);
    throw err;
  }
}

function cleanupWorktree({
  repo, worktreePath, runId, config = {}, snapshot = null, snapshotFile = null,
  receiptOut = null, dryRun = true, now = new Date().toISOString(),
} = {}) {
  const repoDir = realpathSync.native(repo);
  const wtDir = canonicalPath(worktreePath);
  if (repoDir === wtDir) throw new Error("Recusado: worktreePath não pode ser o repositório principal.");
  if (!dryRun && !receiptOut) throw new Error("Recusado: --execute exige --receipt-out.");
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("--config: ficha inválida.");
  const { p02_regenerable_dirs: allowed = REGENERABLE_DIRS } = config;
  if (!Array.isArray(allowed) || allowed.some((name) => typeof name !== "string" ||
      !/^[\w.-]+$/.test(name) || [".", "..", ".git"].includes(name.toLowerCase()))) {
    throw new Error("--config: p02_regenerable_dirs deve listar nomes simples de pastas regeneráveis.");
  }

  const sameTarget = (file) => typeof file === "string" && path.relative(wtDir, file) === "";
  function lookup() {
    const target = inventory(repoDir, true).find((wt) => sameTarget(wt.path));
    if (target?.locked) throw new Error("Recusado: worktree trancada. Confira o motivo antes de usar git worktree unlock <pasta>.");
    return target;
  }
  const out = receiptOut && path.resolve(receiptOut);
  let pending;
  if (!dryRun && out && lstatSync(out, { throwIfNoEntry: false })) {
    try {
      if (lstatSync(out).isFile()) pending = JSON.parse(readFileSync(out, "utf8"));
    } catch { /* Um recibo desconhecido nunca é sobrescrito. */ }
    if (pending?.kind !== "p02_cleanup_receipt" || pending.worktree_removed !== false || pending.dry_run !== false ||
        pending.repo !== repoDir || !sameTarget(pending.worktree_path) || pending.run_id !== runId || !pending.target_id) {
      throw new Error("Recibo já existente. Escolha um caminho novo ou retome a mesma remoção pendente.");
    }
  }

  function checkIdle(head) {
    const state = snapshotFile ? JSON.parse(readFileSync(snapshotFile, "utf8")) : snapshot;
    if (dryRun && !snapshotFile && !state) return;
    const records = state?.hygiene_watch?.worktrees?.filter((wt) => wt.path && sameTarget(canonicalPath(wt.path))) ?? [];
    const [wt] = records;
    if (records.length !== 1 || !path.isAbsolute(wt.path) || !runId || wt.run_id !== runId || !head ||
        wt.head_sha !== head || wt.idle !== true || wt.has_active_worker !== false) {
      throw new Error("Recusado: --input deve confirmar worktree idle, sem worker ativo, no mesmo run e SHA.");
    }
  }

  const matched = lookup();
  const stat = lstatSync(wtDir, { bigint: true, throwIfNoEntry: false });
  const targetId = stat && `${stat.dev}:${stat.ino}`;
  if (pending && ((stat && pending.target_id !== targetId) || (matched && pending.head_sha !== matched.head))) {
    throw new Error("Recibo já existente para outro alvo ou SHA.");
  }
  if (!matched && !pending) throw new Error(brief(`Worktree não registrada em ${repoDir}: ${wtDir}`));
  const gitDir = matched && stat && existsSync(path.join(wtDir, ".git")) && registeredGitDir(repoDir, wtDir);
  checkIdle(matched?.head ?? pending?.head_sha);

  let receipt = pending;
  if (gitDir) {
    const discarded = inspectWorktree(wtDir, gitDir, allowed, matched.head);
    receipt = {
      schema_version: 1, kind: "p02_cleanup_receipt", run_id: runId, repo: repoDir,
      worktree_removed: false, worktree_path: wtDir, target_id: targetId, head_sha: matched.head,
      branch_preserved: matched.branch, regenerable_dirs: discarded, dry_run: Boolean(dryRun),
      cleaned_at: new Date(now).toISOString(), model_calls: 0,
    };
    if (dryRun) return { ok: true, ...receipt };
    mkdirSync(path.dirname(out), { recursive: true });
    const dir = realpathSync.native(path.dirname(out));
    if (dir === wtDir || dir.startsWith(wtDir + path.sep)) throw new Error("Guarde o recibo fora da worktree.");
    if (!pending) writeFileSync(out, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });

    const current = lookup();
    if (JSON.stringify(inspectWorktree(wtDir, registeredGitDir(repoDir, wtDir), allowed, current?.head)) !== JSON.stringify(discarded) ||
        current?.head !== matched.head || current.branch !== matched.branch) {
      throw new Error("Worktree alterada durante a conferência. Repita a simulação.");
    }
    checkIdle(matched.head);
    if (process.platform === "win32") {
      for (const name of discarded) unlinkGeneratedLinks(path.join(wtDir, name));
    }
  } else if (!pending) {
    throw new Error("Worktree incompleta sem recibo pendente.");
  } else if (stat) {
    // Retomada limitada à mesma pasta vazia. Uma pasta sem .git ainda
    // presente impede o Git de remover seu registro prunable.
    rmdirSync(wtDir);
  }

  if (matched) {
    try { worktreeGit(repoDir, ["worktree", "remove", wtDir]); }
    catch (err) {
      lookup(); // A worktree pode ter sido trancada após a última conferência.
      throw err;
    }
  }
  if (lstatSync(wtDir, { throwIfNoEntry: false }) || lookup()) {
    throw new Error("Remoção incompleta. Confira o alvo e repita o p02 com o mesmo recibo.");
  }
  receipt.worktree_removed = true;
  writeFileSync(out, JSON.stringify(receipt, null, 2) + "\n", "utf8");
  return { ok: true, ...receipt };
}
