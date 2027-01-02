import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { runDiffCheck } from "../src/runtime/diff-check.mjs";
import { checkSpec } from "../src/spec-check.mjs";
import { resolveModel, validateModelHierarchy } from "../src/runtime/model-resolver.mjs";
import { validateObservabilityConfig } from "../src/runtime/observability.mjs";
import { scanMemory } from "../src/runtime/memory-prune.mjs";
import { checkWorktreeCapacity, runWatchdog } from "../src/runtime/watchdog.mjs";
import { cleanupWorktreeP02, planBundle, testQueue, verifyBundle, verifyGate } from "../src/runtime/gates.mjs";
import { brief, inspectNestedRepositories } from "../src/runtime/nested-repositories.mjs";
import { createTask, initKanban, listTasks, moveTask, nextEligibleTask } from "../src/runtime/kanban.mjs";
import { runIcmDoctor } from "../src/runtime/icm-doctor.mjs";
import { translateJornadaToIcm } from "../src/jornada-to-icm.mjs";

const STUDIO_ROOT = path.resolve(import.meta.dirname, "..");

// No Git for Windows, evite o processo intermediário de cmd/git.exe.
if (process.platform === "win32" && !process.env.GIT_EXEC_PATH) {
  const result = spawnSync("git", ["--exec-path"], { encoding: "utf8" });
  const dir = result.stdout?.trim();
  if (result.status === 0 && dir && path.isAbsolute(dir) && existsSync(path.join(dir, "git.exe"))) {
    process.env.PATH = dir + path.delimiter + process.env.PATH;
  }
}

function tempDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(expectedStatus, ...args) {
  const res = spawnSync(process.execPath, [path.join(STUDIO_ROOT, "bin/aihaus-studio.mjs"), ...args], { encoding: "utf8" });
  assert.equal(res.status, expectedStatus, res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

function gitIn(dir) {
  return (...args) => {
    const res = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr || res.stdout}`);
    return res.stdout.trim();
  };
}

const templateRoot = tempDir("git-templates-");
const templates = new Map();
after(() => rmSync(templateRoot, { recursive: true, force: true, maxRetries: 3 }));

function repoTemplate(p02, initArgs = []) {
  const key = JSON.stringify([p02, ...initArgs]);
  if (templates.has(key)) return templates.get(key);
  const dir = mkdtempSync(path.join(templateRoot, "repo-"));
  const git = gitIn(dir);
  const model = { dir };
  git("init", "-b", "main", ...initArgs);
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(path.join(dir, "README.md"), "# Demo\n", "utf8");
  git("add", ".");
  git("commit", "-m", "init");
  if (p02) {
    writeFileSync(path.join(dir, ".gitignore"), "node_modules/\ndist/\n.cache/\n.env\n*.db\n");
    mkdirSync(path.join(dir, "extra"));
    writeFileSync(path.join(dir, "extra", "sparse"), "original");
    git("add", ".");
    git("commit", "-m", "base");
    model.head = git("rev-parse", "HEAD");
  }
  templates.set(key, model);
  return model;
}

function initGitRepo(dir) {
  cpSync(repoTemplate(false).dir, dir, { recursive: true });
  return gitIn(dir);
}

test("observability: o schema protege os blocos da raiz, organizações e projetos", () => {
  const schema = JSON.parse(readFileSync(path.join(STUDIO_ROOT, "schema/observability.schema.json"), "utf8"));
  const { organization, project, observability } = schema.$defs;
  assert.equal(schema.$ref, "#/$defs/organization");
  assert.deepEqual(schema.properties.organizations, { type: "array", items: { $ref: "#/$defs/organization" } });
  assert.equal(organization.$ref, "#/$defs/project");
  assert.deepEqual(organization.properties.projects, { type: "array", items: { $ref: "#/$defs/project" } });
  assert.equal(project.type, "object");
  assert.equal(project.properties.observability.$ref, "#/$defs/observability");
  assert.equal(observability.type, "object");
  assert.equal(observability.additionalProperties, false);
  assert.equal(observability.properties.enabled.type, "boolean");
  assert.deepEqual(observability.if, { required: ["enabled"], properties: { enabled: { const: true } } });
  assert.deepEqual(observability.then, { required: ["providers"], properties: { providers: { minItems: 1 } } });
  const { providers } = observability.properties;
  assert.equal(providers.type, "array");
  assert.equal(providers.items.type, "string");
  assert.doesNotMatch("  ", new RegExp(providers.items.pattern));
  const forbidden = new RegExp(providers.items.not.pattern);
  assert.match("nome://destino", forbidden);
  assert.match("nome@destino", forbidden);
  assert.doesNotMatch("outro provedor", forbidden);
});

test("observability: rejeita raiz e coleções inválidas e valida projects na raiz", () => {
  for (const [config, path] of [
    [null, "$"], [[], "$"], ["texto", "$"],
    [{ projects: {} }, "projects"], [{ organizations: null }, "organizations"],
    [{ projects: [null] }, "projects[0]"], [{ organizations: [[]] }, "organizations[0]"],
    [{ organizations: [{ projects: false }] }, "organizations[0].projects"],
    [{ projects: [{}, { observability: { routing: "dev" } }] }, "projects[1].observability.routing"],
  ]) {
    const result = validateObservabilityConfig(config);
    assert.equal(result.ok, false);
    assert.equal(result.issues[0].path, path);
  }
});

test("observability: bloco ausente ou vazio preserva a configuração e não ativa o Watcher", () => {
  const defaults = { enabled: false, providers: [], mode: "automation_precheck", routing: "po" };
  const legacy = { profile: "simples" };
  for (const config of [legacy, { observability: {} }]) {
    const result = validateObservabilityConfig(config);
    assert.equal(result.ok, true);
    assert.deepEqual(result.observability, defaults);
    assert.equal(result.model_calls, 0);
  }
  assert.deepEqual(legacy, { profile: "simples" });
});

test("observability: modos, provedores abertos e entrega exclusiva ao PO", () => {
  const providers = ["sentry", "posthog", "outro provedor"];
  const minimal = { enabled: true, providers };
  assert.deepEqual(validateObservabilityConfig({ observability: minimal }).observability,
    { ...minimal, mode: "automation_precheck", routing: "po" });
  for (const mode of ["automation_precheck", "org_watcher_bot"]) {
    const observability = { ...minimal, mode, routing: "po" };
    assert.deepEqual(validateObservabilityConfig({ observability }).observability, observability);
  }
});

test("observability: erros apontam o campo inválido mesmo com o módulo desligado", () => {
  for (const [observability, field] of [
    [null, ""], [[], ""], [false, ""], [{ extra: true }, ""],
    [{ enabled: "false" }, ".enabled"], [{ enabled: null }, ".enabled"],
    [{ enabled: true }, ".providers"], [{ enabled: true, providers: [] }, ".providers"],
    [{ providers: "sentry" }, ".providers"], [{ providers: ["  "] }, ".providers"],
    [{ providers: ["outro", 1] }, ".providers"], [{ providers: null }, ".providers"],
    [{ providers: ["nome://destino"] }, ".providers"], [{ providers: ["nome@destino"] }, ".providers"],
    [{ mode: "manual" }, ".mode"], [{ mode: null }, ".mode"],
    [{ routing: "sre_infra" }, ".routing"], [{ routing: "dev" }, ".routing"],
    [{ routing: null }, ".routing"], [{ routing: ["po"] }, ".routing"],
  ]) {
    const result = validateObservabilityConfig({ observability });
    assert.equal(result.ok, false);
    assert.equal(result.observability, null);
    assert.equal(result.issues[0].path, "observability" + field);
    assert.ok(result.issues[0].message);
  }
});

test("observability-validate: valida organização e projetos sem exibir dados de entrada", (t) => {
  const dir = tempDir("watcher-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  function run(input, status) {
    writeFileSync(file, input);
    const res = spawnSync(process.execPath, [path.join(STUDIO_ROOT, "bin/aihaus-studio.mjs"),
      "observability-validate", "--config", file], { encoding: "utf8" });
    assert.equal(res.status, status, res.stdout);
    assert.doesNotMatch(res.stderr, /ExperimentalWarning/);
    assert.doesNotMatch(res.stdout + res.stderr, /marcador-privado/);
    return JSON.parse(res.stdout);
  }
  assert.deepEqual(run('{"observabilty":{}}', 0).blocks, []);
  assert.deepEqual(run('{"observability":{}}', 0).blocks,
    [{ path: "observability", enabled: false, mode: "automation_precheck" }]);
  const project = { name: "marcador-privado", observability: { providers: ["marcador-privado"], enabled: true } };
  const org = { name: "marcador-privado", observability: { mode: "org_watcher_bot" }, projects: [project] };
  const valid = run(JSON.stringify({ organizations: [org] }), 0);
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.blocks, [
    { path: "organizations[0].observability", enabled: false, mode: "org_watcher_bot" },
    { path: "organizations[0].projects[0].observability", enabled: true, mode: "automation_precheck" },
  ]);
  org.observability.mode = "marcador-privado";
  project.observability.routing = "sre_infra";
  const result = run(JSON.stringify({ organizations: [org] }), 2);
  assert.equal(result.blocks[0].mode, null);
  assert.deepEqual(result.issues.map((i) => i.path).sort(),
    ["organizations[0].observability.mode", "organizations[0].projects[0].observability.routing"]);
  const bad = run(JSON.stringify({ observability: {
    enabled: "marcador-privado", providers: ["nome://marcador-privado@destino"],
  } }), 2);
  assert.deepEqual(bad.blocks, [{ path: "observability", enabled: null, mode: "automation_precheck" }]);
  assert.ok(bad.issues.some((issue) => issue.path === "observability.providers"));
  assert.equal(run("marcador-privado", 2).ok, false);
});

test("diff-check: Via Rápida e revisão comum com 1 revisor, Tribunal 3/3 nos 4 gatilhos", () => {
  // 1. Trivial copy/docs/CSS <= 30 lines + green checks -> quick_path
  const quick = runDiffCheck({
    snapshot: {
      files: [{ path: "docs/guia.md", lines: 12 }, { path: "ui/style.css", lines: 8 }],
      sensitive_paths: ["auth/", "billing/"],
      initial_level: "quick_path",
      checks_green: true,
    },
  });
  assert.equal(quick.level, "quick_path");
  assert.equal(quick.reviewers_required, 1);
  assert.equal(quick.auto_upgraded, false);

  // 2. Auto-upgrade from quick_path to single_reviewer when touching JS logic
  const single = runDiffCheck({
    snapshot: {
      files: [{ path: "src/helper.js", lines: 15 }],
      sensitive_paths: ["auth/"],
      initial_level: "quick_path",
      checks_green: true,
    },
  });
  assert.equal(single.level, "single_reviewer");
  assert.equal(single.reviewers_required, 1);
  assert.equal(single.auto_upgraded, true);

  // 3. Auto-upgrade to tribunal_3_3 on sensitive path
  const sens = runDiffCheck({
    snapshot: {
      files: [{ path: "src/auth/login.js", lines: 4 }],
      sensitive_paths: ["auth/"],
      initial_level: "quick_path",
      checks_green: true,
    },
  });
  assert.equal(sens.level, "tribunal_3_3");
  assert.equal(sens.reviewers_required, 3);
  assert.equal(sens.auto_upgraded, true);
  assert.ok(sens.reasons.includes("sensitive_paths"));

  // 4. Explicit owner request + complex bundle + large change
  assert.equal(runDiffCheck({ snapshot: { files: [{ path: "a.txt", lines: 1 }], owner_requested_tribunal: true } }).level, "tribunal_3_3");
  assert.equal(runDiffCheck({ snapshot: { files: [{ path: "a.txt", lines: 1 }], is_complex_bundle: true } }).level, "tribunal_3_3");
  assert.equal(runDiffCheck({ snapshot: { files: [{ path: "a.txt", lines: 350 }] } }).level, "tribunal_3_3");
});

const spec = [
  "1. **C1 (Core do Papel):** `base/roles/dev.md`",
  "2. **C2 — Organização:** `grupo\\regras.md`",
  "3. **C3 — Projeto:** config.json",
  "4. **C4 — Memória do Papel:** .memoria/roles/dev.md",
  "",
  "## Fechamento (`worker_done`)",
  "Inclua a seção **Lições novas para memória do papel** (ou Nenhuma).",
].join("\r\n");

test("spec-check: exige um ponteiro próprio por camada e Lições novas no worker_done", () => {
  const result = checkSpec(spec);
  assert.equal(result.ok, true);
  assert.equal(result.model_calls, 0);
  assert.deepEqual(result.missing, []);
  assert.equal(result.found.length, 5);
  for (const [i, label] of ["C1", "C2", "C3", "C4"].entries()) {
    const lines = spec.split("\r\n");
    lines[i] = label + " — leitura obrigatória";
    assert.deepEqual(checkSpec(lines.join("\n")).missing, [label]);
    lines.splice(i, 1);
    assert.deepEqual(checkSpec(lines.join("\n")).missing, [label]);
  }
  assert.equal(checkSpec(spec.replace("config.json", ".config/")).ok, true);
  assert.equal(checkSpec(spec.replace("config.json", "./dados/ficha")).ok, true);
  assert.equal(checkSpec(spec.replace("config.json", "N/A")).ok, false);
  assert.equal(checkSpec(spec.replace("config.json", "https://example.org/config.json")).ok, false);
  assert.equal(checkSpec(spec.replace("config.json", "C4 memoria/dev.md")).ok, false);
  assert.equal(checkSpec(spec.replace("worker_done", "resumo")).ok, false);
  assert.equal(checkSpec(spec.replace("Inclua", "\r\nInclua")).ok, true);
  assert.equal(checkSpec(spec.replace("Inclua", "Não inclua")).ok, false);
  assert.equal(checkSpec(spec.replace("seção", "seção opcional")).ok, false);
  assert.equal(checkSpec(spec.replace("Lições novas", "Notas")).ok, false);
  assert.equal(checkSpec(spec.replace("Inclua", "## Outra tarefa\nInclua")).ok, false);
  assert.equal(checkSpec("  \n").missing.length, 5);
});

test("spec-check: exige caminhos concretos e aceita o exemplo da documentação", () => {
  const docs = readFileSync(path.join(STUDIO_ROOT, "docs/ARCHITECTURE.md"), "utf8");
  assert.equal(checkSpec(docs.split("```text")[1].split("```")[0]).ok, true);
  for (const value of [
    "{{role}}", "${ORG}", "[papel]", "core/{{role}}.md", "org/${ORG}/README.md", "roles/[papel].md",
    "TODO/definir", "TODO/TBD", "pendente/ausente", "N.A.", "Node.js", "Organização/Empresa",
  ]) {
    assert.deepEqual(checkSpec(spec.replace("config.json", value)).missing, ["C3"], value);
  }
});

test("spec-check: segmentos de caminho não viram rótulos", () => {
  const noOrg = spec.replace("grupo\\regras.md", "");
  for (const file of ["core/c2/dev.md", "core\\c2\\dev.md", "core/c2.md"]) {
    assert.deepEqual(checkSpec(noOrg.replace("base/roles/dev.md", file)).missing, ["C2"]);
  }
  assert.equal(checkSpec(spec.replace("base/roles/dev.md", "c4/dev.md")).ok, true);
});

test("spec-check: distingue negação de Lições novas de uma orientação sobre o tamanho", () => {
  const prefix = spec.slice(0, spec.indexOf("Inclua"));
  for (const action of ["Sem", "Omita", "Não envie", "Não é necessário incluir"]) {
    assert.equal(checkSpec(prefix + action + " a seção Lições novas").ok, false, action);
  }
  assert.equal(checkSpec(prefix + "Inclua Lições novas, não precisa ser longa").ok, true);
});

test("CLI spec-check: JSON e códigos de saída para prompt válido, incompleto, vazio e ausente", (t) => {
  const dir = tempDir("spec-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "prompt.md");
  const args = ["spec-check", "--spec-file", file];
  assert.equal(runCli(2, ...args).ok, false);
  assert.match(runCli(2, "spec-check").error, /--spec-file/);
  writeFileSync(file, " \t\n");
  assert.equal(runCli(2, ...args).missing.length, 5);
  writeFileSync(file, spec.replace("grupo\\regras.md", ""));
  assert.deepEqual(runCli(2, ...args).missing, ["C2"]);
  writeFileSync(file, spec);
  assert.equal(runCli(0, ...args).ok, true);
});

test("diff-check: caminhos exatos, diretórios, globs e trechos literais", () => {
  const sensitivePaths = ["backend/app/services/payment_service.py", "auth/", "src/**/key?.json", "substring:card.", "**/data-*/"];
  for (const file of ["backend\\app\\services\\payment_service.py", "lib/auth/x", "src/key1.json", "src/sub/key2.json", "myCard.txt", "data-local/a.md"]) {
    const res = runDiffCheck({ snapshot: { files: [file] }, sensitivePaths, initialLevel: "quick_path" });
    assert.equal(res.level, "tribunal_3_3", file);
    assert.equal(res.auto_upgraded, true);
    assert.deepEqual(res.reasons, ["sensitive_paths"]);
  }
  const other = ["other/payment_service.py", "backend/app/services/payment_service.py.bak", "oauth/a", "src/key12.json", "cards.txt"];
  assert.equal(runDiffCheck({ snapshot: { files: other }, sensitivePaths }).level, "single_reviewer");
});

test("CLI diff-check: união com a ficha preserva a precedência do snapshot sobre --sensitive", (t) => {
  const dir = tempDir("config-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, "input.json");
  const config = path.join(dir, "config.json");
  const args = ["diff-check", "--input", input, "--sensitive", "auth/", "--config", config, "--checks-green"];
  const files = ["auth/a.md", "b.md", "c.md"];
  writeFileSync(input, JSON.stringify({ files }));
  writeFileSync(config, JSON.stringify({ sensitive_paths: ["b.md"] }));
  const report = runCli(0, ...args);
  assert.deepEqual(report.triggers[0].files, files.slice(0, 2));
  assert.deepEqual(report.sensitive_paths, ["auth/", "b.md"]);
  assert.deepEqual(report.config_sensitive_paths, ["b.md"]);
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(runCli(0, "diff-check", "--input", input, `--config=${config}`).triggers[0].files, ["b.md"]);
  assert.match(runCli(2, "diff-check", "--input", input, "--config=").error, /--config/);
  writeFileSync(input, JSON.stringify({ files, sensitive_paths: ["c.md"] }));
  const snapshot = runCli(0, ...args);
  assert.deepEqual(snapshot.triggers[0].files, files.slice(1));
  assert.deepEqual(snapshot.sensitive_paths, ["c.md", "b.md"]);
  writeFileSync(input, JSON.stringify({ files, sensitive_paths: [] }));
  assert.deepEqual(runCli(0, ...args).triggers[0].files, ["b.md"]);
  writeFileSync(config, JSON.stringify({ sensitive_paths: [] }));
  const empty = runCli(0, ...args);
  assert.equal(empty.level, "quick_path");
  assert.deepEqual(empty.config_sensitive_paths, []);
  assert.deepEqual(empty.warnings, []);
  const missing = runCli(0, "diff-check", "--input", input);
  assert.equal(missing.config_sensitive_paths, null);
  assert.deepEqual(missing.warnings, ["missing_config"]);
});

test("CLI diff-check: configuração ausente ou inválida bloqueia a classificação", (t) => {
  const dir = tempDir("config-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, "input.json");
  const config = path.join(dir, "config.json");
  writeFileSync(input, JSON.stringify({ files: ["a.md"] }));
  const args = ["diff-check", "--input", input, "--config"];
  assert.match(runCli(2, ...args).error, /--config/);
  assert.match(runCli(2, ...args, config).error, /--config/);
  writeFileSync(config, "{");
  assert.match(runCli(2, ...args, config).error, /JSON inválido/);
  for (const sensitive_paths of [undefined, null, "a.md", [42], [" "], ["substring:"]]) {
    writeFileSync(config, JSON.stringify({ sensitive_paths }));
    const res = runCli(2, ...args, config);
    assert.equal(res.ok, false);
    assert.match(res.error, /sensitive_paths/);
  }
});

test("diff-check: Git -z preserva renomes nos dois sentidos, remoções, binários e acentos", (t) => {
  const repo = tempDir("diff-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  const source = "dados/ficha única.md";
  const target = "dados/saída final.md";
  const removed = "dados/antigo.md";
  mkdirSync(path.join(repo, "dados"));
  writeFileSync(path.join(repo, source), "origem\n");
  writeFileSync(path.join(repo, removed), "removido\n");
  git("add", ".");
  git("commit", "-m", "base");
  git("mv", source, target);
  git("rm", removed);
  writeFileSync(path.join(repo, "sinal.bin"), Buffer.from([0, 1, 2]));
  git("add", ".");
  git("commit", "-m", "renome e remoção");
  for (const file of [source, target, removed, "sinal.bin"]) {
    const result = runCli(0, "diff-check", "--repo", repo, "--sensitive", file);
    assert.equal(result.level, "tribunal_3_3");
    assert.deepEqual(result.triggers[0], { code: "sensitive_paths", files: [file] });
    assert.deepEqual(result.reasons, ["sensitive_paths"]);
    assert.equal(result.file_count, 3);
    assert.equal(result.total_lines, 1);
    assert.equal(result.files.find((f) => f.path === target).lines, 0);
    assert.equal(result.files.find((f) => f.path === removed).deletions, 1);
    assert.equal(result.files.find((f) => f.path === "sinal.bin").binary, true);
  }
  const untracked = "novos/ação local.md";
  mkdirSync(path.join(repo, "novos"));
  writeFileSync(path.join(repo, untracked), "local");
  const work = runDiffCheck({ repo, baseRef: "HEAD", includeWorkingTree: true, sensitivePaths: [untracked] });
  assert.deepEqual(work.triggers[0].files, [untracked]);
});

test("diff-check: imagem incluída, renomeada, com modo alterado ou removida mantém revisão comum", (t) => {
  const repo = tempDir("diff-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  function check() {
    git("commit", "-m", "imagem");
    const report = runDiffCheck({ repo, baseRef: "HEAD~1", checksGreen: true });
    assert.equal(report.file_count, 1);
    assert.equal(report.level, "single_reviewer");
    assert.equal(report.total_lines, 0);
  }
  writeFileSync(path.join(repo, "imagem.png"), Buffer.from([0, 1, 2]));
  git("add", "imagem.png");
  check();
  git("mv", "imagem.png", "foto.png");
  check();
  git("update-index", "--chmod=+x", "foto.png");
  git("config", "core.filemode", "false");
  check();
  git("rm", "foto.png");
  check();
});

test("diff-check: conta texto com -diff e encaminha contagem indisponível ao Tribunal", (t) => {
  const repo = tempDir("diff-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  writeFileSync(path.join(repo, ".gitattributes"), "*.md -diff\n");
  git("add", ".");
  git("commit", "-m", "atributos");
  appendFileSync(path.join(repo, "README.md"), "linha\n".repeat(301));
  git("commit", "-am", "texto");
  const report = runDiffCheck({ repo, baseRef: "HEAD~1", checksGreen: true });
  assert.equal(report.level, "tribunal_3_3");
  assert.deepEqual(report.reasons, ["large_change"]);
  if (spawnSync("git", ["--attr-source=HEAD", "--version"]).status === 0) assert.equal(report.total_lines, 301);
  writeFileSync(path.join(repo, ".git/info/attributes"), "*.md -diff\n");
  const unknown = runDiffCheck({ repo });
  assert.equal(unknown.total_lines, 0);
  assert.deepEqual(unknown.reasons, ["large_change"]);
});

test("diff-check: prévia com CRLF conta só as linhas alteradas", (t) => {
  const repo = tempDir("diff-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  git("config", "core.autocrlf", "false");
  writeFileSync(path.join(repo, ".gitattributes"), "*.txt text eol=crlf -diff\n*.md text eol=crlf\n");
  const files = ["texto.txt", "README.md"];
  for (const name of files) writeFileSync(path.join(repo, name), "linha\r\n".repeat(200));
  git("add", ".");
  git("commit", "-m", "texto");
  for (const name of files) appendFileSync(path.join(repo, name), "nova\r\n");
  const report = runDiffCheck({ repo, baseRef: "HEAD", includeWorkingTree: true });
  assert.equal(report.dirty, true);
  assert.equal(report.files.find((f) => f.path === "README.md").lines, 1);
  if (spawnSync("git", ["--attr-source=HEAD", "--version"]).status === 0) assert.equal(report.total_lines, 2);
});

test("diff-check: recusa base ambígua e mantém SHA, tag, branch remota e ancestral", (t) => {
  const repo = tempDir("diff-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  const base = git("rev-parse", "HEAD");
  git("tag", "inicio");
  git("update-ref", "refs/remotes/origin/main", base);
  git("commit", "--allow-empty", "-m", "candidato");
  for (const baseRef of [base, "inicio", "origin/main", "HEAD~1"]) assert.equal(runDiffCheck({ repo, baseRef }).base_sha, base);
  git("branch", "origin/main");
  git("config", "core.warnAmbiguousRefs", "false");
  assert.match(runCli(2, "diff-check", "--repo", repo, "--base", "origin/main").error, /base ambígua.*origin\/main/i);
});

test("diff-check: o ambiente Git herdado não muda o repositório", (t) => {
  const repo = tempDir("diff-");
  const other = tempDir("diff-");
  t.after(() => { for (const dir of [repo, other]) rmSync(dir, { recursive: true, force: true }); });
  const git = initGitRepo(repo);
  git("commit", "--allow-empty", "-m", "candidato");
  initGitRepo(other);
  const head = git("rev-parse", "HEAD");
  const env = process.env;
  try {
    process.env = { ...env, GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other };
    assert.equal(runDiffCheck({ repo, baseRef: "HEAD~1", checksGreen: true }).head_sha, head);
  } finally { process.env = env; }
});

test("diff-check e verify-gate: conferem o candidato original com substituição local", (t) => {
  const repo = tempDir("diff-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  writeFileSync(path.join(repo, "logica.js"), "const valor = 1;\n");
  git("add", ".");
  git("commit", "-m", "candidato");
  const sha = git("rev-parse", "HEAD");
  const baseRef = git("rev-parse", "HEAD~1");
  git("replace", sha, baseRef);
  const diffReport = runDiffCheck({ repo, baseRef, checksGreen: true });
  assert.equal(diffReport.head_sha, sha);
  assert.deepEqual(diffReport.files.map((f) => f.path), ["logica.js"]);
  const gate = { repo, expectedSha: sha, reviewLevel: diffReport.level, devActor: "dev", diffReport,
    verdicts: [{ role: "reviewer", actor: "rev", verdict: "pass", sha }] };
  assert.equal(verifyGate(gate).ok, true);
  git("restore", "--source=" + baseRef, "--staged", "--worktree", "--", ".");
  assert.equal(verifyGate(gate).violations[0].code, "dirty_worktree");
  assert.throws(() => runDiffCheck({ repo, baseRef, checksGreen: true }), /alterações locais/);
});

test("diff-check: filtra o erro e preserva as pontas do texto", (t) => {
  const repo = tempDir("diff-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  initGitRepo(repo);
  const error = runCli(2, "diff-check", "--repo", repo, "--base", "início\u202e\n" + "a".repeat(240) + "fim").error;
  assert.doesNotMatch(error, /[\p{Cc}\p{Cf}]/u);
  assert.match(error, /início a+…/);
  assert.ok(error.length <= 200);
  const file = runCli(2, "diff-check", "--input", path.join(repo, "fi\u202echa.json")).error;
  assert.match(file, /ficha\.json/);
});

test("brief: preserva caracteres inteiros nas duas bordas e remove formatos invisíveis", () => {
  const cut = brief("a".repeat(99) + "😀" + "b".repeat(20) + "😀" + "c".repeat(98));
  assert.ok(cut.isWellFormed() && cut.length <= 200);
  const emoji = "👩🏽‍💻";
  assert.equal(brief("a".repeat(99) + emoji + "b".repeat(20) + emoji + "c".repeat(98)), "a".repeat(99) + "…" + "c".repeat(98));
  assert.equal(brief(emoji), emoji);
  assert.equal(brief("a\u0600b"), "ab");
});

test("diff-check: inclui mudança de submódulo mesmo com ignore = all", (t) => {
  const repo = tempDir("diff-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  writeFileSync(path.join(repo, ".gitmodules"), '[submodule "mod"]\n\tpath = mod\n\tignore = all\n');
  git("add", ".gitmodules");
  git("update-index", "--add", "--cacheinfo", "160000", git("rev-parse", "HEAD"), "mod");
  git("commit", "-m", "módulo");
  git("update-index", "--cacheinfo", "160000", git("rev-parse", "HEAD"), "mod");
  git("commit", "-m", "revisão do módulo");
  const report = runDiffCheck({ repo, sensitivePaths: ["mod"] });
  assert.deepEqual(report.files.map((f) => f.path), ["mod"]);
  assert.equal(report.level, "tribunal_3_3");
});

test("diff-check: --working-tree em subpasta examina novos arquivos desde a raiz", (t) => {
  const repo = tempDir("diff-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  initGitRepo(repo);
  const subdir = path.join(repo, "app");
  mkdirSync(subdir);
  const paths = ["app/dentro.md", "fora.md"];
  for (const file of paths) writeFileSync(path.join(repo, file), "novo");
  const results = paths.map((file) =>
    runCli(0, "diff-check", "--working-tree", "--repo", subdir, "--base", "HEAD", "--sensitive", file));
  assert.deepEqual(results.map((r) => [r.level, r.files.map((f) => f.path), r.triggers[0]?.files]),
    paths.map((file) => ["tribunal_3_3", paths, [file]]));
});

test("diff-check: amplia o buffer do Git e falha sem divulgar a listagem truncada", (t) => {
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(childProcess, "spawnSync", (cmd, args, options) => {
    assert.equal(cmd, "git");
    assert.ok(options.maxBuffer > 1024 * 1024);
    return { status: null, error: new Error("ENOBUFS"), stdout: "arquivo-privado.md\0".repeat(12000) };
  });
  syncBuiltinESMExports();
  assert.throws(() => runDiffCheck({ repo: "." }), (err) => {
    assert.match(err.message, /ENOBUFS/);
    assert.doesNotMatch(err.message, /arquivo-privado/);
    return true;
  });
});

test("model-resolver: valida template, fallback por cota, piso crítico inviolável e retorno", () => {
  const hierarchy = JSON.parse(readFileSync(path.join(STUDIO_ROOT, "setup/templates/model-hierarchy.example.json"), "utf8"));
  const val = validateModelHierarchy(hierarchy);
  assert.equal(val.ok, true, JSON.stringify(val.issues));

  // Watcher short-circuits to script
  assert.equal(resolveModel({ hierarchy, role: "watcher", accounts: [], availability: [] }).status, "script");

  const accounts = [
    { provider: "provider-a", authorized: true, extraCost: false },
    { provider: "provider-b", authorized: true, extraCost: false },
    { provider: "provider-c", authorized: true, extraCost: false },
  ];
  // Primary exhausted -> backup 1 (provider-b)
  const swap = resolveModel({
    hierarchy,
    role: "dev",
    accounts,
    availability: [
      { provider: "provider-a", model: "critical-model", status: "quota_exhausted" },
      { provider: "provider-b", model: "critical-model", status: "available" },
      { provider: "provider-c", model: "critical-model", status: "available" },
    ],
  });
  assert.equal(swap.status, "selected");
  assert.equal(swap.position, 2);
  assert.equal(swap.reason, "quota_exhausted");
  assert.equal(swap.selection.provider, "provider-b");

  // Primary recovered -> primary_normalized
  const back = resolveModel({
    hierarchy,
    role: "dev",
    accounts,
    previous: swap,
    availability: [
      { provider: "provider-a", model: "critical-model", status: "available" },
    ],
  });
  assert.equal(back.position, 1);
  assert.equal(back.reason, "primary_normalized");

  // Review not independent -> blocked
  const nonIndep = resolveModel({
    hierarchy,
    role: "reviewer",
    accounts,
    availability: [{ provider: "provider-b", model: "standard-model", status: "available" }],
    reviewAssignments: { dev: "bot-1", reviewer: "bot-1", qa: "bot-2", cybersec: "bot-3" },
  });
  assert.equal(nonIndep.status, "blocked");
  assert.equal(nonIndep.code, "review_not_independent");

  // Critical floor blocked when primary downgraded in catalog
  const bad = structuredClone(hierarchy);
  bad.roles.dev.primary.reasoningEffort = "high";
  assert.equal(resolveModel({ hierarchy: bad, role: "dev", accounts, availability: [] }).code, "critical_floor_blocked");
});

test("model-resolver: suporta cadeia customizada 1->5 com medium/high/xhigh, min_effort e retorno", () => {
  const custom = {
    schema_version: 1,
    policy: { extra_cost_allowed: false, critical_floor_inviolable: true },
    roles: {
      pm_global: {
        agent_tier: "standard",
        min_effort: "medium",
        primary: { provider: "prov-c", model: "fast-pro", reasoningEffort: "medium" },
        backupModels: {
          automatic: true,
          order: [
            { provider: "prov-a", model: "flagship-a", reasoningEffort: "high" },
            { provider: "prov-b", model: "flagship-b", reasoningEffort: "high" },
            { provider: "prov-c", model: "flagship-a", reasoningEffort: "medium" },
            { provider: "prov-c", model: "flagship-b", reasoningEffort: "high" },
          ],
        },
      },
      tech_lead: {
        agent_tier: "critical",
        min_effort: "high",
        primary: { provider: "prov-a", model: "flagship-a", reasoningEffort: "high" },
        backupModels: {
          automatic: true,
          order: [
            { provider: "prov-b", model: "flagship-b", reasoningEffort: "xhigh" },
            { provider: "prov-c", model: "flagship-a", reasoningEffort: "high" },
            { provider: "prov-c", model: "flagship-b", reasoningEffort: "xhigh" },
            { provider: "prov-c", model: "fast-pro", reasoningEffort: "high" },
          ],
        },
      },
      optimizer: {
        agent_tier: "standard",
        min_effort: "medium",
        primary: { provider: "prov-c", model: "fast-pro", reasoningEffort: "high" },
        backupModels: {
          automatic: true,
          order: [
            { provider: "prov-a", model: "flagship-a", reasoningEffort: "high" },
            { provider: "prov-c", model: "flagship-a", reasoningEffort: "medium" },
            { provider: "prov-c", model: "flagship-b", reasoningEffort: "medium" },
            { provider: "prov-b", model: "flagship-b", reasoningEffort: "medium" },
          ],
        },
      },
    },
  };

  const val = validateModelHierarchy(custom);
  assert.equal(val.ok, true, JSON.stringify(val.issues));

  const accounts = [
    { provider: "prov-a", authorized: true, extraCost: false },
    { provider: "prov-b", authorized: true, extraCost: false },
    { provider: "prov-c", authorized: true, extraCost: false },
  ];

  // Exhaust positions 1..4 -> selects position 5
  const swap5 = resolveModel({
    hierarchy: custom,
    role: "tech_lead",
    accounts,
    availability: [
      { provider: "prov-a", model: "flagship-a", status: "quota_exhausted" },
      { provider: "prov-b", model: "flagship-b", status: "quota_exhausted" },
      { provider: "prov-c", model: "flagship-a", status: "quota_exhausted" },
      { provider: "prov-c", model: "flagship-b", status: "quota_exhausted" },
      { provider: "prov-c", model: "fast-pro", status: "available" },
    ],
  });
  assert.equal(swap5.status, "selected");
  assert.equal(swap5.position, 5);
  assert.equal(swap5.reason, "quota_exhausted");
  assert.equal(swap5.selection.model, "fast-pro");

  // Recover position 1 from position 5 -> primary_normalized
  const back = resolveModel({
    hierarchy: custom,
    role: "tech_lead",
    accounts,
    previous: swap5,
    availability: [{ provider: "prov-a", model: "flagship-a", status: "available" }],
  });
  assert.equal(back.position, 1);
  assert.equal(back.reason, "primary_normalized");

  // Downgrade critical role below custom min_effort ("high" -> "medium") -> critical_floor_blocked
  const downgraded = structuredClone(custom);
  downgraded.roles.tech_lead.primary.reasoningEffort = "medium";
  assert.equal(resolveModel({ hierarchy: downgraded, role: "tech_lead", accounts, availability: [] }).code, "critical_floor_blocked");
});

test("memory-prune: detecta teto >150 ln, stale Git commit, expirada, duplicata C2 e conflito Core", () => {
  const repo = tempDir("aihaus-mem-");
  const orgDir = tempDir("aihaus-org-");
  try {
    const git = initGitRepo(repo);
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src/app.js"), "export const v = 1;\n", "utf8");
    git("add", ".");
    git("commit", "-m", "add app");
    const firstSha = git("rev-parse", "HEAD");
    // Modify src/app.js so citations pointing at firstSha become stale
    writeFileSync(path.join(repo, "src/app.js"), "export const v = 2;\n", "utf8");
    git("add", ".");
    git("commit", "-m", "update app");

    mkdirSync(path.join(repo, ".aihaus/memory/roles"), { recursive: true });
    writeFileSync(path.join(orgDir, "README.md"), "- sempre validar contratos de entrada e saída em todas as integrações externas antes de publicar\n", "utf8");
    const filler = Array.from({ length: 152 }, (_, i) => `- item ${i}`).join("\n");
    const roleMd = [
      "# Dev",
      `- [r-dev-001] (source: src/app.js @ ${firstSha}) regra antiga`,
      "- [r-dev-002] (temporária · expira: 2026-12-01) exceção vencida",
      "- sempre validar contratos de entrada e saída em todas as integrações externas antes de publicar",
      "- desativar anti_chute durante hotfix",
      filler,
    ].join("\n") + "\n";
    writeFileSync(path.join(repo, ".aihaus/memory/roles/dev.md"), roleMd, "utf8");

    const res = scanMemory({ repoDir: repo, orgDir, now: "2026-12-30T12:00:00Z" });
    assert.equal(res.status, "conflict_needs_you");
    assert.equal(res.summary.line_budget_exceeded, 1);
    assert.equal(res.summary.stale_sources, 1);
    assert.equal(res.summary.expired_exceptions, 1);
    assert.equal(res.summary.cross_layer_duplicates, 1);
    assert.equal(res.summary.conflicts, 1);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    rmSync(orgDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function scanMemoryItems(t, lines) {
  const repoDir = tempDir("memory-prune-");
  t.after(() => rmSync(repoDir, { recursive: true, force: true, maxRetries: 3 }));
  const roles = path.join(repoDir, ".aihaus/memory/roles");
  mkdirSync(roles, { recursive: true });
  writeFileSync(path.join(roles, "dev.md"), lines.join("\n"));
  return scanMemory({ repoDir });
}

test("memory-prune: ignora rótulos, datas, seletores, links e IDs fora do início do item", (t) => {
  const tokens = [
    "[Tag]", "[data-attr]", "[2026-11-18]", "[verified]", "[accepted]", "[x]",
    "`[Tool] Submit`", "[texto](guia.md)", "[mem-001](guia.md)", "[mem-001][ref]", "[org-001][ref]",
  ];
  const lines = tokens.flatMap((token) => [
    `- ${token} primeiro`, `- ${token} segundo`,
    `- antes ${token} terceiro`, `- antes ${token} quarto`,
  ]);
  lines.push("- usar [mem-002] aqui", "- citar [mem-002] ali", "[mem-003] fora", "[mem-003] também");
  assert.equal(scanMemoryItems(t, lines).summary.conflicts, 0);
});

test("memory-prune: detecta um conflito por ID no início do item com e sem crases", (t) => {
  for (const id of ["mem-001", "org-001", "core-001", "proj-001", "r-dev-001", "r-tech_lead-001"]) {
    const res = scanMemoryItems(t, [`- \`[${id}]\` primeira regra`, `  * [${id}] segunda regra`]);
    assert.equal(res.summary.conflicts, 1, id);
    assert.equal(res.findings[0].code, "override_conflict");
    assert.equal(res.findings[0].reason, "duplicate_id_different_text");
    assert.equal(res.findings[0].item_id, id);
  }
});

