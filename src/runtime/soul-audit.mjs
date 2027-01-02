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

function loadProfile(data) {
  const { ok } = validateAutonomyConfig(data);
  if (!ok || data.organizations?.some(org => !Array.isArray(org.projects))) return null;
  const projects = data.organizations?.flatMap(org => org.projects) ?? data.projects;
  if (projects?.some(p => typeof p.id !== "string" || !p.id.trim())) return null;
  return { projects, policy: data.autonomy_policy ?? {}, spoc: data.needs_you_spoc };
}

function commandTable(usage) {
  const table = new Map();
  for (const row of usage) {
    const name = row.split(" ", 1)[0];
    const flags = table.get(name) ?? new Set();
    for (const flag of row.match(/--[\w-]+/g) ?? []) flags.add(flag);
    table.set(name, flags);
  }
  return table;
}

function filtered(name) {
  return /^(?:--)?[a-z][a-z0-9-]{0,39}$/.test(name) && !sensitive.test(name) ? name : "…";
}

const outputFlag = /^--(?:out(?:put)?|[\w-]+-out|output-file|log-file|dest(?:ination)?|save-to|write-to)(?:=|$)/;
const systemDrive = path.parse(process.env.SystemRoot ?? "").root.toLowerCase();

function checkPath(token, vault, line, add) {
  token = token.replace(/[,;]+$/, "").replace(/#.*$/, "").replace(/:\d+(?:[:-]\d+)?$/, "");
  if (!path.isAbsolute(token) || unsafe.test(token) || /[<>*?[\]{}$%|]|(?:AAAA|YYYY)-MM-DD/i.test(token)) return;
  if (/vault|cofre/i.test(token)) return;
  // Uma letra arbitrária pode apontar para um compartilhamento. Não sonde a unidade.
  if (process.platform === "win32") {
    if (!systemDrive || path.parse(token).root.replace("/", "\\").toLowerCase() !== systemDrive) return;
  } else if (/^\/[\p{L}\p{N}_-]+$/u.test(token)) return;
  const absolute = path.resolve(token).toLowerCase();
  if (vault && (absolute === vault || absolute.startsWith(vault + path.sep))) return;
  try { localStat(token); }
  catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error.code)) return;
    const ext = path.extname(token);
    add(line, "missing_path", "…/…" + (/^\.(json|md|mjs|js|ts|sh|ps1|txt|yaml|yml)$/i.test(ext) ? ext : ""));
  }
}

