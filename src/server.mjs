import http from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { compileGraph, validateGraph } from "./icm-core.mjs";
import { writeCompiled } from "./icm-output.mjs";
import { loadPolicyTexts } from "./reverse-parser.mjs";
import { renderStandaloneHtml } from "./build-html.mjs";
import { renderFlowchartHtml } from "./build-flowchart-html.mjs";
import { translateJornadaToIcm } from "./jornada-to-icm.mjs";
import { verifyWithFactory } from "./cli.mjs";

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 10 * 1024 * 1024) {
        reject(new Error("Payload excede 10 MB."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data, null, 2));
}

export function startServer({ graphPath, factoryDir = null, port = 4173, mode = "studio" }) {
  const root = path.resolve(path.dirname(graphPath), "..");
  const outCompileDir = path.join(root, "dist/compiled-icm");

  function save(graph, files, check) {
    const written = writeCompiled(root, Object.fromEntries(Object.entries(files)
      .map(([file, text]) => ["dist/compiled-icm/" + file, text])), check);
    mkdirSync(path.dirname(graphPath), { recursive: true });
    writeFileSync(graphPath, JSON.stringify(graph, null, 2) + "\n", "utf8");
    return written.length;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const graph = JSON.parse(readFileSync(graphPath, "utf8"));
        const html = mode === "flowchart"
          ? renderFlowchartHtml(graph, { serverMode: true })
          : renderStandaloneHtml(graph, { serverMode: true });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/graph") {
        const graph = JSON.parse(readFileSync(graphPath, "utf8"));
        sendJson(res, 200, { ok: true, mode, graphPath, factoryDir, graph });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/save") {
        const body = await readBody(req);
        const graph = body?.graph ?? body;
        if (mode === "flowchart") {
          const translated = translateJornadaToIcm(graph);
          save(graph, translated.files, true);
          sendJson(res, 200, { ok: true, saved: graphPath, stats: translated.stats });
        } else {
          const policyTexts = factoryDir ? loadPolicyTexts(factoryDir) : undefined;
          const validation = validateGraph(graph, { policyTexts });
          save(graph, compileGraph(graph).files, true);
          sendJson(res, 200, { ok: true, saved: graphPath, validation });
        }
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/translate") {
        const body = await readBody(req);
        const graph = body?.graph ?? JSON.parse(readFileSync(graphPath, "utf8"));
        const translated = translateJornadaToIcm(graph);
        sendJson(res, 200, { ok: true, ...translated });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/compile") {
        const body = await readBody(req);
        const graph = body?.graph ?? JSON.parse(readFileSync(graphPath, "utf8"));
        const policyTexts = factoryDir ? loadPolicyTexts(factoryDir) : undefined;
        const validation = validateGraph(graph, { policyTexts });
        const compiled = compileGraph(graph);
        const written = save(graph, compiled.files, false);
        sendJson(res, 200, {
          ok: validation.status === "healthy",
          graphPath,
          compiled_dir: outCompileDir,
          written_count: written,
          validation,
          summary: compiled.summary,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/verify") {
        if (!factoryDir) {
          sendJson(res, 400, { ok: false, error: "Servidor iniciado sem --factory." });
          return;
        }
        const body = await readBody(req);
        const graph = body?.graph ?? JSON.parse(readFileSync(graphPath, "utf8"));
        const result = await verifyWithFactory(graph, factoryDir);
        sendJson(res, result.ok ? 200 : 422, result);
        return;
      }
      sendJson(res, 404, { ok: false, error: "not_found" });
    } catch (err) {
      sendJson(res, err.message?.startsWith("invalid_output_path") ? 422 : 500, { ok: false, error: err?.message ?? String(err) });
    }
  });

  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(JSON.stringify({
      ok: true,
      url: `http://127.0.0.1:${port}`,
      graphPath,
      factoryDir,
      compiled_dir: outCompileDir,
    }, null, 2) + "\n");
  });
  return server;
}
