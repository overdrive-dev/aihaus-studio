import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { listSecrets, parseVaultRef, resolveVaultDir } from "../../src/vault.mjs";

// SECRET_LEAK_PATTERNS é privado em src/vault.mjs. Bloqueie os mesmos formatos antes do CLI.
const keyPattern = /sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}/;

// Uma linha por comando, apenas metadados. Valide tudo antes de solicitar segredos.
try {
  const data = JSON.parse(readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, ""));
  if (data.schema_version !== 1 || !Array.isArray(data.refs) || !data.refs.length) throw new Error();
  if (Object.hasOwn(data, "value") || keyPattern.test(JSON.stringify(data))) throw new Error();
  const initialized = existsSync(join(resolveVaultDir(), "vault.meta.json"));
  const existing = new Set(initialized ? listSecrets().entries.map(({ ref }) => ref) : []);
  const seen = new Set();
  const commands = [initialized ? "doctor" : "init"];
  for (const entry of data.refs) {
    if (Object.hasOwn(entry, "value")) throw new Error();
    const { ref } = parseVaultRef(entry.ref);
    if (seen.has(ref)) throw new Error();
    seen.add(ref);
    const args = ["--ref", ref];
    for (const [field, flag] of [["kind", "--kind"], ["env_hint", "--env"], ["expires_at", "--expires"], ["notes", "--notes"]]) {
      const value = entry[field];
      if (value == null || value === "") continue;
      if (typeof value !== "string" || /^--|[\x00-\x1f]/.test(value)) throw new Error();
      if (field === "expires_at" && Number.isNaN(Date.parse(value))) throw new Error();
      args.push(flag, value);
    }
    if (!existing.has(ref)) commands.push(args.join("\t"));
  }
  console.log(commands.join("\n"));
} catch {
  console.error("Verifique vault-refs.json e os metadados do Vault. Use referências únicas e campos de uma linha, sem valores secretos.");
  process.exitCode = 1;
}
