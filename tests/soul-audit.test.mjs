import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main } from "../src/cli.mjs";

function fixture(t, data = {}) {
  const root = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "soul-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const souls = path.join(root, "souls");
  const mirror = path.join(root, "mirror");
  const profile = path.join(root, "profile.json");
  mkdirSync(souls);
  mkdirSync(mirror);
  writeFileSync(profile, JSON.stringify(data));
  function bot(name, text, dir = souls) {
    const folder = path.join(dir, name);
    mkdirSync(folder, { recursive: true });
    const file = path.join(folder, "SOUL.md");
    if (text !== undefined) writeFileSync(file, text);
    return file;
  }
  let report;
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (msg, ...args) => {
    if (typeof msg !== "string" || !msg.startsWith("{")) return write(msg, ...args);
    report = JSON.parse(msg);
    return true;
  });
  async function run(exit, ...extra) {
    report = undefined;
    assert.equal(await main(["soul-audit", "--souls", souls, "--profile", profile, ...extra]), exit);
    return report;
  }
  return { root, profile, souls, mirror, bot, run };
}

const codes = (report) => report.findings.map(f => f.code).sort();

test("CLI usa as variantes da ajuda e ignora valores, exemplos e outros executáveis", async t => {
  const { bot, run } = fixture(t);
  bot("editor", [
    "aihaus-studio fora-do-codigo",
    "`aihaus-studio watchdog --collect --profile <perfil> --collect-input <arquivo>`",
    "`aihaus-studio diff-check --working-tree --head HEAD`",
    "`aihaus-studio heavy-run --command 'node --test --interna'`",
    "`aihaus-studio soul-audit --summary` e `outro --opcao`",
    "```sh",
    "node bin/aihaus-studio.mjs retirado --token nao-divulgar",
    "aihaus-studio watchdog --obsoleta=nao-divulgar",
    "```",
    "`aihaus-studio <comando> --exemplo`",
    "Nome do projeto: `aihaus-studio`.",
  ].join("\n"));
  const report = await run(3);
  assert.deepEqual(report.findings, [
    { bot: "editor", line: 7, code: "unknown_command", class: "technical", detail: "retirado" },
    { bot: "editor", line: 8, code: "unknown_option", class: "technical", detail: "--obsoleta" },
  ]);
  assert.equal(report.summary.technical, 2);
  assert.deepEqual(report.summary.by_code, { unknown_command: 1, unknown_option: 1 });
  assert.doesNotMatch(JSON.stringify(report), /nao-divulgar|token/);
  const summary = await run(3, "--summary");
  assert.deepEqual(summary.summary, report.summary);
  assert.equal(summary.findings, undefined);
});

test("uso incompleto considera a finalidade e as instruções posteriores", async t => {
  const { bot, run } = fixture(t);
  const text = "Para o portão rode `aihaus-studio diff-check --repo .`.\nDespache revisores com `--reserve worker`.\nExecute os testes.";
  bot("executor", text);
  bot("triagem", "Antes dos testes rode `aihaus-studio diff-check --repo .`.\nNunca execute os testes. Use `--reserve worker`.");
  assert.deepEqual(codes(await run(3)), ["missing_checks_green", "missing_heavy_run", "missing_reserve_reviewer"]);
  bot("executor", text + "\nDepois use `--checks-green` e `--reserve reviewer`.\n```sh\naihaus-studio heavy-run --command 'npm test'\n```");
  assert.deepEqual(codes(await run(0)), []);
});