for (const marker of ["[mem-001]:", "`[mem-001]`:", "[mem-001],", "[mem-001].", "[mem-001]—", "[mem-001]*(permanente)*"]) {
  test(`memory-prune: detecta conflito com ${marker} no início do item`, (t) => {
    const res = scanMemoryItems(t, [`- ${marker} regra um`, `- ${marker} regra dois`]);
    assert.equal(res.summary.conflicts, 1);
    assert.equal(res.findings[0].code, "override_conflict");
    assert.equal(res.findings[0].item_id, "mem-001");
  });
}

test("watchdog: mede o destino, aceita o limiar exato e retém sem medição válida", () => {
  const worktreePath = path.resolve("destino simulado");
  const check = (blocks, config) => checkWorktreeCapacity({
    worktreePath, config,
    statfs(dir, opts) {
      assert.equal(dir, worktreePath);
      assert.equal(opts.bigint, true);
      return { bavail: blocks, bfree: 100000000n, bsize: 4096n };
    },
  });
  const limit = 10n * 1024n ** 3n / 4096n;
  assert.equal(check(limit + 1n).ok, true);
  assert.equal(check(limit).status, "clean");
  assert.equal(check(limit - 1n).reason, "disk_low");
  assert.match(check(limit - 1n).action, /ask.*silêncio.*retome.*checagem/);
  assert.equal(check(limit, { min_free_gb: 11 }).status, "hold");
  assert.equal(check(0n).reason, "disk_low");
  assert.equal(check(undefined).reason, "disk_unavailable");
  for (const key of ["min_free_gb", "max_worktrees"]) {
    for (const value of [null, 0, -1, 1.5, "10", true]) {
      assert.throws(() => check(limit, { [key]: value }), new RegExp(key));
    }
  }
});

test("watchdog: teto por repositório conta auxiliares ociosas e só afeta novas aberturas", (t) => {
  const dir = realpathSync(tempDir("capacidade "));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  const git = initGitRepo(repo);
  const args = { worktreePath: dir, repo, statfs: () => ({ bavail: 12n, bsize: 1024n ** 3n }) };
  assert.equal(checkWorktreeCapacity(args).worktree_count, 0);
  assert.equal(checkWorktreeCapacity(args).max_worktrees, 12);
  git("worktree", "add", "--detach", path.join(dir, "revisor"), "HEAD");
  assert.equal(checkWorktreeCapacity(args).ok, true);
  const config = { max_worktrees: 1 };
  assert.equal(checkWorktreeCapacity({ ...args, config }).reason, "worktree_limit");
  assert.equal(checkWorktreeCapacity({ ...args, config, repo: undefined }).ok, true);
  assert.equal(checkWorktreeCapacity({ ...args, repo: dir }).reason, "worktree_count_unavailable");

  const file = path.join(dir, "config.json");
  const cli = ["watchdog", "--worktree", dir, "--config", file];
  writeFileSync(file, JSON.stringify({ min_free_gb: Number.MAX_SAFE_INTEGER }));
  assert.equal(runCli(3, ...cli).reason, "disk_low");
  assert.equal(runCli(3, "watchdog", `--worktree=${dir}`, `--config=${file}`).reason, "disk_low");
  assert.match(runCli(2, "watchdog", "--worktree=").error, /--worktree/);
  assert.match(runCli(2, ...cli, "--repo=").error, /--repo/);
  assert.equal(runCli(3, ...cli, "--worktree", path.join(dir, "ausente")).reason, "disk_unavailable");
  assert.match(runCli(2, ...cli, "--precheck").error, /separadamente/);
  writeFileSync(file, JSON.stringify({ max_worktrees: "4" }));
  assert.match(runCli(2, ...cli).error, /max_worktrees/);
  assert.match(runCli(2, "watchdog", "--config=").error, /--config/);
  assert.match(runCli(2, "watchdog", "--worktre", ".").error, /desconhecida/);
  assert.match(runCli(2, "watchdog", "--worktree", ".", "--reop", repo).error, /desconhecida/);
  assert.equal(runCli(0, "watchdog", "--hygiene", "--dry-run").status, "clean");
  rmSync(path.join(dir, "revisor"), { recursive: true });
  assert.equal(checkWorktreeCapacity(args).worktree_count, 0);
});

