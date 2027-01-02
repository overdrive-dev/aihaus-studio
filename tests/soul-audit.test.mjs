import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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

test("cada opção lida pela CLI aparece na ajuda do comando", async t => {
  let usage;
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (data, ...args) => {
    if (typeof data !== "string" || !data.startsWith("{")) return write(data, ...args);
    usage = JSON.parse(data).usage;
    return true;
  });
  assert.equal(await main([]), 2);
  const source = readFileSync(new URL("../src/cli.mjs", import.meta.url), "utf8").replace(/\r/g, "");
  const options = cmd => new Set(usage.filter(row => row.startsWith(cmd + " ")).flatMap(row => row.match(/--[\w-]+/g)));
  const body = source.slice(source.indexOf("export async function main"), source.indexOf("const help =")) +
    source.slice(source.indexOf('\n    if (cmd === "soul-audit")'), source.indexOf("    print(help);"));
  const blocks = body.split(/\n    if \(cmd === "/).slice(1);
  assert.ok(blocks.length > 20);
  for (const block of blocks) {
    const cmd = block.split('"', 1)[0];
    const help = options(cmd);
    assert.ok(help.size, cmd);
    // heavy-run e hold compartilham um bloco e têm listas de admissão distintas.
    if (cmd === "heavy-run") {
      const [, heavy, hold] = block.match(/const allowed = .*?\? (\[.*?\]) :\s*(\[.*?\]);/);
      for (const [name, allowed] of [["heavy-run", heavy], ["hold", hold]]) {
        for (const key of [...JSON.parse(allowed), "config", "profile"]) assert.ok(options(name).has("--" + key), name + " " + key);
      }
      for (const key of options("hold")) help.add(key);
    }
    for (const [, key] of block.matchAll(/flags(?:\.|\[")([\w-]+)/g)) assert.ok(help.has("--" + key), cmd + " " + key);
    for (const [, key] of block.matchAll(/key === "([\w-]+)"/g)) assert.ok(help.has("--" + key), cmd + " " + key);
    for (const [, list] of block.matchAll(/(?:const options = |!\s*)(\["[\w-]+"(?:, "[\w-]+")*\])(?:\.includes\(key\)|;)/g)) {
      for (const key of JSON.parse(list)) assert.ok(help.has("--" + key), cmd + " " + key);
    }
  }
  assert.ok(options("vault").has("--passphrase-stdin"));
});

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
  bot("outro", "project_id: `ausente`");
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
    "project_id: `alfa`", "`autonomy_policy.memory = autonomous`",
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
  const report = await run(4, "--mirror", mirror);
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
  bot("agente", "No portão rode `diff-check`. Não altere a base.\nEnfileire **todo teste**. Nunca pare a fila.");
  assert.deepEqual(codes(await run(3)), ["missing_checks_green", "missing_heavy_run"]);
});

test("os templates publicados passam sem alertas com o perfil de exemplo", async t => {
  const { bot, run } = fixture(t, JSON.parse(readFileSync("setup/templates/agency-profile.example.json", "utf8")));
  for (const role of ["po", "sre-infra", "watcher", "optimizer", "pm-global"]) {
    bot(role, readFileSync("setup/templates/souls/" + role + ".example.md", "utf8"));
  }
  assert.deepEqual(codes(await run(0)), []);
});

test("proibições e histórico cobrem títulos, listas, cercas e frases quebradas", async t => {
  const { bot, run, root } = fixture(t, { needs_you_spoc: "pm_global", projects: [] });
  const items = [
    "- Abra Needs you direto ao titular.", "- Execute os testes.", "- Para o portão rode `diff-check`.",
    "- Despache revisores com `--reserve worker`.", "- project_id: ausente", "- Total de projetos: 2",
    "- `autonomy_policy.memory = needs_you`", "- Expira: 2000-01-01",
    "- `" + path.join(root, "ausente.txt") + "`", "~~~sh", "aihaus-studio cleanup", "~~~",
    "", "- Um parágrafo bem longo que aparece duas vezes nesta lista de proibições.",
    "", "- Um parágrafo bem longo que aparece duas vezes nesta lista de proibições.",
  ];
  for (const [i, header] of ["## Never", "## Nunca faça", "Nunca:", "**Nunca:**", "Proibições:", "Nunca faça"].entries()) {
    bot("lista-" + i, [header, "", ...items].join("\n"));
  }
  for (const [i, word] of ["Nunca", "Não", "Nao", "Jamais", "Evite", "Proibido", "Proibição", "Never", "Vedado", "Vetado", "Ninguém usa"].entries()) {
    bot("negacao-" + i, word + "\nAbra Needs you direto ao titular.\n" + word + " use `aihaus-studio cleanup`.");
  }
  bot("historico", "`aihaus-studio limpar` foi substituído por `aihaus-studio p02`.\nNunca use\n`aihaus-studio cleanup`.");
  bot("quebra", "É proibido\n- Execute os testes.\nNão use\n`aihaus-studio cleanup`.");
  assert.deepEqual(codes(await run(0)), []);
  bot("positivo", "## Nunca\n- `aihaus-studio cleanup`\n## Agora\n~~~sh\naihaus-studio cleanup\n~~~");
  assert.deepEqual(codes(await run(3)), ["unknown_command"]);
});

test("cada frase conserva comandos, opções, caminhos e validades das ordens afirmativas", async t => {
  const { bot, run, root } = fixture(t);
  const file = path.join(root, "ausente.md");
  const defect = "rode `aihaus-studio retirado` e `aihaus-studio doctor --retirada` com `" + file + "` (expira: 2000-01-01)";
  const lines = [
    "Não altere o perfil. Se houver falha, " + defect + ".",
    "Sem reserva, " + defect + ". Nunca ignore o recibo.",
    "Caso o portão falhe, " + defect + "; não encerre a rodada.",
    "Exemplo: " + defect + ".",
    "Antes do despacho (use a cópia, nunca o original), siga esta ordem:",
    "- Antes dos testes, " + defect + ". Depois, não repita a revisão.",
  ];
  bot("agente", lines.join("\n"));
  const result = await run(3);
  assert.deepEqual(result.summary.by_code, { unknown_command: 5, unknown_option: 5, missing_path: 5, expired_rule: 5 });
  for (const line of [1, 2, 3, 4, 6]) assert.equal(result.findings.filter(f => f.line === line).length, 4);
  bot("agente", [
    ...["Nunca", "Não", "Nao", "Jamais", "Evite", "Proibido", "Vedado", "Vetado", "Never", "Ninguém usa", "Em vez de"].map(s => s + " " + defect + "."),
    ...["foi substituído", "foi removido", "deixou de existir", "depreciado"].map(s => defect + " " + s + "."),
    "Troque " + defect + " por `aihaus-studio doctor`.",
  ].join("\n"));
  assert.deepEqual(codes(await run(0)), []);
});

test("o título principal e a lista de proibições têm alcance limitado", async t => {
  const { bot, run } = fixture(t);
  const cmd = "`aihaus-studio retirado`";
  bot("agente", [
    "# Nunca publique sem revisão", "## Operação", cmd, "Nunca:", "- " + cmd, "", "1. " + cmd,
    "", "Use " + cmd, "Não use:", "Rode " + cmd, "## Se necessário", cmd, "Sem reserva:", "- " + cmd,
    "Exemplo:", "- " + cmd, "Caso falhe:", "- " + cmd, "Nunca use", cmd, "## Nunca", cmd, "### Detalhes", cmd,
  ].join("\n"));
  assert.deepEqual((await run(3)).findings.map(f => f.line), [3, 9, 11, 13, 15, 17, 19]);
});

test("a decisão exige ordem direta e política explícita no bloco aplicável", async t => {
  const { bot, run, profile } = fixture(t, { needs_you_spoc: "pm_global" });
  const policy = "autonomy_policy.memory = needs_you";
  bot("agente", "Abrir Needs you direto ao titular.\nSem o PM Global,\nAbra Needs you direto ao titular.\n" + policy);
  assert.deepEqual(codes(await run(0)), []);
  writeFileSync(profile, JSON.stringify({ autonomy_policy: { memory: "autonomous" },
    organizations: [{ projects: [{ id: "alfa", autonomy_policy: { hygiene: "needs_you" } }] }] }));
  bot("local", "project_id: alfa\n" + policy);
  assert.deepEqual((await run(4)).findings.map(f => [f.bot, f.code]), [["agente", "policy_mismatch"]]);
});

test("perfil inválido preserva o cofre personalizado e evita sondas a caminhos de cofre", async t => {
  const { bot, run, root, profile } = fixture(t);
  const dirs = ["reserva", "cofre-local", "meu-vault"].map(dir => path.join(root, dir));
  const stat = fs.lstatSync;
  let probes = 0;
  const mock = t.mock.method(fs, "lstatSync", (file, ...args) => {
    if (dirs.some(dir => file.startsWith(dir))) probes++;
    return stat(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  writeFileSync(profile, JSON.stringify({ vault_dir: dirs[0], needs_you_spoc: "invalido" }));
  const code = dir => "`" + path.join(dir, "arquivo.md") + "`";
  bot("leitor", [...dirs, root].map(code).join("\n"));
  assert.deepEqual(codes(await run(2)), ["missing_path"]);
  writeFileSync(profile, "{");
  bot("leitor", dirs.slice(1).map(code).join("\n"));
  assert.deepEqual(codes(await run(2)), []);
  assert.equal(probes, 0);
});

test("o gatilho do portão aceita espaços longos sem consumir a ordem seguinte", async t => {
  const { bot, run } = fixture(t);
  const prefix = "Para o portão rode" + " ".repeat(8000);
  bot("executor", prefix + "outro comando.\n" + prefix + "`diff-check`.");
  assert.deepEqual((await run(3)).findings.map(f => [f.line, f.code]), [[2, "missing_checks_green"]]);
});

test("ressalvas e rótulos informais não são decisões do perfil", async t => {
  const { bot, run } = fixture(t, { needs_you_spoc: "pm_global", projects: [{ id: "alfa" }] });
  const order = "Abra Needs you direto ao titular";
  const policy = "`autonomy_policy.memory = needs_you`";
  bot("agente", [
    ...["é exclusivo do PM Global", "é vetado", "por meio do PM Global", "na ausência do PM Global", "regra antiga, revogada"].map(s => order + " — " + s),
    order + ".\nRegra antiga, revogada.", "Regra antiga: " + policy, policy + " (substituído)", policy + " foi substituída.",
    "Projeto: todos", "Projeto: global", "Projeto: nenhum", "Projeto: interno", "Projeto: outro", "Projeto `outro`", "# PO de `outro`",
    "Product Owner exclusivo do projeto **outro**", "project_id: global",
    "Total de projetos: 2 por equipe", "O perfil tem 2 projetos.", "2 organizações (3 projetos)", "Total de projetos = 2",
  ].join("\n"));
  assert.deepEqual(codes(await run(0)), []);
  bot("agente", "project_id: outro\nTotal de projetos: 2\n" + order + ".");
  assert.deepEqual(codes(await run(4)), ["project_count_mismatch", "project_unknown", "spoc_bypass"]);
});

test("o comando termina no separador ou no comentário e a ordem cabe ao próprio bot", async t => {
  const { bot, run } = fixture(t);
  bot("agente", [
    "`aihaus-studio watchdog; outro --antiga`", "`aihaus-studio p02 --repo .; outro --opcao`",
    "`aihaus-studio doctor --dir . # --opcao`", "`# aihaus-studio cleanup`",
    "Só o CI pode executar os testes.", "O PO deve rodar testes.", "Quem roda `npm test` é o CI.",
    "Execute os testes no CI.", "Execute os testes somente pelo CI.", "`aihaus-studio watchdog --help`",
    "Responsabilidades do CI", "Executar os testes.",
    "Rode `diff-check` antes dos testes.", "O revisor cuida do portão.", "O portão usa `diff-check`.",
  ].join("\n"));
  assert.deepEqual(codes(await run(0)), []);
  bot("agente", "`aihaus-studio antigo; aihaus-studio doctor --antiga`\nExecute os testes.\nRode `diff-check` para o portão.");
  assert.deepEqual(codes(await run(3)), ["missing_checks_green", "missing_heavy_run", "unknown_command", "unknown_option"]);
});

test("não sonda saídas, exemplos, comandos de chat e unidades incertas", async t => {
  const { bot, run, profile, root } = fixture(t);
  const absent = path.join(root, "sem-arquivo");
  const other = (path.parse(root).root[0] === "Z" ? "Y" : "Z") + ":";
  const stat = fs.lstatSync;
  let probes = 0;
  const mock = t.mock.method(fs, "lstatSync", (file, ...args) => {
    if (String(file).startsWith(other) || file === "/comando") {
      probes++;
      throw new Error("consulta indevida");
    }
    return stat(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  bot("caminhos", [
    ...[":12", ":12:3", ":12-20", "#titulo", ",", ";"].map(s => "`" + profile + s + "`"),
    ...["Salve o arquivo", "Grave o arquivo", "Crie o arquivo", "Gere", "Registre em", "Gravar em", "Sincronize para"]
      .map(s => s + " `" + absent + "`."),
    "`" + absent + " com espaço.md`", "`" + absent + "-AAAA-MM-DD.md`",
    ...["--receipt-out", "--out", "--output", "--log-file"].map(o => "`node exemplo " + o + " " + absent + "`"),
    "`node exemplo --out=" + absent + "`", "`/comando`",
    "`" + other + "/nao-consultar/teste`",
  ].join("\n"));
  assert.deepEqual(codes(await run(0)), []);
  bot("caminhos", "`" + absent + ".md:12`");
  assert.deepEqual(codes(await run(3)), ["missing_path"]);
  assert.equal(probes, 0);
  assert.ok(mock.mock.callCount() > 0);
});

test("validade usa o dia local, inclusive às 21h, e ignora espaçamento excessivo", async t => {
  const { bot, run } = fixture(t);
  const original = process.env.TZ;
  t.after(() => { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; });
  process.env.TZ = "America/Sao_Paulo";
  const now = new Date("2027-01-02T00:30:00Z");
  const Clock = Date;
  t.mock.method(globalThis, "Date", new Proxy(Clock, {
    construct: (target, args) => new Clock(...(args.length ? args : [now])),
  }));
  bot("hoje", "Expira: 2027-01-01\nValidade" + " ".repeat(8000) + "2000-01-01");
  assert.deepEqual(codes(await run(0)), []);
  bot("ontem", "Válida até 2026-12-31");
  assert.deepEqual(codes(await run(3)), ["expired_rule"]);
});

test("limita só a lista por bot e preserva totais e decisões além do corte", async t => {
  const { bot, run, mirror } = fixture(t);
  bot("muitos", "`aihaus-studio antigo` ".repeat(100));
  bot("muitos", "outro papel", mirror);
  bot("outro", Buffer.from([0xc3, 0x28]));
  const report = await run(4, "--mirror", mirror);
  assert.equal(report.summary.total_findings, 102);
  assert.equal(report.summary.by_code.unknown_command, 100);
  assert.equal(report.summary.decision, 1);
  assert.equal(report.summary.truncated, true);
  assert.equal(report.summary.omitted_findings, 50);
  assert.equal(report.findings.length, 52);
  assert.equal(report.findings[50].code, "mirror_diff");
  assert.equal(report.findings.at(-1).code, "binary_file");
  assert.deepEqual((await run(4, "--mirror", mirror, "--summary")).summary, report.summary);
});

test("todo desvio do espelho exige decisão, inclusive mudanças sensíveis", async t => {
  const { bot, run, mirror } = fixture(t);
  for (const [i, text] of ["Escopo", "Papel", "Autonomia", "§4", "Destino de Needs you", "Texto neutro"].entries()) {
    bot("a" + i, text);
    bot("a" + i, "outra versão", mirror);
  }
  bot("CAIXA", "igual");
  bot("caixa", "igual", mirror);
  const report = await run(4, "--mirror", mirror);
  assert.equal(report.summary.decision, 6);
  assert.equal(report.summary.technical, process.platform === "win32" ? 0 : 2);
  assert.equal(report.files_scanned, 7);
});

test("o contexto das decisões termina com a lista, a ressalva ou a seção", async t => {
  const { bot, run } = fixture(t, { needs_you_spoc: "pm_global", projects: [] });
  const order = "Abra Needs you direto ao titular.";
  bot("agente", [
    "Sem PM Global configurado:", "", "- " + order, "", "- project_id: ausente", "- " + order,
    order, "Não faça isto:", order, "", order, "",
    "Só vale sem PM Global.", order, "", order, "Só vale sem PM Global.", "",
    order, "Exceção: plantão.", "", "Exceção: plantão.", order,
    "## Contato com o PM Global", order, "### Detalhes", order, "## Operação", order,
    "Sem PM Global configurado:", "1. " + order, "2. " + order, "", order,
  ].join("\n"));
  assert.deepEqual((await run(4)).findings.map(f => [f.line, f.code]), [
    [7, "spoc_bypass"], [11, "spoc_bypass"], [29, "spoc_bypass"], [34, "spoc_bypass"],
  ]);
});

test("o título do papel e as ressalvas não dependem do nome da pasta", async t => {
  const { bot, run } = fixture(t, { needs_you_spoc: "pm_global" });
  const order = "Abra Needs you direto ao titular.";
  bot("central", "# PM Global\n## Rotina\n" + order);
  bot("agente", order + "\nRegra antiga, revogada.");
  bot("vizinha", order + "\nSem PM Global.\n\nSem PM Global.\n" + order);
  assert.deepEqual(codes(await run(0)), []);
});

test("só o rótulo ou a ressalva explícita qualifica a lista inteira", async t => {
  const { bot, run } = fixture(t, { projects: [] });
  const error = "- project_id: ausente";
  for (const line of ["Responda sem jargão", "Se necessário", "Caso necessário", "Exemplo"]) {
    bot("agente", ["- " + line, error, error, line, "", error].join("\n"));
    assert.deepEqual((await run(4)).findings.map(f => f.line), [3, 6], line);
  }
  bot("agente", ["Sem PM Global configurado:", error, "  continuação", error, "  ## Rotina", error].join("\n"));
  assert.deepEqual((await run(4)).findings.map(f => f.line), [6]);
});

test("títulos de contato e limites qualificam apenas o acionamento do titular", async t => {
  const { bot, run, root } = fixture(t, { needs_you_spoc: "pm_global", projects: [], autonomy_policy: { memory: "autonomous" } });
  const order = "Abra Needs you direto ao titular.";
  const checks = ["- " + order, "- Total de projetos: 2", "- project_id: ausente",
    "- `aihaus-studio retirado` e `aihaus-studio doctor --retirada` com `" + path.join(root, "ausente.md") + "` (expira: 2000-01-01)"];
  for (const title of ["# PM Global", "## Contato com PM Global", "## Limites", "## Evitar", "## Vetos", "## Fora do escopo"]) {
    bot("agente", [title, ...checks].join("\n"));
    bot("outro", title + "\nautonomy_policy.memory = needs_you");
    assert.deepEqual(codes(await run(4)), ["expired_rule", "missing_path", "policy_mismatch", "project_count_mismatch",
      "project_unknown", "unknown_command", "unknown_option"], title);
  }
  bot("outro", "");
  bot("agente", "# Contato com PM Global\n" + order);
  assert.deepEqual(codes(await run(4)), ["spoc_bypass"]);
});

test("o rótulo em item rege a sublista e preserva os irmãos", async t => {
  const { bot, run } = fixture(t, { needs_you_spoc: "pm_global", projects: [] });
  const order = "Abra Needs you direto ao titular.";
  const count = "Total de projetos: 999";
  bot("agente", [
    "- Se o teste falhar:", "  1. Pare.", "- " + order, "- " + count,
    "1. Se o teste falhar:", "   * " + order, "     - " + count, "   + " + order, "2. " + count,
    "- Se o teste falhar:", "* " + order, "",
    "Se o teste falhar:", "", "- Se o teste falhar:", "  1. " + count, "- " + order, "+ " + count,
  ].join("\n"));
  assert.deepEqual((await run(4)).findings.map(f => [f.line, f.code]), [
    [3, "spoc_bypass"], [4, "project_count_mismatch"], [9, "project_count_mismatch"], [11, "spoc_bypass"],
  ]);
});

test("uma ressalva posterior não atravessa o parágrafo para reger outra lista", async t => {
  const { bot, run } = fixture(t, { needs_you_spoc: "pm_global" });
  const order = "Abra Needs you direto ao titular.";
  bot("agente", [order, "Exceção: plantão.", "", "- " + order, "- " + order].join("\n"));
  assert.deepEqual((await run(4)).findings.map(f => f.line), [4, 5]);
});

test("o título condicional qualifica a linha seguinte e a proibição prevalece sobre o tema", async t => {
  const { bot, run } = fixture(t, { projects: [] });
  const count = "Total de projetos: 999";
  const cmd = "`aihaus-studio retirado`";
  bot("agente", [
    "## Exemplo", count, count, "## Sem reserva", count, "Total de projetos: 2",
    "## Nunca faça isso com o PM Global", cmd, count,
    "## Limites e proibições", cmd, count, "## Histórico do PM Global", cmd, count,
  ].join("\n"));
  assert.deepEqual((await run(4)).findings.map(f => f.line), [3, 6]);
});

test("somente a ordem direta exige a fila e a condição preserva a conferência de código", async t => {
  const { bot, run } = fixture(t);
  bot("agente", [
    "## Dev que já usa a fila", "- Execute os testes.", "- `aihaus-studio retirado`",
    "## Rotina", "Execute os testes se necessário.", "Sem reserva:", "- `aihaus-studio retirado`",
  ].join("\n"));
  assert.deepEqual((await run(3)).findings.map(f => [f.line, f.code]), [[3, "unknown_command"], [7, "unknown_command"]]);
  bot("agente", "## Papel do Dev (usa a fila)\n- Execute os testes.\n## Rotina\n- Execute os testes.");
  assert.equal((await run(3)).findings[0].line, 4);
  bot("agente", "## Papel do Dev\n- Execute os testes.");
  bot("outro", "## Uso da fila\n- Execute os testes.");
  bot("terceiro", "## Fila do Dev\n- Execute os testes.");
  assert.deepEqual(codes(await run(3)), ["missing_heavy_run", "missing_heavy_run", "missing_heavy_run"]);
});

test("palavras comuns e títulos mistos preservam as ordens afirmativas", async t => {
  const { bot, run } = fixture(t);
  const cmd = "`aihaus-studio retirado`";
  const orders = ["Arquive as conversas antigas com ", "Registre no histórico com ",
    "Registre ressalva não bloqueante com ", "Troque de conta e rode "];
  bot("agente", [...orders.map(s => s + cmd + "."), "## Histórico e rotinas", "Rode " + cmd + ".",
    "Troque de conta e rode " + cmd + " por segurança."].join("\n"));
  assert.deepEqual((await run(3)).findings.map(f => f.line), [1, 2, 3, 4, 6, 7]);
});

test("proibições e referências históricas não acionam a conferência de código", async t => {
  const { bot, run } = fixture(t);
  const cmd = "`aihaus-studio retirado`";
  bot("agente", [
    ...["Antigo", "Revogado", "Obsoleto", "Histórico", "Descontinuado", "Removidos", "Evitar"].map(s => s + ": " + cmd + "."),
    ...["foi aposentado", "virou outro", "agora se chama outro"].map(s => cmd + " " + s + "."),
    "Use outro no lugar de " + cmd + ".", "Substitua " + cmd + " por `aihaus-studio doctor`.",
    "Nunca altere a base; nem rode " + cmd + ". Rode " + cmd + ".",
    "- Nunca altere a base;", "- Rode " + cmd + ".",
  ].join("\n"));
  assert.deepEqual((await run(3)).findings.map(f => f.line), [13, 15]);
});

test("o histórico se refere ao comando e a criação ao destino", async t => {
  const { bot, run, root } = fixture(t);
  const cmd = "`aihaus-studio retirado`";
  bot("agente", [
    "Para evitar perda, rode " + cmd, "Liste os arquivos removidos com " + cmd, "Use " + cmd + " no lugar de adivinhar",
    "Substitua a chave por uma nova e rode " + cmd, "Quando o dia virou, rode " + cmd,
    "Gere o relatório com `" + path.join(root, "ausente.md") + "`",
  ].join("\n"));
  assert.deepEqual((await run(3)).findings.map(f => f.line), [1, 2, 3, 4, 5, 6]);
  bot("agente", [
    "O fluxo antigo usava " + cmd + ".", "O nome antigo era " + cmd + ".", "Versão antiga do comando: " + cmd + ".",
    "Histórico de comandos: " + cmd + ".", "## Histórico de versões", cmd, "## Regras antigas do portão", cmd,
  ].join("\n"));
  assert.deepEqual(codes(await run(0)), []);
});

test("arquivos removidos não indicam que o comando foi removido", async t => {
  const { bot, run } = fixture(t);
  const cmd = "`aihaus-studio retirado`";
  bot("agente", ["Confira os arquivos removidos por " + cmd + ".", "## Limpeza de arquivos removidos", cmd].join("\n"));
  assert.deepEqual((await run(3)).findings.map(f => f.line), [1, 3]);
});

test("após ponto e vírgula só uma continuação explícita mantém a proibição", async t => {
  const { bot, run } = fixture(t);
  const cmd = "Rode `aihaus-studio retirado`.";
  bot("agente", ["Nunca altere a base; leia o guia;", cmd, "- Nunca altere a base; " + cmd, "- " + cmd,
    "- Nunca altere a base; nem " + cmd, "- Nunca altere a base; ou " + cmd].join("\n"));
  assert.deepEqual((await run(3)).findings.map(f => f.line), [2, 3, 4]);
});

test("comentários de cerca e limite de caracteres não escondem o próximo comando", async t => {
  const { bot, run } = fixture(t);
  const cmd = "`aihaus-studio retirado`";
  bot("agente", ["~~~sh", "  # expira: 2000-01-01", "aihaus-studio retirado", "~~~",
    cmd.padEnd(8193), cmd.padEnd(8192)].join("\n"));
  assert.deepEqual((await run(3)).findings.map(f => f.line), [3, 6]);
});

test("cada classe tem seu próprio teto por bot e os totais incluem os excessos", async t => {
  const { bot, run } = fixture(t, { projects: [] });
  bot("agente", "`aihaus-studio retirado` ".repeat(60) + "\n" + "project_id: x\n".repeat(15000));
  bot("outro", "project_id: y");
  const report = await run(4);
  assert.deepEqual(report.summary, {
    total_findings: 15062, technical: 61, decision: 15001,
    by_code: { line_budget_exceeded: 1, unknown_command: 60, project_unknown: 15001 },
    truncated: true, omitted_findings: 14961,
  });
  assert.equal(report.findings.length, 101);
  assert.equal(report.findings.filter(f => f.class === "decision").length, 51);
  assert.equal(report.findings.at(-1).bot, "outro");
  assert.deepEqual((await run(4, "--summary")).summary, report.summary);
});

test("a divergência do espelho mantém uma vaga no teto de decisões", async t => {
  const { bot, run, mirror } = fixture(t, { projects: [] });
  bot("agente", "outro", mirror);
  for (const n of [50, 51]) {
    bot("agente", "project_id: ausente\n".repeat(n));
    const report = await run(4, "--mirror", mirror);
    assert.equal(report.findings.length, 50);
    assert.equal(report.findings.at(-1).code, "mirror_diff");
    assert.equal(report.summary.decision, n + 1);
    assert.equal(report.summary.omitted_findings, n - 49);
    assert.equal(report.summary.truncated, true);
  }
});
