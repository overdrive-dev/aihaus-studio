import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { connect } from "node:net";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { compileGraph, conflictingOutputs, estimateTokens, validateGraph, validOutputPath } from "../src/icm-core.mjs";
import { importFactoryGraph, loadPolicyTexts } from "../src/reverse-parser.mjs";
import { buildStandaloneHtml } from "../src/build-html.mjs";
import { main, verifyWithFactory } from "../src/cli.mjs";
import { startServer } from "../src/server.mjs";

const STUDIO_ROOT = path.resolve(import.meta.dirname, "..");
const FACTORY_DIR = process.env.AIHAUS_FACTORY_DIR || path.resolve(STUDIO_ROOT, "../aihaus-factory");
const HAS_FACTORY = existsSync(path.join(FACTORY_DIR, "src/doctor.mjs"));

test("o comando de teste inclui cada arquivo da suíte uma única vez", () => {
  const { scripts } = JSON.parse(readFileSync(path.join(STUDIO_ROOT, "package.json"), "utf8"));
  const files = readdirSync(import.meta.dirname).filter((name) => name.endsWith(".test.mjs"));
  const listed = scripts.test.split(/\s+/).filter((arg) => arg.endsWith(".test.mjs"));
  assert.deepEqual(listed.sort(), files.map((name) => "tests/" + name).sort());
});

function outputFixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "icm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const graph = JSON.parse(readFileSync(path.join(STUDIO_ROOT, "graphs/factory-v8.icm-flow.json")));
  const file = path.join(dir, "graphs", "graph.json");
  const out = path.join(dir, "dist", "compiled-icm");
  mkdirSync(path.dirname(file));
  const reject = (...args) => {
    const res = spawnSync(process.execPath, [path.join(STUDIO_ROOT, "bin/aihaus-studio.mjs"), ...args], { encoding: "utf8" });
    assert.equal(res.status, 2, res.stderr || res.stdout);
    assert.match(res.stdout, /invalid_output_path/);
  };
  return { dir, graph, file, out, reject };
}

async function localServer(t, file, mode) {
  const write = process.stdout.write.bind(process.stdout);
  let printed;
  const output = t.mock.method(process.stdout, "write", (data, ...args) => {
    if (typeof data !== "string") return write(data, ...args);
    printed = JSON.parse(data);
    return true;
  });
  const server = startServer({ graphPath: file, mode, port: 0 });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  output.mock.restore();
  const { address, port } = server.address();
  assert.equal(printed.url, "http://127.0.0.1:" + port);
  assert.equal(address, "127.0.0.1");
  const send = async (route, headers, body) => {
    const req = request({ host: address, port, path: route, method: body === undefined ? "GET" : "POST", headers });
    // A resposta pode terminar enquanto o cliente ainda escreve o corpo.
    const errors = [];
    const closed = headers?.Connection === "close" && new Promise((resolve) => {
      req.on("error", (err) => errors.push(err));
      req.once("socket", (socket) => socket.once("close", resolve));
    });
    req.end(body);
    const [res] = await once(req, "response");
    let text = "";
    for await (const chunk of res.setEncoding("utf8")) text += chunk;
    if (closed) {
      await closed;
      assert.ok(res.complete);
      for (const err of errors) {
        if (res.statusCode < 400 || res.statusCode >= 500 || !["EPIPE", "ECONNRESET"].includes(err.code)) throw err;
      }
    }
    return { status: res.statusCode, headers: res.headers, text };
  };
  return { port, send, server };
}

