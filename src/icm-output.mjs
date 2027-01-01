import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { validOutputPath } from "./icm-core.mjs";

// Confira também o arquivo final e links sem destino antes de criar qualquer pasta.
export function packagePath(root, file, files = {}) {
  const invalid = () => { throw new Error("invalid_output_path: " + file); };
  if (!validOutputPath(file)) invalid();
  let target = path.resolve(root);
  const base = lstatSync(target, { throwIfNoEntry: false });
  if (base && !base.isDirectory()) invalid();
  const parts = file.split("/");
  for (const [i, part] of parts.entries()) {
    target = path.join(target, part);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (i === parts.length - 1) {
      if (stat && (!stat.isFile() || stat.nlink !== 1)) invalid();
    } else if ((stat && !stat.isDirectory()) || Object.hasOwn(files, parts.slice(0, i + 1).join("/"))) {
      invalid();
    }
  }
  return target;
}

export function writeCompiled(outDir, files, check = false) {
  const names = Object.keys(files);
  const targets = names.map((file) => packagePath(outDir, file, files));
  if (!check) {
    for (const [i, target] of targets.entries()) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, files[names[i]], "utf8");
    }
  }
  return names;
}
