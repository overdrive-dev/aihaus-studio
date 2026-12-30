/* Standalone ICM Doctor — validates compiled core/ bundles offline
 * without requiring any external repository.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { estimateTokens, lineCount } from "../icm-core.mjs";

const SECRET_RE = /(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})/;
const LINK_RE = /\[[^\]]*\]\(([^)#]+)(?:#[^)]*)?\)/g;

function listMd(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => path.join(dir, e.name))
    .sort();
}

function wordShingles16(text) {
  const words = String(text || "").toLowerCase().replace(/[^a-z0-9à-ÿ\s]/gi, " ").split(/\s+/).filter(Boolean);
  const out = new Set();
  for (let i = 0; i + 16 <= words.length; i += 1) {
    out.add(words.slice(i, i + 16).join(" "));
  }
  return out;
}

export function runIcmDoctor({ dir, strict = false } = {}) {
  const root = path.resolve(dir);
  const issues = [];
  const warnings = [];
  const addIssue = (code, file, detail = "") => issues.push({ code, file, detail });
  const addWarn = (code, file, detail = "") => (strict ? addIssue : warnings.push.bind(warnings))({ code, file, detail });

  // 1. L0
  const l0Path = path.join(root, "core/roles/templates/AGENTS.md");
  let l0Text = "";
  if (!existsSync(l0Path)) {
    addIssue("l0_missing", "core/roles/templates/AGENTS.md");
  } else {
    l0Text = readFileSync(l0Path, "utf8");
    const t = estimateTokens(l0Text);
    if (t > 800) addIssue("l0_budget_exceeded", "core/roles/templates/AGENTS.md", `${t} > 800 tok`);
    if (SECRET_RE.test(l0Text)) addIssue("secret_detected", "core/roles/templates/AGENTS.md");
  }
  const l0Shingles = wordShingles16(l0Text);

  // 2. L1
  const l1Path = path.join(root, "core/CONTEXT.md");
  if (!existsSync(l1Path)) {
    addIssue("l1_missing", "core/CONTEXT.md");
  } else {
    const l1Text = readFileSync(l1Path, "utf8");
    const t = estimateTokens(l1Text);
    const l = lineCount(l1Text);
    if (t > 300) addIssue("l1_budget_exceeded", "core/CONTEXT.md", `${t} > 300 tok`);
    if (l > 80) addIssue("l1_lines_exceeded", "core/CONTEXT.md", `${l} > 80 lines`);
  }

  // 3. L2 roles & workflows
  const l2Files = [
    ...listMd(path.join(root, "core/roles")),
    ...listMd(path.join(root, "core/workflows")),
  ].filter((f) => path.basename(f) !== "CONTEXT.md");

  for (const abs of l2Files) {
    const rel = path.relative(root, abs).replace(/\\/g, "/");
    const txt = readFileSync(abs, "utf8");
    const h2 = [...txt.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1].trim());
    if (h2.join("|") !== "Inputs|Process|Outputs") {
      addIssue("l2_sections_invalid", rel, `esperado Inputs|Process|Outputs, achado ${h2.join("|")}`);
    }
    const tok = estimateTokens(txt);
    if (tok < 200 || tok > 500) {
      if (strict) addIssue("l2_budget_incompatible", rel, `${tok} tok (faixa 200–500)`);
      else warnings.push({ code: "l2_budget_warning", file: rel, detail: `${tok} tok (faixa 200–500)` });
    }
    if (SECRET_RE.test(txt)) addIssue("secret_detected", rel);
    for (const m of txt.matchAll(LINK_RE)) {
      const target = m[1];
      if (/^https?:/i.test(target)) continue;
      if (target.endsWith("CONTEXT.md")) addIssue("icm_pointer_cycle", rel, target);
      if (target.includes("..")) {
        const resolved = path.resolve(path.dirname(abs), target);
        if (!existsSync(resolved) && !target.includes("governance/")) {
          addWarn("broken_link", rel, target);
        }
      }
    }
  }

  // 4. L3 governance
  const l3Files = listMd(path.join(root, "core/governance")).filter((f) => path.basename(f) !== "CONTEXT.md");
  for (const abs of l3Files) {
    const rel = path.relative(root, abs).replace(/\\/g, "/");
    const txt = readFileSync(abs, "utf8");
    const l = lineCount(txt);
    if (l > 200) addIssue("l3_lines_exceeded", rel, `${l} > 200 lines`);
    if (SECRET_RE.test(txt)) addIssue("secret_detected", rel);
    for (const s of wordShingles16(txt)) {
      if (l0Shingles.has(s)) {
        addIssue("l3_duplicated_in_l0", rel);
        break;
      }
    }
  }

  const status = issues.length > 0 ? "unhealthy" : warnings.length > 0 ? "warnings" : "healthy";
  return {
    ok: issues.length === 0,
    status,
    dir: root,
    l2_count: l2Files.length,
    l3_count: l3Files.length,
    issue_count: issues.length,
    warning_count: warnings.length,
    issues,
    warnings,
    model_calls: 0,
  };
}