test("servidor: confere Host em leituras e gravações e recusa antes de interpretar o corpo", async (t) => {
  const { file, out, graph } = outputFixture(t);
  writeFileSync(file, "{}");
  const { port, send } = await localServer(t, file);
  const json = { "Content-Type": "application/json" };
  const body = JSON.stringify({ graph });
  async function refuse(route, headers, data, status, reason) {
    const res = await send(route, headers, data);
    assert.equal(res.status, status, route + " " + JSON.stringify(headers));
    assert.match(JSON.parse(res.text).error, reason);
    assert.equal(res.headers["access-control-allow-origin"], undefined);
    assert.equal(readFileSync(file, "utf8"), "{}");
    assert.equal(existsSync(out), false);
  }
  for (const Host of ["example.invalid:" + port, "localhost:1", "127.0.0.1"]) {
    await refuse("/api/graph", { Host }, undefined, 403, /Host/);
    await refuse("/api/save", { Host, ...json }, body, 403, /Host/);
  }
  await refuse("/api/save", { ...json, "Sec-Fetch-Site": "same-site" }, body, 403, /Sec-Fetch-Site/);
  for (const route of ["/api/save", "/api/compile", "/api/translate", "/api/verify"]) {
    await refuse(route, { ...json, Origin: "null" }, "{", 403, /Origin/);
    await refuse(route, { ...json, "Sec-Fetch-Site": "cross-site" }, "{", 403, /Sec-Fetch-Site/);
    await refuse(route, {}, "{", 415, /Content-Type/);
  }
  for (const Origin of ["", "http://example.invalid", "http://localhost:" + port, "http://127.0.0.1:1"]) {
    await refuse("/api/compile", { ...json, Origin }, body, 403, /Origin/);
  }
  for (const type of ["text/plain", "application/jsonp", "application/json; extra=value"]) {
    await refuse("/api/save", { "Content-Type": type }, body, 415, /Content-Type/);
  }
});

test("servidor: normaliza caixa e porta padrão e prioriza Origin sobre Sec-Fetch-Site", async (t) => {
  const { file, graph } = outputFixture(t);
  writeFileSync(file, JSON.stringify(graph));
  const { port, send, server } = await localServer(t, file);
  const headers = { HOST: "LOCALHOST:" + port, "CONTENT-TYPE": "APPLICATION/JSON; CHARSET=UTF-8" };
  const post = (extra) => send("/api/compile", { ...headers, ...extra }, "{}");
  assert.equal((await post({ "Sec-Fetch-Site": "none" })).status, 200);
  assert.equal((await post({ Origin: "http://localhost:" + port, "Sec-Fetch-Site": "cross-site" })).status, 200);
  assert.equal((await post({ Origin: "null", "Sec-Fetch-Site": "same-origin" })).status, 403);
  for (const HOST of ["LOCALHOST", "LOCALHOST:80", "LOCALHOST:81"]) {
    // Simula a porta padrão sem abrir uma porta privilegiada.
    server.prependOnceListener("request", (req) => Object.defineProperty(req.socket, "localPort", { value: 80, configurable: true }));
    assert.equal((await post({ HOST, Origin: "http://localhost" })).status, HOST.endsWith(":81") ? 403 : 200);
  }
});

test("servidor: recusa Host e Content-Type repetidos, mesmo quando o primeiro é válido", async (t) => {
  const { file } = outputFixture(t);
  const { port, send } = await localServer(t, file);
  const headers = ["Host", "localhost:" + port, "Content-Type", "application/json"];
  for (const [name, value, status] of [["HOST", "example.invalid", 403], ["CONTENT-TYPE", "text/plain", 415]]) {
    const res = await send("/api/save", [...headers, name, value], "{}");
    assert.equal(res.status, status, res.text);
    assert.equal(existsSync(file), false);
  }
});

test("servidor: fim do teste encerra conexão com requisição pendente", { timeout: 10000 }, async (t) => {
  let socket;
  await t.test("requisição incompleta", async (sub) => {
    const { server, port } = await localServer(sub, outputFixture(sub).file);
    const client = connect(port, "127.0.0.1");
    t.after(() => client.destroy());
    const pending = once(server, "request");
    client.write("POST /api/save HTTP/1.1\r\nHost: localhost:" + port + "\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{");
    const [req] = await pending;
    socket = req.socket;
  });
  assert.ok(socket.destroyed);
});

