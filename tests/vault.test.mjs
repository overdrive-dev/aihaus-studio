import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  checkExpiry,
  deleteSecret,
  doctorVault,
  getSecret,
  initVault,
  listSecrets,
  parseVaultRef,
  rotatePassphrase,
  setSecret,
} from "../src/vault.mjs";

function makeTempVault() {
  return mkdtempSync(path.join(os.tmpdir(), "aihaus-vault-test-"));
}

test("parseVaultRef valida formato vault://<scope>/<namespace>/<key> e bloqueia traversal", () => {
  const ok = parseVaultRef("vault://org/atlas/aws-prod");
  assert.equal(ok.scope, "org");
  assert.equal(ok.namespace, "atlas");
  assert.equal(ok.key, "aws-prod");
  assert.throws(() => parseVaultRef("https://example.com"));
  assert.throws(() => parseVaultRef("vault://invalid/ns/key"));
  assert.throws(() => parseVaultRef("vault://org/../key"));
  assert.throws(() => parseVaultRef("vault://org/UPPER/key"));
});

test("ciclo completo do vault cifrado: init, set, get, list sem senha, delete e rotate", () => {
  const dir = makeTempVault();
  try {
    const pass1 = "super-secret-pass-1";
    const pass2 = "super-secret-pass-2";
    const secretVal = "sk-test-valor-ultrassecreto-987654";

    const initRes = initVault({ vaultDir: dir, passphrase: pass1 });
    assert.equal(initRes.ok, true);

    setSecret({
      vaultDir: dir,
      passphrase: pass1,
      ref: "vault://org/atlas/api-key",
      value: secretVal,
      kind: "api_key",
      envHint: "ATLAS_API_KEY",
      expiresAt: "2027-01-10",
      notes: "Chave de teste",
    });

    // Metadata file and encrypted file must never leak plaintext value
    const metaRaw = readFileSync(path.join(dir, "vault.meta.json"), "utf8");
    const encRaw = readFileSync(path.join(dir, "vault.enc.json"), "utf8");
    assert.ok(!metaRaw.includes(secretVal), "Segredo vazou em vault.meta.json");
    assert.ok(!encRaw.includes(secretVal), "Segredo em claro em vault.enc.json");

    // Listing works without passphrase (safe for agents & zero-LLM scripts)
    const listed = listSecrets({ vaultDir: dir, scope: "org", namespace: "atlas" });
    assert.equal(listed.count, 1);
    assert.equal(listed.entries[0].ref, "vault://org/atlas/api-key");
    assert.equal("value" in listed.entries[0], false);

    // Get decrypts cleanly
    const fetched = getSecret({ vaultDir: dir, passphrase: pass1, ref: "vault://org/atlas/api-key" });
    assert.equal(fetched.value, secretVal);
    assert.equal(fetched.env_hint, "ATLAS_API_KEY");

    // Wrong passphrase fails
    assert.throws(() => getSecret({ vaultDir: dir, passphrase: "wrong-password-123", ref: "vault://org/atlas/api-key" }));

    // Doctor passes deeply with correct passphrase
    const doc = doctorVault({ vaultDir: dir, passphrase: pass1 });
    assert.equal(doc.status, "healthy");
    assert.equal(doc.decrypted_checked, true);

    // Rotate passphrase
    const rot = rotatePassphrase({ vaultDir: dir, oldPassphrase: pass1, newPassphrase: pass2 });
    assert.equal(rot.secrets_reencrypted, 1);
    assert.throws(() => getSecret({ vaultDir: dir, passphrase: pass1, ref: "vault://org/atlas/api-key" }));
    assert.equal(getSecret({ vaultDir: dir, passphrase: pass2, ref: "vault://org/atlas/api-key" }).value, secretVal);

    // Delete secret
    const del = deleteSecret({ vaultDir: dir, passphrase: pass2, ref: "vault://org/atlas/api-key" });
    assert.equal(del.deleted, true);
    assert.equal(listSecrets({ vaultDir: dir }).count, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("vault detecta adulteração GCM, expiração e vazamento sintético no meta", () => {
  const dir = makeTempVault();
  try {
    const pass = "pass-auditoria-2026";
    initVault({ vaultDir: dir, passphrase: pass });
    setSecret({ vaultDir: dir, passphrase: pass, ref: "vault://global/llm/provider-a", value: "tok-a", expiresAt: "2026-12-01" });
    setSecret({ vaultDir: dir, passphrase: pass, ref: "vault://project/portal/smtp", value: "tok-b", expiresAt: "2027-01-05" });
    setSecret({ vaultDir: dir, passphrase: pass, ref: "vault://project/portal/db", value: "tok-c", expiresAt: "2027-06-01" });

    // Expiry check needs NO passphrase
    const exp = checkExpiry({ vaultDir: dir, days: 14, now: "2026-12-30T12:00:00Z" });
    assert.equal(exp.status, "attention");
    assert.equal(exp.expired_count, 1);
    assert.equal(exp.expiring_soon_count, 1);
    assert.equal(exp.model_calls, 0);

    // Tamper encrypted ciphertext
    const encPath = path.join(dir, "vault.enc.json");
    const enc = JSON.parse(readFileSync(encPath, "utf8"));
    const buf = Buffer.from(enc.ciphertext, "base64");
    buf[0] = buf[0] ^ 0xff;
    enc.ciphertext = buf.toString("base64");
    writeFileSync(encPath, JSON.stringify(enc, null, 2), "utf8");
    assert.throws(() => getSecret({ vaultDir: dir, passphrase: pass, ref: "vault://project/portal/db" }));

    // Synthetic secret leak in metadata
    const metaPath = path.join(dir, "vault.meta.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    meta.entries["vault://project/portal/db"].value = "sk-leak-sintetico-123456";
    writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
    const doc = doctorVault({ vaultDir: dir });
    assert.equal(doc.status, "unhealthy");
    assert.ok(doc.issues.some((i) => i.code === "possible_secret_in_meta"));
    assert.ok(doc.issues.some((i) => i.code === "secret_field_in_meta"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