function checkCode(code, line, table, vault, add, creating = false) {
  const tokens = code.match(/(?:--[\w-]+=)?(?:"[^"]*"|'[^']*')|&&|\|\||[;|]|[^\s;|]+/g) ?? [];
  let options;
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    if (raw.startsWith("#")) break;
    if (/^(?:&&|\|\||[;|])$/.test(raw)) { options = undefined; continue; }
    const value = raw.replace(/^--[\w-]+=/, "");
    const token = value.replace(/^(["'])(.*)\1$/, "$2");
    const executable = /(?:^|[\\/])aihaus-studio(?:\.mjs|\.cmd)?$/.test(token);
    const ambiguous = token === value && tokens[i + 1] && !/^(?:--|#|[;|&])/.test(tokens[i + 1]);
    if (!creating && (!ambiguous || executable) && !outputFlag.test(raw) && !outputFlag.test(tokens[i - 1])) {
      checkPath(token, vault, line, add);
    }
    if (executable && (!i || /^(?:node|npx|&&|\|\||[;|$])$/.test(tokens[i - 1]))) {
      const command = tokens[i + 1];
      if (!command || !/^[a-z][\w-]*$/.test(command)) continue;
      i++;
      options = table.get(command);
      if (!options) add(line, "unknown_command", filtered(command));
    } else if (raw === "--") {
      options = undefined;
    } else if (options && /^--[a-z][\w-]*(?:=|$)/.test(raw)) {
      const key = raw.split("=", 1)[0];
      if (key !== "--help" && !options.has(key)) add(line, "unknown_option", filtered(key));
    }
  }
}

const negative = /\b(?:nunca|n[aã]o(?![-\s]+bloqueante\b)|jamais|evite|proibid[oa]s?|proibiç(?:ão|ões)|never|vedad[oa]s?|vetad[oa]s?|ningu[eé]m usa)\b/i;
const historical = /\b(?:revogad[oa]s?|substitu[ií]d[oa]s?|obsolet[oa]s?|descontinuad[oa]s?|depreciad[oa]s?|foi aposentad[oa]|deixou de existir|em vez de|agora se chama)\b/i;
const historyLabel = /\b(?:antig[oa]s?|histórico)\b(?!\s+(?:com|e)\b)|\bfoi removid[oa]\b|^removidos:/i;
const conditional = /\b(?:se|sem|caso|exemplo)\b/i;
const prefix = /^\s*(?:[-+*]\s+|\d+[.)]\s+)?/;
const incomplete = [
  { code: "missing_checks_green", detail: "--checks-green", required: /--checks-green\b/,
    trigger: /^(?:(?:para o|no) (?:portão|gate|verify-gate),?\s+)?(?:rode|execute|use|aplique)\s.*\bdiff-check\b/i,
    context: /\b(?:portão|gate|verify-gate|revisão final)\b/i },
  { code: "missing_reserve_reviewer", detail: "--reserve reviewer", required: /--reserve(?:\s+|=)<?(?:worker\|)?reviewer\b/i,
    trigger: /--reserve\b/, context: /\b(?:despach\w*|dispar\w*|acion\w*|cham\w*|deleg\w*)\s+(?:(?:os?|um|dois|três|\d+)\s+)?revisor(?:es)?\b/i },
  { code: "missing_heavy_run", detail: "heavy-run", required: /\bheavy-run\b/,
    trigger: /^(?!.*\b(?:no|pelo) CI\b)(?:rode|execute|dispare|enfileire)\s+(?:(?:builds?,?\s+(?:e\s+)?)?(?:todos? (?:os )?|os )?testes?|npm (?:run )?test|node --(?:run test|test))\b/i },
];

function checkProfile(lines, profile, add, bot, spocContext) {
  const { projects, spoc } = profile;
  const isSpoc = bot.replace(/[ -]/g, "_").toLowerCase() === spoc || lines.some(line => /^#\s+PM Global\b/i.test(line));
  let scope;
  let policy = profile.policy;
  for (const [i, text] of lines.entries()) {
    const match = text.match(/^project_id\s*[:=]\s*([\w-]+)\.?$/i);
    if (!match || !projects || /^(?:todos|global|nenhum|interno)$/i.test(match[1])) continue;
    const project = projects.find(p => p.id.toLowerCase() === match[1].toLowerCase());
    if (!project) add(i + 1, "project_unknown", "project_id", "decision");
    if (!project || (scope && scope !== project)) policy = null;
    else if (project.autonomy_policy && policy) policy = project.autonomy_policy;
    scope = project;
  }
  for (const [i, plain] of lines.entries()) {
    if (spoc && !isSpoc && !spocContext.has(i) && /^abra\s+(?:(?:um\s+)?cards?\s+)?needs you\s+(?:diret(?:o|amente)\s+)?(?:ao|para o)\s+titular[.!]?$/i.test(plain)) {
      add(i + 1, "spoc_bypass", "needs_you_spoc", "decision");
    }
    const count = plain.match(/^total de projetos:\s*(\d+)\.?$/i);
    if (projects && count && Number(count[1]) !== projects.length) add(i + 1, "project_count_mismatch", "projects", "decision");
    const assignment = plain.match(/^autonomy_policy(?:\.|\s*[:=]\s*(?:\{\s*)?)(\w+)\s*[:=]\s*(autonomous|needs_you)\s*\}?\.?$/);
    if (assignment && policy && Object.hasOwn(policy, assignment[1]) && policy[assignment[1]] !== assignment[2]) {
      add(i + 1, "policy_mismatch", "autonomy_policy." + assignment[1], "decision");
    }
  }
}

function excluded(prose, heading = false) {
  const swap = prose.search(/\btroque\b(?! de )/i);
  return negative.test(prose) || historical.test(prose) || historyLabel.test(prose) ||
    (!heading && /^evitar\b/i.test(prose.replace(prefix, ""))) || /·\s+virou\b|\bno lugar de\s+·|\bsubstitua\s+·+\s+por\b/i.test(prose) ||
    (swap >= 0 && /\bpor\b/i.test(prose.slice(swap)));
}

const item = /^\s*(?:[-+*]|\d+[.)])\s/;
const proviso = /^(?:só vale\b|exceção\s*:|sem (?:o )?PM Global(?: configurado)?[.!]?$|regra antiga|foi substituíd|é (?:vetado|exclusivo)|por meio do PM Global|na ausência do PM Global)/i;

// A máscara mantém as posições e deixa a pontuação do código fora da divisão em frases.
function instructions(source, check) {
  const headings = [], qualified = new Set(), spocContext = new Set(), queued = new Set();
  const lists = [];
  let pending, continuation = false, fence, skipFence;
  const lines = source.map((line, i) => {
    if (line.length > 8192) return "";
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker === fence) fence = null;
      else if (!skipFence && !line.trimStart().startsWith("#")) check(line, i + 1, true);
      return "";
    }
    if (!line.trim()) {
      if (pending?.adjacent) pending = undefined;
      continuation = false;
      return "";
    }
    const masked = line.replace(/`[^`]*`/g, code => "·".repeat(code.length));
    const heading = line.match(/^\s*(#{1,6})\s+(.+)/);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].replace(/[`*]/g, "").trim();
      // O título principal só rege a introdução. Os demais incluem subtítulos.
      headings[1] = undefined;
      headings.length = level;
      if (excluded(title, true)) headings[level] = "blocked";
      else if (/^(?:limites|evitar|vetos|fora do escopo)\b/i.test(title) ||
          (level >= 2 && /\bPM Global\b/i.test(title))) headings[level] = "spoc";
      else if (/\bdev(?:eloper)?\b/i.test(title) && /\busa a fila\b/i.test(title)) headings[level] = "queued";
      if (conditional.test(title) && !/[.!?;]$/.test(title)) qualified.add(i + 1);
      lists.length = 0;
      pending = undefined;
      continuation = false;
    }
    // Um rótulo em item só rege uma sublista. O primeiro item fixa o recuo dela.
    const indent = line.length - line.trimStart().length;
    const isItem = item.test(line);
    if (pending && indent <= pending.indent) pending = undefined;
    if (isItem || marker) {
      while (lists.length && indent < lists.at(-1).indent) lists.pop();
      if (pending) lists.push({ indent, kind: pending.kind });
    } else if (!indent) lists.length = 0;
    if (lists.length || pending) qualified.add(i);
    if (headings.includes("spoc")) spocContext.add(i);
    if (headings.includes("queued")) queued.add(i);
    pending = undefined;
    const blocked = lists.at(-1)?.kind === "blocked" || headings.includes("blocked");
    if (marker) {
      fence = marker;
      skipFence = blocked || continuation;
      continuation = false;
      return "";
    }
    if (blocked) return "";
    const next = source[i + 1]?.trim() ?? "";
    if (proviso.test(next)) qualified.add(i);
    let offset = 0, allowed = "";
    for (const prose of masked.split(/(?<=[.!?;])(?=\s)/)) {
      const part = line.slice(offset, offset + prose.length);
      offset += prose.length;
      const excludedHere = excluded(prose);
      const skip = continuation || excludedHere;
      // Uma ressalva entre parênteses não proíbe a lista inteira.
      const label = prose.replace(/\([^()]*\)|\*/g, "").trim();
      if (!heading && offset === line.length) {
        const parent = isItem ? indent : -1;
        if ((label.endsWith(":") && excluded(label)) ||
            /^(?:nunca(?: faça)?|never|proibições)$/i.test(label)) pending = { kind: "blocked", indent: parent };
        else if (proviso.test(label) || (conditional.test(label) && label.endsWith(":"))) {
          pending = { kind: "qualified", indent: parent, adjacent: !label.endsWith(":") };
        } else if (conditional.test(label) && !/[.!?;]$/.test(label)) qualified.add(i + 1);
      }
      continuation = (skip && /;$/.test(label) && /^\s+(?:nem|ou)\b/i.test(masked.slice(offset))) ||
        (excludedHere && !/[.!?;:]$/.test(label) && (!isItem || !item.test(next)));
      if (skip || (offset === line.length && !/[.!?;]$/.test(label) &&
          /^(?:foi (?:substituíd|removid)|deixou de existir)/i.test(next))) continue;
      check(part, i + 1, false, prose);
      if (!conditional.test(prose)) allowed += part;
    }
    return allowed;
  });
  return { lines, qualified, spocContext, queued };
}