test("servidor: entrega a recusa com corpo grande mesmo com Connection close", { timeout: 10000 }, async (t) => {
  const { file } = outputFixture(t);
  const { send } = await localServer(t, file);
  const body = Buffer.alloc(12 * 1024 * 1024);
  for (const [extra, status] of [
    [{ Origin: "null" }, 403], [{ "Content-Type": "text/plain" }, 415],
    [{}, 413], [{ "Transfer-Encoding": "chunked" }, 413],
  ]) {
    const res = await send("/api/save", { Connection: "close", "Content-Type": "application/json", ...extra }, body);
    assert.equal(res.status, status);
    assert.equal(JSON.parse(res.text).ok, false);
    assert.equal(existsSync(file), false);
  }
});

test("servidor: limita o descarte por bytes e encerra um envio incompleto", { timeout: 7000 }, async (t) => {
  const { file } = outputFixture(t);
  const { server, port } = await localServer(t, file);
  const socket = connect(port, "127.0.0.1");
  t.after(() => socket.destroy());
  let response = "";
  let discarded = 0, last = 0;
  server.once("request", (req) => req.on("data", (chunk) => {
    last = chunk.length;
    discarded += last;
  }));
  socket.on("data", (chunk) => { response += chunk; });
  // O fechamento com dados pendentes pode sinalizar reset depois da resposta.
  socket.on("error", (err) => assert.ok(["ECONNRESET", "EPIPE"].includes(err.code)));
  const closed = new Promise((resolve) => socket.once("close", resolve));
  socket.write("POST /api/save HTTP/1.1\r\nHost: localhost:" + port + "\r\nConnection: close\r\nContent-Length: 20000000\r\n\r\n");
  socket.write(Buffer.alloc(12 * 1024 * 1024));
  await closed;
  assert.match(response, /^HTTP\/1\.1 415 /);
  assert.equal(JSON.parse(response.split("\r\n\r\n")[1]).ok, false);
  assert.ok(discarded > 0 && discarded - last < 10 * 1024 * 1024);
});