test("contradições explícitas, negação, escopo e precedência da decisão", async t => {
  const { bot, run } = fixture(t, { needs_you_spoc: "pm_global", autonomy_policy: { memory: "needs_you" },
    organizations: [{ projects: [{ id: "alfa", name: "Alfa", autonomy_policy: { hygiene: "needs_you" } }, { id: "beta" }] }] });
  bot("agente", [
    "Abra um card `Needs you` diretamente para o titular.",
    "`autonomy_policy.memory = autonomous`",
    "Total de projetos: 3",
    "`aihaus-studio antigo`",
  ].join("\n"));
  bot("outro", "Projeto: `ausente`");
  const report = await run(4);
  assert.deepEqual(codes(report), ["policy_mismatch", "project_count_mismatch", "project_unknown", "spoc_bypass", "unknown_command"]);
  assert.equal(report.summary.decision, 4);
  assert.doesNotMatch(JSON.stringify(report), /ausente|autonomous/);
  bot("outro", "# PO de `beta`");
  bot("agente", [
    "Nunca abra `Needs you` direto ao titular.",
    "Não abrir card Needs you para o titular.",
    "Sem PM Global, abra Needs you direto ao titular.",
    "O PM Global abre Needs you diretamente para o titular.",
    "Projeto: `alfa`", "`autonomy_policy.memory = autonomous`",
    "Total de projetos: 2", "Monitore 1 projeto por vez.",
  ].join("\n"));
  assert.deepEqual(codes(await run(0)), []);
});

test("só verifica caminhos absolutos locais, sem expor nomes ou ler destinos", async t => {
  const { root, profile, bot, run } = fixture(t);
  const vault = path.join(root, "privado");
  writeFileSync(profile, JSON.stringify({ vault_dir: vault }));
  const missing = path.join(root, "nao-divulgar.json");
  const file = bot("leitor", [
    "`" + profile + "`",
    "`node --input \"" + missing + "\"`",
    "`" + path.join(root, "<bot>", "a") + "`",
    "`" + path.join(root, "*.json") + "`",
    "`" + path.join(root, ".aihaus-vault", "a") + "`",
    "`" + path.join(vault, "a") + "`",
    "`//servidor/pasta` e `https://example.invalid/a`",
  ].join("\n"));
  const before = readFileSync(file);
  const report = await run(3);
  assert.deepEqual(codes(report), ["missing_path"]);
  assert.equal(report.findings[0].line, 2);
  assert.doesNotMatch(JSON.stringify(report), /nao-divulgar/);
  assert.deepEqual(readFileSync(file), before);
});

test("espelho compara nos dois sentidos e normaliza quebras de linha", async t => {
  const { bot, mirror, run } = fixture(t);
  bot("igual", "a\r\nb\r\n");
  bot("igual", "a\nb\n", mirror);
  bot("diferente", "igual\na");
  bot("diferente", "igual\nb", mirror);
  bot("ativo", "c");
  bot("copia", "d", mirror);
  assert.deepEqual(codes(await run(0)), []);
  const report = await run(3, "--mirror", mirror);
  assert.deepEqual(codes(report), ["mirror_diff", "mirror_missing", "soul_missing"]);
  assert.equal(report.findings.find(f => f.code === "mirror_diff").line, 2);
  assert.deepEqual(report.findings.map(f => f.bot).sort(), ["ativo", "copia", "diferente"]);
});

test("teto, parágrafo repetido e validade ISO real", async t => {
  const { bot, run } = fixture(t);
  const paragraph = "Confira o resultado e registre o recibo completo antes de encerrar a tarefa.";
  const lines = [paragraph, "", paragraph, "", "Expira: 2000-01-01", "expira: 2001-02-29", "expires: 2999-01-01"];
  while (lines.length < 60) lines.push("");
  bot("rotina", lines.join("\n") + "\n");
  assert.deepEqual(codes(await run(3)), ["duplicate_paragraph", "expired_rule"]);
  bot("rotina", lines.join("\n") + "\nlinha extra");
  const report = await run(3);
  assert.deepEqual(codes(report), ["duplicate_paragraph", "expired_rule", "line_budget_exceeded"]);
  assert.deepEqual(report.findings.map(f => f.line).sort((a, b) => a - b), [3, 5, 61]);
});

