import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertGraphPaths, compileGraph, validateGraph } from "./icm-core.mjs";
import { writeCompiled } from "./icm-output.mjs";
import { importFactoryGraph, loadPolicyTexts } from "./reverse-parser.mjs";
import { buildStandaloneHtml } from "./build-html.mjs";
import { buildFlowchartHtml } from "./build-flowchart-html.mjs";
import { translateJornadaToIcm } from "./jornada-to-icm.mjs";
import { startServer } from "./server.mjs";
import {
  checkExpiry,
  deleteSecret,
  doctorVault,
  getSecret,
  initVault,
  listSecrets,
  rotatePassphrase,
  setSecret,
} from "./vault.mjs";
import { LEVEL_RANK, runDiffCheck } from "./runtime/diff-check.mjs";
import { brief } from "./runtime/nested-repositories.mjs";
import { checkSpec } from "./spec-check.mjs";
import { resolveModel, validateModelHierarchy } from "./runtime/model-resolver.mjs";
import { validateObservabilityConfig } from "./runtime/observability.mjs";
import { scanMemory } from "./runtime/memory-prune.mjs";
import { acknowledgeProduction, checkWorktreeCapacity, runWatchdog } from "./runtime/watchdog.mjs";
import { collectTelemetry, profileProjects } from "./runtime/telemetry.mjs";
import { optimizerReport } from "./runtime/optimizer-report.mjs";
import { checkHostCapacity, hostLimits } from "./runtime/host-limits.mjs";
import { manageHold } from "./runtime/holds.mjs";
import { heavyRun } from "./runtime/heavy-run.mjs";
import { cleanupWorktreeP02, planBundle, testQueue, verifyBundle, verifyGate } from "./runtime/gates.mjs";
import { createTask, initKanban, listTasks, moveTask, nextEligibleTask } from "./runtime/kanban.mjs";
import { runIcmDoctor } from "./runtime/icm-doctor.mjs";

function parseArgs(argv) {
  const cmd = argv[0];
  let subcmd = null;
  let start = 1;
  if (argv[1] && !argv[1].startsWith("--")) {
    subcmd = argv[1];
    start = 2;
  }
  const flags = Object.create(null);
  for (let i = start; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      if (["heavy-run", "hold", "watchdog", "optimizer-report", "diff-check", "verify-gate"].includes(cmd)) subcmd = token || "<vazio>";
      continue;
    }
    if ((cmd === "p02" && token.startsWith("--config=")) ||
        (cmd === "watchdog" && /^--(?:config|worktree|repo|profile|reserve|state-file|collect-input)=/.test(token)) ||
        (["heavy-run", "hold", "optimizer-report", "diff-check", "verify-gate"].includes(cmd) && token.includes("="))) {
      const index = token.indexOf("=");
      flags[token.slice(2, index)] = token.slice(index + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--") || (cmd === "watchdog" && ["precheck", "dry-run", "collect", "hygiene"].includes(key))) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { cmd, subcmd, flags };
}

function readStdinTrimmed() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => resolve(data.replace(/\r?\n$/, "")));
    process.stdin.on("error", reject);
  });
}

async function resolveVaultPassphrase(flags, envVar = "AIHAUS_VAULT_PASSPHRASE") {
  if (process.env[envVar]) return process.env[envVar];
  if (flags["passphrase-stdin"]) return readStdinTrimmed();
  throw new Error(`Defina a variável de ambiente ${envVar} ou use --passphrase-stdin.`);
}

function readGraph(graphPath) {
  return JSON.parse(readFileSync(path.resolve(graphPath), "utf8").replace(/^\uFEFF/, ""));
}

function readProjectConfig(file, option = "--config") {
  if (typeof file !== "string" || !file.trim()) throw new Error(`Uso: ${option} <arquivo.json>`);
  try {
    return readGraph(file);
  } catch (err) {
    throw new Error(`${option}: ${err instanceof SyntaxError ? "JSON inválido" : err.message}`);
  }
}

function hostOptions(flags, profile = readProjectConfig(flags.profile, "--profile")) {
  const limits = hostLimits(profile);
  for (const warning of limits.warnings ?? []) process.stderr.write(JSON.stringify({ warning }) + "\n");
  const stateFile = path.resolve(path.dirname(flags.profile), limits.state_file);
  if (stateFile === path.resolve(flags.profile)) throw new Error("state_file deve ser separado do perfil.");
  return { stateFile, limits, projects: profileProjects(profile).projects };
}

function sameWatchFile(a, b) {
  if (b == null) return false;
  const resolve = (file) => {
    const absolute = path.resolve(file);
    if (existsSync(absolute)) return realpathSync.native(absolute);
    const dir = path.dirname(absolute);
    return existsSync(dir) ? path.join(realpathSync.native(dir), path.basename(absolute)) : absolute;
  };
  return path.relative(resolve(a), resolve(b)) === "";
}

