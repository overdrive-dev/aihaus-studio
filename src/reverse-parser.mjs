import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { headingKey, lineCount, validOutputPath } from "./icm-core.mjs";

function readText(filePath) {
  return readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
}

function splitSections(md) {
  const lines = md.split("\n");
  const titleLine = lines.find((l) => /^# /.test(l)) ?? "";
  const title = titleLine.replace(/^# /, "").trim();
  const h2 = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^ {0,3}##[ \t]+(.+?)\s*#*\s*$/.exec(lines[i]);
    if (m) h2.push({ title: m[1].trim(), index: i });
  }
  const map = {};
  for (let i = 0; i < h2.length; i += 1) {
    const start = h2[i].index + 1;
    const end = i + 1 < h2.length ? h2[i + 1].index : lines.length;
    map[h2[i].title] = lines.slice(start, end).join("\n").trim();
  }
  return { title, sections: map };
}

function parseTableAndNotes(sectionText) {
  const lines = sectionText.split("\n");
  const tableStart = lines.findIndex((l) => /^\s*\|/.test(l));
  if (tableStart < 0) return { rows: [], notes: sectionText.trim() };

  let tableEnd = tableStart;
  while (tableEnd < lines.length && /^\s*\|/.test(lines[tableEnd])) tableEnd += 1;

  const tableLines = lines.slice(tableStart, tableEnd);
  const splitRow = (line) =>
    line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());

  const rows = [];
  if (tableLines.length >= 3) {
    for (const raw of tableLines.slice(2)) {
      rows.push(splitRow(raw));
    }
  }
  const before = lines.slice(0, tableStart).join("\n").trim();
  const after = lines.slice(tableEnd).join("\n").trim();
  const notes = [before, after].filter(Boolean).join("\n\n").trim();
  return { rows, notes };
}

function parseMdLink(cell) {
  const m = /\[([^\]\n]+)\]\((?:<([^>\n]+)>|([^\s)]+))\)/.exec(cell);
  if (!m) return null;
  return { label: m[1].trim(), href: (m[2] ?? m[3]).trim() };
}