for (const [mode, route] of [["studio", "/api/compile"], ["flowchart", "/api/save"]]) {
  test("servidor: salva JSON pela própria origem e pela linha de comando em " + mode, async (t) => {
    const { file, graph, out } = outputFixture(t);
    const model = mode === "studio" ? graph : JSON.parse(readFileSync(path.join(STUDIO_ROOT, "graphs/orca-workflow-v2.icm-flow.json")));
    writeFileSync(file, JSON.stringify(model));
    const { port, send } = await localServer(t, file, mode);
    const page = await send("/");
    assert.equal(page.status, 200);
    assert.equal(page.headers["content-security-policy"], "frame-ancestors 'none'");
    assert.ok(page.text.includes('fetch("' + route + '"'));
    for (const name of ["127.0.0.1", "localhost", "[::1]"]) {
      const Host = name + ":" + port;
      const headers = name === "[::1]" ? { Host, "Content-Type": "application/json; charset=utf-8" }
        : { Host, Origin: "http://" + Host, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" };
      writeFileSync(file, "{}");
      const res = await send(route, headers, JSON.stringify({ graph: model }));
      assert.equal(res.status, 200, res.text);
      assert.equal(JSON.parse(res.text).ok, true);
      assert.deepEqual(JSON.parse(readFileSync(file)), model);
    }
    if (mode === "studio") assert.ok(existsSync(path.join(out, "core", "CONTEXT.md")));
  });
}

test("saída ICM: validate aponta o nó e compile recusa nomes não portáveis", (t) => {
  const { graph } = outputFixture(t);
  const node = graph.nodes.find((n) => n.kind === "role");
  for (const file of ["../a", "core/../a", "/a", "D:a", "D:/a", "//share/a", "\\\\share\\a",
    "core\\a", "a:extra", "con.md", "a/Lpt1.txt", "COM²", "NUL .md", "aux/a", "a./b", "a ", "", 1,
    ".GiT/a", "core/GiT~1/config", "a/.git", "á".repeat(128), "a".repeat(256) + "/b"]) {
    node.icm.file = file;
    const result = validateGraph(graph);
    assert.ok(result.issues.some((i) => i.nodeId === node.id && i.code === "invalid_output_path" && i.severity === "error"), String(file));
    assert.equal(result.nodeMetrics[node.id].status, "error");
    assert.throws(() => compileGraph(graph), /invalid_output_path/);
  }
  delete node.icm.file;
  node.id = "../a";
  assert.equal(validateGraph(graph).status, "needs_attention");
  assert.throws(() => compileGraph(graph), /invalid_output_path/);
});

test("saída ICM: limite de 1024 bytes vale antes dos conflitos e nos caminhos derivados de diagrams", (t) => {
  const { file, out, reject } = outputFixture(t);
  const name = ("á".repeat(127) + "/").repeat(4) + "abcd";
  assert.equal(Buffer.byteLength(name), 1024);
  assert.equal(validOutputPath(name), true);
  assert.equal(validOutputPath(name + "x"), false);
  assert.deepEqual([...conflictingOutputs([name + "x"])], [0]);
  for (const role of [name, "../fora"]) {
    const graph = { kind: "multi_flowchart", diagrams: [{ nodes: [] }, { nodes: [{ id: "bloco", icm_binding: { role } }] }] };
    const result = validateGraph(graph);
    assert.ok(result.issues.some((i) => i.code === "invalid_output_path" && i.nodeId === "bloco"));
    writeFileSync(file, JSON.stringify(graph));
    reject("translate-jornada", "--graph", file, "--out", out);
    assert.equal(existsSync(out), false);
  }
});

test("saída ICM: conflitos entre nós e com destinos gerados aparecem antes da escrita", (t) => {
  const { graph, file, out, reject } = outputFixture(t);
  const [first, last] = graph.nodes.filter((n) => n.kind === "role");
  for (const name of ["CORE/roles", "Core/Context.MD", "adapters/orca/BLUEPRINT.JSON/a",
    first.icm.file, first.icm.file.toUpperCase(), first.icm.file.toUpperCase() + "/a"]) {
    last.icm.file = name;
    const result = validateGraph(graph);
    assert.ok(result.issues.some((i) => i.nodeId === last.id && i.code === "invalid_output_path"), name);
    if (name.toLowerCase().startsWith(first.icm.file)) assert.equal(result.nodeMetrics[first.id].status, "error");
  }
  writeFileSync(file, JSON.stringify(graph));
  reject("compile", "--graph", file, "--out", out, "--force");
  assert.equal(existsSync(out), false);
  if (HAS_FACTORY) reject("verify-with-factory", "--graph", file, "--factory", FACTORY_DIR);
});

test("saída ICM: sigma final e sigma comum colidem em arquivos e diretórios", () => {
  assert.deepEqual([...conflictingOutputs(["ος.md", "οσ.md", "ΟΣ.md"])], [0, 1, 2]);
  assert.deepEqual([...conflictingOutputs(["ς", "σ/a"])], [0, 1]);
});

test("saída ICM: avisa antes da primeira escrita e lista apenas os arquivos diferentes", async (t) => {
  const { graph, file, out } = outputFixture(t);
  writeFileSync(file, JSON.stringify(graph));
  const { files } = compileGraph(graph);
  const changed = ["core/CONTEXT.md", "core/governance/infra-squad.md"];
  const same = "core/models/hierarchy.json";
  const local = (name) => name === changed[0] ? "texto local" : "x".repeat(Buffer.byteLength(files[name]));
  for (const name of [...changed, same]) {
    const target = path.join(out, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, name === same ? files[name].replace(/\r?\n/g, "\r\n") : local(name));
  }
  const args = ["compile", "--graph", file, "--out", out];
  const warnings = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (data, ...args) => typeof data === "string" || write(data, ...args));
  t.mock.method(process.stderr, "write", (line) => {
    warnings.push(JSON.parse(line));
    for (const name of changed) assert.equal(readFileSync(path.join(out, name), "utf8"), local(name));
    assert.equal(existsSync(path.join(out, "adapters")), false);
    return true;
  });
  assert.equal(await main([...args, "--check"]), 0);
  assert.equal(readFileSync(path.join(out, changed[0]), "utf8"), "texto local");
  assert.equal(await main(args), 0);
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0].files.sort(), changed.sort());
  assert.match(warnings[0].warning, /sobrescrit/);
  for (const name of changed) assert.equal(readFileSync(path.join(out, name), "utf8"), files[name]);
  assert.equal(await main(args), 0);
  assert.equal(warnings.length, 1);
});