test("falha isolada por entrada, inclusive com perfil inválido e junção", async t => {
  const { root, bot, souls, profile, run } = fixture(t);
  bot("binario", Buffer.from([0, 1]));
  bot("grande", "x".repeat(300000));
  bot("vazio");
  bot("ok", "`aihaus-studio antigo`\nAbra Needs you direto ao titular.");
  const outside = path.join(root, "externo");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "SOUL.md"), "`aihaus-studio externo`");
  symlinkSync(outside, path.join(souls, "atalho"), "junction");
  for (const invalid of ["{nao-divulgar", "null", '{"organizations":[{}]}', '{"needs_you_spoc":"invalido"}']) {
    writeFileSync(profile, invalid);
    const report = await run(2);
    assert.deepEqual(report.issues, ["invalid_profile"]);
    assert.deepEqual(codes(report), ["binary_file", "file_too_large", "soul_missing", "unknown_command", "unsafe_link"]);
    assert.equal(report.files_scanned, 1);
    assert.doesNotMatch(JSON.stringify(report), /nao-divulgar|externo/);
  }
});

test("opções inválidas não vazam argumentos", async t => {
  const { run } = fixture(t);
  const report = await run(2, "--nao-divulgar");
  assert.match(report.error, /Uso: soul-audit/);
  assert.doesNotMatch(JSON.stringify(report), /nao-divulgar/);
});

test("filtra identificadores sensíveis e não confunde argumento citado com opção", async t => {
  const { bot, run } = fixture(t);
  bot("segredo-reservado", [
    "`aihaus-studio segredo-reservado`",
    "`aihaus-studio watchdog --segredo-reservado=valor`",
    '`aihaus-studio heavy-run --command="node --test --outro argumento"`',
  ].join("\n"));
  const report = await run(3);
  assert.deepEqual(codes(report), ["unknown_command", "unknown_option"]);
  assert.doesNotMatch(JSON.stringify(report), /segredo|reservado|valor|argumento/);
});

test("recusa junção intermediária e conserva achados mesmo sem espelho acessível", async t => {
  const { root, bot, run, mirror } = fixture(t);
  const link = path.join(root, "link");
  mkdirSync(path.join(mirror, "souls"));
  symlinkSync(mirror, link, "junction");
  bot("agente", "`aihaus-studio antigo`");
  const report = await run(2, "--mirror", path.join(link, "souls"));
  assert.deepEqual(report.issues, ["mirror_unavailable"]);
  assert.deepEqual(codes(report), ["unknown_command"]);
});

test("exceções de roteamento e escopo mantêm a auditoria conservadora", async t => {
  const { bot, run, profile } = fixture(t, { needs_you_spoc: "pm_global", projects: [{ id: "alfa" }] });
  bot("pm-global", "Abra Needs you diretamente ao titular.");
  bot("agente", "O perfil tem 3 campos.\nNunca abra Needs you direto ao titular.\nDespache um revisor com `--reserve <worker|reviewer>`.");
  assert.equal((await run(0)).status, "healthy");
  writeFileSync(profile, "{}");
  bot("agente", "Abra Needs you diretamente ao titular.");
  assert.deepEqual(codes(await run(0)), []);
  bot("agente", "O portão usa `diff-check`. Não altere a base.\nEnfileire **todo teste**. Nunca pare a fila.");
  assert.deepEqual(codes(await run(3)), ["missing_checks_green", "missing_heavy_run"]);
});

test("os templates publicados passam sem alertas com o perfil de exemplo", async t => {
  const { bot, run } = fixture(t, JSON.parse(readFileSync("setup/templates/agency-profile.example.json", "utf8")));
  for (const role of ["po", "sre-infra", "watcher", "optimizer", "pm-global"]) {
    bot(role, readFileSync("setup/templates/souls/" + role + ".example.md", "utf8"));
  }
  assert.deepEqual(codes(await run(0)), []);
});