// Só o Vigia periódico pode prosseguir sem perfil. As guardas continuam estritas.
function watchdogProfile(file, watchdogFile) {
  if (typeof file !== "string" || !file.trim()) throw new Error("Uso: --profile <perfil.json>");
  const dir = path.dirname(file);
  const profileConflict = sameWatchFile(file, watchdogFile);
  let profile, profileError, stateConflict = profileConflict;
  try { profile = readGraph(file); } catch (err) {
    profileError = { path: "profile", cause: err instanceof SyntaxError ? "json" : err.code === "ENOENT" ? "missing" : "unreadable" };
  }
  if (!profile || typeof profile !== "object" || Array.isArray(profile) || profileConflict) {
    profile = {};
    if (profileConflict) profileError = { path: "profile", cause: "state_conflict" };
    profileError ??= { path: "profile", cause: "root" };
  } else {
    try {
      const queue = path.resolve(dir, hostLimits(profile).state_file);
      stateConflict = sameWatchFile(queue, watchdogFile);
      if (stateConflict || sameWatchFile(queue, file)) {
        profileError = { path: "host_limits", cause: stateConflict ? "queue_state" : "queue_profile" };
      }
    } catch (err) { profileError = { path: "host_limits", cause: err.cause ?? "queue_path" }; }
    if (profileError) delete profile.host_limits;
  }
  if (!profileError) return { profile };
  const fallback = path.resolve(dir, hostLimits().state_file);
  const defaultConflict = sameWatchFile(fallback, watchdogFile);
  return { profile, profileError, profileConflict, stateConflict: stateConflict || defaultConflict,
    skipQueue: defaultConflict || sameWatchFile(fallback, file) };
}

function reportDestination(out, inputs) {
  // Resolva a pasta real inclusive para arquivos de estado que ainda não existem.
  const canonical = (file) => {
    const dir = path.dirname(path.resolve(file));
    return path.join(existsSync(dir) ? realpathSync.native(dir) : dir, path.basename(file)).toLowerCase();
  };
  const absolute = path.resolve(out);
  if (/^[\\/]{2}/.test(out) || /^[\\/]{2}/.test(absolute)) throw new Error("invalid_output");
  const dest = canonical(absolute);
  if (/^[\\/]{2}/.test(dest) || inputs.map(canonical).includes(dest) || !dest.endsWith(".json") ||
      /(?:^|[\\/])(?:\.aihaus|memory|roles|orgs|core)(?:[\\/]|$)/.test(dest) ||
      /^(?:config|project-config|agency-profile|host-state|watchdog-state|state)\.json$/.test(path.basename(dest)) ||
      path.basename(dest).includes(":")) throw new Error("invalid_output");
  return absolute;
}

function readSensitivePaths(file) {
  if (file === undefined) return null;
  const paths = readProjectConfig(file)?.sensitive_paths;
  if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string" || !p.trim() || /^substring:$/i.test(p.trim()))) {
    throw new Error("--config: sensitive_paths deve ser uma lista de padrões de texto não vazios.");
  }
  return paths.map((p) => p.trim());
}

function writeJson(filePath, data) {
  const abs = path.resolve(filePath);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, JSON.stringify(data, null, 2) + "\n", "utf8");
  return abs;
}

