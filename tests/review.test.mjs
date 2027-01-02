import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { inspectGitDiff, runDiffCheck } from "../src/runtime/diff-check.mjs";
import { verifyGate } from "../src/runtime/gates.mjs";
import { brief } from "../src/runtime/nested-repositories.mjs";
import { STUDIO_ROOT, initGitRepo, runCli, tempDir } from "./runtime-fixtures.mjs";

const binary = Buffer.from([0, 1, 2]);
const attrSource = spawnSync("git", ["--attr-source=HEAD", "--version"]).status === 0;

function repository(t, files) {
  const dir = tempDir("review-");
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(dir, "repo");
  const git = initGitRepo(repo);
  git("config", "core.autocrlf", "false");
  const write = (name, data) => writeFileSync(path.join(repo, name), data);
  function commit(entries) {
    for (const [name, data] of Object.entries(entries)) write(name, data);
    git("add", ".");
    git("commit", "-m", "teste");
  }
  if (files) commit(files);
  return { dir, repo, git, commit, write };
}

function cliWithEnv(env, ...args) {
  const result = spawnSync(process.execPath, [path.join(STUDIO_ROOT, "bin/aihaus-studio.mjs"), ...args],
    { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function mockGit(t, run) {
  const original = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, options) =>
    run(args, options) ?? original(cmd, args, options));
  syncBuiltinESMExports();
}

// Construa a árvore sem passar os nomes pelo sistema de arquivos.
function makeTree(repo, entries) {
  const input = Buffer.from(entries, "latin1");
  const tree = spawnSync("git", ["-C", repo, "mktree", "-z"], { input, encoding: "utf8" });
  assert.equal(tree.status, 0, tree.stderr);
  return tree.stdout.trim();
}

test("diff-check: nomes inválidos em UTF-8 não podem fundir dois registros", (t) => {
  const { repo, git } = repository(t);
  const blob = "100644 blob " + git("rev-parse", "HEAD:README.md") + "\t";
  const tree = makeTree(repo, blob + "guia-\xff.md\0" + blob + "guia-\xfe.md\0");
  const headRef = git("commit-tree", tree, "-p", "HEAD", "-m", "teste");
  assert.throws(() => runDiffCheck({ repo, baseRef: "HEAD", headRef }), /Caminho.*UTF-8.*guia-\\xF[EF]\.md/i);
});

test("diff-check: nome antigo fora do diff não exige UTF-8", (t) => {
  const { repo, git, commit } = repository(t);
  const outside = makeTree(repo, "100644 blob " + git("rev-parse", "HEAD:README.md") + "\tguia-\xff.md\0");
  const tree = makeTree(repo, "040000 tree " + outside + "\tfora\0");
  git("sparse-checkout", "set", "--cone", "docs");
  git("reset", "--hard", git("commit-tree", tree, "-p", "HEAD", "-m", "base"));
  commit({ "guia.md": "novo\n" });
  const report = runDiffCheck({ repo, baseRef: "HEAD~1", checksGreen: true });
  assert.equal(report.level, "quick_path");
  assert.deepEqual(report.files.map((f) => f.path), ["guia.md"]);
  assert.equal(verifyGate({ repo, ...gate(report) }).ok, true);
});

test("diff-check: barra invertida no nome não une contagens nem caminhos", (t) => {
  const { repo, git } = repository(t);
  const blob = "100644 blob " + git("rev-parse", "HEAD:README.md") + "\t";
  const sub = makeTree(repo, blob + "b.js\0");
  const tree = makeTree(repo, "040000 tree " + sub + "\ta\0" + blob + "a\\b.js\0" + blob + "README.md\0");
  const headRef = git("commit-tree", tree, "-p", "HEAD", "-m", "teste");
  const report = runDiffCheck({ repo, baseRef: "HEAD", headRef });
  assert.deepEqual(report.files.map((f) => f.path).sort(), ["a/b.js", "a\\b.js"]);
  assert.equal(report.total_lines, 2);
});

test("diff-check: origem divergente na recontagem invalida a contagem do renome", (t) => {
  const { repo } = repository(t, { "a.md": "a" });
  mockGit(t, (args, options) => {
    if (!args.includes("diff")) return;
    const recount = args.some((arg) => arg.startsWith("--attr-source="));
    const data = (recount ? "1\t0\t\0b" : "-\t-\t\0a") + ".md\0c.md\0";
    return { status: 0, stdout: options.encoding === "utf8" ? data : Buffer.from(data) };
  });
  const report = inspectGitDiff(repo);
  assert.equal(report.files[0].previous_path, "a.md");
  assert.equal(report.files[0].count_unavailable, true);
});

test("diff-check: a segunda leitura conserva o texto contado por atributo e recupera apenas o que falta", (t) => {
  const { repo, commit } = repository(t, { ".gitattributes": "*.dat diff\n*.txt -diff\n" });
  commit({ "texto.dat": "\0linha\n".repeat(301), "guia.txt": "linha\n", "foto.png": binary });
  const result = runDiffCheck({ repo });
  assert.equal(result.level, "tribunal_3_3");
  assert.equal(result.files.find((f) => f.path === "texto.dat").lines, 301);
  assert.equal(result.total_lines, attrSource ? 302 : 301);
});

test("diff-check: o conversor de documentos não força binário", (t) => {
  const { repo, commit, write, git } = repository(t);
  write(".git/info/attributes", "*.pdf diff=astextplain\n*.docx diff=office\n");
  git("config", "diff.office.textconv", "git --version");
  commit({ "a.pdf": binary, "b.docx": binary });
  const report = runDiffCheck({ repo });
  assert.equal(report.level, "single_reviewer");
  assert.ok(report.files.every((f) => f.binary && !f.count_unavailable));
});

test("diff-check: driver automático não força binário nem afeta os demais", (t) => {
  const { repo, commit, write, git } = repository(t);
  write(".git/info/attributes", "*.dat diff=detectar\n*.txt diff=manual\n");
  git("config", "diff.detectar.binary", "auto");
  git("config", "diff.manual.binary", "1");
  commit({ "a.dat": binary, "b.dat": "linha\n", "c.txt": "texto\n" });
  const report = runDiffCheck({ repo });
  assert.deepEqual(report.files.map((f) => [f.binary, !!f.count_unavailable]), [[true, false], [false, false], [true, true]]);
  assert.equal(report.total_lines, 1);
});

test("diff-check: atributo binary local e drivers binários exigem Tribunal, inclusive o chamado unspecified", (t) => {
  const { repo, commit, write, git } = repository(t);
  write(".git/info/attributes", "*.png binary\n*.dat diff=custom\n*.txt diff=unspecified\n");
  git("config", "diff.custom.binary", "yes");
  git("config", "diff.unspecified.binary", "true");
  commit({ "a.png": binary, "b.dat": "texto\n", "c.txt": "texto\n".repeat(301), "d.bin": binary });
  const report = runDiffCheck({ repo });
  assert.deepEqual(report.files.filter((f) => f.count_unavailable).map((f) => f.path), ["a.png", "b.dat", "c.txt"]);
  assert.equal(report.level, "tribunal_3_3");
  commit({ "c.txt": "outra\n".repeat(301) });
  assert.equal(runDiffCheck({ repo }).level, "tribunal_3_3");
  git("mv", "a.png", "foto.bin");
  commit({});
  assert.equal(runDiffCheck({ repo }).files[0].count_unavailable, true);
});

test("diff-check: a prévia preserva caminhos que mudaram apenas de LF para CRLF", (t) => {
  const { repo, write } = repository(t, { ".gitattributes": "*.txt -diff\n", "a.md": "a\n", "b.txt": "b\n" });
  write("a.md", "a\r\n");
  write("b.txt", "b\r\n");
  const result = runDiffCheck({ repo, includeWorkingTree: true, baseRef: "HEAD", sensitivePaths: ["a.md", "b.txt"] });
  assert.deepEqual(result.triggers[0].files, ["a.md", "b.txt"]);
  assert.equal(result.files[0].lines, 2);
  assert.equal(result.files[0].count_unavailable, undefined);
  assert.equal(result.files[1].count_unavailable, true);
});

test("diff-check: dois commits contam CRLF mesmo na recontagem", { skip: !attrSource }, (t) => {
  const { repo, commit } = repository(t, { ".gitattributes": "*.txt -diff\n", "a.txt": "a\n".repeat(151) });
  commit({ "a.txt": "a\r\n".repeat(151) });
  const result = runDiffCheck({ repo, includeWorkingTree: true });
  assert.equal(result.total_lines, 302);
  assert.equal(result.level, "tribunal_3_3");
});

test("diff-check: consulta os atributos ainda ativos no Git sem --attr-source", (t) => {
  const { repo, commit } = repository(t, { ".gitattributes": "*.txt -diff\n" });
  commit({ "a.txt": "a\n", "b.bin": binary });
  let checked = false;
  mockGit(t, (args) => {
    if (args.some((arg) => arg.startsWith("--attr-source="))) return { status: 129, stderr: "opção indisponível" };
    if (args.includes("check-attr")) checked = true;
  });
  const result = runDiffCheck({ repo });
  assert.ok(checked);
  assert.deepEqual(result.files.map((f) => !!f.count_unavailable), [true, false]);
  assert.equal(result.level, "tribunal_3_3");
});

test("diff-check: repositório bare com binário", (t) => {
  const { repo, dir, git, commit } = repository(t);
  commit({ "a.bin": binary });
  const bare = path.join(dir, "bare");
  git("clone", "--bare", repo, bare);
  assert.deepEqual(runDiffCheck({ repo: bare }), runDiffCheck({ repo }));
});

test("diff-check: atributos da raiz por link ou junção para subpasta", (t) => {
  const { repo, dir, commit, write, git } = repository(t);
  const sub = path.join(repo, "docs");
  mkdirSync(sub);
  const link = path.join(dir, "atalho");
  symlinkSync(sub, link, "junction");
  write(".git/info/attributes", "/fora.dat diff=manual\n");
  git("config", "diff.manual.binary", "yes");
  commit({ "fora.dat": binary, "docs/dentro.bin": binary });
  for (const root of [repo, sub, link]) {
    const report = runDiffCheck({ repo: root });
    assert.deepEqual(report.files.map((f) => !!f.count_unavailable), [false, true]);
  }
});

test("diff-check: limiar local não zera a contagem", (t) => {
  const { repo, git, commit } = repository(t);
  commit({ "a.md": "a\n".repeat(301) });
  git("config", "core.bigFileThreshold", "1");
  const report = runDiffCheck({ repo });
  assert.equal(report.total_lines, 301);
  assert.equal(report.level, "tribunal_3_3");
});

test("diff-check: diff.relative não omite a origem do renome nem o binário fora da pasta", (t) => {
  const { git, repo, commit } = repository(t, { "a.js": "a\n" });
  const subdir = path.join(repo, "docs");
  mkdirSync(subdir);
  git("mv", "a.js", "docs/b.md");
  commit({ "fora.bin": binary });
  git("config", "diff.relative", "true");
  const report = inspectGitDiff(subdir);
  assert.equal(report.files[0].previous_path, "a.js");
  assert.equal(report.files[1].path, "fora.bin");
  const result = runDiffCheck({ repo: subdir, sensitivePaths: ["a.js"] });
  assert.equal(result.level, "tribunal_3_3");
  assert.equal(Object.hasOwn(result.files[0], "previous_path"), false);
});

test("diff-check: previous_path no snapshot preserva o requisito da origem", () => {
  const snapshot = { files: [{ path: "a.md", previous_path: "a.js" }], checks_green: true };
  assert.equal(runDiffCheck({ snapshot }).level, "single_reviewer");
  assert.equal(runDiffCheck({ snapshot, sensitivePaths: ["a.js"] }).level, "tribunal_3_3");
});

for (const baseRef of ["origin/main", "upstream/main"]) {
  test("diff-check: base curta " + baseRef + " exige referência remota", (t) => {
    const { repo, git, commit } = repository(t);
    git("branch", baseRef);
    commit({ "a.md": "a\n" });
    const base = git("rev-parse", "HEAD~1");
    assert.throws(() => runDiffCheck({ repo, baseRef }), new RegExp("remota.*" + baseRef + ".*SHA"));
    assert.equal(runDiffCheck({ repo, baseRef: "refs/heads/" + baseRef }).base_sha, base);
    git("branch", "-D", baseRef);
    git("update-ref", "refs/remotes/" + baseRef, base);
    assert.equal(runDiffCheck({ repo, baseRef }).base_sha, base);
  });
}

test("CLI: Git herdado não muda a conferência do diff nem do portão", (t) => {
  const { repo, git, dir, commit } = repository(t);
  const other = repository(t).repo;
  commit({ "a.md": "a\n" });
  const env = { ...process.env, GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other, GIT_INDEX_FILE: path.join(other, ".git/index") };
  const report = cliWithEnv(env, "diff-check", "--repo", repo, "--base", "HEAD~1", "--checks-green");
  assert.equal(report.head_sha, git("rev-parse", "HEAD"));
  const input = path.join(dir, "gate.json");
  writeFileSync(input, JSON.stringify(gate(report)));
  assert.equal(cliWithEnv(env, "verify-gate", "--repo", repo, "--input", input).status, "pass");
});

test("diff-check e verify-gate: conferência não aciona o monitor local", (t) => {
  const { repo, dir, git, commit } = repository(t);
  commit({ "a.md": "a\n" });
  const mark = path.join(dir, "marca");
  const program = path.join(dir, "monitor.cjs");
  writeFileSync(program, "require('node:fs').writeFileSync(" + JSON.stringify(mark) + ", 'ok')");
  git("config", "core.fsmonitor", 'node "' + program.replaceAll("\\", "/") + '"');
  git("status", "--porcelain");
  assert.ok(existsSync(mark));
  rmSync(mark);
  const report = runDiffCheck({ repo, baseRef: "HEAD~1", checksGreen: true });
  assert.equal(verifyGate({ repo, ...gate(report) }).ok, true);
  assert.equal(existsSync(mark), false);
});

test("diff-check e verify-gate: GIT_OPTIONAL_LOCKS preserva o índice", (t) => {
  const { repo } = repository(t, { "a.md": "a\n" });
  const index = path.join(repo, ".git/index");
  const before = readFileSync(index);
  utimesSync(path.join(repo, "a.md"), 1, 1);
  const report = runDiffCheck({ repo, baseRef: "HEAD~1", checksGreen: true });
  assert.deepEqual(readFileSync(index), before);
  assert.equal(verifyGate({ repo, ...gate(report) }).ok, true);
  assert.deepEqual(readFileSync(index), before);
});

test("diff-check e verify-gate: alteração em submódulo com ignore all impede árvore limpa", (t) => {
  const { repo, git, commit, write } = repository(t);
  initGitRepo(path.join(repo, "mod"));
  git("config", "submodule.mod.ignore", "all");
  commit({ ".gitmodules": '[submodule "mod"]\n\tpath = mod\n\tignore = all\n' });
  const green = { repo, baseRef: "HEAD~1", checksGreen: true };
  const report = runDiffCheck(green);
  write("mod/README.md", "alterado\n");
  assert.equal(git("status", "--porcelain"), "");
  assert.throws(() => runDiffCheck(green), /alterações locais/);
  assert.equal(verifyGate({ repo, ...gate(report) }).violations[0].code, "dirty_worktree");
  const preview = runDiffCheck({ repo, baseRef: "HEAD", includeWorkingTree: true });
  assert.deepEqual(preview.files.map((f) => f.path), ["mod"]);
});

test("CLI: verify-gate filtra e abrevia erros", () => {
  const error = runCli(2, "verify-gate", "--in\u202eício" + "a".repeat(250) + "fim").error;
  assert.match(error, /inícioa+…a+fim$/u);
  assert.ok(error.length <= 200);
});

test("CLI: --sensitive e --initial-level aceitam valor com igual", (t) => {
  const { dir } = repository(t);
  const input = path.join(dir, "snapshot.json");
  writeFileSync(input, JSON.stringify({ files: ["a.md"], checks_green: true }));
  const args = ["diff-check", "--input", input];
  for (const [flag, value] of [["sensitive", "a.md"], ["initial-level", "tribunal_3_3"]]) {
    assert.equal(runCli(0, ...args, "--" + flag + "=" + value).level, "tribunal_3_3");
    assert.match(runCli(2, ...args, "--" + flag + "=").error, new RegExp(flag));
  }
  assert.match(runCli(2, ...args, "--initial-level=x").error, /initial-level/);
  assert.match(runCli(2, ...args, "--sensitive").error, /--sensitive/);
});

for (const flag of ["owner-request", "complex-bundle"]) {
  test("CLI: --" + flag + " com igual participa da classificação", (t) => {
    const { dir } = repository(t);
    const input = path.join(dir, "snapshot.json");
    writeFileSync(input, JSON.stringify({ files: ["a.md"], checks_green: true }));
    const args = ["diff-check", "--input=" + input];
    assert.equal(runCli(0, ...args, "--" + flag + "=true").level, "tribunal_3_3");
    assert.equal(runCli(0, ...args, "--" + flag + "=false").level, "quick_path");
    assert.match(runCli(2, ...args, "--" + flag + "=x").error, new RegExp(flag));
    writeFileSync(input, JSON.stringify({ files: ["a.md"], is_complex_bundle: false, owner_requested_tribunal: false }));
    assert.equal(runCli(0, ...args, "--" + flag + "=true").level, "tribunal_3_3");
  });
}

test("CLI: verify-gate usa --repo com igual", (t) => {
  const { repo, dir } = repository(t);
  const input = path.join(dir, "gate.json");
  writeFileSync(input, JSON.stringify(gate()));
  const result = runCli(2, "verify-gate", "--input", input, "--repo=" + repo);
  assert.equal(result.violations[0].code, "head_mismatch");
  assert.match(runCli(2, "verify-gate", "--input=" + input, "--repo=").error, /--repo/);
});

for (const cmd of ["verify-gate", "diff-check"]) {
  test("CLI: " + cmd + " recusa opção desconhecida", (t) => {
    const { dir } = repository(t);
    const input = path.join(dir, "pedido.json");
    writeFileSync(input, JSON.stringify(gate()));
    for (const typo of ["--reop=.", "-repo", "--reop"]) {
      assert.match(runCli(2, cmd, "--input", input, typo).error, /reop|repo/);
    }
  });
}

function gate(diffReport = { level: "single_reviewer", checks_green: true, head_sha: "a".repeat(40), base_sha: "b".repeat(40) }) {
  return { expectedSha: diffReport.head_sha, devActor: "dev", reviewLevel: diffReport.level, diffReport,
    verdicts: [{ role: "reviewer", actor: "rev", sha: diffReport.head_sha, verdict: "pass" }] };
}

for (const flag of ["assume-unchanged", "skip-worktree"]) {
  test("diff-check e verify-gate: identificam " + flag + " fora da subpasta", (t) => {
    const { repo, git, commit, write } = repository(t);
    const sub = path.join(repo, "docs");
    mkdirSync(sub);
    commit({ "a.md": "a\n" });
    const green = { repo: sub, baseRef: "HEAD~1", checksGreen: true };
    const report = runDiffCheck(green);
    git("update-index", "--" + flag, "a.md");
    write("a.md", "b\n");
    const fix = new RegExp("update-index --no-" + flag + ".*a\\.md");
    assert.throws(() => runDiffCheck(green), fix);
    assert.throws(() => runDiffCheck({ repo: sub, includeWorkingTree: true }), fix);
    const result = verifyGate({ repo: sub, ...gate(report) });
    assert.deepEqual(result.violations.map((v) => v.code), ["dirty_worktree"]);
    assert.match(result.violations[0].message, fix);
    if (flag === "assume-unchanged") {
      rmSync(path.join(repo, "a.md"));
      assert.throws(() => runDiffCheck(green), fix);
      assert.match(verifyGate({ repo: sub, ...gate(report) }).violations[0].message, fix);
      write("a.md", "b\n");
    }
    git("update-index", "--no-" + flag, "--", "a.md");
    assert.throws(() => runDiffCheck(green), /alterações locais/);
    git("restore", "--", "a.md");
    assert.deepEqual(runDiffCheck(green), report);
    assert.equal(verifyGate({ repo: sub, ...gate(report) }).ok, true);
  });
}

test("diff-check e verify-gate: sparse-checkout limpo e arquivo presente fora do recorte", (t) => {
  const { repo, git, commit, write } = repository(t);
  const sub = path.join(repo, "docs");
  mkdirSync(sub);
  mkdirSync(path.join(repo, "fora"));
  const file = "fora/a.md";
  commit({ [file]: "a\n", "docs/b.md": "b\n" });
  const green = { repo: sub, baseRef: "HEAD~1", checksGreen: true };
  const report = runDiffCheck(green);
  git("sparse-checkout", "set", "--cone", "docs");
  assert.equal(existsSync(path.join(repo, file)), false);
  assert.deepEqual(runDiffCheck(green), report);
  assert.equal(verifyGate({ repo: sub, ...gate(report) }).ok, true);
  mkdirSync(path.join(repo, "fora"), { recursive: true });
  write(file, "a\n");
  const fix = /git update-index --no-skip-worktree -- .*fora\/a\.md/;
  assert.throws(() => runDiffCheck(green), fix);
  assert.match(verifyGate({ repo: sub, ...gate(report) }).violations[0].message, fix);
  git("update-index", "--no-skip-worktree", "--", file);
  assert.deepEqual(runDiffCheck(green), report);
  assert.equal(verifyGate({ repo: sub, ...gate(report) }).ok, true);
});

test("diff-check e verify-gate: exclusões locais e globais não mudam a revisão", (t) => {
  const { repo, dir, git, commit, write } = repository(t);
  commit({ "guia.md": "texto\n" });
  write(".git/info/exclude", "local.md\n");
  const ignore = path.join(dir, "ignore");
  writeFileSync(ignore, "global.md\n");
  git("config", "core.excludesFile", ignore);
  const green = { repo, baseRef: "HEAD~1", checksGreen: true, sensitivePaths: ["local.md", "global.md"] };
  const report = runDiffCheck(green);
  write("local.md", "b\n");
  write("global.md", "c\n");
  assert.equal(git("status", "--porcelain"), "");
  assert.deepEqual(runDiffCheck(green), report);
  assert.equal(verifyGate({ repo, ...gate(report) }).ok, true);
  write("novo.md", "d\n");
  const preview = runDiffCheck({ repo, baseRef: "HEAD", includeWorkingTree: true });
  assert.deepEqual(preview.files.map((f) => f.path), ["novo.md"]);
});

test("verify-gate: avisa sobre a ficha ausente, inclusive em relatório legado", () => {
  const input = gate();
  assert.deepEqual(verifyGate(input).warnings, ["missing_config"]);
  input.diffReport.config_sensitive_paths = null;
  assert.deepEqual(verifyGate(input).warnings, ["missing_config"]);
  input.diffReport.config_sensitive_paths = [];
  assert.deepEqual(verifyGate(input).warnings, []);
});

for (const actor of ["برنامه‌نویس", "بِ\u200cب", "ب\u200c", "ب\u200c ب", "क्‍ष", "क्‌ष", "क़्‍ष", "क़्‌ष"]) {
  test("verify-gate: compara o mesmo nome com e sem junção em " + actor, () => {
    const input = gate();
    input.verdicts[0].actor = actor;
    assert.equal(verifyGate(input).ok, true, actor);
    input.devActor = actor.replace(/[\u200c\u200d]/gu, "");
    assert.equal(verifyGate(input).ok, false, actor);
  });
}

test("verify-gate: junção exige contexto linguístico e o emoji separa metades soltas", () => {
  for (const actor of ["a\u200cب", "aِ\u200cب", "क‍ष", "क‌ष", "\ud83d😀\ude00"]) {
    const input = gate();
    input.verdicts[0].actor = actor;
    assert.equal(verifyGate(input).ok, false, actor);
    assert.equal(verifyGate({ ...gate(), devActor: actor }).ok, false, actor);
  }
});

test("brief: não junta metades soltas ao filtrar o texto", () => {
  assert.equal(brief("a\ud83d\u202e\ude00b"), "a\ufffd\ufffdb");
  assert.equal(brief("a😀b"), "a😀b");
});

test("verify-gate: conserva o id numérico dos achados", () => {
  const input = gate();
  input.verdicts[0].findings = ["P2", "P1", "?"].map((severity, id) => ({ severity, id }));
  const { notes, violations } = verifyGate(input);
  assert.equal(notes[0].id, 0);
  assert.equal(violations.find((v) => v.code === "blocking_findings").blocking[0].id, 1);
  assert.equal(violations.find((v) => v.code === "invalid_severity").id, 2);
});

test("verify-gate: limita os textos dos achados e do pedido, inclusive nos erros", (t) => {
  const { repo } = repository(t);
  for (const value of ["in\u202eício\n" + "a".repeat(250) + "fim", { dado: "inválido" }]) {
    const input = gate();
    input.verdicts[0].findings = ["P0", "P2", "?"].map((severity) => ({ severity, id: value, summary: value }));
    const { notes, violations } = verifyGate(input);
    const blocked = violations.find((v) => v.code === "blocking_findings").blocking[0];
    const invalid = violations.find((v) => v.code === "invalid_severity");
    const result = verifyGate({ repo, expectedSha: value, reviewLevel: value, diffReport: { base_sha: value } });
    const expected = result.violations.find((v) => v.code === "head_mismatch").expected;
    for (const field of [notes[0].id, blocked.id, invalid.id, expected, result.expected_sha, result.review_level, result.base_sha]) {
      if (typeof value === "string") assert.match(field, /^início a+…a+fim$/u);
      else assert.equal(field, null);
    }
    for (const summary of [notes[0].summary, blocked.summary]) {
      if (typeof value === "string") assert.match(summary, /^início a+…a+fim$/u);
      else assert.equal(summary, "");
    }
  }
});

test("verify-gate: o seletor de emoji não distingue autores", () => {
  const input = gate();
  input.devActor = "dev ♥";
  input.verdicts[0].actor = "DEV ♥️";
  assert.equal(verifyGate(input).ok, false);
});

for (const char of ["\u{1d159}", "\ufffc", "\ue001", "\u{f0000}", "\ud800", "\udfff", "\u200c", "\u200d"]) {
  test("verify-gate: recusa caractere isolado U+" + char.codePointAt(0).toString(16), () => {
    const input = gate();
    input.verdicts[0].actor = "re" + char + "v";
    assert.equal(verifyGate(input).ok, false);
    assert.equal(verifyGate({ ...gate(), devActor: "de" + char + "v" }).ok, false);
  });
}

for (const field of ["role", "sha"]) {
  test("verify-gate: filtra " + field + " inválido", () => {
    const input = gate();
    input.verdicts[0][field] = "in\u202eício\n" + "a".repeat(250) + "fim";
    const result = verifyGate(input);
    assert.equal(result.ok, false);
    assert.match(result.violations[0][field], /^início a+…a+fim$/u);
    input.verdicts[0][field] = { valor: "inválido" };
    assert.equal(verifyGate(input).violations[0][field], null);
  });
}