function inspect(text, profile, table, add, bot, today, vault) {
  const source = text.replace(/\n$/, "").split("\n");
  if (source.length > MAX_LINES) add(MAX_LINES + 1, "line_budget_exceeded", String(MAX_LINES));
  const { lines, qualified, spocContext, queued } = instructions(source, (part, line, fenced, prose) => {
    if (fenced) checkCode(part, line, table, vault, add);
    else {
      const creation = prose.search(/\b(?:salve|grave|crie|gere(?=\s+·)|registre em|gravar em|sincronize para)\b/i);
      for (const match of part.matchAll(/`([^`]+)`/g)) {
        checkCode(match[1], line, table, vault, add, creation >= 0 && creation < match.index);
      }
    }
    for (const [, date] of part.matchAll(/\b(?:expira|expires|validade|válid[ao] até)\s{0,8}:?\s{0,8}(\d{4}-\d\d-\d\d)\b/gi)) {
      if (date < today && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date)) {
        add(line, "expired_rule", "validade");
      }
    }
  });
  const seen = new Set();
  let start = 0;
  for (const [i, line] of lines.entries()) {
    if (!line.trim() || /^#/.test(line)) { start = i + 1; continue; }
    if (!lines[i + 1]?.trim() || /^#/.test(lines[i + 1])) {
      const paragraph = source.slice(start, i + 1).join(" ").trim().replace(/\s+/g, " ");
      if (paragraph.length >= 40 && seen.has(paragraph)) add(start + 1, "duplicate_paragraph", "parágrafo");
      seen.add(paragraph);
      start = i + 1;
    }
  }
  const plain = lines.map(line => line.replace(prefix, "").replace(/[`*"]/g, "").trim());
  const all = text.replace(/[`*]/g, "");
  for (const { code, detail, required, trigger, context } of incomplete) {
    if (required.test(all)) continue;
    const index = plain.findIndex((line, i) => (code !== "missing_heavy_run" || !queued.has(i)) &&
      line.split(/[.;]\s+/).some(part => trigger.test(part) && (!context || context.test(part))));
    if (index >= 0) add(index + 1, code, detail);
  }
  // Uma frase isolada não basta para declarar uma contradição com o perfil.
  if (profile) checkProfile(plain.map((line, i) =>
    lines[i] === source[i] && !qualified.has(i) ? line : ""), profile, add, bot, spocContext);
}

export function auditSouls({ souls, profile, mirror, usage }) {
  const table = commandTable(usage);
  const issues = [];
  const findings = [];
  const by_code = {};
  let files_scanned = 0, total = 0, decision = 0;
  const now = new Date();
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, "0")).join("-");
  let config, vault;
  try {
    const data = JSON.parse(readText(profile));
    if (typeof data?.vault_dir === "string" && data.vault_dir) {
      vault = path.resolve(data.vault_dir.replace(/^~(?=[\\/])/, os.homedir())).toLowerCase();
    }
    config = loadProfile(data);
  } catch { /* A auditoria técnica independe do perfil. */ }
  if (!config) issues.push("invalid_profile");

  function list(dir, issue) {
    const names = new Map();
    if (!dir) return names;
    try {
      localStat(dir);
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        names.set(process.platform === "win32" ? entry.name.toLowerCase() : entry.name, entry.name);
      }
    } catch { issues.push(issue); }
    return names;
  }
  const active = list(souls, "souls_unavailable");
  const copies = list(mirror, "mirror_unavailable");
  for (const key of [...new Set([...active.keys(), ...copies.keys()])].sort()) {
    const name = active.get(key) ?? copies.get(key);
    const bot = /^[\p{L}\p{N} _.-]{1,100}$/u.test(name) && !sensitive.test(name) ? name : "…";
    const count = { technical: 0, decision: 0 };
    const add = (line, code, detail, kind = "technical") => {
      total++;
      if (kind === "decision") decision++;
      by_code[code] = (by_code[code] ?? 0) + 1;
      const finding = { bot, line, code, class: kind, detail };
      if (++count[kind] <= 50) findings.push(finding);
      else if (code === "mirror_diff") findings[findings.findLastIndex(f => f.class === kind)] = finding;
    };
    function read(dir, folder, side) {
      if (!folder) { add(1, side + "_missing", "SOUL.md"); return null; }
      try { return readText(path.join(dir, folder, "SOUL.md")); }
      catch (error) {
        if (error.code === "ENOENT") add(1, side + "_missing", "SOUL.md");
        else if (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") add(1, "binary_file", side);
        else add(1, ["unsafe_link", "binary_file", "file_too_large"].includes(error.message) ? error.message : "unreadable_file", side);
        return null;
      }
    }
    if (issues.includes("souls_unavailable")) break;
    const text = read(souls, active.get(key), "soul");
    if (text !== null) {
      files_scanned++;
      inspect(text, config, table, add, bot, today, vault);
    }
    if (mirror && !issues.includes("mirror_unavailable") && text !== null) {
      const other = read(mirror, copies.get(key), "mirror");
      if (other !== null && other !== text) {
        const original = text.split("\n");
        const copy = other.split("\n");
        let i = 0;
        while (original[i] === copy[i]) i++;
        add(i + 1, "mirror_diff", "SOUL.md", "decision");
      }
    }
  }
  const summary = { total_findings: total, technical: total - decision, decision, by_code,
    truncated: total > findings.length, omitted_findings: total - findings.length };
  const status = issues.length ? "partial" : decision ? "conflict_needs_you" : findings.length ? "needs_prune" : "healthy";
  return { ok: status === "healthy", status, files_scanned, issues, summary, findings, model_calls: 0 };
}
