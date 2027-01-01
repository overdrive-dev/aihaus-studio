import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { conflictingOutputs, validOutputPath } from "./icm-core.mjs";

function invalid(file) {
  throw new Error("invalid_output_path: " + file);
}

function outputRoot(dir) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) {
    if (path.dirname(dir) === dir) invalid(dir);
    return path.join(outputRoot(path.dirname(dir)), path.basename(dir));
  }
  let root;
  try { root = realpathSync.native(dir); } catch { invalid(dir); }
  if (!lstatSync(root).isDirectory()) invalid(dir);
  return root;
}

// Confira também o arquivo final e links sem destino antes de criar qualquer pasta.
function packagePath(root, file) {
  if (!validOutputPath(file)) invalid(file);
  let target = root;
  const parts = file.split("/");
  for (const [i, part] of parts.entries()) {
    target = path.join(target, part);
    let stat = lstatSync(target, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      const link = parts.slice(0, i + 1).join("/");
      try { target = realpathSync.native(target); } catch { invalid("link " + link); }
      const rel = path.relative(root, target).split(path.sep).join("/");
      if (rel && (!validOutputPath(rel) || path.isAbsolute(rel))) invalid("link " + link);
      stat = lstatSync(target);
    }
    if (i === parts.length - 1) {
      if (stat && (!stat.isFile() || stat.nlink !== 1)) invalid(file);
    } else if (stat && !stat.isDirectory()) invalid(file);
  }
  return target;
}

export function writeCompiled(outDir, files, check = false, projectRoot = null, { warn = false } = {}) {
  const root = outputRoot(path.resolve(outDir));
  if (projectRoot && path.relative(path.join(outputRoot(projectRoot), "dist", "compiled-icm"), root)) {
    invalid("link dist/compiled-icm");
  }
  const names = Object.keys(files);
  const targets = names.map((file) => packagePath(root, file));
  const conflicts = conflictingOutputs(targets.map((target) => path.relative(root, target).split(path.sep).join("/")));
  for (const i of conflicts) invalid(names[i]);
  if (!check) {
    if (warn) {
      const normalize = (text) => text.replace(/\r\n?/g, "\n");
      const changed = names.filter((name, i) => {
        const stat = lstatSync(targets[i], { throwIfNoEntry: false });
        if (!stat) return false;
        if (stat.size > 2 * Buffer.byteLength(files[name])) return true;
        return normalize(readFileSync(targets[i], "utf8")) !== normalize(files[name]);
      });
      if (changed.length) process.stderr.write(JSON.stringify({
        warning: "Arquivos com conteúdo diferente serão sobrescritos.", files: changed,
      }) + "\n");
    }
    for (const [i, target] of targets.entries()) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, files[names[i]], "utf8");
    }
  }
  return names;
}
