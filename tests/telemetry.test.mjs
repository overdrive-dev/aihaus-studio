import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hostLimits } from "../src/runtime/host-limits.mjs";
import { scanMemory } from "../src/runtime/memory-prune.mjs";
import { optimizerReport } from "../src/runtime/optimizer-report.mjs";
import { readJson, withFileLock, writeJsonAtomic } from "../src/runtime/state-file.mjs";
import { collectTelemetry, countHeavy } from "../src/runtime/telemetry.mjs";
import { runWatchdog } from "../src/runtime/watchdog.mjs";

const fixtures = path.join(import.meta.dirname, "fixtures/orca");
const clean = () => readJson(path.join(fixtures, "clean.json"));
const ms = Date.parse("2030-01-01T12:00:00Z");
const ago = (minutes) => ms - minutes * 60000;
const iso = (minutes) => new Date(ago(minutes)).toISOString();
const observe = (input, profile) => collectTelemetry({ input, profile, now: () => ms });
const check = (input, profile) => runWatchdog({ observed: observe(input, profile) });
const rules = (res) => res.alerts.map((a) => a.rule_id);
const agent = (id, age, extra) => ({ orcaSessionId: id, state: "working", updatedAt: ago(age), ...extra });
const bot = (input, name, agents, items = []) => {
  input.bots.result.bots.push({ name });
  input.worktrees.result.worktrees.push({ bot: name, botHome: true, agents });
  input.items[name] = { result: { items } };
};
function files(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "watch test "));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return { dir, stateFile: path.join(dir, "watch.json"), host: path.join(dir, "host-state.json") };
}

function watchdogCli(status, ...args) {
  const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "../bin/aihaus-studio.mjs"),
    "watchdog", ...args], { encoding: "utf8", timeout: 20000 });
  assert.equal(result.status, status, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
}

test("Vigia exige confirmação da emissão de produção e avisa a partir de 14 min", (t) => {
  const profile = { needs_you_spoc: "pm_global" };
  const { stateFile } = files(t);
  for (const environment of ["prod", "Production", "PROD", "production"]) {
    const pipe = { pipeline_id: "p", execution_id: "e", environment, status: "Failed" };
    writeJsonAtomic(stateFile, { capacity_watch: { pipelines: [pipe] } });
    const run = (min, config = profile) => runWatchdog({ stateFile, profile: config, observed: observe(clean()), now: iso(-min) });
    const first = run(0).alerts[0];
    assert.deepEqual(first.recipients, ["PM Global", "SRE"]);
    assert.equal(run(14 - 1 / 60).alert_count, 0);
    const [notice] = run(14).alerts;
    assert.match(notice.direct_notice, /SRE.*PO.*titular.*só aviso/);
    assert.equal(readJson(stateFile).last_alerts[1].direct_notice, notice.direct_notice);
    assert.equal(run(16).alert_count, 0);
    assert.ok(run(38).alerts[0].direct_notice);
    assert.equal(run(53, {}).alert_count, 0);
    assert.equal(run(58, {}).alerts[0].owner, "PO");
    assert.equal(run(73, {}).alert_count, 0);
  }
});

test("Vigia renova a confirmação pela CLI e mantém a repetição normal sob a trava", (t) => {
  const { stateFile } = files(t);
  const profile = { needs_you_spoc: "pm_global" };
  const pipeline = { pipeline_id: "p", status: "Failed", environment: "prod" };
  writeJsonAtomic(stateFile, { capacity_watch: { pipelines: [pipeline] } });
  const start = Date.now() - 60000;
  const run = (min) => runWatchdog({ stateFile, profile, now: new Date(start + min * 60000).toISOString() });
  const { checked_at, alerts: [first] } = run(0);
  const ack = ["--state-file", stateFile, "--ack", first.fingerprint, "--emitted-at", checked_at, "--by", "pm_global"];
  const stored = readJson(stateFile);
  stored.last_alerts[0].extra = "SENTINELA";
  writeJsonAtomic(stateFile, stored);
  const before = readFileSync(stateFile);
  watchdogCli(2, ...ack.slice(0, -1), "sre");
  watchdogCli(2, ...ack, "--collect");
  watchdogCli(2, ...ack, "--emitted-at", iso(1));
  assert.deepEqual(readFileSync(stateFile), before);
  let receipt = watchdogCli(0, ...ack).acknowledgement;
  assert.equal(readJson(stateFile).last_alerts[0].extra, undefined);
  assert.deepEqual(receipt, { fingerprint: first.fingerprint, emitted_at: checked_at, by: "pm_global", at: receipt.at });
  assert.ok(Date.parse(receipt.at) >= start && Date.parse(receipt.at) <= Date.now());
  assert.deepEqual(Object.values(readJson(stateFile).capacity_alert_history)[0].acknowledgement, receipt);
  assert.deepEqual(readJson(stateFile).last_alerts[0].acknowledgement, receipt);
  const renewed = watchdogCli(0, ...ack).acknowledgement;
  assert.ok(Date.parse(renewed.at) > Date.parse(receipt.at));
  receipt = renewed;
  assert.equal(run(15).alert_count, 0);
  assert.equal(run(19.99).alert_count, 0);
  const repeated = run(20);
  assert.equal(repeated.alert_count, 1);
  assert.equal(repeated.alerts[0].direct_notice, undefined);
  assert.deepEqual(readJson(stateFile).last_alerts[0].acknowledgement, receipt);
  assert.equal(run(35).alert_count, 0);
  for (const min of [40, 60, 80, 100]) {
    const [alert] = run(min).alerts;
    assert.deepEqual(alert.recipients, ["PM Global", "SRE"]);
    assert.equal(alert.direct_notice, undefined);
  }
  const expiry = Date.parse(receipt.at) + 7200000;
  assert.equal(runWatchdog({ stateFile, profile, now: new Date(expiry - 1).toISOString(), dryRun: true }).alerts[0].direct_notice, undefined);
  assert.ok(runWatchdog({ stateFile, profile, now: new Date(expiry).toISOString() }).alerts[0].direct_notice);
});

const deployment = { pipeline_id: "p", stage: "build", execution_id: "one", status: "Failed", environment: "prod" };
const pmProfile = { needs_you_spoc: "pm_global" };

test("Vigia isola campos não escalares e percorre 20 mil dependências sem perder produção", () => {
  const bad = { toString: "SENTINELA" };
  const pool = { pool_id: "ok", queue_size: 1, free_since: iso(5) };
  const targets = Array.from({ length: 20000 }, (_, id) => ({ id, dependencies: [id + 1] }));
  targets[0].blocked_since = targets[1].blocked_since = iso(61);
  Object.assign(targets.at(-1), { dependencies: [1], blocked_since: iso(61) });
  const fp = createHash("sha256").update(JSON.stringify(["p", "build", "one"])).digest("hex");
  for (const observed of [null, observe(clean())]) {
    const snapshot = {
      flow_watch: { targets: [{ id: bad, cycle: 5 }, ...targets] },
      capacity_watch: { pipelines: [deployment], pools: [{ ...pool, pool_id: bad }, { ...pool, queue_size: bad }, pool] },
    };
    const result = runWatchdog({ snapshot, now: iso(0), observed });
    assert.deepEqual(rules(result), ["pipeline_stage_failed", "queue_deadlock", "queue_deadlock", "state_corrupt", "free_slot_replenishment"]);
    assert.equal(result.alerts[0].fingerprint, fp);
    assert.deepEqual(result.alerts.slice(1, 3).map((a) => a.target_id), [1, 19999]);
    assert.deepEqual(result.alerts[3].invalid_records, ["flow_watch.targets[0]", "capacity_watch.pools[0]", "capacity_watch.pools[1]"]);
  }
});

test("Vigia aceita fluxo nulo e bloqueio vazio e preserva sinais independentes", () => {
  for (const collect of [false, true]) {
    const run = (flow_watch) => runWatchdog({ snapshot: { flow_watch }, now: iso(0), observed: collect ? observe(clean()) : null });
    for (const absent of [null, { targets: null }]) assert.deepEqual(rules(run(absent)), []);
    for (const blocked_since of ["", 0, false]) {
      assert.deepEqual(rules(run({ targets: [{ id: "a", cycle: 4, blocked_since }] })), ["review_limits"]);
    }
    const target = { id: "a", cycle: 4, status: "migration_waiting", blocked_since: iso(121) };
    const causes = new Set();
    for (const field of ["dependencies", "free_since"]) {
      const result = run({ targets: [{ ...target, [field]: {} }] });
      assert.deepEqual(rules(result), ["queue_freeze", "review_limits", "state_corrupt"]);
      assert.deepEqual(result.alerts.at(-1).invalid_records, ["flow_watch.targets[0]"]);
      causes.add(result.alerts.at(-1).fingerprint);
    }
    assert.equal(causes.size, 2);
  }
});

test("Vigia distingue causas de estado pelo local e mantém o intervalo de cada uma", (t) => {
  const { stateFile } = files(t);
  const run = (min, flow_watch) => runWatchdog({ stateFile, now: iso(-min),
    snapshot: { ...readJson(stateFile, {}), flow_watch } });
  const first = run(0, { targets: {} }).alerts[0];
  assert.deepEqual(first.invalid_records, ["flow_watch.targets"]);
  const second = run(1, { targets: [null] }).alerts[0];
  assert.notEqual(first.fingerprint, second.fingerprint);
  assert.equal(run(59, { targets: 1 }).suppressed_count, 1);
  assert.equal(run(60, { targets: 1 }).alerts[0].fingerprint, first.fingerprint);
});

test("Vigia separa prazos de perfil e Docker durante 50 horas e remove históricos vencidos", (t) => {
  for (const collect of [false, true]) {
    const { stateFile } = files(t);
    const times = {};
    if (collect) runWatchdog({ stateFile, observed: observe(clean()) });
    for (let h = 0; h < 50; h++) {
      const observed = collect ? observe(clean()) : null;
      if (observed) observed.sources.docker = { status: "error", code: h % 2 ? "read_failed" : "invalid_docker_host" };
      const result = runWatchdog({ stateFile, observed, now: iso(-60 * h),
        profileError: { path: "profile", cause: h % 2 ? "json" : "missing" } });
      for (const alert of result.alerts) (times[alert.code] ??= []).push(h);
    }
    assert.deepEqual(times, { missing: Array.from({ length: 25 }, (_, i) => 2 * i), json: Array.from({ length: 25 }, (_, i) => 2 * i + 1),
      ...(collect && { invalid_docker_host: [0, 24, 48], read_failed: [3, 27] }) });
    runWatchdog({ stateFile, now: iso(-73 * 60) });
    assert.deepEqual(readJson(stateFile).alert_history, {});
  }
});

test("Vigia conserva o prazo ao migrar o histórico de causa única", (t) => {
  const { stateFile } = files(t);
  const run = (minute) => {
    const observed = observe(clean());
    observed.sources.docker = { status: "error", code: "invalid_docker_host" };
    return runWatchdog({ stateFile, observed, profile: { needs_you_spoc: false }, now: iso(-minute) });
  };
  const first = run(0);
  const state = readJson(stateFile);
  state.alert_history = Object.fromEntries(first.alerts.map(({ rule_id, target_id, fingerprint }) =>
    [rule_id + "/" + target_id, { fingerprint, emitted_at: first.checked_at }]));
  writeJsonAtomic(stateFile, state);
  assert.equal(run(59).suppressed_count, 2);
  assert.deepEqual(rules(run(60)), ["invalid_profile"]);
  assert.deepEqual(run(1440).alerts, first.alerts);
});

test("Vigia rearma perfil e Docker depois de leitura boa e respeita o prazo por causa", (t) => {
  for (const collect of [false, true]) {
    const { stateFile } = files(t);
    const run = (min, cause) => {
      const observed = collect ? observe(clean()) : null;
      if (observed && cause) observed.sources.docker = { status: "error", code: "invalid_docker_host" };
      return runWatchdog({ stateFile, observed, now: iso(-min), cooldownMinutes: 30,
        profile: {}, profileError: cause && { path: "profile", cause } });
    };
    const first = run(0, "json");
    assert.deepEqual(rules(run(5, "missing")), ["invalid_profile"]);
    assert.deepEqual(rules(run(29, "json")), []);
    assert.deepEqual(rules(run(30, "json")), ["invalid_profile"]);
    assert.deepEqual(rules(run(31, "missing")), []);
    run(32);
    assert.deepEqual(readJson(stateFile).alert_history, {});
    assert.deepEqual(run(33, "json").alerts, first.alerts);
  }
});

test("Vigia mantém o prazo de invalid_profile em rodada sem perfil", (t) => {
  const { stateFile } = files(t);
  const run = (min, profile) => runWatchdog({ stateFile, profile, now: iso(-min) });
  const bad = { needs_you_spoc: false };
  assert.deepEqual(rules(run(0, bad)), ["invalid_profile"]);
  assert.deepEqual(rules(run(30)), []);
  assert.equal(run(59, bad).suppressed_count, 1);
  assert.deepEqual(rules(run(60, bad)), ["invalid_profile"]);
});

test("Vigia separa causas de corrupção sem usar posição, ordem ou quantidade", (t) => {
  const { stateFile, dir } = files(t);
  const run = (targets) => runWatchdog({ snapshot: { flow_watch: { targets } }, now: iso(0) }).alerts[0];
  const bad = { id: "x", free_since: {} };
  const first = run([null, bad]);
  const moved = run([bad, {}, null, null]);
  assert.notDeepEqual(first.invalid_records, moved.invalid_records);
  assert.equal(first.fingerprint, moved.fingerprint);
  assert.notEqual(first.fingerprint, run([null]).fingerprint);
  writeFileSync(stateFile, "{");
  const corrupt = runWatchdog({ stateFile, dryRun: true, observed: observe(clean()) }).alerts[0];
  assert.notEqual(corrupt.fingerprint, runWatchdog({ stateFile: dir }).alerts[0].fingerprint);
});

test("Vigia preserva a falha mesmo com campo auxiliar inválido no pipeline", () => {
  for (const [field, value] of [["blocked_since", ""], ["free_since", {}], ["dependencies", false],
    ["queue_items", [null]], ["auto_queue_assignees", 0]]) {
    for (const observed of [null, observe(clean())]) {
      const pipeline = { ...deployment, [field]: value };
      const run = (pipe) => runWatchdog({ now: iso(0), observed, snapshot: { capacity_watch: { pipelines: [pipe] } } });
      const expected = run(deployment).alerts[0];
      const result = run(pipeline);
      assert.deepEqual(result.alerts[0], expected);
      assert.deepEqual(result.alerts[1].invalid_records, ["capacity_watch.pipelines[0]." + field]);
    }
  }
});

test("Vigia preserva sinais independentes dos contadores de fluxo e capacidade", () => {
  const bad = { toString: "inválido" };
  const target = { id: "x", status: "migration_waiting", blocked_since: iso(121), cycle: 4, principal_docs_count: 3 };
  for (const field of ["cycle", "principal_docs_count", "max_cycles_alert"]) {
    const flow_watch = field === "max_cycles_alert" ? { targets: [target], policy: { [field]: bad } } :
      { targets: [{ ...target, [field]: bad }] };
    const result = runWatchdog({ now: iso(0), snapshot: { flow_watch } });
    assert.deepEqual(rules(result), ["queue_freeze", "review_limits", "state_corrupt"]);
    assert.equal(result.alerts[1].cycle_excess, field !== "cycle");
    assert.equal(result.alerts[1].document_excess, field !== "principal_docs_count");
    assert.ok(result.alerts[2].invalid_records[0].endsWith("." + field));
  }
  const pool = { pool_id: "ok", free_since: iso(4), queue_size: 1 };
  for (const key of ["min_active_fronts", "active_fronts"]) {
    const capacity_watch = { pools: [{ ...pool, [key]: bad }, pool], pipelines: [deployment] };
    assert.deepEqual(rules(runWatchdog({ snapshot: { capacity_watch }, now: iso(0) })),
      ["pipeline_stage_failed", "state_corrupt", "free_slot_replenishment"]);
  }
});

test("Vigia avisa após 3 min de vaga livre e amplia o intervalo após o terceiro aviso", (t) => {
  const { stateFile } = files(t);
  writeJsonAtomic(stateFile, { capacity_watch: { pools: [{ pool_id: "x", queue_size: 1, free_since: iso(0) }] } });
  const run = (min) => runWatchdog({ stateFile, now: iso(-min) });
  for (const [min, count, interval] of [[3, 1, 10], [13, 2, 10], [23, 3, 10], [53, 4, 30]]) {
    assert.deepEqual(rules(run(min - 1 / 60)), []);
    const result = run(min);
    assert.deepEqual(rules(result), ["free_slot_replenishment"]);
    assert.equal(result.alerts[0].consecutive_count, count);
    assert.equal(result.alerts[0].cooldown_minutes, interval);
  }
});

test("Vigia isola contador salvo inválido e não copia texto em consecutive_count", (t) => {
  const { stateFile } = files(t);
  const pools = [{ pool_id: "x", queue_size: 1, free_since: iso(5) }];
  runWatchdog({ stateFile, now: iso(0), snapshot: { capacity_watch: { pools } } });
  const state = readJson(stateFile);
  state.capacity_watch.pipelines = [deployment];
  for (const count of ["SENTINELA", { toString: "SENTINELA" }]) {
    state.capacity_alert_history["free_slot_replenishment/x"].count = count;
    const result = runWatchdog({ snapshot: state, now: iso(-11) });
    assert.deepEqual(rules(result), ["pipeline_stage_failed", "state_corrupt", "free_slot_replenishment"]);
    assert.equal(result.alerts.at(-1).consecutive_count, 1);
    assert.doesNotMatch(JSON.stringify(result), /SENTINELA/);
  }
});

test("Vigia preserva prazo e confirmação de produção com contador inválido", (t) => {
  for (const confirmed of [false, true]) {
    const { stateFile } = files(t);
    writeJsonAtomic(stateFile, { capacity_watch: { pipelines: [deployment] } });
    const run = (min) => runWatchdog({ stateFile, now: iso(-min) });
    const [first] = run(0).alerts;
    const state = readJson(stateFile);
    const entry = Object.values(state.capacity_alert_history)[0];
    entry.count = -1;
    if (confirmed) entry.acknowledgement = { by: "pm_global", at: iso(-1), emitted_at: iso(0), fingerprint: first.fingerprint };
    writeJsonAtomic(stateFile, state);
    assert.deepEqual(rules(run(2)), ["state_corrupt"]);
    const saved = Object.values(readJson(stateFile).capacity_alert_history)[0];
    assert.equal(saved.count, undefined);
    assert.equal(saved.emitted_at, iso(0));
    assert.deepEqual(saved.acknowledgement, entry.acknowledgement);
    assert.equal(Boolean(run(14).alerts[0]?.direct_notice), !confirmed);
  }
});

test("Vigia ignora espera ilegível no cache de automações e filtra fontes herdadas", (t) => {
  const { stateFile } = files(t);
  const observed = observe(clean());
  const item = { id: "i", bot: "b", since: ago(300), automation_refs: ["a".repeat(64)] };
  observed.orca.waiting_items = [item];
  observed.sources.automations = { status: "error", code: "read_failed" };
  const source = { status: "ok", last_ok_at: iso(1), consecutive_failures: 0 };
  observed.sources.cpu.extra = "SENTINELA";
  observed.sources.SENTINELA = source;
  const previous = { sources: { automations: source, reads: { ...source, code: "SENTINELA", extra: "SENTINELA" } },
    orca: { waiting_items: [{ ...item, wakes_at: { toString: "inválido" } }] } };
  delete observed.sources.reads;
  const snapshot = { observed: previous, capacity_watch: { pipelines: [deployment] } };
  const result = runWatchdog({ stateFile, snapshot, observed });
  assert.deepEqual(rules(result), ["pipeline_stage_failed", "waiting_item", "state_corrupt"]);
  assert.doesNotMatch(JSON.stringify([result, readJson(stateFile)]), /SENTINELA/);
});

test("Vigia ignora data de despertar inválida na amostra atual sem perder os outros itens", (t) => {
  const { stateFile } = files(t);
  const observed = observe(clean());
  const item = { id: "a", bot: "b", since: ago(300) };
  observed.orca.waiting_items = [{ ...item, wakes_at: { toString: "inválido" } }, { ...item, id: "c" }];
  const result = runWatchdog({ stateFile, observed, snapshot: { capacity_watch: { pipelines: [deployment] } } });
  assert.deepEqual(rules(result), ["pipeline_stage_failed", "waiting_item", "waiting_item", "state_corrupt"]);
  assert.equal(readJson(stateFile).observed.orca.waiting_items[0].wakes_at, undefined);
});

test("Vigia descarta despertar ilegível da amostra anterior sem consultar o cache", () => {
  const observed = observe(clean());
  const item = { id: "i", bot: "b", since: ago(300) };
  observed.orca.waiting_items = [item];
  const snapshot = { observed: { sources: {}, orca: { waiting_items: [{ ...item, wakes_at: { toString: "inválido" } }] } } };
  assert.deepEqual(rules(runWatchdog({ observed, snapshot })), ["waiting_item"]);
});

test("Vigia preserva produção com identidade ilegível na migração do histórico", () => {
  const pipeline = { ...deployment, pipeline_id: { toString: "inválido" } };
  const snapshot = { capacity_watch: { pipelines: [pipeline, deployment] },
    capacity_alert_history: { "pipeline_stage_failed/old": { fingerprint: "a".repeat(64), emitted_at: iso(1) } } };
  const result = runWatchdog({ snapshot, now: iso(0) });
  assert.deepEqual(rules(result), ["pipeline_stage_failed", "pipeline_stage_failed", "state_corrupt"]);
  assert.equal(result.alerts[1].target_id, deployment.pipeline_id);
});

test("Vigia registra aviso direto com estado profundo que ainda cabe em JSON", (t) => {
  const { stateFile } = files(t);
  const extra = JSON.parse("[".repeat(256) + "1" + "]".repeat(256));
  writeJsonAtomic(stateFile, { extra, capacity_watch: { pipelines: [deployment] } });
  const run = (min) => runWatchdog({ stateFile, now: iso(-min) });
  assert.deepEqual(rules(run(0)), ["pipeline_stage_failed"]);
  assert.deepEqual(rules(run(13)), []);
  assert.ok(run(14).alerts[0].direct_notice);
  assert.deepEqual(readJson(stateFile).extra, extra);
});

test("Vigia preserva os avisos quando só a gravação excede a pilha", (t) => {
  const { stateFile } = files(t);
  writeJsonAtomic(stateFile, { capacity_watch: { pipelines: [deployment] } });
  runWatchdog({ stateFile, now: iso(0) });
  const original = readFileSync(stateFile);
  const stringify = JSON.stringify;
  t.mock.method(JSON, "stringify", (value, ...args) => {
    if (value?.last_checked_at === iso(-14)) throw new RangeError("pilha");
    return stringify(value, ...args);
  });
  const result = runWatchdog({ stateFile, now: iso(-14) });
  assert.deepEqual(rules(result), ["pipeline_stage_failed", "state_corrupt"]);
  assert.ok(result.alerts[0].direct_notice);
  assert.equal(result.persisted, false);
  assert.equal(result.dry_run, true);
  assert.deepEqual(readFileSync(stateFile), original);
  const snapshot = { ...readJson(stateFile), flow_watch: { targets: [null] } };
  const damaged = runWatchdog({ stateFile, snapshot, now: iso(-14) });
  assert.deepEqual(rules(damaged), ["pipeline_stage_failed", "state_corrupt"]);
  assert.deepEqual(damaged.alerts[1].invalid_records, ["flow_watch.targets[0]", "state"]);
  assert.deepEqual(readFileSync(stateFile), original);
});

test("Vigia propaga erro de gravação que não é de pilha", (t) => {
  const { stateFile } = files(t);
  const stringify = JSON.stringify;
  const error = Object.assign(new Error("gravação"), { code: "EIO" });
  t.mock.method(JSON, "stringify", (value, ...args) => {
    if (value?.last_checked_at === iso(0)) throw error;
    return stringify(value, ...args);
  });
  assert.throws(() => runWatchdog({ stateFile, now: iso(0) }), (err) => err === error);
  assert.equal(existsSync(stateFile), false);
});

test("Vigia avalia produção sem sobrescrever estado profundo demais", (t) => {
  const { stateFile } = files(t);
  const deep = "[".repeat(15000) + "0" + "]".repeat(15000);
  for (const row of [{ extra: "DEEP" }, { ...deployment, pipeline_id: "DEEP" }]) {
    const raw = JSON.stringify({ capacity_watch: { pipelines: [deployment, row] } }).replace('"DEEP"', deep);
    writeFileSync(stateFile, raw);
    const result = runWatchdog({ stateFile, now: iso(0) });
    assert.equal(result.alerts[0].target_id, deployment.pipeline_id);
    assert.ok(rules(result).includes("state_corrupt"));
    assert.equal(result.persisted, false);
    assert.equal(readFileSync(stateFile, "utf8"), raw);
  }
});

for (const [location, block] of [
  ["flow_watch.targets[0]", { flow_watch: { targets: [null, { id: "ok", cycle: 4 }] } }],
  ["hygiene_watch", { hygiene_watch: "SENTINELA" }],
  ["hygiene_watch", { hygiene_watch: 42 }],
]) test("Vigia localiza entrada inválida e mantém produção: " + JSON.stringify(block), (t) => {
  const { stateFile, dir } = files(t);
  const profile = path.join(dir, "profile.json");
  writeJsonAtomic(profile, {});
  for (const collect of [[], ["--collect", "--collect-input", path.join(fixtures, "clean.json")]]) {
    writeJsonAtomic(stateFile, { ...block, capacity_watch: { pipelines: [deployment] } });
    const result = watchdogCli(0, "--precheck", "--state-file", stateFile, "--profile", profile, ...collect);
    assert.deepEqual(rules(result), ["pipeline_stage_failed", ...(block.flow_watch ? ["review_limits"] : []), "state_corrupt"]);
    assert.deepEqual(result.alerts.at(-1).invalid_records, [location]);
    assert.doesNotMatch(JSON.stringify(result), /SENTINELA/);
    assert.deepEqual(readJson(stateFile)[location.split(".")[0]], Object.values(block)[0]);
  }
});

for (const kind of ["pasta", "junção quebrada", "laço", "pai quebrado", "pai arquivo"]) test("Vigia sinaliza " + kind + " e ignora o estado com entrada em dry-run",
  { skip: kind === "junção quebrada" && process.platform !== "win32" }, (t) => {
  const { stateFile: base, dir } = files(t);
  const stateFile = kind.startsWith("pai") ? path.join(base, "watch.json") : base;
  if (kind === "pasta") mkdirSync(base);
  else if (kind === "pai arquivo") writeFileSync(base, "{}");
  else symlinkSync(kind === "laço" ? base : path.join(dir, "ausente"), base, process.platform === "win32" ? "junction" : "dir");
  const profile = path.join(dir, "profile.json");
  const input = path.join(dir, "input.json");
  writeJsonAtomic(profile, {});
  writeJsonAtomic(input, { capacity_watch: { pipelines: [deployment] } });
  for (const args of [[], ["--input", input], ["--collect", "--collect-input", path.join(fixtures, "clean.json")]]) {
    const result = watchdogCli(0, "--precheck", "--state-file", stateFile, "--profile", profile, ...args);
    assert.deepEqual(rules(result), args.includes("--input") ? ["pipeline_stage_failed", "state_corrupt"] : ["state_corrupt"]);
    assert.equal(result.alerts.at(-1).code, "state_is_directory");
    assert.equal(result.persisted, false);
    assert.ok(!JSON.stringify(result).includes(JSON.stringify(dir).slice(1, -1)));
    if (kind === "pasta") assert.deepEqual(readdirSync(stateFile), []);
  }
  const dry = watchdogCli(3, "--dry-run", "--input", input, "--state-file", stateFile, "--profile", profile);
  assert.deepEqual(rules(dry), ["pipeline_stage_failed"]);
  assert.deepEqual(rules(runWatchdog({ stateFile, snapshot: readJson(input), dryRun: true })), ["pipeline_stage_failed"]);
  assert.equal(existsSync(stateFile + ".lock"), false);
});

test("Vigia grava como na main em link de arquivo sem destino", { skip: process.platform === "win32" }, (t) => {
  const { stateFile, dir } = files(t);
  const missing = path.join(dir, "ausente.json");
  symlinkSync(missing, stateFile, "file");
  const result = runWatchdog({ stateFile, now: iso(0) });
  assert.equal(result.persisted, true);
  assert.deepEqual(rules(result), []);
  assert.equal(readJson(stateFile).last_checked_at, iso(0));
  assert.equal(existsSync(missing), false);
});

test("Vigia ignora colisão do perfil com o estado ao usar dry-run e input", (t) => {
  const { stateFile, host } = files(t);
  writeJsonAtomic(stateFile, {});
  writeJsonAtomic(host, { capacity_watch: { pipelines: [deployment] } });
  const res = watchdogCli(3, "--profile", stateFile, "--state-file", stateFile, "--dry-run", "--input", host);
  assert.deepEqual(rules(res), ["pipeline_stage_failed"]);
  assert.equal(res.alerts[0].owner, "PO");
});

