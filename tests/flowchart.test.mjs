import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { compileGraph, estimateTokens, headingKey } from "../src/icm-core.mjs";
import { translateJornadaToIcm } from "../src/jornada-to-icm.mjs";
import { buildFlowchartHtml } from "../src/build-flowchart-html.mjs";
import { validateAutonomyConfig } from "../src/runtime/autonomy-policy.mjs";

const STUDIO_ROOT = path.resolve(import.meta.dirname, "..");
const JORNADA_PATH = path.join(STUDIO_ROOT, "graphs/orca-jornada-v1.icm-flow.json");
const WORKFLOW_V2_PATH = path.join(STUDIO_ROOT, "graphs/orca-workflow-v2.icm-flow.json");

function loadJornada() {
  return JSON.parse(readFileSync(JORNADA_PATH, "utf8"));
}
function loadWorkflowV2() {
  return JSON.parse(readFileSync(WORKFLOW_V2_PATH, "utf8"));
}

test("autonomy_policy: exemplo, padrão legado e substituição do bloco pelo projeto", () => {
  const read = (file) => JSON.parse(readFileSync(path.join(STUDIO_ROOT, file), "utf8"));
  const schema = read("schema/agency-profile.schema.json");
  const { projects, autonomy_policy, mode } = schema.$defs;
  assert.equal(schema.properties.autonomy_policy.$ref, "#/$defs/autonomy_policy");
  assert.equal(schema.properties.organizations.items.properties.projects.$ref, "#/$defs/projects");
  assert.deepEqual(projects.items.properties.autonomy_policy, schema.properties.autonomy_policy);
  assert.equal(autonomy_policy.additionalProperties, false);
  assert.deepEqual(mode.enum, ["autonomous", "needs_you"]);
  for (const key of ["memory", "operations", "hygiene"]) assert.equal(autonomy_policy.properties[key].$ref, "#/$defs/mode");
  assert.equal(autonomy_policy.properties.dev_staging.const, "autonomous");
  const profile = read("setup/templates/agency-profile.example.json");
  const defaults = { operations: "autonomous", hygiene: "autonomous", memory: "autonomous", dev_staging: "autonomous" };
  const project = profile.organizations[0].projects[0];
  assert.deepEqual(profile.autonomy_policy, defaults);
  assert.equal(validateAutonomyConfig(profile).ok, true);
  profile.autonomy_policy.operations = "needs_you";
  assert.deepEqual(validateAutonomyConfig(project).autonomy_policy, { ...defaults, memory: "needs_you" });
  delete profile.autonomy_policy;
  delete project.autonomy_policy;
  assert.deepEqual(validateAutonomyConfig(profile).autonomy_policy, defaults);
});

test("autonomy_policy: rejeita modos inválidos e tentativas de liberar decisões reservadas", () => {
  for (const block of [false, null, [], { memory: "auto" }, { hygiene: true }, { operations: null },
    { production: "autonomous" }, { core: "autonomous" }, { security: "autonomous" }, { needs_you: [] },
    { dev_staging: "needs_you" }]) {
    const project = { autonomy_policy: block };
    for (const input of [project, { projects: [project] }, { organizations: [{ projects: [project] }] }]) {
      const result = validateAutonomyConfig(input);
      assert.equal(result.ok, false);
      assert.equal(result.autonomy_policy, null);
      assert.match(result.issues[0].path, /autonomy_policy/);
    }
  }
  for (const input of [null, [], { organizations: {} }, { organizations: [{ autonomy_policy: {} }] },
    { projects: [null] }, { organizations: [{ projects: false }] }]) {
    assert.equal(validateAutonomyConfig(input).ok, false);
  }
});

