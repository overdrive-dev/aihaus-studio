/* Zero-LLM memory hygiene scanner:
 * enforces line budgets, source provenance (stale commit detection),
 * expiry dates, cross-layer duplicate detection (promoted up to Org/Core),
 * and inviolable Core lock / ID contradiction checks.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const INVIOLABLE_LOCKS = ["anti_chute", "mandatory_cleanup", "tribunal_sensitive", "critical_floor"];
const RELAX_VERBS_RE = /\b(desativar|ignorar|pular|relaxar|desabilitar|disable|skip|bypass|ignore|weaken)\b/i;
const SOURCE_RE = /source:\s*`?([^`\s@)]+)`?\s*@\s*`?([0-9a-f]{7,40})`?/i;
const EXPIRY_RE = /(?:expira|expires):\s*(\d{4}-\d{2}-\d{2})/i;
const ITEM_ID_RE = /^\s*[-*]\s+(`?)\[([a-z][a-z_-]*-\d+)\]\1(?![\[(])/i;

function listMdFiles(dir) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && ent.name.endsWith(".md"))
    .map((ent) => path.join(dir, ent.name))
    .sort();
}

function normalizeWords(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9à-ÿ\s]/gi, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function buildShingles(text, size = 12) {
  const words = normalizeWords(text);
  const out = new Set();
  for (let i = 0; i + size <= words.length; i += 1) {
    out.add(words.slice(i, i + size).join(" "));
  }
  return out;
}

function checkGitStale(repoDir, filePath, commit, run) {
  if (!existsSync(path.join(repoDir, filePath))) return "missing";
  const res = run("git", ["-C", repoDir, "diff", "--name-only", `${commit}..HEAD`, "--", filePath], {
    ...(process.platform === "win32" ? { cwd: path.dirname(process.execPath) } : {}),
    encoding: "utf8", windowsHide: true, timeout: 5000,
  });
  if (res.error) throw new Error("git_unavailable");
  if (res.status !== 0) return "unknown_commit";
  return res.stdout.trim().length > 0 ? "modified" : null;
}

export function scanMemory({
  repoDir,
  orgDir = null,
  coreDir = null,
  maxRoleLines = 150,
  maxProjectLines = 250,
  readText = readFileSync,
  run = spawnSync,
  now = new Date().toISOString(),
} = {}) {
  const repo = path.resolve(repoDir);
  const nowDate = new Date(now);
  if (Number.isNaN(nowDate.getTime())) throw new Error(`Timestamp inválido: "${now}".`);

  const roleFiles = listMdFiles(path.join(repo, ".aihaus/memory/roles"));
  const projectFiles = listMdFiles(path.join(repo, ".aihaus/memory/project"));
  const orgFiles = orgDir ? listMdFiles(path.resolve(orgDir)) : [];
  const coreFiles = coreDir
    ? [
        ...listMdFiles(path.join(path.resolve(coreDir), "governance")),
        ...listMdFiles(path.join(path.resolve(coreDir), "roles")),
      ]
    : [];

  // Index upper-layer shingles for cross-layer duplicate detection
  const orgShingles = new Set();
  for (const f of orgFiles) {
    for (const s of buildShingles(readFileSync(f, "utf8"))) orgShingles.add(s);
  }
  const coreShingles = new Set();
  for (const f of coreFiles) {
    for (const s of buildShingles(readFileSync(f, "utf8"))) coreShingles.add(s);
  }

  const findings = [];
  const idsSeen = new Map();
  let files_scanned = 0;

  const inspectFile = (absPath, layer, maxLines) => {
    const content = readText(absPath, "utf8");
    if (content === null) return;
    files_scanned++;
    const relPath = path.relative(repo, absPath).startsWith("..") ? absPath : path.relative(repo, absPath).replace(/\\/g, "/");
    const lines = content.replace(/\r?\n$/, "").split(/\r?\n/);

    if (lines.length > maxLines) {
      findings.push({
        code: "line_budget_exceeded",
        severity: "prune",
        layer,
        file: relPath,
        lines: lines.length,
        max_lines: maxLines,
      });
    }

    lines.forEach((line, idx) => {
      const lineNo = idx + 1;

      // 1. Stale source provenance
      const srcMatch = SOURCE_RE.exec(line);
      if (srcMatch && existsSync(path.join(repo, ".git"))) {
        const [, sourcePath, commit] = srcMatch;
        const staleReason = checkGitStale(repo, sourcePath, commit, run);
        if (staleReason) {
          findings.push({
            code: "stale_source",
            severity: "prune",
            layer,
            file: relPath,
            line: lineNo,
            source: sourcePath,
            commit,
            reason: staleReason,
          });
        }
      }

      // 2. Expired temporary exception
      const expMatch = EXPIRY_RE.exec(line);
      if (expMatch) {
        const expMs = new Date(`${expMatch[1]}T23:59:59.999Z`).getTime();
        if (expMs < nowDate.getTime()) {
          findings.push({
            code: "expired_exception",
            severity: "prune",
            layer,
            file: relPath,
            line: lineNo,
            expired_at: expMatch[1],
          });
        }
      }

      // 3. Duplicate ID with conflicting content
      const idMatch = ITEM_ID_RE.exec(line);
      if (idMatch) {
        const itemId = idMatch[2];
        const norm = normalizeWords(line).join(" ");
        if (idsSeen.has(itemId) && idsSeen.get(itemId).norm !== norm) {
          findings.push({
            code: "override_conflict",
            severity: "conflict",
            layer,
            file: relPath,
            line: lineNo,
            item_id: itemId,
            conflicts_with: idsSeen.get(itemId).location,
            reason: "duplicate_id_different_text",
          });
        } else if (!idsSeen.has(itemId)) {
          idsSeen.set(itemId, { norm, location: `${relPath}:${lineNo}` });
        }
      }

      // 4. Attempting to relax inviolable Core lock
      if (layer !== "core") {
        const lower = line.toLowerCase();
        const lockHit = INVIOLABLE_LOCKS.find((lk) => lower.includes(lk) || lower.includes(lk.replace(/_/g, "-")));
        if (lockHit && RELAX_VERBS_RE.test(line)) {
          findings.push({
            code: "override_conflict",
            severity: "conflict",
            layer,
            file: relPath,
            line: lineNo,
            lock: lockHit,
            reason: "cannot_weaken_core_lock",
          });
        }
      }

      // 5. Cross-layer duplicate (already promoted to Org or Core)
      if ((layer === "role" || layer === "project") && /^\s*[-*]/.test(line)) {
        const sh = buildShingles(line);
        let hitLayer = null;
        for (const s of sh) {
          if (coreShingles.has(s)) {
            hitLayer = "core";
            break;
          }
          if (orgShingles.has(s)) {
            hitLayer = "org";
            break;
          }
        }
        if (hitLayer) {
          findings.push({
            code: "cross_layer_duplicate",
            severity: "prune",
            layer,
            file: relPath,
            line: lineNo,
            promoted_to: hitLayer,
          });
        }
      }
    });
  };

  for (const f of roleFiles) inspectFile(f, "role", maxRoleLines);
  for (const f of projectFiles) inspectFile(f, "project", maxProjectLines);
  for (const f of orgFiles) inspectFile(f, "org", maxProjectLines);

  const conflicts = findings.filter((f) => f.severity === "conflict");
  const pruneItems = findings.filter((f) => f.severity === "prune");
  const status = conflicts.length > 0 ? "conflict_needs_you" : pruneItems.length > 0 ? "needs_prune" : "healthy";

  return {
    ok: status === "healthy",
    status,
    checked_at: nowDate.toISOString(),
    files_scanned,
    summary: {
      total_findings: findings.length,
      conflicts: conflicts.length,
      prune_items: pruneItems.length,
      stale_sources: findings.filter((f) => f.code === "stale_source").length,
      expired_exceptions: findings.filter((f) => f.code === "expired_exception").length,
      line_budget_exceeded: findings.filter((f) => f.code === "line_budget_exceeded").length,
      cross_layer_duplicates: findings.filter((f) => f.code === "cross_layer_duplicate").length,
    },
    findings,
    model_calls: 0,
  };
}
