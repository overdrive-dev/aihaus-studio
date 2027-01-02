import { spawnSync } from "node:child_process";
import { lstatSync, opendirSync, readFileSync } from "node:fs";
import path from "node:path";

const CONFIG_KEYS = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|precomposeunicode|worktree|longpaths)$/,
  /^user\.(name|email)$/,
  /^extensions\.(objectformat|worktreeconfig)$/,
  /^remote\.[\w./-]+\.(url|pushurl|fetch)$/,
  /^branch\.[\p{L}\p{M}\p{N}_./#-]+\.(remote|merge|vscode-merge-base)$/u,
  /^submodule\.(active|[\w./-]+\.(active|url))$/,
];
const INVALID = "repositório inválido ou incompleto. Confira os metadados do Git";
const EXTERNAL = "destino externo ou link no caminho. Preserve a pasta e confira os vínculos";
const CONFIG = "configuração não aceita. Preserve a pasta e revise a configuração local";
const TIMEOUT = "prazo esgotado. Reduza a árvore a conferir e repita a simulação";
const LONG_PATH = "caminho longo demais. Encurte o caminho e repita a simulação";
const PERMISSION = "sem permissão. Confira o proprietário e o acesso à pasta";
const SUBMODULE = "repositório interno com submódulo. Preserve a pasta e revise o módulo separadamente";
const MODULE_REMOVAL = "A limpeza parou aqui e não conferiu o restante da worktree. Preserve o trabalho. " +
  "Confira a worktree inteira e cada módulo, mesmo após deinit. Confira os links e junções no caminho antes de entrar em cada módulo. Se encontrar algum, pare. " +
  "Confira o destino do arquivo .git e a configuração do módulo antes de executar comandos nele. " +
  "Revise os arquivos e os ignorados (git -c core.fsmonitor=false status --ignored --ignore-submodules=all na worktree e dentro de cada módulo), os commits e outros repositórios. " +
  "O git worktree remove comum recusa essa pasta. Nunca force a limpeza pelo p02. " +
  "A remoção manual com --force é uma ação destrutiva que exige autorização conforme a política (§4, Needs you) e apaga tudo o que estiver na pasta, inclusive o trabalho não publicado.";