test("saída ICM: tradução e servidor avisam antes de sobrescrever", async (t) => {
  const { graph, file, out } = outputFixture(t);
  const name = "core/CONTEXT.md";
  const target = path.join(out, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "local");
  const cli = spawnSync(process.execPath, [path.join(STUDIO_ROOT, "bin/aihaus-studio.mjs"), "translate-jornada",
    "--graph", path.join(STUDIO_ROOT, "graphs/orca-workflow-v2.icm-flow.json"), "--out", out], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  assert.deepEqual(JSON.parse(cli.stderr).files, [name]);
  assert.notEqual(readFileSync(target, "utf8"), "local");
  rmSync(out, { recursive: true });
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "local");
  const { send } = await localServer(t, file);
  const warnings = [];
  t.mock.method(process.stderr, "write", (line) => {
    assert.equal(readFileSync(target, "utf8"), "local");
    warnings.push(JSON.parse(line).files);
    return true;
  });
  const res = await send("/api/compile", { "Content-Type": "application/json" }, JSON.stringify({ graph }));
  assert.equal(res.status, 200);
  assert.deepEqual(warnings, [[name]]);
  assert.equal(readFileSync(target, "utf8"), compileGraph(graph).files[name]);
});

test("saída ICM: raiz escolhida e link interno são válidos e --check não grava", async (t) => {
  const { dir, graph, file, out } = outputFixture(t);
  const root = path.join(dir, "saida");
  const contracts = path.join(root, "textos");
  mkdirSync(contracts, { recursive: true });
  mkdirSync(path.dirname(out));
  const type = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(root, out, type);
  symlinkSync(contracts, path.join(root, "core"), type);
  writeFileSync(file, JSON.stringify(graph));
  const target = path.join(contracts, "CONTEXT.md");
  for (const check of [true, false]) {
    const args = ["compile", "--graph", file, "--out", out];
    if (check) args.push("--check");
    const res = spawnSync(process.execPath, [path.join(STUDIO_ROOT, "bin/aihaus-studio.mjs"), ...args], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(existsSync(target), !check);
    assert.equal(existsSync(path.join(root, "adapters")), !check);
  }
  const project = path.join(dir, "projeto");
  const alias = path.join(dir, "atalho");
  mkdirSync(project);
  if (process.platform === "win32") mkdirSync(path.join(project, "DIST", "Compiled-ICM"), { recursive: true });
  symlinkSync(project, alias, type);
  const { send } = await localServer(t, path.join(alias, "graphs", "graph.json"));
  const res = await send("/api/compile", { "Content-Type": "application/json" }, JSON.stringify({ graph }));
  assert.equal(res.status, 200, res.text);
  assert.ok(existsSync(path.join(project, "dist", "compiled-icm", "core", "CONTEXT.md")));
});

test("saída ICM: a CLI confere o pacote inteiro antes de criar a pasta", (t) => {
  const { graph, file, out, reject } = outputFixture(t);
  graph.nodes.findLast((n) => n.kind === "workflow").icm.file = "../a.md";
  writeFileSync(file, JSON.stringify(graph));
  reject("validate", "--graph", file);
  reject("compile", "--graph", file, "--out", out, "--force");
  assert.equal(existsSync(out), false);
  for (const key of ["role", "workflow"]) {
    writeFileSync(file, JSON.stringify({ nodes: [{ id: "a", icm_binding: { [key]: "../a" } }] }));
    reject("translate-jornada", "--graph", file, "--out", out);
    assert.equal(existsSync(out), false);
  }
});

test("saída ICM: links em pastas e arquivos impedem gravação parcial na CLI e no servidor", async (t) => {
  const { dir, graph, file, out, reject } = outputFixture(t);
  const external = path.join(dir, "externo");
  mkdirSync(external);
  mkdirSync(path.join(out, "adapters"), { recursive: true });
  symlinkSync(external, path.join(out, "adapters", "orca"), process.platform === "win32" ? "junction" : "dir");
  writeFileSync(file, JSON.stringify(graph));
  for (const flag of ["--force", "--check"]) reject("compile", "--graph", file, "--out", out, flag);
  reject("translate-jornada", "--graph", path.join(STUDIO_ROOT, "graphs/orca-workflow-v2.icm-flow.json"), "--out", out);
  writeFileSync(file, "{}");
  const { send } = await localServer(t, file);
  for (const endpoint of ["compile", "save"]) {
    if (endpoint === "save") graph.nodes.find((n) => n.kind === "role").icm.file = "../a.md";
    const res = await send("/api/" + endpoint, { "Content-Type": "application/json" }, JSON.stringify({ graph }));
    assert.equal(res.status, 422);
    assert.match(res.text, endpoint === "compile" ? /invalid_output_path.*adapters\/orca/ : /invalid_output_path/);
    assert.equal(readFileSync(file, "utf8"), "{}");
  }
  assert.equal(existsSync(path.join(external, "blueprint.json")), false);
  assert.equal(existsSync(path.join(out, "core")), false);
  writeFileSync(file, readFileSync(path.join(STUDIO_ROOT, "graphs/factory-v8.icm-flow.json")));
  const original = readFileSync(file);
  const other = path.join(dir, "out");
  mkdirSync(path.join(other, "core", "models"), { recursive: true });
  linkSync(file, path.join(other, "core", "models", "hierarchy.json"));
  reject("compile", "--graph", file, "--out", other, "--force");
  assert.deepEqual(readFileSync(file), original);
  assert.equal(existsSync(path.join(other, "core", "CONTEXT.md")), false);
});

test("saída ICM: import confere as rotas antes de salvar", { skip: !HAS_FACTORY }, (t) => {
  const { dir, file, reject } = outputFixture(t);
  for (const name of ["manifest.json", "core"]) cpSync(path.join(FACTORY_DIR, name), path.join(dir, name), { recursive: true });
  const index = path.join(dir, "core", "CONTEXT.md");
  const dev = path.join(dir, "core", "roles", "dev.md");
  linkSync(dev, path.join(dir, "copia"));
  assert.ok(importFactoryGraph(dir).nodes.some((node) => node.id === "dev"));
  writeFileSync(index, readFileSync(index, "utf8") + "\n| extra | [Extra](roles/../roles/dev.md) |\n");
  reject("import", "--factory", dir, "--out", file);
  assert.equal(existsSync(file), false);
});

test("o grafo v8 versionado é saudável sem o Factory externo", () => {
  const graph = JSON.parse(readFileSync(path.join(STUDIO_ROOT, "graphs/factory-v8.icm-flow.json"), "utf8"));
  const result = validateGraph(graph);
  assert.equal(result.status, "healthy", JSON.stringify(result.issues, null, 2));
});

test("Infra: recompilar o Factory preserva a política própria e valida suas âncoras", { skip: !HAS_FACTORY }, (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "infra-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["manifest.json", "core"]) {
    cpSync(path.join(FACTORY_DIR, name), path.join(dir, name), { recursive: true });
  }
  function apply(graph) {
    const { files } = compileGraph(graph);
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(dir, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
    return files;
  }
  const policy = "core/governance/infra-squad.md";
  const target = path.join(dir, policy);
  const first = apply(JSON.parse(readFileSync(path.join(STUDIO_ROOT, "graphs/factory-v8.icm-flow.json"), "utf8")));
  const custom = first[policy] + "\n## Regra própria\n\nPreserve este texto.\n";
  writeFileSync(target, custom);
  const graph = importFactoryGraph(dir);
  const second = apply(graph);
  assert.equal(readFileSync(target, "utf8"), custom);
  assert.ok(!Object.hasOwn(second, policy));
  assert.equal(second["core/governance/CONTEXT.md"].match(/\]\(infra-squad\.md\)/g)?.length, 1);
  const valid = validateGraph(graph, { policyTexts: loadPolicyTexts(dir) });
  assert.equal(valid.status, "healthy", JSON.stringify(valid.issues));
  for (const role of ["sre_infra", "auditor_infra"]) {
    const contract = second[`core/roles/${role}.md`];
    assert.ok(contract.includes("](../governance/infra-squad.md#auto-deploy-e-evidência)"));
    assert.ok(contract.includes("](../governance/infra-squad.md#ensaio-local-e-isolamento-em-ci)"));
  }
  writeFileSync(target, custom.replace("## Auto-deploy e evidência", "## Outra seção"));
  for (const result of [validateGraph(graph, { policyTexts: loadPolicyTexts(dir) }), validateGraph(importFactoryGraph(dir))]) {
    for (const role of ["sre_infra", "auditor_infra"]) {
      assert.ok(result.issues.some((i) => i.nodeId === role && i.code === "l2_input_section_missing" && i.message.includes("#auto-deploy-e-evidência")));
    }
  }
});

