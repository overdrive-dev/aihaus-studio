import schema from "../../schema/observability.schema.json" with { type: "json" };

const fields = schema.$defs.observability.properties;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateObservabilityConfig(config) {
  const issues = [];
  function issue(path, message) {
    issues.push({ code: "invalid_observability", path, message });
  }

  function check(scope, location, children) {
    if (!isObject(scope)) return issue(location || "$", "Esperado um objeto de configuração.");
    const prefix = location ? location + "." : "";
    for (const key of children) {
      if (!Object.hasOwn(scope, key)) continue;
      if (!Array.isArray(scope[key])) issue(prefix + key, "Esperada uma lista.");
      else scope[key].forEach((item, i) => check(item, `${prefix}${key}[${i}]`, key === "organizations" ? ["projects"] : []));
    }

    const path = prefix + "observability";
    const { observability = {} } = scope;
    if (!isObject(observability)) return issue(path, "Esperado um objeto.");
    if (Object.keys(observability).some((key) => !Object.hasOwn(fields, key))) {
      issue(path, "Use apenas enabled, providers, mode e routing.");
    }
    const {
      enabled = fields.enabled.default,
      providers = [],
      mode = fields.mode.default,
      routing = fields.routing.default,
    } = observability;
    if (typeof enabled !== "boolean") issue(path + ".enabled", "Use true ou false.");
    if (!Array.isArray(providers) || providers.some((name) => typeof name !== "string" || !name.trim())) {
      issue(path + ".providers", "Informe uma lista de nomes não vazios.");
    } else if (enabled === true && !providers.length) {
      issue(path + ".providers", "Informe ao menos um provedor para ativar o Watcher.");
    }
    if (!fields.mode.enum.includes(mode)) issue(path + ".mode", `Use ${fields.mode.enum.join(" ou ")}.`);
    if (routing !== fields.routing.const) issue(path + ".routing", "Encaminhe apenas ao PO do projeto (po).");
    return { enabled, providers, mode, routing };
  }

  const observability = check(config, "", ["organizations", "projects"]);
  return { ok: !issues.length, issues, model_calls: 0, observability: issues.length ? null : observability };
}