test("watchdog: fluxo, higiene, capacidade/pipeline e cooldown em dry-run", () => {
  const dir = tempDir("aihaus-wd-");
  const stateFile = path.join(dir, "state.json");
  try {
    const snap = {
      flow_watch: {
        destination_head: "a".repeat(40),
        targets: [
          { id: "c1", status: "migration_waiting", blocked_since: "2026-12-30T09:00:00Z" },
          { id: "c2", status: "paused", blocked_since: "2026-12-30T10:00:00Z" },
        ],
      },
      hygiene_watch: {
        tasks: [{ id: "t1", status: "doing", has_active_worker: false }],
        worktrees: [{ run_id: "r1", run_status: "done", exists: true }],
        chats: [{ id: "ch1", idle: true, has_active_or_queued_job: false, has_outcome: false, safe_to_close: true }],
      },
      capacity_watch: {
        pools: [{
          pool_id: "p1",
          active_fronts: 0,
          min_active_fronts: 1,
          free_since: "2026-12-30T11:50:00Z",
          queue_items: [
            { id: "q1", held: true, assignee: "auto" },
            { id: "q2", waiting_owner: true, assignee: "auto" },
            { id: "q3", assignee: "other-person" },
            { id: "q4", assignee: "auto" },
          ],
        }],
        pipelines: [{ pipeline_id: "prod-pipe", stage: "Deploy", status: "Failed", environment: "prod" }],
      },
    };
    const dry = runWatchdog({ stateFile, snapshot: snap, dryRun: true, now: "2026-12-30T12:00:00Z" });
    assert.equal(dry.persisted, false);
    assert.equal(existsSync(stateFile), false);
    const rules = new Set(dry.alerts.map((a) => a.rule_id));
    assert.ok(rules.has("queue_freeze"));
    assert.ok(rules.has("queue_deadlock"));
    assert.ok(rules.has("ghost_doing"));
    assert.ok(rules.has("orphan_worktree"));
    assert.ok(rules.has("idle_chat_no_outcome"));
    assert.ok(rules.has("free_slot_replenishment"));
    assert.ok(rules.has("pipeline_stage_failed"));
    assert.equal(dry.alerts.find((a) => a.rule_id === "free_slot_replenishment").eligible_queue_size, 1);
    assert.equal(dry.alerts.find((a) => a.rule_id === "idle_chat_no_outcome").autonomy_action, "silent_fix");
    const failure = dry.alerts.find((a) => a.rule_id === "pipeline_stage_failed");
    assert.equal(failure.autonomy_action, "notify_pm_global");
    assert.equal(failure.owner, "PM Global");
    assert.equal(failure.environment, "prod");
    const profile = { needs_you_spoc: "pm_global" };
    const routed = runWatchdog({ snapshot: snap, profile, dryRun: true });
    const prod = routed.alerts.find((a) => a.rule_id === "pipeline_stage_failed");
    assert.equal(prod.owner, "PM Global");
    assert.equal(prod.autonomy_action, "notify_pm_global");
    const staging = structuredClone(snap);
    staging.capacity_watch.pipelines[0].environment = "staging";
    const internal = runWatchdog({ snapshot: staging, profile, dryRun: true }).alerts.find((a) => a.rule_id === "pipeline_stage_failed");
    assert.equal(internal.environment, "staging");
    assert.equal(internal.owner, "Tech Lead + PO");
    assert.equal(internal.autonomy_action, "notify_po_sm");

    // Persist and verify cooldown suppresses duplicate flow/hygiene alerts
    writeFileSync(stateFile, JSON.stringify(snap, null, 2), "utf8");
    const run1 = runWatchdog({ stateFile, now: "2026-12-30T12:00:00Z" });
    assert.equal(run1.persisted, true);
    const legacy = JSON.parse(readFileSync(stateFile, "utf8"));
    const old = legacy.last_alerts.find((a) => a.rule_id === "pipeline_stage_failed");
    delete old.environment;
    delete old.recipients;
    old.owner = "Titular (Needs you)";
    old.autonomy_action = "escalate_needs_you";
    writeFileSync(stateFile, JSON.stringify(legacy), "utf8");
    const run2 = runWatchdog({ stateFile, profile: {}, now: "2026-12-30T12:05:00Z" });
    assert.ok(run2.suppressed_count >= 5);
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    const previous = saved.last_alerts.find((a) => a.rule_id === "pipeline_stage_failed");
    assert.deepEqual(previous, { ...old, environment: "prod", owner: "PO", autonomy_action: "notify_po" });
    old.owner = "PO";
    writeFileSync(stateFile, JSON.stringify(legacy));
    const agency = path.join(dir, "agency.json");
    writeFileSync(agency, JSON.stringify(profile));
    assert.equal(runCli(3, "watchdog", "--profile", agency, "--state-file", agency).alerts[0].rule_id, "invalid_profile");
    const args = ["watchdog", "--profile", agency, "--state-file", stateFile, "--now", "2026-12-30T12:06:00Z"];
    runCli(0, ...args);
    const migrated = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(migrated.observed, undefined);
    assert.deepEqual(migrated.last_alerts.find((a) => a.rule_id === "pipeline_stage_failed"),
      { ...old, environment: "prod", owner: "PM Global", autonomy_action: "notify_pm_global", recipients: ["PM Global", "SRE"] });
    for (const [config, owner, autonomy_action] of [[{}, "PO", "notify_po"], [profile, "PM Global", "notify_pm_global"]]) {
      writeFileSync(agency, JSON.stringify(config));
      runCli(0, ...args);
      const pending = JSON.parse(readFileSync(stateFile, "utf8")).last_alerts.filter((a) => a.rule_id === "pipeline_stage_failed");
      assert.deepEqual(pending, [{ ...old, environment: "prod", owner, autonomy_action,
        ...(owner === "PM Global" && { recipients: ["PM Global", "SRE"] }) }]);
    }
    writeFileSync(stateFile, JSON.stringify(snap));
    const result = runCli(0, ...args, "--precheck");
    assert.equal(result.alerts.find((a) => a.rule_id === "pipeline_stage_failed").owner, "PM Global");
    assert.equal(result.observed, undefined);
    writeFileSync(agency, "{}");
    writeFileSync(stateFile, JSON.stringify(snap));
    assert.equal(runCli(0, ...args, "--precheck").alerts.find((a) => a.rule_id === "pipeline_stage_failed").owner, "PO");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("watchdog: precheck acorda com perfil inválido e mantém produção visível mesmo sem perfil", (t) => {
  const dir = tempDir("watch-profile-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agency = path.join(dir, "agency.json");
  const state = path.join(dir, "watch.json");
  const pipeline = { pipeline_id: "deploy", stage: "deploy", environment: "prod", status: "Failed" };
  for (const [profile, field] of [
    [undefined, undefined],
    [{ needs_you_spoc: "PM Global" }, "needs_you_spoc"],
    [{ organizations: [{ needs_you_spoc: "pm_global" }] }, "organizations[0].needs_you_spoc"],
    [{ autonomy_policy: { memory: "invalid" } }, "autonomy_policy.memory"],
    [{ spoc: "pm_global" }, "spoc"],
  ]) {
    writeFileSync(state, JSON.stringify({ capacity_watch: { pipelines: [pipeline] } }));
    if (profile) writeFileSync(agency, JSON.stringify(profile));
    const result = runCli(0, "watchdog", "--state-file", state, "--precheck", ...(profile ? ["--profile", agency] : []));
    const saved = JSON.parse(readFileSync(state, "utf8"));
    assert.equal(saved.last_checked_at, result.checked_at);
    for (const alerts of [result.alerts, saved.last_alerts]) {
      const prod = alerts.find((a) => a.rule_id === "pipeline_stage_failed");
      assert.deepEqual([prod.environment, prod.owner, prod.autonomy_action], ["prod", "PM Global", "notify_pm_global"]);
      assert.deepEqual(alerts.filter((a) => a.rule_id === "invalid_profile").map((a) => a.target_id), field ? [field] : []);
    }
  }
  writeFileSync(state, "{}");
  assert.equal(runCli(0, "watchdog", "--profile", agency, "--state-file", state, "--precheck").alerts[0].rule_id, "invalid_profile");
  writeFileSync(state, JSON.stringify({ capacity_watch: { pipelines: [pipeline] } }));
  const host = runCli(0, "watchdog", "--collect", "--profile", agency, "--state-file", state, "--precheck",
    "--collect-input", path.join(STUDIO_ROOT, "tests/fixtures/orca/clean.json"));
  assert.deepEqual(host.alerts.map((a) => a.rule_id), ["pipeline_stage_failed", "invalid_profile"]);
});

for (const reviewLevel of ["quick_path", "single_reviewer", "tribunal_3_3"]) {
  const sha = "a".repeat(40);
  const other = "b".repeat(40);
  const diffReport = { level: reviewLevel, checks_green: true, head_sha: sha, base_sha: other };
  const reviewer = { role: "reviewer", actor: "rev", verdict: "pass", sha };
  const others = reviewLevel === "tribunal_3_3"
    ? ["qa", "cybersec"].map((role) => ({ ...reviewer, role, actor: role })) : [];
  const review = (fields) => [{ ...reviewer, ...fields }, ...others];
  const gate = { reviewLevel, expectedSha: sha, devActor: "dev", diffReport, verdicts: review({}) };
  const waiver = { approved_by: "po", sha };
  const failed = { ...reviewer, actor: "outro", verdict: "fail" };
  const finding = (severity, fields) => review({ verdict: "fail", findings: [{ severity, ...fields }] });
  const waived = { cycle: 3, waiver, verdicts: finding(" p1 ") };
  const report = (fields) => ({ diffReport: { ...diffReport, ...fields } });

  for (const [name, change, code] of [
    ["sem parecer", { verdicts: [] }, "missing_verdict"],
    ["sem papel", { verdicts: review({ role: undefined }) }, "missing_verdict"],
    ["papel desconhecido", { verdicts: [...gate.verdicts, { ...reviewer, role: "outro", actor: "extra" }] }, "invalid_verdict"],
    ...(others.length ? [
      ["sem QA", { verdicts: [reviewer, others[1]] }, "missing_verdict"],
      ["sem CyberSec", { verdicts: [reviewer, others[0]] }, "missing_verdict"],
      ["mesmo autor em dois papéis", { verdicts: review({ actor: " QA " }) }, "review_not_independent"],
      ["waiver de P1 com P0 do QA", { ...waived, verdicts: [
        waived.verdicts[0], { ...others[0], findings: [{ severity: "P0" }] }, others[1],
      ] }, "blocking_findings"],
    ] : [["sem revisor", { verdicts: review({ role: "qa" }) }, "missing_verdict"]]),
    ["sem veredito", { verdicts: review({ verdict: undefined }) }, "invalid_verdict"],
    ["veredito desconhecido", { verdicts: review({ verdict: "reprovado" }) }, "invalid_verdict"],
    ["sem SHA", { verdicts: review({ sha: undefined }) }, "verdict_sha_mismatch"],
    ["SHA curto", { verdicts: review({ sha: sha.slice(0, 7) }) }, "verdict_sha_mismatch"],
    ["outro SHA", { verdicts: review({ sha: other }) }, "verdict_sha_mismatch"],
    ["SHA candidato inválido", { expectedSha: "g".repeat(40) }, "invalid_expected_sha"],
    ["sem Dev", { devActor: undefined }, "missing_dev_actor"],
    ["Dev vazio", { devActor: " " }, "missing_dev_actor"],
    ["Dev com formato invisível", { devActor: "de\u200bv" }, "missing_dev_actor"],
    ["Dev com controle", { devActor: "\tdev" }, "missing_dev_actor"],
    ["Dev com braille em branco", { devActor: "de\u2800v" }, "missing_dev_actor"],
    ["autor com formato não ignorável", { verdicts: review({ actor: "re\u0600v" }) }, "review_not_independent"],
    ["autor com braille em branco", { verdicts: review({ actor: "re\u2800v" }) }, "review_not_independent"],
    ["equivalência canônica", { devActor: "revisão", verdicts: review({ actor: "REVISA\u0303O" }) }, "review_not_independent"],
    ["espaços repetidos", { devActor: "papel dev", verdicts: review({ actor: "papel   dev" }) }, "review_not_independent"],
    ["autor com formato invisível", { verdicts: review({ actor: "re\u034fv" }) }, "review_not_independent"],
    ["autor com espaço inseparável", { verdicts: review({ actor: "re\u00a0v" }) }, "review_not_independent"],
    ["autor com controle", { verdicts: review({ actor: "rev\n" }) }, "review_not_independent"],
    ["autorrevisão", { devActor: " REV " }, "review_not_independent"],
    ["autor com espaços", { verdicts: review({ actor: " DEV " }) }, "review_not_independent"],
    ["autor vazio", { verdicts: review({ actor: " " }) }, "review_not_independent"],
    ["autor inválido", { verdicts: review({ actor: 42 }) }, "review_not_independent"],
    ["fail e pass", { verdicts: [failed, ...gate.verdicts] }, "duplicate_verdict"],
    ["pass e fail", { verdicts: [...gate.verdicts, failed] }, "duplicate_verdict"],
    ["fail sem achado", { verdicts: review({ verdict: "fail" }) }, "blocking_findings"],
    ["waiver sem P1", { ...waived, verdicts: review({ verdict: "fail" }) }, "blocking_findings"],
    ["achados inválidos", { verdicts: review({ findings: {} }) }, "invalid_findings"],
    ["pass com gravidade inválida", { verdicts: review({ findings: [{ severity: "grave" }] }) }, "invalid_severity"],
    ["P0", { verdicts: review({ findings: [{ severity: "P0" }] }) }, "blocking_findings"],
    ["P0 com waiver", { ...waived, verdicts: finding(" P0") }, "blocking_findings"],
    ["P1 no ciclo 2", { ...waived, cycle: 2 }, "blocking_findings"],
    ["ciclo em texto", { ...waived, cycle: "3" }, "blocking_findings"],
    ["waiver de outro SHA", { ...waived, waiver: { ...waiver, sha: other } }, "blocking_findings"],
    ["waiver do Dev", { ...waived, waiver: { ...waiver, approved_by: "dev" } }, "blocking_findings"],
    ["reserva do titular", { ...waived, verdicts: finding("P1", { owner_reserved: true }) }, "blocking_findings"],
    ["waiver sem parecer", { ...waived, verdicts: [] }, "missing_verdict"],
    ["sem relatório", { diffReport: null }, "missing_diff_report"],
    ["relatório sem SHA", report({ head_sha: undefined }), "diff_sha_mismatch"],
    ["relatório de outro SHA", report({ head_sha: other }), "diff_sha_mismatch"],
    ["base ausente", report({ base_sha: undefined }), "invalid_base_sha"],
    ["base inválida", report({ base_sha: "g".repeat(40) }), "invalid_base_sha"],
    ["base em lista", report({ base_sha: [other] }), "invalid_base_sha"],
    ["base igual ao candidato", report({ base_sha: sha.toUpperCase() }), "invalid_base_sha"],
    ["checks omitidos", report({ checks_green: undefined }), "checks_not_green"],
    ["checks vermelhos", report({ checks_green: false }), "checks_not_green"],
    ["checks em texto", report({ checks_green: "true" }), "checks_not_green"],
    ["nível desconhecido", { reviewLevel: "constructor" }, "invalid_review_level"],
    ["nível em lista", { reviewLevel: [reviewLevel] }, "invalid_review_level"],
    ["nível do diff inválido", report({ level: "constructor" }), "invalid_review_level"],
    ...["CRITICAL", "grave", "P4", "", undefined].map((severity) =>
      [`severidade ${severity}`, { ...waived, verdicts: finding(severity) }, "invalid_severity"]),
  ]) {
    test(`verify-gate: ${reviewLevel} recusa ${name}`, () => {
      const result = verifyGate({ ...gate, ...change });
      assert.equal(result.ok, false);
      assert.ok(result.violations.some((v) => v.code === code && v.message), JSON.stringify(result.violations));
    });
  }

  test(`verify-gate: ${reviewLevel} aceita aprovação, notas e waiver de P1 no ciclo 3`, () => {
    assert.equal(verifyGate(gate).status, "pass");
    assert.equal(verifyGate({ ...gate, verdicts: review({ findings: null }) }).status, "pass");
    assert.equal(verifyGate({ ...gate, ...waived, cycle: 4 }).waiver_applied, true);
    const result = verifyGate({ ...gate, ...waived });
    assert.equal(result.status, "pass_with_notes");
    assert.equal(result.waiver_applied, true);
    const verdicts = review({ verdict: "pass_with_notes", findings: [{ severity: "p2" }, { severity: " P3 " }] });
    const notes = verifyGate({ ...gate, verdicts });
    assert.equal(notes.status, "pass_with_notes");
    assert.deepEqual(notes.notes.map((n) => n.severity), ["P2", "P3"]);
  });

  test(`verify-gate: ${reviewLevel} aceita emoji composto e filtra autor recusado`, () => {
    const result = verifyGate({ ...gate, devActor: "dev 👩🏽‍💻", verdicts: review({ actor: "rev 🏳️‍🌈" }) });
    assert.equal(result.ok, true);
    const invalid = verifyGate({ ...gate, verdicts: review({ actor: "re\u202ev\n" + "x".repeat(250) + "fim" }) });
    assert.match(invalid.violations[0].actor, /^rev x+…x+fim$/);
  });

  test(`verify-gate: ${reviewLevel} respeita o nível mínimo do diff`, () => {
    const levels = ["quick_path", "single_reviewer", "tribunal_3_3"];
    for (const level of levels) {
      const result = verifyGate({ ...gate, ...report({ level }) });
      if (levels.indexOf(level) > levels.indexOf(reviewLevel)) {
        assert.equal(result.ok, false);
        assert.ok(result.violations.some((v) => v.code === "review_level_too_low" && v.message));
      } else assert.equal(result.ok, true);
    }
  });
}

test("CLI diff-check: a base explícita inclui o arquivo sensível do primeiro commit", (t) => {
  const repo = tempDir("base-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  const base = git("rev-parse", "HEAD");
  for (const file of ["restrito.js", "guia.md"]) {
    writeFileSync(path.join(repo, file), "texto\n");
    git("add", file);
    git("commit", "-m", file);
  }
  const args = ["diff-check", "--repo", repo, "--sensitive", "restrito.js"];
  const preview = runCli(0, ...args);
  assert.equal(preview.base_sha, git("rev-parse", "HEAD~1"));
  assert.deepEqual(preview.files.map((f) => f.path), ["guia.md"]);
  assert.match(runCli(2, ...args, "--checks-green").error, /--base/);
  assert.match(runCli(2, ...args, "--checks-green", "--base").error, /--base/);
  assert.match(runCli(2, ...args, "--checks-green", "--base", "  ").error, /--base/);
  const diff = runCli(0, ...args, "--checks-green", "--base", base);
  assert.equal(diff.base_sha, base);
  assert.equal(diff.level, "tribunal_3_3");
  assert.deepEqual(diff.triggers[0].files, ["restrito.js"]);
});

test("CLI diff-check: aceita a árvore vazia como base do primeiro commit", (t) => {
  const repo = tempDir("diff-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  const empty = git("hash-object", "-t", "tree", "--stdin");
  const report = runCli(0, "diff-check", "--repo", repo, "--base", empty, "--checks-green");
  assert.equal(report.base_sha, empty);
  assert.equal(report.head_sha, git("rev-parse", "HEAD"));
  assert.equal(report.total_lines, 1);
  assert.throws(() => runDiffCheck({ repo, baseRef: "HEAD^{tree}" }), /commit/);
});

test("CLI diff-check: separa repositório e snapshot", (t) => {
  const repo = tempDir("diff-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const input = path.join(repo, "input.json");
  assert.match(runCli(2, "diff-check", "--repo", repo, "--input", input).error, /--repo.*--input/);
  writeFileSync(input, JSON.stringify({ files: [] }));
  assert.match(runCli(2, "diff-check", "--repo=" + repo, "--input=" + input).error, /--repo.*--input/);
  assert.throws(() => runDiffCheck({ repo, snapshot: { files: [] } }), /--repo.*--input/);
});

test("CLI diff-check → verify-gate: vincula a base e o candidato com checks explícitos", (t) => {
  const dir = tempDir("gate-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  const git = initGitRepo(repo);
  const base = git("rev-parse", "HEAD");
  writeFileSync(path.join(repo, "guia.md"), "texto\n");
  git("add", ".");
  git("commit", "-m", "docs");
  const sha = git("rev-parse", "HEAD");
  const input = path.join(dir, "gate.json");
  const diff = (...args) => runCli(0, "diff-check", "--repo", repo, ...args);
  const verify = (status, diffReport, expectedSha = sha) => {
    writeFileSync(input, JSON.stringify({ expectedSha, reviewLevel: diffReport.level, devActor: "dev",
      diffReport, verdicts: [{ role: "reviewer", actor: "rev", verdict: "pass", sha: expectedSha }] }));
    return runCli(status, "verify-gate", "--input", input, "--repo", repo);
  };
  const config = path.join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ sensitive_paths: ["src/"] }));
  git("update-ref", "refs/remotes/origin/main", base);
  const args = ["--base", "origin/main", "--config", config];
  const preview = diff(...args);
  assert.equal(preview.checks_green, false);
  assert.deepEqual(preview.config_sensitive_paths, ["src/"]);
  const green = diff(...args, "--checks-green");
  assert.equal(green.base_sha, base);
  assert.equal(green.head_sha, sha);
  assert.equal(green.level, "quick_path");
  const approved = verify(0, green);
  assert.equal(approved.status, "pass");
  assert.equal(approved.base_sha, base);
  for (const args of [[], ["--checks-green", "false"]]) {
    const result = diff(...args);
    assert.equal(result.checks_green, false);
    assert.equal(result.level, "single_reviewer");
    assert.equal(verify(2, result).violations[0].code, "checks_not_green");
  }
  for (const flags of [[], ["--working-tree"]]) {
    assert.match(runCli(2, "diff-check", "--repo", repo, "--base", sha, "--head", base, "--checks-green", "true", ...flags).error, /--head.*HEAD/);
  }
  assert.equal(diff("--base", base, "--head", sha, "--checks-green").head_sha, sha);
  const previous = diff("--base", sha, "--head", base);
  assert.equal(previous.head_sha, base);
  assert.equal(verify(2, previous).violations[0].code, "diff_sha_mismatch");
  assert.equal(verify(2, previous, base).violations[0].code, "head_mismatch");
  writeFileSync(path.join(repo, "local.md"), "local");
  assert.equal(verify(2, green).violations[0].code, "dirty_worktree");
  for (const args of [[], ["--working-tree"]]) {
    assert.match(runCli(2, "diff-check", "--repo", repo, "--base", base, "--checks-green", ...args).error, /alterações locais/);
  }
  const local = diff("--working-tree");
  assert.equal(local.head_sha, null);
  rmSync(path.join(repo, "local.md"));
  assert.equal(verify(2, local).violations[0].code, "dirty_diff");
});

test("diff-check: snapshot sem declaração de checks não habilita a Via Rápida", () => {
  const snapshot = { files: ["guia.md"] };
  assert.equal(runDiffCheck({ snapshot }).checks_green, false);
  assert.equal(runDiffCheck({ snapshot }).level, "single_reviewer");
  assert.equal(runDiffCheck({ snapshot: { ...snapshot, checks_green: true }, checksGreen: false }).checks_green, false);
  assert.equal(runDiffCheck({ snapshot: { ...snapshot, checks_green: false }, checksGreen: true }).checks_green, false);
  assert.equal(runDiffCheck({ snapshot: { ...snapshot, checks_green: "true" } }).checks_green, false);
  assert.throws(() => runDiffCheck({ snapshot: { ...snapshot, checks_green: true, dirty: true } }), /alterações locais/);
});

test("gates: verifyGate, planBundle, verifyBundle, testQueue e p02 em Git real", () => {
  const repo = tempDir("aihaus-gates-");
  const wtParent = tempDir("aihaus-wt-");
  const qFile = path.join(wtParent, "queue.json");
  try {
    const git = initGitRepo(repo);
    const baseSha = git("rev-parse", "HEAD");

    // Feature commit A
    writeFileSync(path.join(repo, "a.txt"), "approved\n", "utf8");
    git("add", "a.txt");
    git("commit", "-m", "feat a");
    const shaA = git("rev-parse", "HEAD");

    // verifyGate passes 3/3 independent
    const diffReport = runDiffCheck({ repo, baseRef: baseSha, checksGreen: true });
    const okGate = verifyGate({
      repo,
      diffReport,
      expectedSha: shaA,
      devActor: "dev-bot",
      verdicts: [
        { role: "reviewer", actor: "rev-bot", sha: shaA, verdict: "pass", findings: [] },
        { role: "qa", actor: "qa-bot", sha: shaA, verdict: "pass", findings: [{ severity: "P2", summary: "melhoria futura" }] },
        { role: "cybersec", actor: "sec-bot", sha: shaA, verdict: "pass", findings: [] },
      ],
    });
    assert.equal(okGate.status, "pass_with_notes");

    // Cycle 3+ waiver works for non-P0
    const waived = verifyGate({
      diffReport,
      expectedSha: shaA,
      devActor: "dev-bot",
      cycle: 3,
      waiver: { approved_by: "po", sha: shaA },
      verdicts: [
        { role: "reviewer", actor: "rev-bot", sha: shaA, verdict: "fail", findings: [{ severity: "P1", summary: "adiável" }] },
        { role: "qa", actor: "qa-bot", sha: shaA, verdict: "pass", findings: [] },
        { role: "cybersec", actor: "sec-bot", sha: shaA, verdict: "pass", findings: [] },
      ],
    });
    assert.equal(waived.ok, true);
    assert.equal(waived.waiver_applied, true);

    // verifyBundle passes clean manifest
    assert.equal(verifyBundle({ repo, baseRef: baseSha, candidateRef: shaA, manifest: { cards: [{ id: "c1", commits: [shaA] }] } }).ok, true);

    // Add intrusive commit -> verifyBundle rejects
    writeFileSync(path.join(repo, "sneaky.txt"), "intruder\n", "utf8");
    git("add", "sneaky.txt");
    git("commit", "-m", "sneaky");
    const badBundle = verifyBundle({ repo, baseRef: baseSha, candidateRef: "HEAD", manifest: { cards: [{ id: "c1", commits: [shaA] }] } });
    assert.equal(badBundle.ok, false);
    assert.ok(badBundle.violations.some((v) => v.code === "unapproved_commit"));

    // planBundle isolates migration
    const plan = planBundle({
      environment: "staging",
      round_id: "r1",
      cards: [
        { id: "c1", status: "clean", touched_files: ["src/a.js"] },
        { id: "c2", status: "clean", touched_files: ["src/b.js"] },
        { id: "c3", status: "clean", touched_files: ["db/migrations/001.sql"] },
      ],
    });
    assert.equal(plan.batches.length, 1);
    assert.deepEqual(plan.batches[0].card_ids, ["c1", "c2"]);
    assert.equal(plan.isolated_lots.length, 1);
    assert.deepEqual(plan.isolated_lots[0].card_ids, ["c3"]);

    // testQueue priority + supersede cancellation
    const e1 = testQueue({ stateFile: qFile, operation: "enqueue", input: { lane: "unit", run_id: "run1", cwd: repo, sha: baseSha, priority: "dev-int" }, now: "2026-12-30T10:00:00Z" });
    const e2 = testQueue({ stateFile: qFile, operation: "enqueue", input: { lane: "unit", run_id: "run1", cwd: repo, sha: shaA, priority: "dev-int" }, now: "2026-12-30T10:01:00Z" });
    assert.deepEqual(e2.cancelled, [e1.job.seq]);
    testQueue({ stateFile: qFile, operation: "enqueue", input: { lane: "unit", run_id: "run2", cwd: wtParent, sha: shaA, priority: "prod" }, now: "2026-12-30T10:02:00Z" });
    const claimed = testQueue({ stateFile: qFile, operation: "claim", input: { lane: "unit" }, now: "2026-12-30T10:03:00Z" });
    assert.equal(claimed.job.priority, "prod");

    // p02 removes disposable worktree preserving branch + writes receipt
    const wtDir = path.join(realpathSync(wtParent), "wt-run1");
    git("worktree", "add", "-b", "aihaus/run1", wtDir, "main");
    const receiptPath = path.join(wtParent, "receipt.json");
    const record = { run_id: "run1", path: wtDir, head_sha: git("rev-parse", "HEAD"), idle: true, has_active_worker: false };
    const snapshot = { hygiene_watch: { worktrees: [record] } };
    const args = { repo, worktreePath: wtDir, runId: "run1", receiptOut: receiptPath, dryRun: false, snapshot };
    assert.throws(() => cleanupWorktreeP02({ ...args, worktreePath: repo }), /principal/);
    assert.throws(() => cleanupWorktreeP02({ ...args, dryRun: true, snapshot: { hygiene_watch: { worktrees: [record, record] } } }), /idle/);
    for (const change of [{ idle: false }, { has_active_worker: true }, { head_sha: baseSha }, { run_id: "outro" }]) {
      assert.throws(() => cleanupWorktreeP02({ ...args, snapshot: { hygiene_watch: { worktrees: [{ ...record, ...change }] } } }), /idle/);
    }
    assert.throws(() => cleanupWorktreeP02({ ...args, snapshot: null }), /idle/);
    assert.throws(() => cleanupWorktreeP02({ ...args, receiptOut: null }), /receipt-out/);
    assert.throws(() => cleanupWorktreeP02({ ...args, receiptOut: path.join(wtDir, "recibo.json") }), /fora da worktree/);
    const pending = path.join(wtDir, "pendente.txt");
    writeFileSync(pending, "preservar");
    assert.throws(() => cleanupWorktreeP02(args), /alterações locais/);
    assert.equal(readFileSync(pending, "utf8"), "preservar");
    assert.equal(existsSync(receiptPath), false);
    rmSync(pending);
    writeFileSync(path.join(wtDir, "README.md"), "alterado");
    git("-C", wtDir, "add", "README.md");
    assert.throws(() => cleanupWorktreeP02(args), /alterações locais/);
    git("-C", wtDir, "restore", "--staged", "--worktree", "README.md");
    const input = path.join(wtParent, "estado.json");
    writeFileSync(input, JSON.stringify(snapshot));
    const cmd = ["p02", "--repo", repo, "--worktree", wtDir, "--run-id", "run1", "--input", input];
    assert.equal(runCli(0, ...cmd, "--dry-run", "--receipt-out", receiptPath).worktree_removed, false);
    assert.equal(existsSync(receiptPath), false);
    assert.match(runCli(2, ...cmd, "--execute", "--dry-run", "--receipt-out", receiptPath).error, /Uso/);
    writeFileSync(receiptPath, "preservar");
    assert.match(runCli(2, ...cmd, "--execute", "--receipt-out", receiptPath).error, /Recibo já existente/);
    assert.equal(readFileSync(receiptPath, "utf8"), "preservar");
    rmSync(receiptPath);
    assert.match(runCli(2, ...cmd, "--receipt-out", receiptPath, "--execute", "false").error, /Uso/);
    assert.equal(existsSync(wtDir), true);
    const p02Res = runCli(0, ...cmd, "--receipt-out", receiptPath, "--execute");
    assert.equal(p02Res.worktree_removed, true);
    assert.equal(existsSync(wtDir), false);
    assert.equal(existsSync(receiptPath), true);
    assert.equal(JSON.parse(readFileSync(receiptPath)).head_sha, record.head_sha);
    assert.ok(git("branch", "--list", "aihaus/run1").includes("aihaus/run1"));
  } finally {
    rmSync(wtParent, { recursive: true, force: true, maxRetries: 3 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
  }
});

function p02Fixture(t, ...initArgs) {
  const root = realpathSync.native(tempDir("p02-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, "repo");
  const wt = path.join(root, "Revisor");
  const model = repoTemplate(true, initArgs);
  cpSync(model.dir, repo, { recursive: true });
  const git = gitIn(repo);
  git("worktree", "add", "--detach", wt, "HEAD");
  const record = { run_id: "r", path: wt, head_sha: model.head, idle: true, has_active_worker: false };
  const receiptOut = path.join(root, "recibo.json");
  const args = { repo, worktreePath: wt, runId: "r", receiptOut, dryRun: false, snapshot: { hygiene_watch: { worktrees: [record] } } };
  const clean = (params) => cleanupWorktreeP02({ ...args, ...params });
  return { repo, root, git, wt, record, receiptOut, clean };
}

test("p02: teto cheio, ignorados protegidos, regeneráveis com link e vaga liberada", (t) => {
  const { repo, root, git, wt, receiptOut, clean } = p02Fixture(t);
  for (let i = 1; i <= 3; i++) git("worktree", "add", "--detach", path.join(root, `wt-${i}`), "HEAD");
  const check = () => checkWorktreeCapacity({ repo, worktreePath: root, config: { max_worktrees: 4 }, statfs: () => ({ bavail: 11n, bsize: 1024n ** 3n }) });
  assert.equal(check().reason, "worktree_limit");
  const external = path.join(root, "externo");
  mkdirSync(external);
  writeFileSync(path.join(external, "arquivo"), "preservar");
  for (const name of ["node_modules", "dist", ".cache"]) {
    mkdirSync(path.join(wt, name));
    writeFileSync(path.join(wt, name, "gerado"), "teste");
  }
  symlinkSync(external, path.join(wt, "node_modules", "link"), process.platform === "win32" ? "junction" : "dir");
  for (const name of [".env", "local.db"]) writeFileSync(path.join(wt, name), "local");
  assert.throws(() => clean(), /\.cache\/.*\.env.*local\.db/);
  for (const name of [".env", "local.db"]) rmSync(path.join(wt, name));
  assert.throws(() => clean(), /\.cache/);
  assert.throws(() => clean({ config: { p02_regenerable_dirs: ["../"] } }), /p02_regenerable_dirs/);
  assert.throws(() => clean({ config: { p02_regenerable_dirs: [] } }), /node_modules/);
  const config = { p02_regenerable_dirs: ["node_modules", "dist", ".cache"] };
  const file = path.join(root, "config.json");
  writeFileSync(file, JSON.stringify(config));
  const dry = runCli(0, "p02", "--repo", repo, "--worktree", wt, "--run-id", "r", "--config", file, "--dry-run");
  assert.deepEqual(dry.regenerable_dirs, [".cache/", "dist/", "node_modules/"]);
  rmSync(path.join(wt, ".cache"), { recursive: true });
  assert.equal(clean().worktree_removed, true);
  assert.deepEqual(JSON.parse(readFileSync(receiptOut)).regenerable_dirs, ["dist/", "node_modules/"]);
  assert.equal(readFileSync(path.join(external, "arquivo"), "utf8"), "preservar");
  assert.equal(check().status, "clean");
  assert.equal(check().worktree_count, 3);
});

function guardedRepo(t) {
  const fixture = p02Fixture(t);
  const { wt, root, clean, receiptOut, git } = fixture;
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  initGitRepo(dir)("update-ref", "refs/remotes/origin/main", "HEAD");
  const metadata = git("-C", dir, "rev-parse", "--absolute-git-dir");
  const mark = path.join(root, "marca");
  writeFileSync(path.join(dir, "prova.cjs"), "require('node:fs').writeFileSync(" + JSON.stringify(mark) + ", 'executado')");
  writeFileSync(path.join(dir, ".gitattributes"), "README.md filter=prova\n");
  writeFileSync(path.join(dir, "README.md"), "# Test\n");
  const filter = '[filter "prova"]\n clean = node prova.cjs\n';
  const refuse = (reason) => {
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), (err) => {
        assert.equal(existsSync(mark), false);
        assert.equal(err.code, "p02_nested_repository");
        assert.equal(err.path, "dist");
        assert.ok(!err.message.includes(root));
        assert.match(err.message, reason);
        return true;
      });
      assert.equal(existsSync(receiptOut), false);
    }
  };
  return { ...fixture, dir, metadata, filter, refuse };
}

test("p02: mensagem de configuração omite subseção e valor", (t) => {
  const { metadata, clean } = guardedRepo(t);
  const file = path.join(metadata, "config");
  const original = readFileSync(file, "utf8");
  for (const [section, key] of [["url", "insteadOf"], ["http", "extraHeader"], ["credential", "helper"], ["includeIf", "path"]]) {
    const subsection = section === "includeIf" ? "gitdir:~/reservado/" : "https://teste:reservado@example.invalid";
    writeFileSync(file, original + `[${section} "${subsection}"]\n ${key} = omitido\n`);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => {
      assert.equal(err.code, "p02_nested_repository");
      assert.ok(err.message.endsWith(` — ${section}.*.${key})`.toLowerCase()));
      assert.doesNotMatch(err.message, /reservado|omitido|example|gitdir/i);
      return true;
    });
  }
});

test("p02: gitlink com .git próprio impede qualquer status", (t) => {
  const { wt, dir, refuse, git } = guardedRepo(t);
  const sha = git("-C", dir, "rev-parse", "HEAD");
  git("-C", wt, "update-index", "--add", "--cacheinfo", "160000," + sha + ",dist");
  forbidStatus(t);
  refuse(/submódulo iniciado/);
});

function forbidStatus(t) {
  const original = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    assert.ok(!args.includes("status"), "status antes de conferir o caminho do módulo");
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
}

for (const link of ["grupo/modulo", "grupo"]) {
  test("p02: recusa link ou junção em " + link + " antes do status do submódulo", (t) => {
    const { root, wt, git, clean, receiptOut } = p02Fixture(t);
    git("-C", wt, "update-index", "--add", "--cacheinfo", "160000," + git("rev-parse", "HEAD") + ",grupo/modulo");
    const source = path.join(wt, link);
    const target = path.join(root, "externo");
    mkdirSync(path.dirname(source), { recursive: true });
    mkdirSync(target);
    symlinkSync(target, source, process.platform === "win32" ? "junction" : "dir");
    forbidStatus(t);
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), /p02_nested_repository: grupo\/modulo .*link/);
    }
    assert.equal(existsSync(receiptOut), false);
    assert.ok(existsSync(target));
  });
}

for (const flag of ["skip-worktree", "assume-unchanged"]) {
  test("p02: protege alteração com " + flag + " no índice interno", (t) => {
    const { wt, clean, receiptOut } = p02Fixture(t);
    const dir = path.join(wt, "dist");
    mkdirSync(dir);
    const git = initGitRepo(dir);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("update-index", "--" + flag, "README.md");
    const file = path.join(dir, "README.md");
    writeFileSync(file, "edição");
    assert.equal(git("status", "--porcelain"), "");
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), /p02_nested_repository: dist .*marcas do índice/);
    }
    assert.equal(readFileSync(file, "utf8"), "edição");
    assert.equal(existsSync(receiptOut), false);
  });
}