export function brief(value) {
  const text = value.toWellFormed().replace(/[\r\n\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/(\p{RGI_Emoji})|[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gv, "$1");
  if (text.length <= 200) return text;
  const segments = new Intl.Segmenter().segment(text);
  const last = segments.containing(text.length - 100);
  return text.slice(0, segments.containing(100).index) + "…" + text.slice(last.index + last.segment.length);
}

export function inspectNestedRepositories(root, submodules = new Set(), worktreeGitDir) {
  const deadline = performance.now() + 30000;
  let current = root;
  function refuse(reason) {
    const relative = brief(path.relative(root, current).split(path.sep).join("/") || ".");
    const error = new Error("p02_nested_repository: " + relative + " (" + reason + ")");
    error.code = "p02_nested_repository";
    error.path = relative;
    throw error;
  }
  function remaining() {
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) refuse(TIMEOUT);
    return ms;
  }

  const host = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const env = {
    ...host,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1",
  };
  let autocrlf;
  function lineEndings() {
    if (autocrlf !== undefined) return autocrlf;
    const result = spawnSync("git", ["-C", root, "-c", "core.longpaths=true", "-c", "core.fsmonitor=false",
      "-c", "log.showSignature=false", "config", "--no-includes", "--get", "core.autocrlf"],
      { encoding: "utf8", env: { ...host, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" }, timeout: remaining(), windowsHide: true });
    if (result.error) throw result.error;
    if (![0, 1].includes(result.status) || result.stderr) refuse(INVALID);
    autocrlf = result.stdout.trim() || "false";
    if (!/^(true|false|input)$/i.test(autocrlf)) refuse(CONFIG);
    return autocrlf;
  }
  function run(dir, args, input, failure = INVALID) {
    const result = spawnSync("git", ["-C", dir, "-c", "core.longpaths=true", "-c", "core.hooksPath=/dev/null",
      "-c", "core.fsmonitor=false", "-c", "protocol.allow=never", ...args], {
      encoding: "utf8", windowsHide: true, input, timeout: remaining(), maxBuffer: 8 * 1024 * 1024,
      env: { ...env, GIT_CEILING_DIRECTORIES: path.dirname(dir) },
    });
    remaining();
    if (result.error) throw result.error;
    if (/dubious ownership|permission denied|access is denied/i.test(result.stderr)) refuse(PERMISSION);
    if (/filename too long|file name too long/i.test(result.stderr)) refuse(LONG_PATH);
    if (result.status !== 0 || result.stderr) refuse(failure);
    return result.stdout;
  }

  // Confira a grafia antes de consultar qualquer componente do destino.
  function internal(base, name) {
    if (!name || name.length > 4096 || /^(?:[\\/]{2}|~|%|[a-z]:(?![\\/]))|[\0\r\n]/i.test(name) ||
        (process.platform !== "win32" && /\\|^[a-z]:/i.test(name))) refuse(EXTERNAL);
    const parts = name.replace(/^(?:\.\.?(?:[\\/]|$))+/, "").split(/[\\/]/);
    if (parts.includes("..") || parts.some((part) => /[. ]$/.test(part))) refuse(EXTERNAL);
    const target = path.resolve(base, name);
    checkLinks(root, target);
    return target;
  }

  function checkLinks(cursor, target) {
    const rel = path.relative(cursor, target);
    if (path.isAbsolute(rel) || rel.split(path.sep)[0] === "..") refuse(EXTERNAL);
    let stat;
    for (const part of rel.split(path.sep)) {
      remaining();
      cursor = path.join(cursor, part);
      stat = lstatSync(cursor, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) refuse(EXTERNAL);
    }
    return stat;
  }

  function readLocal(file) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) refuse(EXTERNAL);
    if (!stat.isFile() || stat.size > 1024 * 1024) refuse(INVALID);
    const bytes = readFileSync(file);
    if (bytes.includes(0)) refuse(INVALID);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).replace(/\r?\n$/, "");
  }

  function checkConfig(dir, name, worktree) {
    const text = readLocal(path.join(dir, name));
    if (text === null) return;
    // O parser lê apenas os bytes fornecidos, fora do repositório em análise.
    const values = run(root, ["config", "--file", "-", "--no-includes", "--null", "--list"], text + "\n");
    for (const row of values.split("\0").filter(Boolean)) {
      const [key, value, extra] = row.split("\n");
      if (extra !== undefined) refuse(CONFIG);
      if (!CONFIG_KEYS.some((re) => re.test(key))) refuse(CONFIG + " — " + key.replace(/\..*\./s, ".*."));
      if (key === "core.worktree") {
        const target = internal(dir, value);
        if (worktree && path.relative(worktree, target)) refuse(CONFIG + " — " + key);
      }
    }
  }

  function* walk(start, metadata) {
    const pending = [start];
    while (pending.length) {
      remaining();
      const dir = pending.pop();
      if (!metadata) current = dir;
      const entries = opendirSync(dir);
      const names = new Set();
      try {
        for (let entry; (entry = entries.readSync());) {
          remaining();
          const name = entry.name;
          const lower = name.toLowerCase();
          if (lower === ".git" && dir === root && !metadata) continue;
          if (metadata) {
            if (entry.isSymbolicLink()) refuse(EXTERNAL);
            if (lower === ".git" || (!entry.isFile() && !entry.isDirectory())) refuse(INVALID);
            if (lower === "alternates" || lower === "http-alternates" || lower.endsWith(".promisor")) refuse(CONFIG);
          }
          if (lower === ".git" || ["head", "objects", "refs", "gitdir", "commondir"].includes(lower)) names.add(name);
          if (entry.isDirectory() && lower !== ".git") pending.push(path.join(dir, name));
        }
      } finally {
        entries.closeSync();
      }
      yield { dir, names };
    }
  }

  const isBare = (names) => ["HEAD", "objects", "refs"].every((name) => names.has(name));
  function inspect(dir, marker) {
    let gitDir = marker ? path.join(dir, marker) : dir;
    if (marker && !lstatSync(gitDir).isDirectory()) {
      const pointer = readLocal(gitDir);
      if (!pointer?.startsWith("gitdir: ")) refuse(INVALID);
      gitDir = internal(dir, pointer.slice(8));
    }
    if (lstatSync(path.join(dir, ".gitmodules"), { throwIfNoEntry: false })) refuse(SUBMODULE);
    const common = readLocal(path.join(gitDir, "commondir"));
    const shared = common === null ? gitDir : internal(gitDir, common);
    if (!lstatSync(path.join(gitDir, "HEAD")).isFile() || !lstatSync(path.join(shared, "objects")).isDirectory() ||
        !lstatSync(path.join(shared, "refs")).isDirectory()) refuse(INVALID);
    for (const base of new Set([shared, gitDir])) {
      const modules = path.join(base, "modules");
      const stat = lstatSync(modules, { throwIfNoEntry: false });
      if (stat) {
        if (!stat.isDirectory()) refuse(SUBMODULE);
        const entries = opendirSync(modules);
        try { if (entries.readSync()) refuse(SUBMODULE); } finally { entries.closeSync(); }
      }
      checkConfig(base, "config", marker && dir);
      checkConfig(base, "config.worktree", marker && dir);
      for (const { dir: sub, names } of walk(base, true)) {
        for (const name of names) {
          if (/^(gitdir|commondir)$/i.test(name)) internal(sub, readLocal(path.join(sub, name)));
        }
      }
    }
    // A descoberta normal verifica o proprietário. Nunca aceite a descoberta de um pai.
    const git = (...args) => run(dir, args);
    if (path.relative(gitDir, git("rev-parse", "--absolute-git-dir").trim())) refuse(INVALID);
    // O status pode abrir o filho. Confira primeiro apenas o índice e a árvore de HEAD.
    const index = git("ls-files", "-v", "--stage", "-z").split("\0");
    if (index.some((entry) => /^. 160000 |\t\.gitmodules$/i.test(entry))) refuse(SUBMODULE);
    const head = git("rev-parse", "--revs-only", "HEAD").trim();
    if (head && git("ls-tree", "-rz", head).split("\0").some((entry) => /^160000 |\t\.gitmodules$/i.test(entry))) refuse(SUBMODULE);
    // Resolva também tags anotadas fora de refs/tags, sem abrir um processo por referência.
    const missing = "tag ou referência com objeto ausente. Recupere o objeto antes da limpeza";
    const objects = git("for-each-ref", "--format=%(objectname)^{} %(refname)");
    const refs = objects && run(dir, ["cat-file", "--batch-check=%(objecttype) %(rest)"], objects, missing);
    for (const ref of refs.split("\n")) {
      if (!ref) continue;
      const [type, name] = ref.split(" ");
      if (name === "refs/stash") refuse("stash local. Preserve as alterações");
      if (name === "missing") refuse(missing);
      if (type !== "commit" && !/^refs\/(tags|remotes)\//.test(name)) {
        refuse("referência própria sem commit. Preserve o objeto antes da limpeza");
      }
    }
    if (marker) {
      if (git("-c", "core.autocrlf=" + lineEndings(), "status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none")) {
        refuse("alterações locais ou arquivos não rastreados. Salve o trabalho");
      }
      for (const entry of index) {
        remaining();
        if (!/^[a-zS] /.test(entry)) continue;
        const item = internal(dir, entry.slice(entry.indexOf("\t") + 1));
        if (lstatSync(item, { throwIfNoEntry: false })) {
          refuse("alterações locais não verificáveis. Confira as marcas do índice");
        }
      }
    }
    if (git("rev-list", "-1", "--exclude=refs/tags/*", "--all", "--reflog", "--not", "--remotes", "--")) {
      refuse("commit sem referência remota. Publique o trabalho e confira as referências");
    }
  }

  try {
    // A varredura por diretórios pode omitir uma junção ou entrar nela.
    for (const dir of submodules) {
      current = dir;
      const stat = checkLinks(root, dir);
      if (!stat) continue;
      if (!stat.isDirectory()) refuse("conteúdo no lugar do submódulo. Preserve o arquivo");
      if (lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })) refuse("submódulo iniciado. " + MODULE_REMOVAL);
      const entries = opendirSync(dir);
      try {
        if (entries.readSync()) refuse("conteúdo em submódulo não iniciado. Preserve os arquivos e esvazie a pasta");
      } finally { entries.closeSync(); }
    }
    // Mesmo após deinit, o Git recusa a remoção se a pasta modules ainda existir.
    if (worktreeGitDir && lstatSync(path.join(worktreeGitDir, "modules"), { throwIfNoEntry: false })) {
      current = root;
      refuse("metadados de submódulos. " + MODULE_REMOVAL);
    }
    for (const { dir, names } of walk(root, false)) {
      if (dir === root) continue;
      for (const name of names) {
        if (name.toLowerCase() === ".git") inspect(dir, name);
      }
      if (isBare(names)) {
        // O status da worktree confere alterações na amostra, inclusive exclusões.
        const rel = path.relative(root, dir).split(path.sep).join("/");
        const files = run(root, ["--literal-pathspecs", "ls-files", "-t", "--stage", "--others", "-z", "--", rel]).split("\0");
        if (files.some((file) => /^. 160000 /.test(file))) refuse(SUBMODULE);
        if (!files.some((file) => file.startsWith("H ") && file.slice(file.indexOf("\t") + 1) === rel + "/HEAD") ||
            files.some((file) => file.startsWith("? "))) inspect(dir);
      }
    }
    remaining();
  } catch (error) {
    if (error.code === "p02_nested_repository") throw error;
    if (error.code === "ENAMETOOLONG") refuse(LONG_PATH);
    if (error.code === "ETIMEDOUT") refuse(TIMEOUT);
    if (["EACCES", "EPERM"].includes(error.code)) refuse(PERMISSION);
    refuse(INVALID);
  }
}
