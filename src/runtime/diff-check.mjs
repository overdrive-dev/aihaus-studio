/* Zero-LLM deterministic diff classifier:
 * Quick Path and common changes require 1 reviewer. Tribunal requires 3.
 * Auto-upgrades review level if actual changed files/lines exceed intake estimate.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { brief } from "./nested-repositories.mjs";

export const LEVEL_RANK = Object.freeze({
  quick_path: 0,
  single_reviewer: 1,
  tribunal_3_3: 2,
});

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

function runGit(repoDir, args, { input, baseRef } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_NO_REPLACE_OBJECTS = "1";
  const res = spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, env, input });
  if (res.error || res.status !== 0) {
    const detail = res.error?.message || res.stderr?.trim() || `status ${res.status}`;
    throw new Error(`git ${brief(args.join(" "))} falhou em ${brief(repoDir)}: ${brief(detail)}`);
  }
  if (baseRef && res.stderr?.trim()) {
    throw new Error("Base ambígua ou com aviso do Git: " + brief(baseRef) + ". Use o nome completo da referência ou o SHA.");
  }
  return res.stdout;
}

function hasLocalChanges(repo) {
  return !!runGit(repo, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]);
}

export function inspectGitDiff(repoDir, { baseRef = "HEAD~1", headRef = "HEAD", includeWorkingTree = false, checksGreen = false } = {}) {
  const repo = path.resolve(repoDir);
  const filesMap = new Map();

  const resolve = (ref, base = false) => runGit(repo, ["-c", "core.warnAmbiguousRefs=true", "rev-parse", "--verify",
    "--end-of-options", `${ref}^{commit}`], { baseRef: base ? ref : undefined }).trim();
  const emptyTree = () => runGit(repo, ["hash-object", "-t", "tree", "--stdin"]).trim();
  const baseSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseRef) && baseRef.toLowerCase() === emptyTree()
    ? baseRef.toLowerCase() : resolve(baseRef, true);
  const dirty = includeWorkingTree && hasLocalChanges(repo);
  const headSha = dirty ? null : resolve(includeWorkingTree && !checksGreen ? "HEAD" : headRef);
  if (checksGreen && headRef !== "HEAD" && headSha !== resolve("HEAD")) {
    throw new Error("Com --checks-green, --head deve identificar o HEAD atual.");
  }
  const refs = dirty ? [baseSha] : [baseSha, headSha];
  const args = ["--numstat", "-z", "-M", "--ignore-submodules=none", ...refs, "--"];
  let stats = runGit(repo, ["diff", ...args]);
  let attributes = [];
  if (/(?:^|\0)-\t-\t/.test(stats)) {
    // Ao retirar os atributos, preserve a equivalência LF/CRLF da prévia.
    attributes = ["--attr-source=" + emptyTree()];
    try { stats = runGit(repo, [...attributes, "diff", ...(dirty ? ["--ignore-cr-at-eol"] : []), ...args]); }
    catch { attributes = []; } // Git sem --attr-source. Confira os atributos ainda em vigor.
  }
  const records = stats.split("\0");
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

  if (dirty) {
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
  const binaryPaths = files.filter((f) => f.binary).flatMap((f) => f.previous_path ? [f.previous_path, f.path] : [f.path]);
  if (binaryPaths.length) {
    // Atributos locais ainda podem determinar o resultado mesmo com --attr-source.
    const root = runGit(repo, ["rev-parse", "--show-toplevel"]).trim();
    const fields = runGit(root, [...attributes, "check-attr", "-z", "--stdin", "diff"], { input: binaryPaths.join("\0") + "\0" }).split("\0");
    const hidden = new Set();
    for (let i = 0; i < fields.length - 1; i += 3) {
      if (fields[i + 2] !== "unspecified") hidden.add(fields[i]);
    }
    for (const file of files) {
      if (hidden.has(file.path) || hidden.has(file.previous_path)) file.count_unavailable = true;
    }
  }
  const totalLines = files.reduce((acc, f) => acc + f.lines, 0);
  return { files, totalLines, fileCount: files.length, head_sha: headSha, base_sha: baseSha, dirty };
}

export function evaluateReviewLevel({
  files = [],
  totalLines = null,
  sensitivePaths = [],
  initialLevel = null,
  isComplexBundle = false,
  ownerRequestedTribunal = false,
  checksGreen = false,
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
  if (normalizedFiles.length > maxSingleFiles || lineTotal > maxSingleLines || normalizedFiles.some((f) => f.count_unavailable)) {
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
    reviewers_required: effectiveLevel === "tribunal_3_3" ? 3 : 1,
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
  baseRef,
  headRef = "HEAD",
  includeWorkingTree = false,
  snapshot = null,
  sensitivePaths = [],
  configPaths = null,
  initialLevel = null,
  isComplexBundle = false,
  ownerRequestedTribunal = false,
  checksGreen,
  maxQuickLines = 30,
  maxSingleFiles = 10,
  maxSingleLines = 300,
} = {}) {
  if (repo && snapshot !== null) throw new Error("Escolha --repo ou --input.");
  const patterns = snapshot?.sensitive_paths ?? sensitivePaths;
  if (!Array.isArray(patterns)) throw new Error("sensitive_paths deve ser uma lista.");
  const effectivePaths = [...new Set([...patterns, ...(configPaths ?? [])])];
  const green = checksGreen !== false && (snapshot?.checks_green ?? checksGreen) === true;
  if (repo && green && (typeof baseRef !== "string" || !baseRef.trim())) {
    throw new Error("Com --checks-green, informe --base <branch de destino> para conferir todos os commits.");
  }
  if (green && (snapshot?.dirty || (repo && hasLocalChanges(repo)))) {
    throw new Error("Há alterações locais. Limpe a árvore e repita build e testes no candidato antes de usar --checks-green.");
  }
  const diff = snapshot ?? inspectGitDiff(repo, { baseRef, headRef, includeWorkingTree, checksGreen: green });
  const files = diff.files ?? [];

  return {
    ...evaluateReviewLevel({
      files,
      totalLines: diff.total_lines ?? diff.totalLines,
      sensitivePaths: effectivePaths,
      initialLevel: snapshot?.initial_level ?? initialLevel,
      isComplexBundle: snapshot?.is_complex_bundle ?? isComplexBundle,
      ownerRequestedTribunal: snapshot?.owner_requested_tribunal ?? ownerRequestedTribunal,
      checksGreen: green,
      maxQuickLines,
      maxSingleFiles,
      maxSingleLines,
    }),
    sensitive_paths: effectivePaths,
    config_sensitive_paths: configPaths,
    warnings: configPaths === null ? ["missing_config"] : [],
    head_sha: diff.dirty ? null : diff.head_sha ?? null,
    base_sha: diff.base_sha ?? null,
    dirty: diff.dirty === true,
    files: snapshot ? files : files.map(({ previous_path, ...file }) => file),
  };
}