test("reverse-parser importa os 12 papéis, 7 workflows e 8 políticas L3 do aihaus-factory", { skip: !HAS_FACTORY }, () => {
  const graph = importFactoryGraph(FACTORY_DIR);
  const roles = graph.nodes.filter((n) => n.kind === "role");
  const workflows = graph.nodes.filter((n) => n.kind === "workflow");
  const policies = graph.nodes.filter((n) => n.kind === "policy");
  assert.equal(roles.length, 12);
  assert.equal(workflows.length, 7);
  assert.equal(policies.length, 8);
  assert.equal(graph.schema_version, 1);
  assert.ok(graph.nodes.some((n) => n.id === "gate_peneira_2" && n.orca.runtime_kind === "gate_needs_you"));
  const bp = JSON.parse(compileGraph(graph).files["adapters/orca/blueprint.json"]);
  assert.deepEqual(bp.bots.filter((b) => b.questions_mode === "needs-you").map((b) => b.id), ["pm_global"]);
  assert.deepEqual(bp.transitions.filter((e) => e.to === "gate_peneira_2").map((e) => [e.from, e.condition]), [
    ["pm_global", "owner_required"], ["gate_peneira_1", "no_pm_global"], ["sre_infra", "no_pm_global"],
  ]);
  assert.ok(bp.transitions.some((e) => e.from === "gate_peneira_2" && e.to === "pm_global"));
});

