import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { withQueueState } from "./gates.mjs";
import { checkResources, ramThresholds } from "./holds.mjs";
import { admitHost, cpuDelta, hostLimits, recordSample, sampleHost } from "./host-limits.mjs";
import { readJson } from "./state-file.mjs";
import { botAliases, botIdentity, checkWorktreeCapacity } from "./watchdog.mjs";

const minute = 60_000;
const gb = 1024 ** 3;
const label = (value) => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\x00-\x1f]/.test(value);
const id = (value) => label(value) && /^[\w:.-]+$/.test(value);
// Estados do Orca 1.4.327 e os terminais legados também podem vir sem outcome.
const workerStates = new Set(["starting", "ready", "start_unknown", "failed", "succeeded", "stopping",
  "stop_unknown", "stopped", "abandoned", "unsupervised", "cancelled", "exited"]);
const time = (value) => Number.isSafeInteger(value) && value >= 0;
const session = (value) => value.replace(/^orca_session_id:/, "");
const failed = (code) => { throw Object.assign(new Error(), { code }); };
const partial = (code = "incomplete") => ({ status: "partial", code });

function failure(err) {
  if (err.code === "ETIMEDOUT") return { status: "timeout", code: "ETIMEDOUT" };
  if (["ENOENT", "offline", "not_configured"].includes(err.code)) return { status: "unavailable", code: err.code };
  return { status: "error", code: err instanceof SyntaxError ? "invalid_json" : "read_failed" };
}

function incomplete(result) {
  return result.truncated === true || result.hostScope?.omittedHostIds?.length > 0;
}

// Todas as chamadas são locais, em série e sem shell. Erros de processos podem conter a saída bruta.
function reader({ run, input, now, platform }) {
  const deadline = now() + minute;
  const wallDeadline = Date.now() + minute;
  return (command, args, { timeout = 5000, env } = {}) => {
    if (input) failed("not_configured");
    // A última amostra da janela de retomada pode ocorrer após o orçamento das consultas.
    const remaining = command === "vm_stat" && !args.length ? timeout :
      Math.min(deadline - now(), wallDeadline - Date.now());
    if (remaining <= 0) failed("ETIMEDOUT");
    return run(command, args, {
      ...(platform === "win32" ? { cwd: path.dirname(process.execPath) } : {}),
      ...(env && { env }),
      encoding: "utf8", windowsHide: true, timeout: Math.min(timeout, remaining),
      stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024,
    });
  };
}