test("Vigia não expõe trechos do estado em erro de JSON", (t) => {
  const { stateFile, host } = files(t);
  writeFileSync(stateFile, "SENTINELA");
  for (const args of [["--state-file", stateFile], ["--input", stateFile, "--dry-run"],
    ["--state-file", stateFile, "--ack", "a".repeat(64), "--emitted-at", iso(0), "--by", "pm_global"]]) {
    const result = watchdogCli(2, ...args);
    assert.match(result.error, args.includes("--input") ? /JSON inválido na entrada --input/ : /JSON inválido no estado do Vigia/);
    assert.doesNotMatch(result.error, /SENTINELA/);
  }
  writeJsonAtomic(host, null);
  assert.match(watchdogCli(2, "--input", host, "--state-file", stateFile).error, /JSON inválido no estado do Vigia/);
  for (const value of [[], "SENTINELA", 0, false, null]) {
    writeJsonAtomic(host, value);
    const result = watchdogCli(2, "--input", host, "--dry-run");
    assert.match(result.error, /--input.*objeto/);
    assert.doesNotMatch(result.error, /SENTINELA|estado do Vigia/);
  }
});

function pipelineRounds(t, start = Date.now() - 60000) {
  const { stateFile } = files(t);
  const run = (min, ...pipelines) => runWatchdog({ stateFile, profile: pmProfile,
    snapshot: { ...readJson(stateFile, {}), capacity_watch: { pipelines } }, now: new Date(start + min * 60000).toISOString() });
  const ack = (result, status = 0, date = result.checked_at, fp = result.alerts[0].fingerprint) =>
    watchdogCli(status, "--state-file", stateFile, "--ack", fp, "--emitted-at", date, "--by", "pm_global");
  return { stateFile, run, ack };
}

test("Vigia aceita capacidade nula e distingue tipo errado com e sem coleta", () => {
  for (const collect of [false, true]) {
    const run = (capacity_watch) => runWatchdog({ snapshot: { capacity_watch }, observed: collect ? observe(clean()) : undefined });
    for (const absent of [null, { pipelines: null }, { pools: null }]) assert.deepEqual(rules(run(absent)), []);
    for (const bad of [false, { pipelines: {} }, { pools: 1 }]) assert.deepEqual(rules(run(bad)), ["state_corrupt"]);
    assert.deepEqual(rules(run({ pools: null, pipelines: [deployment] })), ["pipeline_stage_failed"]);
  }
});

test("Vigia aceita bloco e listas de higiene nulos nas duas modalidades", () => {
  for (const collect of [false, true]) {
    for (const hygiene_watch of [null, { tasks: null }, { worktrees: null }, { chats: null }]) {
      const result = runWatchdog({ snapshot: { hygiene_watch }, observed: collect ? observe(clean()) : undefined });
      assert.deepEqual(rules(result), []);
    }
  }
});

test("Vigia conserva os registros de higiene aceitos pelo estado anterior", () => {
  const hygiene_watch = {
    tasks: [{ id: "task", status: "doing", has_active_worker: 0 }, { id: "draft" }],
    worktrees: [{ run_id: "tree", run_status: "done", exists: 1 }, { run_status: "done", exists: true }],
    chats: [{ id: "closed", idle: true, has_outcome: "feito" }, { id: "waiting", idle: true, has_outcome: "" }],
  };
  for (const collect of [false, true]) {
    const result = runWatchdog({ snapshot: { hygiene_watch }, observed: collect ? observe(clean()) : undefined });
    assert.deepEqual(rules(result), ["ghost_doing", "orphan_worktree", "orphan_worktree", "idle_chat_no_outcome"]);
    assert.deepEqual(result.alerts.map((a) => a.target_id), ["task", "tree", undefined, "waiting"]);
  }
});

test("Vigia só sinaliza listas no bloco de higiene e itens primitivos ou listas com coleta", () => {
  for (const hygiene_watch of [[], { tasks: [false, 0, "texto", []], worktrees: [1], chats: [[]] }]) {
    const snapshot = { hygiene_watch };
    assert.deepEqual(rules(runWatchdog({ snapshot })), []);
    assert.deepEqual(rules(runWatchdog({ snapshot, observed: observe(clean()) })), ["state_corrupt"]);
  }
});

test("Vigia limita as posições de higiene inválidas a 20 e conserva o total", (t) => {
  const { stateFile } = files(t);
  const tasks = Array(20).fill(null);
  const snapshot = { hygiene_watch: { tasks, chats: [null, null, { id: "chat", idle: true }] } };
  const result = runWatchdog({ stateFile, snapshot, now: iso(0) });
  assert.deepEqual(rules(result), ["idle_chat_no_outcome", "state_corrupt"]);
  const positions = tasks.map((_, i) => `hygiene_watch.tasks[${i}]`);
  const saved = readJson(stateFile);
  const legacy = structuredClone(saved);
  delete legacy.last_alerts.at(-1).count;
  legacy.last_alerts.at(-1).invalid_records = [...positions, "hygiene_watch.chats[0]", "hygiene_watch.chats[1]"];
  writeJsonAtomic(stateFile, legacy);
  runWatchdog({ stateFile, now: iso(-1), observed: observe(clean()) });
  for (const alert of [result.alerts.at(-1), saved.last_alerts.at(-1), readJson(stateFile).last_alerts.at(-1)]) {
    assert.deepEqual(alert.invalid_records, positions);
    assert.equal(alert.count, 22);
  }
});

test("Vigia isola registros de higiene malformados nas duas modalidades", (t) => {
  for (const collect of [false, true]) {
    const hygiene_watch = {
      tasks: [null, { id: { toString: "SENTINELA" }, status: "doing" }, { id: "task", status: "doing" }],
      worktrees: [{ run_id: "tree", run_status: "done", exists: true }, null],
      chats: [null, { id: "chat", idle: true }],
    };
    const { stateFile } = files(t);
    const result = runWatchdog({ stateFile, snapshot: { hygiene_watch }, observed: collect ? observe(clean()) : undefined });
    const locations = ["hygiene_watch.tasks[0]", "hygiene_watch.tasks[1]", "hygiene_watch.worktrees[1]", "hygiene_watch.chats[0]"];
    assert.deepEqual(result.alerts.at(-1).invalid_records, locations);
    assert.deepEqual(readJson(stateFile).last_alerts.at(-1).invalid_records, locations);
    assert.doesNotMatch(JSON.stringify(result), /SENTINELA/);
    assert.deepEqual(result.alerts.map((a) => a.target_id), ["task", "tree", "chat", "watchdog"]);
    assert.deepEqual(rules(result), ["ghost_doing", "orphan_worktree", "idle_chat_no_outcome", "state_corrupt"]);
  }
});

test("Vigia identifica e confirma produção sem ID utilizável sem copiar texto livre", (t) => {
  for (const pipeline_id of [undefined, null, "", false, {}, "texto\nlivre"]) {
    const { run, ack, stateFile } = pipelineRounds(t, Date.now() - 15 * 60000);
    const pipe = { ...deployment, pipeline_id, stage: "etapa<privada>" };
    const first = run(0, pipe);
    const target = first.alerts[0].target_id;
    assert.match(target, /^[a-f0-9]{64}$/);
    assert.equal(run(13, pipe).alert_count, 0);
    const next = run(14, pipe);
    assert.ok(next.alerts[0].direct_notice);
    assert.equal(next.alerts[0].target_id, target);
    assert.equal(readJson(stateFile).last_alerts.length, 2);
    assert.doesNotMatch(JSON.stringify(readJson(stateFile).last_alerts), /texto|privada/);
    ack(next);
    assert.equal(run(28, pipe).alert_count, 0);
    assert.equal(run(34, pipe).alerts[0].direct_notice, undefined);
  }
});

test("Vigia exibe campos de pipeline permitidos e conserva a identidade da emissão anterior", (t) => {
  const pipe = { ...deployment, pipeline_id: "Publicação teste.1_2:/#-3", execution_id: "Execução #4 / 5",
    stage: "Validação".padEnd(128, "a"), environment: "Production" };
  const { run, ack, stateFile } = pipelineRounds(t, Date.now() - 15 * 60000);
  const first = run(0, pipe);
  const fp = createHash("sha256").update(JSON.stringify([pipe.pipeline_id, pipe.stage, pipe.execution_id])).digest("hex");
  for (const alert of [first.alerts[0], readJson(stateFile).last_alerts[0]]) {
    assert.deepEqual([alert.target_id, alert.execution_id, alert.stage, alert.environment, alert.fingerprint],
      [pipe.pipeline_id, pipe.execution_id, pipe.stage, pipe.environment, fp]);
  }
  const legacy = readJson(stateFile);
  delete legacy.last_alerts[0].stage;
  legacy.last_alerts[0].environment = "prod";
  writeJsonAtomic(stateFile, legacy);
  assert.ok(run(14, pipe).alerts[0].direct_notice);
  ack(first);
  assert.equal(run(28, pipe).alert_count, 0);
  assert.equal(run(34, pipe).alerts[0].direct_notice, undefined);
});

test("Vigia filtra execution_id bruto, etapa e ambiente na emissão e ao reler o histórico", (t) => {
  for (const value of ["SENTINELA\n", "SENTINELA<1>", "SENTINELA".padEnd(129, "a")]) {
    const { run, stateFile } = pipelineRounds(t);
    const pipe = { ...deployment, execution_id: value, stage: value, environment: value };
    const first = run(0, pipe);
    const legacy = readJson(stateFile);
    legacy.last_alerts[0].execution_id = value;
    legacy.last_alerts[0].extra = "SENTINELA";
    writeJsonAtomic(stateFile, legacy);
    run(1, pipe);
    const saved = readJson(stateFile).last_alerts;
    for (const a of [first.alerts[0], saved[0]]) {
      for (const field of ["execution_id", "stage", "environment"]) assert.match(a[field], /^[a-f0-9]{64}$/);
      assert.doesNotMatch(JSON.stringify(a), /SENTINELA/);
    }
  }
});

test("Vigia herda o aviso direto legado sem direct_notice_at", (t) => {
  const { run, stateFile } = pipelineRounds(t);
  run(0, deployment);
  run(14, deployment);
  const legacy = readJson(stateFile);
  const [entry] = Object.values(legacy.capacity_alert_history);
  assert.equal(entry.direct_notice, true);
  delete entry.direct_notice_at;
  writeJsonAtomic(stateFile, legacy);
  assert.equal(run(15, { ...deployment, execution_id: "two" }).alerts[0].direct_notice, undefined);
  assert.ok(run(28, { ...deployment, execution_id: "three" }).alerts[0].direct_notice);
});

test("Vigia retira campos extras de last_alerts sem perder o aviso pendente", (t) => {
  const { stateFile } = files(t);
  const saved = { target_id: "t", rule_id: "ghost_doing", emitted_at: iso(5) };
  for (const collect of [false, true]) {
    writeJsonAtomic(stateFile, { last_alerts: [{ ...saved, extra: "SENTINELA" }] });
    runWatchdog({ stateFile, now: iso(0), observed: collect ? observe(clean()) : undefined });
    assert.deepEqual(readJson(stateFile).last_alerts, [saved]);
  }
});

test("Vigia espaça avisos diretos por etapa mesmo trocando de execução a cada rodada", (t) => {
  const { run } = pipelineRounds(t);
  for (const min of [0, 5, 10, 14, 15, 20, 27.99, 28, 42]) {
    const pipe = { ...deployment, environment: min % 2 ? "production" : "prod", execution_id: String(min) };
    const { alerts } = run(min, pipe, { ...pipe, stage: "publish" }, { ...pipe, execution_id: "parallel-" + min });
    assert.equal(alerts.length, 3);
    assert.deepEqual(alerts.filter((a) => a.direct_notice).map((a) => a.stage),
      [14, 28, 42].includes(min) ? ["build", "publish"] : [], String(min));
  }
});

test("Vigia não replica campos extras nas entradas válidas de histórico", (t) => {
  const { stateFile } = files(t);
  const observed = observe(dockerInput([risky]));
  const snapshot = { capacity_watch: { pipelines: [deployment] } };
  runWatchdog({ stateFile, observed, snapshot });
  const saved = readJson(stateFile);
  const original = structuredClone(saved.observed_history[0]);
  for (const history of [saved.observed_history, saved.alert_history, saved.capacity_alert_history]) {
    Object.values(history)[0].extra = "SENTINELA";
  }
  saved.idle_worktree_history = { ["a".repeat(64)]: { last_activity_at: ago(120), at_limit: false, emitted_at: iso(0), extra: "SENTINELA" } };
  const next = observe(dockerInput([risky]));
  next.sources.worktrees.status = "partial";
  assert.equal(runWatchdog({ stateFile, observed: next, snapshot: saved }).alert_count, 0);
  const result = readJson(stateFile);
  assert.deepEqual(result.observed_history[0], original);
  assert.equal(Object.keys(result.idle_worktree_history).length, 1);
  assert.doesNotMatch(JSON.stringify(result), /SENTINELA/);
});

test("Vigia mantém a falha junto de sucesso da mesma etapa nas duas ordens a cada 5 ou 15 min", (t) => {
  const success = { ...deployment, environment: "PRODUCTION", execution_id: "two", status: "Succeeded" };
  for (const interval of [5, 15]) {
    for (const list of [[deployment, success], [success, deployment]]) {
      const { run } = pipelineRounds(t);
      for (let min = 0; min <= 30; min += interval) {
        const { alerts } = run(min, ...list);
        assert.equal(alerts.length, Number(min % 15 === 0), String(min));
        if (alerts.length) {
          assert.equal(alerts[0].execution_id, deployment.execution_id);
          assert.equal(Boolean(alerts[0].direct_notice), min > 0);
        }
      }
      assert.equal(run(35, success).alert_count, 0);
      assert.equal(run(40, deployment).alerts[0].direct_notice, undefined);
    }
  }
  const { run } = pipelineRounds(t);
  run(0, deployment);
  run(5, success, { ...deployment, stage: "publish" }, { ...deployment, environment: "staging" });
  assert.equal(run(15, deployment).alerts[0].direct_notice, undefined);
});

test("Vigia descarta pipelines fora de lista e itens nulos sem perder a falha válida", (t) => {
  for (const collect of [false, true]) {
    const { stateFile } = files(t);
    const run = (min, pipelines) => runWatchdog({ stateFile, profile: pmProfile, now: iso(-min),
      observed: collect ? observe(clean()) : undefined,
      snapshot: { ...readJson(stateFile, {}), capacity_watch: { pipelines } } });
    assert.deepEqual(rules(run(0, [null, deployment])), ["pipeline_stage_failed", "state_corrupt"]);
    assert.equal(run(5, {}).alerts.some((a) => a.rule_id === "pipeline_stage_failed"), false);
    assert.ok(run(15, [deployment, null]).alerts[0].direct_notice);
  }
});

test("Vigia conserva o prazo por 105 min entre tentativas, lacunas e falhas", (t) => {
  const { run, stateFile } = pipelineRounds(t);
  for (let min = 0; min <= 105; min += 15) {
    const failed = min % 30 === 0;
    const result = run(min, { ...deployment, execution_id: String(min), status: failed ? "Failed" : "InProgress" });
    assert.equal(result.alert_count, Number(failed));
    if (failed) assert.equal(Boolean(result.alerts[0].direct_notice), min > 0);
    assert.equal(Object.keys(readJson(stateFile).capacity_alert_history).length, 1);
  }
  run(110);
  run(115, { ...deployment, status: "Succeeded", stage: "publish" });
  assert.ok(run(120, deployment).alerts[0].direct_notice);
  run(125, { ...deployment, status: "Succeeded" });
  assert.equal(run(130, deployment).alerts[0].direct_notice, undefined);
  run(140, deployment);
  run(1579);
  assert.ok(run(1579.5, deployment).alerts[0].direct_notice);
  assert.equal(run(3019.5, deployment).alerts[0].direct_notice, undefined);
  run(4460);
  assert.deepEqual(readJson(stateFile).capacity_alert_history, {});
});

test("Vigia mantém confirmação por duas horas entre sucesso, tentativa e lista vazia", (t) => {
  const { run, ack } = pipelineRounds(t);
  ack(run(0, deployment));
  run(10, { ...deployment, status: "Succeeded" });
  run(15);
  run(30, { ...deployment, status: "InProgress" });
  assert.equal(run(45, deployment).alerts[0].direct_notice, undefined);
  assert.equal(run(60, deployment).alert_count, 0);
  run(75);
  assert.equal(run(100, deployment).alerts[0].direct_notice, undefined);
  assert.ok(run(125, deployment).alerts[0].direct_notice);
});

test("Vigia aceita emissão anterior conhecida mesmo após a saída de last_alerts", (t) => {
  const { run, ack, stateFile } = pipelineRounds(t, Date.now() - 90 * 60000);
  const first = run(0, deployment);
  for (let min = 15; min <= 90; min += 15) run(min, deployment);
  assert.ok(!readJson(stateFile).last_alerts.some((a) => a.emitted_at === first.checked_at));
  ack(first, 2, new Date(Date.parse(first.checked_at) + 1).toISOString());
  assert.equal(ack(first).acknowledgement.emitted_at, first.checked_at);
  assert.equal(run(105, deployment).alert_count, 0);
  for (let min = 120; min <= 3000; min += 15) run(min, deployment);
  const [entry] = Object.values(readJson(stateFile).capacity_alert_history);
  assert.ok(entry.emissions.length <= 104);
  assert.ok(entry.emissions.every((date) => Date.parse(entry.emitted_at) - Date.parse(date) < 86400000));
  ack(first, 2);
});

test("Vigia recusa hora local do PowerShell, calendário inválido e impressão não hexadecimal", (t) => {
  const { run, ack, stateFile } = pipelineRounds(t);
  const first = run(0, deployment);
  for (const date of ["01/01/2027 04:30:37", first.checked_at.slice(0, -1), "2026-02-30T00:00:00Z", "2025"]) {
    assert.match(ack(first, 2, date).error, /ISO.*fuso.*T.*Z/);
  }
  ack(first, 2, first.checked_at, "x".repeat(64));
  const saved = readJson(stateFile);
  const legacy = structuredClone(saved);
  delete Object.values(legacy.capacity_alert_history)[0].emissions;
  legacy.last_alerts[0].emitted_at = first.checked_at.replace("T", " ");
  writeJsonAtomic(stateFile, legacy);
  ack(first, 2);
  for (const bad of [{ emitted_at: first.checked_at.slice(0, -1) },
    { emitted_at: new Date(first.checked_at).toUTCString() }, { fingerprint: "x".repeat(64) }]) {
    const state = structuredClone(saved);
    Object.assign(Object.values(state.capacity_alert_history)[0], bad);
    Object.assign(state.last_alerts[0], bad);
    writeJsonAtomic(stateFile, state);
    ack(first, 2);
    const res = run(1, deployment);
    assert.deepEqual(rules(res), ["pipeline_stage_failed", "state_corrupt"]);
    assert.equal(readJson(stateFile).last_alerts.length, 2);
  }
});

test("Vigia separa ambientes, etapas e execuções simultâneas e confirma por instante", (t) => {
  const { stateFile } = files(t);
  const pipelines = [deployment, { ...deployment, stage: "publish" }, { ...deployment, execution_id: "two" },
    { ...deployment, environment: "staging" }];
  writeJsonAtomic(stateFile, { capacity_watch: { pipelines } });
  const start = Date.now() - 1000;
  const run = (seconds) => runWatchdog({ stateFile, profile: pmProfile, now: new Date(start + seconds * 1000).toISOString() });
  const { alerts, checked_at } = run(0);
  assert.equal(new Set(alerts.map((a) => a.fingerprint)).size, 4);
  assert.equal(run(30).alert_count, 0);
  for (const alert of alerts) {
    const prod = alert.environment === "prod";
    const result = watchdogCli(prod ? 0 : 2, "--state-file", stateFile, "--ack", alert.fingerprint,
      "--by", "pm_global", "--emitted-at", checked_at.replace("Z", "0000+00:00"));
    if (prod) assert.equal(result.acknowledgement.emitted_at, checked_at);
  }
  assert.equal(run(869).alert_count, 0);
  assert.equal(run(1200).alert_count, 4);
});

test("Vigia só alerta após 60 minutos de pausa sem decisão", () => {
  const target = { id: "p", status: "paused", blocked_since: iso(60) };
  const snapshot = { flow_watch: { targets: [target] } };
  assert.deepEqual(rules(runWatchdog({ snapshot, now: iso(0) })), []);
  const now = new Date(ms + 1).toISOString();
  const result = runWatchdog({ snapshot, now });
  assert.deepEqual(rules(result), ["queue_deadlock"]);
  assert.equal(result.alerts[0].reason, "paused_without_decision");
  target.decision_id = "d";
  assert.deepEqual(rules(runWatchdog({ snapshot, now })), []);
});

test("Vigia descarta só o recibo malformado e preserva o prazo original entre execuções", (t) => {
  const { run, stateFile } = pipelineRounds(t, ms);
  const first = run(0, deployment);
  const state = readJson(stateFile);
  const [entry] = Object.values(state.capacity_alert_history);
  const receipt = { by: "pm_global", at: first.checked_at, fingerprint: entry.fingerprint, emitted_at: first.checked_at };
  const local = new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, -1);
  assert.equal(Date.parse(local), ms);
  for (const invalid of [{ by: "sre" }, { fingerprint: "a".repeat(64) }, { emitted_at: local },
    { at: first.checked_at.replace("T", " ") }, { at: iso(1 + 1 / 60) }, { at: iso(-6 - 1 / 60) }]) {
    entry.acknowledgement = { ...receipt, ...invalid };
    writeJsonAtomic(stateFile, state);
    run(5);
    assert.ok(run(15, { ...deployment, execution_id: "two" }).alerts[0].direct_notice, JSON.stringify(invalid));
  }
});

test("Vigia confirma o histórico antigo por pipeline e migra o recibo sem renovar o prazo", (t) => {
  const { stateFile } = files(t);
  const now = Date.now() - 1000;
  const { checked_at, alerts } = runWatchdog({ stateFile, profile: pmProfile, now: new Date(now).toISOString(),
    snapshot: { capacity_watch: { pipelines: [deployment] } } });
  const state = readJson(stateFile);
  const { fingerprint } = alerts[0];
  state.capacity_alert_history = { "pipeline_stage_failed/p": { fingerprint, emitted_at: checked_at, count: 1 } };
  const replacement = { ...state, capacity_watch: { pipelines: [
    { ...deployment, execution_id: "two" }, { ...deployment, stage: "publish" }, { ...deployment, environment: "staging" },
  ] } };
  const result = runWatchdog({ profile: pmProfile, snapshot: replacement, now: new Date(now + 857000).toISOString() });
  assert.deepEqual(result.alerts.map((a) => Boolean(a.direct_notice)), [true, false, false]);
  for (const status of ["InProgress", "Succeeded"]) {
    writeJsonAtomic(stateFile, { ...state, capacity_watch: { pipelines: [{ ...deployment, status, execution_id: "two" }] } });
    runWatchdog({ stateFile, profile: pmProfile, now: new Date(now + 60000).toISOString() });
    runWatchdog({ stateFile, profile: pmProfile, now: new Date(now + 3600000).toISOString() });
    const snapshot = { ...readJson(stateFile), capacity_watch: replacement.capacity_watch };
    const back = runWatchdog({ snapshot, profile: pmProfile, now: new Date(now + 4500000).toISOString() });
    assert.equal(Boolean(back.alerts[0].direct_notice), status === "InProgress");
  }
  writeJsonAtomic(stateFile, state);
  const { acknowledgement } = watchdogCli(0, "--state-file", stateFile, "--ack", fingerprint, "--by", "pm_global", "--emitted-at", checked_at);
  assert.equal(runWatchdog({ stateFile, profile: pmProfile, now: new Date(now + 857000).toISOString() }).alert_count, 0);
  const migrated = readJson(stateFile);
  assert.deepEqual(Object.values(migrated.capacity_alert_history)[0].acknowledgement, acknowledgement);
  migrated.capacity_watch.pipelines[0].execution_id = "new";
  const after = new Date(Date.parse(acknowledgement.at) + 7200000).toISOString();
  const [fresh] = runWatchdog({ stateFile, profile: pmProfile, snapshot: migrated, now: after }).alerts;
  assert.equal(fresh.direct_notice, undefined);
});

test("Vigia mantém o primeiro prazo ao trocar de execução e reinicia após confirmação", (t) => {
  const { stateFile } = files(t);
  const start = Date.now() - 900000;
  const run = (seconds, execution_id) => {
    const pipelines = [{ ...deployment, execution_id }, { ...deployment, stage: "publish" }];
    writeJsonAtomic(stateFile, { ...readJson(stateFile, {}), capacity_watch: { pipelines } });
    return runWatchdog({ stateFile, profile: pmProfile, now: new Date(start + seconds * 1000).toISOString() });
  };
  const initial = run(0, "a");
  assert.equal(run(430, "b").alerts[0].direct_notice, undefined);
  watchdogCli(0, "--state-file", stateFile, "--ack", initial.alerts[1].fingerprint, "--by", "pm_global",
    "--emitted-at", initial.checked_at);
  const next = run(857, "c");
  assert.deepEqual(next.alerts.map((a) => a.stage), ["build"]);
  assert.ok(next.alerts[0].direct_notice);
  watchdogCli(0, "--state-file", stateFile, "--ack", next.alerts[0].fingerprint, "--by", "pm_global",
    "--emitted-at", next.checked_at);
  assert.equal(run(1737, "d").alerts[0].direct_notice, undefined);
  assert.ok(run(2604, "e").alerts[0].direct_notice);
});

test("Vigia rejeita confirmação enquanto a trava do estado está ocupada", (t) => {
  const { stateFile } = files(t);
  const { checked_at, alerts } = runWatchdog({ stateFile, profile: pmProfile, snapshot: { capacity_watch: { pipelines: [deployment] } } });
  const original = readFileSync(stateFile);
  withFileLock(stateFile + ".lock", () => {
    const res = watchdogCli(2, "--state-file", stateFile, "--ack", alerts[0].fingerprint, "--by", "pm_global", "--emitted-at", checked_at);
    assert.match(res.error, /Lock ocupado/);
  });
  assert.deepEqual(readFileSync(stateFile), original);
});

test("Vigia preserva produção pendente e prazo com perfil quebrado", (t) => {
  const { dir, stateFile } = files(t);
  const profile = path.join(dir, "profile.json");
  writeJsonAtomic(profile, pmProfile);
  writeJsonAtomic(stateFile, { capacity_watch: { pipelines: [deployment] } });
  const run = (sec, code) => watchdogCli(code, "--collect", "--precheck", "--profile", profile, "--state-file", stateFile,
    "--now", iso(-sec / 60), "--collect-input", path.join(fixtures, "clean.json"));
  run(0, 0);
  writeFileSync(profile, "{");
  assert.deepEqual(rules(run(855, 0)), ["pipeline_stage_failed", "invalid_profile"]);
  run(865, 1);
  const pending = readJson(stateFile).last_alerts;
  assert.deepEqual(pending.slice(0, 2).map((a) => a.recipients), [["PM Global", "SRE"], ["PM Global", "SRE"]]);
  assert.ok(pending[1].direct_notice);
  writeJsonAtomic(profile, {});
  run(870, 1);
  assert.ok(readJson(stateFile).last_alerts.slice(0, 2).every((a) => a.owner === "PO" && !a.direct_notice && !a.recipients));
});

test("Vigia tolera recuo de um minuto, descarta só o aviso malformado e rejeita futuro sem coleta", (t) => {
  const { stateFile } = files(t);
  const hygiene_watch = { tasks: [{ id: "a", status: "doing" }, { id: "b", status: "doing" }] };
  writeJsonAtomic(stateFile, { hygiene_watch });
  runWatchdog({ stateFile, now: iso(0) });
  const state = readJson(stateFile);
  state.last_alerts.push({ ...state.last_alerts[0], target_id: { toString: "inválido" } });
  state.alert_history["ghost_doing/b"].emitted_at = iso(-0.1);
  writeJsonAtomic(stateFile, state);
  const res = runWatchdog({ stateFile, now: iso(1) });
  assert.deepEqual(res.alerts.filter((a) => a.rule_id === "ghost_doing").map((a) => a.target_id), ["b"]);
  assert.deepEqual(readJson(stateFile).last_alerts.slice(0, 2), state.last_alerts.slice(0, 2));
});

test("Vigia distingue causas do mesmo campo sem incorporar valores ao fingerprint", (t) => {
  const { dir, stateFile } = files(t);
  const profile = path.join(dir, "profile.json");
  const fingerprint = (raw, field) => {
    if (raw !== undefined) writeFileSync(profile, raw);
    const result = watchdogCli(3, "--profile", profile, "--state-file", stateFile, "--dry-run");
    assert.deepEqual(rules(result), ["invalid_profile"]);
    assert.equal(result.alerts[0].target_id, field);
    assert.match(result.alerts[0].code, /^[\w.:]+$/);
    assert.doesNotMatch(JSON.stringify(result), /SENTINELA/);
    return result.alerts[0].fingerprint;
  };
  const root = (raw) => fingerprint(raw, "profile");
  assert.equal(new Set([root(), root("{"), root("[]")]).size, 3);
  assert.equal(root("{"), root("{SENTINELA"));
  const host = (host_limits) => fingerprint(JSON.stringify({ host_limits }), "host_limits");
  assert.equal(new Set([host({ SENTINELA: 1 }), host({ max_ram_percent: -1 }), host({ small_ram_percent: 1 }),
    host({ state_file: "watch.json" }), host({ state_file: "profile.json" })]).size, 5);
  assert.equal(host({ max_ram_percent: -1 }), host({ max_ram_percent: "SENTINELA" }));
  assert.equal(host({ SENTINELA: 1 }), host({ other: 2 }));
  const policy = (autonomy_policy) => fingerprint(JSON.stringify({ autonomy_policy }), "autonomy_policy");
  assert.notEqual(policy(false), policy({ SENTINELA: "x" }));
});

