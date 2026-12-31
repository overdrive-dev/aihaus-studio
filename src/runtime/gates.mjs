/* Zero-LLM deterministic operational gates:
 * - verifyGate (1 reviewer for quick/common changes, Tribunal 3/3 + Cycle 3+ PO Waiver)
 * - planBundle (topological batching, migration/isolated separation, cycles)
 * - verifyBundle (strict Git commit + final tree check against approved manifest)
 * - testQueue (atomic lock FIFO per lane, prod>staging>dev-int/card-dev, 3:1 quota)
 * - cleanupWorktreeP02 (safe disposable worktree removal preserving branch + receipt)
 */
import { spawnSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { localOwner, pidAlive, readJson, withFileLock, writeJsonAtomic } from "./state-file.mjs";

const SHA40_RE = /^[0-9a-f]{40}$/i;
const PRIORITIES = ["prod", "staging", "dev-int", "card-dev"];
const DEFAULT_MIGRATION_RE = /(?:^|\/)(?:migrations|alembic\/versions|db\/migrate)\//i;

function git(repo, args, opts = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const res = spawnSync("git", ["-C", repo, ...args], {
    encoding: opts.binary ? null : "utf8", env, input: opts.input, maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0 && opts.check !== false) {
    throw new Error(`git ${args.join(" ")} falhou: ${String(res.stderr || res.stdout || "").trim()}`);
  }
  return res;
}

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
  if (!expectedSha || !SHA40_RE.test(expectedSha)) {
    violations.push({ code: "invalid_expected_sha" });
  }
  if (repo) {
    const head = git(path.resolve(repo), ["rev-parse", "HEAD"]).stdout.trim();
    if (expectedSha && head.toLowerCase() !== expectedSha.toLowerCase()) {
      violations.push({ code: "head_mismatch", head, expected: expectedSha });
    }
    const dirty = git(path.resolve(repo), ["status", "--porcelain"]).stdout.trim();
    if (dirty.length > 0) {
      violations.push({ code: "dirty_worktree" });
    }
  }

  const quick = reviewLevel === "quick_path";
  if (quick) {
    if (diffReport?.level !== "quick_path" || diffReport.checks_green !== true) {
      violations.push({ code: "quick_path_not_eligible", diff_level: diffReport?.level });
    }
    if (typeof devActor !== "string" || !devActor.trim()) violations.push({ code: "missing_dev_actor" });
  }

  const requiredRoles = quick || reviewLevel === "single_reviewer" ? ["reviewer"] : ["reviewer", "qa", "cybersec"];
  const seenActors = new Set();
  if (devActor) seenActors.add(String(devActor).trim().toLowerCase());

  const byRole = new Map();
  for (const v of verdicts) {
    if (quick && (!["pass", "pass_with_notes", "fail"].includes(v?.verdict) || byRole.has(v.role))) {
      violations.push({ code: "invalid_verdict", role: v?.role });
      continue;
    }
    const verdictSha = typeof v.sha === "string" ? v.sha.toLowerCase() : null;
    if ((quick || v.sha) && verdictSha !== expectedSha?.toLowerCase()) {
      violations.push({ code: "verdict_sha_mismatch", role: v.role, sha: v.sha });
      continue;
    }
    const actor = String(v.actor || "").trim().toLowerCase();
    if (!actor || seenActors.has(actor) || (quick && typeof v.actor !== "string")) {
      violations.push({ code: "review_not_independent", role: v.role, actor: v.actor });
      continue;
    }
    seenActors.add(actor);
    byRole.set(v.role, v);
  }

  for (const role of requiredRoles) {
    if (!byRole.has(role)) violations.push({ code: "missing_verdict", role });
  }

  const blocking = [];
  const notes = [];
  for (const v of byRole.values()) {
    for (const f of v.findings ?? []) {
      const sev = String(f.severity || "").toUpperCase();
      if (sev === "P0" || sev === "P1") {
        blocking.push({ role: v.role, severity: sev, id: f.id ?? null, summary: f.summary ?? "", owner_reserved: Boolean(f.owner_reserved) });
      } else {
        notes.push({ role: v.role, severity: sev || "P2", id: f.id ?? null, summary: f.summary ?? "" });
      }
    }
    if (v.verdict === "fail" && !(v.findings ?? []).some((f) => ["P0", "P1"].includes(String(f.severity || "").toUpperCase()))) {
      blocking.push({ role: v.role, severity: "P1", id: null, summary: "fail_without_finding", owner_reserved: false });
    }
  }

  let waiverApplied = false;
  if (blocking.length > 0) {
    const canWaive = cycle >= 3
      && waiver
      && waiver.approved_by === "po"
      && waiver.sha && expectedSha && waiver.sha.toLowerCase() === expectedSha.toLowerCase()
      && blocking.every((b) => b.severity !== "P0" && !b.owner_reserved);
    if (canWaive) {
      waiverApplied = true;
    } else {
      violations.push({ code: "blocking_findings", count: blocking.length, blocking });
    }
  }

  const status = violations.length > 0 ? "fail" : (notes.length > 0 || waiverApplied) ? "pass_with_notes" : "pass";
  return {
    ok: violations.length === 0,
    status,
    review_level: reviewLevel,
    expected_sha: expectedSha,
    waiver_applied: waiverApplied,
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

export function withQueueState({ stateFile, now = Date.now, isAlive = pidAlive, operation }, fn) {
  const abs = path.resolve(stateFile);
  mkdirSync(path.dirname(abs), { recursive: true });
  return withFileLock(abs + ".lock", () => {
    const nowMs = typeof now === "function" ? now() : Date.parse(now);
    const state = readJson(abs, { schema_version: 1, seq: 0, lanes: {}, jobs: [] });
    let dirty = operation !== "status";
    for (const job of state.jobs) {
      if (job.reserve && Date.parse(job.admitted_at) > nowMs) {
        delete job.reserve;
        dirty = true;
      }
      const owner = job.owner;
      if (!owner || !["running", "queued"].includes(job.status)) continue;
      if (Date.parse(job.heartbeat_at) > nowMs) {
        job.heartbeat_at = new Date(nowMs).toISOString();
        dirty = true;
      }
      const local = owner.host === localOwner.host && owner.platform === localOwner.platform;
      // No Windows o cmd.exe pode morrer com o invólucro e deixar o comando em execução.
      if (nowMs - Date.parse(job.heartbeat_at) > 600_000 ||
          (local && !isAlive(owner.pid) && !(owner.child_pid && (owner.platform === "win32" || isAlive(owner.child_pid))))) {
        job.status = "cancelled";
        job.cancelled_reason = "owner_dead";
        delete job.reserve;
        dirty = true;
      }
    }
    if (state.workers) {
      const active = state.workers.filter((w) => Date.parse(w.expires_at) > nowMs &&
        (w.admitted_at ? Date.parse(w.admitted_at) <= nowMs : Date.parse(w.expires_at) <= nowMs + 90_000));
      dirty ||= active.length !== state.workers.length;
      state.workers = active;
    }
    const result = fn(state, nowMs);
    if (dirty) writeJsonAtomic(abs, state);
    return result;
  });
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
      if (!PRIORITIES.includes(input.priority)) throw new Error(`Prioridade inválida: ${input.priority}`);
      if (lane === "heavy" && input.slot && state.jobs.some((j) =>
        j.lane === lane && j.status === "running" && String(j.seq) === input.slot)) {
        return save({ nested: true });
      }
      const sha = String(input.sha || "").toLowerCase();
      const cwd = path.resolve(input.cwd || ".");
      const cancelled = [];
      for (const j of state.jobs) {
        if (j.lane === lane && j.status === "queued" && j.sha !== sha && ((input.run_id && j.run_id === input.run_id) || j.cwd === cwd)) {
          j.status = "cancelled";
          j.cancelled_reason = "superseded_sha";
          cancelled.push(j.seq);
        }
      }
      const job = { seq: ++state.seq, lane, run_id: input.run_id ?? null, cwd, sha, priority: input.priority, status: "queued", created_at: nowIso };
      if (input.owner) Object.assign(job, { owner: input.owner, heartbeat_at: nowIso });
      state.jobs.push(job);
      return save({ job, cancelled });
    }
    const job = state.jobs.find((j) => j.lane === lane && j.seq === Number(input.seq));
    if (operation === "heartbeat") {
      if (!job?.owner) throw new Error("Job sem dono.");
      job.heartbeat_at = nowIso;
      if (input.child_pid) job.owner.child_pid = input.child_pid;
      return save({ job });
    }
    if (operation === "claim" || operation === "status") {
      const queued = state.jobs.filter((j) => j.lane === lane && j.status === "queued")
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.seq - b.seq);
      const urgent = queued.find((j) => j.priority === "prod") ?? queued.find((j) => j.priority === "staging");
      let picked = urgent ?? null;
      if (!picked && queued.length) {
        const waitS = (j) => (nowMs - Date.parse(j.created_at)) / 1000;
        const cfg = laneCfg.lane_config;
        const escalatedCard = queued.find((j) => j.priority === "card-dev" && waitS(j) >= cfg.escalate_wait_s);
        const quotaCard = queued.find((j) => j.priority === "card-dev" && laneCfg.dev_int_streak >= cfg.quota_dev_int_limit && waitS(j) >= cfg.quota_min_wait_s);
        picked = quotaCard ?? escalatedCard ?? queued.find((j) => j.priority === "dev-int") ?? queued[0];
      }
      if (operation === "claim" && admit) {
        if (!job || job.status !== "queued" || picked !== job) {
          return save({ job: null, reason: job?.cancelled_reason ?? "not_next" });
        }
        const result = admit(state, nowMs);
        if (!result.ok) return save({ ...result, job: null });
        Object.assign(picked, { admitted_at: nowIso, reserve: result.reserve, capacity: result.capacity });
      }
      if (operation === "claim" && picked) {
        picked.status = "running";
        if (picked.priority === "dev-int") laneCfg.dev_int_streak += 1;
        else if (picked.priority === "card-dev") laneCfg.dev_int_streak = 0;
        return save({ job: picked });
      }
      return { ok: true, lane, dev_int_streak: laneCfg.dev_int_streak, next: picked, queued_count: queued.length, model_calls: 0 };
    }
    if (operation === "complete" || operation === "cancel") {
      if (!job) throw new Error(`Job não encontrado: seq=${input.seq}`);
      job.status = operation === "cancel" ? "cancelled" : input.status || "completed";
      delete job.reserve;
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

function inventory(repo, includePrunable = false) {
  const output = git(repo, ["worktree", "list", "--porcelain", "-z"]).stdout;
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
    });
  }
  return linked;
}

