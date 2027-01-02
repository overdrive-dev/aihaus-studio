/* Zero-LLM deterministic diff classifier:
 * Quick Path and common changes require 1 reviewer. Tribunal requires 3.
 * Auto-upgrades review level if actual changed files/lines exceed intake estimate.
 */
import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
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
const DIRTY_MESSAGE = "Há alterações locais. Limpe a árvore e repita build e testes no candidato antes de usar --checks-green.";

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

function runGit(repoDir, args, { input, baseRef, allowNoMatch = false, encoding = "utf8" } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_OPTIONAL_LOCKS = "0";
  const res = spawnSync("git", ["-C", repoDir, "-c", "core.fsmonitor=false", ...args], { maxBuffer: 32 * 1024 * 1024, env, input });
  const stderr = res.stderr?.toString().trim();
  if (allowNoMatch && res.status === 1 && !res.error && !stderr && !res.stdout.length) return "";
  if (res.error || res.status !== 0) {
    const detail = res.error?.message || stderr || `status ${res.status}`;
    throw new Error(`git ${brief(args.join(" "))} falhou em ${brief(repoDir)}: ${brief(detail)}`);
  }
  if (baseRef && stderr) {
    throw new Error("Base ambígua ou com aviso do Git: " + brief(baseRef) + ". Use o nome completo da referência ou o SHA.");
  }
  return res.stdout.toString(encoding);
}

export function reviewWorktree(repo) {
  // Com o recorte ativo, o Git pode ocultar a marca quando o arquivo reaparece.
  const entries = runGit(repo, ["-c", "core.sparseCheckout=false", "ls-files", "-v", "-z", "--full-name", "--", ":/"],
    { encoding: "latin1" });
  let root;
  for (const entry of entries.split("\0")) {
    if (!/^[a-zS] /.test(entry)) continue;
    const name = Buffer.from(entry.slice(2), "latin1");
    if (entry[0] === "S") {
      root ??= Buffer.from(runGit(repo, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "") + "/");
      if (!lstatSync(Buffer.concat([root, name]), { throwIfNoEntry: false })) continue;
    }
    const flag = entry[0] === "S" ? "skip-worktree" : "assume-unchanged";
    return { problem: "Na raiz, use git update-index --no-" + flag + " -- <arquivo> para " + brief(name.toString()) + "." };
  }
  const dirty = !!runGit(repo, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]);
  return { dirty };
}

// Latin1 conserva cada byte até separar os caminhos delimitados por NUL.
function diffPath(raw) {
  const bytes = Buffer.from(raw, "latin1");
  if (!isUtf8(bytes)) {
    const name = raw.replace(/[^\x20-\x7e]/g, (c) => "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0"));
    throw new Error("Caminho inválido em UTF-8 no diff: " + brief(name));
  }
  return bytes.toString();
}

function numstat(stats) {
  const files = new Map();
  const records = stats.split("\0");
  for (let i = 0; i < records.length - 1; i++) {
    const [insRaw, delRaw, ...rest] = records[i].split("\t");
    // Com -z, o renome traz nome vazio seguido dos dois caminhos.
    const name = rest.join("\t");
    const previous = name ? null : diffPath(records[++i]);
    const file = diffPath(name || records[++i]);
    const binary = insRaw === "-" || delRaw === "-";
    const insertions = binary ? 0 : Number(insRaw) || 0;
    const deletions = binary ? 0 : Number(delRaw) || 0;
    files.set(file, { path: file, insertions, deletions, lines: insertions + deletions, binary });
    if (previous) files.get(file).previous_path = previous;
  }
  return files;
}

function hiddenCounts(repo, attributes, paths) {
  const cdup = runGit(repo, ["rev-parse", "--show-cdup"]).trim();
  // --all omite atributos ausentes e distingue um driver chamado "unspecified".
  // No Windows, até o segundo -C pode subir pelo pai da junção.
  const fields = runGit(realpathSync.native(repo), ["-C", cdup || ".", ...attributes, "check-attr", "-z", "--stdin", "--all"],
    { input: paths.join("\0") + "\0" }).split("\0");
  const hidden = new Set();
  if (fields.length === 1) return hidden;
  const config = runGit(repo, ["config", "-z", "--type=bool-or-str", "--get-regexp", "^diff\\..*\\.binary$"], { allowNoMatch: true });
  const drivers = new Map();
  for (const entry of config.split("\0")) {
    const [key, value] = entry.split("\n");
    if (key) drivers.set(key, value === "true");
  }
  for (let i = 0; i < fields.length - 1; i += 3) {
    const driver = fields[i + 2];
    if (fields[i + 1] === "diff" && (driver === "unset" || drivers.get("diff." + driver + ".binary"))) hidden.add(fields[i]);
  }
  return hidden;
}