export function countHeavy(output, platform) {
  const rows = platform === "win32" ? [JSON.parse(output)].flat().map((p) =>
    [p.ProcessId, p.ParentProcessId, p.CommandLine]) :
    output.trim().split(/\r?\n/).map((line) => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
      if (!match) failed();
      return [+match[1], +match[2], match[3]];
    });
  if (!rows.length) failed();
  const parents = new Map();
  const heavy = new Set();
  for (const [pid, parent, cmd] of rows) {
    if (!Number.isInteger(pid) || !Number.isInteger(parent)) failed();
    parents.set(pid, parent);
    if (!cmd || /\bmcp\b|--collect\b|\bheavy-run\b/i.test(cmd) ||
        /^(?:"[^"]*[\\/]|[^\s"]*[\\/])?(?:cmd|powershell|pwsh|bash|sh|zsh)(?:\.exe)?"?\s/i.test(cmd)) continue;
    if (/(?:^|[\\/\s"])(?:vitest|jest|pytest|phpunit|vite build|playwright test|node(?:\.exe)?"? --test|go test|cargo (?:test|build)|docker compose up|(?:npm(?:-cli\.js)?|pnpm|yarn)(?:\.cmd)?"?\s+(?:run\s+)?(?:test|ci|build|install))(?:\b|$)/i.test(cmd)) heavy.add(pid);
  }
  return [...heavy].filter((pid) => {
    const seen = new Set([pid]);
    for (let next = parents.get(pid); next && !seen.has(next); next = parents.get(next)) {
      if (heavy.has(next)) return false;
      seen.add(next);
    }
    return true;
  }).length;
}

function processes(read, platform) {
  if (platform === "win32") {
    return read("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress"], { timeout: 10000 });
  }
  return read("ps", ["-eo", "pid=,ppid=,args="]);
}

const dockerStates = new Set(["created", "running", "paused", "restarting", "removing", "exited", "dead"]);
const active = (state) => ["running", "paused", "restarting"].includes(state);
const inspectFormat = '{{.Id}}|{{.State.Status}}|{{.State.FinishedAt}}|{{if index .Config.Labels "run_id"}}1{{else}}0{{end}}|' +
  "{{.HostConfig.RestartPolicy.Name}}|{{.HostConfig.Memory}}|{{.HostConfig.NanoCpus}}|{{.HostConfig.CpuQuota}}|{{.HostConfig.CpusetCpus}}";

function localDocker(host) {
  if (/[\x00-\x1f\x7f]/.test(host)) failed();
  if (/^unix:\/\/\/[^/\\][^\\]*$/.test(host)) return true;
  const pipe = /^npipe:\/\/\/\/([\w.-]+)\/pipe\/([\w.-]+)$/i.exec(host.replaceAll("\\", "/"));
  if (pipe && !pipe[1].includes("..") && !pipe[2].includes("..") && pipe[2] !== ".") return pipe[1] === ".";
  if (/^(?:ssh|tcp|https?):\/\/[^\s\\]+$/.test(host) && new URL(host).hostname) return false;
  if (/^fd:\/\/\d*$/.test(host)) return false;
  failed();
}

function collectDocker(input, read, now, sources, env) {
  let output, options;
  try {
    if (input && input.docker == null) failed("ENOENT");
    if (!input) {
      // O CLI pode converter um erro de digitação em um destino TCP aparentemente válido.
      const configured = env.DOCKER_HOST?.trim();
      if (configured && !/^(?:unix|npipe|tcp|ssh):\/\//.test(configured)) {
        sources.docker = { status: "error", code: "invalid_docker_host" };
        return { containers_running: null, containers: null };
      }
      const dockerEnv = { ...env, DOCKER_TLS_VERIFY: "", DOCKER_TLS: "", DOCKER_CERT_PATH: "" };
      const host = read("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { env: dockerEnv }).trim();
      if (!localDocker(host)) {
        sources.docker = { status: "unavailable", code: "remote", consulted: false };
        return { containers_running: null, containers: null };
      }
      // Fixe o destino verificado mesmo que o contexto mude entre as consultas.
      options = { env: { ...dockerEnv, DOCKER_CONTEXT: "", DOCKER_HOST: host } };
    }
    output = input ? input.docker : read("docker", ["ps", "--all", "--no-trunc", "--format", "{{.ID}}|{{.State}}"], options);
    if (typeof output !== "string") failed();
  } catch (err) {
    const detail = String(err.stderr ?? "");
    sources.docker = !err.code && !/denied|permission|negado/i.test(detail) &&
      /failed to connect to the docker API|cannot connect to the docker daemon|error during connect/i.test(detail)
      ? { status: "unavailable", code: "offline" } : failure(err);
    return { containers_running: null, containers: null };
  }
  const ids = new Map();
  let containers_running = 0;
  for (const line of output.trim() ? output.trim().split(/\r?\n/) : []) {
    const [id, state, extra] = line.split("|");
    if (!/^[a-f0-9]{64}$/.test(id) || !dockerStates.has(state) || extra !== undefined || ids.has(id)) {
      sources.docker = { status: "error", code: "read_failed" };
      return { containers_running: null, containers: null };
    }
    ids.set(id, state);
    if (active(state)) containers_running++;
  }
  const containers = { inspected: 0, marked: 0, skipped: ids.size, stopped_over_24h: 0, restart: [], unlimited: [] };
  // O ps começa pelos mais novos. Preserve a ordem original quando não há corte.
  const ordered = [...ids.keys()];
  if (ids.size > 128) ordered.reverse().sort((a, b) => Number(active(ids.get(b))) - Number(active(ids.get(a))));
  const pending = new Set(ordered.slice(0, 128));
  sources.docker = ids.size > pending.size ? partial("container_limit") : { status: "ok" };
  if (pending.size) {
    try {
      output = input ? input.docker_inspect : read("docker", ["inspect", "--type", "container", "--format", inspectFormat, ...pending], options);
    } catch (err) {
      // Um ID pode ter sumido. O Docker ainda devolve as linhas válidas dos demais.
      output = err.stdout;
      sources.docker = partial(err.code === "ETIMEDOUT" ? "ETIMEDOUT" : "inspect_failed");
    }
    const at = now();
    for (const line of typeof output === "string" ? output.trim().split(/\r?\n/) : []) {
      const [id, state, finished, marked, policy, memory, cpus, quota, cpuset = "", extra] = line.split("|");
      const stopped = state === "exited" || state === "dead";
      const unknown = state === "dead" && /^0001-01-01T00:00:00(?:\.0+)?Z$/.test(finished);
      const end = unknown ? null : Date.parse(finished);
      if (!pending.has(id) || !dockerStates.has(state) || (stopped && !unknown &&
          (!/^\d{4}-\d\d-\d\dT/.test(finished) || !(end > 0 && end <= at + 10000))) ||
          !["0", "1"].includes(marked) || !["", "no", "on-failure", "unless-stopped", "always"].includes(policy) ||
          ![memory, cpus, quota].every((n) => /^-?\d+$/.test(n)) ||
          (cpuset && !/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/.test(cpuset)) || extra !== undefined) {
        if (line) sources.docker = partial("inspect_failed");
        continue;
      }
      pending.delete(id);
      containers.inspected++;
      containers.skipped--;
      if (stopped && end !== null && at - end > 1440 * minute) containers.stopped_over_24h++;
      if (marked === "0") continue;
      containers.marked++;
      const short = id.slice(0, 12);
      if (policy === "always" || policy === "unless-stopped") containers.restart.push({ id: short, code: policy });
      const noCpu = +cpus <= 0 && +quota <= 0 && !cpuset;
      if (active(state) && (+memory <= 0 || noCpu)) {
        containers.unlimited.push({ id: short, code: +memory > 0 ? "cpu" : noCpu ? "memory_cpu" : "memory" });
      }
    }
    if (pending.size && sources.docker.code !== "ETIMEDOUT") sources.docker = partial("inspect_failed");
  }
  return { containers_running, containers };
}

function decision(text) {
  const tail = text.slice(-600).replace(/[\s*_~]+$/u, "").replace(/\s*\(sim\s*\/\s*não\)$/iu, "").replace(/[\s*_~]+$/u, "");
  if (!tail.endsWith("?")) return false;
  const sentence = tail.slice(0, -1).split(/[!?\n]|\.(?=\s|$)/u).at(-1);
  return /\b(?:aprova|autoriza|prefere|qual opção|posso aplicar)\b/iu.test(sentence);
}

function inventory(trees, projects, now, limits, sources) {
  const agents = [];
  const idle = [];
  const activity = {};
  const repos = new Map();
  const counts = new Map();
  for (const tree of trees) {
    if (tree?.workspaceKind !== "git") continue;
    if (tree.isMainWorktree && typeof tree.path === "string" && tree.path) {
      repos.set(tree.repoId, projects.find((p) => p.repo_path && path.relative(p.repo_path, tree.path) === ""));
    } else if (tree.isMainWorktree === false) counts.set(tree.repoId, (counts.get(tree.repoId) ?? 0) + 1);
  }
  for (const tree of trees) {
    if (!Array.isArray(tree?.agents)) { sources.worktrees = partial(); continue; }
    for (const a of tree.agents) {
      const main = a?.mainAgent;
      const failure = main?.state === "done" && main.outcome === "failure";
      if (a?.state === "done" && !failure && (a.orcaSessionId == null || a.orcaSessionId === "")) continue;
      if (!id(a?.orcaSessionId) || !id(a.state) || !time(a.updatedAt)) { sources.worktrees = partial(); continue; }
      if (failure && !time(main.stateStartedAt)) sources.worktrees = partial();
      const bot = id(tree.botId) ? tree.botId : label(tree.bot) ? botIdentity(tree.bot) : null;
      agents.push({
        id: session(a.orcaSessionId), bot: tree.botHome ? bot : null,
        state_started_at: time(a.stateStartedAt) ? a.stateStartedAt : null,
        state: ["working", "done"].includes(a.state) ? a.state : "other", updated_at: a.updatedAt,
        failed_at: failure && time(main.stateStartedAt) ? main.stateStartedAt : null,
        monitoring: a.workingMode === "monitoring",
        busy: Boolean(a.toolName || (Array.isArray(a.children) && a.children.some((c) => c?.state === "working"))),
      });
    }
    if (tree.workspaceKind !== "git" || tree.isMainWorktree !== false) continue;
    // O ID nativo de worktree inclui o caminho absoluto.
    const key = typeof tree.worktreeId === "string" && tree.worktreeId && createHash("sha256").update(tree.worktreeId).digest("hex");
    // A pasta pode sair da lista de ociosas sem mudança em lastActivityAt.
    if (key) activity[key] = time(tree.lastActivityAt) ? tree.lastActivityAt : null;
    if (!time(tree.lastActivityAt)) continue;
    if (tree.isPinned !== false || tree.isArchived !== false || tree.agents.some((a) => !a?.state || a.state === "working") ||
        now - tree.lastActivityAt < limits.idle_worktree_minutes * minute) continue;
    if (!key || !id(tree.repoId)) { sources.worktrees = partial(); continue; }
    idle.push({ id: key, repo_id: tree.repoId,
      last_activity_at: tree.lastActivityAt, at_limit: counts.get(tree.repoId) >= (repos.get(tree.repoId)?.max_worktrees ?? limits.max_worktrees) });
  }
  if (sources.worktrees.status === "partial") {
    for (const w of idle) if (!repos.has(w.repo_id)) w.at_limit = false;
  }
  return { agents, idle_worktrees: idle, worktree_activity: activity };
}

function collectOrca({ input, read, command, sources, now, projects, limits, pending }) {
  const result = { workers_active: null, exited_workers: null, agents: null, idle_worktrees: null,
    waiting_items: null, decision_candidates: null, skipped_reads: null };
  function query(key, args, raw) {
    if (!command && !input) failed("not_configured");
    const response = input ? raw : JSON.parse(read(command, [...args, "--json", "--environment", "local"]).replace(/^\uFEFF/, ""));
    if (!response?.result || response.ok === false) failed();
    if (incomplete(response.result)) sources[key] = partial();
    else sources[key] ??= { status: "ok" };
    return response.result;
  }
  try {
    const status = query("orca", ["status"], input?.status);
    if (status.runtime?.reachable !== true) failed("offline");
  } catch (err) { sources.orca = failure(err); return result; }

  try {
    const { worktrees } = query("worktrees", ["worktree", "ps", "--limit", "500"], input?.worktrees);
    if (!Array.isArray(worktrees)) failed();
    Object.assign(result, inventory(worktrees, projects, now, limits, sources));
  } catch (err) { sources.worktrees = failure(err); }

  const workers = new Map();
  const cursors = new Set();
  try {
    let cursor;
    do {
      const page = query("workers", ["orchestration", "worker-list", ...(cursor ? ["--cursor", cursor] : [])],
        input?.workers?.[cursors.size]);
      if (page.scope?.source !== "all") sources.workers = partial("scope");
      if (!Array.isArray(page.workers)) failed();
      for (const w of page.workers) {
        if (!id(w?.dispatchId) || !id(w.state) || !id(w.liveness) || (!id(w.outcome) && !workerStates.has(w.state))) {
          sources.workers = partial();
          continue;
        }
        workers.set(w.dispatchId, w);
      }
      cursor = page.nextCursor;
      if (cursor && (typeof cursor !== "string" || cursors.has(cursor) || cursor.startsWith("-"))) {
        sources.workers = partial("cursor");
        break;
      }
      if (cursor) cursors.add(cursor);
    } while (cursor);
  } catch (err) { sources.workers = workers.size ? partial() : failure(err); }
  const active = [...workers.values()].filter((w) => w.outcome === "in_progress");
  if (sources.workers.status === "ok") result.workers_active = active.filter((w) => w.liveness === "live" && w.state === "ready").length;
  if (workers.size || sources.workers.status === "ok") result.exited_workers = active.filter((w) => w.liveness === "exited").map((w) => w.dispatchId);

  let bots;
  try {
    const listing = query("bots", ["bot", "list"], input?.bots);
    if (!Array.isArray(listing.bots)) failed();
    if (listing.unreachable?.length) sources.bots = partial();
    bots = listing.bots;
  } catch (err) { sources.bots = failure(err); return result; }

  const botIds = new Map();
  const checked = new Set();
  const cards = new Set();
  const waiting = [];
  const reminders = [];
  for (const bot of bots) {
    const name = bot?.name;
    if (!label(name) || name.startsWith("-")) { sources.items = partial(); continue; }
    const identity = id(bot.id) ? bot.id : botIdentity(name);
    botIds.set(botIdentity(name), identity);
    try {
      const listing = query("items", ["bot", "item", "list", "--bot", name, "--status", "waiting,needs-you", "--limit", "100"],
        input?.items?.[name]);
      if (!Array.isArray(listing.items)) { sources.items = partial(); continue; }
      let complete = !incomplete(listing) && listing.items.length < 100;
      for (const item of listing.items) {
        if (!id(item?.uid) || !["waiting", "needs_you"].includes(item.status)) { complete = false; continue; }
        if (id(item.chat?.id)) cards.add(session(item.chat.id));
        else if (item.chat?.id != null) complete = false;
        if (item.status !== "waiting") continue;
        if (!time(item.lastActivityAt) || (item.snoozedUntil != null && !time(item.snoozedUntil))) { complete = false; continue; }
        if (item.snoozedUntil > now) continue;
        const since = Math.max(item.lastActivityAt, time(item.wait?.at) ? item.wait.at : 0);
        const row = { id: item.uid, bot: identity, since };
        if (item.snoozedUntil != null) row.wakes_at = item.snoozedUntil;
        waiting.push(row);
        for (const link of Array.isArray(item.links) ? item.links : []) {
          if (link?.kind === "automation" && link.active === true && id(link.ref) && id(bot.id)) {
            reminders.push({ row, botId: bot.id, ref: link.ref });
            (row.automation_refs ??= []).push(createHash("sha256").update(JSON.stringify([bot.id, link.ref])).digest("hex"));
          }
        }
      }
      if (complete) checked.add(identity);
      else sources.items = partial();
    } catch { sources.items = partial("bot_failed"); }
  }
  for (const identity of [...botIds.values()]) botIds.set(identity, identity);
  result[botAliases] = botIds;
  for (const a of result.agents ?? []) a.bot = botIds.get(a.bot) ?? a.bot;
  sources.items ??= { status: "ok" };
  if (checked.size || waiting.length || !bots.length) result.waiting_items = waiting;
  if (reminders.length) {
    try {
      const { automations } = query("automations", ["automations", "list"], input?.automations);
      if (!Array.isArray(automations)) failed();
      const byId = new Map(automations.filter((a) => a?.enabled === true).map((a) => [a.id, a]));
      for (const { row, botId, ref } of reminders) {
        const a = byId.get(ref);
        if (a?.bot?.botId !== botId) continue;
        if (a.once == null) row.recurring = true;
        else if (time(a.once?.by)) row.wakes_at = Math.max(row.wakes_at ?? 0, a.once.by);
      }
    } catch (err) { sources.automations = failure(err); }
  }
  if (!result.agents || (bots.length && !checked.size)) return result;

  // Termine a fila anterior antes de voltar aos chats já lidos, mesmo em caso de empate.
  const priority = new Map(pending.map((key, index) => [key, index]));
  const rank = (a) => priority.get(a.id) ?? priority.size;
  const candidates = result.agents.filter((a) => a.state === "done" && checked.has(a.bot) && !cards.has(a.id) &&
    now - a.updated_at >= 30 * minute && now - a.updated_at <= 1440 * minute)
    .sort((a, b) => rank(a) - rank(b) || b.updated_at - a.updated_at);
  result.pending_reads = candidates.slice(15).map((a) => a.id);
  result.skipped_reads = Math.max(0, candidates.length - 15);
  result.decision_candidates = candidates.length ? null : [];
  for (const a of candidates.slice(0, 15)) {
    try {
      const { entries } = query("reads", ["agent", "read", "orca_session_id:" + a.id, "--limit", "3"], input?.reads?.[a.id]);
      if (!Array.isArray(entries)) failed();
      result.decision_candidates ??= [];
      const last = entries.findLast((e) => e?.role === "assistant");
      if (typeof last?.text === "string" && decision(last.text)) {
        result.decision_candidates.push({ id: a.id, bot: a.bot, updated_at: a.updated_at });
      }
    } catch { sources.reads = partial("read_failed"); }
  }
  if (result.skipped_reads && sources.reads.status === "ok") sources.reads = partial("read_limit");
  return result;
}

function collectHost({ input, projects, stateFile, dryRun, limits, sources, orca, first, current, now, statfs, isAlive, delay, sample }) {
  const host = { heavy_running: null, heavy_queued: null, queue_wait_minutes: null, holds: null, capacity: "unmeasured",
    cpu_percent: null, cpu_window_seconds: null, ram_percent: current.ram };
  const working = new Map((orca.agents ?? []).filter((a) => a.state === "working" && a.state_started_at !== null)
    .map((a) => [a.id, a.state_started_at]));
  const stopped = new Set((orca.agents ?? []).filter((a) => a.state === "done").map((a) => a.id));
  try {
    if (!input && stateFile === null) failed();
    const readings = [first, current];
    const remaining = limits.cpu_window_seconds * 1000 - (current.at - first.at);
    const cpu = cpuDelta(first, current);
    const active = !input && readJson(stateFile, {}).holds?.filter((h) => h.status === "active" && h.reason === "capacity_high");
    const thresholds = ramThresholds(limits);
    const ramWait = active && active.some((h) => h.resource?.metric === "ram" &&
      Object.keys(h.ram_since ?? thresholds).some((kind) => current.ram < thresholds[kind]))
      ? limits.ram_recovery_seconds * 1000 - (current.at - first.at) : 0;
    const cpuWait = active && active.some((h) => h.resource?.metric !== "ram") &&
      cpu !== null && cpu < limits.max_cpu_percent ? remaining : 0;
    if (current.at >= first.at && current.ram !== null && Math.max(cpuWait, ramWait) > 0) {
      delay(Math.max(cpuWait, ramWait));
      current = sample();
      readings.push(current);
      host.ram_percent = current.ram;
    }
    const resources = input ? new Map(Object.entries(input.resources ?? {})) : checkResources({ stateFile, statfs, limits, projects });
    const update = (state, ms) => {
      const heavy = state.jobs.filter((j) => j.lane === "heavy");
      const queued = heavy.filter((j) => j.status === "queued");
      const samples = (state.samples ?? []).filter((s) => s.at <= ms && current.at - s.at <= 180000);
      for (const reading of readings) recordSample(samples, reading);
      for (const hold of state.holds ?? []) {
        hold.waiting = hold.waiting.filter((w) => !(working.get(session(w.session)) > Date.parse(w.since)));
      }
      // Uma admissão concorrente pode ter gravado outra amostra durante a espera.
      state.samples = [...new Set([...samples, ...readings])].sort((a, b) => a.at - b.at);
      const usage = admitHost(state, ms, { limits, current, resources, recheck: true, createCapacity: false });
      state.samples = samples.slice(-20);
      const holds = usage.holds.filter((h) => h.status !== "released").map((h) => ({
        id: h.id, reason: h.reason, status: h.status, created_at: h.created_at,
        ...(h.ram_since && { blocked: Object.keys(h.ram_since),
          queue_stuck: queued.some((j) => Object.hasOwn(h.ram_since, j.small ? "small" : "heavy") &&
            ms - Date.parse(j.created_at) >= 3600_000) }),
        waiting: h.waiting.filter((w) => stopped.has(session(w.session))).map((w) => ({
          id: session(w.session), since: w.since, kind: w.kind === "worker" || w.kind === "small" ? w.kind : "heavy",
        })),
      }));
      const oldest = queued.reduce((age, j) => Math.max(age, ms - Date.parse(j.created_at)), 0);
      Object.assign(host, { heavy_running: heavy.filter((j) => j.status === "running").length,
        heavy_queued: queued.length, queue_wait_minutes: oldest / minute, holds,
        capacity: usage.capacity, high_baseline: usage.high_baseline && !orca.workers_active,
        cpu_percent: usage.cpu_percent, cpu_window_seconds: usage.cpu_window_seconds || null });
    };
    if (input || dryRun) update(input ? structuredClone(input.host_state ?? { jobs: [] }) : readJson(stateFile, { jobs: [] }), now());
    else withQueueState({ stateFile, isAlive, now }, update);
    sources.queue = { status: "ok" };
  } catch (err) { sources.queue = failure(err); }
  // Uma janela curta é informativa. Só a guarda com a janela exigida pode reter ou liberar.
  const span = current.at - first.at;
  if (host.cpu_percent === null && span > 0 && span <= 180000) {
    host.cpu_percent = cpuDelta(first, current);
    if (host.cpu_percent !== null) host.cpu_window_seconds = span / 1000;
  }
  if (host.capacity !== "held" &&
      (host.cpu_percent > limits.max_cpu_percent || host.ram_percent >= limits.max_ram_percent)) host.capacity = "high";
  return host;
}

export const projectId = (value) => typeof value === "string" && /^[\p{L}\d_.-][\p{L}\p{M}\d_./ -]*$/u.test(value) &&
  !value.split("/").some((s) => s === "." || s === "..") ? value : null;

export function profileProjects(profile) {
  const projects = [];
  const rejected = [];
  const slots = new Map();
  if (profile.organizations !== undefined && !Array.isArray(profile.organizations)) rejected.push("organizations");
  for (const [i, org] of (Array.isArray(profile.organizations) ? profile.organizations : []).entries()) {
    if (!Array.isArray(org?.projects)) { rejected.push(`org-${i}`); continue; }
    for (const [j, project] of org.projects.entries()) {
      const slot = `org-${i}-project-${j}`;
      // A fila pode ter recebido o ID mesmo de uma ficha que não entra no inventário.
      if (label(project?.id)) slots.set(project.id, slots.has(project.id) ? null : slot);
      if (project && typeof project === "object" && !Array.isArray(project) && project.repo_path === undefined) continue;
      if (!label(project?.id) || !project.id.trim() || typeof project.repo_path !== "string" || !project.repo_path.trim() ||
          [project.min_free_gb, project.max_worktrees].some((v) => v !== undefined && !(Number.isSafeInteger(v) && v > 0))) {
        rejected.push(slot);
      } else projects.push({ ...project, report_id: projectId(project.id) ?? slot });
    }
  }
  return { projects, rejected, slots };
}

export function collectTelemetry({
  profile = {}, stateFile, watchdogFile, dryRun = false, input, platform = process.platform, env = process.env,
  delay = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  run = execFileSync, system = os, statfs, now = Date.now, isAlive,
}) {
  const limits = hostLimits(profile);
  const sources = {};
  const { projects, rejected } = profileProjects(profile);
  if (rejected.length) sources.disk = { status: "error", code: "invalid_project", rejected };
  const read = reader({ run, input, now, platform });
  const sample = (index) => {
    if (!input) return sampleHost({ platform, system, run: read, now });
    const { at, cpu, ram } = input.samples?.[index] ?? {};
    const valid = time(at) && Array.isArray(cpu) && cpu.length && cpu.every((row) =>
      Array.isArray(row) && row.length === 5 && row.every((n) => Number.isFinite(n) && n >= 0));
    return { at: time(at) ? at : now(), cpu: valid ? cpu : null,
      ram: Number.isFinite(ram) && ram >= 0 && ram <= 100 ? ram : null };
  };
  const first = sample(0);
  const metric = (key, fn) => {
    try {
      const value = fn();
      sources[key] = { status: value === null ? "unavailable" : "ok" };
      return value;
    } catch (err) {
      sources[key] = failure(err);
      return null;
    }
  };
  const heavy_observed = metric("processes", () => countHeavy(input ? input.processes : processes(read, platform), input?.platform ?? platform));
  const docker = collectDocker(input, read, now, sources, env);
  const volumes = new Map();
  for (const project of projects) {
    if (!project.repo_path) continue;
    let volume = project.id;
    if (!input && !statfs) {
      try { volume = statSync(project.repo_path).dev; } catch { /* a guarda registra a ausência */ }
    }
    const previous = volumes.get(volume);
    if (previous && previous.min_free_gb >= (project.min_free_gb ?? 10)) continue;
    const disk = checkWorktreeCapacity({ worktreePath: project.repo_path, config: project, limits,
      statfs: input ? () => ({ bavail: BigInt(input.disks?.[project.id]), bsize: 1n }) : statfs });
    const project_id = /^[\p{L}\p{M}\d_. ()&+-]+$/u.test(project.id) ? project.id : project.report_id;
    volumes.set(volume, { project_id, free_bytes: disk.free_bytes, min_free_gb: disk.min_free_gb, reason: disk.reason ?? null });
  }
  const disks = [...volumes.values()];
  if (disks.length) sources.disk ??= { status: disks.every((d) => d.free_bytes !== null) ? "ok" :
    disks.some((d) => d.free_bytes !== null) ? "partial" : "unavailable" };

  const command = limits.orca_command ?? (env.ORCA_CLI_COMMAND || (platform === "linux" ? null : "orca"));
  let pending = [];
  if (watchdogFile) {
    try {
      const saved = readJson(watchdogFile, {}).observed?.orca?.pending_reads;
      if (Array.isArray(saved)) pending = saved.filter(id);
    } catch { /* O Vigia trata corrupção sob a trava ao persistir. */ }
  }
  const orca = collectOrca({ input, read, command, sources, now: now(), projects, limits, pending });
  orca.pending_reads ??= pending;
  const current = sample(1);
  const host = collectHost({ input, projects, stateFile, dryRun, limits, sources, orca, first, current, now, statfs, isAlive, delay, sample });
  const ram_total_gb = metric("ram", () => {
    const total = input ? input.ram_total_gb : system.totalmem() / gb;
    return host.ram_percent !== null && Number.isFinite(total) && total > 0 ? total : null;
  });
  sources.cpu = { status: host.cpu_percent === null ? "unavailable" : "ok" };
  const ram_free_gb = ram_total_gb === null ? null : ram_total_gb * (100 - host.ram_percent) / 100;
  const { orca_command, state_file, ...publicLimits } = limits;
  const collectedAt = now();
  return {
    collected_at: new Date(collectedAt).toISOString(),
    limits: { ...publicLimits, source: profile.host_limits ? "profile" : "default" }, sources,
    host: { ...host, ram_total_gb, ram_free_gb, disks, ...docker, heavy_observed }, orca,
  };
}
