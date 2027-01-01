import { readFileSync } from "node:fs";

const schema = JSON.parse(readFileSync(new URL("../../schema/host-limits.schema.json", import.meta.url), "utf8"));

// O Vigia usa a causa na impressão digital. Inclua só nomes do schema, nunca a chave desconhecida.
function fields(input, rules, defaults = {}, name = "host_limits") {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(name + " inválido.", { cause: "object:" + name });
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(rules, key)) throw new Error(name + "." + key + " desconhecido.", { cause: "unknown:" + name });
  }
  const result = {};
  for (const [key, rule] of Object.entries(rules)) {
    const field = name + "." + key;
    const value = input[key] === undefined ? defaults[key] ?? rule.default : input[key];
    if (rule.deprecated && value === undefined) continue;
    if (rule.$ref) {
      result[key] = fields(value, schema.$defs[rule.$ref.split("/").at(-1)].properties, rule.default, field);
      continue;
    }
    if (value === null && rule.type.includes("null")) {
      result[key] = null;
      continue;
    }
    const valid = rule.type.includes("string") ? typeof value === "string" && value.trim() :
      (rule.type.includes("number") ? Number.isFinite(value) : Number.isSafeInteger(value)) &&
        value >= rule.minimum && (rule.maximum === undefined || value <= rule.maximum);
    if (!valid) throw new Error(field + " inválido.", { cause: "invalid:" + field });
    result[key] = value;
  }
  return result;
}

export function hostLimits(profile = {}) {
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) throw new Error("--profile inválido.");
  const limits = fields(profile.host_limits === undefined ? {} : profile.host_limits, schema.properties);
  if (profile.host_limits?.reviewer_cost?.cpu === undefined) limits.reviewer_cost.cpu = limits.worker_cost.cpu;
  const command = limits.orca_command;
  if (command && /\.(?:bat|cmd)$/i.test(command.trim())) {
    throw new Error("host_limits.orca_command não aceita .cmd ou .bat. Informe o executável diretamente.", { cause: "command_script" });
  }
  if (command && (command !== command.trim() || /["\x00-\x1f]/.test(command) ||
      /\s--?\w+(?:\s|=|$)/.test(command.split(/[\\/]/).at(-1)) && !/\.exe$/i.test(command) ||
      (!/[\\/]/.test(command) && /\s/.test(command)))) {
    throw new Error("host_limits.orca_command exige um único executável sem argumentos.", { cause: "command_arguments" });
  }
  if (limits.resume_percent !== undefined) {
    limits.warnings = ["resume_percent_ignored"];
    delete limits.resume_percent;
  }
  // Perfis antigos podiam elevar o teto de RAM até 100.
  const keys = ["small_ram_percent", "worker_ram_percent", "abort_ram_percent"];
  const legacy = keys.every((key) => profile.host_limits?.[key] === undefined);
  if (legacy && limits.max_ram_percent > limits.small_ram_percent) {
    limits.max_ram_percent = schema.properties.max_ram_percent.default;
    (limits.warnings ??= []).push("legacy_max_ram_reset");
  }
  let previous = limits.max_ram_percent;
  for (const key of keys) {
    if (limits[key] < previous) throw new Error("host_limits." + key + " abaixo do limite anterior de RAM.", { cause: "order:" + key });
    previous = limits[key];
  }
  if (Object.values(limits.ram_budget).reduce((a, b) => a + b) !== 100) {
    throw new Error("host_limits.ram_budget deve somar 100.", { cause: "budget_sum" });
  }
  limits.max_heavy_tests = 1;
  return limits;
}
