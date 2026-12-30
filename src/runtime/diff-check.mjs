/* Zero-LLM deterministic diff classifier:
 * decides Quick Path (Via Rápida) vs Single Reviewer (1 Revisor) vs Tribunal 3/3.
 * Auto-upgrades review level if actual changed files/lines exceed intake estimate.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const LEVEL_RANK = {
  quick_path: 0,
  single_reviewer: 1,
  tribunal_3_3: 2,
};

const STRUCTURAL_PATTERNS = [
  /^dockerfile/i,
  /^docker-compose/i,
  /^\.github\/workflows\//i,
  /\.tf$/i,
  /\.tfvars$/i,
  /openapi\.(json|ya?ml)$/i,
  /schema\.prisma$/i,
  /\/migrations?\//i,
  /^migrations?\//i,
  /\/alembic\/versions\//i,
  /\/db\/migrate\//i,
];

const TRIVIAL_EXT_RE = /\.(md|txt|css|scss)$/i;

function normPath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function globMatch(filePath, pattern) {
  const f = normPath(filePath).toLowerCase();
  const pat = normPath(pattern).toLowerCase();
  if (!pat) return false;
  if (pat.startsWith("substring:")) {
    const fragment = pat.slice("substring:".length);
    return fragment !== "" && f.includes(fragment);
  }
  if (pat.includes("*") || pat.includes("?")) {
    const glob = pat.endsWith("/") ? pat + "*" : pat;
    const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*\/|\*+|\?/g, (token) => token === "**/" ? "(?:.*/)?" : token === "?" ? "." : ".*");
    return new RegExp(`^${escaped}$`, "s").test(f);
  }
  if (pat.endsWith("/")) {
    return f.startsWith(pat) || f.includes(`/${pat}`);
  }
  const base = path.posix.basename(f);
  return f === pat || base === pat || f.startsWith(`${pat}/`) || f.includes(`/${pat}/`);
}

function isTrivialFile(filePath, binary = false) {
  if (binary) return false;
  const f = normPath(filePath).toLowerCase();
  if (TRIVIAL_EXT_RE.test(f)) return true;
  if (/^locales\/[^/]+\.json$/i.test(f) || /\/locales\/[^/]+\.json$/i.test(f)) return true;
  return false;
}

function isStructuralFile(filePath) {
  const f = normPath(filePath);
  return STRUCTURAL_PATTERNS.some((re) => re.test(f));
}

function runGit(repoDir, args) {
  const res = spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (res.error || res.status !== 0) {
    const detail = res.error?.message || res.stderr?.trim().slice(0, 512) || `status ${res.status}`;
    throw new Error(`git ${args.join(" ")} falhou em ${repoDir}: ${detail}`);
  }
  return res.stdout;
}