for (const [name, config] of [
  ["filter.clean", '[filter "prova"]\n clean = node prova.cjs'],
  ["filter.process", '[filter "prova"]\n process = node prova.cjs'],
  ["include.path", "[include]\n path = extra"],
  ["includeIf", '[includeIf "gitdir:**"]\n path = extra'],
  ["core.sshCommand", "[core]\n sshCommand = node prova.cjs"],
  ["core.fsmonitor", "[core]\n fsmonitor = node prova.cjs"],
  ["config.worktree", "[extensions]\n worktreeConfig = true"],
  ["clone parcial", '[remote "origin"]\n promisor = true'],
  ["alternates", ""],
]) {
  test("p02: programa local permanece inativo com " + name, (t) => {
    const { metadata, filter, refuse } = guardedRepo(t);
    writeFileSync(path.join(metadata, "extra"), filter);
    if (name === "config.worktree") writeFileSync(path.join(metadata, "config.worktree"), filter);
    if (name === "alternates") writeFileSync(path.join(metadata, "objects", "info", "alternates"), "outro\n");
    appendFileSync(path.join(metadata, "config"), config + "\n");
    refuse(/configuração não aceita/);
  });
}

for (const kind of ["gitdir", "commondir", "UNC", "junção .git", "junção intermediária", "core.worktree"]) {
  test("p02: destino externo recusado antes de consultar " + kind, (t) => {
    const { root, dir, metadata, filter, refuse, repo } = guardedRepo(t);
    const target = path.join(repo, ".git");
    appendFileSync(path.join(target, "config"), filter);
    const link = (from, to) => symlinkSync(to, from, process.platform === "win32" ? "junction" : "dir");
    if (kind === "commondir") writeFileSync(path.join(metadata, "commondir"), target + "\n");
    else if (kind === "core.worktree") appendFileSync(path.join(metadata, "config"), "[core]\n worktree = ../../..\n");
    else {
      rmSync(metadata, { recursive: true, force: true });
      if (kind === "junção .git") link(metadata, target);
      else {
        const alias = path.join(dir, "link");
        if (kind === "junção intermediária") link(alias, root);
        const dest = kind === "UNC" ? "//host.invalid/share" : kind === "gitdir" ? target : "link/repo/.git";
        writeFileSync(metadata, "gitdir: " + dest + "\n");
      }
    }
    refuse(/destino externo/);
  });
}

test("p02: protege commit exclusivo de referência própria sem reflog", (t) => {
  const { wt, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  const git = initGitRepo(dir);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const sha = git("commit-tree", "HEAD^{tree}", "-m", "local");
  const ref = "refs/wip/" + "a".repeat(135) + "/" + "b".repeat(135) + "/t";
  git("-c", "core.longpaths=true", "update-ref", ref, sha);
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /dist.*commit/);
  git("update-ref", "refs/remotes/origin/publicado", sha);
  assert.equal(clean().worktree_removed, true);
});

test("p02: referências próprias com blob e árvore bloqueiam a limpeza", (t) => {
  const { wt, clean, receiptOut } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  const git = initGitRepo(dir);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const object of ["HEAD:README.md", "HEAD^{tree}"]) {
    git("update-ref", "refs/wip/material", git("rev-parse", object));
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /dist.*referência própria.*commit/);
    assert.equal(existsSync(receiptOut), false);
  }
});

test("p02: bare sem HEAD versionado dentro de clone ignorado protege commit local", (t) => {
  const { repo, wt, git, clean } = p02Fixture(t);
  const clone = path.join(wt, "dist");
  git("clone", "--no-hardlinks", repo, clone);
  git("clone", "--bare", "--no-hardlinks", repo, path.join(clone, "dist", "amostra"));
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /dist\/dist\/amostra.*commit/);
});

test("p02: amostra bare usa caminho literal e recusa gitlink mesmo vazio", (t) => {
  const { wt, repo, git, clean, record } = p02Fixture(t);
  const dir = "amostra[1]";
  git("clone", "--bare", "--no-hardlinks", repo, path.join(wt, dir));
  git("-C", wt, "--literal-pathspecs", "add", dir);
  function commit() {
    git("-C", wt, "commit", "-m", "amostra");
    record.head_sha = git("-C", wt, "rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/amostra", record.head_sha);
  }
  commit();
  const other = path.join(wt, "amostra1");
  writeFileSync(other, "fora da amostra");
  assert.doesNotThrow(() => inspectNestedRepositories(wt));
  rmSync(other);
  assert.equal(clean({ dryRun: true }).ok, true);
  git("-C", wt, "update-index", "--add", "--cacheinfo", "160000," + record.head_sha + "," + dir + "/filho");
  mkdirSync(path.join(wt, dir, "filho"));
  commit();
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /amostra\[1\].*submódulo/);
});

test("p02: aceita bare inteiramente versionado e protege conteúdo adicional ou alterado", (t) => {
  const { wt, git, repo, clean, record } = p02Fixture(t);
  const dir = path.join(wt, "amostra");
  git("clone", "--bare", "--no-hardlinks", repo, dir);
  git("-C", wt, "add", "amostra");
  git("-C", wt, "commit", "-m", "amostra");
  record.head_sha = git("-C", wt, "rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/amostra", record.head_sha);
  assert.equal(clean({ dryRun: true }).ok, true);
  const extra = path.join(dir, ".env");
  writeFileSync(extra, "novo");
  assert.throws(() => clean(), /amostra.*commit/);
  rmSync(extra);
  appendFileSync(path.join(dir, "config"), "# edição\n");
  assert.throws(() => clean(), /amostra.*config/);
  git("-C", wt, "restore", "amostra/config");
  assert.equal(clean().worktree_removed, true);
});

test("p02: referência própria com tag anotada exige commit publicado", (t) => {
  const { wt, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  const git = initGitRepo(dir);
  const sha = git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "versão");
  git("tag", "-a", "-m", "versão", "versao", sha);
  git("update-ref", "refs/wip/versao", "refs/tags/versao");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.throws(() => clean({ dryRun: true }), /commit sem referência remota/);
  git("update-ref", "refs/remotes/origin/main", sha);
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(clean().worktree_removed, true);
});

for (const kind of ["anotada", "leve"]) {
  test("p02: tag " + kind + " com objeto ausente tem diagnóstico próprio", (t) => {
    const { wt, clean, receiptOut } = p02Fixture(t);
    const dir = path.join(wt, "dist");
    mkdirSync(dir);
    const git = initGitRepo(dir);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const sha = git("commit-tree", "HEAD^{tree}", "-m", "versão");
    if (kind === "anotada") git("tag", "-a", "-m", "versão", "versao", sha);
    else git("tag", "versao", sha);
    rmSync(path.join(dir, ".git", "objects", sha.slice(0, 2), sha.slice(2)));
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /tag.*objeto ausente/);
    assert.equal(existsSync(receiptOut), false);
  });
}

test("p02: tags isoladas não impedem a limpeza de um clone publicado", (t) => {
  const { wt, repo, git, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  git("clone", "--no-hardlinks", repo, dir);
  const tagOnly = git("commit-tree", "HEAD^{tree}", "-m", "versão");
  git("-C", dir, "fetch", repo, tagOnly + ":refs/tags/versao");
  assert.equal(clean().worktree_removed, true);
});

test("p02: encontra repositório bare, metadados de módulo e .git em diretório rastreado", (t) => {
  const { wt, git, repo, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  git("clone", "--bare", "--no-hardlinks", repo, dir);
  assert.throws(() => clean(), /dist.*commit/);
  git("-C", dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  assert.equal(clean({ dryRun: true }).ok, true);
  rmSync(dir, { recursive: true, force: true });
  git("clone", "--no-hardlinks", repo, dir);
  const module = path.join(dir, ".git", "modules", "pacote");
  git("clone", "--bare", "--no-hardlinks", repo, module);
  assert.throws(() => clean(), /dist.*submódulo/);
  git("-C", module, "update-ref", "refs/remotes/origin/main", "HEAD");
  assert.throws(() => clean({ dryRun: true }), /dist.*submódulo/);
  rmSync(module, { recursive: true, force: true });
  assert.equal(clean({ dryRun: true }).ok, true);
  mkdirSync(path.join(wt, "extra", ".git"));
  assert.throws(() => clean(), /extra.*inválido/);
  git("-C", path.join(wt, "extra"), "init");
  git("-C", path.join(wt, "extra"), "add", "sparse");
  assert.throws(() => clean(), /extra.*alterações/);
});

test("p02: interrompe a busca na primeira falha do Git e mantém a conferência de dono", (t) => {
  const { wt, repo, git, clean } = p02Fixture(t);
  const dirs = ["dist", "node_modules"].map((name) => path.join(wt, name));
  for (const dir of dirs) git("clone", "--no-hardlinks", repo, dir);
  const original = childProcess.spawnSync;
  const calls = [];
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (!dirs.includes(args[1])) return original(cmd, args, opts);
    calls.push({ args, env: opts.env });
    return { status: calls.length === 3 ? 0 : 1, stderr: calls.length === 2 ? "dubious ownership" : "erro",
      stdout: path.join(args[1], ".git") };
  });
  syncBuiltinESMExports();
  assert.throws(() => clean({ dryRun: true }), /repositório inválido/);
  assert.equal(calls.length, 1);
  assert.throws(() => clean(), /sem permissão/);
  assert.equal(calls.length, 2);
  assert.throws(() => clean(), /repositório inválido/);
  assert.equal(calls.length, 3);
  for (const { args, env } of calls) {
    assert.ok(args.includes("rev-parse") && !args.some((a) => a.startsWith("--git-dir")));
    assert.ok(args.includes("core.hooksPath=/dev/null") && args.includes("protocol.allow=never"));
    assert.equal(env.GIT_NO_LAZY_FETCH, "1");
    assert.equal(env.GIT_TERMINAL_PROMPT, "0");
    assert.equal(env.GIT_ALLOW_PROTOCOL, "");
  }
});

test("p02: protege ignorados e não rastreados em caminhos longos", (t) => {
  const { wt, clean, receiptOut } = p02Fixture(t);
  for (const [length, name] of [[227, ".env"], [257, ".env"], [277, ".env"], [307, ".env"], [307, "local"]]) {
    const rel = "a".repeat(140) + "/" + "b".repeat(length - 142 - name.length) + "/" + name;
    assert.equal(rel.length, length);
    const file = path.join(wt, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "preservar");
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), (err) => err.message.endsWith(rel.slice(0, 100) + "…" + rel.slice(-99)), rel);
      assert.equal(readFileSync(file, "utf8"), "preservar");
      assert.equal(existsSync(receiptOut), false);
    }
    rmSync(file);
  }
});

for (const type of ["pasta", "configuração"]) {
  test("p02: índice defasado não aciona post-index-change por " + type, (t) => {
    const { root, wt, git, clean } = p02Fixture(t);
    const mark = path.join(root, "marca");
    const hook = path.join(root, "post-index-change").replaceAll("\\", "/");
    writeFileSync(hook, "#!/bin/sh\necho prova > \"$(dirname \"$0\")/marca\"\n", { mode: 0o755 });
    if (type === "pasta") git("config", "core.hooksPath", root.replaceAll("\\", "/"));
    else {
      git("config", "hook.prova.event", "post-index-change");
      git("config", "hook.prova.command", '"' + hook + '"');
      if (spawnSync("git", ["-C", wt, "hook", "list", "post-index-change"]).status !== 0) {
        return t.skip("Git sem suporte a hooks por configuração");
      }
    }
    const file = path.join(wt, "README.md");
    utimesSync(file, 100, 100);
    git("-C", wt, "status", "--porcelain");
    assert.ok(existsSync(mark));
    rmSync(mark);
    utimesSync(file, 200, 200);
    const index = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "index");
    const before = readFileSync(index);
    assert.equal(clean({ dryRun: true }).ok, true);
    assert.deepEqual(readFileSync(index), before);
    assert.equal(existsSync(mark), false);
    assert.equal(clean().worktree_removed, true);
    assert.equal(existsSync(mark), false);
  });
}

for (const type of ["filtro local", "Git LFS"]) {
  test("p02: simulação preserva a árvore e o índice com " + type, (t) => {
    const { root, wt, git, clean, record } = p02Fixture(t);
    const file = path.join(wt, "dados.bin");
    const hooks = path.join(root, "hooks").replaceAll("\\", "/");
    if (type === "Git LFS") {
      if (spawnSync("git", ["-C", wt, "lfs", "version"]).status !== 0) return t.skip("Git LFS indisponível");
      git("lfs", "install", "--local", "--skip-repo");
      writeFileSync(path.join(wt, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    } else {
      const script = path.join(root, "filtro.cjs").replaceAll("\\", "/");
      writeFileSync(script, [
        "const fs = require('node:fs');",
        "const dir = require('node:child_process').execFileSync('git', ['config', 'core.hooksPath'], {encoding:'utf8'}).trim();",
        "const dest = dir === '/dev/null' ? 'dev/null' : dir;",
        "fs.mkdirSync(dest, {recursive:true});",
        "fs.writeFileSync(dest + '/marca', 'prova');",
        "process.stdout.write(fs.readFileSync(0));",
      ].join("\n"));
      git("config", "core.hooksPath", hooks);
      git("config", "filter.local.clean", 'node "' + script + '"');
      writeFileSync(path.join(wt, ".gitattributes"), "*.bin filter=local -text\n");
    }
    writeFileSync(file, "dados");
    git("-C", wt, "add", ".gitattributes", "dados.bin");
    git("-C", wt, "commit", "-m", "dados");
    record.head_sha = git("-C", wt, "rev-parse", "HEAD");
    git("branch", "dados", record.head_sha);
    if (type === "filtro local") rmSync(path.join(hooks, "marca"));
    else assert.match(git("-C", wt, "show", "HEAD:dados.bin"), /oid sha256:/);
    utimesSync(file, 100, 100);
    const index = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "index");
    const snapshot = () => [readFileSync(index), ...readdirSync(wt, { recursive: true, withFileTypes: true })
      .map((entry) => [entry.name, entry.isFile() && readFileSync(path.join(entry.parentPath, entry.name))])];
    const before = snapshot();
    assert.equal(clean({ dryRun: true }).ok, true);
    assert.deepEqual(snapshot(), before);
    if (type === "filtro local") assert.ok(existsSync(path.join(hooks, "marca")));
    assert.equal(clean().worktree_removed, true);
  });
}

test("p02: simulação e execução preservam o aviso do status ao reler o índice", (t) => {
  const { git, wt, clean, receiptOut } = p02Fixture(t);
  git("config", "filter.aviso.clean", "echo aviso-do-filtro >&2; cat");
  writeFileSync(path.join(git("-C", wt, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "attributes"), "README.md filter=aviso\n");
  utimesSync(path.join(wt, "README.md"), 100, 100);
  const index = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "index");
  const before = readFileSync(index);
  for (const dryRun of [true, false]) {
    assert.throws(() => clean({ dryRun }), /conferência incompleta.*aviso-do-filtro/);
    assert.deepEqual(readFileSync(index), before);
    assert.equal(existsSync(receiptOut), false);
  }
});

test("p02: aviso do status com saída zero impede a remoção", (t) => {
  const { clean, receiptOut, wt } = p02Fixture(t);
  const original = childProcess.spawnSync;
  let warning = "av\0i\x1bso:\t" + "x".repeat(250) + "\r\nsegunda linha";
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (args.includes("status")) return { status: 0, stdout: "", stderr: warning };
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => {
    assert.match(err.message, /conferência incompleta.*aviso:x+…x+$/);
    assert.doesNotMatch(err.message, /\p{Cc}/u);
    return true;
  });
  warning = "av\u202ei\u2028s\u2029o\nsegunda linha";
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /conferência incompleta.*avi s o$/);
  assert.equal(existsSync(receiptOut), false);
  assert.ok(existsSync(wt));
});

