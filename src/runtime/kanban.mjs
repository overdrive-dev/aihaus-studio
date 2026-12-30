/* Native file-backed Kanban queue (.aihaus/memory/kanban/) with v2.6 safety locks:
 * - Concluded tasks (done) NEVER reopen (create linked follow-up via parentId).
 * - Moving to done or cancelled REQUIRES a P0.2 cleanup receipt path/ref.
 * - nextEligibleTask excludes paused, waiting_owner and non-auto assignees,
 *   and orders strictly by Priority (0..3) -> ownerPrefix -> FIFO.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const KANBAN_STATUSES = Object.freeze([
  "backlog",
  "refining",
  "ready",
  "doing",
  "review",
  "homolog",
  "done",
  "waiting_owner",
  "paused",
  "cancelled",
]);

function boardRoot(repoDir) {
  return path.join(path.resolve(repoDir), ".aihaus/memory/kanban");
}

function slugify(text) {
  return String(text || "task")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "task";
}

export function initKanban(repoDir) {
  const root = boardRoot(repoDir);
  for (const st of KANBAN_STATUSES) {
    mkdirSync(path.join(root, st), { recursive: true });
  }
  return { ok: true, board_dir: root, statuses: [...KANBAN_STATUSES] };
}

function findTaskFile(root, taskId) {
  for (const st of KANBAN_STATUSES) {
    const file = path.join(root, st, `${taskId}.json`);
    if (existsSync(file)) return { status: st, file };
  }
  return null;
}

export function createTask(repoDir, {
  title,
  priority = 2,
  assignee = "auto",
  parentId = null,
  notes = "",
  now = new Date().toISOString(),
} = {}) {
  const root = boardRoot(repoDir);
  initKanban(repoDir);
  if (!title || !String(title).trim()) throw new Error("Título da tarefa é obrigatório.");
  const ts = new Date(now).toISOString();
  const stamp = ts.slice(2, 10).replaceAll("-", "");
  const rand = Math.random().toString(36).slice(2, 6);
  const id = `t-${stamp}-${rand}-${slugify(title)}`;
  const card = {
    schema_version: 1,
    id,
    title: String(title).trim(),
    status: "backlog",
    priority: Number(priority),
    assignee: String(assignee || "auto"),
    parent_id: parentId || null,
    p02_receipt: null,
    notes: String(notes || ""),
    created_at: ts,
    updated_at: ts,
    history: [{ to: "backlog", at: ts, reason: parentId ? `linked_from:${parentId}` : "created" }],
  };
  const file = path.join(root, "backlog", `${id}.json`);
  writeFileSync(file, JSON.stringify(card, null, 2) + "\n", "utf8");
  return { ok: true, task: card, file };
}

export function moveTask(repoDir, {
  taskId,
  to,
  p02Receipt = null,
  reason = "",
  now = new Date().toISOString(),
} = {}) {
  if (!KANBAN_STATUSES.includes(to)) {
    throw new Error(`Status inválido "${to}". Aceitos: ${KANBAN_STATUSES.join(", ")}.`);
  }
  const root = boardRoot(repoDir);
  const found = findTaskFile(root, taskId);
  if (!found) throw new Error(`Tarefa não encontrada: ${taskId}`);
  if (found.status === "done") {
    throw new Error(`Tarefa concluída (${taskId}) nunca reabre. Crie uma nova tarefa vinculada com parentId.`);
  }
  if ((to === "done" || to === "cancelled") && (!p02Receipt || !String(p02Receipt).trim())) {
    throw new Error(`Mover para "${to}" exige comprovante de limpeza P0.2 (--receipt).`);
  }
  const card = JSON.parse(readFileSync(found.file, "utf8"));
  const ts = new Date(now).toISOString();
  card.status = to;
  card.updated_at = ts;
  if (p02Receipt) card.p02_receipt = String(p02Receipt).trim();
  card.history = [...(card.history ?? []), { from: found.status, to, at: ts, reason: String(reason || "") }];
  const dest = path.join(root, to, `${taskId}.json`);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(found.file, JSON.stringify(card, null, 2) + "\n", "utf8");
  if (found.file !== dest) renameSync(found.file, dest);
  return { ok: true, task: card, from: found.status, to };
}

export function listTasks(repoDir, { status = null } = {}) {
  const root = boardRoot(repoDir);
  if (!existsSync(root)) return { ok: true, count: 0, tasks: [] };
  const scopes = status ? [status] : KANBAN_STATUSES;
  const tasks = [];
  for (const st of scopes) {
    const dir = path.join(root, st);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      tasks.push(JSON.parse(readFileSync(path.join(dir, f), "utf8")));
    }
  }
  tasks.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  return { ok: true, count: tasks.length, tasks };
}

export function nextEligibleTask(repoDir, {
  ownerPrefix = ":AIH",
  autoAssignees = ["auto"],
  activeSlots = 0,
  maxSlots = 2,
} = {}) {
  const { tasks } = listTasks(repoDir);
  const allowed = new Set(autoAssignees.map((a) => a.toLowerCase()));
  const readyCount = tasks.filter((t) => t.status === "ready").length;
  const doingCount = tasks.filter((t) => t.status === "doing").length;

  const eligible = tasks.filter((t) => ["backlog", "refining", "ready"].includes(t.status)
    && allowed.has(String(t.assignee || "auto").toLowerCase()));

  const hasPrefix = (t) => ownerPrefix && String(t.title || "").includes(ownerPrefix);
  eligible.sort((a, b) =>
    (Number(a.priority) - Number(b.priority))
    || (Number(hasPrefix(b)) - Number(hasPrefix(a)))
    || a.created_at.localeCompare(b.created_at)
    || a.id.localeCompare(b.id)
  );

  const usedSlots = Math.max(Number(activeSlots) || 0, doingCount);
  return {
    ok: true,
    next: eligible[0] ?? null,
    eligible_count: eligible.length,
    ready_buffer_count: readyCount,
    free_slots: Math.max(0, Number(maxSlots) - usedSlots),
    needs_prebuffer_refill: readyCount < 2,
    model_calls: 0,
  };
}
