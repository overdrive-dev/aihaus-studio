/* Zero-LLM deterministic operational gates:
 * - verifyGate (Quick Path / 1 Reviewer / Tribunal 3/3 + Cycle 3+ PO Waiver)
 * - planBundle (topological batching, migration/isolated separation, cycles)
 * - verifyBundle (strict Git commit + final tree check against approved manifest)
 * - testQueue (atomic lock FIFO per lane, prod>staging>dev-int/card-dev, 3:1 quota)
 * - cleanupWorktreeP02 (safe disposable worktree removal preserving branch + receipt)
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const SHA40_RE = /^[0-9a-f]{40}$/i;
const PRIORITIES = ["prod", "staging", "dev-int", "card-dev"];
const DEFAULT_MIGRATION_RE = /(?:^|\/)(?:migrations|alembic\/versions|db\/migrate)\//i;

function git(repo, args, opts = {}) {
  const res = spawnSync("git", ["-C", repo, ...args], {
    encoding: opts.binary ? null : "utf8",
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

  if (reviewLevel === "quick_path") {
    if (diffReport && (diffReport.level !== "quick_path" || diffReport.checks_green !== true)) {
      violations.push({ code: "quick_path_not_eligible", diff_level: diffReport.level });
    }
    return {
      ok: violations.length === 0,
      status: violations.length === 0 ? "pass" : "fail",
      review_level: reviewLevel,
      expected_sha: expectedSha,
      violations,
      notes: [],
      model_calls: 0,
    };
  }

  const requiredRoles = reviewLevel === "single_reviewer" ? ["reviewer"] : ["reviewer", "qa", "cybersec"];
  const seenActors = new Set();
  if (devActor) seenActors.add(String(devActor).toLowerCase());

  const byRole = new Map();
  for (const v of verdicts) {
    if (v.sha && expectedSha && v.sha.toLowerCase() !== expectedSha.toLowerCase()) {
      violations.push({ code: "verdict_sha_mismatch", role: v.role, sha: v.sha });
      continue;
    }
    if (!v.actor || seenActors.has(String(v.actor).toLowerCase())) {
      violations.push({ code: "review_not_independent", role: v.role, actor: v.actor });
      continue;
    }
    seenActors.add(String(v.actor).toLowerCase());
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

function withFileLock(lockPath, fn) {
  let fd;
  for (let i = 0; i < 5; i += 1) {
    try {
      fd = openSync(lockPath, "wx");
      break;
    } catch {
      if (i === 4) throw new Error(`Lock ocupado: ${lockPath}`);
    }
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    try { unlinkSync(lockPath); } catch {}
  }
}

export function testQueue({ stateFile, operation, input = {}, now = new Date().toISOString() } = {}) {
  const abs = path.resolve(stateFile);
  mkdirSync(path.dirname(abs), { recursive: true });
  const lockPath = `${abs}.lock`;
  const nowMs = Date.parse(now);
  const nowIso = new Date(nowMs).toISOString();

  return withFileLock(lockPath, () => {
    const state = existsSync(abs)
      ? JSON.parse(readFileSync(abs, "utf8"))
      : { schema_version: 1, seq: 0, lanes: {}, jobs: [] };
    const lane = String(input.lane || "default").toLowerCase();
    const laneCfg = state.lanes[lane] ?? {
      lane_config: { quota_dev_int_limit: 3, quota_min_wait_s: 30 * 60, escalate_wait_s: 90 * 60 },
      dev_int_streak: 0,
    };
    const save = (res) => {
      state.lanes[lane] = laneCfg;
      writeFileSync(abs, JSON.stringify(state, null, 2) + "\n", "utf8");
      return { ok: true, lane, dev_int_streak: laneCfg.dev_int_streak, ...res, model_calls: 0 };
    };

    if (operation === "configure-lane") {
      laneCfg.lane_config = { ...laneCfg.lane_config, ...(input.lane_config ?? {}) };
      return save({ lane_config: laneCfg.lane_config });
    }
    if (operation === "enqueue") {
      if (!PRIORITIES.includes(input.priority)) throw new Error(`Prioridade inválida: ${input.priority}`);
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
      state.jobs.push(job);
      return save({ job, cancelled });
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
      if (operation === "claim" && picked) {
        picked.status = "running";
        if (picked.priority === "dev-int") laneCfg.dev_int_streak += 1;
        else if (picked.priority === "card-dev") laneCfg.dev_int_streak = 0;
        return save({ job: picked });
      }
      return { ok: true, lane, dev_int_streak: laneCfg.dev_int_streak, next: picked, queued_count: queued.length, model_calls: 0 };
    }
    if (operation === "complete") {
      const j = state.jobs.find((x) => x.lane === lane && x.seq === Number(input.seq));
      if (!j) throw new Error(`Job não encontrado: seq=${input.seq}`);
      j.status = input.status || "completed";
      return save({ job: j });
    }
    if (operation === "cancel") {
      const j = state.jobs.find((x) => x.lane === lane && x.seq === Number(input.seq));
      if (!j) throw new Error(`Job não encontrado: seq=${input.seq}`);
      j.status = "cancelled";
      return save({ job: j });
    }
    throw new Error(`Operação inválida na fila de testes: ${operation}`);
  });
}

export function listLinkedWorktrees(repo) {
  const output = git(repo, ["worktree", "list", "--porcelain", "-z"]).stdout;
  if (!output.startsWith("worktree ")) throw new Error("Inventário Git indisponível.");
  // O primeiro registro é a raiz principal, inclusive quando Git roda numa auxiliar.
  return output.split("\0\0").slice(1).filter(Boolean).map((block) => {
    const [root, ...fields] = block.split("\0");
    return {
      path: path.resolve(root.slice("worktree ".length)),
      branch: fields.find((f) => f.startsWith("branch "))?.slice(7) ?? null,
      head: fields.find((f) => f.startsWith("HEAD "))?.slice(5),
    };
  });
}

export function cleanupWorktreeP02({
  repo,
  worktreePath,
  runId,
  snapshot = null,
  receiptOut = null,
  dryRun = true,
  now = new Date().toISOString(),
} = {}) {
  const repoDir = realpathSync(repo);
  const wtDir = realpathSync(worktreePath);
  if (repoDir === wtDir) {
    throw new Error("Recusado: worktreePath não pode ser o repositório principal.");
  }

  const matched = listLinkedWorktrees(repoDir).find((wt) => wt.path === wtDir);
  if (!matched) {
    throw new Error(`Worktree não registrada em ${repoDir}: ${wtDir}`);
  }

  if (git(wtDir, ["status", "--porcelain", "--untracked-files=normal", "--ignored", "--ignore-submodules=none"]).stdout) {
    throw new Error("Recusado: alterações locais ou arquivos pendentes na worktree.");
  }
  if (git(wtDir, ["rev-list", "-1", "HEAD", "--not", "--remotes"]).stdout) {
    throw new Error("Recusado: commits não publicados ou sem confirmação em referência remota.");
  }
  if (!dryRun || snapshot) {
    const records = snapshot?.hygiene_watch?.worktrees?.filter((wt) =>
      wt.path && existsSync(wt.path) && realpathSync(wt.path) === wtDir) ?? [];
    const [wt] = records;
    if (records.length !== 1 || !path.isAbsolute(wt.path) || !runId || wt.run_id !== runId || !matched.head || wt.head_sha !== matched.head ||
        wt.idle !== true || wt.has_active_worker !== false) {
      throw new Error("Recusado: --input deve confirmar worktree idle, sem worker ativo, no mesmo run e SHA.");
    }
  }

  const receipt = {
    schema_version: 1,
    kind: "p02_cleanup_receipt",
    run_id: runId,
    repo: repoDir,
    worktree_removed: !dryRun,
    worktree_path: matched.path,
    head_sha: matched.head,
    branch_preserved: matched.branch,
    dry_run: Boolean(dryRun),
    cleaned_at: new Date(now).toISOString(),
    model_calls: 0,
  };
  if (!dryRun && !receiptOut) throw new Error("Recusado: --execute exige --receipt-out.");
  if (receiptOut) {
    const outAbs = path.resolve(receiptOut);
    mkdirSync(path.dirname(outAbs), { recursive: true });
    const dir = realpathSync(path.dirname(outAbs));
    if (dir === wtDir || dir.startsWith(wtDir + path.sep)) throw new Error("Guarde o recibo fora da worktree.");
    // Confirme espaço para o recibo antes de remover, inclusive durante um hold de disco.
    const pending = { ...receipt, worktree_removed: false };
    writeFileSync(outAbs, JSON.stringify(pending, null, 2) + "\n", { flag: "wx" });
    if (!dryRun) {
      git(repoDir, ["worktree", "remove", wtDir]);
      writeFileSync(outAbs, JSON.stringify(receipt, null, 2) + "\n", "utf8");
    }
  }
  return { ok: true, ...receipt };
}