test("validação positiva do grafo importado (zero erros e core/ agnóstico)", { skip: !HAS_FACTORY }, () => {
  const graph = importFactoryGraph(FACTORY_DIR);
  const policyTexts = loadPolicyTexts(FACTORY_DIR);
  const res = validateGraph(graph, { policyTexts });
  assert.equal(res.status, "healthy", JSON.stringify(res.issues, null, 2));
  assert.equal(res.error_count, 0);
  const compiled = compileGraph(graph);
  for (const [file, content] of Object.entries(compiled.files)) {
    if (file.startsWith("core/") && file !== "core/models/hierarchy.json") {
      assert.ok(!/\borca\b/i.test(content), `Vazamento de "orca" em ${file}`);
    }
  }
});

test("validação negativa: detecta violações ICM controladas", { skip: !HAS_FACTORY }, () => {
  const base = importFactoryGraph(FACTORY_DIR);

  // 1. l2_budget_incompatible (<200 tokens)
  {
    const g = structuredClone(base);
    const tl = g.nodes.find((n) => n.id === "tech_lead");
    tl.icm.process = "Curto demais.";
    tl.icm.inputs_notes = "";
    tl.icm.outputs_notes = "";
    const r = validateGraph(g);
    assert.ok(r.issues.some((i) => i.code === "l2_budget_incompatible" && i.nodeId === "tech_lead"));
  }

  // 2. l2_budget_incompatible (>500 tokens)
  {
    const g = structuredClone(base);
    const tl = g.nodes.find((n) => n.id === "tech_lead");
    tl.icm.process = Array.from({ length: 420 }, (_, i) => `palavra${i}`).join(" ");
    const r = validateGraph(g);
    assert.ok(r.issues.some((i) => i.code === "l2_budget_incompatible" && i.nodeId === "tech_lead"));
  }

  // 3. l2_input_not_normative (Docs > Outputs: L2 -> L4)
  {
    const g = structuredClone(base);
    const art = g.nodes.find((n) => n.kind === "artifact");
    g.edges.push({
      id: "e_bad_norm",
      from: "tech_lead",
      to: art.id,
      kind: "reads_policy",
      label: "errado",
      policy_meta: { source_label: "L4", section: "Qualquer", anchor: "qualquer", why: "inválido" },
    });
    const r = validateGraph(g);
    assert.ok(r.issues.some((i) => i.code === "l2_input_not_normative" && i.edgeId === "e_bad_norm"));
  }

  // 4. l2_input_section_missing
  {
    const g = structuredClone(base);
    const polEdge = g.edges.find((e) => e.kind === "reads_policy" && e.from === "tech_lead");
    polEdge.policy_meta.section = "Seção Inexistente 999";
    polEdge.policy_meta.anchor = "seção-inexistente-999";
    const r = validateGraph(g);
    assert.ok(r.issues.some((i) => i.code === "l2_input_section_missing" && i.edgeId === polEdge.id));
  }

  // 5. icm_pointer_cycle (link L2 -> L1 no texto)
  {
    const g = structuredClone(base);
    const tl = g.nodes.find((n) => n.id === "tech_lead");
    tl.icm.process += " Veja [índice](../CONTEXT.md).";
    const r = validateGraph(g);
    assert.ok(r.issues.some((i) => i.code === "icm_pointer_cycle" || i.code === "icm_pointer_direction"));
  }

  // 6. l1_budget_exceeded
  {
    const g = structuredClone(base);
    g.context_meta.root_intro = Array.from({ length: 180 }, (_, i) => `intro${i}`).join(" ");
    const r = validateGraph(g);
    assert.ok(r.issues.some((i) => i.code === "l1_budget_exceeded" && i.file === "core/CONTEXT.md"));
  }
});