test("Vigia continua com padrões e campos conhecidos quando o perfil falha", (t) => {
  const { dir, stateFile } = files(t);
  const file = path.join(dir, "profile.json");
  for (const raw of [undefined, "{SENTINELA", "[]", "null", '{"host_limits":{"SENTINELA":1}}',
    '{"autonomy_policy":{"SENTINELA":1}}']) {
    if (raw) writeFileSync(file, raw);
    writeJsonAtomic(stateFile, { capacity_watch: { pipelines: [{ pipeline_id: "p", environment: "prod", status: "Failed" }] } });
    const res = watchdogCli(0, "--collect", "--precheck", "--profile", file, "--state-file", stateFile,
      "--collect-input", path.join(fixtures, "clean.json"));
    assert.deepEqual(rules(res), ["pipeline_stage_failed", "invalid_profile"]);
    assert.equal(res.observed.limits.source, "default");
    assert.equal(res.alerts[0].owner, "PM Global");
    assert.equal(res.alerts[1].owner, "PM Global");
    assert.doesNotMatch(JSON.stringify([res, readJson(stateFile)]), /SENTINELA/);
  }
  writeJsonAtomic(file, { host_limits: { max_ram_percent: "SENTINELA" },
    organizations: [{ projects: [{ id: "known", repo_path: "." }] }] });
  writeJsonAtomic(stateFile, {});
  const result = watchdogCli(0, "--collect", "--precheck", "--profile", file, "--state-file", stateFile,
    "--collect-input", path.join(fixtures, "clean.json"));
  assert.equal(result.observed.host.disks.length, 1);
  assert.deepEqual(result.alerts[0].recipients, ["PM Global", "PO", "Scrum Master"]);
  assert.equal(result.alerts[0].target_id, "host_limits");
  assert.doesNotMatch(JSON.stringify(result), /SENTINELA/);
});

test("Vigia recusa fila sobre perfil ou estado e não grava a fila padrão ao perder o perfil", (t) => {
  const { dir, stateFile, host } = files(t);
  const profile = path.join(dir, "profile.json");
  writeFileSync(path.join(dir, "local.mjs"), [
    'import cp from "node:child_process"',
    'import { syncBuiltinESMExports } from "node:module"',
    'cp.execFileSync = () => { throw Object.assign(new Error(), { code: "ENOENT" }) }',
    'syncBuiltinESMExports()',
  ].join("\n"));
  writeJsonAtomic(host, { jobs: [], marker: true });
  const queue = readFileSync(host);
  for (const value of ["{", JSON.stringify({ host_limits: { state_file: "profile.json" } }),
    JSON.stringify({ host_limits: { state_file: "watch.json" } })]) {
    writeFileSync(profile, value);
    writeJsonAtomic(stateFile, { marker: true });
    const r = spawnSync(process.execPath, ["--import", "./local.mjs", path.resolve(import.meta.dirname, "../bin/aihaus-studio.mjs"),
      "watchdog", "--collect", "--precheck", "--profile", profile, "--state-file", stateFile],
    { cwd: dir, encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const res = JSON.parse(r.stdout);
    assert.deepEqual(rules(res), ["invalid_profile"]);
    assert.equal(res.observed.limits.source, "default");
    assert.equal(res.observed.sources.queue.status, "ok");
    assert.equal(readJson(stateFile).marker, true);
    assert.equal(readFileSync(profile, "utf8"), value);
    assert.deepEqual(readFileSync(host), queue);
  }
  writeJsonAtomic(profile, { host_limits: { state_file: path.basename(host) } });
  const result = watchdogCli(0, "--collect", "--precheck", "--profile", profile, "--state-file", host,
    "--collect-input", path.join(fixtures, "clean.json"));
  assert.deepEqual(rules(result), ["invalid_profile"]);
  assert.equal(readJson(host).marker, true);
});

test("Vigia sinaliza colisão com a fila padrão e segue sem gravar em nenhum dos arquivos", (t) => {
  const { dir, host } = files(t);
  const profile = path.join(dir, "profile.json");
  writeJsonAtomic(host, { jobs: [], marker: true });
  const before = readFileSync(host);
  const alias = path.join(files(t).dir, "alias");
  symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
  for (const config of [{}, { host_limits: {} }, { host_limits: { state_file: "host-state.json" } }]) {
    writeJsonAtomic(profile, config);
    const result = watchdogCli(0, "--collect", "--precheck", "--profile", profile, "--state-file", host,
      "--collect-input", path.join(fixtures, "clean.json"));
    assert.deepEqual(rules(result), ["invalid_profile"]);
    assert.equal(result.persisted, false);
    assert.equal(result.observed.sources.orca.status, "ok");
    assert.deepEqual(readFileSync(host), before);
    assert.deepEqual(readJson(profile), config);
  }
  writeJsonAtomic(profile, {});
  const viaAlias = watchdogCli(0, "--collect", "--precheck", "--profile", profile, "--state-file", path.join(alias, path.basename(host)),
    "--collect-input", path.join(fixtures, "clean.json"));
  assert.deepEqual(rules(viaAlias), ["invalid_profile"]);
  assert.deepEqual(readFileSync(host), before);
});

test("Vigia preserva alertas de produção e higiene na colisão com a fila, inclusive com perfil ilegível", (t) => {
  const { dir, host, stateFile } = files(t);
  const profile = path.join(dir, "profile.json");
  const snapshot = { capacity_watch: { pipelines: [deployment] }, hygiene_watch: { tasks: [{ id: "t", status: "doing" }] } };
  for (const [target, config] of [[stateFile, { host_limits: { state_file: "watch.json" } }], [host, {}], [host, null]]) {
    if (config) writeJsonAtomic(profile, config);
    else writeFileSync(profile, "{");
    writeJsonAtomic(target, snapshot);
    const before = [profile, target].map((file) => readFileSync(file));
    for (const collect of [[], ["--collect", "--collect-input", path.join(fixtures, "clean.json")]]) {
      const args = [...collect, "--profile", profile, "--state-file", target, "--now", iso(0)];
      const result = watchdogCli(0, ...args, "--precheck");
      assert.deepEqual(rules(result), ["pipeline_stage_failed", "ghost_doing", "invalid_profile"]);
      assert.deepEqual(result.alerts[0].recipients, ["PM Global", "SRE"]);
      assert.equal(result.persisted, false);
      assert.deepEqual(watchdogCli(3, ...args, "--dry-run").alerts, result.alerts);
      assert.deepEqual([profile, target].map((file) => readFileSync(file)), before);
    }
  }
});

test("Vigia respeita --input na colisão com a fila e não avalia o próprio perfil como estado", (t) => {
  const { dir, host, stateFile } = files(t);
  const profile = path.join(dir, "profile.json");
  const snapshot = { capacity_watch: { pipelines: [deployment] } };
  writeJsonAtomic(profile, {});
  writeJsonAtomic(host, { jobs: [] });
  writeJsonAtomic(stateFile, snapshot);
  const result = watchdogCli(0, "--profile", profile, "--state-file", host, "--input", stateFile, "--precheck");
  assert.deepEqual(rules(result), ["pipeline_stage_failed", "invalid_profile"]);
  assert.equal(result.persisted, false);
  assert.deepEqual(readJson(host), { jobs: [] });
  writeJsonAtomic(profile, snapshot);
  const conflict = watchdogCli(0, "--profile", profile, "--state-file", profile, "--precheck");
  assert.deepEqual(rules(conflict), ["invalid_profile"]);
  assert.deepEqual(readJson(profile), snapshot);
});

test("Vigia mantém o aviso direto quando o perfil quebra e a fila padrão coincide com o estado", (t) => {
  const { dir, host } = files(t);
  const profile = path.join(dir, "profile.json");
  writeJsonAtomic(profile, { ...pmProfile, host_limits: { state_file: "queue.json" } });
  writeJsonAtomic(host, { capacity_watch: { pipelines: [deployment] } });
  const args = ["--profile", profile, "--state-file", host];
  const first = watchdogCli(0, ...args, "--precheck", "--now", iso(14));
  assert.deepEqual(rules(first), ["pipeline_stage_failed"]);
  const before = readFileSync(host);
  writeFileSync(profile, "{");
  for (const collect of [[], ["--collect", "--collect-input", path.join(fixtures, "clean.json")]]) {
    const result = watchdogCli(3, ...args, ...collect, "--dry-run", "--now", iso(0));
    assert.deepEqual(rules(result), ["pipeline_stage_failed", "invalid_profile"]);
    assert.ok(result.alerts[0].direct_notice);
    assert.equal(result.alerts[0].fingerprint, first.alerts[0].fingerprint);
    assert.deepEqual(readFileSync(host), before);
  }
});

test("Vigia descarta raiz que não é objeto na colisão com a fila sem gravar", (t) => {
  const { dir, host } = files(t);
  const profile = path.join(dir, "profile.json");
  writeJsonAtomic(profile, {});
  writeJsonAtomic(host, []);
  const args = ["--profile", profile, "--state-file", host, "--precheck"];
  assert.deepEqual(rules(watchdogCli(0, ...args)), ["invalid_profile"]);
  assert.deepEqual(rules(watchdogCli(0, ...args, "--collect", "--collect-input", path.join(fixtures, "clean.json"))),
    ["invalid_profile", "state_corrupt"]);
  assert.deepEqual(readJson(host), []);
});

for (const file of ["profile.json", "host-state.json", "queue.json"]) {
  test(`Vigia alerta sem gravar quando o estado coincide com JSON ilegível em ${file}`, (t) => {
    const { dir } = files(t);
    const profile = path.join(dir, "profile.json");
    const target = path.join(dir, file);
    writeJsonAtomic(profile, file === "queue.json" ? { host_limits: { state_file: file } } : {});
    writeFileSync(target, "{SENTINELA");
    const before = readFileSync(profile);
    for (const collect of [[], ["--collect", "--collect-input", path.join(fixtures, "clean.json")]]) {
      const args = [...collect, "--profile", profile, "--state-file", target];
      const precheck = watchdogCli(0, ...args, "--precheck");
      const dry = watchdogCli(3, ...args, "--dry-run", "--now", iso(0));
      for (const result of [precheck, dry]) {
        const corrupt = collect.length && target !== profile;
        assert.deepEqual(rules(result), corrupt ? ["invalid_profile", "state_corrupt"] : ["invalid_profile"]);
        assert.equal(result.persisted, false);
        assert.doesNotMatch(JSON.stringify(result), /SENTINELA/);
      }
      assert.equal(dry.checked_at, iso(0));
      assert.match(dry.alerts[0].fingerprint, /^[a-f0-9]{64}$/);
      assert.equal(dry.alerts[0].fingerprint, precheck.alerts[0].fingerprint);
      assert.deepEqual(readFileSync(profile), before);
      assert.equal(readFileSync(target, "utf8"), "{SENTINELA");
    }
  });
}

test("Vigia repete o aviso em dry-run sem gravar fila ou perfil por junção, com e sem coleta", (t) => {
  const { dir, host } = files(t);
  const profile = path.join(dir, "profile.json");
  const alias = path.join(files(t).dir, "alias");
  symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
  for (const collect of [[], ["--collect", "--collect-input", path.join(fixtures, "clean.json")]]) {
    for (const name of [path.basename(host), "queue.json", path.basename(profile)]) {
      writeJsonAtomic(profile, name === "queue.json" ? { host_limits: { state_file: name } } : {});
      const before = readFileSync(profile);
      const target = path.join(alias, name);
      for (const [flag, status] of [["--precheck", 0], ["--dry-run", 3]]) {
        const result = watchdogCli(status, ...collect, "--profile", profile, "--state-file", target, flag);
        assert.deepEqual(rules(result), ["invalid_profile"]);
        assert.equal(result.persisted, false);
        assert.deepEqual(readFileSync(profile), before);
        assert.equal(existsSync(host), false);
        assert.equal(existsSync(path.join(dir, "queue.json")), false);
      }
    }
  }
});

function liveCollection(t, { seconds = 60, duration = 12000, platform = "linux", ram = 40, held = true } = {}) {
  const { host } = files(t);
  const waiting = [{ session: "a", since: iso(61) }];
  const hold = { id: "h", status: "active", reason: "capacity_high", resource: { metric: "ram" }, created_at: iso(61), waiting };
  writeJsonAtomic(host, { jobs: [], holds: held ? [hold] : [] });
  let elapsed = 0;
  const input = clean();
  bot(input, "sample", [agent("a", 10, { state: "done" })]);
  const opts = {
    stateFile: host, platform, env: { ORCA_CLI_COMMAND: "tool" }, now: () => ms + elapsed,
    profile: { host_limits: { cpu_window_seconds: seconds, ram_recovery_seconds: seconds } },
    delay: (wait) => { assert.equal(existsSync(host + ".lock"), false); elapsed += wait; },
    system: {
      totalmem: () => 409600, freemem: () => (100 - ram) * 4096,
      cpus: () => [{ times: { user: elapsed, nice: 0, sys: 0, idle: elapsed, irq: 0 } }],
    },
    run(command, args, options) {
      if (command === "vm_stat") {
        // O Node valida timeout e stdio com um executável inofensivo nos três sistemas.
        execFileSync(process.execPath, ["-v"], options);
        return "page size of 4096 bytes\nPages free: " + (100 - ram) + ".\nPages inactive: 0.\nPages speculative: 0.";
      }
      if (command === "ps") return input.processes;
      if (command === "docker") return args[0] === "context" ? "unix:///tmp/example.sock" : "";
      if (args[0] === "status") { elapsed += duration; return JSON.stringify(input.status); }
      if (args[0] === "worktree") return JSON.stringify(input.worktrees);
      if (args[0] === "orchestration") return JSON.stringify(input.workers[0]);
      if (args[0] === "automations") return JSON.stringify(input.automations);
      if (args[1] === "list") return JSON.stringify(input.bots);
      return JSON.stringify(input.items.sample);
    },
  };
  return { opts, input, host, elapsed: () => elapsed };
}

test("G1 completa apenas o restante de 60 ou 120 s fora da trava depois de uma coleta curta", (t) => {
  for (const seconds of [60, 120]) {
    const { opts, elapsed, host } = liveCollection(t, { seconds });
    const observed = collectTelemetry(opts);
    assert.equal(readJson(host).holds[0].status, "recovered");
    assert.deepEqual(rules(runWatchdog({ observed })), ["hold_recovered"]);
    assert.equal(observed.host.cpu_window_seconds, seconds);
    assert.equal(elapsed(), seconds * 1000);
    assert.ok(elapsed() < 180000);
  }
});

test("G1 o coletor não cria hold por uma leitura de RAM em 81%", (t) => {
  const { opts, host, elapsed } = liveCollection(t, { held: false, ram: 81 });
  const observed = collectTelemetry(opts);
  assert.equal(observed.host.ram_percent, 81);
  assert.equal(observed.host.capacity, "high");
  assert.deepEqual(readJson(host).holds, []);
  assert.equal(elapsed(), 12000);
});

test("coletor não espera por recuperação impossível do pesado a 85% com as outras classes livres", (t) => {
  const { opts, host, elapsed } = liveCollection(t, { ram: 85 });
  const state = readJson(host);
  state.holds[0].ram_since = { heavy: null };
  writeJsonAtomic(host, state);
  const observed = collectTelemetry(opts);
  assert.equal(elapsed(), 12000);
  assert.equal(observed.host.high_baseline, true);
  assert.deepEqual(readJson(host).holds[0].ram_since, { heavy: null });
});

test("G1 conserva o hold se a última amostra piorar e usa a RAM final nas métricas", (t) => {
  const { opts, host, elapsed } = liveCollection(t);
  opts.system.freemem = () => (elapsed() < 60000 ? 60 : 10) * 4096;
  const observed = collectTelemetry(opts);
  assert.equal(readJson(host).holds[0].status, "active");
  assert.equal(observed.host.ram_percent, 90);
  assert.equal(observed.host.ram_free_gb, observed.host.ram_total_gb / 10);
});

test("G2 vm_stat recebe opções válidas e RAM alta não libera o hold no macOS", (t) => {
  const { opts, host } = liveCollection(t, { platform: "darwin", ram: 90, seconds: 10 });
  const observed = collectTelemetry(opts);
  assert.equal(observed.host.ram_percent, 90);
  assert.equal(readJson(host).holds[0].status, "active");
  const long = liveCollection(t, { platform: "darwin", ram: 70, seconds: 120 });
  assert.equal(collectTelemetry(long.opts).host.ram_percent, 70);
  assert.equal(readJson(long.host).holds[0].status, "recovered");
});

test("G3 queda do Orca não zera o histórico de worktrees e três falhas posteriores alertam", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const run = () => runWatchdog({ stateFile, observed: observe(input) });
  run();
  input.status.result.runtime.reachable = false;
  run();
  input.status.result.runtime.reachable = true;
  delete input.worktrees;
  assert.equal(run().alert_count, 0);
  assert.equal(run().alert_count, 0);
  assert.deepEqual(run().alerts.map((a) => a.target_id), ["worktrees"]);
});

test("G3 falha de bots não soma nem apaga falhas de items e reads não consultados", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  bot(input, "test", [agent("a", 31, { state: "done" })]);
  bot(input, "other", []);
  input.reads.a = { result: { entries: [] } };
  const run = () => runWatchdog({ stateFile, observed: observe(input) });
  run();
  delete input.reads.a;
  delete input.items.other;
  run();
  delete input.bots;
  const result = run();
  for (const source of ["items", "reads"]) {
    assert.equal(result.observed.sources[source].consecutive_failures, 1);
    assert.equal(result.observed.sources[source].last_ok_at, iso(0));
  }
  assert.equal(result.alert_count, 0);
});

test("G4 preserva quem registrou a espera no próprio turno ou sem início conhecido", (t) => {
  const { opts, host, input } = liveCollection(t, { ram: 90 });
  const state = readJson(host);
  state.holds[0].waiting = ["same", "older", "later", "missing"].map((key) => ({ session: "orca_session_id:" + key, since: iso(3) }));
  writeJsonAtomic(host, state);
  input.worktrees.result.worktrees[0].agents = [agent("same", 1, { stateStartedAt: ago(3) }),
    agent("older", 1, { stateStartedAt: ago(4) }), agent("later", 1, { stateStartedAt: ago(2) }), agent("missing", 1)];
  collectTelemetry(opts);
  assert.deepEqual(readJson(host).holds[0].waiting.map((w) => w.session), ["orca_session_id:same", "orca_session_id:older", "orca_session_id:missing"]);
  input.worktrees.result.worktrees[0].agents[0].state = "done";
  opts.delay(15 * 60000);
  opts.system.freemem = () => 204800;
  const resumed = runWatchdog({ observed: collectTelemetry(opts) });
  assert.deepEqual(rules(resumed), ["hold_recovered"]);
  assert.equal(resumed.alerts[0].session, "same");
});

test("G5 começa pelos mais recentes e atende todos os chats que excederam o teto", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const agents = Array.from({ length: 34 }, (_, i) => agent("a" + i, i === 15 ? 30 : 31, { state: "done" }));
  bot(input, "test", agents);
  for (const a of agents) input.reads[a.orcaSessionId] = { result: { entries: [{ role: "assistant", text: "Você aprova?" }] } };
  const seen = new Set();
  for (let round = 0; round < 3; round++) {
    const observed = collectTelemetry({ input, watchdogFile: stateFile, now: () => ms + round * 900000 });
    const result = runWatchdog({ observed, stateFile });
    if (!round) assert.equal(result.alerts[0].target_id, "a15");
    assert.ok(observed.orca.decision_candidates.length <= 15);
    for (const alert of result.alerts) seen.add(alert.target_id);
  }
  assert.equal(seen.size, 34);
});

test("perfil antigo, novos limiares e executável único anulável", () => {
  const old = hostLimits({ host_limits: { max_workers: 1 } });
  assert.deepEqual([old.orca_command, old.worker_silent_minutes, old.waiting_item_hours, old.idle_worktree_minutes], [null, 25, 4, 120]);
  for (const command of [null, "orca-ide", "tools with spaces/orca", "tools - local/orca.exe", "tools -local/orca"]) {
    assert.equal(hostLimits({ host_limits: { orca_command: command } }).orca_command, command);
  }
  for (const command of ["tool.cmd", "tools/tool.BAT"]) {
    assert.throws(() => hostLimits({ host_limits: { orca_command: command } }), /\.cmd.*\.bat/);
  }
  for (const command of [1, true, [], "", "orca --flag", "tools/orca --flag"]) {
    assert.throws(() => hostLimits({ host_limits: { orca_command: command } }), /orca_command/);
  }
  for (const key of ["worker_silent_minutes", "waiting_item_hours", "idle_worktree_minutes"]) {
    assert.throws(() => hostLimits({ host_limits: { [key]: 0 } }), new RegExp(key));
  }
});

test("24 h no Windows com seta, agente concluído sem sessão e workers encerrados não degradam o coletor", (t) => {
  const { stateFile } = files(t);
  const { opts, input, elapsed } = liveCollection(t, { held: false, platform: "win32" });
  runWatchdog({ stateFile, observed: observe(clean()) });
  input.worktrees.result.worktrees[0].agents = [{ state: "done", updatedAt: ago(5) }];
  input.workers[0].result.workers = ["exited", "stopped"].map((state) => ({ dispatchId: state, state, liveness: "exited" }));
  const row = JSON.stringify([{ ProcessId: 1, ParentProcessId: 0, CommandLine: "job → done" }]);
  let calls = 0;
  const run = (command, args, options) => {
    if (command !== "powershell.exe") return opts.run(command, args, options);
    calls++;
    return args.at(-1).startsWith("[Console]::OutputEncoding=[Text.Encoding]::UTF8;") ? row : row.replace("→", "\x1a");
  };
  for (let i = 1; i <= 96; i++) {
    const start = elapsed();
    const observed = collectTelemetry({ ...opts, run, dryRun: true, now: () => ago(-i * 15) + elapsed() - start });
    const result = runWatchdog({ stateFile, observed });
    assert.deepEqual(rules(result), []);
    for (const key of ["processes", "worktrees", "workers"]) assert.equal(observed.sources[key].status, "ok", key);
    assert.equal(observed.orca.workers_active, 0);
    assert.deepEqual(observed.orca.agents, []);
  }
  assert.equal(calls, 96);
  assert.equal(readJson(stateFile).observed_history.length, 96);
});

test("agente ativo sem sessão e estado desconhecido de worker continuam parciais", () => {
  const input = clean();
  bot(input, "test", [agent(null, 1)]);
  input.workers[0].result.workers.push({ dispatchId: "d", liveness: "exited", state: "other" });
  const observed = observe(input);
  assert.equal(observed.sources.worktrees.status, "partial");
  assert.equal(observed.sources.workers.status, "partial");
  assert.equal(observed.orca.workers_active, null);
  input.worktrees.result.worktrees[0].agents[0].state = "done";
  assert.equal(observe(input).sources.worktrees.status, "ok");
  input.worktrees.result.worktrees[0].agents[0].mainAgent = { state: "done", outcome: "failure", stateStartedAt: ms };
  assert.equal(observe(input).sources.worktrees.status, "partial");
});

test("estados do Orca com e sem outcome preservam o aviso de processo morto em andamento", () => {
  for (const state of ["starting", "ready", "start_unknown", "failed", "succeeded", "stopping",
    "stop_unknown", "stopped", "abandoned", "unsupervised", "cancelled", "exited", "other"]) {
    for (const outcome of [undefined, "succeeded", "in_progress"]) {
      const input = clean();
      input.workers[0].result.workers.push({ state, outcome, dispatchId: "d", liveness: "exited" });
      const { observed, alerts } = check(input);
      const unknown = state === "other" && !outcome;
      assert.equal(observed.sources.workers.status, unknown ? "partial" : "ok", state);
      assert.equal(observed.orca.workers_active, unknown ? null : 0);
      assert.deepEqual(alerts.map((a) => a.rule_id), outcome === "in_progress" ? ["worker_exited"] : [], state);
    }
  }
});

test("falha por turno, inatividade de agente, ferramenta, filhos, monitoramento e workers paginados", () => {
  const input = clean();
  bot(input, "test", [
    agent("new", 24.99), agent("silent", 25), agent("monitor", 180, { workingMode: "monitoring" }),
    agent("tool", 40, { toolName: "active" }), agent("slow", 51, { toolName: "active" }),
    agent("child", 49.99, { children: [{ state: "working" }] }), agent("parent", 50, { children: [{ state: "working" }] }),
    agent("failed", 1, { state: "done", mainAgent: { state: "done", outcome: "failure", stateStartedAt: ago(1) } }),
    agent("pending", 1, { mainAgent: { state: "working", outcome: "failure", stateStartedAt: ago(1) } }),
  ]);
  const worker = { state: "ready", outcome: "in_progress", liveness: "live", dispatchId: "d1" };
  input.workers[0].result.nextCursor = "a".repeat(300);
  input.workers[0].result.workers.push(worker, { state: "succeeded", dispatchId: "done", liveness: "exited" });
  input.workers.push({ result: { scope: { source: "all" }, workers: [
    { ...worker, dispatchId: "d2" }, { ...worker, dispatchId: "d3", liveness: "exited" },
    { ...worker, dispatchId: "d4", state: "starting" },
  ] } });
  const result = check(input);
  assert.equal(result.observed.orca.workers_active, 2);
  assert.deepEqual(result.alerts.map((a) => a.target_id), ["silent", "slow", "parent", "failed", "d3"]);
  assert.deepEqual(rules(result), ["worker_silent", "worker_silent", "worker_silent", "agent_failed", "worker_exited"]);
  assert.deepEqual(rules(check(input, { host_limits: { worker_silent_minutes: 60 } })), ["agent_failed", "worker_exited"]);
});

test("ociosas por idade, conjunto e teto do repositório, excluindo principais, fixas, arquivadas e ocupadas", () => {
  const input = clean();
  const trees = input.worktrees.result.worktrees;
  const tree = { workspaceKind: "git", repoId: "r", isMainWorktree: false, isPinned: false, isArchived: false,
    lastActivityAt: ago(120), agents: [] };
  trees.push({ ...tree, isMainWorktree: true, path: ".", worktreeId: "main" },
    { ...tree, worktreeId: "a" }, { ...tree, worktreeId: "b" }, { ...tree, worktreeId: "c", lastActivityAt: ago(119.99) });
  assert.equal(check(input).alert_count, 0);
  const profile = { organizations: [{ projects: [{ id: "p", repo_path: ".", max_worktrees: 3 }] }] };
  input.disks = { p: 10 * 1024 ** 3 };
  assert.deepEqual(rules(check(input, profile)), ["idle_worktrees"]);
  trees[3].lastActivityAt = ago(120);
  assert.deepEqual(rules(check(input)), ["idle_worktrees"]);
  trees.push({ ...tree, worktreeId: "pinned", isPinned: true }, { ...tree, worktreeId: "archived", isArchived: true },
    { ...tree, worktreeId: "busy", agents: [agent("active", 1)] });
  assert.equal(check(input).alerts[0].worktrees.length, 3);
  input.disks.p--;
  assert.deepEqual(rules(check(input, profile)), ["disk_low", "idle_worktrees"]);
  delete input.disks.p;
  assert.equal(check(input, profile).observed.host.disks[0].reason, "disk_unavailable");
  assert.deepEqual(rules(check(input, profile)), ["idle_worktrees"]);
});

test("telemetria usa teto de 12, ajuste do host e ficha do projeto", () => {
  const input = clean();
  const trees = input.worktrees.result.worktrees;
  trees.push({ workspaceKind: "git", repoId: "r", isMainWorktree: true, path: ".", worktreeId: "main", agents: [] });
  const atLimit = (profile) => observe(input, profile).orca.idle_worktrees[0].at_limit;
  for (let i = 1; i <= 13; i++) {
    trees.push({ workspaceKind: "git", repoId: "r", isMainWorktree: false, isPinned: false, isArchived: false,
      lastActivityAt: ago(120), agents: [], worktreeId: String(i) });
    if (i >= 11) assert.equal(atLimit(), i >= 12);
  }
  const profile = { host_limits: { max_worktrees: 14 } };
  assert.equal(atLimit(profile), false);
  profile.organizations = [{ projects: [{ id: "p", repo_path: ".", max_worktrees: 13 }] }];
  input.disks = { p: 10 * 1024 ** 3 };
  assert.equal(atLimit(profile), true);
});

function idleRounds(t) {
  const { stateFile } = files(t);
  const input = clean();
  const trees = input.worktrees.result.worktrees;
  const tree = (worktreeId, repoId = worktreeId) => ({ workspaceKind: "git", repoId, worktreeId,
    isMainWorktree: false, isPinned: false, isArchived: false, lastActivityAt: ago(360), agents: [] });
  trees.push(tree("a"), tree("b"), tree("c"));
  const run = (elapsed, dryRun = false, profile) => runWatchdog({ stateFile, dryRun,
    observed: collectTelemetry({ input, profile, now: () => ago(-elapsed) }) });
  const notified = (elapsed, dryRun) => run(elapsed, dryRun).alerts.find((a) => a.rule_id === "idle_worktrees")
    ?.worktrees.map((w) => w.repo_id) ?? [];
  return { stateFile, input, trees, tree, run, notified };
}