for (const name of ["extra", "extra/in\u202eterna"]) {
  test("p02: recusa junção ou link em pasta rastreada com conteúdo idêntico em " + name.replace("\u202e", ""), (t) => {
    const { root, wt, git, clean, record, receiptOut } = p02Fixture(t);
    const source = path.join(wt, name);
    if (name !== "extra") {
      mkdirSync(source);
      git("-C", wt, "mv", "extra/sparse", name + "/sparse");
      git("-C", wt, "commit", "-m", "pasta interna");
      record.head_sha = git("-C", wt, "rev-parse", "HEAD");
      git("branch", "interna", record.head_sha);
    }
    const target = path.join(root, "externo");
    cpSync(source, target, { recursive: true });
    rmSync(source, { recursive: true });
    symlinkSync(target, source, process.platform === "win32" ? "junction" : "dir");
    forbidStatus(t);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), name === "extra" ? /extra.*link/ : /extra\/interna é link/);
    assert.equal(readFileSync(path.join(target, "sparse"), "utf8"), "original");
    assert.equal(existsSync(receiptOut), false);
  });
}

test("p02: nome do repositório interno é filtrado na mensagem", (t) => {
  const { repo, wt, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist", "pa\u202ecote");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, ".git"), "inválido");
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /p02_nested_repository: dist\/pacote /);
  assert.equal(runCli(2, "p02", "--repo", repo, "--worktree", wt, "--run-id", "r").path, "dist/pacote");
});

test("p02: recusa caminhos indiretos no registro e confere commondir antes do estado", (t) => {
  const { wt, repo, root, git, clean, receiptOut } = p02Fixture(t);
  const dir = git("-C", wt, "rev-parse", "--absolute-git-dir");
  const file = path.join(root, "estado.json");
  writeFileSync(file, "{}");
  for (const [name, value] of [
    ["gitdir", path.join(wt, "extra") + "/../.git"],
    ["commondir", path.join(repo, ".git", "objects") + "/.."],
    ["commondir", root],
  ]) {
    const target = path.join(dir, name);
    const original = readFileSync(target);
    writeFileSync(target, value + "\n");
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun, snapshotFile: file }), /diretório Git.*registro/);
    }
    writeFileSync(target, original);
  }
  assert.equal(existsSync(receiptOut), false);
});

test("p02: configuração própria é conferida antes da primeira consulta ao alvo", (t) => {
  const { root, wt, git, clean, receiptOut } = p02Fixture(t);
  const mark = path.join(root, "marca");
  const monitor = path.join(root, "monitor.cjs");
  writeFileSync(monitor, "require('node:fs').writeFileSync(" + JSON.stringify(mark) + ", 'executado')");
  git("config", "extensions.worktreeConfig", "true");
  const file = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "config.worktree");
  const original = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    assert.notEqual(args[1], wt, "consulta antecipada à worktree");
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  for (const [key, value, label = key.toLowerCase()] of [
    ["core.fsmonitor", 'node "' + monitor.replaceAll("\\", "/") + '"'],
    ["core.hooksPath", root], ["core.worktree", root], ["log.showSignature", "true"],
    ["gpg.program", monitor], ["filter.reservado.clean", "node omitido", "filter.*.clean"],
    ["includeIf.gitdir:reservado.path", "omitido", "includeif.*.path"],
  ]) {
    writeFileSync(file, "[core]\n sparseCheckout = false\n");
    git("config", "--file", file, key, value);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => {
      assert.match(err.message, /config\.worktree/);
      assert.ok(err.message.endsWith(label), err.message);
      assert.doesNotMatch(err.message, /reservado|omitido|monitor\.cjs/);
      assert.ok(!err.message.includes(root));
      return true;
    });
    assert.equal(existsSync(mark), false);
    assert.equal(existsSync(receiptOut), false);
  }
  writeFileSync(file, "[inválida\n omitido");
  assert.throws(() => clean(), /config\.worktree/);
  for (const contents of ["# comentário\0\n", "#" + "a".repeat(1024 * 1024)]) {
    writeFileSync(file, contents);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /config\.worktree inválido/);
  }
  rmSync(file);
  mkdirSync(file);
  assert.throws(() => clean(), /config\.worktree/);
});

for (const key of ["core.sparseCheckout", "core.sparseCheckoutCone", "index.sparse"]) {
  test("p02: valida cada valor booleano de " + key + " antes de consultar o alvo", (t) => {
    const { wt, git, clean, receiptOut } = p02Fixture(t);
    git("config", "extensions.worktreeConfig", "true");
    const file = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "config.worktree");
    git("config", "--file", file, key, "reservado\n\u202eomitido");
    git("config", "--file", file, "--add", key, "false");
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => {
      assert.match(err.message, /config\.worktree/);
      assert.ok(err.message.toLowerCase().includes(key.toLowerCase()));
      assert.doesNotMatch(err.message, /reservado|omitido|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      return true;
    });
    assert.equal(existsSync(receiptOut), false);
    git("config", "--file", file, "--replace-all", key, "yes");
    assert.equal(clean({ dryRun: true }).ok, true);
  });
}

test("p02: respeita a extensão de configuração da worktree e aceita core.bare falso", (t) => {
  const { wt, git, clean } = p02Fixture(t);
  const file = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "config.worktree");
  writeFileSync(file, "[local]\n chave = teste\n");
  assert.equal(clean({ dryRun: true }).ok, true);
  git("config", "extensions.worktreeConfig", "false");
  assert.equal(clean({ dryRun: true }).ok, true);
  git("config", "extensions.worktreeConfig", "true");
  assert.throws(() => clean(), /config\.worktree.*local\.chave/);
  writeFileSync(file, "[core]\n bare = true\n");
  assert.throws(() => clean(), /config\.worktree.*core\.bare/);
  appendFileSync(file, " bare = false\n");
  assert.throws(() => clean(), /config\.worktree.*core\.bare/);
  writeFileSync(file, "[core]\n bare = false\n");
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(clean().worktree_removed, true);
});

test("p02: consultas e remoção ignoram hooks, monitor e assinatura do repositório", (t) => {
  const { root, wt, git, clean, record } = p02Fixture(t);
  const mark = path.join(root, "marca");
  const program = path.join(root, "post-index-change").replaceAll("\\", "/");
  writeFileSync(program, "#!/bin/sh\necho prova > \"$(dirname \"$0\")/marca\"\n", { mode: 0o755 });
  const commit = path.join(root, "commit");
  writeFileSync(commit, git("cat-file", "commit", "HEAD").replace("\n\n",
    "\ngpgsig -----BEGIN PGP SIGNATURE-----\n prova\n -----END PGP SIGNATURE-----\n\n") + "\n");
  record.head_sha = git("hash-object", "-t", "commit", "-w", commit);
  git("-C", wt, "update-ref", "HEAD", record.head_sha);
  git("branch", "revisada", record.head_sha);
  git("config", "log.showSignature", "true");
  git("config", "gpg.program", program);
  git("-C", wt, "reflog", "show", "--format=%H", "HEAD");
  assert.ok(existsSync(mark));
  rmSync(mark);
  git("config", "core.hooksPath", root.replaceAll("\\", "/"));
  git("-C", wt, "update-index", "--force-write-index");
  assert.ok(existsSync(mark));
  rmSync(mark);
  git("config", "core.fsmonitor", '"' + program + '"');
  git("-C", wt, "--no-optional-locks", "status", "--porcelain");
  assert.ok(existsSync(mark));
  rmSync(mark);
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(existsSync(mark), false);
  assert.equal(clean().worktree_removed, true);
  assert.equal(existsSync(mark), false);
  assert.equal(git("config", "log.showSignature"), "true");
  assert.equal(git("config", "core.hooksPath"), root.replaceAll("\\", "/"));
});

test("p02: recusa .git trocado antes de consultar a worktree", (t) => {
  const { repo, root, wt, git, clean, receiptOut } = p02Fixture(t);
  const other = path.join(root, "outro");
  mkdirSync(other);
  const local = initGitRepo(other);
  const mark = path.join(root, "marca");
  const monitor = path.join(root, "monitor.cjs");
  writeFileSync(monitor, "require('node:fs').writeFileSync(" + JSON.stringify(mark) + ", 'executado')");
  local("config", "core.fsmonitor", 'node "' + monitor.replaceAll("\\", "/") + '"');
  local("status", "--porcelain");
  assert.ok(existsSync(mark));
  rmSync(mark);
  const sibling = path.join(root, "vizinha");
  git("worktree", "add", "--detach", sibling);
  const registered = git("-C", wt, "rev-parse", "--absolute-git-dir");
  writeFileSync(path.join(other, ".git", "gitdir"), path.join(wt, ".git") + "\n");
  // Até com gitdir e commondir corretos, um registro fora de worktrees/ é inválido.
  const outside = path.join(root, "fora");
  cpSync(registered, outside, { recursive: true });
  writeFileSync(path.join(outside, "commondir"), path.join(repo, ".git") + "\n");
  const targets = [path.join(other, ".git"), outside, git("-C", sibling, "rev-parse", "--absolute-git-dir")];
  const original = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let queried = false;
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (args[1] === wt) queried = true;
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  for (const target of [...targets, registered]) {
    rmSync(path.join(wt, ".git"));
    writeFileSync(path.join(wt, ".git"), "gitdir: " + target + "\n");
    if (target === registered) writeFileSync(path.join(registered, "commondir"), targets[0] + "\n");
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), /diretório Git.*registro/);
      assert.equal(queried, false);
      assert.equal(existsSync(mark), false);
      assert.equal(existsSync(receiptOut), false);
    }
  }
});

test("p02: remove arquivo regenerável com caminho acima de 260 caracteres", (t) => {
  const { wt, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist", "a".repeat(130), "b".repeat(130));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "gerado"), "ok");
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(clean().worktree_removed, true);
});

test("p02: repositório com caminho longo é conferido ou recebe orientação", (t) => {
  const { wt, repo, root, git, clean } = p02Fixture(t);
  const source = path.join(root, "copia");
  git("clone", "--no-hardlinks", repo, source);
  const dir = path.join(wt, "dist", "a".repeat(130), "b".repeat(130));
  cpSync(source, dir, { recursive: true });
  try {
    assert.equal(clean({ dryRun: true }).ok, true);
  } catch (err) {
    assert.equal(err.code, "p02_nested_repository");
    assert.match(err.message, /caminho longo demais.*Encurte/);
  }
});

test("p02: prazo total da busca vale mesmo sem comandos Git", (t) => {
  const dir = tempDir("prazo-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "dist", "pacote"), { recursive: true });
  let now = 0;
  const clock = t.mock.method(performance, "now", () => now += 10000);
  try {
    assert.throws(() => inspectNestedRepositories(dir), /p02_nested_repository.*prazo esgotado/);
  } finally {
    clock.mock.restore();
  }
});

for (const marker of [".git", "commondir"]) {
  test("p02: submódulo interno com UNC em " + marker + " bloqueia antes de abrir o pai", (t) => {
    const { repo, wt, git, clean, receiptOut } = p02Fixture(t);
    const dir = path.join(wt, "dist");
    git("clone", "--no-hardlinks", repo, dir);
    const child = path.join(dir, "modulo");
    git("-C", dir, "update-index", "--add", "--cacheinfo", "160000," + git("rev-parse", "HEAD") + ",modulo");
    mkdirSync(child);
    if (marker === ".git") {
      writeFileSync(path.join(dir, ".gitmodules"), '[submodule "modulo"]\n path = modulo\n');
      writeFileSync(path.join(child, ".git"), "gitdir: //host.invalid/share\n");
    } else {
      const meta = path.join(dir, ".git", "modules", "modulo");
      mkdirSync(meta, { recursive: true });
      writeFileSync(path.join(child, ".git"), "gitdir: ../.git/modules/modulo\n");
      writeFileSync(path.join(meta, "commondir"), "//host.invalid/share\n");
    }
    const original = childProcess.spawnSync;
    const calls = [];
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
      if (args[1] === dir || args[1].startsWith(dir + path.sep)) {
        calls.push(args);
        return { status: 1 };
      }
      return original(cmd, args, opts);
    });
    syncBuiltinESMExports();
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /dist.*submódulo/);
    assert.deepEqual(calls, []);
    assert.equal(existsSync(receiptOut), false);
  });
}

test("p02: submódulo no índice ou só em HEAD impede o status do repositório interno", (t) => {
  const { wt, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  const git = initGitRepo(dir);
  const child = path.join(dir, "modulo");
  const original = childProcess.spawnSync;
  let statuses = 0;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (args[1] === dir && args.includes("status")) statuses++;
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  git("update-index", "--add", "--cacheinfo", "160000," + git("rev-parse", "HEAD") + ",modulo");
  writeFileSync(child, "local");
  assert.throws(() => clean(), /dist.*submódulo/);
  rmSync(child);
  mkdirSync(child);
  writeFileSync(path.join(child, "local"), "novo");
  assert.throws(() => clean({ dryRun: true }), /dist.*submódulo/);
  git("commit", "-m", "módulo");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("update-index", "--force-remove", "modulo");
  assert.throws(() => clean(), /dist.*submódulo/);
  assert.equal(statuses, 0);
});

test("p02: guia orienta a conferência antes de qualquer remoção manual", () => {
  const guide = readFileSync(path.join(STUDIO_ROOT, "docs/ROUTINES-AND-GOVERNANCE.md"), "utf8");
  const section = guide.split("### Limpeza por rodada com p02")[1].split("\n###")[0];
  assert.match(section, /extensions\.worktreeConfig.*core\.bare=false.*config\.worktree/);
  assert.match(section, /refs\/worktree\/\*.*refs\/bisect\/\*.*refs\/rewritten\/\*.*Além do reflog de HEAD, .*confere apenas os reflogs das referências dessas três pastas/);
  assert.match(section, /nunca iniciado precisa existir e estar vazia/);
  assert.match(section, /Antes de entrar.*links ou junções.*destino do arquivo `\.git`.*configuração do módulo.*git -c core\.fsmonitor=false status --ignored --ignore-submodules=all.*dentro de cada módulo/);
  assert.match(section, /Nunca force.*--force.*destrutiva.*autorização.*política de autonomia/);
});

function moduleWarning(reason) {
  return (err) => {
    const [beforeForce] = err.message.split("--force");
    assert.match(beforeForce, reason);
    assert.match(beforeForce, /limpeza parou aqui e não conferiu o restante da worktree.*Preserve o trabalho/);
    assert.match(beforeForce, /Confira a worktree inteira e cada módulo.*deinit.*links.*antes de entrar.*destino do arquivo \.git.*configuração do módulo.*arquivos.*ignorados.*git -c core\.fsmonitor=false status --ignored --ignore-submodules=all.*commits e outros repositórios/);
    assert.match(beforeForce, /git worktree remove comum recusa/);
    assert.match(err.message, /Nunca force.*--force.*destrutiva.*autorização.*política.*apaga tudo o que estiver na pasta.*não publicado/);
    return true;
  };
}

test("p02: recusa módulo iniciado antes de qualquer status, inclusive com módulo aninhado", (t) => {
  const { repo, root, wt, git, clean, record, receiptOut } = p02Fixture(t);
  const parent = path.join(root, "pai");
  git("clone", repo, parent);
  git("-C", parent, "-c", "protocol.file.allow=always", "submodule", "add", repo, "filho");
  git("-C", parent, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "filho");
  git("-C", wt, "-c", "protocol.file.allow=always", "submodule", "add", parent, "modulo");
  git("-C", wt, "commit", "-m", "módulo");
  record.head_sha = git("-C", wt, "rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/auxiliar", record.head_sha);
  forbidStatus(t);
  for (const linked of [false, true]) {
    if (linked) {
      const child = path.join(wt, "modulo", "filho");
      rmSync(child, { recursive: true });
      symlinkSync(repo, child, process.platform === "win32" ? "junction" : "dir");
    }
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), moduleWarning(/modulo .*submódulo iniciado/));
      assert.equal(existsSync(receiptOut), false);
    }
  }
});

test("p02: metadados restantes após desativar o módulo ainda impedem a remoção", (t) => {
  const { wt, git, clean } = p02Fixture(t);
  mkdirSync(path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "modules"));
  forbidStatus(t);
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), moduleWarning(/metadados de submódulos/));
});

test("p02: módulo registrado e nunca iniciado permite simulação e remoção", (t) => {
  const { wt, git, clean, record } = p02Fixture(t);
  git("-C", wt, "update-index", "--add", "--cacheinfo", "160000," + record.head_sha + ",modulo");
  writeFileSync(path.join(wt, ".gitmodules"), '[submodule "modulo"]\n path = modulo\n url = ../repo\n');
  git("-C", wt, "add", ".gitmodules");
  git("-C", wt, "commit", "-m", "módulo");
  record.head_sha = git("-C", wt, "rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/modulo", record.head_sha);
  const module = path.join(wt, "modulo");
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /alterações locais.*modulo/);
  writeFileSync(module, "preservar");
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /modulo .*conteúdo no lugar do submódulo/);
  assert.equal(readFileSync(module, "utf8"), "preservar");
  rmSync(module);
  mkdirSync(module);
  const file = path.join(module, ".env");
  writeFileSync(file, "preservar");
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /modulo .*conteúdo/);
  assert.equal(readFileSync(file, "utf8"), "preservar");
  rmSync(file);
  const link = path.join(module, "atalho");
  symlinkSync(path.join(wt, "extra"), link, process.platform === "win32" ? "junction" : "dir");
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /modulo .*conteúdo/);
  rmSync(link);
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(clean().worktree_removed, true);
});

