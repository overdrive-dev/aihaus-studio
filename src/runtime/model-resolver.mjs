/* Zero-LLM model hierarchy validator and quota fallback resolver.
 * Supports all 13 roles (including optimizer) and both factory-style
 * (top-level provider/model) and studio-template-style (nested primary) specs.
 */
const FLOORS = new Map([
  ...["dev", "cybersec", "sre_infra", "auditor_infra"].map((r) => [r, "xhigh"]),
  ...["pm_global", "po", "scrum_master", "tech_lead", "reviewer", "qa", "release_manager", "optimizer"].map((r) => [r, "high"]),
  ["watcher", "low"],
]);

export const MODEL_ROLES = Object.freeze([...FLOORS.keys()]);

const TIERS = ["light", "standard", "critical"];
const TIER_RANK = new Map(TIERS.map((t, i) => [t, i]));
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_RANK = new Map(EFFORTS.map((e, i) => [e, i]));
const CRITICAL_CODE = "critical_floor_blocked";
const REVIEW_ROLES = ["dev", "reviewer", "qa", "cybersec"];
const STATUSES = ["available", "quota_exhausted", "initial_error", "unavailable"];

function isObj(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function isId(v) {
  return typeof v === "string" && /^[a-z0-9][a-z0-9._:/-]{0,95}$/i.test(v);
}

function catalogKey(m) {
  return JSON.stringify([m.provider, m.model]);
}

function accountKey(m) {
  return JSON.stringify([m.provider, m.providerAccountId ?? null]);
}

function modelKey(m) {
  return JSON.stringify([catalogKey(m), accountKey(m)]);
}

function normalizePrimary(spec) {
  if (!isObj(spec)) return null;
  if (isObj(spec.primary)) return spec.primary;
  return {
    provider: spec.provider,
    model: spec.model,
    reasoningEffort: spec.reasoningEffort ?? spec.reasoning_effort,
    providerAccountId: spec.providerAccountId ?? null,
  };
}

function parseCatalog(hierarchy) {
  if (!isObj(hierarchy) || hierarchy.schema_version !== 1 || !isObj(hierarchy.roles)) return null;
  // Allow explicit catalog OR derive catalog entries from role definitions (template style).
  if (Array.isArray(hierarchy.catalog) && hierarchy.catalog.length > 0) {
    const entries = new Map();
    for (const m of hierarchy.catalog) {
      if (!isObj(m) || !isId(m.provider) || !isId(m.model) || !TIERS.includes(m.tier)
        || !Array.isArray(m.reasoningEfforts) || !m.reasoningEfforts.length
        || !m.reasoningEfforts.every((e) => EFFORTS.includes(e)) || entries.has(catalogKey(m))) {
        return null;
      }
      entries.set(catalogKey(m), m);
    }
    return entries;
  }
  const derived = new Map();
  for (const [role, spec] of Object.entries(hierarchy.roles)) {
    const floor = FLOORS.get(role);
    const tier = spec.agent_tier ?? (floor === "xhigh" ? "critical" : floor === "low" ? "light" : "standard");
    const list = [normalizePrimary(spec), ...(spec.backupModels?.order ?? [])].filter(Boolean);
    for (const c of list) {
      if (!isId(c.provider) || !isId(c.model)) continue;
      const k = catalogKey(c);
      const eff = c.reasoningEffort ?? c.reasoning_effort;
      if (!EFFORTS.includes(eff)) continue;
      if (!derived.has(k)) {
        derived.set(k, { provider: c.provider, model: c.model, tier, reasoningEfforts: [eff] });
      } else {
        const cur = derived.get(k);
        if (TIER_RANK.get(tier) > TIER_RANK.get(cur.tier)) cur.tier = tier;
        if (!cur.reasoningEfforts.includes(eff)) cur.reasoningEfforts.push(eff);
      }
    }
  }
  return derived.size ? derived : null;
}

function rolePolicy(role, spec) {
  const defaultFloor = FLOORS.get(role);
  const customFloor = spec?.min_effort ?? spec?.minEffort ?? null;
  const customFloorValid = customFloor === null || EFFORTS.includes(customFloor);
  const floor = customFloor !== null && customFloorValid ? customFloor : defaultFloor;
  const tier = TIERS.includes(spec?.agent_tier)
    ? spec.agent_tier
    : (defaultFloor === "xhigh" ? "critical" : defaultFloor === "low" ? "light" : "standard");
  return { floor, tier, customFloorValid };
}

function candidateIssue(role, spec, candidate, catalog) {
  if (!isObj(candidate) || !isId(candidate.provider) || !isId(candidate.model)
    || (candidate.providerAccountId != null && !isId(candidate.providerAccountId))) {
    return "invalid_candidate";
  }
  const entry = catalog.get(catalogKey(candidate));
  if (!entry) return "model_out_of_catalog";
  const { floor, tier } = rolePolicy(role, spec);
  const eff = candidate.reasoningEffort ?? candidate.reasoning_effort;
  if (!EFFORTS.includes(eff) || !entry.reasoningEfforts.includes(eff)) {
    return tier === "critical" ? CRITICAL_CODE : "tier_effort_incompatible";
  }
  if (tier === "critical") {
    if (TIER_RANK.get(entry.tier) < TIER_RANK.get("critical") || EFFORT_RANK.get(eff) < EFFORT_RANK.get(floor)) {
      return CRITICAL_CODE;
    }
    return null;
  }
  if (tier === "light") {
    if (entry.tier !== "light" || EFFORT_RANK.get(eff) < EFFORT_RANK.get(floor)) {
      return "tier_effort_incompatible";
    }
    return null;
  }
  if (entry.tier === "light" || EFFORT_RANK.get(eff) < EFFORT_RANK.get(floor)) {
    return "tier_effort_incompatible";
  }
  return null;
}

function inspectChain(role, spec, catalog, policy) {
  if (!isObj(spec)) return { issues: [{ code: "role_hierarchy_missing", role }], candidates: [] };
  const primary = normalizePrimary(spec);
  const cfg = spec.backupModels;
  const validChain = isObj(cfg) && cfg.automatic === true
    && Array.isArray(cfg.order) && cfg.order.length >= 1 && cfg.order.length <= 10;
  const issues = [];
  if (!rolePolicy(role, spec).customFloorValid) {
    issues.push({ code: "invalid_min_effort", role });
  }
  if (!validChain && (role !== "watcher" || cfg !== null)) {
    issues.push({ code: "backup_hierarchy_missing_or_invalid", role });
  }
  const candidates = [primary, ...(validChain ? cfg.order : [])].map((m, idx) => {
    const position = idx + 1;
    const issue = candidateIssue(role, spec, m, catalog);
    if (issue) issues.push({ code: issue, role, position });
    return { model: m, position, issue };
  });
  const checkDiversityOrder = policy?.strict_provider_diversity_order === true
    || (validChain && cfg.order.length <= 2 && policy?.strict_provider_diversity_order !== false);
  const seen = new Set();
  let sawSameProvider = false;
  for (const { model, position, issue } of candidates) {
    if (issue) continue;
    const k = modelKey(model);
    if (seen.has(k)) issues.push({ code: "duplicate_candidate", role, position });
    seen.add(k);
    if (position === 1 || !checkDiversityOrder) continue;
    if (model.provider === primary.provider) sawSameProvider = true;
    else if (sawSameProvider) issues.push({ code: "provider_diversity_order", role, position });
  }
  return { issues, candidates };
}

export function validateModelHierarchy(hierarchy) {
  const catalog = parseCatalog(hierarchy);
  if (!catalog) return { ok: false, issues: [{ code: "invalid_model_hierarchy" }], model_calls: 0 };
  const presentRoles = Object.keys(hierarchy.roles);
  const issues = [];
  for (const role of presentRoles) {
    if (!FLOORS.has(role)) {
      issues.push({ code: "unknown_model_role", role });
      continue;
    }
    issues.push(...inspectChain(role, hierarchy.roles[role], catalog, hierarchy.policy).issues);
  }
  return { ok: issues.length === 0, checked_roles: presentRoles.length, issue_count: issues.length, issues, model_calls: 0 };
}

function isIndependent(assignments) {
  if (!isObj(assignments)) return false;
  const actors = REVIEW_ROLES.map((r) => assignments[r]);
  return actors.every(isId) && new Set(actors.map((a) => a.toLowerCase())).size === actors.length;
}

function parseState(accounts, availability) {
  if (!Array.isArray(accounts) || !Array.isArray(availability)) return null;
  const allowed = new Map();
  const health = new Map();
  for (const acc of accounts) {
    if (!isObj(acc) || !isId(acc.provider)
      || (acc.providerAccountId != null && !isId(acc.providerAccountId))
      || typeof acc.authorized !== "boolean" || typeof acc.extraCost !== "boolean") return null;
    const k = accountKey(acc);
    if (allowed.has(k)) return null;
    allowed.set(k, acc.authorized && !acc.extraCost);
  }
  for (const rep of availability) {
    if (!isObj(rep) || !isId(rep.provider) || !isId(rep.model)
      || (rep.providerAccountId != null && !isId(rep.providerAccountId))
      || !STATUSES.includes(rep.status)) return null;
    const k = modelKey(rep);
    if (health.has(k)) return null;
    health.set(k, rep.status);
  }
  return { allowed, health };
}

function blocked(code) {
  return { status: "blocked", code, model_calls: 0, network_calls: 0 };
}

export function resolveModel({
  hierarchy,
  role,
  accounts,
  availability,
  reviewAssignments,
  previous,
  watcherOutcome = "script_sufficient",
} = {}) {
  if (!FLOORS.has(role)) return blocked("unknown_model_role");
  if (role === "watcher") {
    if (watcherOutcome === "script_sufficient") return { status: "script", model_calls: 0, network_calls: 0 };
    if (watcherOutcome !== "needs_model") return blocked("invalid_watcher_outcome");
  }
  if (REVIEW_ROLES.slice(1).includes(role) && !isIndependent(reviewAssignments)) {
    return blocked("review_not_independent");
  }

  const catalog = parseCatalog(hierarchy);
  const state = parseState(accounts, availability);
  if (!catalog || !state) return blocked("invalid_model_inputs");
  const spec = hierarchy.roles[role];
  if (!spec) return blocked("role_hierarchy_missing");
  const { issues, candidates } = inspectChain(role, spec, catalog, hierarchy.policy);
  const primary = candidates[0];
  if (primary?.issue === CRITICAL_CODE) return blocked(CRITICAL_CODE);
  if (issues.some((i) => i.code !== CRITICAL_CODE)) return blocked("invalid_model_hierarchy");

  const isEligible = ({ model }) => state.allowed.get(accountKey(model)) === true
    && state.health.get(modelKey(model)) === "available";
  const selected = candidates.find((c) => !c.issue && isEligible(c));
  if (!selected) {
    const floorPrevented = candidates.some((c) => c.issue === CRITICAL_CODE && isEligible(c));
    return blocked(floorPrevented ? CRITICAL_CODE : "no_eligible_backup");
  }

  const { model, position } = selected;
  const primaryHealth = state.health.get(modelKey(primary.model));
  let reason = "primary";
  if (position === 1 && previous?.status === "selected" && previous.role === role && typeof previous.position === "number" && previous.position > 1) {
    reason = "primary_normalized";
  } else if (position > 1) {
    reason = state.allowed.get(accountKey(primary.model)) !== true
      ? "primary_account_ineligible"
      : ({ quota_exhausted: "quota_exhausted", initial_error: "initial_error" }[primaryHealth] ?? "primary_unavailable");
  }

  return {
    status: "selected",
    role,
    position,
    reason,
    selection: {
      provider: model.provider,
      model: model.model,
      providerAccountId: model.providerAccountId ?? null,
      reasoningEffort: model.reasoningEffort ?? model.reasoning_effort,
    },
    model_calls: 0,
    network_calls: 0,
  };
}
