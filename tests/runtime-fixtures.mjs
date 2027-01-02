import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { cleanupWorktreeP02 } from "../src/runtime/gates.mjs";

export const STUDIO_ROOT = path.resolve(import.meta.dirname, "..");

if (process.platform === "win32") {
  process.env.NoDefaultCurrentDirectoryInExePath = "1";
  const safeDir = (dir) => /^[a-z]:[\\/]/i.test(dir) && path.relative(process.cwd(), dir) !== "";
  process.env.PATH = process.env.PATH.split(path.delimiter).map((dir) => dir.replace(/^"(.*)"$/, "$1")).filter(safeDir).join(path.delimiter);
  // No Git for Windows, evite o processo intermediário de cmd/git.exe.
  if (!process.env.GIT_EXEC_PATH) {
    const result = spawnSync("git", ["--exec-path"], { encoding: "utf8" });
    const dir = result.stdout?.trim();
    if (result.status === 0 && safeDir(dir) && existsSync(path.join(dir, "git.exe"))) {
      process.env.PATH = dir + path.delimiter + process.env.PATH;
    }
  }
}

export function tempDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function runCli(expectedStatus, ...args) {
  const res = spawnSync(process.execPath, [path.join(STUDIO_ROOT, "bin/aihaus-studio.mjs"), ...args], { encoding: "utf8" });
  assert.equal(res.status, expectedStatus, res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

function gitIn(dir, env = process.env) {
  return (...args) => {
    const res = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr || res.stdout}`);
    return res.stdout.trim();
  };
}

const templateRoot = tempDir("git-templates-");
const templates = new Map();
after(() => rmSync(templateRoot, { recursive: true, force: true, maxRetries: 3 }));

function repoTemplate(p02, initArgs = []) {
  const key = JSON.stringify([p02, ...initArgs]);
  if (templates.has(key)) return templates.get(key);
  const dir = mkdtempSync(path.join(templateRoot, "repo-"));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  delete env.GIT_TEMPLATE_DIR;
  delete env.GIT_CONFIG_COUNT;
  const git = gitIn(dir, env);
  const model = { dir };
  git("init", "-b", "main", ...initArgs);
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(path.join(dir, "README.md"), "# Demo\n", "utf8");
  git("add", ".");
  git("commit", "-m", "init");
  if (p02) {
    writeFileSync(path.join(dir, ".gitignore"), "node_modules/\ndist/\n.cache/\n.env\n*.db\n");
    mkdirSync(path.join(dir, "extra"));
    writeFileSync(path.join(dir, "extra", "sparse"), "original");
    git("add", ".");
    git("commit", "-m", "base");
    model.head = git("rev-parse", "HEAD");
  }
  templates.set(key, model);
  return model;
}

export function initGitRepo(dir) {
  cpSync(repoTemplate(false).dir, dir, { recursive: true });
  return gitIn(dir);
}

export function p02Fixture(t, ...initArgs) {
  const root = realpathSync.native(tempDir("p02-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, "repo");
  const wt = path.join(root, "Revisor");
  const model = repoTemplate(true, initArgs);
  cpSync(model.dir, repo, { recursive: true });
  const git = gitIn(repo);
  git("worktree", "add", "--detach", wt, "HEAD");
  const record = { run_id: "r", path: wt, head_sha: model.head, idle: true, has_active_worker: false };
  const receiptOut = path.join(root, "recibo.json");
  const args = { repo, worktreePath: wt, runId: "r", receiptOut, dryRun: false, snapshot: { hygiene_watch: { worktrees: [record] } } };
  const clean = (params) => cleanupWorktreeP02({ ...args, ...params });
  return { repo, root, git, wt, record, receiptOut, clean };
}
