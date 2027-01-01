import { readFileSync } from "node:fs";

const schema = JSON.parse(readFileSync(new URL("../../schema/agency-profile.schema.json", import.meta.url), "utf8"));
const { autonomy_policy, mode } = schema.$defs;
const fields = autonomy_policy.properties;
const policyName = new RegExp(schema.$defs.fieldName.anyOf[1].not.pattern);
const spocName = new RegExp(schema.$defs.spocName.anyOf[1].not.pattern);
const defaults = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.default ?? mode.default]));

// Valida o perfil para o setup. Não autoriza ações nem altera a configuração.
export function validateAutonomyConfig(config, { scope = "agency" } = {}) {
  const issues = [];
  const blocks = [];
  function issue(path, cause, message) {
    issues.push({ code: "invalid_autonomy_policy", path, cause, message });
  }

  function check(scope, rule, path = "") {
    if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
      return issue(path || "$", "object", "Esperado um objeto.");
    }
    const prefix = path ? path + "." : "";
    for (const key of Object.keys(scope)) {
      if (key !== "autonomy_policy" && policyName.test(key)) issue(prefix + key, "policy_name", "Use autonomy_policy.");
      if (key !== "needs_you_spoc" && spocName.test(key)) issue(prefix + key, "spoc_name", "Use needs_you_spoc.");
    }
    if (Object.hasOwn(scope, "needs_you_spoc") &&
        (!rule.properties.needs_you_spoc || scope.needs_you_spoc !== rule.properties.needs_you_spoc.const)) {
      issue(prefix + "needs_you_spoc", rule.properties.needs_you_spoc ? "spoc_value" : "spoc_scope", "Use pm_global somente na raiz do perfil.");
    }
    if (Object.hasOwn(scope, "autonomy_policy")) {
      const block = scope.autonomy_policy;
      const location = prefix + "autonomy_policy";
      if (!rule.properties.autonomy_policy || !block || typeof block !== "object" || Array.isArray(block)) {
        issue(location, rule.properties.autonomy_policy ? "policy_object" : "policy_scope", "Use um objeto na raiz ou em organizations[].projects[].");
      } else {
        for (const [key, value] of Object.entries(block)) {
          if (!Object.hasOwn(fields, key) || (fields[key].const ? value !== fields[key].const : !mode.enum.includes(value))) {
            issue(location + "." + key, Object.hasOwn(fields, key) ? "mode" : "category", "Categoria ou modo de autonomia inválido.");
          }
        }
        blocks.push(location);
      }
    }
    for (const key of ["organizations", "projects"]) {
      if (!rule.properties[key] || !Object.hasOwn(scope, key)) continue;
      const items = rule.properties[key].items ?? schema.$defs.projects.items;
      if (!Array.isArray(scope[key])) issue(prefix + key, "list", "Esperada uma lista.");
      else scope[key].forEach((item, i) => check(item, items, `${prefix}${key}[${i}]`));
    }
  }

  const project = scope === "project" || (config && !Object.hasOwn(config, "organizations") && !Object.hasOwn(config, "projects") &&
    schema.if.anyOf.some(({ required }) => Object.hasOwn(config, required[0])));
  check(config, project ? schema.$defs.projects.items : schema);
  return { ok: !issues.length, issues, blocks, autonomy_policy: issues.length ? null : { ...defaults, ...config.autonomy_policy } };
}