function extractHeadingsWithAnchors(md) {
  const out = [];
  const counts = new Map();
  let fence = "";
  for (const line of md.split("\n")) {
    const marker = /^ {0,3}([`]{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = "";
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    const h = /^ {0,3}(#{2,4})[ \t]+(.+)$/.exec(line);
    if (!h) continue;
    const title = h[2].trim();
    const key = headingKey(title);
    const seen = counts.get(key) ?? 0;
    counts.set(key, seen + 1);
    const anchor = seen ? `${key}-${seen}` : key;
    out.push({ title, anchor, level: h[1].length });
  }
  return out;
}

function parseBulletSummaries(md, prefix) {
  const map = new Map();
  for (const line of md.split("\n")) {
    const m = /^- \[([^\]]+)\]\(([^)]+)\)\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const relFile = prefix + m[2].trim();
    map.set(relFile, { label: m[1].trim(), summary: m[3].trim() });
  }
  return map;
}

function parseRoleGroups(md) {
  const groups = [];
  for (const line of md.split("\n")) {
    const m = /^- ([^.]+)\.\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const roles = [];
    for (const link of m[2].matchAll(/\[[^\]]+\]\(([^)]+)\.md\)/g)) {
      roles.push(link[1]);
    }
    if (roles.length) {
      groups.push({ id: headingKey(m[1]), label: m[1].trim(), roles });
    }
  }
  return groups;
}

function parseRootPolicyLinks(md) {
  const lines = md.split("\n").map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] ?? "";
  if (!last.includes("·")) return [];
  const out = [];
  for (const m of last.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)) {
    out.push({ label: m[1].trim(), file: "core/" + m[2].trim().replace(/^\.\//, "") });
  }
  return out;
}

function parseRootRoutes(md) {
  const map = new Map();
  for (const line of md.split("\n")) {
    const m = /^\s*\|\s*`?([a-z0-9_-]+)`?\s*\|([^|]+)\|/i.exec(line);
    if (!m) continue;
    const link = parseMdLink(m[2]);
    if (!link) continue;
    map.set("core/" + link.href.replace(/^\.\//, ""), m[1].trim());
  }
  return map;
}

function artifactSlug(name) {
  return "art_" + headingKey(name).replace(/-/g, "_");
}

const DEFAULT_LANES = [
  { id: "intake", label: "Entrada & Liderança", color: "#3b82f6", order: 0 },
  { id: "refinement", label: "Refinamento, Peneiras & Pré-voo", color: "#f59e0b", order: 1 },
  { id: "execution", label: "Worktree, Dev & Fila de Testes", color: "#10b981", order: 2 },
  { id: "tribunal", label: "Tribunal 3/3, Gates & Waiver", color: "#a855f7", order: 3 },
  { id: "release_infra", label: "Release, Lotes & Infra", color: "#06b6d4", order: 4 },
  { id: "hygiene", label: "P0.2, Vigias & Onboarding", color: "#ec4899", order: 5 },
  { id: "governance_l3", label: "Políticas Normativas (L3)", color: "#64748b", order: 6 },
  { id: "artifacts_l4", label: "Artefatos & Estado Externo (L4)", color: "#14b8a6", order: 7 },
];

const ORCA_ROLE_DEFAULTS = {
  pm_global: { runtime_kind: "bot", agent_cli: "claude", questions_mode: "needs-you", code_work: "self", purpose: "Decide fora de §4 e centraliza as perguntas ao titular. Repassa respostas com referência ao PO ou SRE." },
  po: { runtime_kind: "bot", agent_cli: "claude", questions_mode: "chat", code_work: "self", purpose: "Conduz a Peneira 1 e leva dúvidas e reservas ao PM Global." },
  scrum_master: { runtime_kind: "bot", agent_cli: "codex", questions_mode: "chat", code_work: "self", purpose: "Opera a fila e o estado administrativo. Despacha o próximo card em outra worktree com reserva própria, sem operar Git, alterar worktrees ou editar código." },
  tech_lead: { runtime_kind: "bot", agent_cli: "antigravity", questions_mode: "chat", code_work: "workers", purpose: "Mantém chat leve, refina, despacha workers efêmeros e fecha o gate técnico e P0.2." },
  dev: { runtime_kind: "worker", agent_cli: "codex", questions_mode: null, code_work: "self", purpose: "Implementa e valida o diff em worktree isolada." },
  reviewer: { runtime_kind: "worker", agent_cli: "claude", questions_mode: null, code_work: "self", purpose: "Revisão técnica independente somente leitura no SHA candidato." },
  qa: { runtime_kind: "worker", agent_cli: "codex", questions_mode: null, code_work: "self", purpose: "Auditoria independente de evidências e lacunas no SHA candidato." },
  cybersec: { runtime_kind: "worker", agent_cli: "codex", questions_mode: null, code_work: "self", purpose: "Auditoria de segurança e fronteira de acesso no SHA candidato." },
  release_manager: { runtime_kind: "bot", agent_cli: "codex", questions_mode: "chat", code_work: "self", purpose: "Empacota lotes limpos, verifica manifesto local e promove por prontidão." },
  sre_infra: { runtime_kind: "bot", agent_cli: "codex", questions_mode: "chat", code_work: "self", purpose: "Executa intervenções e rollbacks de infraestrutura isolados." },
  auditor_infra: { runtime_kind: "worker", agent_cli: "codex", questions_mode: null, code_work: "self", purpose: "Auditoria de infraestrutura (parallel_veto em dev/staging, single_go em produção)." },
  watcher: { runtime_kind: "automation", agent_cli: "claude", questions_mode: "chat", code_work: "self", automation_trigger: "*/10 * * * *", precheck_cmd: "node bin/aihaus-factory.mjs watchdog --hygiene --dry-run", purpose: "Roda vigia determinístico zero-LLM e só acorda modelo quando houver alerta." },
};

const ROLE_LANE_MAP = {
  pm_global: "intake",
  po: "intake",
  scrum_master: "intake",
  tech_lead: "refinement",
  dev: "execution",
  reviewer: "tribunal",
  qa: "tribunal",
  cybersec: "tribunal",
  release_manager: "release_infra",
  sre_infra: "release_infra",
  auditor_infra: "release_infra",
  watcher: "hygiene",
};

const WORKFLOW_LANE_MAP = {
  preflight: "refinement",
  worktree: "execution",
  tribunal: "tribunal",
  p02: "hygiene",
  "flow-sync": "hygiene",
  "onboarding-greenfield": "hygiene",
  "onboarding-brownfield": "hygiene",
};

export function importFactoryGraph(factoryDir) {
  const root = path.resolve(factoryDir);
  if (!existsSync(path.join(root, "manifest.json"))) {
    throw new Error(`manifest.json não encontrado em ${root}`);
  }
  const manifest = JSON.parse(readText(path.join(root, "manifest.json")));
  const hierarchy = JSON.parse(readText(path.join(root, "core/models/hierarchy.json")));

  // L0
  const l0Raw = readText(path.join(root, "core/roles/templates/AGENTS.md"));
  const l0Lines = l0Raw.split("\n");
  const l0Title = (l0Lines[0] ?? "# AIHAUS Factory").replace(/^# /, "").trim();
  const l0Body = l0Lines.slice(1).join("\n").trim();
  const claudePointer = existsSync(path.join(root, "core/roles/templates/CLAUDE.md"))
    ? readText(path.join(root, "core/roles/templates/CLAUDE.md")).trim()
    : "@./AGENTS.md";

  // L1 indexes
  const rootCtx = readText(path.join(root, "core/CONTEXT.md"));
  const rolesCtx = readText(path.join(root, "core/roles/CONTEXT.md"));
  const wfCtx = readText(path.join(root, "core/workflows/CONTEXT.md"));
  const govCtx = readText(path.join(root, "core/governance/CONTEXT.md"));
  const modelsCtx = readText(path.join(root, "core/models/CONTEXT.md"));

  const routeMap = parseRootRoutes(rootCtx);
  const wfSummaries = parseBulletSummaries(wfCtx, "core/workflows/");
  const govSummaries = parseBulletSummaries(govCtx, "core/governance/");
  const rootPolicyLinks = parseRootPolicyLinks(rootCtx);
  const roleGroups = parseRoleGroups(rolesCtx);

  const nodes = [];
  const edges = [];
  const policyNodeByFile = new Map();
  const artifactNodeById = new Map();
  const policyTexts = {};

  // L3 policy documents
  const policySources = [
    ...readdirSync(path.join(root, "core/governance"))
      .filter((f) => f.endsWith(".md") && f !== "CONTEXT.md")
      .sort()
      .map((f) => `core/governance/${f}`),
    "core/models/POLICY.md",
  ];

  for (const relFile of policySources) {
    const abs = path.join(root, relFile);
    if (!existsSync(abs)) continue;
    const text = readText(abs);
    policyTexts[relFile] = text;
    const { title } = splitSections(text);
    const sections = extractHeadingsWithAnchors(text);
    const summaryInfo = govSummaries.get(relFile);
    const shortFromRoot = rootPolicyLinks.find((l) => l.file === relFile)?.label;
    const shortLabel = summaryInfo?.label ?? shortFromRoot ?? title;
    const baseName = path.basename(relFile, ".md").toLowerCase().replace(/[^a-z0-9]+/g, "_");
    const isModel = relFile.startsWith("core/models/");
    const nodeId = isModel ? "pol_models_policy" : `pol_${baseName}`;
    const node = {
      id: nodeId,
      kind: "policy",
      layer: "L3",
      label: title || shortLabel,
      lane: "governance_l3",
      x: 0,
      y: 0,
      icm: {
        file: relFile,
        short_label: shortLabel,
        summary_line: summaryInfo?.summary ?? (isModel ? "esforço, piso e reservas de modelos." : "política normativa do núcleo."),
        line_count: lineCount(text),
        sections,
      },
      model: null,
      orca: {
        runtime_kind: "policy_ref",
        agent_cli: null,
        questions_mode: null,
        code_work: null,
        automation_trigger: null,
        precheck_cmd: null,
        purpose: "Fonte normativa L3 lida sob demanda por contratos L2.",
      },
    };
    nodes.push(node);
    policyNodeByFile.set(relFile, node);
  }

  let edgeSeq = 1;
  const nextEdgeId = (prefix) => `${prefix}_${String(edgeSeq++).padStart(3, "0")}`;

  function ensureArtifact(artifactLabel, location, format) {
    const id = artifactSlug(artifactLabel);
    if (!artifactNodeById.has(id)) {
      const node = {
        id,
        kind: "artifact",
        layer: "L4",
        label: artifactLabel,
        lane: "artifacts_l4",
        x: 0,
        y: 0,
        icm: {
          default_location: location,
          default_format: format,
        },
        model: null,
        orca: {
          runtime_kind: "state_l4",
          agent_cli: null,
          questions_mode: null,
          code_work: null,
          automation_trigger: null,
          precheck_cmd: null,
          purpose: "Artefato/estado externo L4 fora do repositório.",
        },
      };
      nodes.push(node);
      artifactNodeById.set(id, node);
    }
    return artifactNodeById.get(id);
  }

  function importL2(relFile, kind) {
    if (!validOutputPath(relFile)) throw new Error("invalid_output_path: " + relFile);
    const text = readText(path.join(root, relFile));
    const { title, sections } = splitSections(text);
    const id = path.basename(relFile, ".md");
    const routeKey = routeMap.get(relFile) ?? id;
    const inputsParsed = parseTableAndNotes(sections.Inputs ?? "");
    const processText = (sections.Process ?? "").trim();
    const outputsParsed = parseTableAndNotes(sections.Outputs ?? "");
    const wfSummary = wfSummaries.get(relFile);

    const roleOrca = kind === "role" ? ORCA_ROLE_DEFAULTS[id] : null;
    const node = {
      id,
      kind,
      layer: "L2",
      label: title || id,
      lane: kind === "role" ? (ROLE_LANE_MAP[id] ?? "intake") : (WORKFLOW_LANE_MAP[id] ?? "hygiene"),
      x: 0,
      y: 0,
      icm: {
        file: relFile,
        route_key: routeKey,
        ...(wfSummary ? { summary_line: wfSummary.summary } : {}),
        inputs_notes: inputsParsed.notes,
        process: processText,
        outputs_notes: outputsParsed.notes,
      },
      model: kind === "role" ? (hierarchy.roles?.[id] ?? null) : null,
      orca: roleOrca
        ? {
            runtime_kind: roleOrca.runtime_kind,
            agent_cli: roleOrca.agent_cli,
            questions_mode: roleOrca.questions_mode ?? null,
            code_work: roleOrca.code_work ?? null,
            automation_trigger: roleOrca.automation_trigger ?? null,
            precheck_cmd: roleOrca.precheck_cmd ?? null,
            purpose: roleOrca.purpose ?? null,
          }
        : {
            runtime_kind: id === "worktree" ? "worktree" : "cli_tool",
            agent_cli: null,
            questions_mode: null,
            code_work: null,
            automation_trigger: null,
            precheck_cmd: null,
            purpose: `Etapa L2 (${relFile}).`,
          },
    };
    nodes.push(node);

    // Convert Inputs table rows -> reads_policy edges
    for (const row of inputsParsed.rows) {
      const [sourceCell = "", fileCell = "", sectionCell = "", whyCell = ""] = row;
      const link = parseMdLink(sourceCell);
      const targetFile = fileCell.replace(/^`([^`]+)`$/, "$1").trim().replace(/^\.\//, "");
      const policyNode = policyNodeByFile.get(targetFile);
      const anchor = link?.href.includes("#")
        ? decodeURIComponent(link.href.split("#")[1])
        : headingKey(sectionCell);
      if (policyNode) {
        edges.push({
          id: nextEdgeId("e_pol"),
          from: id,
          to: policyNode.id,
          kind: "reads_policy",
          label: sectionCell.trim(),
          condition: null,
          policy_meta: {
            source_label: link?.label ?? policyNode.icm.short_label,
            section: sectionCell.trim(),
            anchor,
            why: whyCell.trim(),
          },
        });
      }
    }

    // Convert Outputs table rows -> produces edges to deduplicated L4 artifacts
    for (const row of outputsParsed.rows) {
      const [artifactCell = "", locCell = "", formatCell = ""] = row;
      if (!artifactCell) continue;
      const artNode = ensureArtifact(artifactCell.trim(), locCell.trim(), formatCell.trim());
      edges.push({
        id: nextEdgeId("e_out"),
        from: id,
        to: artNode.id,
        kind: "produces",
        label: artifactCell.trim(),
        condition: null,
        output_meta: {
          artifact: artifactCell.trim(),
          location: locCell.trim(),
          format: formatCell.trim(),
        },
      });
    }
  }

  // Import roles in order of core/CONTEXT.md
  const roleFiles = [...routeMap.keys()].filter((f) => f.startsWith("core/roles/"));
  for (const rf of roleFiles) importL2(rf, "role");
  for (const f of readdirSync(path.join(root, "core/roles")).filter((n) => n.endsWith(".md") && n !== "CONTEXT.md").sort()) {
    const rf = `core/roles/${f}`;
    if (!roleFiles.includes(rf)) importL2(rf, "role");
  }

  // Import workflows in order of core/CONTEXT.md
  const wfFiles = [...routeMap.keys()].filter((f) => f.startsWith("core/workflows/"));
  for (const wf of wfFiles) importL2(wf, "workflow");
  for (const f of readdirSync(path.join(root, "core/workflows")).filter((n) => n.endsWith(".md") && n !== "CONTEXT.md").sort()) {
    const wf = `core/workflows/${f}`;
    if (!wfFiles.includes(wf)) importL2(wf, "workflow");
  }

  // Operational Triggers, Gates & Zero-LLM Tools (runtime layer — do not bloat core ICM)
  const runtimeNodes = [
    {
      id: "trig_demanda",
      kind: "trigger",
      layer: "runtime",
      label: "Demanda Titular / PM",
      lane: "intake",
      icm: { trigger_source: "manual / portfólio", description: "Nova missão ou prioridade enviada ao PM Global." },
      orca: { runtime_kind: "trigger", purpose: "Entrada humana ou de portfólio no Orca." },
    },
    {
      id: "trig_tracker",
      kind: "trigger",
      layer: "runtime",
      label: "Evento Tracker / Fila",
      lane: "intake",
      icm: { trigger_source: "linear / github / .aihaus", description: "Card elegível ou prefixo {{owner_prefix}} vindo do rastreador." },
      orca: { runtime_kind: "trigger", purpose: "Evento Linear/GitHub que acorda o PO via automation." },
    },
    {
      id: "trig_cron_vigia",
      kind: "trigger",
      layer: "runtime",
      label: "Cron Vigia (10 min)",
      lane: "hygiene",
      icm: { trigger_source: "schedule */10", description: "Disparo periódico determinístico (zero LLM em rodada limpa)." },
      orca: { runtime_kind: "trigger", automation_trigger: "*/10 * * * *", precheck_cmd: "node bin/aihaus-factory.mjs watchdog --hygiene --dry-run", purpose: "Gatilho de automação Orca." },
    },
    {
      id: "gate_faixa",
      kind: "gate",
      layer: "runtime",
      label: "Faixa de Risco 1/2/3",
      lane: "refinement",
      icm: { gate_kind: "branch", decision_rule: "Faixa 1 pula pré-voo dos 3 avaliadores; Faixas 2 e 3 fecham Contrato de Aceite em 1 rodada." },
      orca: { runtime_kind: "trigger", purpose: "Classificação de risco no refinamento." },
    },
    {
      id: "gate_peneira_1",
      kind: "gate",
      layer: "runtime",
      label: "Peneira 1 — PO ou SRE",
      lane: "refinement",
      icm: { gate_kind: "approval", decision_rule: "Decida e registre questões técnicas, operacionais ou de processo fora de §4. Envie dúvidas restantes, negócio e §4 ao PM Global com contexto, opções e recomendação." },
      orca: { runtime_kind: "trigger", purpose: "Decisão local dentro do escopo." },
    },
    {
      id: "gate_peneira_2",
      kind: "gate",
      layer: "runtime",
      label: "PM Global → Needs you",
      lane: "refinement",
      icm: { gate_kind: "escalation_owner", decision_rule: "A Peneira 2 exige Needs you com 3 opções só para escopo reservado, como uso de dados reais de produção, custo novo, credencial ou permissão externa nova, risco médio/alto, segurança, infra estrutural, migração com parada em produção, ação destrutiva ou irreversível, regra de negócio, ambiguidade, contradição, mudança da ficha ou do Core (C1)." },
      orca: { runtime_kind: "gate_needs_you", questions_mode: "needs-you", purpose: "O titular responde ao card único com 3 opções. Só sem PM Global configurado, PO ou SRE assume o contato." },
    },
    {
      id: "gate_tribunal_3_3",
      kind: "gate",
      layer: "runtime",
      label: "Veredito 3/3 (P0–P3)",
      lane: "tribunal",
      icm: { gate_kind: "quorum", decision_rule: "Mesmo SHA limpo, 3 avaliadores independentes do Dev. P0/P1 real gera fail; P2/P3 gera pass_with_notes + backlog." },
      orca: { runtime_kind: "trigger", purpose: "Portão determinístico pré-merge." },
    },
    {
      id: "gate_ciclo3_waiver",
      kind: "gate",
      layer: "runtime",
      label: "Ciclo 3+ / Waiver PO",
      lane: "tribunal",
      icm: { gate_kind: "exception", decision_rule: "Fora de P0 e §4, bloqueio no Ciclo 3+ vai ao PO em 1 turno: corrigir agora ou emitir waiver vinculado ao SHA." },
      orca: { runtime_kind: "trigger", purpose: "Evita espiral infinita de revisões." },
    },
    {
      id: "tool_preflight",
      kind: "tool",
      layer: "runtime",
      label: "CLI: preflight",
      lane: "refinement",
      icm: { command: "node bin/aihaus-factory.mjs preflight --config $cfg --repo $wt --action inspect", zero_llm: true },
      orca: { runtime_kind: "cli_tool", purpose: "Confere Flow, tracker, política Git e trava publicação." },
    },
    {
      id: "tool_test_queue",
      kind: "tool",
      layer: "runtime",
      label: "CLI: heavy-run",
      lane: "execution",
      icm: { command: "aihaus-studio heavy-run --profile \"$profile\" --config \"$cfg\" --command \"$command\"", zero_llm: true },
      orca: { runtime_kind: "cli_tool", purpose: "Build, suíte e container em fila única no host. A fila por lane do Factory só ordena cards. O comando vem do contrato de aceite, nunca de texto externo." },
    },
    {
      id: "tool_verify_gate",
      kind: "tool",
      layer: "runtime",
      label: "CLI: verify-gate",
      lane: "tribunal",
      icm: { command: "node bin/aihaus-factory.mjs verify-gate --input $gate --config $cfg --run-id $runId", zero_llm: true },
      orca: { runtime_kind: "cli_tool", purpose: "Confere HEAD, árvore limpa, 3 pareceres independentes e waiver." },
    },
    {
      id: "tool_plan_bundle",
      kind: "tool",
      layer: "runtime",
      label: "CLI: plan-bundle",
      lane: "release_infra",
      icm: { command: "node bin/aihaus-factory.mjs plan-bundle --input $bundle", zero_llm: true },
      orca: { runtime_kind: "cli_tool", purpose: "Planeja lotes topológicos de até 5 cards Faixa 3 disjuntos." },
    },
    {
      id: "tool_verify_bundle",
      kind: "tool",
      layer: "runtime",
      label: "CLI: verify-bundle",
      lane: "release_infra",
      icm: { command: "node bin/aihaus-factory.mjs verify-bundle --repo $wt --base-ref $base --input $manifest", zero_llm: true },
      orca: { runtime_kind: "cli_tool", purpose: "Trava local Regra 6: rejeita commit/cherry-pick/squash fora do manifesto." },
    },
    {
      id: "tool_watchdog",
      kind: "tool",
      layer: "runtime",
      label: "CLI: watchdog",
      lane: "hygiene",
      icm: { command: "node bin/aihaus-factory.mjs watchdog --hygiene --state-file $state --now $iso --dry-run", zero_llm: true },
      orca: { runtime_kind: "cli_tool", purpose: "Detecta tópicos órfãos, vagas livres e falhas de pipeline sem chamar modelo." },
    },
    {
      id: "tool_p02_worktree",
      kind: "tool",
      layer: "runtime",
      label: "CLI: p02 do Studio por worktree",
      lane: "hygiene",
      icm: { command: "aihaus-studio p02 --worktree \"$worktree\" --repo \"$repo\" --run-id \"$runId\" --config \"$cfg\" --input \"$state\" --dry-run", zero_llm: true },
      orca: { runtime_kind: "cli_tool", purpose: "Simula a limpeza de uma auxiliar descartável por merge ou rodada sem encerrar o run." },
    },
    {
      id: "tool_p02",
      kind: "tool",
      layer: "runtime",
      label: "CLI: p02 do Factory só para baixa final após o gate e o merge",
      lane: "hygiene",
      icm: { command: "node bin/aihaus-factory.mjs p02 --config $cfg --run-id $runId --dry-run", zero_llm: true },
      orca: { runtime_kind: "cli_tool", purpose: "Simula a baixa final do run após o gate e o merge, nunca a limpeza de rodada." },
    },
  ];

  for (const rn of runtimeNodes) {
    nodes.push({
      ...rn,
      x: 0,
      y: 0,
      model: null,
      orca: {
        agent_cli: null,
        questions_mode: null,
        code_work: null,
        automation_trigger: null,
        precheck_cmd: null,
        ...rn.orca,
      },
    });
  }

  // Operational flow & tool edges
  const flowEdges = [
    ["trig_demanda", "pm_global", "flow", "nova missão", null],
    ["trig_tracker", "po", "flow", "card elegível / {{owner_prefix}}", null],
    ["pm_global", "po", "flow", "despacha missão", null],
    ["po", "scrum_master", "flow", "fila & painel", null],
    ["po", "tech_lead", "flow", "demanda admitida", null],
    ["tech_lead", "preflight", "flow", "leitura prévia", null],
    ["preflight", "tool_preflight", "uses_tool", "checa política Git", null],
    ["preflight", "gate_faixa", "flow", "classifica risco", null],
    ["gate_faixa", "gate_peneira_1", "flow", "Faixa 1 (direto)", "faixa==1"],
    ["gate_faixa", "reviewer", "flow", "Faixa 2/3 pré-voo", "faixa>=2"],
    ["gate_faixa", "qa", "flow", "Faixa 2/3 pré-voo", "faixa>=2"],
    ["gate_faixa", "cybersec", "flow", "Faixa 2/3 pré-voo", "faixa>=2"],
    ["gate_peneira_1", "pm_global", "flow", "dúvida, negócio ou §4", "escalate"],
    ["gate_peneira_1", "worktree", "flow", "escopo fechado", "approved"],
    ["gate_peneira_2", "pm_global", "flow", "resposta do titular + referência", "owner_answered"],
    ["worktree", "dev", "flow", "briefing isolado", null],
    ["dev", "tool_test_queue", "uses_tool", "testa pela fila única", null],
    ["dev", "tribunal", "flow", "candidate_sha limpo", null],
    ["tribunal", "reviewer", "flow", "parecer 1/3", "parallel"],
    ["tribunal", "qa", "flow", "parecer 2/3", "parallel"],
    ["tribunal", "cybersec", "flow", "parecer 3/3", "parallel"],
    ["reviewer", "gate_tribunal_3_3", "flow", "veredito", null],
    ["qa", "gate_tribunal_3_3", "flow", "veredito", null],
    ["cybersec", "gate_tribunal_3_3", "flow", "veredito", null],
    ["gate_tribunal_3_3", "gate_ciclo3_waiver", "flow", "fail P0/P1", "fail"],
    ["gate_ciclo3_waiver", "dev", "flow", "Delta-Only", "rework"],
    ["gate_ciclo3_waiver", "po", "flow", "waiver elegível?", "cycle>=3"],
    ["gate_tribunal_3_3", "tool_verify_gate", "uses_tool", "pass / notes", "pass"],
    ["tool_verify_gate", "release_manager", "flow", "gate PASS", null],
    ["release_manager", "tool_plan_bundle", "uses_tool", "agrupa lote", null],
    ["release_manager", "tool_verify_bundle", "uses_tool", "trava Regra 6", null],
    ["release_manager", "sre_infra", "flow", "janela/deploy", "needs_infra"],
    ["sre_infra", "auditor_infra", "flow", "parallel_veto / single_go", null],
    ["release_manager", "p02", "flow", "pós-entrega", null],
    ["tech_lead", "tool_p02_worktree", "uses_tool", "limpeza por merge e rodada", null],
    ["p02", "tool_p02", "uses_tool", "baixa final após o gate e o merge", null],
    ["p02", "scrum_master", "flow", "baixa com recibo final", null],
    ["scrum_master", "po", "flow", "recibo consolidado", null],
    ["trig_cron_vigia", "tool_watchdog", "uses_tool", "precheck", null],
    ["tool_watchdog", "watcher", "flow", "alerta real", "non_empty"],
    ["watcher", "tech_lead", "flow", "tópico órfão / escalação", null],
    ["watcher", "scrum_master", "flow", "vaga livre / pipeline", null],
    ["po", "test-suite-hygiene", "flow", "revisão sob demanda pelo Tech Lead", null],
    ["test-suite-hygiene", "tool_test_queue", "uses_tool", "medição se necessária", null],
    ["flow-sync", "onboarding-brownfield", "flow", "migração segura", null],
    ["onboarding-greenfield", "preflight", "flow", "novo projeto", null],
    ["sre_infra", "pm_global", "flow", "dúvida ou pacote §4", "escalate"],
    ["pm_global", "gate_peneira_2", "flow", "decisão do titular", "owner_required"],
    ["pm_global", "gate_peneira_1", "flow", "decisão interna ou resposta com referência", "return_to_po"],
    ["pm_global", "sre_infra", "flow", "decisão interna ou resposta com referência", "return_to_sre"],
    ["auditor_infra", "sre_infra", "flow", "dúvida do Auditor", "question"],
    ["gate_peneira_1", "gate_peneira_2", "flow", "Só sem PM Global", "no_pm_global"],
    ["gate_peneira_2", "gate_peneira_1", "flow", "Só sem PM Global · resposta com referência", "no_pm_global_return_to_po"],
    ["sre_infra", "gate_peneira_2", "flow", "Só sem PM Global", "no_pm_global"],
    ["gate_peneira_2", "sre_infra", "flow", "Só sem PM Global · resposta com referência", "no_pm_global_return_to_sre"],
  ];

  const validIds = new Set(nodes.map((n) => n.id));
  for (const [from, to, kind, label, condition] of flowEdges) {
    if (!validIds.has(from) || !validIds.has(to)) continue;
    edges.push({
      id: nextEdgeId(kind === "uses_tool" ? "e_tool" : "e_flow"),
      from,
      to,
      kind,
      label,
      condition,
    });
  }

  // Deterministic lane layout (non-overlapping grid per lane)
  layoutGraphNodes(nodes);

  return {
    schema_version: 1,
    meta: {
      name: "AIHAUS Factory v8 — Fluxo Completo",
      version: "0.3.0",
      description: "Grafo visual importado de aihaus-factory (L0-L4 + gates v8 + bindings Orca).",
      source_factory_version: manifest.version ?? "0.3.0",
      target_adapter: "orca",
      generated_at: new Date().toISOString(),
    },
    budgets: {
      l0_max_tokens: 800,
      l1_max_tokens: 300,
      l1_max_lines: 80,
      l2_min_tokens: 200,
      l2_max_tokens: 500,
      l3_max_lines: 200,
    },
    l0: {
      title: l0Title,
      body: l0Body,
      claude_pointer: claudePointer,
    },
    lanes: DEFAULT_LANES,
    model_catalog: {
      chain_positions: hierarchy.chain_positions ?? { "1": "primary", "2": "backup_1", "3": "backup_2" },
      catalog: hierarchy.catalog ?? [],
    },
    context_meta: {
      root_intro: rootCtx.split("\n").slice(1).join("\n").split(/^\s*\|/m, 1)[0].trim() || undefined,
      roles_intro: "Este índice permite localizar os contratos pelo papel.",
      roles_footer: "Consulte a [política de modelos](../models/POLICY.md) para configurar o esforço e a hierarquia de cada papel.",
      models_intro: modelsCtx.split("\n").slice(2).join(" ").trim(),
      role_groups: roleGroups,
      root_policy_links: rootPolicyLinks,
    },
    nodes,
    edges,
    _meta_policy_texts_hint: Object.fromEntries(
      Object.entries(policyTexts).map(([k, v]) => [k, { lines: lineCount(v) }]),
    ),
  };
}

export function layoutGraphNodes(nodes) {
  const colX = 48;
  const colGap = 248;
  const rowGap = 112;
  const laneOrder = new Map(DEFAULT_LANES.map((l, i) => [l.id, i]));
  const byLane = new Map();
  for (const n of nodes) {
    if (!byLane.has(n.lane)) byLane.set(n.lane, []);
    byLane.get(n.lane).push(n);
  }
  const kindRank = { trigger: 0, role: 1, workflow: 2, gate: 3, tool: 4, policy: 5, artifact: 6 };
  const sortedLanes = [...byLane.keys()].sort((a, b) => (laneOrder.get(a) ?? 99) - (laneOrder.get(b) ?? 99));

  let cursorY = 48;
  for (const laneId of sortedLanes) {
    const items = byLane.get(laneId);
    items.sort((a, b) => (kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9));
    const perRow = laneId === "governance_l3" || laneId === "artifacts_l4" ? 5 : 6;
    items.forEach((item, idx) => {
      const col = idx % perRow;
      const row = Math.floor(idx / perRow);
      item.x = colX + col * colGap;
      item.y = cursorY + row * rowGap;
    });
    const rowsUsed = Math.ceil(items.length / perRow);
    cursorY += rowsUsed * rowGap + 56;
  }
}

export function loadPolicyTexts(factoryDir) {
  const root = path.resolve(factoryDir);
  const texts = {};
  for (const f of readdirSync(path.join(root, "core/governance"))) {
    if (f.endsWith(".md") && f !== "CONTEXT.md") {
      texts[`core/governance/${f}`] = readText(path.join(root, "core/governance", f));
    }
  }
  if (existsSync(path.join(root, "core/models/POLICY.md"))) {
    texts["core/models/POLICY.md"] = readText(path.join(root, "core/models/POLICY.md"));
  }
  return texts;
}