export function inspectGitDiff(repoDir, { baseRef = "HEAD~1", headRef = "HEAD", includeWorkingTree = false, checksGreen = false } = {}) {
  const repo = path.resolve(repoDir);
  const { dirty = false, problem } = includeWorkingTree || checksGreen ? reviewWorktree(repo) : {};
  if (problem) throw new Error(problem);
  if (checksGreen && dirty) throw new Error(DIRTY_MESSAGE);

  const resolve = (ref, base = false) => runGit(repo, ["-c", "core.warnAmbiguousRefs=true", "rev-parse", "--verify",
    "--end-of-options", `${ref}^{commit}`], { baseRef: base ? ref : undefined }).trim();
  const emptyTree = () => runGit(repo, ["hash-object", "-t", "tree", "--stdin"]).trim();
  const baseSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseRef) && baseRef.toLowerCase() === emptyTree()
    ? baseRef.toLowerCase() : resolve(baseRef, true);
  if (/^(?:origin|upstream)\//.test(baseRef)) {
    const remote = runGit(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", "refs/remotes/" + baseRef + "^{commit}"],
      { baseRef, allowNoMatch: true }).trim();
    if (baseSha !== remote) throw new Error("Base sem referência remota correspondente a " + brief(baseRef) + ". Use o nome completo da referência ou o SHA.");
  }
  const headSha = dirty ? null : resolve(includeWorkingTree && !checksGreen ? "HEAD" : headRef);
  if (checksGreen && headRef !== "HEAD" && headSha !== resolve("HEAD")) {
    throw new Error("Com --checks-green, --head deve identificar o HEAD atual.");
  }
  const refs = dirty ? [baseSha] : [baseSha, headSha];
  const args = ["--numstat", "-z", "-M", "--no-relative", "--ignore-submodules=none", ...refs, "--"];
  const diff = (attributes = []) => runGit(repo, ["-c", "core.bigFileThreshold=512m", ...attributes,
    "diff", ...(dirty && attributes.length ? ["--ignore-cr-at-eol"] : []), ...args], { encoding: "latin1" });
  const filesMap = numstat(diff());
  let attributes = [];
  const missing = [...filesMap.values()].filter((f) => f.binary);
  if (missing.length) {
    attributes = ["--attr-source=" + emptyTree()];
    let stats;
    try { stats = diff(attributes); }
    catch { attributes = []; } // Git sem --attr-source. Confira os atributos ainda em vigor.
    if (stats !== undefined) {
      // Mantenha os pares de renome e as contagens já obtidas com os atributos do projeto.
      const recount = numstat(stats);
      for (const file of missing) {
        const next = recount.get(file.path);
        if (!next || next.previous_path !== file.previous_path) file.count_unavailable = true;
        else if (!next.binary) filesMap.set(file.path, next);
      }
    }
  }

  if (dirty) {
    const untracked = runGit(repo, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", ":/"],
      { encoding: "latin1" });
    for (const name of untracked.split("\0")) {
      if (!name) continue;
      const file = diffPath(name);
      if (!filesMap.has(file)) {
        filesMap.set(file, { path: file, insertions: 0, deletions: 0, lines: 0, binary: false, untracked: true });
      }
    }
  }

  const files = [...filesMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  const binaryPaths = files.filter((f) => f.binary).flatMap((f) => f.previous_path ? [f.previous_path, f.path] : [f.path]);
  if (binaryPaths.length) {
    // Atributos locais ainda podem determinar o resultado mesmo com --attr-source.
    const hidden = hiddenCounts(repo, attributes, binaryPaths);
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
  if (green && snapshot?.dirty) throw new Error(DIRTY_MESSAGE);
  const diff = snapshot ?? inspectGitDiff(repo, { baseRef, headRef, includeWorkingTree, checksGreen: green });
  const files = diff.files ?? [];

  return {
    ...evaluateReviewLevel({
      files,
      totalLines: diff.total_lines ?? diff.totalLines,
      sensitivePaths: effectivePaths,
      initialLevel: snapshot?.initial_level ?? initialLevel,
      isComplexBundle: snapshot?.is_complex_bundle || isComplexBundle,
      ownerRequestedTribunal: snapshot?.owner_requested_tribunal || ownerRequestedTribunal,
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
