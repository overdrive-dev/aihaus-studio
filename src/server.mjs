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

const MAX_BODY = 10 * 1024 * 1024;
const TOO_LARGE = "Payload excede 10 MB.";

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    function collect(chunk) {
      total += chunk.length;
      if (total > MAX_BODY) {
        req.off("data", collect);
        chunks.length = 0;
        reject(new Error(TOO_LARGE));
        return;
      }
      chunks.push(chunk);
    }
    req.on("data", collect);
    req.on("end", () => {
      if (total > MAX_BODY) return;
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
  const text = JSON.stringify(data, null, 2);
  const headers = { "Content-Type": "application/json; charset=utf-8" };
  const req = res.req;
  if (status < 400 || req.readableEnded || req.complete) {
    res.writeHead(status, headers);
    return res.end(text);
  }
  // Entregue a resposta completa antes de encerrar um envio ainda em curso.
  res.writeHead(status, { ...headers, "Content-Length": Buffer.byteLength(text), Connection: "close" });
  res.write(text);
  let discarded = 0;
  const timer = setTimeout(finish, 2000);
  function finish() {
    clearTimeout(timer);
    if (!res.writableEnded) res.end();
  }
  req.on("data", (chunk) => {
    discarded += chunk.length;
    if (discarded >= MAX_BODY) req.pause();
  });
  req.once("end", finish);
  res.once("close", () => clearTimeout(timer));
}

export function startServer({ graphPath, factoryDir = null, port = 4173, mode = "studio" }) {
  const root = path.resolve(path.dirname(graphPath), "..");
  const outCompileDir = path.join(root, "dist/compiled-icm");

  function save(graph, files, check) {
    const written = writeCompiled(outCompileDir, files, check, root, { warn: true });
    mkdirSync(path.dirname(graphPath), { recursive: true });
    writeFileSync(graphPath, JSON.stringify(graph, null, 2) + "\n", "utf8");
    return written.length;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host?.toLowerCase();
      const localPort = req.socket.localPort;
      if (req.headersDistinct.host?.length !== 1 || !["127.0.0.1", "localhost", "[::1]"].some((name) =>
        host === name + ":" + localPort || (localPort === 80 && host === name))) {
        return sendJson(res, 403, { ok: false, error: "Host deve indicar o servidor local na porta em uso." });
      }
      const base = new URL("http://" + host);
      if (req.method === "POST") {
        const { origin, "sec-fetch-site": site, "content-type": type } = req.headers;
        if (origin !== undefined && origin !== base.origin) {
          return sendJson(res, 403, { ok: false, error: "Origin deve coincidir com a origem do servidor." });
        }
        if (origin === undefined && site !== undefined && !["same-origin", "none"].includes(site)) {
          return sendJson(res, 403, { ok: false, error: "Sec-Fetch-Site indica outra origem." });
        }
        if (req.headersDistinct["content-type"]?.length !== 1 ||
            !/^application\/json(?:\s*;\s*charset\s*=\s*(?:[\w.-]+|"[\w.-]+"))?$/i.test(type ?? "")) {
          return sendJson(res, 415, { ok: false, error: "Content-Type deve ser application/json, com ou sem charset." });
        }
        if (Number(req.headers["content-length"]) > MAX_BODY) {
          return sendJson(res, 413, { ok: false, error: TOO_LARGE });
        }
      }
      const url = new URL(req.url ?? "/", base);
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const graph = JSON.parse(readFileSync(graphPath, "utf8"));
        const html = mode === "flowchart"
          ? renderFlowchartHtml(graph, { serverMode: true })
          : renderStandaloneHtml(graph, { serverMode: true });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "frame-ancestors 'none'" });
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
      const status = err.message === TOO_LARGE ? 413 : err.message?.startsWith("invalid_output_path") ? 422 : 500;
      sendJson(res, status, { ok: false, error: err?.message ?? String(err) });
    }
  });

  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(JSON.stringify({
      ok: true,
      url: `http://127.0.0.1:${server.address().port}`,
      graphPath,
      factoryDir,
      compiled_dir: outCompileDir,
    }, null, 2) + "\n");
  });
  return server;
}