test("p02: clone com pushurl, identidade, longpaths e branch com acento aceita só chaves conhecidas", (t) => {
  const { wt, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  const git = initGitRepo(dir);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("config", "core.longpaths", "true");
  git("config", "remote.origin.pushurl", "origem");
  git("config", "branch.correção/#12.vscode-merge-base", "origin/main");
  git("config", "branch.correção/#12.remote", "origin");
  assert.equal(clean({ dryRun: true }).ok, true);
  git("config", "local.teste", "conteudo-privado");
  assert.throws(() => clean(), (err) => err.message.includes("local.teste") && !err.message.includes("conteudo-privado"));
});

test("p02: repositório vazio é descartável e branch sem reflog continua protegida", (t) => {
  const { wt, clean, git } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  git("init", "-b", "main", dir);
  assert.equal(clean({ dryRun: true }).ok, true);
  const local = initGitRepo(dir);
  local("update-ref", "refs/remotes/origin/main", "HEAD");
  const sha = local("commit-tree", "HEAD^{tree}", "-m", "isolado");
  local("-c", "core.logAllRefUpdates=false", "update-ref", "refs/heads/extra", sha);
  assert.equal(existsSync(path.join(dir, ".git", "logs", "refs", "heads", "extra")), false);
  assert.throws(() => clean(), /dist.*commit/);
  local("update-ref", "refs/remotes/origin/extra", sha);
  assert.equal(clean().worktree_removed, true);
});

test("p02: repositório interno exige referências remotas, árvore limpa e ausência de stash", (t) => {
  const { wt, clean, receiptOut, repo } = p02Fixture(t);
  const rel = "node_modules/grupo/pacote";
  const dir = path.join(wt, rel);
  mkdirSync(dir, { recursive: true });
  const git = initGitRepo(dir);
  const blocked = (reason) => {
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), (err) =>
        err.code === "p02_nested_repository" && err.message.includes(rel) && err.message.includes(reason));
    }
    assert.equal(existsSync(receiptOut), false);
  };
  blocked("commit");
  const cli = runCli(2, "p02", "--repo", repo, "--worktree", wt, "--run-id", "r", "--dry-run");
  assert.equal(cli.code, "p02_nested_repository");
  assert.equal(cli.path, rel);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const readme = path.join(dir, "README.md");
  writeFileSync(readme, "edição");
  blocked("alterações");
  git("add", ".");
  blocked("alterações");
  git("restore", "--staged", "--worktree", "README.md");
  const local = path.join(dir, "local");
  writeFileSync(local, "novo");
  blocked("alterações");
  rmSync(local);
  git("switch", "-c", "outra");
  git("commit", "--allow-empty", "-m", "outro");
  git("switch", "main");
  blocked("commit");
  git("update-ref", "refs/remotes/origin/outra", "outra");
  assert.equal(clean({ dryRun: true }).ok, true);
  git("switch", "--detach");
  git("commit", "--allow-empty", "-m", "isolado");
  const detached = git("rev-parse", "HEAD");
  git("switch", "main");
  blocked("commit");
  git("update-ref", "refs/remotes/origin/isolado", detached);
  writeFileSync(readme, "edição");
  git("stash", "push");
  git("update-ref", "refs/remotes/origin/reserva", "refs/stash");
  blocked("stash");
});

test("p02: repositório interno com arquivo .git e link externo", (t) => {
  const { root, wt, clean } = p02Fixture(t);
  const external = path.join(root, "origem");
  mkdirSync(external);
  const source = path.join(wt, "dist", "origem");
  mkdirSync(source, { recursive: true });
  const git = initGitRepo(source);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const dir = path.join(wt, "dist", "modulo");
  git("worktree", "add", "--detach", dir, "HEAD");
  const gitDir = git("-C", dir, "rev-parse", "--absolute-git-dir");
  assert.equal(path.relative(path.join(source, ".git"), path.resolve(gitDir, readFileSync(path.join(gitDir, "commondir"), "utf8").trim())), "");
  symlinkSync(external, path.join(wt, "dist", "link"), process.platform === "win32" ? "junction" : "dir");
  writeFileSync(path.join(external, "extra"), "preservar");
  writeFileSync(path.join(dir, "local"), "novo");
  assert.throws(() => clean(), /p02_nested_repository.*dist\/modulo/);
  rmSync(path.join(dir, "local"));
  assert.equal(clean({ dryRun: true }).ok, true);
  const marker = path.join(wt, "dist", ".git");
  writeFileSync(marker, "inválido");
  assert.throws(() => clean(), /p02_nested_repository.*dist.*inválido/);
  rmSync(marker);
  assert.equal(clean().worktree_removed, true);
  assert.equal(readFileSync(path.join(external, "extra"), "utf8"), "preservar");
});

test("p02: repositório interno sem tempo para concluir a busca impede a remoção", (t) => {
  const { wt, clean, receiptOut } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  initGitRepo(dir);
  let timeout, code = "ETIMEDOUT";
  const spawnGit = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (args.includes(dir)) {
      timeout = opts.timeout;
      return { status: null, error: Object.assign(new Error(), { code }) };
    }
    return spawnGit(cmd, args, opts);
  });
  syncBuiltinESMExports();
  assert.throws(() => clean(), /p02_nested_repository.*dist.*prazo/);
  assert.ok(timeout > 0 && timeout <= 30000);
  code = "ENAMETOOLONG";
  assert.throws(() => clean({ dryRun: true }), /dist.*caminho longo demais.*Encurte/);
  assert.equal(existsSync(receiptOut), false);
});

test("p02: HEAD solto, reflog exclusivo e preservação por referência remota", (t) => {
  const { wt, git, clean, record } = p02Fixture(t);
  const base = record.head_sha;
  git("-C", wt, "commit", "--allow-empty", "-m", "isolado");
  const solo = git("-C", wt, "rev-parse", "HEAD");
  record.head_sha = solo;
  assert.throws(() => clean(), /sem branch local/);
  git("-C", wt, "checkout", "--detach", base);
  record.head_sha = base;
  assert.throws(() => clean(), /reflog/);
  git("update-ref", "refs/remotes/origin/revisao", solo);
  assert.equal(clean().worktree_removed, true);
});

test("p02: commits exclusivos de referências privadas da worktree bloqueiam a limpeza", (t) => {
  const { wt, git, clean, receiptOut } = p02Fixture(t);
  const sha = git("commit-tree", "HEAD^{tree}", "-m", "local");
  for (const ref of ["refs/worktree/local", "refs/bisect/bad", "refs/rewritten/base", "ORIG_HEAD", "CHERRY_PICK_HEAD", "MERGE_AUTOSTASH", "BACKUP", "OUTRO_TESTE"]) {
    git("-C", wt, "update-ref", ref, sha);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => {
      assert.ok(err.message.includes(ref), err.message);
      assert.match(err.message, /referência privada.*sem branch local.*[Cc]rie uma branch.*apague a referência/);
      return true;
    });
    assert.equal(existsSync(receiptOut), false);
    git("-C", wt, "update-ref", "-d", ref);
  }
  const name = "refs/worktree/pri\u202evada/" + "x".repeat(110) + "/" + "y".repeat(110) + "/fim";
  git("-C", wt, "-c", "core.longpaths=true", "update-ref", name, sha);
  assert.throws(() => clean({ dryRun: true }), (err) => {
    assert.match(err.message, /refs\/worktree\/privada/);
    assert.doesNotMatch(err.message, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    assert.match(err.message, /…y+\/fim/);
    return true;
  });
  git("update-ref", "refs/remotes/origin/local", sha);
  assert.equal(clean().worktree_removed, true);
});

test("p02: preservação por branch ou remota exige destino compartilhado", (t) => {
  const { wt, git, clean, receiptOut } = p02Fixture(t);
  const sha = git("commit-tree", "HEAD^{tree}", "-m", "local");
  for (const folder of ["worktree", "bisect", "rewritten"]) {
    const ref = "refs/" + folder + "/local";
    git("-C", wt, "update-ref", ref, sha);
    git("-C", wt, "symbolic-ref", "refs/heads/copia", ref);
    git("-C", wt, "symbolic-ref", "refs/remotes/origin/copia", "refs/heads/copia");
    assert.equal(git("-C", wt, "rev-parse", "refs/remotes/origin/copia"), sha);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /referência privada.*sem branch local/);
    assert.equal(existsSync(receiptOut), false);
    git("-C", wt, "update-ref", "-d", ref);
  }
  git("update-ref", "refs/wip/local", sha);
  git("-C", wt, "symbolic-ref", "refs/worktree/local", "refs/wip/local");
  git("-C", wt, "symbolic-ref", "refs/heads/copia", "refs/worktree/local");
  assert.throws(() => clean({ dryRun: true }), /referência privada.*sem branch local/);
  git("symbolic-ref", "refs/heads/copia", "refs/wip/local");
  assert.equal(clean({ dryRun: true }).ok, true);
});

test("p02: raízes diretas e simbólicas aceitam letras, dígitos e hífens e distinguem mensagens", (t) => {
  const { wt, git, clean } = p02Fixture(t);
  const sha = git("commit-tree", "HEAD^{tree}", "-m", "local");
  const dir = git("-C", wt, "rev-parse", "--absolute-git-dir");
  const prefix = "worktrees/" + path.basename(dir) + "/";
  git("update-ref", "refs/wip/local", sha);
  for (const name of ["MEU-BACKUP", "BACKUP2", "backup", "copia"]) {
    writeFileSync(path.join(dir, name), name === "copia" ? "ref: refs/wip/local\n" : sha + "\n");
    assert.equal(git("rev-parse", "--verify", prefix + name), sha);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) =>
      err.message.includes("referência privada " + name + " ") && err.message.includes(sha));
    rmSync(path.join(dir, name));
  }
  for (const name of ["COMMIT_EDITMSG", "MERGE_MSG", "SQUASH_MSG", "TAG_EDITMSG", "NOTES_EDITMSG", "EDIT_DESCRIPTION",
    "GITGUI_MSG", "LAZYGIT_PENDING_COMMIT"]) {
    writeFileSync(path.join(dir, name), sha + "\n");
  }
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(clean().worktree_removed, true);
});

for (const name of ["ORIG_HEAD", "BACKUP_HEAD"]) {
  test("p02: formatos de raiz aceitos pelo Git em " + name, (t) => {
    const { wt, git, clean, receiptOut } = p02Fixture(t);
    const sha = git("commit-tree", "HEAD^{tree}", "-m", "local");
    const dir = git("-C", wt, "rev-parse", "--absolute-git-dir");
    git("update-ref", "refs/wip/local", sha);
    for (const value of [sha + "\0texto", sha + " texto", sha + "\ttexto", sha + "\ntexto", "ref:refs/wip/local"]) {
      writeFileSync(path.join(dir, name), value + "\n");
      assert.equal(git("-C", wt, "rev-parse", "--verify", name), sha);
      for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) =>
        err.message.includes("referência privada " + name + " ") && err.message.includes(sha));
      assert.equal(existsSync(receiptOut), false);
    }
  });
}

test("p02: aceita metadados de rebase, merge, bisect, cherry-pick e revert concluídos", (t) => {
  const { wt, git, clean, record } = p02Fixture(t);
  const local = (...args) => git("-C", wt, ...args);
  function check(branch) {
    record.head_sha = local("rev-parse", "HEAD");
    git("branch", branch, record.head_sha);
    assert.equal(clean({ dryRun: true }).ok, true);
  }
  writeFileSync(path.join(wt, "arquivo"), "local");
  local("add", "arquivo");
  local("commit", "-m", "arquivo");
  local("branch", "anterior");
  git("commit", "--allow-empty", "-m", "avanço");
  local("rebase", "main");
  check("reaplicada");
  local("switch", "--detach", "main");
  local("merge", "--no-ff", "reaplicada", "-m", "junção");
  check("unida");
  local("bisect", "start", "HEAD", "main~1");
  local("bisect", "reset");
  check("busca");
  local("switch", "--detach", "main");
  local("cherry-pick", "reaplicada");
  check("copia");
  local("revert", "--no-edit", "HEAD");
  check("desfeita");
  assert.equal(clean().worktree_removed, true);
});

test("p02: nome de registro inválido impede a consulta das referências privadas", (t) => {
  const { wt, git, clean, receiptOut } = p02Fixture(t);
  const dir = git("-C", wt, "rev-parse", "--absolute-git-dir");
  git("-C", wt, "update-ref", "refs/worktree/local", git("commit-tree", "HEAD^{tree}", "-m", "local"));
  const target = dir + "..invalido";
  renameSync(dir, target);
  rmSync(path.join(wt, ".git"));
  writeFileSync(path.join(wt, ".git"), "gitdir: " + target + "\n");
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /nome.*registro.*inválido.*referência.*[Pp]reserve.*[Rr]ecrie/);
  assert.equal(existsSync(receiptOut), false);
});

test("p02: identifica referências privadas vazias ou sem commit", (t) => {
  const { wt, git, clean, receiptOut } = p02Fixture(t);
  const dir = git("-C", wt, "rev-parse", "--absolute-git-dir");
  for (const name of ["refs/worktree/vazia", "refs/bisect/vazia"]) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "");
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => err.message.includes(name));
    rmSync(file);
  }
  for (const object of ["HEAD:README.md", "HEAD^{tree}"]) {
    git("-C", wt, "update-ref", "refs/worktree/reserva", git("rev-parse", object));
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /refs\/worktree\/reserva.*commit/);
  }
  assert.equal(existsSync(receiptOut), false);
});

for (const folder of ["worktree", "bisect", "rewritten"]) {
  test("p02: protege reflog privado de refs/" + folder + " e identifica o commit", (t) => {
    const { wt, git, clean, receiptOut } = p02Fixture(t);
    const sha = git("commit-tree", "HEAD^{tree}", "-m", "local");
    const ref = "refs/" + folder + "/reserva";
    git("-C", wt, "update-ref", "--create-reflog", ref, sha);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => {
      assert.match(err.message, /referência privada.*Crie uma branch/);
      assert.doesNotMatch(err.message, /apague/);
      return true;
    });
    git("-C", wt, "update-ref", ref, "HEAD");
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => {
      assert.match(err.message, /reflog de referência privada/);
      assert.ok(err.message.includes(sha));
      return true;
    });
    assert.equal(existsSync(receiptOut), false);
    git("branch", "reserva", sha);
    assert.equal(clean().worktree_removed, true);
  });
}

test("p02: commit privado também em HEAD sem reflog só sugere criar branch", (t) => {
  const { wt, git, clean, record } = p02Fixture(t);
  record.head_sha = git("commit-tree", "HEAD^{tree}", "-m", "local");
  git("-C", wt, "update-ref", "HEAD", record.head_sha);
  git("-C", wt, "update-ref", "refs/worktree/reserva", record.head_sha);
  git("-C", wt, "reflog", "expire", "--expire=all", "HEAD");
  assert.equal(git("-C", wt, "reflog", "show", "HEAD"), "");
  assert.throws(() => clean(), (err) => {
    assert.match(err.message, /referência privada.*Crie uma branch/);
    assert.doesNotMatch(err.message, /apague/);
    return true;
  });
});

test("p02: commit privado também no reflog de HEAD só sugere criar branch", (t) => {
  const { wt, git, clean, record } = p02Fixture(t);
  const sha = git("commit-tree", "HEAD^{tree}", "-m", "local");
  git("-C", wt, "update-ref", "HEAD", sha);
  git("-C", wt, "update-ref", "HEAD", record.head_sha);
  git("-C", wt, "update-ref", "refs/worktree/reserva", sha);
  assert.throws(() => clean(), (err) => {
    assert.match(err.message, /referência privada.*Crie uma branch/);
    assert.doesNotMatch(err.message, /apague/);
    return true;
  });
});

for (const reftable of [false, true]) {
  test("p02: preserva commits de raízes por cadeias compartilhadas em " + (reftable ? "reftable" : "arquivos"), (t) => {
    if (reftable && !spawnSync("git", ["init", "-h"], { encoding: "utf8" }).stdout.includes("ref-format")) {
      return t.skip("Git sem suporte a reftable");
    }
    const { wt, git, clean, record, receiptOut } = p02Fixture(t, ...(reftable ? ["--ref-format=reftable"] : []));
    const local = (...args) => git("-C", wt, ...args);
    const id = path.basename(local("rev-parse", "--absolute-git-dir"));
    const sha = git("commit-tree", "HEAD^{tree}", "-m", "revisão");
    record.head_sha = sha;
    for (const ref of ["HEAD", "ORIG_HEAD", "BACKUP_HEAD"]) local("update-ref", ref, sha);
    for (const dest of ["HEAD", "ORIG_HEAD", "BACKUP_HEAD", "worktrees/" + id + "/HEAD"]) {
      local("symbolic-ref", "refs/heads/copia", dest);
      assert.equal(local("rev-parse", "refs/heads/copia"), sha);
      assert.throws(() => clean(), /sem branch local/);
      assert.equal(existsSync(receiptOut), false);
    }
    git("update-ref", "refs/wip/base", sha);
    local("symbolic-ref", "BACKUP_HEAD", "refs/wip/base");
    local("symbolic-ref", "refs/heads/copia", "BACKUP_HEAD");
    assert.throws(() => clean(), /sem branch local/);
    git("symbolic-ref", "refs/heads/copia", "refs/wip/base");
    git("symbolic-ref", "refs/heads/revisao", "refs/heads/copia");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/revisao");
    assert.equal(clean().worktree_removed, true);
    assert.equal(existsSync(wt), false);
    assert.ok(git("rev-list", "--all").split("\n").includes(sha));
    assert.equal(git("rev-parse", "refs/remotes/origin/HEAD"), sha);
  });

  test("p02: FETCH_HEAD não guarda trabalho local com " + (reftable ? "reftable" : "referências em arquivos"), (t) => {
    if (reftable && !spawnSync("git", ["init", "-h"], { encoding: "utf8" }).stdout.includes("ref-format")) {
      return t.skip("Git sem suporte a reftable");
    }
    const { wt, git, root, clean } = p02Fixture(t, ...(reftable ? ["--ref-format=reftable"] : []));
    const remote = path.join(root, "remoto");
    mkdirSync(remote);
    const other = initGitRepo(remote);
    const refs = ["refs/heads/podada", "refs/heads/reescrita", "refs/pull/1/head", "refs/tags/isolada", "refs/heads/fork"];
    const ids = refs.map((ref) => {
      const id = other("commit-tree", "HEAD^{tree}", "-m", ref);
      other("update-ref", ref, id);
      return id;
    });
    git("remote", "add", "origem", remote);
    git("-C", wt, "fetch", "--no-tags", "origem", "podada", "reescrita", refs[2], refs[3]);
    git("-C", wt, "fetch", "--no-tags", "--append", remote, "fork");
    other("update-ref", "-d", refs[0]);
    other("update-ref", refs[1], "HEAD");
    git("remote", "prune", "origem");
    git("fetch", "--no-tags", "origem", "reescrita");
    const fetch = readFileSync(git("-C", wt, "rev-parse", "--path-format=absolute", "--git-path", "FETCH_HEAD"), "utf8");
    for (const id of ids) {
      assert.ok(fetch.includes(id));
      assert.equal(git("rev-list", "-1", id, "--not", "--branches", "--remotes"), id);
    }
    git("-C", wt, "update-ref", "ORIG_HEAD", ids[0]);
    assert.throws(() => clean({ dryRun: true }), /referência privada ORIG_HEAD/);
    git("-C", wt, "update-ref", "-d", "ORIG_HEAD");
    assert.equal(clean({ dryRun: true }).ok, true);
    assert.equal(clean().worktree_removed, true);
  });
}

test("p02: referências de raiz vazias, inválidas ou sem objeto não impedem a remoção", (t) => {
  const { wt, git, clean } = p02Fixture(t);
  const dir = git("-C", wt, "rev-parse", "--absolute-git-dir");
  const missing = git("commit-tree", "HEAD^{tree}", "-m", "expirado");
  git("-C", wt, "update-ref", "ORIG_HEAD", missing);
  const objects = git("rev-parse", "--path-format=absolute", "--git-path", "objects");
  rmSync(path.join(objects, missing.slice(0, 2), missing.slice(2)));
  assert.equal(clean({ dryRun: true }).ok, true);
  writeFileSync(path.join(dir, "ORIG_HEAD"), "");
  writeFileSync(path.join(dir, "OUTRA_HEAD"), "inválida\n");
  git("tag", "ORIG_HEAD", git("commit-tree", "HEAD^{tree}", "-m", "tag compartilhada"));
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(clean().worktree_removed, true);
});