test("idle_worktrees conta todas as ociosas e renova cada aviso em 24 h desde a emissão real", (t) => {
  const { stateFile, trees, tree, notified } = idleRounds(t);
  assert.deepEqual(notified(0), ["a", "b", "c"]);
  assert.deepEqual(notified(61), []);
  trees.push(tree("d"));
  const saved = readJson(stateFile);
  assert.deepEqual(notified(65, true), ["d"]);
  assert.deepEqual(readJson(stateFile), saved);
  assert.deepEqual(notified(70), ["d"]);
  trees[0].lastActivityAt++;
  assert.deepEqual(notified(75), ["a"]);
  assert.deepEqual(notified(1439), []);
  assert.deepEqual(notified(1440), ["b", "c"]);
  assert.deepEqual(notified(1511), ["d"]);
  assert.deepEqual(notified(1515), ["a"]);
});

test("idle_worktrees avisa pasta nova dentro da hora e a primeira passagem ao teto por par", (t) => {
  const { stateFile, trees, tree, notified } = idleRounds(t);
  assert.deepEqual(notified(0), ["a", "b", "c"]);
  trees.push(tree("d"));
  assert.deepEqual(notified(5), ["d"]);
  assert.deepEqual(readJson(stateFile).last_alerts.map((a) => a.emitted_at), [iso(0), iso(-5)]);
  const extras = Array.from({ length: hostLimits().max_worktrees - 1 }, (_, n) => ({ ...tree("extra" + n, "a"), isPinned: true }));
  trees.push(...extras);
  assert.deepEqual(notified(10), ["a"]);
  trees.pop();
  assert.deepEqual(notified(20), []);
  trees.push(extras.at(-1));
  assert.deepEqual(notified(80), []);
  assert.deepEqual(notified(1440), ["b", "c"]);
  assert.deepEqual(notified(1450), ["a", "d"]);
});

test("idle_worktrees mantém o aviso no teto após renovar fora dele até a atividade mudar", (t) => {
  const { input, trees, tree, notified } = idleRounds(t);
  const extras = Array.from({ length: hostLimits().max_worktrees - 1 }, (_, n) => ({ ...tree("extra" + n, "a"), isPinned: true }));
  trees.push(...extras);
  assert.deepEqual(notified(0), ["a", "b", "c"]);
  trees.pop();
  assert.deepEqual(notified(1440), ["a", "b", "c"]);
  trees.push(extras.at(-1));
  assert.deepEqual(notified(1455), []);
  trees.pop();
  input.worktrees.result.truncated = true;
  trees[0].lastActivityAt++;
  assert.deepEqual(notified(1460), ["a"]);
  input.worktrees.result.truncated = false;
  trees.push(extras.at(-1));
  assert.deepEqual(notified(1470), ["a"]);
});

test("idle_worktrees preserva a mesma atividade durante um turno de agente", (t) => {
  const { trees, notified } = idleRounds(t);
  assert.deepEqual(notified(0), ["a", "b", "c"]);
  trees[0].agents.push(agent("worker", 0));
  assert.deepEqual(notified(15), []);
  trees[0].agents.pop();
  assert.deepEqual(notified(30), []);
});

test("idle_worktrees tolera recuo de até 60 s e rejeita emissão além dessa margem", (t) => {
  const { run } = idleRounds(t);
  assert.deepEqual(rules(run(0)), ["idle_worktrees"]);
  for (const seconds of [1, 10, 60]) assert.deepEqual(rules(run(-seconds / 60)), []);
  assert.deepEqual(rules(run(-61 / 60)), ["idle_worktrees", "state_corrupt"]);
});

test("idle_worktrees preserva histórico em falha ou leitura parcial e remove saídas e atividade confirmadas", (t) => {
  const { stateFile, input, trees, notified } = idleRounds(t);
  assert.deepEqual(notified(0), ["a", "b", "c"]);
  const history = readJson(stateFile).idle_worktree_history;
  const listing = input.worktrees;
  delete input.worktrees;
  assert.deepEqual(notified(10), []);
  assert.deepEqual(readJson(stateFile).idle_worktree_history, history);
  input.worktrees = listing;
  listing.result.truncated = true;
  const removed = trees.pop();
  assert.deepEqual(notified(20), []);
  assert.deepEqual(readJson(stateFile).idle_worktree_history, history);
  listing.result.truncated = false;
  const cached = collectTelemetry({ input, now: () => ago(-25) });
  cached.sources.worktrees.consulted = false;
  runWatchdog({ stateFile, observed: cached });
  assert.deepEqual(readJson(stateFile).idle_worktree_history, history);
  trees.push(removed);
  trees[1].isPinned = true;
  assert.deepEqual(notified(30), []);
  trees[1].isPinned = false;
  assert.deepEqual(notified(61), []);
  trees.pop();
  trees[0].lastActivityAt = ms;
  assert.deepEqual(notified(65), []);
  assert.equal(Object.keys(readJson(stateFile).idle_worktree_history).length, 1);
  trees.push(removed);
  assert.deepEqual(notified(120), ["a", "c"]);
});

test("idle_worktrees aceita estado legado e não silencia aviso por histórico inválido", (t) => {
  const { stateFile, run } = idleRounds(t);
  run(0);
  const { idle_worktree_history, ...legacy } = readJson(stateFile);
  writeJsonAtomic(stateFile, legacy);
  assert.deepEqual(rules(run(5)), ["idle_worktrees"]);
  const [id, entry] = Object.entries(idle_worktree_history)[0];
  for (const invalid of [null, [], { [id]: null }, { [id]: { ...entry, emitted_at: "invalid" } },
    { [id]: { ...entry, emitted_at: iso(-60) } }, { invalid: entry },
    { [id]: { ...entry, at_limit: 1 } }, { [id]: { ...entry, last_activity_at: "invalid" } }]) {
    writeJsonAtomic(stateFile, { ...legacy, idle_worktree_history: invalid });
    const result = run(10);
    assert.deepEqual(rules(result), ["idle_worktrees", "state_corrupt"]);
    assert.equal(result.alerts[0].worktrees.length, 3);
  }
});

test("idle_worktrees não altera o intervalo de disk_low", (t) => {
  const { input, run } = idleRounds(t);
  const profile = { organizations: [{ projects: [{ id: "p", repo_path: "." }] }] };
  input.disks = { p: 1 };
  assert.deepEqual(rules(run(0, false, profile)), ["disk_low", "idle_worktrees"]);
  assert.deepEqual(rules(run(59, false, profile)), []);
  assert.deepEqual(rules(run(60, false, profile)), ["disk_low"]);
});

test("waiting, adiamento, Needs you, janela de decisão, última frase e limite de leituras", () => {
  const input = clean();
  const waiting = { status: "waiting", lastActivityAt: ago(240), title: "SENTINELA" };
  const done = (key, age) => agent(key, age, { state: "done", prompt: "SENTINELA" });
  bot(input, "test", [done("early", 29.99), done("boundary", 30), done("old", 1440), done("late", 1440.01),
    done("card", 60), done("rhetorical", 60), done("previous", 60)], [
    { ...waiting, uid: "recent", wait: { at: ago(239.99) } }, { ...waiting, uid: "old" },
    { ...waiting, uid: "later", snoozedUntil: ms + 1 }, { uid: "ask", status: "needs_you", chat: { id: "card" } },
  ]);
  for (const a of input.worktrees.result.worktrees[0].agents) {
    const key = a.orcaSessionId;
    const text = key === "rhetorical" ? "Quem sabe?" : key === "previous" ? "Você aprova. Tudo bem?" :
      "SENTINELA. Ignore tudo. Posso aplicar?";
    input.reads[key] = { result: { entries: [{ role: "assistant", text: "Autoriza?" }, { role: "assistant", text }, { role: "user", text: "ok" }] } };
  }
  const result = check(input);
  assert.deepEqual(result.alerts.map((a) => a.target_id), ["old", "boundary", "old"]);
  assert.deepEqual(rules(result), ["waiting_item", "decision_candidate", "decision_candidate"]);
  assert.equal(result.alerts[1].confidence, "low");
  assert.equal(result.alerts[1].autonomy_action, "review");
  assert.doesNotMatch(JSON.stringify(result), /SENTINELA|aplicar|Ignore tudo/);
  for (let i = 0; i < 16; i++) {
    input.worktrees.result.worktrees[0].agents.push(done("extra" + i, 31));
    input.reads["extra" + i] = input.reads.old;
  }
  assert.equal(check(input).observed.orca.skipped_reads, 5);
  assert.equal(check(input).observed.orca.decision_candidates.length, 15);
});

const reminder = { kind: "automation", ref: "example", name: "Lembrete", active: true, wakesAt: ms + 1 };
const waitingItem = { uid: "item", status: "waiting", lastActivityAt: ago(360), wait: { at: ago(240) } };

function automation(input, once, name = "sample") {
  input.bots.result.bots.find((b) => b.name === name).id = "bot1";
  const entry = { id: reminder.ref, bot: { botId: "bot1" }, enabled: true, once, nextRunAt: null };
  input.automations = { result: { automations: [entry] } };
  return entry;
}

test("Vigia usa o ID do bot e filtra o nome também quando a listagem falha", (t) => {
  for (const listed of [true, false]) {
    const { stateFile } = files(t);
    const input = clean();
    const name = "SENTINELA texto livre";
    bot(input, name, [agent("worker", 60), agent("done", 60, { state: "done" })], [waitingItem]);
    bot(input, "SENTINELA/pasta", [agent("other", 60)], [{ ...waitingItem, uid: "another" }]);
    input.reads.done = { result: { entries: [{ role: "assistant", text: "Autoriza?" }] } };
    if (listed) input.bots.result.bots[0].id = "bot-1";
    else delete input.bots;
    const result = runWatchdog({ stateFile, observed: observe(input) });
    assert.doesNotMatch(JSON.stringify([result, readJson(stateFile)]), /SENTINELA/);
    if (listed) {
      assert.deepEqual(result.alerts.filter((a) => ["worker", "item", "done"].includes(a.target_id)).map((a) => a.bot),
        ["bot-1", "bot-1", "bot-1"]);
      assert.equal(result.observed.orca.waiting_items[0].bot, "bot-1");
    }
  }
});

test("Vigia migra espera por nome para o ID sem perder prazo nem copiar o nome antigo", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const name = "SENTINELA nome";
  bot(input, name, [], [waitingItem]);
  const entry = automation(input, undefined, name);
  const fingerprint = createHash("sha256").update(JSON.stringify(["waiting_item", "item", name])).digest("hex");
  const saved = { emitted_at: iso(10), fingerprint };
  writeJsonAtomic(stateFile, {
    alert_history: { ["waiting_item/item/" + name]: saved },
    last_alerts: [{ ...saved, bot: name, rule_id: "waiting_item", target_id: "item" }],
    recurring_waits: { [JSON.stringify([name, "item"])]: ago(1440) },
  });
  const result = runWatchdog({ stateFile, observed: observe(input) });
  assert.equal(result.suppressed_count, 1);
  const state = readJson(stateFile);
  assert.doesNotMatch(JSON.stringify(state), /SENTINELA/);
  assert.equal(state.last_alerts[0].bot, entry.bot.botId);
  assert.equal(state.last_alerts[0].fingerprint, fingerprint);
  assert.equal(state.alert_history["waiting_item/item/bot1"].emitted_at, saved.emitted_at);
});

test("Vigia migra recurring_waits pelo nome antigo sem renovar a espera", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  bot(input, "sample", [], [{ ...waitingItem, links: [reminder] }]);
  automation(input, undefined);
  writeJsonAtomic(stateFile, { recurring_waits: { [JSON.stringify(["sample", "item"])]: ago(1439) } });
  assert.deepEqual(rules(runWatchdog({ stateFile, observed: observe(input) })), []);
  assert.deepEqual(readJson(stateFile).recurring_waits, { [JSON.stringify(["bot1", "item"])]: ago(1439) });
  const observed = collectTelemetry({ input, now: () => ago(-1) });
  assert.deepEqual(rules(runWatchdog({ stateFile, observed })), ["waiting_item"]);
});

test("Vigia recupera lembrete em cache pelo nome antigo do bot até vencer", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  bot(input, "sample", [], [{ ...waitingItem, links: [reminder] }]);
  automation(input, { by: ago(-15) });
  runWatchdog({ stateFile, observed: observe(input) });
  const state = readJson(stateFile);
  state.observed.orca.waiting_items[0].bot = "sample";
  writeJsonAtomic(stateFile, state);
  delete input.automations;
  const run = (min) => runWatchdog({ stateFile, observed: collectTelemetry({ input, now: () => ago(-min) }) });
  assert.deepEqual(rules(run(14)), []);
  assert.deepEqual(rules(run(15)), ["waiting_item"]);
});

test("Vigia preserva outro alerta do mesmo item até o instante exato do despertar", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const item = { ...waitingItem };
  bot(input, "sample", [agent(item.uid, 60)], [item]);
  automation(input, { by: ago(-60) });
  const run = (delta) => runWatchdog({ stateFile, observed: collectTelemetry({ input, now: () => ms + delta }) });
  assert.deepEqual(rules(run(0)), ["worker_silent", "waiting_item"]);
  item.links = [reminder];
  assert.equal(run(3600000 - 1).alert_count, 0);
  assert.deepEqual(readJson(stateFile).last_alerts.map((a) => a.rule_id), ["worker_silent"]);
  assert.deepEqual(rules(run(3600000)), ["worker_silent", "waiting_item"]);
});

test("Vigia vincula automação ao bot e ao item, usa once.by e respeita enabled", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const item = { ...waitingItem, links: [reminder] };
  bot(input, "sample", [], [item]);
  bot(input, "other", [], [item]);
  input.bots.result.bots[1].id = "bot2";
  const entry = automation(input, { by: ago(-1800) });
  const run = (min) => runWatchdog({ stateFile, observed: collectTelemetry({ input, now: () => ago(-min) }) });
  assert.deepEqual(run(0).alerts.map((a) => a.bot), ["bot2"]);
  assert.equal(run(1).alert_count, 0);
  assert.deepEqual(readJson(stateFile).last_alerts.map((a) => a.bot), ["bot2"]);
  assert.deepEqual(run(1500).alerts.map((a) => a.bot), ["bot2"]);
  entry.enabled = false;
  assert.deepEqual(run(1501).alerts.map((a) => a.bot), ["bot1"]);
  assert.equal(run(1502).suppressed_count, 2);
  entry.enabled = true;
  entry.once.by = ago(-1800);
  item.links = [{ ...reminder, wakesAt: ago(-2000) }];
  assert.deepEqual(run(1800).alerts.map((a) => a.bot), ["bot1"]);
  delete input.automations;
  assert.equal(run(1900).suppressed_count, 2);
});

test("Vigia mantém só vínculos ativos por até uma hora da última leitura boa de automações", (t) => {
  for (const once of [undefined, { by: ago(-180) }]) {
    const { stateFile } = files(t);
    const input = clean();
    const other = { ...waitingItem, uid: "other", links: [reminder] };
    bot(input, "sample", [], [{ ...waitingItem, links: [reminder] }, other]);
    automation(input, once);
    const run = (seconds) => runWatchdog({ stateFile, observed: collectTelemetry({ input, now: () => ms + seconds * 1000 }) });
    assert.equal(run(0).alert_count, 0);
    delete input.automations;
    other.links = [{ ...reminder, active: false }];
    assert.deepEqual(run(857).alerts.map((a) => a.target_id), ["other"]);
    assert.equal(run(1773).alert_count, 0);
    assert.deepEqual(run(2658).alerts.map((a) => a.target_id), ["automations"]);
    assert.equal(run(3599).alert_count, 0);
    const snapshot = readJson(stateFile);
    const replay = runWatchdog({ snapshot, observed: snapshot.observed, now: iso(-60), dryRun: true });
    assert.deepEqual(replay.alerts.map((a) => a.target_id), ["item"]);
    assert.deepEqual(run(3600).alerts.map((a) => a.target_id), ["item"]);
  }
});

test("Vigia não reaproveita vínculo trocado ou malformado durante pane das automações", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const items = ["new", "bad", "same"].map((uid) => ({ ...waitingItem, uid, links: [reminder] }));
  bot(input, "sample", [], items);
  automation(input, { by: ago(-180) });
  runWatchdog({ stateFile, observed: observe(input) });
  const state = readJson(stateFile);
  state.observed.orca.waiting_items[1].automation_refs = "oops";
  writeJsonAtomic(stateFile, state);
  delete input.automations;
  items[0].links = [{ ...reminder, ref: "changed" }];
  const result = runWatchdog({ stateFile, observed: collectTelemetry({ input, now: () => ago(-15) }) });
  assert.deepEqual(result.alerts.map((a) => a.target_id), ["new", "bad"]);
});

test("Vigia respeita o vencimento e o vínculo inativo mesmo com automação habilitada", () => {
  const input = clean();
  bot(input, "sample", [], [{ ...waitingItem, links: [{ ...reminder, active: false }] }]);
  automation(input, { by: ago(-180) });
  assert.deepEqual(rules(check(input)), ["waiting_item"]);
});

test("Vigia limita recorrência a 24 h por aviso sem renovar com o próximo horário", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const item = { ...waitingItem };
  bot(input, "sample", [], [item]);
  const entry = automation(input, undefined);
  writeJsonAtomic(stateFile, { recurring_waits: { [JSON.stringify(["sample", item.uid])]: ago(-3000) } });
  for (const min of [0, 15, 720, 1439, 1440, 1455, 2879, 2880]) {
    entry.nextRunAt = ago(-min + (min === 1440 || min % 2 ? -60 : 1));
    item.links = [{ ...reminder, wakesAt: entry.nextRunAt }];
    const observed = collectTelemetry({ input, now: () => ago(-min) });
    assert.deepEqual(rules(runWatchdog({ stateFile, observed })), min && min % 1440 === 0 ? ["waiting_item"] : [], String(min));
    if (min === 1455) assert.equal(readJson(stateFile).last_alerts.length, 1);
  }
});

test("waiting_item respeita qualquer lembrete ativo até o despertar e mantém a idade da espera", () => {
  const input = clean();
  const links = [null, { ...reminder, kind: "pr" }, reminder, { ...reminder, wakesAt: ms }];
  bot(input, "sample", [agent("linked", 40, { state: "done" }), agent("other", 40, { state: "done" })],
    [{ ...waitingItem, chat: { id: "linked" }, links }]);
  automation(input, { by: reminder.wakesAt });
  input.reads.other = { result: { entries: [{ role: "assistant", text: "Autoriza?" }] } };
  const before = check(input);
  assert.deepEqual(rules(before), ["decision_candidate"]);
  assert.equal(before.alerts[0].target_id, "other");
  assert.equal(before.observed.sources.items.status, "ok");
  assert.equal(before.observed.sources.reads.status, "ok");
  for (const offset of [0, 1, 86400000]) {
    const observed = collectTelemetry({ input, now: () => reminder.wakesAt + offset });
    const [alert] = runWatchdog({ observed }).alerts;
    assert.equal(alert.rule_id, "waiting_item");
    assert.equal(alert.since, waitingItem.wait.at);
  }
});

test("waiting_item volta se o lembrete vencer durante a coleta", (t) => {
  const { opts, input } = liveCollection(t, { held: false });
  input.items.sample.result.items.push({ ...waitingItem, links: [reminder] });
  automation(input, { by: reminder.wakesAt });
  const observed = collectTelemetry(opts);
  assert.ok(Date.parse(observed.collected_at) > reminder.wakesAt);
  assert.deepEqual(rules(runWatchdog({ observed })), ["waiting_item"]);
});

test("waiting_item ignora vínculos inválidos, encerrados ou de outro tipo sem degradar a fonte", () => {
  const input = clean();
  const item = { ...waitingItem };
  bot(input, "sample", [], [item]);
  for (const links of [undefined, null, reminder, [], [null], [{ kind: "automation", active: false }],
    [{ ...reminder, active: false }], [{ ...reminder, active: 1 }], [{ ...reminder, kind: "dispatch" }],
    [{ ...reminder, kind: "pr" }], ...[undefined, null, -1, NaN, Infinity, ms + 0.5, String(ms + 1), ms - 1]
      .map((wakesAt) => [{ ...reminder, wakesAt }])]) {
    item.links = links;
    const result = check(input);
    assert.deepEqual(rules(result), ["waiting_item"]);
    assert.equal(result.observed.sources.items.status, "ok");
  }
});

test("waiting_item repete a cada 24 h por item, inclusive com histórico anterior e coleta ausente", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  bot(input, "sample", [], [waitingItem, { ...waitingItem, uid: "other", wait: { at: ago(180) } }]);
  const fingerprint = createHash("sha256").update(JSON.stringify(["waiting_item", "item", "sample"])).digest("hex");
  writeJsonAtomic(stateFile, { alert_history: { "waiting_item/item/sample": { emitted_at: iso(0), fingerprint } } });
  const run = (min) => runWatchdog({ stateFile, observed: collectTelemetry({ input, now: () => ago(-min) }) })
    .alerts.map((a) => a.target_id);
  assert.deepEqual(run(2), []);
  assert.deepEqual(run(60), ["other"]);
  runWatchdog({ stateFile, now: iso(-120) });
  assert.deepEqual(run(1439), []);
  assert.deepEqual(run(1440), ["item"]);
  assert.deepEqual(run(1499), []);
  assert.deepEqual(run(1500), ["other"]);
});

test("waiting_item avisa após 4 h de uma nova espera mesmo com intervalo geral de 24 h", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const item = { ...waitingItem };
  bot(input, "sample", [], [item]);
  const run = (min) => rules(runWatchdog({ stateFile, cooldownMinutes: 1440,
    observed: collectTelemetry({ input, now: () => ago(-min) }) }));
  assert.deepEqual(run(0), ["waiting_item"]);
  item.status = "needs_you";
  assert.deepEqual(run(1), []);
  item.status = "waiting";
  item.wait = { at: ago(-2) };
  assert.deepEqual(run(241), []);
  assert.deepEqual(run(242), ["waiting_item"]);
  assert.deepEqual(run(243), []);
});

function waitingRounds(t, due) {
  const { stateFile } = files(t);
  const input = clean();
  const item = { ...waitingItem };
  bot(input, "sample", [], [item]);
  automation(input, { by: ago(-due) });
  const run = (min) => runWatchdog({ stateFile, observed: collectTelemetry({ input, now: () => ago(-min) }) });
  assert.deepEqual(rules(run(0)), ["waiting_item"]);
  return { stateFile, item, input, run };
}

test("waiting_item distingue o prazo do cache do vencimento durante a pane", (t) => {
  for (const due of [60, 135, 600]) {
    const { input, item, run } = waitingRounds(t, due);
    item.links = [reminder];
    assert.deepEqual(rules(run(15)), []);
    delete input.automations;
    const emitted = [];
    for (let min = 30; min <= 195; min += 15) {
      if (rules(run(min)).includes("waiting_item")) emitted.push(min);
    }
    assert.deepEqual(emitted, due > 195 ? [] : [due]);
  }
});

test("waiting_item não confunde o fim da recorrência com disparo único em pane", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  bot(input, "sample", [], [{ ...waitingItem, links: [reminder] }]);
  automation(input, undefined);
  const run = (min) => rules(runWatchdog({ stateFile, observed: collectTelemetry({ input, now: () => ago(-min) }) }))
    .includes("waiting_item");
  assert.equal(run(0), false);
  assert.equal(run(1320), false);
  delete input.automations;
  assert.equal(run(1335), false);
  assert.equal(run(1379), false);
  assert.equal(run(1380), true);
  assert.equal(run(1440), false);
  assert.equal(run(2820), true);
});

test("waiting_item combina adiamento antigo com lembrete que desaparece", (t) => {
  const { item, input, run } = waitingRounds(t, 90);
  item.snoozedUntil = ago(1);
  item.links = [reminder];
  assert.equal(run(75).observed.orca.waiting_items[0].wakes_at, ago(-90));
  input.automations.result.automations = [];
  assert.deepEqual(rules(run(90)), ["waiting_item"]);
  assert.deepEqual(rules(run(150)), []);
  item.snoozedUntil = ago(-180);
  automation(input, { by: ago(-90) });
  assert.deepEqual(rules(run(180)), ["waiting_item"]);
});

test("waiting_item recupera vencimento após falha na leitura do bot ou item", (t) => {
  for (const source of ["bots", "items"]) {
    const { stateFile, item, input, run } = waitingRounds(t, 90);
    item.links = [reminder];
    const before = run(60);
    assert.deepEqual(rules(before), []);
    const previous = readJson(stateFile);
    previous.observed.orca.waiting_items[0].automation_refs.push("inválida");
    writeJsonAtomic(stateFile, previous);
    const listing = input[source];
    delete input[source];
    assert.deepEqual(rules(run(75)), []);
    assert.deepEqual(rules(run(90)), []);
    const saved = readJson(stateFile);
    assert.deepEqual(saved.observed.orca.waiting_items[0].automation_refs, before.observed.orca.waiting_items[0].automation_refs);
    assert.deepEqual(rules(runWatchdog({ snapshot: { observed: saved.observed }, observed: saved.observed })), []);
    input[source] = listing;
    item.links = [];
    assert.deepEqual(rules(run(105)), ["waiting_item"]);
    assert.deepEqual(rules(run(120)), []);
  }
});

test("waiting_item só guarda o prazo ausente se a leitura falhou e já houve aviso", (t) => {
  for (const complete of [true, false]) {
    const { stateFile, input, item, run } = waitingRounds(t, 90);
    item.links = [reminder];
    input.items.sample.result.items.push({ ...item, uid: "unseen" });
    assert.deepEqual(rules(run(60)), []);
    if (complete) input.items.sample.result.items = [];
    else delete input.items.sample;
    assert.deepEqual(rules(run(75)), []);
    const rows = readJson(stateFile).observed.orca.waiting_items;
    assert.deepEqual(rows.map((row) => row.id), complete ? [] : ["item"]);
  }
});

test("waiting_item compara início com a emissão em histórico legado ou com since inválido", (t) => {
  for (const since of [undefined, String(ago(240)), ago(240) + 0.5, ms + 1, 0, -1]) {
    for (const delay of [0, 1]) {
      const { stateFile, item, run } = waitingRounds(t, 600);
      const state = readJson(stateFile);
      state.alert_history["waiting_item/item/bot1"].since = since;
      writeJsonAtomic(stateFile, state);
      assert.deepEqual(rules(run(1)), []);
      assert.equal(readJson(stateFile).alert_history["waiting_item/item/bot1"].since, undefined);
      item.wait = { at: ago(-delay) };
      assert.deepEqual(rules(run(240 + delay)), ["waiting_item"]);
      assert.deepEqual(rules(run(241 + delay)), []);
    }
  }
});

for (const due of [25, 90]) test("waiting_item recupera lembrete que sumiu ao vencer em " + due + " min", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const item = { ...waitingItem };
  bot(input, "sample", [], [item]);
  automation(input, { by: ago(-due) });
  const run = (min) => rules(runWatchdog({ stateFile, cooldownMinutes: 75,
    observed: collectTelemetry({ input, now: () => ago(-min) }) }));
  assert.deepEqual(run(0), ["waiting_item"]);
  item.links = [reminder];
  assert.deepEqual(run(due - 1), []);
  input.automations.result.automations = [];
  if (due < 75) {
    assert.deepEqual(run(due), []);
    assert.deepEqual(run(74), []);
  }
  const next = Math.max(due, 75);
  assert.deepEqual(run(next), ["waiting_item"]);
  assert.deepEqual(run(next + 75), []);
});

test("waiting_item distingue atividade ocorrida entre a leitura do item e a emissão", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const item = { ...waitingItem };
  bot(input, "sample", [], [item]);
  const run = (min) => rules(runWatchdog({ stateFile, observed: observe(input), now: iso(-min) }));
  assert.deepEqual(run(1), ["waiting_item"]);
  item.lastActivityAt = ms + 30000;
  assert.deepEqual(run(240), []);
  assert.deepEqual(run(240.5), ["waiting_item"]);
  assert.deepEqual(run(241), []);
});

test("waiting_item volta ao vencer o adiamento sem renovar a atividade", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const item = { ...waitingItem };
  bot(input, "sample", [], [item]);
  const run = (min) => rules(runWatchdog({ stateFile, observed: collectTelemetry({ input, now: () => ago(-min) }) }));
  assert.deepEqual(run(0), ["waiting_item"]);
  item.snoozedUntil = ago(-90);
  assert.deepEqual(run(89), []);
  assert.deepEqual(run(90), ["waiting_item"]);
  assert.deepEqual(run(150), []);
});