export function inspectGitDiff(repoDir, { baseRef = "HEAD~1", headRef = "HEAD", includeWorkingTree = false } = {}) {
  const repo = path.resolve(repoDir);
  const filesMap = new Map();

  const refs = includeWorkingTree ? [baseRef] : [baseRef, headRef];
  const records = runGit(repo, ["diff", "--numstat", "-z", "-M", ...refs, "--"]).split("\0");
  for (let i = 0; i < records.length - 1; i++) {
    const [insRaw, delRaw, ...rest] = records[i].split("\t");
    // With -z a rename has an empty name followed by two NUL-delimited paths.
    const name = rest.join("\t");
    const previous = name ? null : normPath(records[++i]);
    const file = normPath(name || records[++i]);
    const binary = insRaw === "-" || delRaw === "-";
    const insertions = binary ? 0 : Number(insRaw) || 0;
    const deletions = binary ? 0 : Number(delRaw) || 0;
    filesMap.set(file, { path: file, insertions, deletions, lines: insertions + deletions, binary });
    if (previous) filesMap.get(file).previous_path = previous;
  }

  if (includeWorkingTree) {
    const untracked = runGit(repo, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", ":/"]);
    for (const name of untracked.split("\0")) {
      if (!name) continue;
      const file = normPath(name);
      if (!filesMap.has(file)) {
        filesMap.set(file, { path: file, insertions: 0, deletions: 0, lines: 0, binary: false, untracked: true });
      }
    }
  }

  const files = [...filesMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  const totalLines = files.reduce((acc, f) => acc + f.lines, 0);
  return { files, totalLines, fileCount: files.length };
}

export function evaluateReviewLevel({
  files = [],
  totalLines = null,
  sensitivePaths = [],
  initialLevel = null,
  isComplexBundle = false,
  ownerRequestedTribunal = false,
  checksGreen = true,
  maxQuickLines = 30,
  maxSingleFiles = 10,
  maxSingleLines = 300,
} = {}) {
  const normalizedFiles = files.map((f) => (typeof f === "string" ? { path: normPath(f), lines: 0, binary: false } : { ...f, path: normPath(f.path) }));
  const lineTotal = totalLines === null
    ? normalizedFiles.reduce((acc, f) => acc + (Number(f.lines) || 0), 0)
    : Number(totalLines);

  const triggers = [];
  const paths = normalizedFiles.flatMap((f) => f.previous_path ? [normPath(f.previous_path), f.path] : [f.path]);
  const sensitiveHits = paths.filter((file) => sensitivePaths.some((pat) => globMatch(file, pat)));
  const structuralHits = paths.filter(isStructuralFile);

  if (sensitiveHits.length) {
    triggers.push({ code: "sensitive_paths", files: sensitiveHits });
  }
  if (structuralHits.length) {
    triggers.push({ code: "structural_api_or_infra", files: structuralHits });
  }
  if (normalizedFiles.length > maxSingleFiles || lineTotal > maxSingleLines) {
    triggers.push({ code: "large_change", file_count: normalizedFiles.length, total_lines: lineTotal });
  }
  if (isComplexBundle) {
    triggers.push({ code: "complex_bundle" });
  }
  if (ownerRequestedTribunal) {
    triggers.push({ code: "explicit_owner_request" });
  }

  let level;
  let reasons = [];

  if (triggers.length > 0) {
    level = "tribunal_3_3";
    reasons = triggers.map((t) => t.code);
  } else {
    const allTrivial = normalizedFiles.length > 0 && normalizedFiles.every((f) =>
      isTrivialFile(f.path, f.binary) && (!f.previous_path || isTrivialFile(f.previous_path)));
    if (allTrivial && lineTotal <= maxQuickLines && checksGreen === true) {
      level = "quick_path";
      reasons = ["trivial_files_only", "within_quick_line_limit", "checks_green"];
    } else {
      level = "single_reviewer";
      if (!allTrivial) reasons.push("non_trivial_logic");
      if (lineTotal > maxQuickLines) reasons.push("exceeds_quick_line_limit");
      if (checksGreen !== true) reasons.push("checks_not_green");
      if (normalizedFiles.length === 0) reasons.push("empty_diff_requires_review");
    }
  }

  const normalizedInitial = initialLevel && Object.hasOwn(LEVEL_RANK, initialLevel) ? initialLevel : null;
  const effectiveLevel = normalizedInitial && LEVEL_RANK[normalizedInitial] > LEVEL_RANK[level]
    ? normalizedInitial
    : level;
  const autoUpgraded = normalizedInitial !== null && LEVEL_RANK[level] > LEVEL_RANK[normalizedInitial];

  return {
    ok: true,
    level: effectiveLevel,
    computed_level: level,
    initial_level: normalizedInitial,
    auto_upgraded: autoUpgraded,
    reviewers_required: effectiveLevel === "tribunal_3_3" ? 3 : effectiveLevel === "single_reviewer" ? 1 : 0,
    file_count: normalizedFiles.length,
    total_lines: lineTotal,
    checks_green: checksGreen === true,
    triggers,
    reasons,
    model_calls: 0,
  };
}

export function runDiffCheck({
  repo = null,
  baseRef = "HEAD~1",
  headRef = "HEAD",
  includeWorkingTree = false,
  snapshot = null,
  sensitivePaths = [],
  configPaths = [],
  initialLevel = null,
  isComplexBundle = false,
  ownerRequestedTribunal = false,
  checksGreen = true,
  maxQuickLines = 30,
  maxSingleFiles = 10,
  maxSingleLines = 300,
} = {}) {
  const patterns = snapshot?.sensitive_paths ?? sensitivePaths;
  if (!Array.isArray(patterns)) throw new Error("sensitive_paths deve ser uma lista.");
  const diff = snapshot
    ? {
        files: snapshot.files ?? [],
        totalLines: snapshot.total_lines ?? snapshot.totalLines ?? null,
      }
    : inspectGitDiff(repo, { baseRef, headRef, includeWorkingTree });

  return {
    ...evaluateReviewLevel({
      files: diff.files,
      totalLines: diff.totalLines,
      sensitivePaths: [...patterns, ...configPaths],
      initialLevel: snapshot?.initial_level ?? initialLevel,
      isComplexBundle: snapshot?.is_complex_bundle ?? isComplexBundle,
      ownerRequestedTribunal: snapshot?.owner_requested_tribunal ?? ownerRequestedTribunal,
      checksGreen: snapshot?.checks_green ?? checksGreen,
      maxQuickLines,
      maxSingleFiles,
      maxSingleLines,
    }),
    files: snapshot ? diff.files : diff.files.map(({ previous_path, ...file }) => file),
  };
}
