import { closeSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateAutonomyConfig } from "./autonomy-policy.mjs";

const MAX_LINES = 60;
const MAX_BYTES = 256 * 1024;
const unsafe = /^(?:[\\/]{2}|[a-z]:[\\/]{2})|(?:^|[\\/])\.aihaus-vault(?:[\\/]|$)/i;
const sensitive = /(?:token|secret|segredo|senha|password|passphrase|api-?key|sk-|ghp_|[a-z0-9]{24})/i;

// Em algumas versões do Node no Windows, Dirent descreve junções como pastas.
function localStat(file) {
  if (unsafe.test(file)) throw new Error("unsafe_link");
  const absolute = path.resolve(file);
  let current = path.parse(absolute).root;
  let stat;
  for (const part of absolute.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    stat = lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error("unsafe_link");
  }
  return stat;
}

function readText(file) {
  const stat = localStat(file);
  if (!stat.isFile()) throw new Error("unreadable_file");
  if (stat.size > MAX_BYTES) throw new Error("file_too_large");
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset);
      if (!n) break;
      offset += n;
    }
    if (offset !== stat.size) throw new Error("unreadable_file");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new Error("binary_file");
    return text.replace(/\r\n?/g, "\n");
  } finally { closeSync(fd); }
}

function loadProfile(file) {
  const data = JSON.parse(readText(file));
  const { ok, autonomy_policy } = validateAutonomyConfig(data);
  if (!ok || data.organizations?.some(org => !Array.isArray(org.projects))) return null;
  const projects = data.organizations?.flatMap(org => org.projects) ?? data.projects;
  if (projects?.some(p => typeof p.id !== "string" || !p.id.trim())) return null;
  const vault = typeof data.vault_dir === "string" && data.vault_dir
    ? path.resolve(data.vault_dir.replace(/^~(?=[\\/])/, os.homedir())).toLowerCase() : null;
  return { projects, vault, policy: autonomy_policy, spoc: data.needs_you_spoc };
}

// A ajuda agrupa variantes por comando. Algumas opções aceitas ainda não aparecem nela.
function commandTable(usage) {
  const extra = {
    "diff-check": "head working-tree complex-bundle owner-request max-quick-lines",
    "memory-prune": "max-role-lines max-project-lines now",
    watchdog: "now hygiene",
    "test-queue": "lane now",
    p02: "dry-run now",
    kanban: "title priority assignee parent notes now id to receipt reason status owner-prefix auto-assignees active-slots max-slots",
    vault: "force ref value-stdin kind env expires notes scope namespace days now passphrase-stdin",
  };
  const table = new Map();
  for (const row of usage) {
    const name = row.split(" ", 1)[0];
    const flags = table.get(name) ?? new Set(extra[name]?.split(" ").map(key => "--" + key));
    for (const flag of row.match(/--[\w-]+/g) ?? []) flags.add(flag);
    table.set(name, flags);
  }
  return table;
}

function filtered(name) {
  return /^(?:--)?[a-z][a-z0-9-]{0,39}$/.test(name) && !sensitive.test(name) ? name : "…";
}

function checkPath(token, vault, line, add) {
  if (!path.isAbsolute(token) || unsafe.test(token) || /[<>*?[\]{}$%|]/.test(token) ||
      (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(token))) return;
  const absolute = path.resolve(token).toLowerCase();
  if (vault && (absolute === vault || absolute.startsWith(vault + path.sep))) return;
  try { localStat(token); }
  catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error.code)) return;
    const ext = path.extname(token);
    add(line, "missing_path", "…/…" + (/^\.(json|md|mjs|js|ts|sh|ps1|txt|yaml|yml)$/i.test(ext) ? ext : ""));
  }
}