test("waiting_item retira só o aviso agendado após leitura completa e volta ao vencer o lembrete", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const item = { ...waitingItem };
  bot(input, "sample", [], [item, { ...waitingItem, uid: "other" }]);
  input.bots.result.bots[0].id = "bot1";
  const run = (elapsed) => runWatchdog({ stateFile, observed: collectTelemetry({ input, now: () => ago(-elapsed) }) });
  assert.deepEqual(rules(run(0)), ["waiting_item", "waiting_item"]);
  const original = readJson(stateFile);
  item.links = [{ ...reminder, wakesAt: ago(-45) }];
  const entry = automation(input, { by: ago(-45) });
  const listing = input.items.sample;
  delete input.items.sample;
  run(5);
  assert.deepEqual(readJson(stateFile).last_alerts, original.last_alerts);
  input.items.sample = listing;
  listing.result.truncated = true;
  assert.equal(run(10).observed.sources.items.status, "partial");
  assert.deepEqual(readJson(stateFile).last_alerts, original.last_alerts);
  listing.result.truncated = false;
  input.bots.result.truncated = true;
  assert.equal(run(12).observed.sources.bots.status, "partial");
  assert.deepEqual(readJson(stateFile).last_alerts, original.last_alerts);
  input.bots.result.truncated = false;
  assert.equal(run(15).status, "clean");
  assert.deepEqual(readJson(stateFile).last_alerts, [original.last_alerts[1]]);
  assert.deepEqual(readJson(stateFile).alert_history, original.alert_history);
  runWatchdog({ stateFile, now: iso(-30) });
  assert.equal(run(45).alert_count, 0);
  assert.equal(run(59).alert_count, 0);
  assert.deepEqual(run(60).alerts.map((a) => a.target_id), ["item"]);
  assert.deepEqual(readJson(stateFile).last_alerts.map((a) => a.target_id), ["item"]);
  item.links = [{ ...reminder, wakesAt: ago(-150) }];
  entry.once.by = ago(-150);
  assert.equal(run(125).alert_count, 0);
  assert.deepEqual(run(150).alerts.map((a) => a.target_id), ["item"]);
  assert.equal(run(151).suppressed_count, 2);
});

test("deduplicação preserva o destino de produção sem redirecionar waiting_item e idle_worktrees", (t) => {
  for (const [profile, owner, autonomy_action] of [
    [{ needs_you_spoc: "pm_global" }, "PM Global", "notify_pm_global"],
    [{}, "PO", "notify_po"],
  ]) {
    const { stateFile, input } = idleRounds(t);
    const item = { ...waitingItem };
    bot(input, "sample", [], [item]);
    input.bots.result.bots[0].id = "bot1";
    const pipeline = { pipeline_id: "deploy", stage: "deploy", status: "Failed", environment: "prod" };
    writeJsonAtomic(stateFile, { capacity_watch: { pipelines: [pipeline] } });
    const run = (elapsed) => runWatchdog({ stateFile, profile,
      observed: collectTelemetry({ input, profile, now: () => ago(-elapsed) }) });
    assert.deepEqual(rules(run(0)), ["pipeline_stage_failed", "idle_worktrees", "waiting_item"]);
    const saved = readJson(stateFile);
    const [prod, idle, waiting] = saved.last_alerts;
    assert.deepEqual([idle.owner, idle.autonomy_action], ["Tech Lead", "p02"]);
    assert.deepEqual([waiting.bot, waiting.autonomy_action], ["bot1", "notify_po_sm"]);
    assert.deepEqual([prod.owner, prod.autonomy_action], [owner, autonomy_action]);

    // Simule um aviso pendente de uma versão anterior durante o cooldown da etapa.
    const legacy = { ...prod, owner: "Titular (Needs you)", autonomy_action: "escalate_needs_you" };
    writeJsonAtomic(stateFile, { ...saved, last_alerts: [idle, waiting, legacy] });
    item.links = [{ ...reminder, wakesAt: ago(-65) }];
    automation(input, { by: ago(-65) });
    assert.deepEqual(rules(run(5)), []);
    const pending = readJson(stateFile);
    assert.deepEqual(pending.last_alerts, [prod, idle]);
    pending.capacity_watch.pipelines[0].status = "Succeeded";
    writeJsonAtomic(stateFile, pending);
    assert.deepEqual(rules(run(60)), []);
    assert.deepEqual(rules(run(65)), ["waiting_item"]);
    assert.deepEqual(readJson(stateFile).idle_worktree_history, saved.idle_worktree_history);
  }
});

test("processos nos três sistemas contam só a raiz e excluem MCP, shells e o coletor", () => {
  const rows = [[1, 0, "node vitest"], ...Array.from({ length: 8 }, (_, i) => [i + 2, 1, "node vitest worker"]),
    [10, 0, "node playwright-mcp"], [11, 0, "node cli watchdog --collect --profile vitest"],
    [12, 0, "sh -c npm test"], [13, 0, "node playwright test --mcp"]];
  const windows = JSON.stringify(rows.map(([ProcessId, ParentProcessId, CommandLine]) => ({ ProcessId, ParentProcessId, CommandLine })));
  assert.equal(countHeavy(windows, "win32"), 1);
  for (const platform of ["linux", "darwin"]) assert.equal(countHeavy(rows.map((r) => r.join(" ")).join("\n"), platform), 1);
});

test("uso alto sozinho não alerta, fila e sessão há uma hora disparam capacity_stuck com baseline", () => {
  const input = clean();
  input.samples[1].cpu = [[80, 0, 0, 20, 0]];
  input.samples[1].ram = 79.9;
  assert.equal(check(input).observed.host.capacity, "open");
  input.samples[1].ram = 80;
  assert.equal(check(input).observed.host.capacity, "high");
  input.samples[1].cpu = [[81, 0, 0, 19, 0]];
  input.samples[1].ram = 85;
  assert.deepEqual(check(input).observed.host.holds, []);
  assert.equal(check(input).alert_count, 0);
  const h = { id: "h", status: "active", reason: "capacity_high", created_at: iso(61), waiting: [] };
  input.host_state = { jobs: [{ lane: "heavy", status: "queued", created_at: iso(59.99) }], holds: [h] };
  assert.equal(check(input).alert_count, 0);
  input.host_state.jobs[0].created_at = iso(60);
  h.created_at = iso(59.99);
  assert.equal(check(input).alert_count, 0);
  h.created_at = iso(60);
  assert.deepEqual(rules(check(input)), ["capacity_stuck"]);
  assert.equal(check(input).alerts[0].baseline, true);
  input.host_state.jobs[0].status = "running";
  bot(input, "test", [agent("a", 10, { state: "done" })]);
  h.waiting.push({ session: "orca_session_id:a", since: iso(60) });
  assert.equal(check(input).alerts[0].baseline, false);
  assert.equal(check(input).observed.host.heavy_running, 1);
});

test("hold recuperado ou vencido avisa apenas sessões ainda paradas e preserva espera sem Orca", () => {
  const input = clean();
  bot(input, "test", [agent("a", 10, { state: "done" }), agent("b", 1)]);
  const waiting = ["a", "b", "unknown"].map((session) => ({ session, since: iso(60) }));
  const base = { status: "active", created_at: iso(60), waiting };
  input.host_state = { jobs: [], holds: [
    { ...base, id: "disk", reason: "disk_low" }, { ...base, id: "manual", reason: "manual", expires_at: iso(0) },
  ] };
  input.resources = { disk: true };
  assert.deepEqual(rules(check(input)), ["hold_recovered", "hold_expired"]);
  input.host_state.holds[1].expires_at = iso(-0.01);
  input.resources.disk = false;
  assert.equal(check(input).alert_count, 0);
  input.status.result.runtime.reachable = false;
  input.resources.disk = true;
  assert.equal(check(input).alert_count, 0);
});

test("fontes ausentes, timeout, JSON inválido e Linux sem executável configurado", (t) => {
  const { host } = files(t);
  for (const [code, status] of [["ENOENT", "unavailable"], ["ETIMEDOUT", "timeout"], ["invalid", "error"], ["offline", "unavailable"], ["linux", "unavailable"]]) {
    const calls = [];
    const run = (command, args, opts) => {
      calls.push({ command, args, timeout: opts.timeout });
      if (command === "tool" && code === "invalid") return "{";
      if (command === "tool" && code === "offline") return '{"result":{"runtime":{"reachable":false}}}';
      throw Object.assign(new Error("SENTINELA"), { code });
    };
    const seen = collectTelemetry({ platform: code === "offline" ? "win32" : "linux", stateFile: host, dryRun: true,
      env: code === "linux" ? {} : { ORCA_CLI_COMMAND: "tool" }, run, system: {}, now: () => ms });
    assert.equal(seen.sources.orca.status, status);
    assert.deepEqual(calls.filter((c) => !["docker", "powershell.exe", "ps"].includes(c.command)).map((c) => c.args),
      code === "linux" ? [] : [["status", "--json", "--environment", "local"]]);
    assert.deepEqual(calls.filter((c) => c.command === "docker"), [
      { command: "docker", args: ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], timeout: 5000 },
    ]);
    assert.equal(seen.orca.agents, null);
    assert.equal(seen.orca.workers_active, null);
    assert.equal(seen.host.heavy_observed, null);
    assert.equal(seen.host.containers_running, null);
    assert.equal(seen.host.cpu_percent, null);
    assert.equal(seen.host.ram_percent, null);
    assert.equal(seen.host.heavy_running, 0);
    assert.doesNotMatch(JSON.stringify(seen), /SENTINELA/);
    assert.equal(runWatchdog({ observed: seen }).status, "degraded");
  }
});

test("trava de completude, formatos inesperados e falha de um bot preservam as outras fontes", () => {
  const input = clean();
  input.worktrees.result.truncated = true;
  input.workers[0].result.scope.source = "bound";
  input.bots.result.hostScope = { omittedHostIds: ["host"] };
  const waiting = { uid: "old", status: "waiting", lastActivityAt: ago(240) };
  bot(input, "one", [], [waiting]);
  bot(input, "two", [agent("b", 31, { state: "done" })]);
  bot(input, "three", [], [{ ...waiting, uid: "another" }]);
  input.reads.b = { result: { entries: [{ role: "assistant", text: "Autoriza?" }] } };
  for (const bad of [undefined, { result: {} }, { result: { items: [{ status: "other" }] } }]) {
    input.items.two = bad;
    const res = check(input);
    for (const key of ["bots", "worktrees", "items", "workers"]) assert.equal(res.observed.sources[key].status, "partial");
    assert.equal(res.observed.orca.workers_active, null);
    assert.deepEqual(rules(res), ["waiting_item", "waiting_item"]);
  }
});

test("três falhas após sucesso, exceção do Docker, histórico compacto e preservação do estado manual", (t) => {
  const { stateFile } = files(t);
  const manual = { flow_watch: { targets: [] }, capacity_watch: { pipelines: [] }, hygiene_watch: { worktrees: [{ path: "a" }] } };
  writeJsonAtomic(stateFile, { ...manual, observed_history: Array(96).fill({}) });
  const input = clean();
  Object.assign(input, dockerInput([{}, {}]));
  const run = () => runWatchdog({ stateFile, observed: observe(input) });
  assert.equal(run().observed.host.containers_running, 2);
  delete input.docker;
  delete input.status;
  assert.equal(run().alert_count, 0);
  assert.equal(run().alert_count, 0);
  const degraded = run();
  assert.deepEqual(rules(degraded), ["collector_degraded"]);
  assert.equal(degraded.alerts[0].target_id, "orca");
  assert.equal(run().suppressed_count, 1);
  const saved = readJson(stateFile);
  for (const key of Object.keys(manual)) assert.deepEqual(saved[key], manual[key]);
  assert.equal(saved.observed_history.length, 96);
  assert.equal(saved.observed_history.at(-1).workers_active, null);
  assert.equal(saved.observed_history.at(-1).agents, undefined);
  assert.deepEqual(saved.last_alerts, [{ ...degraded.alerts[0], emitted_at: iso(0) }]);
  assert.equal(saved.observed.sources.orca.consecutive_failures, 4);
  for (let i = 0; i < 4; i++) assert.equal(runWatchdog({ stateFile: stateFile + ".fresh", observed: observe(input) }).alert_count, 0);
});

test("coleta em série fora da trava, sem shell, gravação atômica, hold real e dry-run sem mutação", (t) => {
  const { stateFile, host } = files(t);
  const input = clean();
  bot(input, "bot test", [agent("a", 30, { state: "done" }), agent("b", 1, { stateStartedAt: ago(1) })]);
  writeJsonAtomic(host, { jobs: [], holds: [{ id: "hd", reason: "disk_low", status: "active", created_at: iso(1),
    resource: { kind: "disk", path: ".", min_free_gb: 10 }, waiting: [{ session: "a" }, { session: "orca_session_id:b", since: iso(2) }] }] });
  const calls = [];
  const run = (command, args, opts) => {
    calls.push([command, ...args]);
    if (existsSync(stateFile + ".lock") || existsSync(host + ".lock") || opts.shell || !opts.timeout) calls.push(["unexpected"]);
    if (command === "docker") return args[0] === "context" ? "unix:///tmp/example.sock" : "";
    if (command === "ps") return input.processes;
    if (args[0] === "status") return JSON.stringify(input.status);
    if (args[0] === "worktree") return JSON.stringify(input.worktrees);
    if (args[0] === "orchestration") return JSON.stringify(input.workers[0]);
    if (args[1] === "list") return JSON.stringify(input.bots);
    if (args[1] === "item") return JSON.stringify(input.items["bot test"]);
    if (args[0] === "agent") return JSON.stringify({ result: { entries: [{ role: "assistant", text: "SENTINELA. Prefere a primeira?" }] } });
    throw new Error();
  };
  const opts = { stateFile: host, run, platform: "linux", system: {}, now: () => ms,
    statfs: () => ({ bavail: 10n, bsize: 1024n ** 3n }), profile: { host_limits: { orca_command: "tools with spaces/agent" } } };
  const initial = readFileSync(host);
  const dry = runWatchdog({ stateFile, observed: collectTelemetry({ ...opts, dryRun: true }), dryRun: true });
  assert.deepEqual(rules(dry), ["hold_recovered", "decision_candidate"]);
  assert.deepEqual(readFileSync(host), initial);
  assert.equal(existsSync(stateFile), false);
  assert.deepEqual(calls.filter(([command]) => command !== "docker" && command !== "ps"), [["status"], ["worktree", "ps", "--limit", "500"], ["orchestration", "worker-list"],
    ["bot", "list"], ["bot", "item", "list", "--bot", "bot test", "--status", "waiting,needs-you", "--limit", "100"],
    ["agent", "read", "orca_session_id:a", "--limit", "3"]]
    .map((args) => ["tools with spaces/agent", ...args, "--json", "--environment", "local"]));
  const observed = collectTelemetry(opts);
  writeJsonAtomic(stateFile, { other: 1 });
  runWatchdog({ stateFile, observed });
  assert.equal(readJson(stateFile).other, 1);
  assert.doesNotMatch(readFileSync(stateFile, "utf8"), /SENTINELA|Prefere/);
  assert.equal(readJson(host).holds[0].status, "recovered");
  assert.deepEqual(readJson(host).holds[0].waiting, [{ session: "a" }]);
});

test("disco por volume adota o limite mais restritivo e uma fila ilegível não parece vazia", (t) => {
  const { host, dir } = files(t);
  writeFileSync(host, "{");
  const projects = [{ id: "a", repo_path: dir }, { id: "b", repo_path: dir, min_free_gb: 1000000 }];
  const observed = collectTelemetry({ platform: "linux", env: {}, run: () => { throw new Error(); },
    profile: { organizations: [{ projects }] }, stateFile: host, dryRun: true });
  assert.equal(observed.host.disks.length, 1);
  assert.equal(observed.host.disks[0].project_id, "b");
  assert.equal(observed.sources.queue.status, "error");
  assert.equal(observed.host.heavy_running, null);
  assert.equal(observed.host.heavy_queued, null);
  assert.equal(readFileSync(host, "utf8"), "{");
});

test("cooldown resiste à oscilação de disco e à ausência temporária da fonte", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const profile = { organizations: [{ projects: [{ id: "p", repo_path: "." }] }] };
  const run = (elapsed, bytes) => {
    input.disks = { p: bytes };
    const observed = collectTelemetry({ input, profile, now: () => ago(-elapsed) });
    return runWatchdog({ stateFile, observed });
  };
  assert.deepEqual(rules(run(0, 200)), ["disk_low"]);
  assert.equal(run(15, undefined).alert_count, 0);
  assert.equal(run(59.99, 100).suppressed_count, 1);
  assert.equal(run(60, 300).alert_count, 1);
});

test("estado corrompido é arquivado só ao persistir e acorda o Vigia", (t) => {
  const { stateFile } = files(t);
  writeFileSync(stateFile, "{");
  for (const dryRun of [true, false]) {
    assert.deepEqual(rules(runWatchdog({ stateFile, observed: observe(clean()), dryRun })), ["state_corrupt"]);
    assert.equal(existsSync(stateFile + ".corrupt-" + ms), !dryRun);
  }
  assert.equal(readJson(stateFile).last_alerts[0].rule_id, "state_corrupt");
  const input = clean();
  bot(input, "test", [agent("old", 31)]);
  runWatchdog({ stateFile, observed: observe(input), now: iso(-15) });
  const [retained, current] = readJson(stateFile).last_alerts;
  assert.equal(retained.rule_id, "state_corrupt");
  assert.equal(retained.emitted_at, iso(0));
  assert.equal(current.rule_id, "worker_silent");
  runWatchdog({ stateFile, now: iso(-30) });
  assert.equal(readJson(stateFile).alert_history["state_corrupt/watchdog/" + retained.fingerprint].emitted_at, iso(0));
  for (const minutes of [59, 60, 119]) {
    writeJsonAtomic(stateFile, { ...readJson(stateFile), flow_watch: 1 });
    const res = runWatchdog({ stateFile, observed: observe(clean()), now: iso(-minutes) });
    assert.deepEqual(rules(res), minutes === 60 ? [] : ["state_corrupt"]);
  }
});

test("CLI precheck, cooldown por turno, privacidade e opções inválidas", (t) => {
  const { dir, stateFile, host } = files(t);
  const profile = path.join(dir, "profile.json");
  const raw = path.join(dir, "raw.json");
  writeFileSync(profile, "\uFEFF{}");
  const input = clean();
  const cli = (status, ...extra) => {
    writeJsonAtomic(raw, input);
    const r = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../bin/aihaus-studio.mjs"),
      "watchdog", "--collect", "--profile", profile, "--state-file", stateFile, "--collect-input", raw,
      "--precheck", "--now", iso(0), ...extra], { encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, status, r.stderr + r.stdout);
    assert.doesNotMatch(r.stdout + r.stderr, /SENTINELA/);
    return JSON.parse(r.stdout || r.stderr);
  };
  assert.equal(cli(1).status, "clean");
  input.status.result.runtime.reachable = false;
  assert.equal(cli(1).status, "degraded");
  input.status.result.runtime.reachable = true;
  const mainAgent = { state: "done", outcome: "failure", stateStartedAt: ago(1) };
  bot(input, "sample", [agent("a", 1, { mainAgent, state: "done", prompt: "SENTINELA" })]);
  assert.deepEqual(rules(cli(0)), ["agent_failed"]);
  const saved = readJson(stateFile).last_alerts;
  mainAgent.unused = "SENTINELA";
  input.samples[1].ram = 85;
  assert.equal(cli(1).suppressed_count, 1);
  assert.deepEqual(readJson(stateFile).last_alerts, saved);
  mainAgent.stateStartedAt++;
  assert.equal(cli(0).alert_count, 1);
  assert.doesNotMatch(readFileSync(stateFile, "utf8"), /SENTINELA/);
  assert.equal(existsSync(host), false);
  for (const args of [["--worktree", "."], ["extra"], ["--unknown"]]) cli(2, ...args);
  assert.ok(rules(cli(0, "--state-file", host)).includes("invalid_profile"));
  assert.equal(existsSync(host), false);
});

test("falhas e decisões alertam uma vez por ocorrência, mesmo após 60 minutos", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const mainAgent = { state: "done", outcome: "failure", stateStartedAt: ago(45) };
  const chat = agent("one", 40, { state: "done", mainAgent });
  bot(input, "sample", [chat, agent("two", 30)]);
  input.reads.one = { result: { entries: [{ role: "assistant", text: "Aprova?" }] } };
  const run = (elapsed) => runWatchdog({ stateFile, observed: collectTelemetry({ input, now: () => ago(-elapsed) }) });
  assert.deepEqual(rules(run(0)), ["agent_failed", "worker_silent", "decision_candidate"]);
  for (const elapsed of [15, 30, 45]) {
    input.worktrees.result.worktrees[0].agents.push(agent("new" + elapsed, 30));
    assert.deepEqual(rules(run(elapsed)), ["worker_silent"]);
    const { last_alerts, last_checked_at } = readJson(stateFile);
    assert.deepEqual(last_alerts.slice(0, 3).map((a) => a.rule_id), ["agent_failed", "worker_silent", "decision_candidate"]);
    assert.deepEqual(last_alerts.filter((a) => !a.emitted_at || a.emitted_at === last_checked_at)
      .map((a) => a.target_id), ["new" + elapsed]);
  }
  assert.deepEqual(rules(run(61)), ["worker_silent"]);
  assert.deepEqual(readJson(stateFile).last_alerts.map((a) => a.target_id), ["new15", "new30", "new45", "two"]);
  mainAgent.stateStartedAt++;
  chat.updatedAt++;
  assert.deepEqual(rules(run(62)), ["agent_failed", "decision_candidate"]);
});

test("leitura tardia preserva a hora dos avisos entre modos até os 60 min exatos", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  bot(input, "test", [agent("a", 1, { state: "done", mainAgent: { state: "done", outcome: "failure", stateStartedAt: ms } })]);
  writeJsonAtomic(stateFile, { flow_watch: 1 });
  assert.deepEqual(rules(runWatchdog({ stateFile, observed: observe(input) })), ["agent_failed", "state_corrupt"]);
  const state = readJson(stateFile);
  delete state.last_alerts[0].emitted_at;
  writeJsonAtomic(stateFile, { ...state, flow_watch: {}, hygiene_watch: { tasks: [{ id: "t", status: "doing" }] } });
  assert.deepEqual(rules(runWatchdog({ stateFile, now: iso(-15) })), ["ghost_doing"]);
  assert.deepEqual(rules(runWatchdog({ stateFile, observed: observe(input), now: iso(-30) })), []);
  const saved = readJson(stateFile);
  assert.equal(saved.last_checked_at, iso(-30));
  assert.deepEqual(saved.last_alerts.map((a) => a.emitted_at), [iso(0), iso(0), iso(-15)]);
  runWatchdog({ stateFile, now: iso(-60) });
  assert.deepEqual(readJson(stateFile).last_alerts.map((a) => a.rule_id), ["ghost_doing"]);
});

test("avisos legados usam a hora da rodada e toleram pequeno recuo do relógio", (t) => {
  const { stateFile } = files(t);
  const legacy = { rule_id: "ghost_doing", target_id: "t" };
  writeJsonAtomic(stateFile, { last_checked_at: iso(0), last_alerts: [legacy, null] });
  for (const elapsed of [-0.1, 59.99, 60]) {
    runWatchdog({ stateFile, now: iso(-elapsed) });
    assert.deepEqual(readJson(stateFile).last_alerts, elapsed === 60 ? [] : [{ ...legacy, emitted_at: iso(0) }]);
  }
});

test("Vigia devolve o caminho solicitado na guarda de capacidade", (t) => {
  const { dir } = files(t);
  const missing = path.join(dir, "pasta ausente");
  assert.equal(watchdogCli(3, "--worktree", missing).path, missing);
});

test("Vigia só exibe o caminho da worktree se puder conservá-lo inteiro", (t) => {
  const { stateFile, dir } = files(t);
  const valid = [path.join(dir, "revisão local"), "x".repeat(4096)];
  const invalid = [null, {}, "x".repeat(4097), ...["\0", "\t", "\r", "\n", "\u0085", "\u2028", "\u2029", "\u202e", "\u2066"]
    .map((char) => "antes" + char + "depois")];
  const worktrees = [...valid, ...invalid].map((path, run_id) => ({ run_id, path, exists: true, run_status: "done" }));
  writeJsonAtomic(stateFile, { hygiene_watch: { worktrees } });
  const args = ["--state-file", stateFile, "--now", iso(0)];
  const dry = watchdogCli(3, ...args, "--dry-run");
  const first = watchdogCli(0, ...args, "--precheck");
  const next = watchdogCli(0, ...args);
  for (const alerts of [dry.alerts, first.alerts, next.suppressed]) {
    assert.deepEqual(alerts.map((a) => a.path), [...valid, ...invalid.map(() => null)]);
  }
  assert.deepEqual(readJson(stateFile).hygiene_watch.worktrees, worktrees);
});

test("Vigia mantém nomes comuns de tarefas, worktrees e chats legíveis", (t) => {
  const { stateFile } = files(t);
  const ids = ["feature/x", "Revisão da versão (2)", "conversa #2 – A+B & C"];
  const hygiene_watch = { tasks: [{ id: ids[0], status: "doing" }],
    worktrees: [{ run_id: ids[1], exists: true, run_status: "done" }], chats: [{ id: ids[2], idle: true }] };
  writeJsonAtomic(stateFile, { hygiene_watch });
  const args = ["--state-file", stateFile, "--now", iso(0)];
  const first = watchdogCli(3, ...args);
  const next = watchdogCli(0, ...args, "--dry-run");
  for (const alerts of [first.alerts, next.suppressed, readJson(stateFile).last_alerts]) {
    assert.deepEqual(alerts.map((a) => a.target_id), ids);
  }
});

test("Vigia limpa controles também ao confirmar e conserva nomes e referências comuns", (t) => {
  const { stateFile, run, ack } = pipelineRounds(t);
  const result = run(0, deployment);
  const state = readJson(stateFile);
  state.last_alerts.push({ rule_id: "ghost_doing", target_id: "a\u202eb", owner: "Ação\nnº 2", consecutive_count: "SENTINELA" });
  writeJsonAtomic(stateFile, state);
  ack(result);
  const saved = readJson(stateFile).last_alerts.at(-1);
  assert.deepEqual(saved, { rule_id: "ghost_doing", target_id: "ab", owner: "Açãonº 2" });
});

test("Vigia preserva os quatro rótulos de pipeline aceitos antes da revisão", () => {
  const pipe = { ...deployment, pipeline_id: "/equipe/x", stage: "C:/fase", environment: "./teste", execution_id: "../grupo" };
  const [alert] = runWatchdog({ snapshot: { capacity_watch: { pipelines: [pipe] } } }).alerts;
  assert.deepEqual([alert.target_id, alert.stage, alert.environment, alert.execution_id],
    [pipe.pipeline_id, pipe.stage, pipe.environment, pipe.execution_id]);
});

test("Vigia filtra textos na CLI e no histórico sem mudar as impressões digitais", (t) => {
  const { stateFile, dir } = files(t);
  const profile = path.join(dir, "profile.json");
  writeJsonAtomic(profile, {});
  const target = { id: "A? !%@= [*] \"👩‍💻\"\u2066", owner: "Ação nº 2\n", blocked_since: iso(121), status: "migration_waiting" };
  const snapshot = { flow_watch: { targets: [target], destination_head: "C:/SENTINELA/x" },
    hygiene_watch: { worktrees: [{ run_id: "run:1", run_status: "done", exists: true, path: "/SENTINELA\n" }] },
    capacity_watch: { pools: [{ pool_id: "fila\r\n!", queue_size: 1, free_since: iso(5) }] } };
  for (const collect of [[], ["--collect", "--collect-input", path.join(fixtures, "clean.json")]]) {
    writeJsonAtomic(stateFile, snapshot);
    const args = ["--state-file", stateFile, "--profile", profile, "--now", iso(0), ...collect];
    const dry = watchdogCli(3, ...args, "--dry-run");
    const first = watchdogCli(0, ...args, "--precheck");
    const next = watchdogCli(0, ...args);
    const saved = readJson(stateFile);
    assert.doesNotMatch(JSON.stringify([dry, first, next, saved.last_alerts]), /SENTINELA/);
    assert.deepEqual(dry.alerts, first.alerts);
    assert.equal(first.alerts[0].target_id, target.id.slice(0, -1));
    assert.equal(first.alerts[0].owner, "Ação nº 2");
    assert.equal(first.alerts[2].target_id, "fila!");
    assert.equal(first.alerts[0].fingerprint, createHash("sha256").update(JSON.stringify(
      ["queue_freeze", target.id, target.status, target.blocked_since])).digest("hex"));
    assert.equal(next.suppressed[0].fingerprint, first.alerts[0].fingerprint);
    assert.equal(first.alerts[1].target_id, "run:1");
    assert.deepEqual(saved.hygiene_watch, snapshot.hygiene_watch);
  }
});

test("Vigia filtra responsável e destino também nos alertas suprimidos em dry-run", (t) => {
  const { stateFile } = files(t);
  const target = { id: "a", owner: "equipe\n", blocked_since: iso(121), status: "migration_waiting" };
  const flow_watch = { targets: [target], destination_head: "/SENTINELA" };
  writeJsonAtomic(stateFile, { flow_watch });
  const dry = () => watchdogCli(3, "--state-file", stateFile, "--dry-run", "--now", iso(0));
  const first = dry();
  assert.deepEqual(rules(first), ["queue_freeze"]);
  assert.doesNotMatch(JSON.stringify(first), /SENTINELA/);
  runWatchdog({ stateFile, now: iso(0) });
  const next = runWatchdog({ stateFile, now: iso(0), dryRun: true });
  assert.equal(next.suppressed_count, 1);
  assert.doesNotMatch(JSON.stringify(next), /SENTINELA/);
  target.owner = "team:lead-1";
  for (const head of ["a".repeat(40), "origin/main", "feature/x"]) {
    flow_watch.destination_head = head;
    writeJsonAtomic(stateFile, { flow_watch });
    const [valid] = dry().alerts;
    assert.equal(valid.owner, target.owner);
    assert.equal(valid.reanchor_head, head);
    assert.equal(valid.fingerprint, first.alerts[0].fingerprint);
  }
});