test("autonomia: contratos, SOUL, limites e etapas editáveis preservadas", () => {
  const template = (name) => readFileSync(path.join(STUDIO_ROOT, "setup/templates/souls", name + ".example.md"), "utf8");
  const factory = compileGraph(JSON.parse(readFileSync(path.join(STUDIO_ROOT, "graphs/factory-v8.icm-flow.json"), "utf8")));
  for (const graph of [loadJornada(), loadWorkflowV2()]) {
    const { files } = translateJornadaToIcm(graph);
    const policy = files["core/governance/perfis-e-auto-melhoria.md"];
    const steps = files["core/governance/etapas-de-autonomia.md"];
    const roles = graph.diagrams ? ["pm_global", "po", "optimizer"] : ["pm_global", "po"];
    assert.match(policy, /autonomy_policy.*organizations.*raiz.*por inteiro.*perfis antigos.*Nenhum ajuste/);
    assert.ok(steps.split("\n").length <= 200);
    for (const node of graph.nodes ?? graph.diagrams.flatMap((d) => d.nodes)) {
      const binding = node.icm_binding;
      if (roles.includes(binding?.role) || binding?.workflow === "self-improvement") {
        assert.ok(steps.includes(binding.process_step.split("{{")[0]), node.id);
      }
    }
    const contracts = roles.map((role) => files[`core/roles/${role}.md`]);
    for (const text of [policy, files["core/roles/templates/SOUL.md"], ...contracts, ...roles.map((r) => template(r.replace("_", "-")))]) {
      assert.match(text, /autonomy_policy/);
      assert.match(text, /recibo|resumo curto/);
      assert.match(text, /p02/);
      assert.match(text, /C2\/C3\/C4/);
      assert.match(text, /memory-prune/);
      assert.match(text, /dev\/homologação.*revisão independente.*Tribunal 3\/3 verde/);
      assert.match(text, /ressalva não bloqueante.*nova tarefa|nova tarefa.*ressalva não bloqueante/i);
      assert.match(text, /Needs you.*3 opções/);
      assert.match(text, /merge em produção/);
      assert.match(text, /7 dias.*Core \(C1\).*Needs you|Core \(C1\).*7 dias.*Needs you/);
    }
    for (const text of [...contracts, files["core/workflows/self-improvement.md"]].filter(Boolean)) {
      assert.ok(estimateTokens(text) >= 200 && estimateTokens(text) <= 500);
      assert.match(text, /etapas-de-autonomia.md#/);
    }
    for (const role of ["pm_global", "po"]) {
      const text = factory.files[`core/roles/${role}.md`];
      assert.match(text, /autonomy_policy.*Produção.*Core.*7 dias.*Needs you.*3 opções/);
      assert.ok(estimateTokens(text) <= 500);
    }
    assert.match(policy, /crítico.*segurança.*irreversível.*destrutiva.*credencial.*permissão externa.*migração com parada.*regra de negócio.*ambiguidade.*Anti-Chute.*custo novo.*contradição/);
  }
});

test("dev/homologação fora de §4: PO segue, PM confere internamente e handoff não exige aval humano", () => {
  const factory = compileGraph(JSON.parse(readFileSync(path.join(STUDIO_ROOT, "graphs/factory-v8.icm-flow.json"), "utf8")));
  const texts = ["pm-global", "po", "optimizer", "sre-infra"].map((name) =>
    readFileSync(path.join(STUDIO_ROOT, "setup/templates/souls", name + ".example.md"), "utf8"));
  for (const { files } of [factory, translateJornadaToIcm(loadJornada()), translateJornadaToIcm(loadWorkflowV2())]) {
    texts.push(files["core/roles/po.md"], files["core/roles/pm_global.md"]);
    if (files !== factory.files) texts.push(files["core/governance/perfis-e-auto-melhoria.md"], files["core/roles/templates/SOUL.md"]);
  }
  for (const text of texts) {
    assert.match(text, /Fora de §4.*dev\/homologação.*revisão independente.*verde.*dentro do contrato.*PO segue sozinho/);
    assert.match(text, /merge nunca .*Needs you.*Titular.*handoff antigo/i);
    assert.match(text, /segunda conferência.*PM Global.*aprova ou pede correção.*sem envolver o Titular/);
    assert.match(text, /Handoffs do PM Global ao PO nunca exigem .*Needs you/);
  }
});

test("Core: quatro etapas de medição, aval prévio e decisão humana se faltar prova", () => {
  const graph = loadWorkflowV2();
  const { files } = translateJornadaToIcm(graph);
  for (const text of [files["core/roles/optimizer.md"], files["core/workflows/self-improvement.md"],
    readFileSync(path.join(STUDIO_ROOT, "setup/templates/souls/optimizer.example.md"), "utf8")]) {
    const steps = text.split("\n").filter((line) => /^\d+\. /.test(line));
    assert.equal(steps.length, 4);
    assert.match(steps[0], /^1\. Antes.*baseline em JSON.*valores.*meta.*limites.*7 dias.*Needs you.*3 opções/);
    assert.match(steps[1], /^2\. Após.*isola.*Tribunal 3\/3 verde.*testes determinísticos.*mesmo SHA/);
    assert.match(steps[2], /^3\. .*mesmos indicadores.*amostra.*método.*recibo antes\/depois/);
    assert.match(steps[3], /^4\. .*consolide.*meta.*limites.*Reverta.*Sem métrica comprovável ou com troca ambígua.*Needs you.*3 opções/);
  }
  assert.ok(graph.diagrams[0].edges.some((e) => e.from === "j_via_rapida" && e.to === "j_rev_simples"));
  const blueprint = JSON.parse(files["adapters/orca/blueprint.json"]);
  assert.equal(blueprint.decisions_summary.infra_squad_policy.prod_autonomous_exceptions, undefined);
  assert.match(blueprint.infra_squad_contract.production, /owner_go/);
});

const externalPolicies = new Set([
  "core/governance/branches.md",
  "core/governance/fluxo-enxuto.md",
  "core/governance/ICM-GUIDE.md",
  "core/governance/operacao-continua.md",
  "core/governance/POLICY.md",
]);

function assertPolicyTargets(graph, files) {
  const nodes = graph.nodes ?? graph.diagrams.flatMap((diagram) => diagram.nodes);
  for (const node of nodes) {
    for (const { file } of node.icm_binding?.policies ?? []) {
      assert.ok(Object.hasOwn(files, file) || externalPolicies.has(file), `${node.id} → ${file}`);
    }
  }
}

function assertSharedHost(text) {
  assert.match(text, /worker efêmero nunca inicia, para ou reinicia.*compartilhado.*pause imediatamente.*Anti-Chute.*registre.*coordenador.*PO sem tentar religar/i);
}

function assertContainers(text) {
  assert.match(text, /--rm.*remoção.*Nunca use `--restart unless-stopped` nem `--restart always`/);
  assert.match(text, /--memory.*--cpus/);
  assert.match(text, /containers e volumes.*`run_id`.*nome.*label/);
}

function assertContainerCleanup(text) {
  assert.match(text, /remova apenas containers e volumes temporários do próprio card.*vínculo comprovado ao `run_id`.*sem uso por worker ativo/);
  assert.match(text, /Preserve .*outras frentes.*outros cards.*origem incerta.*Nunca inicie, pare ou reinicie o daemon compartilhado/);
}

for (const load of [loadJornada, loadWorkflowV2]) {
  test(`guarda e limpeza incremental no Core de ${load.name}`, () => {
    const { files } = translateJornadaToIcm(load());
    const soul = files["core/roles/templates/SOUL.md"];
    assert.match(soul, /spec-check --spec-file/);
    const worktree = files["core/workflows/worktree.md"];
    const policy = files["core/governance/perfis-e-auto-melhoria.md"];
    for (const text of [soul, worktree, policy]) {
      assert.match(text, /watchdog --worktree .*--repo .*--config/);
      assert.match(text, /--profile .*--reserve worker/);
      assert.match(text, /heavy-run --profile .*--config .*--command /);
      assert.match(text, /RELEASE_HOLD/);
      assert.match(text, /min_free_gb.*10 GB/);
      assert.match(text, /max_worktrees.*4 auxiliares/);
      assert.match(text, /uma worktree por frente, compartilhada em leitura pelos revisores/);
      assert.match(text, /terminais concluídos.*p02/);
      assert.match(text, /hold.*ask.*Worker stopped without reporting.*retomar/);
      assert.match(text, /cada rodada.*p02.*idle/);
      assertContainers(text);
    }
    if (load === loadWorkflowV2) assert.ok(estimateTokens(worktree) <= 500);
    assert.match(policy, /teste, build ou banco.*limites positivos.*--memory=3g --cpus=3.*--memory=512m --cpus=1/);
    assert.match(policy, /engine de containers.*banco local compartilhado.*túnel.*serviço de sistema.*recuperação ocorre fora de workers efêmeros/);
    assert.match(policy, /não se aplica a processo ou container.*exclusivamente para a tarefa.*encerra por conta própria/);
    for (const text of [soul, worktree, files["core/roles/dev.md"], policy]) {
      assertSharedHost(text);
    }
    for (const text of [soul, files["core/governance/perfis-e-auto-melhoria.md"]]) {
      assert.match(text, /heavy-run .*80%.*75%.*60 s/);
      assert.match(text, /HOLD .*--operation set.*--operation wait/);
      assert.match(text, /RELEASE_HOLD .*--operation recheck.*--operation release.*SHA/);
    }
    const p02 = files["core/workflows/p02.md"];
    for (const text of [p02, soul, policy]) {
      assertContainerCleanup(text);
    }
    assert.match(p02, /idle.*alterações locais.*commits sem branch local ou referência remota.*worker ativo/);
    assert.match(p02, /--input .*p02_regenerable_dirs[\s\S]*--execute --receipt-out.*recibo pendente/);
  });

  test(`translateJornadaToIcm resolve todos os links relativos e âncoras de ${load.name}`, () => {
    const graph = load();
    const { files } = translateJornadaToIcm(graph);
    assertPolicyTargets(graph, files);
    const broken = new Set();
    for (const [file, text] of Object.entries(files)) {
      if (!file.endsWith(".md")) continue;
      for (const [, href] of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
        if (href === "{{core_context}}" || /^(?:[a-z][\w+.-]*:|\/)/i.test(href)) continue;
        const [relative, anchor] = href.split("#");
        const target = relative ? path.posix.join(path.posix.dirname(file), relative) : file;
        const md = files[target];
        if (md === undefined || (anchor && !md.split("\n").some((line) => /^#+ /.test(line) && headingKey(line) === anchor))) {
          broken.add(`${file} → ${href}`);
        }
      }
    }
    assert.deepEqual([...broken], []);
    assert.match(files["core/workflows/preflight.md"], /\]\(\.\.\/governance\/perfis-e-auto-melhoria\.md#/);
    assert.match(files["core/roles/reviewer.md"], /\]\(\.\.\/workflows\/tribunal\.md#process\)/);
  });
}

test("guias dos harnesses orientam a guarda e o encerramento dos terminais", () => {
  for (const name of ["hermes", "opencode", "paseo", "generic-cli", "orca"]) {
    const guide = readFileSync(path.join(STUDIO_ROOT, "setup/harnesses", name + ".md"), "utf8");
    assert.match(guide, /guarda de disco/i);
    assert.match(guide, /terminais concluídos.*p02/);
    if (name === "orca") assert.match(guide, /orca terminal list.*orca terminal close --terminal/);
  }
});

test("o teste de políticas rejeita um arquivo digitado errado mesmo quando vira texto externo", () => {
  const graph = loadJornada();
  const policy = graph.nodes.flatMap((n) => n.icm_binding?.policies ?? []).find((p) => p.file === "core/workflows/tribunal.md");
  policy.file = "core/workflows/tribunall.md";
  const { files } = translateJornadaToIcm(graph);
  assert.ok(Object.values(files).some((text) => text.includes("tribunall (externo)")));
  assert.throws(() => assertPolicyTargets(graph, files), /tribunall\.md/);
});

test("estrutura do fluxograma de jornada: entrada clara, losangos >=2 saídas rotuladas, zero órfãos", () => {
  const j = loadJornada();
  assert.equal(j.schema_version, 1);
  assert.equal(j.kind, "journey_flowchart");
  assert.equal(j.nodes.length, 24);

  const ids = new Set(j.nodes.map((n) => n.id));
  assert.equal(ids.size, j.nodes.length, "IDs duplicados");
  for (const e of j.edges) {
    assert.ok(ids.has(e.from), `Origem ausente: ${e.from}`);
    assert.ok(ids.has(e.to), `Destino ausente: ${e.to}`);
  }

  // Main entry flow from Owner to PM Global
  assert.ok(j.edges.some((e) => e.from === "n_owner" && e.to === "n_pm_chat"));
  assert.ok(j.edges.some((e) => e.from === "n_pm_chat" && e.to === "n_dec_tipo"));

  // Every decision node except optional open-question single-branch check has >=2 labeled exits
  for (const d of j.nodes.filter((n) => n.shape === "decision")) {
    const outs = j.edges.filter((e) => e.from === d.id);
    assert.ok(outs.length >= 1, `Decisão sem saída: ${d.id}`);
    for (const o of outs) {
      assert.ok((o.label ?? "").trim().length > 0, `Saída sem rótulo em ${d.id}`);
    }
    if (d.id !== "n_dec_wt_timing") {
      assert.ok(outs.length >= 2, `Decisão ${d.id} deve ter >=2 ramos (tem ${outs.length})`);
    }
  }
});

test("translateJornadaToIcm gera L0, L1, L2, blueprint Orca e open_questions", () => {
  const j = loadJornada();
  const res = translateJornadaToIcm(j);
  assert.ok(res.files["core/roles/templates/AGENTS.md"]);
  assert.ok(res.files["core/CONTEXT.md"]);
  assert.ok(res.files["core/roles/pm_global.md"]);
  assert.ok(res.files["core/roles/po.md"]);
  assert.ok(res.files["core/roles/tech_lead.md"]);
  assert.ok(res.files["core/roles/dev.md"]);
  assert.ok(res.files["adapters/orca/blueprint.json"]);
  assert.ok(res.open_questions.length === 4, `Esperava 4 discussões, achou ${res.open_questions.length}`);

  const bp = JSON.parse(res.files["adapters/orca/blueprint.json"]);
  assert.equal(bp.adapter, "orca");
  assert.ok(bp.needs_you_gates.some((g) => g.id === "n_needs_you"));
  assert.ok(bp.automations.some((a) => a.id === "n_trig_auto"));
  assert.ok(bp.transitions.length === j.edges.length);
});

test("buildFlowchartHtml gera HTML offline <512KB, sem 100vh, com losangos e rótulos", () => {
  const j = loadJornada();
  const out = path.join(os.tmpdir(), `aihaus-flowchart-test-${Date.now()}.html`);
  const info = buildFlowchartHtml(j, out);
  assert.equal(info.ok, true);
  assert.ok(info.under_512kb, `HTML excede 512KB: ${info.kb}KB`);
  const html = readFileSync(out, "utf8");
  assert.ok(!/\b100vh\b/i.test(html), "Contém 100vh");
  assert.ok(!/<script[^>]+src=/i.test(html), "Contém script externo");
  assert.ok(!/<link[^>]+href=["']https?:/i.test(html), "Contém CSS/fonte externa");
  assert.ok(html.includes("diamond-poly"), "Losango SVG ausente");
  assert.ok(html.includes("e-lbl-txt"), "Rótulo de seta ausente");
  assert.ok(html.includes("É tarefa nova ou acompanhamento?"), "Nó principal ausente");
});

test("workflow v2: 7 abas válidas, 4 orgs neutras + core, zero arestas órfãs, losangos >=2 saídas", () => {
  const v2 = loadWorkflowV2();
  assert.equal(v2.schema_version, 2);
  assert.equal(v2.kind, "multi_flowchart");
  assert.deepEqual(v2.diagrams.map((d) => d.id), ["jornada", "atualizacao", "status", "regras", "rotinas_agentes", "rotinas", "arquitetura"]);
  assert.deepEqual(v2.project_presets.map((p) => p.id), ["core", "atlas-coreapp", "studio-portal", "commerce-oms", "personal-simple"]);
  assert.ok(v2.diagrams[0].nodes.some((n) => n.id === "j_upd_bridge"));
  assert.ok(v2.diagrams[0].nodes.some((n) => n.id === "j_dec_rev_level"));
  assert.ok(v2.diagrams[0].nodes.some((n) => n.id === "j_via_rapida"));
  assert.ok(v2.diagrams[0].nodes.some((n) => n.id === "j_rot_agenda"));
  assert.ok(v2.diagrams[0].nodes.some((n) => n.id === "j_rot_ops"));
  assert.ok(v2.diagrams[0].nodes.some((n) => n.id === "j_dec_infra"));
  assert.ok(v2.diagrams[0].nodes.some((n) => n.id === "j_infra_exec"));
  assert.ok(v2.diagrams[2].nodes.some((n) => n.id === "s_cancelado"));
  assert.ok(v2.diagrams[2].edges.some((e) => e.from === "s_fazendo" && e.to === "s_revisao" && /Via Rápida/.test(e.label)));
  assert.ok(!v2.diagrams[2].edges.some((e) => e.from === "s_fazendo" && e.to === "s_subindo"));
  for (const id of [
    "r_t_crit", "r_t_triv", "r_t_quick", "r_t_33",
    "r_m_in", "r_m_conf", "r_m_ny", "r_m_stale", "r_m_prune", "r_m_ok",
    "r_mod_in", "r_mod_bak", "r_mod_block", "r_mod_swap", "r_mod_ret",
    "r_inf_in", "r_inf_env", "r_inf_dev", "r_inf_prod", "r_inf_go", "r_inf_ny",
  ]) {
    assert.ok(v2.diagrams[3].nodes.some((n) => n.id === id), `Nó ausente em regras: ${id}`);
  }
  const ra = v2.diagrams[4];
  assert.equal(ra.supports_profile_filter, true);
  for (const id of ["ra_pm", "ra_otim", "ra_otim_prune", "ra_otim_sync", "ra_infra", "ra_po", "ra_sm", "ra_rm_tl", "ra_pm_daily", "ra_otim_read", "ra_inf_bak", "ra_inf_aud", "ra_inf_ondemand", "ra_sm_vigia", "ra_rm_bundle"]) {
    assert.ok(ra.nodes.some((n) => n.id === id), `Nó ausente em rotinas_agentes: ${id}`);
  }
  const arq = v2.diagrams[6];
  assert.equal(arq.supports_profile_filter, true);
  for (const id of ["a_c2_org", "a_c2_iso", "a_horiz", "a_vault", "a_ex_atlas", "a_ex_studio", "a_ex_commerce", "a_ex_personal", "a_learn_org", "a_mem_prune", "a_mem_sync"]) {
    assert.ok(arq.nodes.some((n) => n.id === id), `Nó ausente em arquitetura: ${id}`);
  }

  for (const d of v2.diagrams) {
    const ids = new Set(d.nodes.map((n) => n.id));
    assert.equal(ids.size, d.nodes.length, `IDs duplicados em ${d.id}`);
    for (const e of d.edges) {
      assert.ok(ids.has(e.from), `Origem ausente em ${d.id}: ${e.from}`);
      assert.ok(ids.has(e.to), `Destino ausente em ${d.id}: ${e.to}`);
    }
    for (const dec of d.nodes.filter((n) => n.shape === "decision")) {
      const outs = d.edges.filter((e) => e.from === dec.id);
      assert.ok(outs.length >= 2, `Decisão ${d.id}/${dec.id} deve ter >=2 saídas (tem ${outs.length})`);
      for (const o of outs) {
        assert.ok((o.label ?? "").trim().length > 0, `Saída sem rótulo em ${d.id}/${dec.id}`);
      }
    }
  }
});

test("translateJornadaToIcm(v2): Core 100% agnóstico (:AIH), memória por papel e overlays só no blueprint", () => {
  const v2 = loadWorkflowV2();
  const res = translateJornadaToIcm(v2);
  assert.ok(res.files["core/CONTEXT.md"]);
  assert.ok(res.files["core/workflows/self-improvement.md"]);
  assert.ok(res.files["core/workflows/task-update.md"]);
  assert.ok(res.files["core/workflows/role-memory.md"]);
  assert.ok(res.files["core/workflows/agent-routines.md"]);
  assert.ok(res.files["core/workflows/model-fallback.md"]);
  assert.ok(res.files["core/workflows/infra-intervention.md"]);
  assert.ok(res.files["core/roles/optimizer.md"]);
  assert.ok(res.files["core/governance/perfis-e-auto-melhoria.md"]);
  const infra = res.files["core/governance/infra-squad.md"];
  assert.match(infra, /responsável pela mudança valida localmente.*Onde houver Squad Infra, o SRE valida e o Auditor confere/);
  const factory = compileGraph(JSON.parse(readFileSync(path.join(STUDIO_ROOT, "graphs/factory-v8.icm-flow.json"), "utf8")));
  assertSharedHost(factory.files["core/roles/dev.md"]);
  assertSharedHost(factory.files["core/workflows/worktree.md"]);
  assertContainers(factory.files["core/workflows/worktree.md"]);
  assertContainerCleanup(factory.files["core/workflows/p02.md"]);
  for (const [role, policy, section] of [
    ["dev", "perfis-e-auto-melhoria", "Anti-Chute e auto-correção"],
    ["sre_infra", "infra-squad", "Ensaio local e isolamento em CI"],
    ["auditor_infra", "infra-squad", "Ensaio local e isolamento em CI"],
  ]) {
    assert.ok(res.files[`core/governance/${policy}.md`].includes(`## ${section}\n`));
    assert.ok(factory.files[`core/roles/${role}.md`].includes(`](../governance/${policy}.md#${headingKey(section)})`));
  }
  for (const role of ["po", "sre_infra"]) {
    const template = readFileSync(path.join(STUDIO_ROOT, "setup/templates/souls", role.replace("_", "-") + ".example.md"), "utf8");
    assert.match(template, /containers efêmeros.*--rm.*sem reinício automático.*--memory.*--cpus.*run_id.*nome.*label.*p02.*containers e volumes temporários do próprio card.*vínculo comprovado.*sem uso por worker ativo/);
    const contracts = [res, factory].map(({ files }) => files[`core/roles/${role}.md`]);
    for (const text of [template, ...contracts]) {
      assert.match(text, /host compartilhado.*iniciar, parar ou reiniciar serviços compartilhados.*Anti-Chute.*recuperação .*fora de workers efêmeros/);
    }
  }
  const sre = [res, factory].map(({ files }) => files["core/roles/sre_infra.md"]);
  const auditor = [res, factory].map(({ files }) => files["core/roles/auditor_infra.md"]);
  for (const text of [infra, ...sre, ...auditor]) {
    assert.match(text, /antes do primeiro disparo remoto/i);
    assert.match(text, /qualquer perfil, só .*especificação ou os scripts de CI gerenciado em nuvem/);
    assert.doesNotMatch(text, /execução paga em nuvem/);
  }
  for (const text of [infra, ...sre]) {
    assert.match(text, /dry-run ou agente local equivalente/);
    assert.match(text, /Simples bastam .*sintaxe.*scripts .*em arquivo.*checagens locais/);
    assert.match(text, /privada ou não reproduzível localmente.*independe.*Squad Infra ou .*Padrão ou Complexo.*isolado.*teto rígido de tempo e custo antes de alterar a esteira principal/);
    assert.match(text, /Simples sem squad, registre .*escale se houver risco.*Gasto novo ou credencial nova exige decisão prévia do titular/);
  }
  for (const text of [infra, ...auditor]) {
    assert.match(text, /CI gerenciado em nuvem .*prova .*merge.*hash resolvido no checkout.*dois pais.*base e .*PR\/MR/);
    assert.match(text, /simbólic.*não basta.*ponta da branch.*dois pais.*registre.*(rejeite|recuse)/);
    assert.match(text, /código de PR em modo privilegiado ou com acesso ao daemon de containers/);
    assert.match(text, /usuário sem privilégios não (garante isolamento|basta)/);
    assert.match(text, /bloqueio explícito do acesso .*ao daemon e ao endpoint de metadados do ambiente/i);
    assert.match(text, /execução sem modo privilegiado e sem acesso .*ao daemon/i);
  }

  // Strict hygiene: neutral placeholders present and zero local paths, emails, or secret prefixes
  const v1Raw = readFileSync(JORNADA_PATH, "utf8");
  const v2Raw = readFileSync(WORKFLOW_V2_PATH, "utf8");
  for (const placeholder of ["Atlas", "Studio", "Commerce", "Pessoal", "Titular", ":AIH"]) {
    assert.ok(v2Raw.includes(placeholder), `Placeholder neutro ausente em v2: ${placeholder}`);
  }
  for (const [label, content] of [["v1", v1Raw], ["v2", v2Raw], ...Object.entries(res.files).filter(([f]) => f.startsWith("core/"))]) {
    assert.ok(!/(?:C:\\Users\\|\/Users\/|\/home\/)/i.test(content), `Caminho local vazou em ${label}`);
    assert.ok(!/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(content), `E-mail vazou em ${label}`);
    assert.ok(!/(ghp_|gho_|sk-[A-Za-z0-9]{10}|AIza[A-Za-z0-9_-]{10})/.test(content), `Prefixo de segredo vazou em ${label}`);
  }
  const pol = res.files["core/governance/perfis-e-auto-melhoria.md"];
  assert.match(pol, /comum a todos os projetos irmãos.*Camada 2/);
  assert.match(pol, /só parte dos projetos .*ferramenta ou esteira de CI.*Camada 3/);
  assert.match(res.files["core/roles/templates/AGENTS.md"], /spec-check --spec-file/);
  assert.match(pol, /spec-check --spec-file .*worker_done.*Lições novas/);
  assert.ok(pol.includes(":AIH"));
  assert.ok(pol.includes(".aihaus/orgs/<org>/"));
  assert.ok(pol.includes(".aihaus/memory/roles/"));
  assert.ok(pol.includes("## Arquitetura em 4 camadas: Core × Organização × Projeto × Papel"));
  assert.ok(pol.includes("## Atualização, pausa e cancelamento de tarefas"));
  assert.ok(pol.includes("## Critérios de revisão (Via Rápida, 1 Revisor e Tribunal 3/3)"));
  assert.ok(pol.includes("## Prune, precedência e regras sobrescritas na memória"));
  assert.ok(pol.includes("## Vault local de segredos"));
  assert.ok(pol.includes("## Hierarquia, cota e backup de modelos"));
  assert.ok(pol.includes("| Org Horizontal | SRE Infra |"));

  const bp = JSON.parse(res.files["adapters/orca/blueprint.json"]);
  assert.equal(bp.schema_version, 2);
  assert.equal(bp.default_owner_prefix, ":AIH");
  assert.ok(bp.supported_harnesses.includes("hermes") && bp.supported_harnesses.includes("paseo") && bp.supported_harnesses.includes("opencode"));
  assert.equal(bp.vault_contract.format, "aihaus-secrets-vault-v1");
  assert.equal(bp.model_backup_policy.critical_floor_inviolable, true);
  assert.equal(bp.infra_squad_contract.doc_cap_per_intervention, 2);
  assert.equal(bp.diagrams_summary.length, 7);
  assert.equal(Object.keys(bp.routines_by_agent).length, 6);
  assert.ok(bp.routines_by_agent.optimizer.routines.some((r) => r.id === "ra_otim_prune"));
  assert.equal(bp.decisions_summary.memory_governance.role_memory_max_lines, 150);
  assert.deepEqual(Object.keys(bp.organizations.by_org).sort(), ["Atlas", "Commerce", "Pessoal", "Studio"]);
  assert.deepEqual(bp.organizations.isolated_projects.sort(), ["commerce-oms", "personal-simple"]);
  assert.deepEqual(Object.keys(bp.project_profiles), ["simples", "padrao", "complexo"]);
  assert.deepEqual(Object.keys(bp.dedicated_bots_by_profile), ["simples", "padrao", "complexo"]);
  assert.equal(bp.project_overlays["atlas-coreapp"].owner_prefix, "OWN:");
  assert.equal(bp.project_overlays["atlas-coreapp"].sensitive_paths, "rls/, auth/, migrations/, billing/");
  assert.equal(bp.project_overlays["studio-portal"].org, "Studio");
  assert.equal(bp.project_overlays["commerce-oms"].owner_prefix, ":AIH");
  assert.equal(bp.project_overlays["commerce-oms"].sensitive_paths, "fiscal/, payments/, orders/, migrations/");
  assert.equal(bp.project_overlays["personal-simple"].sensitive_paths, "auth/, .env");
  assert.deepEqual(bp.decisions_summary.review_gate_levels, [
    "quick_path_trivial_auto_verified",
    "single_reviewer_standard",
    "tribunal_3_3_critical",
  ]);
  assert.ok(bp.pilot_active_routines.length >= 4, `Esperava >=4 rotinas piloto, achou ${bp.pilot_active_routines.length}`);
  assert.ok(bp.phase2_routines.length >= 10, `Esperava >=10 rotinas fase 2, achou ${bp.phase2_routines.length}`);
});

test("buildFlowchartHtml(v2) gera HTML offline <512KB, sem 100vh, com 7 abas, 4 orgs e orgFilter", () => {
  const v2 = loadWorkflowV2();
  const out = path.join(os.tmpdir(), `aihaus-workflow-v2-test-${Date.now()}.html`);
  const info = buildFlowchartHtml(v2, out);
  assert.equal(info.ok, true);
  assert.ok(info.under_512kb, `HTML excede 512KB: ${info.kb}KB`);
  const html = readFileSync(out, "utf8");
  assert.ok(!/\b100vh\b/i.test(html), "Contém 100vh");
  assert.ok(!/<script[^>]+src=/i.test(html), "Contém script externo");
  assert.ok(!/<link[^>]+href=["']https?:/i.test(html), "Contém CSS/fonte externa");
  assert.ok(html.includes("5. Rotinas por Agente"));
  assert.ok(html.includes("7. Core × Org × Projeto & Memória"));
  assert.ok(html.includes("Simular Org / Projeto:"));
  assert.ok(html.includes("Atlas · CoreApp"));
  assert.ok(html.includes("Studio · Portal"));
  assert.ok(html.includes("Commerce · OMS (Isolado)"));
  assert.ok(html.includes("Pessoal · Simples"));
  assert.ok(html.includes("Prune & Regra Sobrescrita (Git = Verdade)"));
  assert.ok(html.includes("E) Prune & Conflito de Memória"));
  assert.ok(html.includes("F) Cota / Erro no Modelo Primário"));
  assert.ok(html.includes("Vault Local de Segredos"));
  assert.ok(html.includes("orgFilter"));
  assert.ok(html.includes(":AIH"));
  assert.ok(html.includes("labels-svg"), "Camada labels-svg ausente");
  assert.ok(html.includes("oldR * 450"), "Espaçamento horizontal 450 ausente");
});