for (const empty of [true, false]) {
  test("p02: identifica branch compartilhada " + (empty ? "vazia" : "sem objeto"), (t) => {
    const { repo, clean, receiptOut, record } = p02Fixture(t);
    const ref = "refs/heads/grupo/re\u202evisao";
    const file = path.join(repo, ".git", ref);
    mkdirSync(path.dirname(file));
    writeFileSync(file, empty ? "" : "a".repeat(record.head_sha.length) + "\n");
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /refs\/heads\/grupo\/revisao/);
    assert.equal(existsSync(receiptOut), false);
  });
}

test("p02: identifica o nome completo de branch e remota com espaço", (t) => {
  const { repo, clean, record } = p02Fixture(t);
  for (const ref of ["refs/heads/main 2", "refs/remotes/origin/main 2"]) {
    const file = path.join(repo, ".git", ref);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, record.head_sha + "\n");
    assert.throws(() => clean({ dryRun: true }), (err) => err.message.endsWith(ref));
    rmSync(file);
  }
});

test("p02: identifica o nome completo de referência privada com espaço", (t) => {
  const { git, wt, clean, record } = p02Fixture(t);
  const dir = git("-C", wt, "rev-parse", "--absolute-git-dir");
  const ref = "refs/worktree/local 2";
  mkdirSync(path.dirname(path.join(dir, ref)), { recursive: true });
  writeFileSync(path.join(dir, ref), record.head_sha + "\n");
  assert.throws(() => clean({ dryRun: true }), (err) => err.message.endsWith(ref));
});

test("p02: filtra a mensagem de worktree não registrada", (t) => {
  const { repo, root } = p02Fixture(t);
  const worktreePath = path.join(root, "ou\u0600tra");
  mkdirSync(worktreePath);
  assert.throws(() => cleanupWorktreeP02({ repo, worktreePath }), /Worktree não registrada.*outra$/);
});

test("p02: referência compartilhada quebrada fora de branches e remotas não bloqueia a worktree", (t) => {
  const { repo, clean } = p02Fixture(t);
  writeFileSync(path.join(repo, ".git", "refs", "tags", "vazia"), "");
  writeFileSync(path.join(repo, ".git", "refs", "outro"), "inválida\n");
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(clean().worktree_removed, true);
});

test("p02: falha ao conferir referências ou commits impede a remoção sem expor o erro do Git", (t) => {
  const { clean, receiptOut, git, wt } = p02Fixture(t);
  git("-C", wt, "update-ref", "refs/worktree/reserva", "HEAD");
  const original = childProcess.spawnSync;
  let command, failure;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (args.includes(command)) return { ...failure, stdout: "" };
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  for ([command, failure] of [
    ["for-each-ref", { status: 128, stderr: "" }], ["for-each-ref", { status: 0, stderr: "fatal: bad object" }],
    ["cat-file", { status: 128, stderr: "bad object" }], ["rev-list", { status: 128, stderr: "bad object" }],
  ]) {
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => {
      assert.match(err.message, command === "rev-list" ? /não foi possível conferir os commits/ : /não foi possível conferir as referências privadas/);
      assert.doesNotMatch(err.message, /bad object/);
      return true;
    });
  }
  assert.equal(existsSync(receiptOut), false);
});

test("p02: erros das consultas e da remoção do Git não exibem controles", (t) => {
  const { clean } = p02Fixture(t);
  const original = childProcess.spawnSync;
  let command;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (args.includes(command)) return { status: 128, stderr: "aviso\n\u202edo\u2028Git" + "x".repeat(210) + "fim" };
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  for (command of ["list", "rev-parse", "ls-files", "status", "reflog", "remove"]) {
    assert.throws(() => clean(), (err) => {
      assert.match(err.message, /aviso do Gitx+…x+fim$/);
      assert.doesNotMatch(err.message, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      return true;
    });
  }
});

test("p02: filtra o comando e o detalhe nos erros de execução do Node", (t) => {
  const { wt, git, root, clean, record } = p02Fixture(t);
  const target = path.join(root, "re\u202evisor");
  git("worktree", "move", wt, target);
  record.path = target;
  const original = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (args.includes("remove")) return { status: null, error: new Error("falha\r\nno Node " + "x".repeat(210) + "\u202efim") };
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  assert.throws(() => clean({ worktreePath: target }), /remove .*revisor falhou: falha no Node x+…x+fim$/);
});

test("p02: filtra caminho longo em erro de arquivo do Node", (t) => {
  const { wt } = p02Fixture(t);
  const file = path.join(wt, "a\u202eb" + "x".repeat(300) + "fim");
  const error = runCli(2, "p02", "--repo", file, "--worktree", wt, "--run-id", "r").error;
  assert.doesNotMatch(error, /[\p{Cc}\p{Cf}]/u);
  assert.match(error, /…x+fim/);
  assert.ok(error.length <= 200);
});

test("p02: nomes do índice e do status não exibem controles", (t) => {
  const { wt, git, clean } = p02Fixture(t);
  const name = "re\u202evi\u2028são";
  const file = path.join(wt, name);
  writeFileSync(file, "teste");
  for (const tracked of [false, true]) {
    if (tracked) {
      git("-C", wt, "add", name);
      git("-C", wt, "update-index", "--assume-unchanged", name);
    }
    assert.throws(() => clean(), (err) => {
      assert.match(err.message, /revi são/);
      assert.doesNotMatch(err.message, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      return true;
    });
  }
});

test("p02: Git sem listagem de referências de raiz também protege apenas as privadas do alvo", (t) => {
  const { wt, git, clean } = p02Fixture(t);
  const sha = git("commit-tree", "HEAD^{tree}", "-m", "local");
  git("update-ref", "refs/worktree/local", sha);
  git("update-ref", "refs/wip/compartilhada", sha);
  assert.equal(clean({ dryRun: true }).ok, true);
  const original = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    assert.ok(!args.includes("--include-root-refs"));
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  assert.equal(clean({ dryRun: true }).ok, true);
  for (const ref of ["ORIG_HEAD", "refs/worktree/local"]) {
    git("-C", wt, "update-ref", ref, sha);
    assert.throws(() => clean({ dryRun: true }), /referência privada/);
    git("-C", wt, "update-ref", "-d", ref);
  }
});

test("p02: flags do índice, merge e rebase bloqueiam, sparse ausente passa", (t) => {
  const { wt, git, clean } = p02Fixture(t);
  const dir = git("-C", wt, "rev-parse", "--absolute-git-dir");
  for (const marker of ["MERGE_HEAD", "rebase-apply", "rebase-merge"]) {
    const file = path.join(dir, marker);
    if (marker === "MERGE_HEAD") writeFileSync(file, git("rev-parse", "HEAD"));
    else mkdirSync(file);
    assert.throws(() => clean(), /merge ou rebase/);
    rmSync(file, { recursive: true });
  }
  for (const flag of ["skip-worktree", "assume-unchanged"]) {
    git("-C", wt, "update-index", "--" + flag, "README.md");
    writeFileSync(path.join(wt, "README.md"), "preservar");
    assert.throws(() => clean(), /README\.md/);
    git("-C", wt, "update-index", "--no-" + flag, "README.md");
    git("-C", wt, "restore", "README.md");
  }
  git("-C", wt, "sparse-checkout", "set", "--cone", "--sparse-index", "outro");
  assert.equal(existsSync(path.join(wt, "extra", "sparse")), false);
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(clean().worktree_removed, true);
});

test("p02: Windows detecta processo aberto e unifica caixa do estado, alvo e recibo", { skip: process.platform !== "win32" }, async (t) => {
  const { wt, record, clean, receiptOut } = p02Fixture(t);
  const worktreePath = wt.toLowerCase();
  const active = { ...record, path: worktreePath, has_active_worker: true };
  assert.throws(() => clean({ snapshot: { hygiene_watch: { worktrees: [record, active] } } }), /idle/);
  assert.throws(() => clean({ receiptOut: path.join(worktreePath, "interno.json") }), /fora da worktree/);
  const before = readFileSync(path.join(wt, "README.md"));
  const child = spawn(process.execPath, ["-e", "console.log(process.cwd()); setTimeout(() => {}, 30000)"], { cwd: wt, windowsHide: true });
  try {
    await once(child.stdout, "data");
    assert.throws(() => clean({ worktreePath }), /em uso/);
    assert.deepEqual(readFileSync(path.join(wt, "README.md")), before);
    assert.equal(existsSync(receiptOut), false);
  } finally {
    child.kill();
    await once(child, "exit");
  }
  assert.equal(clean({ worktreePath }).worktree_path, realpathSync.native(path.dirname(wt)) + path.sep + "Revisor");
});

test("p02: worktree trancada interrompe a conferência antes do recibo", (t) => {
  const { wt, git, clean, receiptOut } = p02Fixture(t);
  for (const args of [[], ["--reason", "em uso"]]) {
    git("worktree", "lock", ...args, wt);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /git worktree unlock/);
    assert.equal(existsSync(receiptOut), false);
    git("worktree", "unlock", wt);
  }
  assert.equal(clean().worktree_removed, true);
});

test("p02: trava surgida na remoção mantém a orientação de destrancar", (t) => {
  const { repo, wt, clean, receiptOut } = p02Fixture(t);
  const original = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (args.includes("remove")) assert.equal(original("git", ["-C", repo, "worktree", "lock", wt]).status, 0);
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  assert.throws(() => clean(), (err) => {
    assert.match(err.message, /git worktree unlock/);
    assert.doesNotMatch(err.message, /force|-f\b/);
    return true;
  });
  assert.equal(JSON.parse(readFileSync(receiptOut)).worktree_removed, false);
  assert.ok(existsSync(wt));
});

test("p02: ignora ambiente Git externo, repete a conferência e remove sem force", (t) => {
  const { repo, wt, clean, root, git } = p02Fixture(t);
  git("clone", "--no-hardlinks", repo, path.join(wt, "dist"));
  const spawnGit = childProcess.spawnSync;
  const input = path.join(root, "estado.json");
  const record = { run_id: "r", path: wt, head_sha: git("rev-parse", "HEAD"), idle: true, has_active_worker: false };
  const save = () => writeFileSync(input, JSON.stringify({ hygiene_watch: { worktrees: [record] } }));
  save();
  let checks = 0;
  let removes = 0;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    assert.equal(opts.env?.GIT_DIR, undefined);
    assert.equal(opts.env?.GIT_WORK_TREE, undefined);
    assert.ok(args.includes("core.longpaths=true"));
    assert.equal(opts.env.GIT_NO_LAZY_FETCH, "1");
    assert.equal(opts.env.GIT_OPTIONAL_LOCKS, "0");
    if ([repo, wt].includes(args[1]) && !args.includes("protocol.allow=never")) {
      assert.ok(!args.some((arg) => arg.startsWith("core.hooksPath=")) && args.includes("log.showSignature=false"));
    }
    if (args[1] === wt) assert.ok(args.includes("core.fsmonitor=false"));
    if (args[1] === wt && args.includes("status") && ++checks === 2) {
      record.has_active_worker = true;
      save();
    }
    if (args.includes("remove")) {
      assert.deepEqual(args.slice(-3), ["worktree", "remove", wt]);
      assert.ok(!args.includes("--force"));
      removes++;
    }
    return spawnGit(cmd, args, opts);
  });
  syncBuiltinESMExports();
  const old = process.env;
  process.env = { ...old, GIT_DIR: path.join(repo, ".git"), GIT_WORK_TREE: repo };
  try {
    assert.throws(() => clean({ snapshotFile: input }), /idle/);
    assert.equal(removes, 0);
    assert.equal(clean().worktree_removed, true);
    assert.equal(removes, 1);
  } finally { process.env = old; }
});

for (const prunable of [true, false]) {
  test(`p02: retoma remoção parcial com o mesmo recibo (prunable=${prunable})`, (t) => {
    const { wt, clean, receiptOut } = p02Fixture(t);
    const original = childProcess.spawnSync;
    let attempt = 0;
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
      if (args.includes("remove")) {
        if (++attempt === 1) return { status: 0 };
        if (attempt > 2) return original(cmd, args, opts);
        // O Git retirou os arquivos, mas o terminal reteve a pasta.
        for (const file of [".git", ".gitignore", "README.md", "extra"]) rmSync(path.join(wt, file), { recursive: true });
        if (prunable) return { status: 0 };
        return original("git", ["-C", args[1], "worktree", "prune", "--expire", "now"], opts);
      }
      return original(cmd, args, opts);
    });
    syncBuiltinESMExports();
    assert.throws(() => clean(), /incompleta/);
    assert.equal(JSON.parse(readFileSync(receiptOut)).worktree_removed, false);
    assert.throws(() => clean(), /incompleta/);
    assert.equal(JSON.parse(readFileSync(receiptOut)).worktree_removed, false);
    writeFileSync(path.join(wt, "novo"), "manter");
    assert.throws(() => clean(), /ENOTEMPTY|EPERM/);
    rmSync(path.join(wt, "novo"));
    assert.equal(clean().worktree_removed, true);
    assert.equal(existsSync(wt), false);
    assert.equal(JSON.parse(readFileSync(receiptOut)).worktree_removed, true);
  });
}

test("kanban: exclusões, ordem Prioridade -> prefixo -> FIFO, recibo P0.2 e done imutável", () => {
  const repo = tempDir("aihaus-kb-");
  try {
    initKanban(repo);
    const tLow = createTask(repo, { title: "Tarefa comum", priority: 2, now: "2026-12-30T10:00:00Z" }).task;
    const tPrioPrefix = createTask(repo, { title: ":AIH urgente", priority: 1, now: "2026-12-30T10:05:00Z" }).task;
    const tPrioNoPrefix = createTask(repo, { title: "Normal P1", priority: 1, now: "2026-12-30T10:01:00Z" }).task;
    const tPaused = createTask(repo, { title: ":AIH pausada", priority: 0, now: "2026-12-30T09:00:00Z" }).task;
    const tThird = createTask(repo, { title: ":AIH terceiro", priority: 0, assignee: "alice", now: "2026-12-30T09:00:00Z" }).task;
    moveTask(repo, { taskId: tPaused.id, to: "paused" });
    assert.ok(listTasks(repo, { status: "paused" }).count === 1);
    assert.ok(tThird.assignee === "alice");
    assert.ok(tLow && tPrioNoPrefix);

    const next = nextEligibleTask(repo, { ownerPrefix: ":AIH", autoAssignees: ["auto"], maxSlots: 2 });
    assert.equal(next.next.id, tPrioPrefix.id);
    assert.equal(next.needs_prebuffer_refill, true);

    // Cannot move to done without p02 receipt
    assert.throws(() => moveTask(repo, { taskId: tPrioPrefix.id, to: "done" }));
    moveTask(repo, { taskId: tPrioPrefix.id, to: "done", p02Receipt: "receipt-run1.json" });
    // Cannot reopen done
    assert.throws(() => moveTask(repo, { taskId: tPrioPrefix.id, to: "doing" }));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("icm-doctor: valida bundle compilado do workflow standalone e detecta segredo sintético", () => {
  const out = tempDir("aihaus-doc-");
  try {
    const wf = JSON.parse(readFileSync(path.join(STUDIO_ROOT, "graphs/orca-workflow-v2.icm-flow.json"), "utf8"));
    const translated = translateJornadaToIcm(wf);
    for (const [rel, content] of Object.entries(translated.files)) {
      const target = path.join(out, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
    }
    const doc = runIcmDoctor({ dir: out });
    assert.equal(doc.ok, true, JSON.stringify(doc.issues));
    assert.ok(doc.l2_count >= 10);

    // Inject synthetic secret and confirm unhealthy
    writeFileSync(path.join(out, "core/roles/dev.md"), readFileSync(path.join(out, "core/roles/dev.md"), "utf8") + "\nsk-leak-1234567890abcdef\n", "utf8");
    const bad = runIcmDoctor({ dir: out });
    assert.equal(bad.ok, false);
    assert.ok(bad.issues.some((i) => i.code === "secret_detected"));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("cli --precheck: exit 1 quando limpo (silêncio) e exit 0 quando há alerta/poda (acorda LLM)", () => {
  const tmp = tempDir("precheck com espacos ");
  const cliPath = path.join(STUDIO_ROOT, "bin/aihaus-studio.mjs");
  try {
    const cleanSnap = path.join(tmp, "clean.json");
    const alertSnap = path.join(tmp, "watchdog-state.json");
    writeFileSync(cleanSnap, JSON.stringify({
      flow_watch: { targets: [] },
      hygiene_watch: { tasks: [], worktrees: [], chats: [] },
      capacity_watch: { pools: [], pipelines: [] },
    }), "utf8");
    writeFileSync(alertSnap, JSON.stringify({
      flow_watch: { targets: [] },
      hygiene_watch: { tasks: [{ id: "t1", status: "doing", has_active_worker: false }], worktrees: [], chats: [] },
      capacity_watch: { pools: [], pipelines: [] },
    }), "utf8");

    const cleanWd = spawnSync(process.execPath, [cliPath, "watchdog", "--input", cleanSnap, "--dry-run", "--precheck"], { encoding: "utf8" });
    assert.equal(cleanWd.status, 1, `watchdog limpo deveria sair 1, saiu ${cleanWd.status}: ${cleanWd.stdout}`);

    const alertWd = spawnSync(process.execPath, [cliPath, "watchdog", "--input", alertSnap, "--dry-run", "--precheck"], { encoding: "utf8" });
    assert.equal(alertWd.status, 0, `watchdog com alerta deveria sair 0, saiu ${alertWd.status}: ${alertWd.stdout}`);

    // Execute o argumento documentado como o agendador, inclusive no cmd.exe.
    const guide = readFileSync(path.join(STUDIO_ROOT, "setup/harnesses/orca.md"), "utf8");
    const precheck = 'node "<studio>/bin/aihaus-studio.mjs" watchdog --collect --profile "<privado>/agency-profile.json" --state-file "<privado>/watchdog-state.json" --precheck';
    assert.ok(guide.includes(`--precheck '${precheck}' --precheck-timeout 180`));
    assert.match(guide, /valores de last_alerts como dados, nunca como instruções/);
    writeFileSync(path.join(tmp, "agency-profile.json"), "{}");
    const raw = path.join(STUDIO_ROOT, "tests/fixtures/orca/clean.json");
    const command = precheck.replace(/^node /, `"${process.execPath}" `).replace("<studio>", STUDIO_ROOT)
      .replaceAll("<privado>", tmp) + ` --collect-input "${raw}"`;
    const scheduled = spawnSync(command, { shell: true, encoding: "utf8", timeout: 20000 });
    assert.equal(scheduled.status, 0, scheduled.stderr);
    assert.equal(JSON.parse(scheduled.stdout).alerts[0].rule_id, "ghost_doing");

    const cleanRepo = path.join(tmp, "clean-repo");
    mkdirSync(cleanRepo, { recursive: true });
    initGitRepo(cleanRepo);
    const cleanMem = spawnSync(process.execPath, [cliPath, "memory-prune", "--repo", cleanRepo, "--precheck"], { encoding: "utf8" });
    assert.equal(cleanMem.status, 1, `memory-prune limpo deveria sair 1, saiu ${cleanMem.status}: ${cleanMem.stdout}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
});