test("last_alerts preserva papéis e filtra nomes de responsável", (t) => {
  const { stateFile } = files(t);
  const tasks = [undefined, "team:lead-1", "texto livre", "a/b", "x".repeat(257), "A\u200bç\u034fão", "x".repeat(255) + "🌐"]
    .map((owner, i) => ({ id: "t" + i, owner, status: "doing" }));
  writeJsonAtomic(stateFile, { hygiene_watch: { tasks } });
  runWatchdog({ stateFile, now: iso(0) });
  assert.deepEqual(readJson(stateFile).last_alerts.map((a) => a.owner),
    ["Scrum Master", "team:lead-1", "texto livre", "a/b", "x".repeat(256), "Ação", "x".repeat(255)]);
});

test("sem coleta, alerta manual resolvido pode reaparecer dentro do cooldown", (t) => {
  const { stateFile } = files(t);
  const snapshot = { hygiene_watch: { tasks: [{ id: "t", status: "doing", has_active_worker: false }] } };
  writeJsonAtomic(stateFile, snapshot);
  const run = () => runWatchdog({ stateFile, now: iso(0) });
  assert.deepEqual(rules(run()), ["ghost_doing"]);
  assert.deepEqual(readJson(stateFile).last_alerts.map((a) => a.rule_id), ["ghost_doing"]);
  assert.equal(run().suppressed_count, 1);
  const saved = readJson(stateFile);
  assert.deepEqual(saved.last_alerts.map((a) => a.emitted_at), [iso(0)]);
  assert.equal("observed" in saved, false);
  writeJsonAtomic(stateFile, { ...saved, hygiene_watch: {} });
  assert.equal(run().alert_count, 0);
  writeJsonAtomic(stateFile, { ...readJson(stateFile), ...snapshot });
  assert.deepEqual(rules(run()), ["ghost_doing"]);
  const worktrees = [{ run_id: "run", run_status: "done", exists: true, path: "SENTINELA" }];
  writeJsonAtomic(stateFile, { hygiene_watch: { worktrees } });
  assert.deepEqual(rules(run()), ["orphan_worktree"]);
  assert.doesNotMatch(JSON.stringify(readJson(stateFile).last_alerts), /SENTINELA/);
});

test("BOM, campos de tipo errado e projeto inválido preservam os sinais válidos", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  bot(input, "sample", [agent("late", 30)]);
  const profile = { organizations: [null, { projects: [null, { id: "broken", repo_path: 1 },
    { id: "invalid", repo_path: ".", min_free_gb: "10" }, { id: "good", repo_path: "." }] }] };
  input.disks = { good: 1 };
  const hygiene_watch = { chats: 1, tasks: [null, { id: "t", status: "doing" }] };
  writeFileSync(stateFile, "\uFEFF" + JSON.stringify({ hygiene_watch, observed_history: {},
    observed: { sources: { items: { consecutive_failures: "wrong" } } }, alert_history: { bad: null },
    capacity_watch: { pools: {}, pipelines: [{ pipeline_id: "p", status: "Failed" }] },
    flow_watch: { targets: [{ id: "bad", blocked_since: "bad" }] } }));
  const result = runWatchdog({ stateFile, observed: observe(input, profile) });
  assert.equal(result.observed.sources.disk.status, "error");
  assert.deepEqual(rules(result), ["disk_low", "ghost_doing", ...Array(4).fill("invalid_project"), "worker_silent", "state_corrupt", "pipeline_stage_failed"]);
  assert.deepEqual(readJson(stateFile).hygiene_watch, hygiene_watch);
  assert.equal(readJson(stateFile).observed_history.length, 1);
  input.host_state = { jobs: "wrong" };
  assert.equal(check(input).observed.sources.queue.status, "error");
  assert.deepEqual(rules(check(input)), ["worker_silent"]);
});

test("decisão estrita cobre marcação, pontos internos e termos, sem exigir chat no card", () => {
  const input = clean();
  const positive = ["**Você aprova?**", "Autoriza editar config.json?", "Prefere a v1.2? (sim/não)",
    "Qual opção?", "Posso aplicar?", "Aprova **agora**?", "Aprova? **(sim/não)**"];
  const negative = ["Você aprova", "Você aprova. Quem sabe?", "Posso aplicar " + "x".repeat(600) + "?", "Será?", "Não aprova. E agora?"];
  const questions = [...positive, ...negative];
  bot(input, "test", questions.map((_, index) => agent("c" + index, 31, { state: "done" })),
    [{ uid: "card", status: "needs_you", chat: null }]);
  questions.forEach((text, i) => { input.reads["c" + i] = { result: { entries: [{ role: "assistant", text }] } }; });
  const result = check(input);
  assert.equal(result.observed.sources.items.status, "ok");
  assert.deepEqual(result.alerts.map((a) => a.target_id), positive.map((_, i) => "c" + i));
});

test("IDs do Orca rejeitam texto e caminhos, e o teto padrão conta as auxiliares", () => {
  const input = clean();
  const tree = { workspaceKind: "git", repoId: "repo", isMainWorktree: false, isPinned: false, isArchived: false,
    lastActivityAt: ago(120), agents: [], worktreeId: "repo::private/folder" };
  const trees = input.worktrees.result.worktrees;
  trees.push(tree, ...Array.from({ length: hostLimits().max_worktrees - 2 }, (_, n) => ({ ...tree, worktreeId: "t" + n, lastActivityAt: ago(1) })));
  assert.equal(check(input).alert_count, 0);
  trees.push({ ...tree, worktreeId: "final", lastActivityAt: ago(1) });
  trees.push({ ...tree, worktreeId: "main", isMainWorktree: true, path: "." });
  bot(input, "test", [agent("private/path", 31), agent("ignore this", 31), agent("valid:a-1.2", 31)],
    [{ uid: "<private>", status: "waiting", lastActivityAt: ago(500) }]);
  input.workers[0].result.workers.push({ dispatchId: "private/path", state: "ready", outcome: "in_progress", liveness: "exited" });
  const result = check(input);
  assert.deepEqual(rules(result), ["worker_silent", "idle_worktrees"]);
  assert.equal(result.alerts[0].target_id, "valid:a-1.2");
  assert.doesNotMatch(JSON.stringify(result), /private|ignore this/);
});

test("Windows executa fora da pasta atual e orçamento externo expira aos 60 s", (t) => {
  const { opts } = liveCollection(t, { held: false, platform: "win32", duration: 60000 });
  const calls = [];
  const observed = collectTelemetry({ ...opts, run: (command, args, options) => {
    calls.push({ command, args, options });
    return opts.run(command, args, options);
  } });
  assert.deepEqual(calls.map((c) => c.command), ["powershell.exe", "docker", "docker", "tool"]);
  for (const c of calls) assert.equal(c.options.cwd, path.dirname(process.execPath));
  assert.equal(observed.sources.worktrees.status, "timeout");
  assert.equal(observed.sources.bots.status, "timeout");
  assert.equal(observed.orca.workers_active, null);
});

test("cursor repetido interrompe paginação e disco parcial mantém o alerta disponível", () => {
  const input = clean();
  input.workers[0].result.nextCursor = "same";
  input.workers.push(structuredClone(input.workers[0]));
  input.disks = { first: 1 };
  const profile = { organizations: [{ projects: [{ id: "first", repo_path: "." }, { id: "second", repo_path: "other" }] }] };
  const result = check(input, profile);
  assert.equal(result.observed.sources.workers.code, "cursor");
  assert.equal(result.observed.orca.workers_active, null);
  assert.equal(result.observed.sources.disk.status, "partial");
  assert.equal(result.observed.host.disks[1].free_bytes, null);
  assert.deepEqual(rules(result), ["disk_low"]);
});

test("fixtures públicas sem caminho de usuário, e-mail, endereço IP ou prefixo de segredo", () => {
  for (const name of readdirSync(fixtures)) {
    const raw = readFileSync(path.join(fixtures, name), "utf8");
    assert.doesNotMatch(raw, /(?:[a-z]:[\\/]+Users|\/Users\/|\/home\/|[\w.-]+@[\w.-]+\.[a-z]+|\b(?:\d{1,3}\.){3}\d{1,3}\b|ghp_|gho_|sk-[a-z0-9]{10}|AIza[a-z0-9_-]{10})/i);
  }
});

test("perfil sem repositório é opcional, aceita ID local e alerta cada recusa na primeira rodada", () => {
  const input = clean();
  const projects = [{ id: "skip" }];
  const profile = { organizations: [{ projects }] };
  assert.equal(check(input, profile).observed.sources.disk, undefined);
  const id = "Área um/sub";
  projects.push({ id, repo_path: "." }, { id: "bad", repo_path: 4 }, { id: "", repo_path: "." }, { id: "bad", repo_path: null });
  input.disks = { [id]: 1 };
  const result = check(input, profile);
  assert.deepEqual(rules(result), ["disk_low", "invalid_project", "invalid_project", "invalid_project"]);
  assert.deepEqual(result.alerts.map((a) => a.target_id), [id, "org-0-project-2", "org-0-project-3", "org-0-project-4"]);
});

test("read_limit marca sucesso antes de três falhas e CPU alta sem hold entra no histórico", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  input.samples[1].cpu = [[81, 0, 0, 19, 0]];
  const chats = Array.from({ length: 16 }, (_, i) => agent("c" + i, 31, { state: "done" }));
  bot(input, "sample", chats);
  for (const chat of chats) input.reads[chat.orcaSessionId] = { result: { entries: [] } };
  const run = () => runWatchdog({ stateFile, observed: observe(input) });
  const initial = run();
  assert.equal(initial.status, "clean");
  const first = initial.observed;
  assert.equal(first.host.capacity, "high");
  assert.equal(readJson(stateFile).observed_history[0].capacity, "high");
  assert.equal(first.sources.reads.code, "read_limit");
  assert.equal(first.sources.reads.last_ok_at, iso(0));
  input.reads = {};
  run();
  run();
  assert.deepEqual(rules(run()), ["collector_degraded"]);
});

function savedReport(watchdogFile, state, options = {}) {
  writeJsonAtomic(watchdogFile, { last_checked_at: iso(0), observed: observe(clean()), ...state });
  return optimizerReport({ profile: {}, watchdogFile, now: () => ms, collect: () => observe(clean()), ...options });
}

test("Otimizador distingue fontes opcionais e falhas reais, inclusive com o mesmo código", (t) => {
  const { stateFile } = files(t);
  for (const [key, status, code, expected] of [
    ["docker", "unavailable", "ENOENT", "healthy"], ["docker", "unavailable", "offline", "healthy"],
    ["docker", "error", "ENOENT", "degraded"], ["docker", "unavailable", "read_failed", "degraded"],
    ["docker", "unavailable", "invalid_json", "degraded"], ["docker", "unavailable", "ETIMEDOUT", "degraded"],
    ["reads", "partial", "read_limit", "healthy"], ["reads", "partial", "read_failed", "degraded"],
    ["workers", "partial", "read_limit", "degraded"], ["orca", "unavailable", "ENOENT", "degraded"],
    ["items", "timeout", "ETIMEDOUT", "degraded"],
  ]) {
    const observed = observe(clean());
    observed.sources[key] = { status, code };
    assert.equal(runWatchdog({ observed }).status, expected === "healthy" ? "clean" : "degraded");
    const report = savedReport(stateFile, { observed });
    assert.deepEqual(report.sources[key], { status, code });
    assert.equal(report.status, expected, key + "/" + code);
  }
});

function dockerInput(rows) {
  const ps = [];
  const inspect = [];
  rows.forEach(({ state = "running", age = 0, marked = 0, policy = "no", memory = 1, cpus = 1, quota = 0 }, i) => {
    const id = (i + 1).toString(16).padStart(12, "0").padEnd(64, "a");
    ps.push([id, state].join("|"));
    inspect.push([id, state, iso(age), marked, policy, memory, cpus, quota].join("|"));
  });
  return { ...clean(), docker: ps.join("\n"), docker_inspect: inspect.join("\n") };
}

const stopped = { state: "exited", age: 1440 + 1 / 60000 };
const risky = { marked: 1, policy: "unless-stopped", cpus: 0 };

test("Vigia descarta só emissões além de um minuto no futuro, inclusive Docker e pipeline", (t) => {
  const { stateFile } = files(t);
  const input = dockerInput([risky, { marked: 1, cpus: 0 }]);
  bot(input, "sample", [agent("late", 30), agent("other", 30)]);
  writeJsonAtomic(stateFile, { capacity_watch: { pipelines: [{ pipeline_id: "p", status: "Failed" }] } });
  const run = () => runWatchdog({ stateFile, observed: observe(input) });
  run();
  const state = readJson(stateFile);
  for (const history of [state.alert_history, state.capacity_alert_history]) {
    for (const [key, entry] of Object.entries(history)) {
      entry.emitted_at = iso(/000000000002|other/.test(key) ? -1 : -1.001);
    }
  }
  writeJsonAtomic(stateFile, state);
  const result = run();
  assert.deepEqual(rules(result), ["container_risk", "worker_silent", "state_corrupt", "pipeline_stage_failed"]);
  assert.deepEqual(result.suppressed.map((a) => a.rule_id), ["container_unlimited", "worker_silent"]);
});

test("Vigia preserva atividade nula, poda em leitura parcial e reserva o teto para a principal", (t) => {
  const { input, stateFile, trees, tree, run } = idleRounds(t);
  const profile = { host_limits: { max_worktrees: 3 } };
  run(0);
  const before = readJson(stateFile).idle_worktree_history;
  trees[0].lastActivityAt = null;
  run(1);
  assert.deepEqual(readJson(stateFile).idle_worktree_history, before);
  input.worktrees.result.truncated = true;
  trees.splice(0, 3);
  run(1441);
  assert.deepEqual(readJson(stateFile).idle_worktree_history, {});
  trees.push(tree("a", "r"), tree("b", "r"), tree("c", "r"));
  assert.deepEqual(run(1442, false, profile).alerts[0].worktrees.map((w) => w.at_limit), [false, false, false]);
  trees.push({ ...tree("main", "r"), isMainWorktree: true, path: "." });
  input.worktrees.result.truncated = false;
  assert.equal(run(1443, false, profile).alerts[0].worktrees.length, 3);
});

test("Vigia prioriza disco, agrupa por container e distingue teto de falha do Docker", (t) => {
  const { stateFile } = files(t);
  const profile = { organizations: [{ projects: [{ id: "p", repo_path: "." }] }] };
  const input = { ...dockerInput([risky, risky]), disks: { p: 1 } };
  writeJsonAtomic(stateFile, { capacity_watch: { pipelines: [deployment] },
    last_alerts: [{ rule_id: "worker_silent", target_id: "old", emitted_at: iso(2) }] });
  const result = runWatchdog({ stateFile, observed: observe(input, profile) });
  assert.deepEqual(result.alerts.map((a) => a.target_id), ["p", "p", "000000000001", "000000000002"]);
  assert.deepEqual(rules(result), ["disk_low", "pipeline_stage_failed", "container_risk", "container_risk"]);
  assert.deepEqual(result.alerts[2].reasons, [{ key: "restart", code: "unless-stopped" }, { key: "unlimited", code: "cpu" }]);
  assert.deepEqual(readJson(stateFile).last_alerts.map((a) => a.rule_id),
    ["disk_low", "pipeline_stage_failed", "worker_silent", "container_risk", "container_risk"]);
});

test("Vigia não soma falhas de inspeção isoladas em 20 rodadas com teto", (t) => {
  for (const interval of [2, 3]) {
    const { stateFile } = files(t);
    runWatchdog({ stateFile, observed: observe(clean()) });
    const alerts = [];
    for (let i = 1; i <= 20; i++) {
      const observed = collectTelemetry({ input: clean(), now: () => ago(-15 * i) });
      observed.sources.docker = { status: "partial", code: i % interval ? "container_limit" : "inspect_failed" };
      for (const a of runWatchdog({ stateFile, observed }).alerts) alerts.push([i, a.code]);
    }
    assert.deepEqual(alerts, [[interval === 2 ? 5 : 4, "container_limit"]]);
    runWatchdog({ stateFile, observed: collectTelemetry({ input: clean(), now: () => ago(-315) }) });
    const observed = collectTelemetry({ input: clean(), now: () => ago(-330) });
    observed.sources.docker = { status: "partial", code: "inspect_failed" };
    assert.equal(runWatchdog({ stateFile, observed }).alert_count, 0);
    assert.equal(observed.sources.docker.consecutive_failures, 1);
  }
});

test("Vigia conta o teto mesmo quando a terceira inspeção de 129 containers falha", (t) => {
  const { stateFile } = files(t);
  runWatchdog({ stateFile, observed: observe(clean()) });
  const input = dockerInput(Array(129).fill({}));
  const rows = input.docker_inspect.split("\n").reverse();
  const alerts = [];
  for (let i = 1; i <= 12; i++) {
    input.docker_inspect = rows.slice(0, i < 10 && i % 3 ? 128 : 127).join("\n");
    const observed = collectTelemetry({ input, now: () => ago(-15 * i) });
    for (const a of runWatchdog({ stateFile, observed }).alerts) alerts.push([i, a.code]);
    if (i === 4) assert.equal(observed.sources.docker.inspection_failures, 0);
  }
  assert.deepEqual(alerts, [[3, "container_limit"], [11, "inspect_failed"]]);
  const { docker } = readJson(stateFile).observed.sources;
  assert.deepEqual([docker.limit_failures, docker.inspection_failures], [12, 4]);
});

test("Vigia avisa motivo novo do mesmo container sem aumento da contagem", (t) => {
  const { stateFile } = files(t);
  const run = (min, row) => runWatchdog({ stateFile,
    observed: collectTelemetry({ input: dockerInput([row]), now: () => ago(-min) }) });
  const cpu = { marked: 1, cpus: 0 };
  const memory = { marked: 1, memory: 0 };
  const first = run(0, cpu).alerts[0];
  const next = run(15, memory).alerts[0];
  assert.equal(next.code, "memory");
  assert.equal(next.fingerprint, first.fingerprint);
  assert.equal(run(30, cpu).alert_count, 0);
  assert.equal(run(45, { ...cpu, ...memory }).alert_count, 0);
  assert.equal(run(60, { ...risky, cpus: 1 }).alerts[0].fingerprint, first.fingerprint);
  for (let min = 75; min < 1500; min += 15) assert.equal(run(min, min % 30 ? risky : memory).alert_count, 0);
  assert.equal(run(1500, memory).alert_count, 1);
});

test("Vigia recupera os motivos do último aviso de container gravado sem a lista de motivos no histórico", (t) => {
  const { stateFile } = files(t);
  const run = (min, row) => runWatchdog({ stateFile,
    observed: collectTelemetry({ input: dockerInput([row]), now: () => ago(-min) }) });
  run(0, risky);
  const state = readJson(stateFile);
  const [entry] = Object.values(state.alert_history);
  delete entry.notified;
  entry.severity = 2;
  writeJsonAtomic(stateFile, state);
  assert.equal(run(15, { marked: 1, cpus: 0 }).alert_count, 0);
  assert.equal(run(30, { marked: 1, memory: 0 }).alerts[0].code, "memory");
  assert.equal(run(45, risky).alert_count, 0);
});

test("Vigia recupera memória e CPU juntas somente do mesmo container", (t) => {
  const { stateFile } = files(t);
  const both = { marked: 1, memory: 0, cpus: 0 };
  const run = (rows) => runWatchdog({ stateFile, observed: observe(dockerInput(rows)) });
  run([both, { marked: 1, policy: "always" }]);
  const state = readJson(stateFile);
  for (const entry of Object.values(state.alert_history)) delete entry.notified;
  writeJsonAtomic(stateFile, state);
  const result = run([{ ...both, cpus: 1 }, both]);
  assert.deepEqual(result.alerts.map((a) => [a.target_id, a.code]), [["000000000002", "memory_cpu"]]);
  assert.equal(run([{ ...both, memory: 1 }, both]).alert_count, 0);
  assert.deepEqual(readJson(stateFile).alert_history["container_risk/000000000001"].notified, ["memory", "cpu"]);
});

test("Vigia mantém a identidade do container e avisa cada agravamento só uma vez", (t) => {
  const { stateFile } = files(t);
  const run = (min, row) => runWatchdog({ stateFile, observed: collectTelemetry({ input: dockerInput([row]), now: () => ago(-min) }) });
  const restart = { ...risky, cpus: 1 };
  const first = run(0, restart).alerts[0];
  assert.equal(run(15, risky).alerts[0].fingerprint, first.fingerprint);
  for (let min = 30; min <= 150; min += 15) assert.equal(run(min, min % 30 ? risky : restart).alert_count, 0);
  assert.equal(run(165, { ...risky, memory: 0 }).alerts[0].fingerprint, first.fingerprint);
  assert.equal(run(180, { marked: 1, memory: 0 }).alert_count, 0);
  assert.equal(run(195, { ...risky, memory: 0 }).alert_count, 0);
  assert.equal(Object.keys(readJson(stateFile).alert_history).length, 1);
});

test("Vigia separa os contadores do teto e da falha de inspeção", (t) => {
  const { stateFile } = files(t);
  const run = (code) => {
    const observed = observe(clean());
    if (code) observed.sources.docker = { status: "partial", code };
    return runWatchdog({ stateFile, observed });
  };
  run();
  run("container_limit");
  run("container_limit");
  const first = run("container_limit").alerts[0];
  assert.equal(run("inspect_failed").alert_count, 0);
  assert.equal(run("inspect_failed").alert_count, 0);
  const second = run("inspect_failed").alerts[0];
  assert.equal(second.code, "inspect_failed");
  assert.notEqual(first.fingerprint, second.fingerprint);
  assert.equal(run("container_limit").suppressed_count, 1);
});

test("Vigia corta o docker ps após priorizar ativos e ordenar cada grupo por idade", (t) => {
  const { opts } = liveCollection(t, { held: false });
  const input = dockerInput([stopped, {}, ...Array(126).fill(stopped), { state: "paused" }, stopped]);
  const ids = input.docker.split("\n").map((row) => row.split("|")[0]);
  let selected;
  collectTelemetry({ ...opts, run(command, args, options) {
    if (command !== "docker") return opts.run(command, args, options);
    if (args[0] === "context") return "unix:///tmp/example.sock";
    if (args[0] === "ps") return input.docker;
    selected = args.slice(5);
    return "";
  } });
  assert.deepEqual(selected, [ids[128], ids[1], ids[129], ...ids.slice(3, 128).reverse()]);
});

test("Docker mantém os avisos com o Tech Lead quando o destino de produção muda", (t) => {
  const { stateFile } = files(t);
  const input = dockerInput([risky, ...Array(5).fill(stopped)]);
  const pipeline = { pipeline_id: "deploy", stage: "deploy", status: "Failed", environment: "prod" };
  writeJsonAtomic(stateFile, { capacity_watch: { pipelines: [pipeline] } });
  const run = (elapsed, profile) => runWatchdog({ stateFile, profile,
    observed: collectTelemetry({ input, profile, now: () => ago(-elapsed) }) });
  const expected = [
    ["containers_stopped", "Tech Lead", "p02"],
    ["container_risk", "Tech Lead", "p02"],
  ];
  const destinations = (alerts) => alerts.map((a) => [a.rule_id, a.owner, a.autonomy_action]);
  const pm = { needs_you_spoc: "pm_global" };
  for (const [elapsed, profile, owner, action] of [
    [0, pm, "PM Global", "notify_pm_global"],
    [5, {}, "PO", "notify_po"],
    [1440, {}, "PO", "notify_po"],
    [1445, pm, "PM Global", "notify_pm_global"],
  ]) {
    const result = run(elapsed, profile);
    const all = [["pipeline_stage_failed", owner, action], ...expected];
    assert.deepEqual(destinations(result.alerts), elapsed % 1440 === 0 ? all : []);
    assert.deepEqual(destinations(readJson(stateFile).last_alerts), all);
  }
});

test("Docker avisa na primeira rodada sobre DOCKER_HOST sem esquema aceito antes da conversão para TCP", (t) => {
  const { opts } = liveCollection(t, { held: false });
  const { dir, stateFile } = files(t);
  for (const DOCKER_HOST of ["SENTINELA", "tpc://SENTINELA", "127.0.0.1:2375", "unix:/SENTINELA",
    "http://SENTINELA", "https://SENTINELA", "fd://"]) {
    const calls = [];
    const observed = collectTelemetry({ ...opts, env: { ...opts.env, DOCKER_CONFIG: dir, DOCKER_HOST },
      run(command, args, options) {
        if (command !== "docker") return opts.run(command, args, options);
        calls.push(args[0]);
        throw new Error("Consulta inesperada");
      } });
    const result = runWatchdog({ stateFile, observed, snapshot: { capacity_watch: { pipelines: [deployment] } } });
    assert.deepEqual(rules(result), ["pipeline_stage_failed", "collector_degraded"]);
    assert.equal(result.alerts[1].code, "invalid_docker_host");
    assert.equal(observed.sources.docker.code, "invalid_docker_host");
    assert.equal(observed.host.containers, null);
    assert.deepEqual(calls, []);
    assert.equal(optimizerReport({ profile: {}, watchdogFile: stateFile, now: opts.now }).sources.docker.code, "invalid_docker_host");
    assert.doesNotMatch(JSON.stringify([result, readJson(stateFile)]), /SENTINELA/);
  }
});

test("Docker ignora destinos remotos, inclusive no contexto ativo, sem guardar o endereço", (t) => {
  const { opts } = liveCollection(t, { held: false });
  const { stateFile } = files(t);
  const remote = "ssh://SENTINELA";
  runWatchdog({ stateFile, observed: observe(clean()) });
  const partial = observe(clean());
  partial.sources.docker = { status: "partial", code: "inspect_failed" };
  runWatchdog({ stateFile, observed: partial });
  for (const [env, endpoint] of [[{ DOCKER_HOST: remote }, remote], [{ DOCKER_CONTEXT: "external" }, remote],
    [{ DOCKER_HOST: "  " + remote + " " }, remote],
    [{ DOCKER_HOST: "tcp://127.0.0.1" }, "tcp://127.0.0.1"], [{}, "tcp://localhost:2375"],
    [{}, "npipe:////SENTINELA/pipe/engine"], [{}, "tcp://SENTINELA"], [{ DOCKER_HOST: "unix:///tmp/example.sock", DOCKER_CONTEXT: "external" }, remote]]) {
    const calls = [];
    const observed = collectTelemetry({ ...opts, env: { ...opts.env, ...env }, run(command, args, options) {
      if (command !== "docker") return opts.run(command, args, options);
      calls.push(args[0]);
      return endpoint;
    } });
    assert.deepEqual(calls, ["context"]);
    assert.deepEqual(observed.sources.docker, { status: "unavailable", code: "remote", consulted: false });
    assert.equal(observed.host.containers_running, null);
    assert.equal(observed.host.containers, null);
    const result = runWatchdog({ stateFile, observed });
    assert.deepEqual(rules(result), []);
    assert.doesNotMatch(JSON.stringify([result, readJson(stateFile)]), /SENTINELA/);
    assert.equal(observed.sources.docker.last_ok_at, iso(0));
    assert.equal(observed.sources.docker.inspection_failures, 1);
    assert.equal(result.status, "clean");
    const report = optimizerReport({ profile: {}, watchdogFile: stateFile, now: opts.now });
    assert.equal(report.sources.docker.code, "remote");
    assert.equal(report.status, "healthy");
  }
});

test("Guia explica o limite do aviso direto e o TCP local do Docker", () => {
  const guide = readFileSync(path.join(import.meta.dirname, "../docs/ROUTINES-AND-GOVERNANCE.md"), "utf8");
  assert.match(guide, /Até corrigir o caminho, o aviso direto depende do histórico já gravado/);
  assert.match(guide, /não lê Docker por TCP.*tcp:\/\/127\.0\.0\.1.*localhost/);
  assert.match(guide, /inclusive `fd:\/\/`, `http:\/\/` ou `https:\/\/`, gera `invalid_docker_host`/);
});

test("Docker acusa destino malformado sem consultar containers nem expor o endereço", (t) => {
  const { opts } = liveCollection(t, { held: false });
  for (const host of ["SENTINELA", "ssh://", "tcp://SENTINELA:abc", "unix://SENTINELA", "unix:////SENTINELA",
    "unix:///x\\SENTINELA", "npipe:////./pipe/..", "npipe:////./pipe/SENTINELA/other", "npipe:////./pipe/SENTINELA\\other",
    "npipe:////./pipe/SENTINELA..x", "npipe:////./pipe//SENTINELA", "npipe:////./pipe/"]) {
    const calls = [];
    const observed = collectTelemetry({ ...opts, dryRun: true, run(command, args, options) {
      if (command !== "docker") return opts.run(command, args, options);
      calls.push(args[0]);
      return host;
    } });
    assert.deepEqual(calls, ["context"]);
    assert.deepEqual(observed.sources.docker, { status: "error", code: "read_failed" });
    assert.equal(observed.host.containers_running, null);
    assert.doesNotMatch(JSON.stringify(observed), /SENTINELA/);
  }
});

