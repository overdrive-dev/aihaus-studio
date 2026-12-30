const LAYERS = ["C1", "C2", "C3", "C4"];
const CLOSING = "worker_done: Lições novas";

// Validate the pointer syntax only. The worker may resolve it on another host.
function hasPointer(text) {
  const tokens = text.replaceAll("\\", "/").split(/[\s`"'()[\]{},;|]+/);
  return tokens.some((raw) => {
    const token = raw.replace(/^\*\*|\*\*$/g, "");
    if (!token || token.includes("://") || /[<>*?]/.test(token)) return false;
    return /[\p{L}\d_-]\.\p{L}[\p{L}\d]*[.:]?$/u.test(token)
      || /[\p{L}\d_-]\/$/u.test(token)
      || /^(?:[a-z]:|~|\.{0,2})\/[\p{L}\d_.-]/iu.test(token)
      || /^[\p{L}\d_.-]{2,}\/[\p{L}\d_.-]+/u.test(token);
  });
}

function requiresLessons(block) {
  if (!/\bworker_done\b/.test(block)) return false;
  return block.split(/[.!?\n]/).some((line) =>
    /\blicoes\s+novas\b/.test(line)
    && !/\b(?:opcional|facultativ[ao]|dispensavel)\b|\bnao (?:inclua|exija|precisa|e obrigatoria)\b/.test(line));
}

export function checkSpec(text) {
  const normalized = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("\r", "");
  const present = new Set();
  for (const line of normalized.split("\n")) {
    const parts = line.split(/\b(?:c|camada\s+)([1-4])\b/);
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
