const LAYERS = ["C1", "C2", "C3", "C4"];
const CLOSING = "worker_done: Lições novas";

// Validate the pointer syntax only. The worker may resolve it on another host.
function hasPointer(text) {
  const tokens = text.replaceAll("\\", "/").split(/[\s`"'(),;|]+/);
  return tokens.some((raw) => {
    const token = raw.replace(/^\*\*|\*\*$/g, "").replace(/[.:]$/, "");
    if (!token || token.includes("://") || /[<>*?{}[\]$]/.test(token)) return false;
    // Bare pairs of words can be prose. Require an explicit path or a document name.
    return /^(?:[a-z]:|~|\.{0,2})\/[\p{L}\d_.-]/u.test(token)
      || /[\p{L}\d_-]\/$/u.test(token)
      || (token.includes("/") && /[\p{L}\d_-]\.\p{L}[\p{L}\d]*$/u.test(token))
      || /^[\p{L}\d_.-]+\.(?:md|json|ya?ml|toml|txt)$/u.test(token);
  });
}

function requiresLessons(block) {
  if (!/\bworker_done\b/.test(block)) return false;
  return block.split(/[.!?\n]/).some((line) => {
    const index = line.search(/\blicoes\s+novas\b/);
    if (index < 0 || /\b(?:opcional|facultativ[ao]|dispensavel|nao e obrigatoria)\b/.test(line)) return false;
    return !/\b(?:sem|omita|nao (?:inclua|exija|precisa|envie|e necessario incluir))\b/.test(line.slice(0, index));
  });
}

export function checkSpec(text) {
  const normalized = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("\r", "");
  const present = new Set();
  for (const line of normalized.split("\n")) {
    const parts = line.split(/(?<![\w.\\/-])(?:c|camada\s+)([1-4])(?![\w.\\/-])/);
    for (let i = 1; i < parts.length; i += 2) {
      if (hasPointer(parts[i + 1])) present.add(`C${parts[i]}`);
    }
  }

  const blocks = normalized.replace(/^(#+ .*\bworker_done\b.*)\n\n+/gm, "$1\n")
    .split(/\n(?=#+\s)|\n[ \t]*\n/);
  if (blocks.some(requiresLessons)) present.add(CLOSING);
  const required = [...LAYERS, CLOSING];
  const found = required.filter((key) => present.has(key));
  const missing = required.filter((key) => !present.has(key));
  return { ok: missing.length === 0, found, missing, model_calls: 0 };
}