function checkCode(code, line, table, vault, add) {
  const tokens = code.match(/(?:--[\w-]+=)?(?:"[^"]*"|'[^']*')|\S+/g) ?? [];
  let options;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i].replace(/^(["'])(.*)\1$/, "$2");
    if (/^(?:&&|\|\||[;|])$/.test(token)) { options = undefined; continue; }
    checkPath(token.replace(/^--[\w-]+=/, "").replace(/^(["'])(.*)\1$/, "$2"), vault, line, add);
    if (/(?:^|[\\/])aihaus-studio(?:\.mjs|\.cmd)?$/.test(token) &&
        (!i || /^(?:node|npx|&&|\|\||[;|$])$/.test(tokens[i - 1]))) {
      const command = tokens[++i];
      if (!command || !/^[a-z][\w-]*$/.test(command)) continue;
      options = table.get(command);
      if (!options) add(line, "unknown_command", filtered(command));
    } else if (options && token === "--") {
      options = undefined;
    } else if (options && /^--[a-z][\w-]*(?:=|$)/.test(tokens[i])) {
      const key = token.split("=", 1)[0];
      if (!options.has(key)) add(line, "unknown_option", filtered(key));
    }
  }
}

const negative = /\b(?:nunca|não|jamais|sem|evite|proibido|exemplo|se|caso)\b/i;
const incomplete = [
  { code: "missing_checks_green", detail: "--checks-green", required: /--checks-green\b/,
    trigger: /\bdiff-check\b/i, context: /\b(?:portão|gate|verify-gate|revisão final)\b/i },
  { code: "missing_reserve_reviewer", detail: "--reserve reviewer", required: /--reserve(?:\s+|=)<?(?:worker\|)?reviewer\b/i,
    trigger: /--reserve\b/, context: /\b(?:despach\w*|dispar\w*|acion\w*|cham\w*|deleg\w*)\s+(?:(?:os?|um|dois|três|\d+)\s+)?revisor(?:es)?\b/i },
  { code: "missing_heavy_run", detail: "heavy-run", required: /\bheavy-run\b/,
    trigger: /\b(?:(?:rode|rodar|execut[ea]r?|dispar[ea]r?|enfileir[ea]r?)\s+(?:builds?,?\s+(?:e\s+)?)?(?:todos? (?:os )?|os )?testes?|npm (?:run )?test|node --(?:run test|test))\b/i },
];

function checkProfile(lines, profile, add, bot) {
  const { projects, spoc } = profile;
  const isSpoc = bot.replace(/[ -]/g, "_").toLowerCase() === spoc || lines.some(line => /^#\s+PM Global\b/i.test(line));
  let scope;
  let policy = profile.policy;
  for (const [i, text] of lines.entries()) {
    const match = text.match(/^\s*(?:[-#*]+\s*)?`?(?:project_id|projeto)`?\s*[:=]\s*`?([\w-]+)`?\.?\s*$/i)
      ?? text.match(/^\s*(?:#\s*)?(?:PO de|projeto) `([\w-]+)`/i)
      ?? text.match(/Product Owner exclusivo do projeto \*\*([^*]+)\*\*/i);
    if (!match || !projects || negative.test(text)) continue;
    const project = projects.find(p => [p.id, p.name].some(n => typeof n === "string" && n.toLowerCase() === match[1].toLowerCase()));
    if (!project) add(i + 1, "project_unknown", "project_id", "decision");
    // Sem um único projeto identificável, a política aplicável é ambígua.
    if (!project || (scope && scope !== project)) policy = null;
    else if (project.autonomy_policy && policy) policy = validateAutonomyConfig(project, { scope: "project" }).autonomy_policy;
    scope = project;
  }
  for (const [i, text] of lines.entries()) {
    if (negative.test(text)) continue;
    const plain = text.replace(/[`*"]/g, "");
    if (spoc && !isSpoc && /^\s*(?:[-#>]\s*|\d+[.)]\s*)?(?:abra|abrir)\s+(?:(?:um\s+)?cards?\s+)?needs you\s+(?:diret(?:o|amente)\s+)?(?:ao|para o)\s+titular\b/i.test(plain)) {
      add(i + 1, "spoc_bypass", "needs_you_spoc", "decision");
    }
    const count = plain.match(/\btotal de projetos\s*[:=]\s*(\d+)\b/i)
      ?? plain.match(/\b(?:agência|perfil) (?:tem|reúne|com) (\d+) projetos?\b/i)
      ?? plain.match(/\b\d+ organizações\s*\((\d+) projetos\)/i);
    if (projects && count && Number(count[1]) !== projects.length) add(i + 1, "project_count_mismatch", "projects", "decision");
    for (const [, key, value] of plain.matchAll(/\bautonomy_policy(?:\.|\s*[:=]\s*\{?\s*)(\w+)\s*[:=]\s*(autonomous|needs_you)\b/g)) {
      if (policy && Object.hasOwn(policy, key) && policy[key] !== value) add(i + 1, "policy_mismatch", "autonomy_policy." + key, "decision");
    }
  }
}

function inspect(text, profile, table, add, bot) {
  const lines = text.replace(/\n$/, "").split("\n");
  if (lines.length > MAX_LINES) add(MAX_LINES + 1, "line_budget_exceeded", String(MAX_LINES));
  const seen = new Set();
  let fence, start = 0;
  const today = new Date().toISOString().slice(0, 10);
  for (const [i, line] of lines.entries()) {
    if (line.length > 8192) { lines[i] = ""; start = i + 1; continue; }
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (marker || fence) {
      if (!marker) checkCode(line, i + 1, table, profile?.vault, add);
      else if (!fence || marker === fence) fence = fence ? null : marker;
      lines[i] = "";
      start = i + 1;
      continue;
    }
    for (const [, code] of line.matchAll(/`([^`]+)`/g)) checkCode(code, i + 1, table, profile?.vault, add);
    const date = line.match(/\b(?:expira|expires|validade|válid[ao] até)\s*:?\s*(\d{4}-\d\d-\d\d)\b/i)?.[1];
    if (date && date < today && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date)) {
      add(i + 1, "expired_rule", "validade");
    }
    if (!line.trim() || /^#/.test(line)) { start = i + 1; continue; }
    if (!lines[i + 1]?.trim() || /^#/.test(lines[i + 1])) {
      const paragraph = lines.slice(start, i + 1).join(" ").trim().replace(/\s+/g, " ");
      if (paragraph.length >= 40 && seen.has(paragraph)) add(start + 1, "duplicate_paragraph", "parágrafo");
      seen.add(paragraph);
      start = i + 1;
    }
  }
  const plain = lines.map(line => line.replace(/[`*]/g, ""));
  const instructions = text.replace(/[`*]/g, "");
  const affirmative = (line, rule) => line.split(/[.;]\s+/).some(part => rule.test(part) && !negative.test(part));
  for (const { code, detail, required, trigger, context } of incomplete) {
    if (required.test(instructions) || (context && !plain.some(line => affirmative(line, context)))) continue;
    const index = plain.findIndex(line => affirmative(line, trigger));
    if (index >= 0) add(index + 1, code, detail);
  }
  if (profile) checkProfile(lines, profile, add, bot);
}

export function auditSouls({ souls, profile, mirror, usage }) {
  const table = commandTable(usage);
  const issues = [];
  const findings = [];
  let files_scanned = 0;
  let config;
  try { config = loadProfile(profile); } catch { /* A auditoria técnica independe do perfil. */ }
  if (!config) issues.push("invalid_profile");

  function list(dir, issue) {
    try {
      localStat(dir);
      return readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() || e.isSymbolicLink()).map(e => e.name);
    } catch { issues.push(issue); return []; }
  }
  const active = list(souls, "souls_unavailable");
  const copies = mirror ? list(mirror, "mirror_unavailable") : [];
  for (const name of [...new Set([...active, ...copies])].sort()) {
    const bot = /^[\p{L}\p{N} _.-]{1,100}$/u.test(name) && !sensitive.test(name) ? name : "…";
    const add = (line, code, detail, kind = "technical") => findings.push({ bot, line, code, class: kind, detail });
    function read(dir, side) {
      try { return readText(path.join(dir, name, "SOUL.md")); }
      catch (error) {
        if (error.code === "ENOENT") add(1, side + "_missing", "SOUL.md");
        else if (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") add(1, "binary_file", side);
        else add(1, ["unsafe_link", "binary_file", "file_too_large"].includes(error.message) ? error.message : "unreadable_file", side);
        return null;
      }
    }
    if (issues.includes("souls_unavailable")) break;
    const text = read(souls, "soul");
    if (text !== null) {
      files_scanned++;
      inspect(text, config, table, add, bot);
    }
    if (mirror && !issues.includes("mirror_unavailable") && text !== null) {
      const other = read(mirror, "mirror");
      if (other !== null && other !== text) {
        const original = text.split("\n");
        const copy = other.split("\n");
        let i = 0;
        while (original[i] === copy[i]) i++;
        add(i + 1, "mirror_diff", "SOUL.md");
      }
    }
  }
  const decision = findings.filter(f => f.class === "decision").length;
  const by_code = {};
  for (const { code } of findings) by_code[code] = (by_code[code] ?? 0) + 1;
  const summary = { total_findings: findings.length, technical: findings.length - decision, decision, by_code };
  const status = issues.length ? "partial" : decision ? "conflict_needs_you" : findings.length ? "needs_prune" : "healthy";
  return { ok: status === "healthy", status, files_scanned, issues, summary, findings, model_calls: 0 };
}