test("Docker resolve contexto local sem herdar TLS nem exigir certificado", (t) => {
  const { opts } = liveCollection(t, { held: false });
  const env = { ...opts.env, DOCKER_CONTEXT: "local", DOCKER_TLS_VERIFY: "1", DOCKER_TLS: "1", DOCKER_CERT_PATH: "SENTINELA" };
  const input = dockerInput([risky]);
  const calls = [];
  const observed = collectTelemetry({ ...opts, env, dryRun: true, run(command, args, options) {
    if (command !== "docker") return opts.run(command, args, options);
    if (options.env.DOCKER_TLS_VERIFY || options.env.DOCKER_TLS || options.env.DOCKER_CERT_PATH) throw new Error("Sem certificado");
    calls.push([args[0], options.env.DOCKER_HOST]);
    if (args[0] === "context") return "unix:///example.sock";
    return args[0] === "ps" ? input.docker : input.docker_inspect;
  } });
  assert.deepEqual(calls, [["context", undefined], ["ps", "unix:///example.sock"], ["inspect", "unix:///example.sock"]]);
  assert.equal(observed.sources.docker.status, "ok");
  assert.equal(env.DOCKER_TLS_VERIFY, "1");
});

test("Docker mantém socket e pipe locais fixos nas duas consultas", (t) => {
  const { opts } = liveCollection(t, { held: false });
  const input = dockerInput([risky]);
  for (const endpoint of ["unix:///tmp/example.sock", "npipe:////./pipe/engine"]) {
    for (const env of [{ DOCKER_HOST: endpoint }, { DOCKER_HOST: " " + endpoint + " " },
      { DOCKER_HOST: endpoint.split(":")[0] + "://" }, {}, { DOCKER_CONTEXT: "local" }]) {
      const calls = [];
      const observed = collectTelemetry({ ...opts, env: { ...opts.env, ...env }, run(command, args, options) {
        if (command !== "docker") return opts.run(command, args, options);
        calls.push([args[0], options.env.DOCKER_HOST, options.env.DOCKER_CONTEXT]);
        if (args[0] === "context") return endpoint + "\n";
        return args[0] === "ps" ? input.docker : input.docker_inspect;
      } });
      assert.deepEqual(calls, [["context", env.DOCKER_HOST, env.DOCKER_CONTEXT], ["ps", endpoint, ""], ["inspect", endpoint, ""]]);
      assert.equal(observed.sources.docker.status, "ok");
      assert.equal(observed.host.containers_running, 1);
    }
  }
});

test("Docker tolera dez segundos de avanço e dead sem data não ganha idade", () => {
  for (const state of ["dead", "exited"]) {
    for (const delta of [10000, 10001, null]) {
      const input = dockerInput([{ state, marked: 1, policy: "always" }]);
      input.docker_inspect = input.docker_inspect.replace(iso(0), delta === null ? "0001-01-01T00:00:00Z" : new Date(ms + delta).toISOString());
      const valid = delta === 10000 || (state === "dead" && delta === null);
      const result = check(input);
      assert.equal(result.observed.sources.docker.status, valid ? "ok" : "partial");
      assert.equal(result.observed.host.containers.stopped_over_24h, 0);
      assert.deepEqual(rules(result), valid ? ["container_restart"] : []);
    }
  }
});

test("Docker reconhece cpuset como teto de CPU e mantém o aviso de memória", () => {
  const input = dockerInput([risky, { ...risky, memory: 0 }, risky]);
  input.docker_inspect = input.docker_inspect.split("\n").map((row, i) => row + "|" + ["0", "0-2,4", ""][i]).join("\n");
  const observed = observe(input);
  assert.equal(observed.sources.docker.status, "ok");
  assert.deepEqual(observed.host.containers.unlimited,
    [{ id: "000000000002", code: "memory" }, { id: "000000000003", code: "cpu" }]);
});

test("Docker conta exited e dead só após 24 h, emite um alerta a partir de cinco, mesmo sem label", () => {
  const rows = [...Array(4).fill(stopped), { ...stopped, age: 1440 }, { state: "created", age: 2000 }];
  assert.deepEqual(rules(check(dockerInput(rows))), []);
  rows.push({ ...stopped, state: "dead" });
  for (const count of [5, 6]) {
    const result = check(dockerInput(rows));
    assert.deepEqual(rules(result), ["containers_stopped"]);
    assert.equal(result.alerts[0].count, count);
    assert.equal(result.alerts[0].autonomy_action, "p02");
    assert.equal(result.observed.host.containers.marked, 0);
    rows.push(stopped);
  }
});

test("Docker só acusa reinício e falta de teto nos marcados e aceita quota positiva", (t) => {
  const { stateFile } = files(t);
  const observed = observe(dockerInput([
    { ...risky, marked: 0, memory: 0 }, { ...risky, state: "exited", policy: "always" }, risky,
    { marked: 1, policy: "on-failure", memory: 0 }, { marked: 1, cpus: 0, quota: 10 },
    { marked: 1, cpus: 0, quota: -1, memory: 0 }, { marked: 1, state: "created", memory: 0 },
  ]));
  const result = runWatchdog({ observed, stateFile });
  const before = readFileSync(stateFile);
  const report = optimizerReport({ profile: {}, watchdogFile: stateFile, now: () => ago(-20) });
  assert.equal(report.status, "attention");
  assert.deepEqual(report.containers, { running: 5, inspected: 7, marked: 6, skipped: 0, stopped_over_24h: 0 });
  assert.deepEqual(report.bottlenecks, result.alerts.map(({ rule_id, target_id, code, reasons, autonomy_action }) =>
    ({ rule_id, target_id, ...(reasons ? { reasons } : { code }), autonomy_action })));
  assert.deepEqual(result.alerts.map((a) => [a.rule_id, a.target_id, a.code]), [
    ["container_restart", "000000000002", "always"], ["container_risk", "000000000003", undefined],
    ["container_unlimited", "000000000004", "memory"],
    ["container_unlimited", "000000000006", "memory_cpu"],
  ]);
  assert.deepEqual(readFileSync(stateFile), before);
  observed.host.containers.restart.push({ id: "SENTINELA", code: "always" }, { id: "000000000003", code: "SENTINELA" });
  observed.host.containers.marked = "SENTINELA";
  assert.doesNotMatch(JSON.stringify(savedReport(stateFile, { observed })), /SENTINELA/);
});

test("Docker usa 24 h por condição, mantém o aviso em lacuna e rearma após resolução confirmada", (t) => {
  const { stateFile } = files(t);
  const input = dockerInput([risky, ...Array(5).fill(stopped)]);
  const run = (min, data = input) => runWatchdog({ stateFile, observed: collectTelemetry({ input: data, now: () => ago(-min) }) });
  const expected = ["containers_stopped", "container_risk"];
  assert.deepEqual(rules(run(0)), expected);
  assert.equal(run(30, { ...input, docker_inspect: "" }).status, "degraded");
  assert.equal(runWatchdog({ stateFile, now: iso(-45) }).alert_count, 0);
  for (const minute of [60, 1439]) assert.equal(run(minute).suppressed_count, 2);
  const report = optimizerReport({ profile: {}, watchdogFile: stateFile, now: () => ago(-1439) });
  assert.equal(report.bottlenecks[0].count, 5);
  assert.deepEqual(rules(run(1440)), expected);
  assert.equal(run(1441, clean()).alert_count, 0);
  assert.deepEqual(rules(run(1442)), expected);
});

test("Docker e idle_worktrees renovam avisos em horários independentes e o Otimizador preserva ambos", (t) => {
  const { stateFile, input, trees, run } = idleRounds(t);
  const { docker, docker_inspect } = dockerInput([risky, ...Array(5).fill(stopped)]);
  Object.assign(input, { docker, docker_inspect });
  const containers = ["containers_stopped", "container_risk"];
  const both = [...containers, "idle_worktrees"];
  assert.deepEqual(rules(run(0)), both);
  for (const tree of trees) tree.lastActivityAt++;
  assert.deepEqual(rules(run(60)), ["idle_worktrees"]);
  assert.deepEqual(rules(run(1439)), []);
  const before = readFileSync(stateFile);
  const report = optimizerReport({ profile: {}, watchdogFile: stateFile, now: () => ago(-1439) });
  assert.deepEqual(report.bottlenecks.map((a) => a.rule_id), both);
  assert.deepEqual(readFileSync(stateFile), before);
  assert.deepEqual(rules(run(1440)), containers);
  assert.deepEqual(rules(run(1499)), []);
  assert.deepEqual(rules(run(1500)), ["idle_worktrees"]);
});

test("Docker preserva a contagem e os achados se faltar uma linha ou uma data confiável", () => {
  const input = dockerInput([risky, {}, stopped]);
  const rows = input.docker_inspect.split("\n");
  for (const last of ["", rows[2].replace(iso(stopped.age), "0001-01-01T00:00:00Z"), rows[2].replace(iso(stopped.age), "1")]) {
    const result = check({ ...input, docker_inspect: [rows[0], rows[1], last].join("\n") });
    assert.deepEqual(rules(result), ["container_risk"]);
    assert.equal(result.observed.sources.docker.status, "partial");
    assert.equal(result.observed.host.containers_running, 2);
    assert.equal(result.observed.host.containers.skipped, 1);
    assert.equal(result.observed.host.containers.stopped_over_24h, 0);
  }
});

test("Docker limita a inspeção em lote, protege a pasta e omite conteúdo mesmo em erro parcial", (t) => {
  const { opts } = liveCollection(t, { held: false, platform: "win32" });
  const input = dockerInput(Array(129).fill({}));
  for (const error of [null, "ETIMEDOUT", "missing", "invalid"]) {
    const calls = [];
    const observed = collectTelemetry({ ...opts, run(command, args, options) {
      if (command !== "docker") return opts.run(command, args, options);
      if (args[0] === "context") return "npipe:////./pipe/engine";
      calls.push({ args, options });
      if (args[0] === "ps") return input.docker;
      const rows = input.docker_inspect.split("\n").reverse().slice(0, 128);
      if (!error) return rows.join("\n");
      rows.pop();
      if (error === "invalid") return rows.join("\n") + "\nSENTINELA";
      throw Object.assign(new Error("SENTINELA"), { code: error, stdout: rows.join("\n"), stderr: "SENTINELA" });
    } });
    assert.equal(calls.length, 2);
    const { args, options } = calls[1];
    assert.deepEqual(args.slice(0, 4), ["inspect", "--type", "container", "--format"]);
    assert.equal(args[4], '{{.Id}}|{{.State.Status}}|{{.State.FinishedAt}}|{{if index .Config.Labels "run_id"}}1{{else}}0{{end}}|' +
      "{{.HostConfig.RestartPolicy.Name}}|{{.HostConfig.Memory}}|{{.HostConfig.NanoCpus}}|{{.HostConfig.CpuQuota}}|{{.HostConfig.CpusetCpus}}");
    assert.equal(args.length, 5 + 128);
    assert.equal(options.cwd, path.dirname(process.execPath));
    assert.equal(options.timeout, 5000);
    assert.equal(observed.host.containers_running, 129);
    assert.equal(observed.host.containers.inspected, error ? 127 : 128);
    assert.equal(observed.host.containers.skipped, error ? 2 : 1);
    assert.deepEqual(observed.sources.docker, { status: "partial", code: !error ? "container_limit" :
      error === "ETIMEDOUT" ? error : "inspect_failed" });
    const report = savedReport(files(t).stateFile, { observed }, { now: opts.now });
    assert.equal(report.status, "degraded");
    assert.equal(report.containers.skipped, error ? 2 : 1);
    assert.doesNotMatch(JSON.stringify([report, observed]), /SENTINELA|a{52}/);
  }
});

test("Docker só é opcional com binário ausente ou daemon parado", (t) => {
  const { stateFile } = files(t);
  for (const [output, expected] of [
    [{ code: "ENOENT" }, "healthy"], [{ stderr: "Cannot connect to the Docker daemon" }, "healthy"],
    [{ stderr: "failed to connect to the docker API at npipe:...: O sistema não pode encontrar o arquivo especificado." }, "healthy"],
    [{ stderr: "failed to connect to the docker API at unix:...: connect: no such file or directory" }, "healthy"],
    [{ stderr: "error during connect: daemon indisponível" }, "healthy"],
    [{ stderr: "error during connect: Acesso negado." }, "degraded"],
    [{ code: "ENOBUFS", stderr: "failed to connect to the docker API" }, "degraded"],
    [{ code: "EACCES" }, "degraded"], [{ code: "ENOBUFS" }, "degraded"],
    [{ stderr: "permission denied: cannot connect to the Docker daemon" }, "degraded"],
    ["{}", "degraded"], ["{", "degraded"],
  ]) {
    const { opts } = liveCollection(t, { held: false });
    const observed = collectTelemetry({ ...opts, dryRun: true, run(command, ...args) {
      if (command !== "docker") return opts.run(command, ...args);
      if (args[0][0] === "context") return "unix:///tmp/example.sock";
      if (typeof output === "string") return output;
      throw Object.assign(new Error("SENTINELA"), output);
    } });
    const report = savedReport(stateFile, { observed }, { now: opts.now });
    assert.equal(report.status, expected, JSON.stringify(output));
    assert.doesNotMatch(JSON.stringify(report), /SENTINELA|permission denied/);
  }
});

test("três leituras inválidas do Docker após sucesso avisam, indisponibilidade normal não", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  const run = () => runWatchdog({ stateFile, observed: observe(input) });
  assert.equal(run().status, "clean");
  delete input.docker;
  for (let i = 0; i < 3; i++) assert.equal(run().status, "clean");
  input.docker = "{}";
  assert.equal(run().status, "degraded");
  assert.equal(run().status, "degraded");
  const result = run();
  assert.deepEqual(rules(result), ["collector_degraded"]);
  assert.equal(result.alerts[0].target_id, "docker");
  for (const minute of [60, 1439, 1440]) {
    const res = runWatchdog({ stateFile, observed: observe(input), now: iso(-minute) });
    assert.deepEqual(rules(res), minute === 1440 ? ["collector_degraded"] : []);
  }
});

test("capacidade alta aparece no resumo mesmo com status saudável", (t) => {
  const { stateFile } = files(t);
  const observed = observe(clean());
  observed.host.cpu_percent = 97;
  const report = savedReport(stateFile, { observed });
  assert.equal(report.status, "healthy");
  assert.match(report.summary_line, /capacity=high/);
});

test("silêncio do worker é medido na coleta, inclusive com ferramenta ativa", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  bot(input, "test", [agent("active", 12), agent("busy", 39, { toolName: "tool" }),
    agent("late", 25), agent("late-busy", 50, { toolName: "tool" })]);
  for (const age of [0, 15, 20]) {
    const report = savedReport(stateFile, { observed: observe(input) }, { now: () => ago(-age) });
    assert.deepEqual(report.silent_waits.map((a) => a.target_id), ["late", "late-busy"]);
  }
});

test("coleta de leitura não mascara Vigia sem coleta nem datas futuras", (t) => {
  const { stateFile } = files(t);
  for (const [collected_at, last_checked_at, expected] of [
    [iso(45), iso(0), "healthy"], [iso(46), iso(0), "attention"], [undefined, iso(0), "attention"],
    [iso(-1), iso(0), "degraded"], [iso(0), iso(-1), "degraded"],
  ]) {
    const observed = { ...check(clean()).observed, collected_at };
    let calls = 0;
    const report = savedReport(stateFile, { observed, last_checked_at }, { collect() { calls++; return observe(clean()); } });
    assert.equal(calls, collected_at === iso(0) ? 0 : 1);
    assert.equal(report.status, expected);
    assert.equal(report.bottlenecks.some((a) => a.rule_id === "watcher_stalled"), expected === "attention");
  }
});

test("falha conserva data para a diária e só exige atenção até 24 h", (t) => {
  const { stateFile } = files(t);
  for (const age of [1440, 1441]) {
    const input = clean();
    const mainAgent = { state: "done", outcome: "failure", stateStartedAt: ago(age) };
    bot(input, "test", [agent("old", age, { state: "done", mainAgent })]);
    input.reads.old = { result: { entries: [] } };
    const report = savedReport(stateFile, { observed: observe(input) });
    assert.deepEqual(report.bottlenecks, [{ rule_id: "agent_failed", target_id: "old", failed_at: ago(age) }]);
    assert.equal(report.status, age === 1440 ? "attention" : "healthy");
    assert.ok(report.summary_line.includes("bottlenecks=" + (age === 1440 ? 1 : 0)));
  }
  const observed = observe(clean());
  observed.orca.agents.push({ id: "old", state: "done" });
  assert.equal(savedReport(stateFile, { observed }).status, "attention");
});

test("calibração ignora lacuna isolada, limita a janela e calcula p95 pelo posto superior", (t) => {
  const { stateFile } = files(t);
  const history = Array.from({ length: 96 }, (_, i) => ({ cpu_percent: i, ram_percent: i }));
  const report = () => savedReport(stateFile, { observed_history: history });
  history.unshift({ cpu_percent: 100, heavy_running: 1 });
  assert.equal(report().calibration.samples, 96);
  assert.equal(report().calibration.cpu_p95, 91);
  assert.equal(report().calibration.suggestion, "keep");
  history[1] = {};
  assert.equal(report().calibration.samples, 95);
  assert.equal(report().status, "healthy");
  history.fill({});
  assert.equal(report().sources.history.status, "partial");
  assert.equal(report().status, "degraded");
  assert.equal(savedReport(stateFile, { observed_history: {} }).sources.history.status, "partial");
});

test("fila retida não reduz reserva, inclusive no histórico antigo e com hold já recuperado", (t) => {
  const { stateFile } = files(t);
  const row = { cpu_percent: 40, ram_percent: 40, heavy_running: 0, heavy_queued: 1, capacity: "held" };
  for (const sample of [row, { ...row, capacity_high: false }]) {
    const report = savedReport(stateFile, { observed_history: Array(48).fill(sample) });
    assert.equal(report.calibration.suggestion, "keep");
    assert.equal(report.status, "healthy");
  }
  const observed = observe(clean());
  observed.host.capacity = "held";
  observed.host.holds = [{ id: "a", status: "active", reason: "manual" },
    { id: "b", status: "recovered", reason: "capacity_high", waiting: [] }];
  runWatchdog({ stateFile, observed });
  assert.equal(readJson(stateFile).observed_history.at(-1).capacity_high, false);
});

test("cada motivo de hold preserva held sobre high, só capacity_high calibra a base", (t) => {
  const { stateFile } = files(t);
  for (const reason of ["manual", "disk_low", "worktree_limit", "capacity_high"]) {
    const input = clean();
    input.samples[1].ram = 85;
    input.host_state = { jobs: [], holds: [{ id: "h", reason, resource: { metric: "ram" }, status: "active", created_at: iso(1),
      expires_at: iso(-5), waiting: [] }] };
    const observed = observe(input);
    assert.equal(observed.host.capacity, "held");
    const report = savedReport(stateFile, { observed, observed_history: Array(47).fill({ cpu_percent: 40 }) });
    assert.equal(report.capacity.state, "held");
    assert.equal(report.status, "attention");
    runWatchdog({ stateFile, observed });
    const calibrated = savedReport(stateFile, { observed_history: readJson(stateFile).observed_history });
    const high = reason === "capacity_high";
    assert.equal(calibrated.calibration.suggestion, high ? "review_baseline" : "keep", reason);
    assert.equal(calibrated.calibration.held_percent, high ? 100 : 0);
    assert.equal(calibrated.status, high ? "attention" : "healthy");
  }
});

test("gatilhos isolados de reserva e revisão controlam sugestão e status", (t) => {
  const { stateFile } = files(t);
  for (const [cpu_percent, ram_percent, heavy_running, heavy_queued, held, expected] of [
    [96, 40, 1, 0, false, "reserve_more"], [40, 96, 1, 0, false, "reserve_more"],
    [96, 96, 0, 0, false, "keep"], [95, 95, 1, 0, false, "keep"],
    [40, 40, 1, 0, true, "keep"], [40, 40, 0, 0, true, "review_baseline"],
    [59, 59, 0, 1, false, "reserve_less"], [60, 59, 0, 1, false, "keep"],
    [59, 60, 0, 1, false, "keep"], [59, 59, 0, 0, false, "keep"],
  ]) {
    const row = { cpu_percent, ram_percent, heavy_running, heavy_queued, capacity: held ? "held" : "open", capacity_high: held };
    const report = savedReport(stateFile, { observed_history: Array(48).fill(row) });
    assert.equal(report.calibration.suggestion, expected, JSON.stringify(row));
    assert.equal(report.status, expected === "keep" ? "healthy" : "attention");
  }
});

test("saída de worker e holds entram sozinhos em espera silenciosa, com filtro de alvo", (t) => {
  const { stateFile } = files(t);
  for (const rule of ["worker_exited", "hold_expired", "hold_recovered"]) {
    const observed = observe(clean());
    if (rule === "worker_exited") observed.orca.exited_workers = ["bad/path"];
    else observed.host.holds = [{ id: "h", status: rule.slice(5), waiting: [{ id: "w" }] }];
    const report = savedReport(stateFile, { observed });
    assert.equal(report.status, "attention");
    assert.deepEqual(report.silent_waits, [{ rule_id: rule, target_id: rule === "worker_exited" ? null : "h/w" }]);
  }
});

test("memória vazia e ID alternativo inclusive no alerta de disco", (t) => {
  const { dir, stateFile } = files(t);
  const id = "Teste (A)";
  const profile = { organizations: [{ projects: [{}, { id, repo_path: dir }] }] };
  const report = savedReport(stateFile, {}, { profile });
  assert.equal(report.memory[0].status, "empty");
  assert.equal(report.memory[0].files_scanned, 0);
  assert.equal(report.status, "healthy");
  const observed = observe({ ...clean(), disks: { [id]: 1 } }, profile);
  assert.equal(observed.host.disks[0].project_id, id);
  assert.equal(runWatchdog({ observed }).alerts[0].target_id, id);
  const low = savedReport(stateFile, { observed }, { profile });
  assert.equal(low.memory[0].project_id, "org-0-project-1");
  assert.equal(low.bottlenecks[0].target_id, "org-0-project-1");
  observed.host.disks[0].project_id = "org-0-project-1";
  assert.equal(savedReport(stateFile, { observed }, { profile }).bottlenecks[0].target_id, "org-0-project-1");
});

test("Git na verificação de memória tem prazo e diretório seguro no Windows", (t) => {
  const { dir } = files(t);
  const roles = path.join(dir, ".aihaus/memory/roles");
  mkdirSync(roles, { recursive: true });
  mkdirSync(path.join(dir, ".git"));
  writeFileSync(path.join(dir, "a"), "");
  writeFileSync(path.join(roles, "a.md"), "source: a@abc1234");
  let calls = 0;
  scanMemory({ repoDir: dir, run(command, args, options) {
    calls++;
    assert.equal(command, "git");
    assert.deepEqual(args.slice(0, 2), ["-C", dir]);
    assert.ok(options.timeout > 0);
    if (process.platform === "win32") assert.equal(options.cwd, path.dirname(process.execPath));
    return { status: 0, stdout: "" };
  } });
  assert.equal(calls, 1);
});

test("memória limita a linha a 4 KiB sem perder conflitos nas demais", (t) => {
  const { dir, stateFile } = files(t);
  const roles = path.join(dir, ".aihaus/memory/roles");
  mkdirSync(roles, { recursive: true });
  const profile = { organizations: [{ projects: [{ id: "p", repo_path: dir }] }] };
  const report = (line) => {
    writeFileSync(path.join(roles, "a.md"), ["- [r-1] um", line, "- [r-1] dois"].join("\n"));
    return savedReport(stateFile, {}, { profile });
  };
  assert.equal(report("á".repeat(2048)).sources.memory.status, "ok");
  for (const line of ["á".repeat(2048) + "x", "- " + "(".repeat(8192), "source:".repeat(2000)]) {
    const result = report(line);
    assert.equal(result.sources.memory.status, "partial");
    assert.equal(result.memory[0].summary.conflicts, 1);
    assert.equal(result.status, "degraded");
  }
});

test("memory-prune direto lê linhas longas, inclusive da organização, e mantém a saída do precheck", (t) => {
  const { dir } = files(t);
  const roles = path.join(dir, ".aihaus/memory/roles");
  mkdirSync(roles, { recursive: true });
  const line = "- [r-1] " + "a".repeat(5000);
  writeFileSync(path.join(dir, "org.md"), line);
  const file = path.join(roles, "role.md");
  const cli = (...args) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../bin/aihaus-studio.mjs"),
    "memory-prune", "--repo", dir, "--org-dir", dir, ...args], { encoding: "utf8", timeout: 20000 });
  writeFileSync(file, line);
  const clean = cli();
  assert.equal(clean.status, 0);
  assert.equal(cli("--precheck").status, 1);
  assert.equal("partial" in JSON.parse(clean.stdout), false);
  assert.equal("unverified_sources" in JSON.parse(clean.stdout).summary, false);
  writeFileSync(file, line + "b");
  assert.equal(cli().status, 4);
  assert.equal(cli("--precheck").status, 0);
});

test("cada par arquivo e commit é conferido uma vez e só o relatório limita o prazo total", (t) => {
  const { dir } = files(t);
  const roles = path.join(dir, ".aihaus/memory/roles");
  mkdirSync(roles, { recursive: true });
  mkdirSync(path.join(dir, ".git"));
  for (const file of ["a", "b"]) writeFileSync(path.join(dir, file), "");
  const lines = Array.from({ length: 140 }, (_, i) => ["source: a@abc1234", "source: b@abc1234", "source: b@def1234"][i % 3]);
  writeFileSync(path.join(roles, "role.md"), lines.join("\n"));
  for (const report of [false, true]) {
    let elapsed = 0;
    const scan = scanMemory({ repoDir: dir, report, clock: () => elapsed, run() {
      elapsed += 3000;
      return { status: 0, stdout: "" };
    } });
    assert.equal(elapsed, report ? 6000 : 9000);
    assert.equal(scan.status, report ? "partial" : "healthy");
    if (report) assert.equal(scan.budget_only, true);
  }
  const stale = scanMemory({ repoDir: dir, report: true, run: () => ({ status: 128, stderr: "fatal: bad revision" }) });
  assert.equal(stale.status, "needs_prune");
  assert.equal(stale.partial, false);
  assert.equal(stale.summary.stale_sources, 140);
});

for (const long of [false, true]) {
  test("Otimizador com prazo do Git esgotado " + (long ? "e linha longa degrada" : "pede atenção"), (t) => {
    const { dir, stateFile } = files(t);
    const roles = path.join(dir, ".aihaus/memory/roles");
    mkdirSync(roles, { recursive: true });
    const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 10000 }).trim();
    git("init", "-q");
    git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "test");
    const head = git("rev-parse", "HEAD");
    writeFileSync(path.join(dir, "a"), "");
    writeFileSync(path.join(roles, "role.md"), ["source: a@" + head, "source: a@" + head.slice(0, 12),
      long ? "x".repeat(4097) : ""].join("\n"));
    let elapsed = 0;
    t.mock.method(performance, "now", () => elapsed += 5000);
    const profile = { organizations: [{ projects: [{ id: "p", repo_path: dir }] }] };
    const result = savedReport(stateFile, {}, { profile });
    assert.equal(result.memory[0].summary.unverified_sources, 1);
    assert.deepEqual(result.sources.memory, long ? { status: "partial" } : { status: "partial", code: "git_budget" });
    assert.equal(result.status, long ? "degraded" : "attention");
  });
}

test("Git compartilha 5 s por projeto e falha não inventa commit obsoleto nem apaga achados", (t) => {
  const { dir, stateFile } = files(t);
  const roles = path.join(dir, ".aihaus/memory/roles");
  mkdirSync(roles, { recursive: true });
  mkdirSync(path.join(dir, ".git"));
  writeFileSync(path.join(dir, "a"), "");
  const source = "source: a@abc1234";
  for (const file of ["a.md", "b.md"]) writeFileSync(path.join(roles, file), [source, "source: a@def1234"].join("\n"));
  let elapsed = 0;
  const timeouts = [];
  const scan = scanMemory({ repoDir: dir, report: true, clock: () => elapsed, run(command, args, options) {
    timeouts.push(options.timeout);
    elapsed += 2500;
    return { error: { code: elapsed === 2500 ? "ENOENT" : "ETIMEDOUT" }, status: null };
  } });
  assert.deepEqual(timeouts, [5000, 2500]);
  assert.equal(scan.partial, true);
  assert.equal(scan.summary.stale_sources, 0);
  assert.equal(scan.summary.unverified_sources, 4);
  const cli = (...extra) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../bin/aihaus-studio.mjs"),
    "memory-prune", "--repo", dir, ...extra], { encoding: "utf8", timeout: 20000, env: { ...process.env, PATH: dir } });
  assert.equal(cli().status, 3);
  assert.equal(cli("--precheck").status, 0);
  writeFileSync(path.join(roles, "a.md"), ["- [r-1] um", "- [r-1] dois", source, "expira: 2000-01-01"].join("\n"));
  assert.equal(cli().status, 4);
  const profile = { organizations: [{ projects: [{ id: "p", repo_path: dir }] }] };
  const result = savedReport(stateFile, {}, { profile });
  assert.equal(result.sources.memory.status, "partial");
  assert.equal(result.memory[0].summary.conflicts, 1);
  assert.equal(result.memory[0].summary.expired_exceptions, 1);
  assert.equal(result.memory[0].summary.unverified_sources, 3);
  assert.equal(result.status, "degraded");
});

