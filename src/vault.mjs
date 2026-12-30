/* Local encrypted secrets vault for AIHAUS Studio.
 * Zero external dependencies — uses Node 22+ built-in scrypt + AES-256-GCM.
 *
 * Security model:
 * - vault.meta.json: metadata only (refs, kinds, env hints, expiry dates).
 *   Safe for agents and zero-LLM prechecks. NEVER contains secret values.
 * - vault.enc.json: AES-256-GCM encrypted payload (chmod 0600 where supported).
 *   Agents NEVER read this file directly.
 */
import crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const VAULT_FORMAT = "aihaus-secrets-vault-v1";
export const VAULT_SCOPES = Object.freeze(["global", "org", "project"]);
const AAD = Buffer.from(VAULT_FORMAT, "utf8");
const SCRYPT_PARAMS = Object.freeze({ N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SECRET_LEAK_PATTERNS = [
  /sk-[a-zA-Z0-9_-]{12,}/,
  /ghp_[a-zA-Z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /AIza[0-9A-Za-z_-]{20,}/,
  /xox[baprs]-[a-zA-Z0-9-]{10,}/,
];
const VAULT_GITIGNORE = [
  "vault.enc.json",
  "*.key",
  "*.env",
  "*.bak",
  "tmp/",
].join("\n") + "\n";

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function resolveVaultDir(dir) {
  return path.resolve(dir || process.env.AIHAUS_VAULT_DIR || path.join(os.homedir(), ".aihaus-vault"));
}

export function parseVaultRef(ref) {
  if (typeof ref !== "string" || !ref.startsWith("vault://")) {
    throw new Error(`Referência de vault inválida: "${ref}". Use vault://<global|org|project>/<namespace>/<key>.`);
  }
  const rest = ref.slice("vault://".length);
  if (rest.includes("..") || rest.includes("\\")) {
    throw new Error(`Referência de vault insegura: "${ref}".`);
  }
  const parts = rest.split("/");
  if (parts.length !== 3) {
    throw new Error(`Referência de vault deve ter 3 segmentos: vault://<scope>/<namespace>/<key> (recebido: "${ref}").`);
  }
  const [scope, namespace, key] = parts;
  if (!VAULT_SCOPES.includes(scope)) {
    throw new Error(`Escopo inválido "${scope}". Aceitos: ${VAULT_SCOPES.join(", ")}.`);
  }
  if (!SEGMENT_RE.test(namespace)) {
    throw new Error(`Namespace inválido "${namespace}" (use letras minúsculas, números, ., _, -).`);
  }
  if (!SEGMENT_RE.test(key)) {
    throw new Error(`Chave inválida "${key}" (use letras minúsculas, números, ., _, -).`);
  }
  return { ref: `vault://${scope}/${namespace}/${key}`, scope, namespace, key };
}

function vaultPaths(vaultDir) {
  const root = resolveVaultDir(vaultDir);
  return {
    root,
    meta: path.join(root, "vault.meta.json"),
    enc: path.join(root, "vault.enc.json"),
    gitignore: path.join(root, ".gitignore"),
  };
}

function assertPassphrase(passphrase, label = "passphrase") {
  if (typeof passphrase !== "string" || passphrase.length < 8) {
    throw new Error(`A ${label} do vault deve ter pelo menos 8 caracteres.`);
  }
}

function safeChmod(filePath, mode) {
  try {
    chmodSync(filePath, mode);
  } catch {
    // Windows ACLs may ignore POSIX chmod bits.
  }
}

function deriveKey(passphrase, salt) {
  return crypto.scryptSync(passphrase, salt, 32, SCRYPT_PARAMS);
}

function encryptPayload(payload, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    schema_version: 1,
    vault_format: VAULT_FORMAT,
    cipher: "aes-256-gcm",
    kdf: "scrypt",
    kdf_params: { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p },
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    auth_tag: authTag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    updated_at: new Date().toISOString(),
  };
}

function decryptPayload(envelope, passphrase) {
  if (!isPlainObject(envelope) || envelope.cipher !== "aes-256-gcm" || envelope.kdf !== "scrypt") {
    throw new Error("Formato de vault.enc.json inválido ou não suportado.");
  }
  const salt = Buffer.from(envelope.salt, "base64");
  const iv = Buffer.from(envelope.iv, "base64");
  const authTag = Buffer.from(envelope.auth_tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const kdf = envelope.kdf_params ?? SCRYPT_PARAMS;
  const key = crypto.scryptSync(passphrase, salt, 32, {
    N: Number(kdf.N),
    r: Number(kdf.r),
    p: Number(kdf.p),
    maxmem: SCRYPT_PARAMS.maxmem,
  });
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(AAD);
  decipher.setAuthTag(authTag);
  try {
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed = JSON.parse(plaintext.toString("utf8"));
    if (!isPlainObject(parsed) || parsed.schema_version !== 1 || !isPlainObject(parsed.secrets)) {
      throw new Error("Conteúdo interno do vault corrompido.");
    }
    return parsed;
  } catch {
    throw new Error("Falha ao decifrar vault.enc.json: passphrase incorreta ou arquivo adulterado.");
  }
}

function readMeta(metaPath) {
  if (!existsSync(metaPath)) {
    throw new Error(`Vault não inicializado (ausente: ${metaPath}).`);
  }
  return JSON.parse(readFileSync(metaPath, "utf8"));
}

function readEnc(encPath) {
  if (!existsSync(encPath)) {
    throw new Error(`Vault não inicializado (ausente: ${encPath}).`);
  }
  return JSON.parse(readFileSync(encPath, "utf8"));
}

function writeJson(filePath, obj, mode = null) {
  writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n", "utf8");
  if (mode !== null) safeChmod(filePath, mode);
}

export function initVault({ vaultDir, passphrase, force = false } = {}) {
  assertPassphrase(passphrase);
  const paths = vaultPaths(vaultDir);
  if (!force && (existsSync(paths.meta) || existsSync(paths.enc))) {
    throw new Error(`Vault já existe em ${paths.root}. Use force: true (--force) para reinicializar.`);
  }
  mkdirSync(paths.root, { recursive: true });
  safeChmod(paths.root, 0o700);
  const now = new Date().toISOString();
  const meta = {
    schema_version: 1,
    vault_format: VAULT_FORMAT,
    created_at: now,
    updated_at: now,
    entries: {},
  };
  const payload = { schema_version: 1, secrets: {} };
  const enc = encryptPayload(payload, passphrase);
  writeJson(paths.meta, meta, 0o644);
  writeJson(paths.enc, enc, 0o600);
  writeFileSync(paths.gitignore, VAULT_GITIGNORE, "utf8");
  return { ok: true, vault_dir: paths.root, meta_file: paths.meta, enc_file: paths.enc, created_at: now };
}

export function setSecret({
  vaultDir,
  passphrase,
  ref,
  value,
  kind = "api_key",
  envHint = null,
  expiresAt = null,
  notes = "",
} = {}) {
  assertPassphrase(passphrase);
  const parsedRef = parseVaultRef(ref);
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Valor do segredo não pode ser vazio.");
  }
  if (expiresAt !== null && expiresAt !== "") {
    const dt = new Date(expiresAt);
    if (Number.isNaN(dt.getTime())) {
      throw new Error(`Data de expiração inválida: "${expiresAt}".`);
    }
  }
  const paths = vaultPaths(vaultDir);
  const meta = readMeta(paths.meta);
  const enc = readEnc(paths.enc);
  const payload = decryptPayload(enc, passphrase);
  const now = new Date().toISOString();
  const prev = meta.entries[parsedRef.ref];

  meta.entries[parsedRef.ref] = {
    scope: parsedRef.scope,
    namespace: parsedRef.namespace,
    key: parsedRef.key,
    kind: String(kind || "api_key"),
    env_hint: envHint || null,
    expires_at: expiresAt || null,
    notes: String(notes || ""),
    created_at: prev?.created_at ?? now,
    updated_at: now,
  };
  meta.updated_at = now;

  payload.secrets[parsedRef.ref] = {
    value,
    env_hint: envHint || null,
    updated_at: now,
  };

  writeJson(paths.enc, encryptPayload(payload, passphrase), 0o600);
  writeJson(paths.meta, meta, 0o644);
  return { ok: true, ref: parsedRef.ref, updated_at: now, expires_at: expiresAt || null };
}

export function getSecret({ vaultDir, passphrase, ref } = {}) {
  assertPassphrase(passphrase);
  const parsedRef = parseVaultRef(ref);
  const paths = vaultPaths(vaultDir);
  const meta = readMeta(paths.meta);
  const enc = readEnc(paths.enc);
  const payload = decryptPayload(enc, passphrase);
  const secret = payload.secrets[parsedRef.ref];
  if (!secret) {
    throw new Error(`Segredo não encontrado no vault: ${parsedRef.ref}`);
  }
  const entry = meta.entries[parsedRef.ref] ?? null;
  return {
    ok: true,
    ref: parsedRef.ref,
    value: secret.value,
    env_hint: secret.env_hint ?? entry?.env_hint ?? null,
    expires_at: entry?.expires_at ?? null,
    updated_at: secret.updated_at,
  };
}

export function listSecrets({ vaultDir, scope = null, namespace = null } = {}) {
  const paths = vaultPaths(vaultDir);
  const meta = readMeta(paths.meta);
  const items = [];
  for (const [ref, entry] of Object.entries(meta.entries ?? {})) {
    if (scope && entry.scope !== scope) continue;
    if (namespace && entry.namespace !== namespace) continue;
    items.push({ ref, ...entry });
  }
  items.sort((a, b) => a.ref.localeCompare(b.ref));
  return { ok: true, vault_dir: paths.root, count: items.length, entries: items };
}

export function deleteSecret({ vaultDir, passphrase, ref } = {}) {
  assertPassphrase(passphrase);
  const parsedRef = parseVaultRef(ref);
  const paths = vaultPaths(vaultDir);
  const meta = readMeta(paths.meta);
  const enc = readEnc(paths.enc);
  const payload = decryptPayload(enc, passphrase);
  const existed = Boolean(payload.secrets[parsedRef.ref] || meta.entries[parsedRef.ref]);
  delete payload.secrets[parsedRef.ref];
  delete meta.entries[parsedRef.ref];
  const now = new Date().toISOString();
  meta.updated_at = now;
  writeJson(paths.enc, encryptPayload(payload, passphrase), 0o600);
  writeJson(paths.meta, meta, 0o644);
  return { ok: true, ref: parsedRef.ref, deleted: existed, updated_at: now };
}

export function checkExpiry({ vaultDir, days = 14, now = new Date().toISOString() } = {}) {
  const paths = vaultPaths(vaultDir);
  const meta = readMeta(paths.meta);
  const nowMs = new Date(now).getTime();
  if (Number.isNaN(nowMs)) throw new Error(`Timestamp --now inválido: "${now}".`);
  const windowDays = Number(days);
  const windowMs = windowDays * 24 * 60 * 60 * 1000;

  const expired = [];
  const expiring_soon = [];
  for (const [ref, entry] of Object.entries(meta.entries ?? {})) {
    if (!entry.expires_at) continue;
    const raw = entry.expires_at.length === 10 ? `${entry.expires_at}T23:59:59.999Z` : entry.expires_at;
    const expMs = new Date(raw).getTime();
    if (Number.isNaN(expMs)) continue;
    const daysLeft = Math.floor((expMs - nowMs) / (24 * 60 * 60 * 1000));
    const item = { ref, scope: entry.scope, namespace: entry.namespace, kind: entry.kind, expires_at: entry.expires_at, days_left: daysLeft };
    if (expMs < nowMs) expired.push(item);
    else if (expMs - nowMs <= windowMs) expiring_soon.push(item);
  }
  const status = expired.length || expiring_soon.length ? "attention" : "healthy";
  return {
    ok: status === "healthy",
    status,
    vault_dir: paths.root,
    window_days: windowDays,
    checked_at: new Date(nowMs).toISOString(),
    expired_count: expired.length,
    expiring_soon_count: expiring_soon.length,
    expired,
    expiring_soon,
    model_calls: 0,
  };
}

export function rotatePassphrase({ vaultDir, oldPassphrase, newPassphrase } = {}) {
  assertPassphrase(oldPassphrase, "passphrase atual");
  assertPassphrase(newPassphrase, "nova passphrase");
  const paths = vaultPaths(vaultDir);
  const enc = readEnc(paths.enc);
  const payload = decryptPayload(enc, oldPassphrase);
  const nextEnc = encryptPayload(payload, newPassphrase);
  writeJson(paths.enc, nextEnc, 0o600);
  return { ok: true, vault_dir: paths.root, secrets_reencrypted: Object.keys(payload.secrets).length, rotated_at: nextEnc.updated_at };
}

export function doctorVault({ vaultDir, passphrase = null } = {}) {
  const paths = vaultPaths(vaultDir);
  const issues = [];
  if (!existsSync(paths.meta)) issues.push({ code: "meta_missing", file: "vault.meta.json" });
  if (!existsSync(paths.enc)) issues.push({ code: "enc_missing", file: "vault.enc.json" });
  if (!existsSync(paths.gitignore)) {
    issues.push({ code: "gitignore_missing", file: ".gitignore" });
  } else {
    const gi = readFileSync(paths.gitignore, "utf8");
    if (!gi.includes("vault.enc.json")) issues.push({ code: "gitignore_missing_enc", file: ".gitignore" });
  }

  let meta = null;
  if (existsSync(paths.meta)) {
    const rawMeta = readFileSync(paths.meta, "utf8");
    for (const pat of SECRET_LEAK_PATTERNS) {
      if (pat.test(rawMeta)) {
        issues.push({ code: "possible_secret_in_meta", file: "vault.meta.json" });
        break;
      }
    }
    try {
      meta = JSON.parse(rawMeta);
      if (meta.schema_version !== 1 || meta.vault_format !== VAULT_FORMAT || !isPlainObject(meta.entries)) {
        issues.push({ code: "invalid_meta_schema", file: "vault.meta.json" });
      } else {
        for (const [ref, entry] of Object.entries(meta.entries)) {
          try {
            parseVaultRef(ref);
          } catch {
            issues.push({ code: "invalid_ref", ref });
          }
          if (isPlainObject(entry) && ("value" in entry || "secret" in entry || "password" in entry)) {
            issues.push({ code: "secret_field_in_meta", ref });
          }
        }
      }
    } catch {
      issues.push({ code: "invalid_meta_json", file: "vault.meta.json" });
    }
  }

  let decryptedChecked = false;
  if (existsSync(paths.enc)) {
    try {
      const enc = JSON.parse(readFileSync(paths.enc, "utf8"));
      if (enc.cipher !== "aes-256-gcm" || enc.kdf !== "scrypt" || !enc.salt || !enc.iv || !enc.auth_tag || typeof enc.ciphertext !== "string") {
        issues.push({ code: "invalid_enc_schema", file: "vault.enc.json" });
      } else if (passphrase !== null) {
        const payload = decryptPayload(enc, passphrase);
        decryptedChecked = true;
        if (meta?.entries) {
          const metaKeys = new Set(Object.keys(meta.entries));
          const encKeys = new Set(Object.keys(payload.secrets));
          for (const k of metaKeys) {
            if (!encKeys.has(k)) issues.push({ code: "parity_missing_in_enc", ref: k });
          }
          for (const k of encKeys) {
            if (!metaKeys.has(k)) issues.push({ code: "parity_missing_in_meta", ref: k });
          }
        }
      }
    } catch (err) {
      issues.push({ code: "enc_decrypt_or_json_error", message: err.message });
    }
  }

  return {
    ok: issues.length === 0,
    status: issues.length === 0 ? "healthy" : "unhealthy",
    vault_dir: paths.root,
    entry_count: meta?.entries ? Object.keys(meta.entries).length : 0,
    decrypted_checked: decryptedChecked,
    issue_count: issues.length,
    issues,
  };
}