test("mutação no grafo + compilação passa no doctor() e coldWalk() reais do aihaus-factory", { skip: !HAS_FACTORY }, async () => {
  const g = importFactoryGraph(FACTORY_DIR);
  const tl = g.nodes.find((n) => n.id === "tech_lead");
  tl.icm.process = tl.icm.process + " Confirme que o despacho identifica a base registrada.";
  const tokens = estimateTokens(compileGraph(g).files["core/roles/tech_lead.md"]);
  assert.ok(tokens >= 200 && tokens <= 500, `tech_lead ficou com ${tokens} tokens`);

  const result = await verifyWithFactory(g, FACTORY_DIR);
  assert.equal(result.ok, true, JSON.stringify(result, null, 2));
  assert.equal(result.doctor.status, "healthy");
  assert.equal(result.cold_walks.length, 2);
  for (const w of result.cold_walks) {
    assert.equal(w.status, "ready");
    assert.equal(w.failure_count, 0);
  }
});

test("HTML standalone é offline, <512KB, sem 100vh e contém grafo íntegro", () => {
  const g = HAS_FACTORY
    ? importFactoryGraph(FACTORY_DIR)
    : JSON.parse(readFileSync(path.join(STUDIO_ROOT, "graphs/factory-v8.icm-flow.json"), "utf8"));
  const out = path.join(os.tmpdir(), `aihaus-studio-test-${Date.now()}.html`);
  const info = buildStandaloneHtml(g, out);
  assert.equal(info.ok, true);
  assert.ok(info.under_512kb, `HTML acima de 512KB: ${info.kb}KB`);
  const html = readFileSync(out, "utf8");
  assert.ok(!/\b100vh\b/i.test(html), "HTML não pode conter 100vh");
  assert.ok(!/<script[^>]+src=/i.test(html), "HTML não pode carregar script externo");
  assert.ok(!/<link[^>]+href=["']https?:/i.test(html), "HTML não pode carregar CSS/fonte externa");
  assert.ok(html.includes("AIHAUS Factory v8"), "Grafo embutido ausente");
  assert.ok(existsSync(path.join(STUDIO_ROOT, "schema/icm-flow.schema.json")));
});
