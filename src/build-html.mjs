import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

function escapeScriptClose(text) {
  return String(text).replace(/<\/script/gi, "<\\/script");
}

function coreToBrowserScript(source) {
  // Strip ESM `export ` keywords and attach exported symbols on window.IcmCore
  const exported = [];
  const transformed = source.replace(/^export\s+(function|const)\s+([A-Za-z0-9_]+)/gm, (_, kw, name) => {
    exported.push(name);
    return `${kw} ${name}`;
  });
  return `(() => {\n${transformed}\nwindow.IcmCore = { ${exported.join(", ")} };\n})();`;
}

export function renderStandaloneHtml(graph, { serverMode = false } = {}) {
  const templatePath = path.join(root, "ui/studio.template.html");
  const corePath = path.join(root, "src/icm-core.mjs");
  const template = readFileSync(templatePath, "utf8");
  const coreSource = readFileSync(corePath, "utf8");
  const coreBrowser = escapeScriptClose(coreToBrowserScript(coreSource));
  const compactGraph = { ...graph };
  delete compactGraph._meta_policy_texts_hint;
  const graphJson = escapeScriptClose(JSON.stringify(compactGraph));
  const configJson = escapeScriptClose(JSON.stringify({ serverMode }));

  return template
    .replace("/*__ICM_CORE__*/", () => coreBrowser)
    .replace("__INITIAL_GRAPH_JSON__", () => graphJson)
    .replace("__STUDIO_CONFIG_JSON__", () => configJson);
}

export function buildStandaloneHtml(graph, outPath) {
  const html = renderStandaloneHtml(graph, { serverMode: false });
  const abs = path.resolve(outPath);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, html, "utf8");
  const bytes = Buffer.byteLength(html, "utf8");
  return {
    ok: true,
    out: abs,
    bytes,
    kb: Number((bytes / 1024).toFixed(1)),
    under_512kb: bytes < 512 * 1024,
  };
}
