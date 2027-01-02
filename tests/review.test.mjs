import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { inspectGitDiff, runDiffCheck } from "../src/runtime/diff-check.mjs";
import { verifyGate } from "../src/runtime/gates.mjs";

const binary = Buffer.from([0, 1, 2]);
const attrSource = spawnSync("git", ["--attr-source=HEAD", "--version"]).status === 0;

function repository(t, files = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main");
  git("config", "core.autocrlf", "false");
  const write = (name, data) => writeFileSync(path.join(repo, name), data);
  function commit(entries) {
    for (const [name, data] of Object.entries(entries)) write(name, data);
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "teste");
  }
  commit(files);
  return { dir, repo, git, commit, write };
}

function cli(args, env = process.env, status = 0) {
  const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../bin/aihaus-studio.mjs"), ...args],
    { encoding: "utf8", env });
  assert.equal(result.status, status, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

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
  const original = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let checked = false;
  t.mock.method(childProcess, "spawnSync", (cmd, args, options) => {
    if (args.some((arg) => arg.startsWith("--attr-source="))) return { status: 129, stderr: "opção indisponível" };
    if (args.includes("check-attr")) checked = true;
    return original(cmd, args, options);
  });
  syncBuiltinESMExports();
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

test("diff-check: base curta origin/main exige referência remota", (t) => {
  const { repo, git, commit } = repository(t);
  git("branch", "origin/main");
  commit({ "a.md": "a\n" });
  assert.throws(() => runDiffCheck({ repo, baseRef: "origin/main" }), /origin\/main/);
  assert.equal(runDiffCheck({ repo, baseRef: "refs/heads/origin/main" }).base_sha, git("rev-parse", "HEAD~1"));
});

test("CLI: Git herdado não muda a conferência do diff nem do portão", (t) => {
  const { repo, git, dir, commit } = repository(t);
  const other = repository(t).repo;
  commit({ "a.md": "a\n" });
  const env = { ...process.env, GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other, GIT_INDEX_FILE: path.join(other, ".git/index") };
  const report = cli(["diff-check", "--repo", repo, "--base", "HEAD~1", "--checks-green"], env);
  assert.equal(report.head_sha, git("rev-parse", "HEAD"));
  const input = path.join(dir, "gate.json");
  writeFileSync(input, JSON.stringify(gate(report)));
  assert.equal(cli(["verify-gate", "--repo", repo, "--input", input], env).status, "pass");
});

test("CLI: --sensitive e --initial-level aceitam valor com igual", (t) => {
  const { dir } = repository(t);
  const input = path.join(dir, "snapshot.json");
  writeFileSync(input, JSON.stringify({ files: ["a.md"], checks_green: true }));
  const args = ["diff-check", "--input", input];
  for (const [flag, value] of [["sensitive", "a.md"], ["initial-level", "tribunal_3_3"]]) {
    assert.equal(cli([...args, "--" + flag + "=" + value]).level, "tribunal_3_3");
    assert.match(cli([...args, "--" + flag + "="], process.env, 2).error, new RegExp(flag));
  }
  assert.match(cli([...args, "--initial-level=x"], process.env, 2).error, /initial-level/);
});

function gate(diffReport = { level: "single_reviewer", checks_green: true, head_sha: "a".repeat(40), base_sha: "b".repeat(40) }) {
  return { expectedSha: diffReport.head_sha, devActor: "dev", reviewLevel: diffReport.level, diffReport,
    verdicts: [{ role: "reviewer", actor: "rev", sha: diffReport.head_sha, verdict: "pass" }] };
}

test("diff-check e verify-gate: assume-unchanged impede confirmar árvore limpa", (t) => {
  const { repo, git, commit, write } = repository(t);
  commit({ "a.md": "a\n" });
  const report = runDiffCheck({ repo, baseRef: "HEAD~1", checksGreen: true });
  git("update-index", "--assume-unchanged", "a.md");
  write("a.md", "b\n");
  assert.throws(() => runDiffCheck({ repo, baseRef: "HEAD~1", checksGreen: true }), /assume-unchanged/);
  assert.throws(() => runDiffCheck({ repo, includeWorkingTree: true }), /assume-unchanged/);
  assert.deepEqual(verifyGate({ repo, ...gate(report) }).violations.map((v) => v.code), ["dirty_worktree"]);
});

test("verify-gate: avisa sobre a ficha ausente, inclusive em relatório legado", () => {
  const input = gate();
  assert.deepEqual(verifyGate(input).warnings, ["missing_config"]);
  input.diffReport.config_sensitive_paths = null;
  assert.deepEqual(verifyGate(input).warnings, ["missing_config"]);
  input.diffReport.config_sensitive_paths = [];
  assert.deepEqual(verifyGate(input).warnings, []);
});

test("verify-gate: permite junções linguísticas e compara o mesmo nome sem elas", () => {
  for (const actor of ["برنامه‌نویس", "क्‍ष", "क्‌ष"]) {
    const input = gate();
    input.verdicts[0].actor = actor;
    assert.equal(verifyGate(input).ok, true, actor);
    input.devActor = actor.replace(/[\u200c\u200d]/gu, "");
    assert.equal(verifyGate(input).ok, false, actor);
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