export function listLinkedWorktrees(repo) {
  return inventory(repo);
}

const REGENERABLE_DIRS = ["node_modules", "__pycache__", ".next", "vendor", "dist"];

function inspectWorktree(dir, allowed) {
  const gitDir = git(dir, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
  if (["MERGE_HEAD", "rebase-apply", "rebase-merge"].some((file) => existsSync(path.join(gitDir, file)))) {
    throw new Error("Recusado: merge ou rebase em andamento.");
  }
  const blocked = [];
  const discarded = [];
  const files = git(dir, ["ls-files", "-v", "-z"]).stdout.split("\0");
  for (const entry of files) {
    if (/^[a-zS] /.test(entry) && lstatSync(path.join(dir, entry.slice(2)), { throwIfNoEntry: false })) {
      blocked.push(entry.slice(2));
    }
  }
  const status = git(dir, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all",
    "--ignored=matching", "--ignore-submodules=none"]).stdout;
  for (const entry of status.split("\0").filter(Boolean)) {
    const name = entry.slice(3);
    if (entry.startsWith("!! ") && name.endsWith("/") && allowed.includes(path.posix.basename(name)) &&
        lstatSync(path.join(dir, name.slice(0, -1))).isDirectory()) {
      discarded.push(name);
    } else {
      blocked.push(name);
    }
  }
  if (blocked.length) throw new Error(`Recusado: alterações locais ou ignorados protegidos: ${blocked.join(", ")}`);

  // O reflog de HEAD é próprio da worktree e desaparece com ela.
  const history = git(dir, ["reflog", "show", "--format=%H", "HEAD"]).stdout;
  if (git(dir, ["rev-list", "-1", "HEAD", "--not", "--branches", "--remotes", "--stdin"], { input: history }).stdout) {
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

export function cleanupWorktreeP02({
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
  const lookup = () => inventory(repoDir, true).find((wt) => sameTarget(wt.path));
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
  if (!matched && !pending) throw new Error(`Worktree não registrada em ${repoDir}: ${wtDir}`);
  checkIdle(matched?.head ?? pending?.head_sha);

  let receipt = pending;
  if (matched && stat && existsSync(path.join(wtDir, ".git"))) {
    const discarded = inspectWorktree(wtDir, allowed);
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
    if (JSON.stringify(inspectWorktree(wtDir, allowed)) !== JSON.stringify(discarded) ||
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

  if (matched) git(repoDir, ["worktree", "remove", wtDir]);
  if (lstatSync(wtDir, { throwIfNoEntry: false }) || lookup()) {
    throw new Error("Remoção incompleta. Confira o alvo e repita o p02 com o mesmo recibo.");
  }
  receipt.worktree_removed = true;
  writeFileSync(out, JSON.stringify(receipt, null, 2) + "\n", "utf8");
  return { ok: true, ...receipt };
}