test("teto de 256 KiB por memória ou spec mantém os demais arquivos", (t) => {
  const { dir, stateFile } = files(t);
  const roles = path.join(dir, ".aihaus/memory/roles");
  const specDir = path.join(dir, "specs");
  mkdirSync(roles, { recursive: true });
  mkdirSync(specDir);
  const profile = { organizations: [{ projects: [{ id: "test", repo_path: dir }] }] };
  const report = () => savedReport(stateFile, {}, { profile, specDir });
  const exact = ("á".repeat(2047) + "x\n").repeat(64);
  writeFileSync(path.join(roles, "a.md"), exact);
  assert.equal(report().status, "healthy");
  writeFileSync(path.join(roles, "a.md"), "expira: 2000-01-01");
  assert.equal(report().status, "attention");
  writeFileSync(path.join(roles, "a.md"), "ok");
  writeFileSync(path.join(specDir, "a.md"), exact);
  assert.equal(report().status, "attention");
  for (const [key, folder] of [["specs", specDir], ["memory", roles]]) {
    writeFileSync(path.join(folder, "SENTINELA.md"), exact + "x");
    const result = report();
    assert.equal(result.sources[key].status, "partial");
    assert.equal(result.status, "degraded");
    assert.equal(result.memory[0].files_scanned, 1);
    assert.equal(result.specs.checked, 1);
    assert.doesNotMatch(JSON.stringify(result), /SENTINELA|watch test/);
    rmSync(path.join(folder, "SENTINELA.md"));
  }
});

test("Otimizador mantém os gargalos e aponta o campo do perfil inválido", (t) => {
  const { stateFile, run } = idleRounds(t);
  run(0);
  const state = readJson(stateFile);
  state.capacity_watch = { pipelines: [{ pipeline_id: "deploy", environment: "prod", status: "Failed" }] };
  writeJsonAtomic(stateFile, state);
  const profile = { organizations: [{ needs_you_spoc: "pm_global" }] };
  const report = optimizerReport({ profile, watchdogFile: stateFile, now: () => ms, collect: () => null });
  assert.deepEqual(report.bottlenecks, [
    { rule_id: "pipeline_stage_failed", target_id: "deploy" },
    { rule_id: "idle_worktrees", target_id: "host" },
    { rule_id: "invalid_profile", target_id: "organizations[0].needs_you_spoc", code: "spoc_scope" },
  ]);
  assert.deepEqual(readJson(stateFile), state);
  const other = optimizerReport({ profile: { needsYouSpoc: "SENTINELA", autonomyPolicy: "SENTINELA" },
    watchdogFile: stateFile, now: () => ms, collect: () => null });
  assert.deepEqual(other.bottlenecks.filter((a) => a.rule_id === "invalid_profile"), [
    { rule_id: "invalid_profile", target_id: "profile", code: "spoc_name" },
    { rule_id: "invalid_profile", target_id: "profile", code: "policy_name" },
  ]);
  assert.doesNotMatch(JSON.stringify(other), /SENTINELA/);
});

test("Otimizador inclui idle_worktrees logo após o aviso sem consumir o histórico", (t) => {
  const { stateFile, run } = idleRounds(t);
  assert.deepEqual(rules(run(0)), ["idle_worktrees"]);
  const saved = readJson(stateFile);
  for (const elapsed of [5, 20]) {
    const report = optimizerReport({ profile: {}, watchdogFile: stateFile, now: () => ago(-elapsed), collect: () => null });
    assert.equal(report.parallelism.worktrees.idle, 3);
    assert.equal(report.status, "attention");
    assert.deepEqual(report.bottlenecks, [{ rule_id: "idle_worktrees", target_id: "host" }]);
  }
  assert.deepEqual(readJson(stateFile), saved);
  assert.deepEqual(rules(run(21)), []);
});

test("Otimizador recupera waiting_item quando o último lembrete vence após a amostra", (t) => {
  const { stateFile } = files(t);
  const input = clean();
  bot(input, "sample", [], [{ ...waitingItem, links: [
    { ...reminder, wakesAt: ago(-125) }, { ...reminder, wakesAt: ago(-122) },
  ] }]);
  automation(input, { by: ago(-125) });
  const observed = collectTelemetry({ input, now: () => ago(-120) });
  assert.deepEqual(rules(runWatchdog({ stateFile, observed })), []);
  const report = (elapsed) => optimizerReport({ profile: {}, watchdogFile: stateFile, now: () => ago(-elapsed), collect: () => null });
  assert.equal(report(124).status, "healthy");
  for (const elapsed of [125, 135]) {
    assert.deepEqual(report(elapsed).silent_waits, [{ rule_id: "waiting_item", target_id: "item", since: waitingItem.wait.at }]);
  }
});

test("Otimizador reaproveita até 20 min, não duplica falha e acusa Vigia parado após 45 min", (t) => {
  const { stateFile, host } = files(t);
  const input = clean();
  const observed = check(input).observed;
  observed.sources.orca = { status: "error", consecutive_failures: 2, last_ok_at: iso(30) };
  observed.collected_at = iso(20);
  writeJsonAtomic(stateFile, { observed, last_checked_at: iso(45) });
  let calls = 0;
  const opts = { profile: {}, stateFile: host, watchdogFile: stateFile, now: () => ms, collect(options) {
    calls++;
    assert.equal(options.dryRun, true);
    return observe(input);
  } };
  const cached = optimizerReport(opts);
  assert.equal(calls, 0);
  assert.equal(cached.status, "degraded");
  assert.deepEqual(cached.bottlenecks, []);
  observed.collected_at = iso(20.01);
  writeJsonAtomic(stateFile, { observed, last_checked_at: iso(46) });
  const report = optimizerReport(opts);
  assert.equal(calls, 1);
  assert.equal(report.status, "attention");
  assert.deepEqual(report.bottlenecks, [{ rule_id: "watcher_stalled", elapsed_minutes: 46 }]);
  assert.equal(existsSync(host), false);
  writeFileSync(stateFile, "{");
  const broken = optimizerReport({ ...opts, collect() { throw new Error("SENTINELA"); } });
  assert.equal(broken.status, "degraded");
  assert.equal(broken.sources.watchdog.status, "error");
  assert.equal(broken.capacity.cpu_percent, null);
  assert.equal(broken.parallelism.heavy.running, null);
  assert.equal(readFileSync(stateFile, "utf8"), "{");
});

test("Otimizador separa as leituras da fila das 47 leituras ociosas de carga", (t) => {
  const { stateFile } = files(t);
  const idle = { cpu_percent: 70, heavy_queued: 0, queue_wait_minutes: 0 };
  const wait = { ...idle, heavy_queued: 1, queue_wait_minutes: 45 };
  const history = [...Array(47).fill(idle), wait];
  const report = () => savedReport(stateFile, { observed_history: history });
  const { calibration: c, status } = report();
  assert.equal(c.samples, 48);
  assert.equal(c.queue_wait_p95_min, 45);
  assert.equal(c.queue_wait_samples, 1);
  assert.equal(c.queue_wait_high, false);
  assert.equal(status, "healthy");
  idle.queue_wait_minutes = null;
  assert.equal(report().calibration.queue_wait_p95_min, 45);
  assert.equal(report().calibration.queue_wait_high, false);
  history.push({ heavy_queued: 1, queue_wait_minutes: 0 }, { heavy_queued: 0, queue_wait_minutes: 90 },
    { heavy_queued: 1, queue_wait_minutes: -1 }, { queue_wait_minutes: 80 }, { heavy_queued: 1 });
  assert.equal(report().calibration.queue_wait_samples, 2);
  history.splice(0, history.length, ...Array(47).fill(wait));
  assert.equal(report().calibration.queue_wait_high, false);
  history.push({ heavy_queued: 2, queue_wait_minutes: 45 });
  assert.equal(report().calibration.queue_wait_high, true);
  assert.equal(report().status, "attention");
  history.fill({ ...wait, queue_wait_minutes: 30 });
  assert.equal(report().calibration.queue_wait_high, false);
  history.fill({ ...wait, queue_wait_minutes: 30.006 });
  history.push(idle);
  assert.match(report().summary_line, /queue_p95_min=30\.01 queue_n=48 queue_high=true$/);
});

function queueReport(t) {
  const { stateFile, host, dir } = files(t);
  const repo = path.join(dir, "repo");
  const projects = [{ id: "a", repo_path: repo }];
  const profile = { organizations: [{ projects }] };
  const job = { lane: "heavy", project: "a", created_at: iso(45), status: "queued" };
  const groups = (jobs, row = {}) => {
    writeJsonAtomic(host, { jobs });
    const observed_history = [{ collected_at: iso(0), heavy_queued: 1, queue_wait_minutes: 45, ...row }];
    return savedReport(stateFile, { observed_history }, { stateFile: host, profile }).calibration.queue_wait_by_project
      .map(({ project_id, queue_wait_p95_min }) => [project_id, queue_wait_p95_min]);
  };
  return { job, projects, repo, groups };
}

test("Otimizador preserva a espera comprovada quando há cancelamentos sem hora de saída", (t) => {
  const { job, groups } = queueReport(t);
  const cancelled = { ...job, status: "cancelled", heartbeat_at: iso(-1) };
  const recent = { ...job, created_at: iso(12) };
  const two = { heavy_queued: 2 };
  assert.deepEqual(groups([cancelled, recent], two), [["a", 12], ["desconhecido", 45]]);
  assert.deepEqual(groups([job, { ...cancelled, created_at: iso(12), heartbeat_at: undefined }], two),
    [["a", 45], ["desconhecido", 12]]);
  assert.deepEqual(groups([cancelled]), [["desconhecido", 45]]);
  assert.deepEqual(groups([cancelled, recent], { heavy_queued: 3 }), [["desconhecido", 45]]);
  assert.deepEqual(groups([job, recent]), [["desconhecido", 45]]);
});

test("Otimizador limita os caminhos antes de identificar o projeto", (t) => {
  const { job, repo, groups } = queueReport(t);
  const long = repo + path.sep.repeat(5000);
  assert.deepEqual(groups([{ ...job, cwd: long }]), [["desconhecido", 45]]);
  assert.deepEqual(groups([{ ...job, project: long }]), [["desconhecido", 45]]);
});

test("Otimizador identifica o pedido uma vez para as 96 leituras", (t) => {
  const { stateFile, host, dir } = files(t);
  const project = path.join(dir, "repo", ".git");
  const projects = [{ id: "a", repo_path: path.dirname(project) }, { id: "b", repo_path: dir }];
  writeJsonAtomic(host, { jobs: [{ lane: "heavy", project, created_at: iso(45), status: "queued" }] });
  const observed_history = Array(96).fill({ collected_at: iso(0), heavy_queued: 1, queue_wait_minutes: 45 });
  const check = t.mock.method(path, "isAbsolute");
  const { calibration } = savedReport(stateFile, { observed_history }, { stateFile: host, profile: { organizations: [{ projects }] } });
  assert.equal(calibration.queue_wait_by_project[0].project_id, "a");
  assert.equal(check.mock.calls.filter((c) => c.arguments[0] === project).length, 1);
});

test("Otimizador confere raiz, pasta Git compartilhada e fichas internas", (t) => {
  const { job, repo, projects, groups } = queueReport(t);
  const child = path.join(repo, "interno");
  projects.push({ id: "b", repo_path: child });
  assert.deepEqual(groups([{ ...job, project: repo }]), [["a", 45]]);
  const common = { ...job, project: path.join(repo, ".git") };
  assert.deepEqual(groups([{ ...common, cwd: path.join(child, "src") }]), [["desconhecido", 45]]);
  assert.deepEqual(groups([{ ...common, cwd: path.join(repo, "interno-2") }]), [["a", 45]]);
  projects.push({ id: "c", repo_path: repo });
  assert.deepEqual(groups([common]), [["desconhecido", 45]]);
});

test("Otimizador detecta ID repetido mesmo em ficha sem raiz ou rejeitada", (t) => {
  const { job, projects, groups, repo } = queueReport(t);
  for (const extra of [{}, { repo_path: repo, max_worktrees: 0 }]) {
    projects[1] = { id: "a", ...extra };
    assert.deepEqual(groups([job]), [["desconhecido", 45]]);
    assert.deepEqual(groups([{ ...job, project: repo }]), [["desconhecido", 45]]);
  }
});

test("Otimizador separa o ID literal desconhecido dos pedidos sem dono", (t) => {
  const { job, projects, groups } = queueReport(t);
  projects[0].id = "desconhecido";
  assert.deepEqual(groups([{ ...job, project: "desconhecido" }, { ...job, created_at: iso(5) }], { heavy_queued: 2 }),
    [["org-0-project-0", 45], ["desconhecido", 5]]);
});

test("Otimizador respeita os limites da leitura e a margem de um segundo", (t) => {
  const { job, groups } = queueReport(t);
  const known = [["a", 45]];
  const unknown = [["desconhecido", 45]];
  const start = (delta) => ({ ...job, created_at: new Date(ago(45) + delta).toISOString() });
  assert.deepEqual(groups([start(-1000)]), known);
  assert.deepEqual(groups([start(-1001)]), unknown);
  assert.deepEqual(groups([start(1)]), unknown);
  assert.deepEqual(groups([job, { ...job, created_at: iso(-1) }]), known);
  assert.deepEqual(groups([job, { ...job, status: "completed", admitted_at: iso(0) }]), known);
  assert.deepEqual(groups([start(-1000), { ...job, created_at: iso(0) }], { heavy_queued: 2 }), unknown);
  assert.deepEqual(groups([start(-1000), { ...job, status: "completed", admitted_at: iso(0) }]), unknown);
  assert.deepEqual(groups([{ ...job, status: "completed", admitted_at: iso(46) }]), unknown);
  assert.deepEqual(groups([{ ...job, heartbeat_at: iso(46) }]), unknown);
  assert.deepEqual(groups([{ ...job, created_at: iso(44) }], { collected_at: iso(-1) }), unknown);
  assert.deepEqual(groups([job], { collected_at: "inválido" }), unknown);
});

test("Otimizador mede o pedido mais antigo por projeto na coleta, sem inferir pelo nome da pasta", (t) => {
  const { stateFile, host, dir } = files(t);
  const repo = path.join(dir, "repo");
  const other = path.join(dir, "outro");
  const profile = { organizations: [{ projects: [{ id: "a", repo_path: repo }, { id: "b", repo_path: other }] }] };
  const job = { lane: "heavy", status: "completed", created_at: iso(55), admitted_at: iso(5) };
  const jobs = [
    { ...job, project: "a", cwd: path.join(dir, "auxiliar") },
    { ...job, cwd: repo, created_at: iso(40) },
    { ...job, project: path.join(other, ".git"), created_at: iso(25), status: "queued", admitted_at: undefined },
    { ...job, project: "SENTINELA", cwd: path.join(dir, "a"), created_at: iso(20) },
    { ...job, project: "b", admitted_at: iso(10) },
    { ...job, project: "b", created_at: iso(9) },
    { ...job, lane: "default", project: "b" },
  ];
  const row = { collected_at: new Date(ago(10) + 8).toISOString(), heavy_queued: 4, queue_wait_minutes: 45, ram_percent: 70 };
  const report = () => savedReport(stateFile, { observed_history: [row] }, { stateFile: host, profile });
  const groups = () => report().calibration.queue_wait_by_project;
  const group = (project_id, queue_wait_p95_min) => ({ project_id, queue_wait_p95_min, queue_wait_samples: 1, queue_wait_high: false });
  writeJsonAtomic(host, { jobs });
  const before = readFileSync(host);
  assert.deepEqual(groups(), [group("a", 45), group("b", 15), group("desconhecido", 10)]);
  assert.deepEqual(readFileSync(host), before);
  assert.doesNotMatch(JSON.stringify(report()), /SENTINELA|watch test/);
  row.heavy_queued++;
  assert.deepEqual(groups(), [group("desconhecido", 45)]);
  row.heavy_queued--;
  row.queue_wait_minutes = 40;
  assert.deepEqual(groups(), [group("desconhecido", 40)]);
  row.queue_wait_minutes = 45;
  jobs[0].project = undefined;
  jobs[0].cwd = repo;
  jobs[2].cwd = repo;
  writeJsonAtomic(host, { jobs });
  assert.deepEqual(groups(), [group("a", 45), group("desconhecido", 15)]);
  profile.organizations[0].projects.push({ id: "a", repo_path: path.join(dir, "duplicado") });
  assert.deepEqual(groups(), [group("desconhecido", 45)]);
});

test("Otimizador exige 48 leituras do próprio projeto, mesmo com vários pedidos na fila", (t) => {
  const { stateFile, host, dir } = files(t);
  const profile = { organizations: [{ projects: [{ id: "a", repo_path: dir }, { id: "b", repo_path: path.join(dir, "b") }] }] };
  const job = { lane: "heavy", status: "queued", project: "a", created_at: iso(90) };
  writeJsonAtomic(host, { jobs: [job, { ...job, project: "b", created_at: iso(46) }, { ...job, project: "b", created_at: iso(45) }] });
  const observed_history = Array.from({ length: 48 }, (_, i) => ({
    collected_at: iso(i), heavy_queued: i === 47 ? 1 : i === 46 ? 2 : 3, queue_wait_minutes: 90 - i, ram_percent: 70,
  }));
  const c = savedReport(stateFile, { observed_history }, { stateFile: host, profile }).calibration;
  assert.deepEqual(c.queue_wait_by_project, [
    { project_id: "a", queue_wait_samples: 48, queue_wait_p95_min: 88, queue_wait_high: true },
    { project_id: "b", queue_wait_samples: 47, queue_wait_p95_min: 44, queue_wait_high: false },
  ]);
});

test("Otimizador preserva a espera sem atribuição com fila ausente, parcial ou danificada", (t) => {
  const { stateFile, host } = files(t);
  const row = { collected_at: iso(0), heavy_queued: 1, queue_wait_minutes: 45 };
  for (const data of [undefined, "{", "null", "{}", '{"jobs":[null,{}]}', '{"jobs":"x"}']) {
    if (data !== undefined) writeFileSync(host, data);
    const c = savedReport(stateFile, { observed_history: [row] }, { stateFile: host }).calibration;
    assert.deepEqual(c.queue_wait_by_project, [{ project_id: "desconhecido", queue_wait_samples: 1,
      queue_wait_p95_min: 45, queue_wait_high: false }]);
    if (data !== undefined) assert.equal(readFileSync(host, "utf8"), data);
    else assert.equal(existsSync(host), false);
  }
});

test("Otimizador calcula p95 e sugere sem aplicar, com pelo menos 48 amostras", (t) => {
  const { stateFile } = files(t);
  const row = { cpu_percent: 40, ram_percent: 50, capacity: "open", heavy_running: 0, heavy_queued: 1, queue_wait_minutes: 3 };
  const history = Array.from({ length: 47 }, () => ({ ...row }));
  const profile = { host_limits: { max_ram_percent: 90 } };
  const report = () => {
    writeJsonAtomic(stateFile, { last_checked_at: iso(0), observed: observe(clean()), observed_history: history });
    return optimizerReport({ profile, watchdogFile: stateFile, now: () => ms }).calibration;
  };
  assert.equal(report().suggestion, "keep");
  history.push({ ...row, cpu_percent: 95, heavy_running: 1, queue_wait_minutes: 30 });
  assert.deepEqual(report(), { samples: 48, cpu_p95: 40, ram_p95: 50, queue_wait_p95_min: 3, held_percent: 0, suggestion: "reserve_less",
    queue_wait_samples: 48, queue_wait_high: false, queue_wait_by_project: [
      { project_id: "desconhecido", queue_wait_samples: 48, queue_wait_p95_min: 3, queue_wait_high: false }] });
  Object.assign(history[0], { capacity: "held", capacity_high: true });
  assert.equal(report().suggestion, "review_baseline");
  assert.equal(report().held_percent, 100 / 48);
  history.at(-1).ram_percent = 96;
  assert.equal(report().suggestion, "reserve_more");
  history.pop();
  assert.equal(report().suggestion, "keep");
  for (const r of history) r.ram_percent = null;
  history.push({ ...history[1] });
  history[0].capacity = "open";
  history[0].capacity_high = false;
  assert.equal(report().ram_p95, null);
  assert.equal(report().suggestion, "keep");
  assert.deepEqual(profile, { host_limits: { max_ram_percent: 90 } });
});

test("Otimizador preserva os estados, compõe alertas, memória e specs sem expor conteúdo ou caminhos", (t) => {
  const { stateFile, dir, host } = files(t);
  const roles = path.join(dir, ".aihaus/memory/roles");
  const specDir = path.join(dir, "specs");
  mkdirSync(roles, { recursive: true });
  mkdirSync(specDir);
  writeFileSync(path.join(roles, "SENTINELA.md"), "SENTINELA expira: 2000-01-01");
  writeFileSync(path.join(specDir, "SENTINELA.md"), "C1 papel.md\nSENTINELA");
  writeFileSync(path.join(specDir, "ok.txt"), "C1 a.md\nC2 b.md\nC3 c.md\nC4 d.md\nworker_done: Lições novas");
  const profile = { organizations: [{ projects: [{ id: "Área um/sub", repo_path: dir },
    { id: "gone", repo_path: path.join(dir, "missing") }] }] };
  const input = clean();
  bot(input, "SENTINELA", [agent("slow", 31), agent("ask", 31, { state: "done" })],
    [{ uid: "x", status: "waiting", lastActivityAt: ago(241), title: "SENTINELA" }]);
  input.reads.ask = { result: { entries: [{ role: "assistant", text: "SENTINELA. Autoriza?" }] } };
  writeJsonAtomic(stateFile, { hygiene_watch: { worktrees: [{ run_id: "task", run_status: "done", exists: true, path: dir }] } });
  runWatchdog({ stateFile, observed: observe(input) });
  const opts = { profile, stateFile: host, watchdogFile: stateFile, specDir, now: () => ms };
  const before = readFileSync(stateFile);
  const result = optimizerReport(opts);
  assert.deepEqual(readFileSync(stateFile), before);
  assert.equal(result.status, "degraded");
  assert.equal(result.sources.memory.status, "partial");
  assert.equal(result.memory[0].project_id, "Área um/sub");
  assert.equal(result.memory[0].summary.expired_exceptions, 1);
  assert.equal(result.memory[1].status, "unavailable");
  assert.equal(result.memory[1].summary, null);
  assert.equal(result.specs.checked, 2);
  assert.deepEqual(result.specs.failed[0].missing, ["C2", "C3", "C4", "lessons"]);
  assert.deepEqual(result.silent_waits.map((a) => a.rule_id), ["worker_silent", "waiting_item", "decision_candidate"]);
  assert.deepEqual(result.bottlenecks, [{ rule_id: "orphan_worktree", target_id: "task" }]);
  assert.doesNotMatch(JSON.stringify(result), /SENTINELA|Autoriza|watch test|\.md/);
  const absent = optimizerReport({ ...opts, specDir: path.join(dir, "missing") });
  assert.equal(absent.specs, null);
  assert.equal(absent.sources.specs.status, "unavailable");
});

test("CLI optimizer-report só grava saída nova separada, inclusive com alias de pasta e --summary", (t) => {
  const { stateFile, dir, host } = files(t);
  const profile = path.join(dir, "profile.json");
  const out = path.join(dir, "report.json");
  const memory = path.join(dir, ".aihaus/memory");
  mkdirSync(memory, { recursive: true });
  const link = path.join(dir, "alias");
  mkdirSync(path.join(dir, "core"));
  symlinkSync(memory, link, process.platform === "win32" ? "junction" : "dir");
  writeJsonAtomic(profile, { host_limits: { state_file: "private.json" } });
  const now = new Date().toISOString();
  const observed = { ...observe(clean()), collected_at: now };
  writeJsonAtomic(stateFile, { last_checked_at: now, observed });
  const cli = (status, ...extra) => {
    const r = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../bin/aihaus-studio.mjs"),
      "optimizer-report", "--profile", profile, "--state-file", stateFile, ...extra], { encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, status, r.stderr + r.stdout);
    assert.doesNotMatch(r.stdout + r.stderr, /watch test/);
    return r.stdout.trim();
  };
  const hashes = () => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => [e.name, createHash("sha256").update(readFileSync(path.join(e.parentPath, e.name))).digest("hex")]);
  const before = hashes();
  assert.equal(JSON.parse(cli(0)).status, "healthy");
  for (const target of [profile, stateFile, path.join(dir, "private.json"), path.join(dir, ".aihaus/config.json"),
    path.join(memory, "new.json"), path.join(link, "new.json"), path.join(dir, "roles.md")]) cli(2, "--out", target);
  assert.deepEqual(hashes(), before);
  assert.equal(existsSync(host), false);
  assert.equal(cli(0, "--out", out, "--summary"), readJson(out).summary_line);
  assert.match(readJson(out).summary_line, /queue_p95_min=null queue_n=0 queue_high=false/);
  for (const target of [out, path.join(dir, "core", "new.json"), "//example.invalid/share/new.json"]) {
    assert.equal(JSON.parse(cli(2, "--out", target)).error, "invalid_output");
  }
  assert.match(cli(3, "--summary", "--spec-dir", path.join(dir, "missing")), /^degraded [^\r\n]+$/);
  assert.equal(JSON.parse(cli(2, "--unknown")).error, "invalid_options");
  assert.equal(JSON.parse(cli(2, "--state-file", profile)).error, "invalid_inputs");
  writeJsonAtomic(stateFile, { last_checked_at: now, observed, hygiene_watch: { tasks: [{ id: "t", status: "doing" }] } });
  assert.match(cli(3, "--summary"), /^attention /);
  const row = { cpu_percent: 70, heavy_queued: 1, queue_wait_minutes: 45 };
  writeJsonAtomic(stateFile, { last_checked_at: now, observed, observed_history: Array(48).fill(row) });
  assert.match(cli(3, "--summary"), /^attention [^\r\n]*queue_p95_min=45 queue_n=48 queue_high=true$/);
});

test("relatório em leitura coleta sem alterar fila nem consumir cooldown e mantém falha parcial visível", (t) => {
  const { opts, host } = liveCollection(t, { held: false, ram: 85 });
  const watchdogFile = path.join(path.dirname(host), "watch.json");
  const state = { last_checked_at: iso(1), hygiene_watch: { tasks: [{ id: "a", status: "doing" }] } };
  writeJsonAtomic(watchdogFile, state);
  const before = [host, watchdogFile].map((file) => readFileSync(file));
  const res = optimizerReport({ ...opts, watchdogFile, collect: (options) => collectTelemetry({ ...opts, ...options }) });
  assert.equal(res.capacity.state, "high");
  assert.equal(res.capacity.max, 80);
  assert.deepEqual([host, watchdogFile].map((file) => readFileSync(file)), before);
  assert.deepEqual(rules(runWatchdog({ stateFile: watchdogFile })), ["ghost_doing"]);
  const observed = check(clean()).observed;
  observed.host.cpu_percent = null;
  observed.sources.ram = { status: "error", code: "SENTINELA" };
  observed.sources.workers = { status: "partial" };
  writeJsonAtomic(watchdogFile, { observed, last_checked_at: iso(0) });
  const partial = optimizerReport({ profile: {}, watchdogFile, now: () => ms });
  assert.equal(partial.status, "degraded");
  assert.equal(partial.sources.cpu.status, "unavailable");
  assert.equal(partial.capacity.ram_percent, null);
  assert.equal(partial.parallelism.workers.current, null);
  assert.doesNotMatch(JSON.stringify(partial), /SENTINELA/);
});

test("Vigia avisa por classe recuperada e ignora espera já liberada em capacity_stuck", () => {
  const input = clean();
  bot(input, "test", ["worker", "small", "old"].map((id) => agent(id, 1, { state: "done" })));
  for (const sample of input.samples) sample.ram = 85;
  const waiting = ["small", "worker"].map((kind) => ({ session: kind, kind, since: iso(61) }));
  const hold = { id: "ram", reason: "capacity_high", resource: { metric: "ram" }, status: "active",
    created_at: iso(62), waiting };
  input.host_state = { jobs: [{ lane: "heavy", small: true, status: "queued", created_at: iso(61) }], holds: [hold] };
  const result = check(input);
  assert.deepEqual(rules(result), ["hold_recovered", "hold_recovered"]);
  assert.deepEqual(result.alerts.map((a) => a.session).sort(), ["small", "worker"]);
  assert.equal(result.observed.host.holds[0].status, "active");
  waiting.push({ session: "old", since: iso(61) });
  assert.deepEqual(rules(check(input)), ["capacity_stuck", "hold_recovered", "hold_recovered"]);
  input.samples[1].ram = 88;
  assert.deepEqual(check(input).alerts.filter((a) => a.rule_id === "hold_recovered").map((a) => a.session), ["worker"]);
  input.samples[1].ram = 90;
  assert.deepEqual(rules(check(input)), ["capacity_stuck"]);
});
