import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

function escapeScriptClose(text) {
  return String(text).replace(/<\/script/gi, "<\\/script");
}

function stripEsmModule(source, exportNames) {
  const cleaned = source
    .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^export\s+(function|const)\s+([A-Za-z0-9_]+)/gm, "$1 $2");
  return `${cleaned}\n${exportNames}`;
}

export function renderFlowchartHtml(jornada, { serverMode = false } = {}) {
  const templatePath = path.join(root, "ui/flowchart.template.html");
  const coreSource = readFileSync(path.join(root, "src/icm-core.mjs"), "utf8");
  const transSource = readFileSync(path.join(root, "src/jornada-to-icm.mjs"), "utf8");
  const template = readFileSync(templatePath, "utf8");

  const coreExported = [];
  const coreClean = coreSource.replace(/^export\s+(function|const)\s+([A-Za-z0-9_]+)/gm, (_, kw, name) => {
    coreExported.push(name);
    return `${kw} ${name}`;
  });
  const combinedRuntime = escapeScriptClose(
    `(() => {\n${coreClean}\n${stripEsmModule(transSource, "")}\nwindow.JornadaIcm = { estimateTokens, lineCount, headingKey, relativePolicyHref, translateJornadaToIcm };\n})();`,
  );

  const graphJson = escapeScriptClose(JSON.stringify(jornada));
  const configJson = escapeScriptClose(JSON.stringify({ serverMode }));

  return template
    .replace("/*__JORNADA_RUNTIME__*/", () => combinedRuntime)
    .replace("__INITIAL_JORNADA_JSON__", () => graphJson)
    .replace("__FLOWCHART_CONFIG_JSON__", () => configJson);
}

export function buildFlowchartHtml(jornada, outPath) {
  const html = renderFlowchartHtml(jornada, { serverMode: false });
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
