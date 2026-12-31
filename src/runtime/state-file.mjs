import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const busy = (err) => ["EEXIST", "EPERM", "EBUSY", "EACCES"].includes(err.code);
export const localOwner = { host: hostname(), platform: process.platform, pid: process.pid };

export function pidAlive(pid, probe = process.kill) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    probe(pid, 0);
    return true;
  } catch (err) {
    if (err.code === "ESRCH") return false;
    if (err.code === "EPERM") return true;
    throw err;
  }
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    if (err.code === "ENOENT" && fallback !== undefined) return fallback;
    throw err;
  }
}

export function writeJsonAtomic(file, state) {
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify(state, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    for (let attempt = 1; ; attempt++) {
      try {
        return renameSync(temp, file);
      } catch (err) {
        if (err.code !== "EPERM" || attempt >= 5) throw err;
        pause(50);
      }
    }
  } finally {
    remove(temp);
  }
}

function remove(file) {
  try { unlinkSync(file); } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

function inspect(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const { mtimeMs } = fstatSync(fd);
    const raw = readFileSync(fd, "utf8");
    let owner;
    try { owner = JSON.parse(raw); } catch { /* escrita interrompida */ }
    return { ...owner, mtimeMs, token: owner?.token ?? mtimeMs };
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function orphan(lock, isAlive) {
  return lock && (Date.now() - lock.mtimeMs > 60_000 ||
    (lock.host === localOwner.host && lock.platform === localOwner.platform && !isAlive(lock.pid)));
}

function release(file, token) {
  for (let attempt = 1; ; attempt++) {
    try {
      if (inspect(file)?.token === token) remove(file);
      return;
    } catch (err) {
      if (!busy(err) || attempt >= 5) throw err;
      pause(50);
    }
  }
}

function recover(file, owner, isAlive) {
  const previous = inspect(file);
  if (!orphan(previous, isAlive)) return;
  const steal = file + ".steal";
  try {
    writeFileSync(steal, JSON.stringify(owner), { flag: "wx" });
  } catch (err) {
    if (!busy(err)) throw err;
    const guard = inspect(steal);
    if (orphan(guard, isAlive)) release(steal, guard.token);
    return;
  }
  try {
    release(file, previous.token);
  } finally {
    release(steal, owner.token);
  }
}

export function withFileLock(file, fn, { timeoutMs = 5000, isAlive = pidAlive } = {}) {
  const owner = { ...localOwner, token: randomUUID() };
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      writeFileSync(file, JSON.stringify(owner), { flag: "wx" });
      break;
    } catch (err) {
      if (!busy(err)) throw err;
      try { recover(file, owner, isAlive); } catch (e) {
        if (!busy(e)) throw e;
      }
      if (Date.now() >= until) throw Object.assign(new Error("Lock ocupado: " + file), { code: "LOCK_BUSY" });
      pause(50);
    }
  }
  try {
    return fn();
  } finally {
    release(file, owner.token);
  }
}