function print(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

function copyFactoryBase(factoryDir, destDir) {
  const skip = new Set([".git", "node_modules", "tests", "tmp"]);
  cpSync(factoryDir, destDir, {
    recursive: true,
    filter: (src) => !skip.has(path.basename(src)),
  });
}

function makeL4State(tempBase, runId, hierarchy) {
  const l4Dir = mkdtempSync(path.join(tempBase, `aihaus-l4-${runId}-`));
  const primary = hierarchy.roles.tech_lead;
  const backups = primary.backupModels?.order ?? [];
  const entries = [primary, ...backups];
  const state = {
    schema_version: 1,
    run_id: runId,
    status: "in_progress",
    model_state: {
      accounts: entries.map(({ provider, providerAccountId = null }) => ({
        provider,
        providerAccountId,
        authorized: true,
        extraCost: false,
      })),
      availability: entries.map(({ provider, model, providerAccountId = null }) => ({
        provider,
        model,
        providerAccountId,
        status: "available",
      })),
      reviewAssignments: {
        dev: "agent-dev",
        reviewer: "agent-reviewer",
        qa: "agent-qa",
        cybersec: "agent-cybersec",
      },
    },
  };
  const stateFile = path.join(l4Dir, "state.json");
  writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n", "utf8");
  return { l4Dir, stateFile };
}

export async function verifyWithFactory(graph, factoryDir) {
  const factoryRoot = path.resolve(factoryDir);
  if (!existsSync(path.join(factoryRoot, "src/doctor.mjs"))) {
    throw new Error(`src/doctor.mjs não encontrado em ${factoryRoot}`);
  }
  const compiled = compileGraph(graph);
  const policyTexts = loadPolicyTexts(factoryRoot);
  const studioValidation = validateGraph(graph, { policyTexts });
  const tempBase = realpathSync(os.tmpdir());
  const fh1Root = mkdtempSync(path.join(tempBase, "aihaus-fh1-"));
  const l4Dirs = [];

  try {
    const bundleDir = path.join(fh1Root, "bundle");
    const factoryHome = path.join(fh1Root, "factory");
    const profileDir = path.join(fh1Root, "profile");
    copyFactoryBase(factoryRoot, bundleDir);

    // Overlay compiled ICM files (keep L3 policies untouched)
    writeCompiled(bundleDir, Object.fromEntries(Object.entries(compiled.files)
      .filter(([rel]) => rel.startsWith("core/") || rel.startsWith("adapters/orca/"))));

    const installerMod = await import(pathToFileURL(path.join(factoryRoot, "src/harness-installer.mjs")).href);
    const doctorMod = await import(pathToFileURL(path.join(factoryRoot, "src/doctor.mjs")).href);

    installerMod.installHarness({
      sourceDir: bundleDir,
      factoryHome,
      profileDir,
      harness: "generic",
      entryRole: "tech_lead",
    });

    const docResult = doctorMod.doctor({
      factoryHome,
      profileDir,
    });

    const hierarchy = JSON.parse(compiled.files["core/models/hierarchy.json"]);
    const walkSpecs = [
      { route: "tech_lead", role: "tech_lead", runId: "studiotl" },
      { route: "tribunal", role: "reviewer", runId: "studiotr" },
    ];
    const coldWalks = [];
    for (const spec of walkSpecs) {
      const { l4Dir, stateFile } = makeL4State(tempBase, spec.runId, hierarchy);
      l4Dirs.push(l4Dir);
      const res = doctorMod.coldWalk({
        factoryHome,
        profileDir,
        route: spec.route,
        role: spec.role,
        runId: spec.runId,
        stateFile,
      });
      coldWalks.push({ route: spec.route, role: spec.role, ...res });
    }

    const ok = studioValidation.status === "healthy"
      && docResult.status === "healthy"
      && coldWalks.every((w) => w.status === "ready" && w.failure_count === 0);

    return {
      ok,
      studio_validation: {
        status: studioValidation.status,
        error_count: studioValidation.error_count,
        warning_count: studioValidation.warning_count,
        issues: studioValidation.issues,
      },
      doctor: docResult,
      cold_walks: coldWalks,
      compiled_files_count: Object.keys(compiled.files).length,
      summary: compiled.summary,
    };
  } finally {
    rmSync(fh1Root, { recursive: true, force: true });
    for (const d of l4Dirs) rmSync(d, { recursive: true, force: true });
  }
}

export async function main(argv) {
  const { cmd, subcmd, flags } = parseArgs(argv);

  try {
    if (cmd === "diff-check" || cmd === "verify-gate") {
      const switches = cmd === "diff-check" ? ["checks-green", "working-tree", "complex-bundle", "owner-request"] : [];
      const options = cmd === "diff-check"
        ? ["repo", "input", "config", "base", "head", "sensitive", "initial-level", "max-quick-lines"] : ["repo", "input"];
      if (subcmd) throw new Error("Argumento inesperado em " + cmd + ": " + subcmd);
      for (const [key, value] of Object.entries(flags)) {
        if (switches.includes(key) && [true, "true", "false"].includes(value)) flags[key] = value !== "false";
        else if (!options.includes(key) || typeof value !== "string" || !value.trim()) {
          throw new Error("Opção inválida de " + cmd + ": --" + key);
        }
      }
    }
    if (cmd === "import") {
      const factoryDir = flags.factory;
      const outFile = flags.out ?? "graphs/factory-v8.icm-flow.json";
      if (!factoryDir) throw new Error("Uso: import --factory <dir> --out <graph.json>");
      const graph = importFactoryGraph(factoryDir);
      assertGraphPaths(graph);
      const policyTexts = loadPolicyTexts(factoryDir);
      const validation = validateGraph(graph, { policyTexts });
      const saved = writeJson(outFile, graph);
      print({
        ok: true,
        out: saved,
        nodes: graph.nodes.length,
        edges: graph.edges.length,
        validation_status: validation.status,
        error_count: validation.error_count,
        warning_count: validation.warning_count,
      });
      return 0;
    }

    if (cmd === "validate") {
      if (!flags.graph) throw new Error("Uso: validate --graph <graph.json> [--factory <dir>]");
      const graph = readGraph(flags.graph);
      const policyTexts = flags.factory ? loadPolicyTexts(flags.factory) : undefined;
      const result = validateGraph(graph, { policyTexts });
      print(result);
      return result.status === "healthy" ? 0 : 2;
    }

    if (cmd === "compile") {
      if (!flags.graph || !flags.out) throw new Error("Uso: compile --graph <graph.json> --out <dir> [--factory <dir>] [--check]");
      const graph = readGraph(flags.graph);
      const policyTexts = flags.factory ? loadPolicyTexts(flags.factory) : undefined;
      const validation = validateGraph(graph, { policyTexts });
      if (validation.status !== "healthy" && !flags.force) {
        print({ ok: false, validation_status: validation.status, issues: validation.issues });
        return 2;
      }
      const compiled = compileGraph(graph);
      const written = writeCompiled(flags.out, compiled.files, flags.check, null, { warn: true });
      if (flags.check) {
        print({ ok: true, mode: "check", files: written, summary: compiled.summary });
        return 0;
      }
      print({ ok: true, mode: "write", out: path.resolve(flags.out), written_count: written.length, written, summary: compiled.summary });
      return 0;
    }

    if (cmd === "verify-with-factory") {
      if (!flags.graph || !flags.factory) throw new Error("Uso: verify-with-factory --graph <graph.json> --factory <dir>");
      const graph = readGraph(flags.graph);
      const res = await verifyWithFactory(graph, flags.factory);
      print(res);
      return res.ok ? 0 : 2;
    }

    if (cmd === "build-html") {
      if (!flags.graph || !flags.out) throw new Error("Uso: build-html --graph <graph.json> --out <file.html>");
      const graph = readGraph(flags.graph);
      assertGraphPaths(graph);
      const result = buildStandaloneHtml(graph, flags.out);
      print(result);
      return 0;
    }

    if (cmd === "build-flowchart") {
      if (!flags.graph || !flags.out) throw new Error("Uso: build-flowchart --graph <jornada.json> --out <file.html>");
      const jornada = readGraph(flags.graph);
      assertGraphPaths(jornada);
      const result = buildFlowchartHtml(jornada, flags.out);
      print(result);
      return 0;
    }

    if (cmd === "translate-jornada") {
      if (!flags.graph) throw new Error("Uso: translate-jornada --graph <jornada.json> [--out <dir>]");
      const jornada = readGraph(flags.graph);
      const translated = translateJornadaToIcm(jornada);
      if (flags.out) {
        const written = writeCompiled(flags.out, translated.files, false, null, { warn: true });
        print({ ok: true, out: path.resolve(flags.out), written_count: written.length, written, stats: translated.stats, open_questions: translated.open_questions });
      } else {
        print({ ok: true, stats: translated.stats, open_questions: translated.open_questions, files: Object.keys(translated.files) });
      }
      return 0;
    }

    if (cmd === "serve") {
      if (!flags.graph) throw new Error("Uso: serve --graph <graph.json> [--factory <dir>] [--port 4173]");
      const port = Number(flags.port ?? 4173);
      return startServer({
        graphPath: path.resolve(flags.graph),
        factoryDir: flags.factory ? path.resolve(flags.factory) : null,
        port,
        mode: "studio",
      });
    }

    if (cmd === "serve-flowchart") {
      if (!flags.graph) throw new Error("Uso: serve-flowchart --graph <jornada.json> [--port 4174]");
      const port = Number(flags.port ?? 4174);
      return startServer({
        graphPath: path.resolve(flags.graph),
        factoryDir: null,
        port,
        mode: "flowchart",
      });
    }

    if (cmd === "vault") {
      return (async () => {
        const vaultDir = flags.vault;
        if (subcmd === "init") {
          const passphrase = await resolveVaultPassphrase(flags);
          print(initVault({ vaultDir, passphrase, force: Boolean(flags.force) }));
          return 0;
        }
        if (subcmd === "set") {
          if (!flags.ref) throw new Error("Uso: vault set --ref <vault://...> [--kind k] [--env VAR] [--expires YYYY-MM-DD] [--notes txt]");
          const passphrase = await resolveVaultPassphrase(flags);
          const value = process.env.AIHAUS_SECRET_VALUE ?? (flags["value-stdin"] ? await readStdinTrimmed() : null);
          if (value === null) throw new Error("Defina AIHAUS_SECRET_VALUE ou use --value-stdin.");
          print(setSecret({
            vaultDir,
            passphrase,
            ref: flags.ref,
            value,
            kind: flags.kind || "api_key",
            envHint: flags.env || null,
            expiresAt: flags.expires || null,
            notes: flags.notes || "",
          }));
          return 0;
        }
        if (subcmd === "get") {
          if (!flags.ref) throw new Error("Uso: vault get --ref <vault://...>");
          const passphrase = await resolveVaultPassphrase(flags);
          print(getSecret({ vaultDir, passphrase, ref: flags.ref }));
          return 0;
        }
        if (subcmd === "list") {
          print(listSecrets({ vaultDir, scope: flags.scope || null, namespace: flags.namespace || null }));
          return 0;
        }
        if (subcmd === "delete") {
          if (!flags.ref) throw new Error("Uso: vault delete --ref <vault://...>");
          const passphrase = await resolveVaultPassphrase(flags);
          print(deleteSecret({ vaultDir, passphrase, ref: flags.ref }));
          return 0;
        }
        if (subcmd === "check-expiry") {
          const res = checkExpiry({
            vaultDir,
            days: flags.days ? Number(flags.days) : 14,
            now: flags.now || new Date().toISOString(),
          });
          print(res);
          if (flags.precheck) return res.status === "healthy" ? 1 : 0;
          return res.status === "healthy" ? 0 : 3;
        }
        if (subcmd === "rotate-passphrase") {
          const oldPassphrase = await resolveVaultPassphrase(flags, "AIHAUS_VAULT_PASSPHRASE");
          const newPassphrase = process.env.AIHAUS_VAULT_NEW_PASSPHRASE;
          if (!newPassphrase) throw new Error("Defina AIHAUS_VAULT_NEW_PASSPHRASE.");
          print(rotatePassphrase({ vaultDir, oldPassphrase, newPassphrase }));
          return 0;
        }
        if (subcmd === "doctor") {
          const passphrase = process.env.AIHAUS_VAULT_PASSPHRASE ?? null;
          const res = doctorVault({ vaultDir, passphrase });
          print(res);
          return res.ok ? 0 : 2;
        }
        throw new Error("Uso: vault <init|set|get|list|delete|check-expiry|rotate-passphrase|doctor>");
      })().catch((err) => {
        print({ ok: false, error: err?.message ?? String(err) });
        return 2;
      });
    }

    if (cmd === "spec-check") {
      if (typeof flags["spec-file"] !== "string") throw new Error("Uso: spec-check --spec-file <arquivo>");
      const res = checkSpec(readFileSync(flags["spec-file"], "utf8"));
      print(res);
      return res.ok ? 0 : 2;
    }

    if (cmd === "diff-check") {
      if (flags.repo !== undefined && flags.input !== undefined) throw new Error("Escolha --repo ou --input.");
      const snapshot = flags.input ? readGraph(flags.input) : null;
      const sensitivePaths = flags.sensitive ? String(flags.sensitive).split(",").map((s) => s.trim()).filter(Boolean) : [];
      if (flags.sensitive !== undefined && !sensitivePaths.length) {
        throw new Error("Informe os caminhos de --sensitive.");
      }
      if (flags["initial-level"] !== undefined && !Object.hasOwn(LEVEL_RANK, flags["initial-level"])) {
        throw new Error("Use quick_path, single_reviewer ou tribunal_3_3 em --initial-level.");
      }
      const res = runDiffCheck({
        repo: flags.repo || null,
        baseRef: flags.base,
        headRef: flags.head || "HEAD",
        includeWorkingTree: Boolean(flags["working-tree"]),
        snapshot,
        sensitivePaths,
        configPaths: readSensitivePaths(flags.config),
        initialLevel: flags["initial-level"] || null,
        isComplexBundle: Boolean(flags["complex-bundle"]),
        ownerRequestedTribunal: Boolean(flags["owner-request"]),
        checksGreen: flags["checks-green"],
        maxQuickLines: flags["max-quick-lines"] ? Number(flags["max-quick-lines"]) : 30,
      });
      print(res);
      return 0;
    }

    if (cmd === "observability-validate") {
      if (typeof flags.config !== "string") throw new Error("Uso: observability-validate --config <config.json>");
      let config;
      try {
        config = readGraph(flags.config);
      } catch (err) {
        if (err instanceof SyntaxError) throw new Error("JSON inválido no arquivo de configuração.");
        throw err;
      }
      const { ok, issues, blocks, model_calls } = validateObservabilityConfig(config);
      print({ ok, issues, blocks, model_calls });
      return ok ? 0 : 2;
    }

    if (cmd === "model-validate") {
      if (!flags.hierarchy) throw new Error("Uso: model-validate --hierarchy <model-hierarchy.json>");
      const res = validateModelHierarchy(readGraph(flags.hierarchy));
      print(res);
      return res.ok ? 0 : 2;
    }

    if (cmd === "model-resolve") {
      if (!flags.hierarchy || !flags.role || !flags.input) {
        throw new Error("Uso: model-resolve --hierarchy <file.json> --role <role> --input <state.json>");
      }
      const state = readGraph(flags.input);
      const res = resolveModel({
        hierarchy: readGraph(flags.hierarchy),
        role: flags.role,
        accounts: state.accounts,
        availability: state.availability,
        reviewAssignments: state.reviewAssignments,
        previous: state.previous,
        watcherOutcome: state.watcherOutcome,
      });
      print(res);
      return res.status === "blocked" ? 2 : 0;
    }

    if (cmd === "memory-prune") {
      if (!flags.repo) throw new Error("Uso: memory-prune --repo <dir> [--org-dir <dir>] [--core-dir <dir>] [--max-role-lines 150]");
      const res = scanMemory({
        repoDir: flags.repo,
        orgDir: flags["org-dir"] || null,
        coreDir: flags["core-dir"] || null,
        maxRoleLines: flags["max-role-lines"] ? Number(flags["max-role-lines"]) : 150,
        maxProjectLines: flags["max-project-lines"] ? Number(flags["max-project-lines"]) : 250,
        now: flags.now || new Date().toISOString(),
      });
      print(res);
      if (flags.precheck) return res.status === "healthy" ? 1 : 0;
      return res.status === "conflict_needs_you" ? 4 : res.status === "needs_prune" ? 3 : 0;
    }

    if (cmd === "heavy-run" || cmd === "hold") {
      const allowed = cmd === "heavy-run" ? ["command", "wait-minutes", "priority", "memory-mb", "container"] :
        ["operation", "reason", "id", "session", "task", "expires-minutes", "scope", "metric", "worktree", "repo", "kind"];
      const invalid = Object.keys(flags).find((key) => ![...allowed, "profile", "config"].includes(key) ||
        (cmd === "heavy-run" && key === "container" ? flags[key] !== true : typeof flags[key] !== "string" || !flags[key].trim()));
      if (subcmd || invalid !== undefined) throw new Error(`Opção inválida de ${cmd}: ${subcmd ?? "--" + invalid}`);
      const options = { ...hostOptions(flags), config: flags.config === undefined ? {} : readProjectConfig(flags.config) };
      if (cmd === "heavy-run") {
        return await heavyRun({ ...options, command: flags.command, priority: flags.priority,
          memoryMb: flags["memory-mb"] === undefined ? undefined : Number(flags["memory-mb"]), container: flags.container,
          waitMinutes: flags["wait-minutes"] === undefined ? undefined : Number(flags["wait-minutes"]) });
      }
      if (flags.operation === "recheck") print(await checkHostCapacity({ ...options, repo: flags.repo, recheck: true }));
      else {
        const minutes = Number(flags["expires-minutes"] ?? 120);
        if (!Number.isFinite(minutes) || minutes <= 0) throw new Error("--expires-minutes inválido.");
        print(manageHold({
          ...options, operation: flags.operation, reason: flags.reason, id: flags.id, session: flags.session,
          task: flags.task, kind: flags.kind, scope: flags.scope, metric: flags.metric, worktreePath: flags.worktree, repo: flags.repo,
          expiresAt: new Date(Date.now() + minutes * 60_000).toISOString(),
        }));
      }
      return 0;
    }

    if (cmd === "optimizer-report") {
      const watchdogFile = flags["state-file"];
      if (subcmd || !watchdogFile || !flags.profile || Object.entries(flags).some(([key, value]) =>
          key === "summary" ? value !== true : !["profile", "state-file", "out", "spec-dir"].includes(key) ||
            typeof value !== "string" || !value.trim())) throw new Error("invalid_options");
      const profile = readProjectConfig(flags.profile, "--profile");
      const { stateFile } = hostOptions(flags, profile);
      const inputs = [flags.profile, stateFile, watchdogFile];
      if (new Set(inputs.map((f) => path.resolve(f).toLowerCase())).size !== inputs.length) throw new Error("invalid_inputs");
      const out = flags.out && reportDestination(flags.out, inputs);
      const report = optimizerReport({ profile, stateFile, watchdogFile, specDir: flags["spec-dir"] });
      if (out) writeFileSync(out, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      if (flags.summary) process.stdout.write(report.summary_line + "\n");
      else print(report);
      return report.status === "healthy" ? 0 : 3;
    }

    if (cmd === "watchdog") {
      if (flags.ack !== undefined) {
        if (subcmd || Object.keys(flags).some((key) => !["ack", "emitted-at", "by", "state-file"].includes(key))) {
          throw new Error("Use --ack separadamente da rodada do Vigia.");
        }
        print(acknowledgeProduction(flags["state-file"], flags.ack, flags["emitted-at"], flags.by));
        return 0;
      }
      const options = ["worktree", "repo", "config", "profile", "reserve", "precheck", "input", "state-file", "cooldown-minutes", "now", "dry-run", "hygiene", "collect", "collect-input"];
      const unknown = Object.keys(flags).find((key) => !options.includes(key));
      if (subcmd || unknown !== undefined) throw new Error(`Opção desconhecida do watchdog: ${subcmd ?? "--" + unknown}`);
      let observed, profile, profileError, stateConflict, profileConflict, skipQueue;
      const watchdogFile = flags["dry-run"] && flags.input ? null : flags["state-file"];
      if (flags["collect-input"] !== undefined && !flags.collect) throw new Error("--collect-input exige --collect.");
      if (flags.collect) {
        if (["worktree", "repo", "config", "reserve", "input", "hygiene"].some((key) => flags[key] !== undefined) ||
            typeof flags["state-file"] !== "string" || !flags["state-file"].trim()) {
          throw new Error("Uso: watchdog --collect --profile <perfil.json> --state-file <estado.json> [--collect-input <bruto.json>]");
        }
        ({ profile, profileError, stateConflict, profileConflict, skipQueue } = watchdogProfile(flags.profile, flags["state-file"]));
        const stateFile = skipQueue ? null : hostOptions(flags, profile).stateFile;
        const input = flags["collect-input"] === undefined ? undefined : readProjectConfig(flags["collect-input"], "--collect-input");
        if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input))) throw new Error("--collect-input inválido.");
        const files = [flags.profile, stateFile, !profileConflict && flags["state-file"], flags["collect-input"]].filter(Boolean)
          .map((file) => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file));
        if (new Set(files).size !== files.length) throw new Error("Use arquivos separados para perfil, estados e coleta.");
        if (flags.now && !Number.isFinite(Date.parse(flags.now))) throw new Error("--now inválido.");
        // Uma fila encontrada pelo caminho padrão pode pertencer a outro perfil.
        observed = collectTelemetry({ profile, stateFile, watchdogFile: flags["state-file"], input, dryRun: Boolean(flags["dry-run"] || profileError),
          now: flags.now ? () => Date.parse(flags.now) : Date.now });
      } else if (flags.profile !== undefined && typeof flags["state-file"] === "string" &&
                 ["worktree", "repo", "config", "reserve"].every((key) => flags[key] === undefined)) {
        // O Vigia do projeto usa o perfil só para encaminhamento, sem coletar o host.
        if (!flags["state-file"].trim()) throw new Error("Use arquivos separados para perfil e estado do Vigia.");
        ({ profile, profileError, stateConflict, profileConflict } = watchdogProfile(flags.profile, watchdogFile));
      } else if (["worktree", "repo", "config", "profile", "reserve"].some((key) => flags[key] !== undefined)) {
        if (flags.precheck || flags.input || flags["state-file"] || (flags.profile !== undefined && flags["dry-run"])) {
          throw new Error("Use a guarda de worktree separadamente do Vigia periódico.");
        }
        if (flags.reserve !== undefined && (!flags.profile || !["worker", "reviewer"].includes(flags.reserve))) {
          throw new Error("Use --profile <perfil.json> --reserve worker ou --reserve reviewer.");
        }
        const guard = {
          worktreePath: flags.worktree, repo: flags.repo,
          config: flags.config === undefined ? {} : readProjectConfig(flags.config),
        };
        const res = flags.profile === undefined ? checkWorktreeCapacity(guard) :
          await checkHostCapacity({ ...guard, ...hostOptions(flags), reserve: flags.reserve });
        print(res);
        return res.ok ? 0 : 3;
      }
      let snapshot = null;
      if (flags.input) {
        try { snapshot = readGraph(flags.input); }
        catch (err) {
          if (err instanceof SyntaxError) throw new Error("JSON inválido na entrada --input.");
          throw err;
        }
        if ((snapshot !== null || !watchdogFile) && (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot))) {
          throw new Error("A entrada --input deve ser um objeto JSON.");
        }
      }
      const res = runWatchdog({
        stateFile: watchdogFile || null,
        snapshot: profileConflict ? {} : snapshot, observed, profile, profileError, stateConflict,
        cooldownMinutes: flags["cooldown-minutes"] ? Number(flags["cooldown-minutes"]) : 60,
        now: flags.now || observed?.collected_at || new Date().toISOString(),
        dryRun: Boolean(flags["dry-run"]),
      });
      print(res);
      if (flags.precheck) return res.alert_count > 0 ? 0 : 1;
      return res.alert_count > 0 ? 3 : 0;
    }

    if (cmd === "verify-gate") {
      if (!flags.input) throw new Error("Uso: verify-gate --input <gate.json> [--repo <dir>]");
      const data = readGraph(flags.input);
      const res = verifyGate({ ...data, repo: flags.repo || data.repo || null });
      print(res);
      return res.ok ? 0 : 2;
    }

    if (cmd === "plan-bundle") {
      if (!flags.input) throw new Error("Uso: plan-bundle --input <bundle.json>");
      const res = planBundle(readGraph(flags.input));
      print(res);
      return res.ok ? 0 : 2;
    }

    if (cmd === "verify-bundle") {
      if (!flags.repo || !flags.base || !flags.input) {
        throw new Error("Uso: verify-bundle --repo <dir> --base <ref> --input <manifest.json> [--candidate HEAD]");
      }
      const res = verifyBundle({
        repo: flags.repo,
        baseRef: flags.base,
        candidateRef: flags.candidate || "HEAD",
        manifest: readGraph(flags.input),
      });
      print(res);
      return res.ok ? 0 : 2;
    }

    if (cmd === "test-queue") {
      if (!flags["state-file"] || !flags.operation) {
        throw new Error("Uso: test-queue --state-file <queue.json> --operation <enqueue|claim|complete|cancel|status|configure-lane> [--input <job.json>]");
      }
      const input = flags.input ? readGraph(flags.input) : { lane: flags.lane || "default" };
      const res = testQueue({
        stateFile: flags["state-file"],
        operation: flags.operation,
        input,
        now: flags.now || Date.now,
      });
      print(res);
      return 0;
    }

    if (cmd === "p02") {
      if (!flags.repo || !flags.worktree || typeof flags["run-id"] !== "string" ||
          (flags.execute && (flags.execute !== true || flags["dry-run"]))) {
        throw new Error("Uso: p02 --repo <dir> --worktree <dir> --run-id <id> [--config <ficha>] [--input <estado.json>] [--receipt-out <file.json> --execute]");
      }
      const res = cleanupWorktreeP02({
        repo: flags.repo,
        worktreePath: flags.worktree,
        runId: flags["run-id"],
        config: flags.config === undefined ? {} : readProjectConfig(flags.config),
        snapshotFile: flags.input,
        receiptOut: flags["receipt-out"] || null,
        dryRun: !flags.execute,
        now: flags.now || new Date().toISOString(),
      });
      print(res);
      return 0;
    }

    if (cmd === "kanban") {
      const repo = flags.repo || process.cwd();
      if (subcmd === "init") { print(initKanban(repo)); return 0; }
      if (subcmd === "create") {
        print(createTask(repo, {
          title: flags.title,
          priority: flags.priority !== undefined ? Number(flags.priority) : 2,
          assignee: flags.assignee || "auto",
          parentId: flags.parent || null,
          notes: flags.notes || "",
          now: flags.now || new Date().toISOString(),
        }));
        return 0;
      }
      if (subcmd === "move") {
        if (!flags.id || !flags.to) throw new Error("Uso: kanban move --repo <dir> --id <task-id> --to <status> [--receipt <p02-receipt>] [--reason <txt>]");
        print(moveTask(repo, {
          taskId: flags.id,
          to: flags.to,
          p02Receipt: flags.receipt || null,
          reason: flags.reason || "",
          now: flags.now || new Date().toISOString(),
        }));
        return 0;
      }
      if (subcmd === "list") { print(listTasks(repo, { status: flags.status || null })); return 0; }
      if (subcmd === "next") {
        print(nextEligibleTask(repo, {
          ownerPrefix: flags["owner-prefix"] || ":AIH",
          autoAssignees: flags["auto-assignees"] ? String(flags["auto-assignees"]).split(",").map((s) => s.trim()) : ["auto"],
          activeSlots: flags["active-slots"] ? Number(flags["active-slots"]) : 0,
          maxSlots: flags["max-slots"] ? Number(flags["max-slots"]) : 2,
        }));
        return 0;
      }
      throw new Error("Uso: kanban <init|create|move|list|next> --repo <dir>");
    }

    if (cmd === "doctor") {
      if (!flags.dir) throw new Error("Uso: doctor --dir <compiled-icm-dir> [--strict]");
      const res = runIcmDoctor({ dir: flags.dir, strict: Boolean(flags.strict) });
      print(res);
      return res.ok ? 0 : 2;
    }

    const help = {
      ok: false,
      error: "unknown_command",
      usage: [
        "import --factory <dir> --out <graph.json>",
        "validate --graph <graph.json> [--factory <dir>]",
        "compile --graph <graph.json> --out <dir> [--factory <dir>] [--check] [--force]",
        "verify-with-factory --graph <graph.json> --factory <dir>",
        "build-html --graph <graph.json> --out <file.html>",
        "build-flowchart --graph <jornada.json> --out <file.html>",
        "translate-jornada --graph <jornada.json> [--out <dir>]",
        "serve --graph <graph.json> [--factory <dir>] [--port 4173]",
        "serve-flowchart --graph <jornada.json> [--port 4174]",
        "vault <init|set|get|list|delete|check-expiry|rotate-passphrase|doctor> [--vault <dir>] [--passphrase-stdin]",
        "vault init [--force]",
        "vault set --ref <ref> [--value-stdin] [--kind <tipo>] [--env <nome>] [--expires <data>] [--notes <texto>]",
        "vault <get|delete> --ref <ref>",
        "vault list [--scope <escopo>] [--namespace <nome>]",
        "vault check-expiry [--days 14] [--now <ISO>] [--precheck]",
        "spec-check --spec-file <arquivo>",
        "diff-check (--repo <dir> [--base <destino>] [--head <ref>] [--working-tree] | --input <snapshot.json>) [--checks-green] [--sensitive a,b] [--config <project-config.json>] [--complex-bundle] [--owner-request] [--max-quick-lines 30] [--initial-level quick_path|single_reviewer|tribunal_3_3]",
        "observability-validate --config <config.json>",
        "model-validate --hierarchy <file.json>",
        "model-resolve --hierarchy <file.json> --role <role> --input <state.json>",
        "memory-prune --repo <dir> [--org-dir <dir>] [--core-dir <dir>] [--max-role-lines 150] [--max-project-lines 250] [--now <ISO>] [--precheck]",
        "soul-audit --souls <pasta> --profile <perfil.json> [--mirror <pasta>] [--summary]",
        "optimizer-report --profile <perfil.json> --state-file <estado.json> [--spec-dir <dir>] [--out <novo.json>] [--summary]",
        "watchdog (--state-file <file.json> [--profile <perfil.json>] | --input <snapshot.json>) [--hygiene] [--now <ISO>] [--dry-run] [--cooldown-minutes 60] [--precheck]",
        "watchdog --collect --profile <perfil.json> --state-file <estado.json> [--collect-input <bruto.json>] [--dry-run] [--precheck]",
        "watchdog --ack <fingerprint> --emitted-at <ISO> --by pm_global --state-file <estado.json>",
        "watchdog --worktree <diretório existente> [--repo <repo>] [--config <project-config.json>] [--profile <perfil.json> [--reserve worker|reviewer]]",
        "heavy-run --profile <perfil.json> --command <comando> [--config <ficha>] [--wait-minutes 120] [--priority card-dev|card-return|dev-int|staging|prod] [--memory-mb 1024] [--container]",
        "hold --profile <perfil.json> --operation <set|wait|recheck|release|status> [--reason <motivo>] [--id <id>] [--session <sessão>] [--task <tarefa>] [--expires-minutes 120] [--kind heavy|small|worker] [--scope all|heavy|worker] [--metric cpu|ram] [--worktree <dir>] [--repo <repo>] [--config <ficha>]",
        "verify-gate --input <gate.json> [--repo <dir>]",
        "plan-bundle --input <bundle.json>",
        "verify-bundle --repo <dir> --base <ref> --input <manifest.json> [--candidate HEAD]",
        "test-queue --state-file <queue.json> --operation <op> [--lane <fila>] [--now <instante>] [--input <job.json>]",
        "p02 --repo <dir> --worktree <dir> --run-id <id> [--config <ficha>] [--input <estado.json>] [--now <ISO>] [--dry-run | --receipt-out <file.json> --execute]",
        "kanban init --repo <dir>",
        "kanban create --repo <dir> --title <texto> [--priority 2] [--assignee <nome>] [--parent <id>] [--notes <texto>] [--now <ISO>]",
        "kanban move --repo <dir> --id <id> --to <status> [--receipt <recibo>] [--reason <motivo>] [--now <ISO>]",
        "kanban list --repo <dir> [--status <status>]",
        "kanban next --repo <dir> [--owner-prefix <prefixo>] [--auto-assignees <lista>] [--active-slots 0] [--max-slots 2]",
        "doctor --dir <compiled-icm-dir> [--strict]",
      ],
    };
    if (cmd === "soul-audit") {
      if (subcmd || !flags.souls || !flags.profile || Object.entries(flags).some(([key, value]) =>
        key === "summary" ? value !== true : !["souls", "profile", "mirror"].includes(key) || typeof value !== "string" || !value.trim())) {
        throw new Error("Uso: " + help.usage.find(row => row.startsWith("soul-audit ")));
      }
      const { auditSouls } = await import("./runtime/soul-audit.mjs");
      const report = auditSouls({ ...flags, usage: help.usage });
      if (flags.summary) process.stdout.write(JSON.stringify({ ...report, findings: undefined }) + "\n");
      else print(report);
      return report.issues.length ? 2 : report.summary.decision ? 4 : report.summary.technical ? 3 : 0;
    }
    print(help);
    return 2;
  } catch (err) {
    if (cmd === "watchdog" && err instanceof SyntaxError) {
      print({ ok: false, error: "JSON inválido no estado do Vigia." });
      return 2;
    }
    if (cmd === "p02" && err.code === "p02_nested_repository") {
      print({ ok: false, code: err.code, path: err.path, error: err.message });
      return 2;
    }
    if (cmd === "optimizer-report") {
      const known = ["invalid_options", "invalid_inputs", "invalid_output"];
      print({ ok: false, error: known.includes(err.message) ? err.message :
        err.code === "EEXIST" ? "invalid_output" : "optimizer_report_error" });
      return 2;
    }
    const message = err?.message ?? String(err);
    print({ ok: false, error: ["diff-check", "verify-gate"].includes(cmd) ? brief(message) : message });
    return 2;
  }
}
