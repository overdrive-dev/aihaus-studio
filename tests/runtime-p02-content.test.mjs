import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { checkWorktreeCapacity } from "../src/runtime/watchdog.mjs";
import { inspectNestedRepositories } from "../src/runtime/nested-repositories.mjs";
import { STUDIO_ROOT, initGitRepo, p02Fixture, runCli, tempDir } from "./runtime-fixtures.mjs";

test("p02: teto cheio, ignorados protegidos, regeneráveis com link e vaga liberada", (t) => {
  const { repo, root, git, wt, receiptOut, clean } = p02Fixture(t);
  for (let i = 1; i <= 3; i++) git("worktree", "add", "--detach", path.join(root, `wt-${i}`), "HEAD");
  const check = () => checkWorktreeCapacity({ repo, worktreePath: root, config: { max_worktrees: 4 }, statfs: () => ({ bavail: 11n, bsize: 1024n ** 3n }) });
  assert.equal(check().reason, "worktree_limit");
  const external = path.join(root, "externo");
  mkdirSync(external);
  writeFileSync(path.join(external, "arquivo"), "preservar");
  for (const name of ["node_modules", "dist", ".cache"]) {
    mkdirSync(path.join(wt, name));
    writeFileSync(path.join(wt, name, "gerado"), "teste");
  }
  symlinkSync(external, path.join(wt, "node_modules", "link"), process.platform === "win32" ? "junction" : "dir");
  for (const name of [".env", "local.db"]) writeFileSync(path.join(wt, name), "local");
  assert.throws(() => clean(), /\.cache\/.*\.env.*local\.db/);
  for (const name of [".env", "local.db"]) rmSync(path.join(wt, name));
  assert.throws(() => clean(), /\.cache/);
  assert.throws(() => clean({ config: { p02_regenerable_dirs: ["../"] } }), /p02_regenerable_dirs/);
  assert.throws(() => clean({ config: { p02_regenerable_dirs: [] } }), /node_modules/);
  const config = { p02_regenerable_dirs: ["node_modules", "dist", ".cache"] };
  const file = path.join(root, "config.json");
  writeFileSync(file, JSON.stringify(config));
  const dry = runCli(0, "p02", "--repo", repo, "--worktree", wt, "--run-id", "r", "--config", file, "--dry-run");
  assert.deepEqual(dry.regenerable_dirs, [".cache/", "dist/", "node_modules/"]);
  rmSync(path.join(wt, ".cache"), { recursive: true });
  assert.equal(clean().worktree_removed, true);
  assert.deepEqual(JSON.parse(readFileSync(receiptOut)).regenerable_dirs, ["dist/", "node_modules/"]);
  assert.equal(readFileSync(path.join(external, "arquivo"), "utf8"), "preservar");
  assert.equal(check().status, "clean");
  assert.equal(check().worktree_count, 3);
});

function guardedRepo(t) {
  const fixture = p02Fixture(t);
  const { wt, root, clean, receiptOut, git } = fixture;
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  initGitRepo(dir)("update-ref", "refs/remotes/origin/main", "HEAD");
  const metadata = git("-C", dir, "rev-parse", "--absolute-git-dir");
  const mark = path.join(root, "marca");
  writeFileSync(path.join(dir, "prova.cjs"), "require('node:fs').writeFileSync(" + JSON.stringify(mark) + ", 'executado')");
  writeFileSync(path.join(dir, ".gitattributes"), "README.md filter=prova\n");
  writeFileSync(path.join(dir, "README.md"), "# Test\n");
  const filter = '[filter "prova"]\n clean = node prova.cjs\n';
  const refuse = (reason) => {
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), (err) => {
        assert.equal(existsSync(mark), false);
        assert.equal(err.code, "p02_nested_repository");
        assert.equal(err.path, "dist");
        assert.ok(!err.message.includes(root));
        assert.match(err.message, reason);
        return true;
      });
      assert.equal(existsSync(receiptOut), false);
    }
  };
  return { ...fixture, dir, metadata, filter, refuse };
}

test("p02: mensagem de configuração omite subseção e valor", (t) => {
  const { metadata, clean } = guardedRepo(t);
  const file = path.join(metadata, "config");
  const original = readFileSync(file, "utf8");
  for (const [section, key] of [["url", "insteadOf"], ["http", "extraHeader"], ["credential", "helper"], ["includeIf", "path"]]) {
    const subsection = section === "includeIf" ? "gitdir:~/reservado/" : "https://teste:reservado@example.invalid";
    writeFileSync(file, original + `[${section} "${subsection}"]\n ${key} = omitido\n`);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => {
      assert.equal(err.code, "p02_nested_repository");
      assert.ok(err.message.endsWith(` — ${section}.*.${key})`.toLowerCase()));
      assert.doesNotMatch(err.message, /reservado|omitido|example|gitdir/i);
      return true;
    });
  }
});

test("p02: gitlink com .git próprio impede qualquer status", (t) => {
  const { wt, dir, refuse, git } = guardedRepo(t);
  const sha = git("-C", dir, "rev-parse", "HEAD");
  git("-C", wt, "update-index", "--add", "--cacheinfo", "160000," + sha + ",dist");
  forbidStatus(t);
  refuse(/submódulo iniciado/);
});

function forbidStatus(t) {
  const original = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    assert.ok(!args.includes("status"), "status antes de conferir o caminho do módulo");
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
}

for (const link of ["grupo/modulo", "grupo"]) {
  test("p02: recusa link ou junção em " + link + " antes do status do submódulo", (t) => {
    const { root, wt, git, clean, receiptOut } = p02Fixture(t);
    git("-C", wt, "update-index", "--add", "--cacheinfo", "160000," + git("rev-parse", "HEAD") + ",grupo/modulo");
    const source = path.join(wt, link);
    const target = path.join(root, "externo");
    mkdirSync(path.dirname(source), { recursive: true });
    mkdirSync(target);
    symlinkSync(target, source, process.platform === "win32" ? "junction" : "dir");
    forbidStatus(t);
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), /p02_nested_repository: grupo\/modulo .*link/);
    }
    assert.equal(existsSync(receiptOut), false);
    assert.ok(existsSync(target));
  });
}

for (const flag of ["skip-worktree", "assume-unchanged"]) {
  test("p02: protege alteração com " + flag + " no índice interno", (t) => {
    const { wt, clean, receiptOut } = p02Fixture(t);
    const dir = path.join(wt, "dist");
    mkdirSync(dir);
    const git = initGitRepo(dir);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("update-index", "--" + flag, "README.md");
    const file = path.join(dir, "README.md");
    writeFileSync(file, "edição");
    assert.equal(git("status", "--porcelain"), "");
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), /p02_nested_repository: dist .*marcas do índice/);
    }
    assert.equal(readFileSync(file, "utf8"), "edição");
    assert.equal(existsSync(receiptOut), false);
  });
}

for (const [name, config] of [
  ["filter.clean", '[filter "prova"]\n clean = node prova.cjs'],
  ["filter.process", '[filter "prova"]\n process = node prova.cjs'],
  ["include.path", "[include]\n path = extra"],
  ["includeIf", '[includeIf "gitdir:**"]\n path = extra'],
  ["core.sshCommand", "[core]\n sshCommand = node prova.cjs"],
  ["core.fsmonitor", "[core]\n fsmonitor = node prova.cjs"],
  ["config.worktree", "[extensions]\n worktreeConfig = true"],
  ["clone parcial", '[remote "origin"]\n promisor = true'],
  ["alternates", ""],
]) {
  test("p02: programa local permanece inativo com " + name, (t) => {
    const { metadata, filter, refuse } = guardedRepo(t);
    writeFileSync(path.join(metadata, "extra"), filter);
    if (name === "config.worktree") writeFileSync(path.join(metadata, "config.worktree"), filter);
    if (name === "alternates") writeFileSync(path.join(metadata, "objects", "info", "alternates"), "outro\n");
    appendFileSync(path.join(metadata, "config"), config + "\n");
    refuse(/configuração não aceita/);
  });
}

for (const kind of ["gitdir", "commondir", "UNC", "junção .git", "junção intermediária", "core.worktree"]) {
  test("p02: destino externo recusado antes de consultar " + kind, (t) => {
    const { root, dir, metadata, filter, refuse, repo } = guardedRepo(t);
    const target = path.join(repo, ".git");
    appendFileSync(path.join(target, "config"), filter);
    const link = (from, to) => symlinkSync(to, from, process.platform === "win32" ? "junction" : "dir");
    if (kind === "commondir") writeFileSync(path.join(metadata, "commondir"), target + "\n");
    else if (kind === "core.worktree") appendFileSync(path.join(metadata, "config"), "[core]\n worktree = ../../..\n");
    else {
      rmSync(metadata, { recursive: true, force: true });
      if (kind === "junção .git") link(metadata, target);
      else {
        const alias = path.join(dir, "link");
        if (kind === "junção intermediária") link(alias, root);
        const dest = kind === "UNC" ? "//host.invalid/share" : kind === "gitdir" ? target : "link/repo/.git";
        writeFileSync(metadata, "gitdir: " + dest + "\n");
      }
    }
    refuse(/destino externo/);
  });
}

test("p02: protege commit exclusivo de referência própria sem reflog", (t) => {
  const { wt, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  const git = initGitRepo(dir);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const sha = git("commit-tree", "HEAD^{tree}", "-m", "local");
  const ref = "refs/wip/" + "a".repeat(135) + "/" + "b".repeat(135) + "/t";
  git("-c", "core.longpaths=true", "update-ref", ref, sha);
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /dist.*commit/);
  git("update-ref", "refs/remotes/origin/publicado", sha);
  assert.equal(clean().worktree_removed, true);
});

test("p02: referências próprias com blob e árvore bloqueiam a limpeza", (t) => {
  const { wt, clean, receiptOut } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  const git = initGitRepo(dir);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const object of ["HEAD:README.md", "HEAD^{tree}"]) {
    git("update-ref", "refs/wip/material", git("rev-parse", object));
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /dist.*referência própria.*commit/);
    assert.equal(existsSync(receiptOut), false);
  }
});

test("p02: bare sem HEAD versionado dentro de clone ignorado protege commit local", (t) => {
  const { repo, wt, git, clean } = p02Fixture(t);
  const clone = path.join(wt, "dist");
  git("clone", "--no-hardlinks", repo, clone);
  git("clone", "--bare", "--no-hardlinks", repo, path.join(clone, "dist", "amostra"));
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /dist\/dist\/amostra.*commit/);
});

test("p02: amostra bare usa caminho literal e recusa gitlink mesmo vazio", (t) => {
  const { wt, repo, git, clean, record } = p02Fixture(t);
  const dir = "amostra[1]";
  git("clone", "--bare", "--no-hardlinks", repo, path.join(wt, dir));
  git("-C", wt, "--literal-pathspecs", "add", dir);
  function commit() {
    git("-C", wt, "commit", "-m", "amostra");
    record.head_sha = git("-C", wt, "rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/amostra", record.head_sha);
  }
  commit();
  const other = path.join(wt, "amostra1");
  writeFileSync(other, "fora da amostra");
  assert.doesNotThrow(() => inspectNestedRepositories(wt));
  rmSync(other);
  assert.equal(clean({ dryRun: true }).ok, true);
  git("-C", wt, "update-index", "--add", "--cacheinfo", "160000," + record.head_sha + "," + dir + "/filho");
  mkdirSync(path.join(wt, dir, "filho"));
  commit();
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /amostra\[1\].*submódulo/);
});

test("p02: aceita bare inteiramente versionado e protege conteúdo adicional ou alterado", (t) => {
  const { wt, git, repo, clean, record } = p02Fixture(t);
  const dir = path.join(wt, "amostra");
  git("clone", "--bare", "--no-hardlinks", repo, dir);
  git("-C", wt, "add", "amostra");
  git("-C", wt, "commit", "-m", "amostra");
  record.head_sha = git("-C", wt, "rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/amostra", record.head_sha);
  assert.equal(clean({ dryRun: true }).ok, true);
  const extra = path.join(dir, ".env");
  writeFileSync(extra, "novo");
  assert.throws(() => clean(), /amostra.*commit/);
  rmSync(extra);
  appendFileSync(path.join(dir, "config"), "# edição\n");
  assert.throws(() => clean(), /amostra.*config/);
  git("-C", wt, "restore", "amostra/config");
  assert.equal(clean().worktree_removed, true);
});

test("p02: referência própria com tag anotada exige commit publicado", (t) => {
  const { wt, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  const git = initGitRepo(dir);
  const sha = git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "versão");
  git("tag", "-a", "-m", "versão", "versao", sha);
  git("update-ref", "refs/wip/versao", "refs/tags/versao");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.throws(() => clean({ dryRun: true }), /commit sem referência remota/);
  git("update-ref", "refs/remotes/origin/main", sha);
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(clean().worktree_removed, true);
});

for (const kind of ["anotada", "leve"]) {
  test("p02: tag " + kind + " com objeto ausente tem diagnóstico próprio", (t) => {
    const { wt, clean, receiptOut } = p02Fixture(t);
    const dir = path.join(wt, "dist");
    mkdirSync(dir);
    const git = initGitRepo(dir);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const sha = git("commit-tree", "HEAD^{tree}", "-m", "versão");
    if (kind === "anotada") git("tag", "-a", "-m", "versão", "versao", sha);
    else git("tag", "versao", sha);
    rmSync(path.join(dir, ".git", "objects", sha.slice(0, 2), sha.slice(2)));
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /tag.*objeto ausente/);
    assert.equal(existsSync(receiptOut), false);
  });
}

test("p02: tags isoladas não impedem a limpeza de um clone publicado", (t) => {
  const { wt, repo, git, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  git("clone", "--no-hardlinks", repo, dir);
  const tagOnly = git("commit-tree", "HEAD^{tree}", "-m", "versão");
  git("-C", dir, "fetch", repo, tagOnly + ":refs/tags/versao");
  assert.equal(clean().worktree_removed, true);
});

test("p02: encontra repositório bare, metadados de módulo e .git em diretório rastreado", (t) => {
  const { wt, git, repo, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  git("clone", "--bare", "--no-hardlinks", repo, dir);
  assert.throws(() => clean(), /dist.*commit/);
  git("-C", dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  assert.equal(clean({ dryRun: true }).ok, true);
  rmSync(dir, { recursive: true, force: true });
  git("clone", "--no-hardlinks", repo, dir);
  const module = path.join(dir, ".git", "modules", "pacote");
  git("clone", "--bare", "--no-hardlinks", repo, module);
  assert.throws(() => clean(), /dist.*submódulo/);
  git("-C", module, "update-ref", "refs/remotes/origin/main", "HEAD");
  assert.throws(() => clean({ dryRun: true }), /dist.*submódulo/);
  rmSync(module, { recursive: true, force: true });
  assert.equal(clean({ dryRun: true }).ok, true);
  mkdirSync(path.join(wt, "extra", ".git"));
  assert.throws(() => clean(), /extra.*inválido/);
  git("-C", path.join(wt, "extra"), "init");
  git("-C", path.join(wt, "extra"), "add", "sparse");
  assert.throws(() => clean(), /extra.*alterações/);
});

test("p02: interrompe a busca na primeira falha do Git e mantém a conferência de dono", (t) => {
  const { wt, repo, git, clean } = p02Fixture(t);
  const dirs = ["dist", "node_modules"].map((name) => path.join(wt, name));
  for (const dir of dirs) git("clone", "--no-hardlinks", repo, dir);
  const original = childProcess.spawnSync;
  const calls = [];
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (!dirs.includes(args[1])) return original(cmd, args, opts);
    calls.push({ args, env: opts.env });
    return { status: calls.length === 3 ? 0 : 1, stderr: calls.length === 2 ? "dubious ownership" : "erro",
      stdout: path.join(args[1], ".git") };
  });
  syncBuiltinESMExports();
  assert.throws(() => clean({ dryRun: true }), /repositório inválido/);
  assert.equal(calls.length, 1);
  assert.throws(() => clean(), /sem permissão/);
  assert.equal(calls.length, 2);
  assert.throws(() => clean(), /repositório inválido/);
  assert.equal(calls.length, 3);
  for (const { args, env } of calls) {
    assert.ok(args.includes("rev-parse") && !args.some((a) => a.startsWith("--git-dir")));
    assert.ok(args.includes("core.hooksPath=/dev/null") && args.includes("protocol.allow=never"));
    assert.equal(env.GIT_NO_LAZY_FETCH, "1");
    assert.equal(env.GIT_TERMINAL_PROMPT, "0");
    assert.equal(env.GIT_ALLOW_PROTOCOL, "");
  }
});

test("p02: protege ignorados e não rastreados em caminhos longos", (t) => {
  const { wt, clean, receiptOut } = p02Fixture(t);
  for (const [length, name] of [[227, ".env"], [257, ".env"], [277, ".env"], [307, ".env"], [307, "local"]]) {
    const rel = "a".repeat(140) + "/" + "b".repeat(length - 142 - name.length) + "/" + name;
    assert.equal(rel.length, length);
    const file = path.join(wt, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "preservar");
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), (err) => err.message.endsWith(rel.slice(0, 100) + "…" + rel.slice(-99)), rel);
      assert.equal(readFileSync(file, "utf8"), "preservar");
      assert.equal(existsSync(receiptOut), false);
    }
    rmSync(file);
  }
});

for (const type of ["pasta", "configuração"]) {
  test("p02: índice defasado não aciona post-index-change por " + type, (t) => {
    const { root, wt, git, clean } = p02Fixture(t);
    const mark = path.join(root, "marca");
    const hook = path.join(root, "post-index-change").replaceAll("\\", "/");
    writeFileSync(hook, "#!/bin/sh\necho prova > \"$(dirname \"$0\")/marca\"\n", { mode: 0o755 });
    if (type === "pasta") git("config", "core.hooksPath", root.replaceAll("\\", "/"));
    else {
      git("config", "hook.prova.event", "post-index-change");
      git("config", "hook.prova.command", '"' + hook + '"');
      if (spawnSync("git", ["-C", wt, "hook", "list", "post-index-change"]).status !== 0) {
        return t.skip("Git sem suporte a hooks por configuração");
      }
    }
    const file = path.join(wt, "README.md");
    utimesSync(file, 100, 100);
    git("-C", wt, "status", "--porcelain");
    assert.ok(existsSync(mark));
    rmSync(mark);
    utimesSync(file, 200, 200);
    const index = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "index");
    const before = readFileSync(index);
    assert.equal(clean({ dryRun: true }).ok, true);
    assert.deepEqual(readFileSync(index), before);
    assert.equal(existsSync(mark), false);
    assert.equal(clean().worktree_removed, true);
    assert.equal(existsSync(mark), false);
  });
}

for (const type of ["filtro local", "Git LFS"]) {
  test("p02: simulação preserva a árvore e o índice com " + type, (t) => {
    const { root, wt, git, clean, record } = p02Fixture(t);
    const file = path.join(wt, "dados.bin");
    const hooks = path.join(root, "hooks").replaceAll("\\", "/");
    if (type === "Git LFS") {
      if (spawnSync("git", ["-C", wt, "lfs", "version"]).status !== 0) return t.skip("Git LFS indisponível");
      git("lfs", "install", "--local", "--skip-repo");
      writeFileSync(path.join(wt, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    } else {
      const script = path.join(root, "filtro.cjs").replaceAll("\\", "/");
      writeFileSync(script, [
        "const fs = require('node:fs');",
        "const dir = require('node:child_process').execFileSync('git', ['config', 'core.hooksPath'], {encoding:'utf8'}).trim();",
        "const dest = dir === '/dev/null' ? 'dev/null' : dir;",
        "fs.mkdirSync(dest, {recursive:true});",
        "fs.writeFileSync(dest + '/marca', 'prova');",
        "process.stdout.write(fs.readFileSync(0));",
      ].join("\n"));
      git("config", "core.hooksPath", hooks);
      git("config", "filter.local.clean", 'node "' + script + '"');
      writeFileSync(path.join(wt, ".gitattributes"), "*.bin filter=local -text\n");
    }
    writeFileSync(file, "dados");
    git("-C", wt, "add", ".gitattributes", "dados.bin");
    git("-C", wt, "commit", "-m", "dados");
    record.head_sha = git("-C", wt, "rev-parse", "HEAD");
    git("branch", "dados", record.head_sha);
    if (type === "filtro local") rmSync(path.join(hooks, "marca"));
    else assert.match(git("-C", wt, "show", "HEAD:dados.bin"), /oid sha256:/);
    utimesSync(file, 100, 100);
    const index = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "index");
    const snapshot = () => [readFileSync(index), ...readdirSync(wt, { recursive: true, withFileTypes: true })
      .map((entry) => [entry.name, entry.isFile() && readFileSync(path.join(entry.parentPath, entry.name))])];
    const before = snapshot();
    assert.equal(clean({ dryRun: true }).ok, true);
    assert.deepEqual(snapshot(), before);
    if (type === "filtro local") assert.ok(existsSync(path.join(hooks, "marca")));
    assert.equal(clean().worktree_removed, true);
  });
}

test("p02: simulação e execução preservam o aviso do status ao reler o índice", (t) => {
  const { git, wt, clean, receiptOut } = p02Fixture(t);
  git("config", "filter.aviso.clean", "echo aviso-do-filtro >&2; cat");
  writeFileSync(path.join(git("-C", wt, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "attributes"), "README.md filter=aviso\n");
  utimesSync(path.join(wt, "README.md"), 100, 100);
  const index = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "index");
  const before = readFileSync(index);
  for (const dryRun of [true, false]) {
    assert.throws(() => clean({ dryRun }), /conferência incompleta.*aviso-do-filtro/);
    assert.deepEqual(readFileSync(index), before);
    assert.equal(existsSync(receiptOut), false);
  }
});

test("p02: aviso do status com saída zero impede a remoção", (t) => {
  const { clean, receiptOut, wt } = p02Fixture(t);
  const original = childProcess.spawnSync;
  let warning = "av\0i\x1bso:\t" + "x".repeat(250) + "\r\nsegunda linha";
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (args.includes("status")) return { status: 0, stdout: "", stderr: warning };
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => {
    assert.match(err.message, /conferência incompleta.*aviso:x+…x+$/);
    assert.doesNotMatch(err.message, /\p{Cc}/u);
    return true;
  });
  warning = "av\u202ei\u2028s\u2029o\nsegunda linha";
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /conferência incompleta.*avi s o$/);
  assert.equal(existsSync(receiptOut), false);
  assert.ok(existsSync(wt));
});

for (const name of ["extra", "extra/in\u202eterna"]) {
  test("p02: recusa junção ou link em pasta rastreada com conteúdo idêntico em " + name.replace("\u202e", ""), (t) => {
    const { root, wt, git, clean, record, receiptOut } = p02Fixture(t);
    const source = path.join(wt, name);
    if (name !== "extra") {
      mkdirSync(source);
      git("-C", wt, "mv", "extra/sparse", name + "/sparse");
      git("-C", wt, "commit", "-m", "pasta interna");
      record.head_sha = git("-C", wt, "rev-parse", "HEAD");
      git("branch", "interna", record.head_sha);
    }
    const target = path.join(root, "externo");
    cpSync(source, target, { recursive: true });
    rmSync(source, { recursive: true });
    symlinkSync(target, source, process.platform === "win32" ? "junction" : "dir");
    forbidStatus(t);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), name === "extra" ? /extra.*link/ : /extra\/interna é link/);
    assert.equal(readFileSync(path.join(target, "sparse"), "utf8"), "original");
    assert.equal(existsSync(receiptOut), false);
  });
}

test("p02: nome do repositório interno é filtrado na mensagem", (t) => {
  const { repo, wt, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist", "pa\u202ecote");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, ".git"), "inválido");
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /p02_nested_repository: dist\/pacote /);
  assert.equal(runCli(2, "p02", "--repo", repo, "--worktree", wt, "--run-id", "r").path, "dist/pacote");
});

test("p02: recusa caminhos indiretos no registro e confere commondir antes do estado", (t) => {
  const { wt, repo, root, git, clean, receiptOut } = p02Fixture(t);
  const dir = git("-C", wt, "rev-parse", "--absolute-git-dir");
  const file = path.join(root, "estado.json");
  writeFileSync(file, "{}");
  for (const [name, value] of [
    ["gitdir", path.join(wt, "extra") + "/../.git"],
    ["commondir", path.join(repo, ".git", "objects") + "/.."],
    ["commondir", root],
  ]) {
    const target = path.join(dir, name);
    const original = readFileSync(target);
    writeFileSync(target, value + "\n");
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun, snapshotFile: file }), /diretório Git.*registro/);
    }
    writeFileSync(target, original);
  }
  assert.equal(existsSync(receiptOut), false);
});

test("p02: configuração própria é conferida antes da primeira consulta ao alvo", (t) => {
  const { root, wt, git, clean, receiptOut } = p02Fixture(t);
  const mark = path.join(root, "marca");
  const monitor = path.join(root, "monitor.cjs");
  writeFileSync(monitor, "require('node:fs').writeFileSync(" + JSON.stringify(mark) + ", 'executado')");
  git("config", "extensions.worktreeConfig", "true");
  const file = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "config.worktree");
  const original = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    assert.notEqual(args[1], wt, "consulta antecipada à worktree");
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  for (const [key, value, label = key.toLowerCase()] of [
    ["core.fsmonitor", 'node "' + monitor.replaceAll("\\", "/") + '"'],
    ["core.hooksPath", root], ["core.worktree", root], ["log.showSignature", "true"],
    ["gpg.program", monitor], ["filter.reservado.clean", "node omitido", "filter.*.clean"],
    ["includeIf.gitdir:reservado.path", "omitido", "includeif.*.path"],
  ]) {
    writeFileSync(file, "[core]\n sparseCheckout = false\n");
    git("config", "--file", file, key, value);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => {
      assert.match(err.message, /config\.worktree/);
      assert.ok(err.message.endsWith(label), err.message);
      assert.doesNotMatch(err.message, /reservado|omitido|monitor\.cjs/);
      assert.ok(!err.message.includes(root));
      return true;
    });
    assert.equal(existsSync(mark), false);
    assert.equal(existsSync(receiptOut), false);
  }
  writeFileSync(file, "[inválida\n omitido");
  assert.throws(() => clean(), /config\.worktree/);
  for (const contents of ["# comentário\0\n", "#" + "a".repeat(1024 * 1024)]) {
    writeFileSync(file, contents);
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /config\.worktree inválido/);
  }
  rmSync(file);
  mkdirSync(file);
  assert.throws(() => clean(), /config\.worktree/);
});

for (const key of ["core.sparseCheckout", "core.sparseCheckoutCone", "index.sparse"]) {
  test("p02: valida cada valor booleano de " + key + " antes de consultar o alvo", (t) => {
    const { wt, git, clean, receiptOut } = p02Fixture(t);
    git("config", "extensions.worktreeConfig", "true");
    const file = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "config.worktree");
    git("config", "--file", file, key, "reservado\n\u202eomitido");
    git("config", "--file", file, "--add", key, "false");
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), (err) => {
      assert.match(err.message, /config\.worktree/);
      assert.ok(err.message.toLowerCase().includes(key.toLowerCase()));
      assert.doesNotMatch(err.message, /reservado|omitido|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      return true;
    });
    assert.equal(existsSync(receiptOut), false);
    git("config", "--file", file, "--replace-all", key, "yes");
    assert.equal(clean({ dryRun: true }).ok, true);
  });
}

test("p02: respeita a extensão de configuração da worktree e aceita core.bare falso", (t) => {
  const { wt, git, clean } = p02Fixture(t);
  const file = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "config.worktree");
  writeFileSync(file, "[local]\n chave = teste\n");
  assert.equal(clean({ dryRun: true }).ok, true);
  git("config", "extensions.worktreeConfig", "false");
  assert.equal(clean({ dryRun: true }).ok, true);
  git("config", "extensions.worktreeConfig", "true");
  assert.throws(() => clean(), /config\.worktree.*local\.chave/);
  writeFileSync(file, "[core]\n bare = true\n");
  assert.throws(() => clean(), /config\.worktree.*core\.bare/);
  appendFileSync(file, " bare = false\n");
  assert.throws(() => clean(), /config\.worktree.*core\.bare/);
  writeFileSync(file, "[core]\n bare = false\n");
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(clean().worktree_removed, true);
});

test("p02: consultas e remoção ignoram hooks, monitor e assinatura do repositório", (t) => {
  const { root, wt, git, clean, record } = p02Fixture(t);
  const mark = path.join(root, "marca");
  const program = path.join(root, "post-index-change").replaceAll("\\", "/");
  writeFileSync(program, "#!/bin/sh\necho prova > \"$(dirname \"$0\")/marca\"\n", { mode: 0o755 });
  const commit = path.join(root, "commit");
  writeFileSync(commit, git("cat-file", "commit", "HEAD").replace("\n\n",
    "\ngpgsig -----BEGIN PGP SIGNATURE-----\n prova\n -----END PGP SIGNATURE-----\n\n") + "\n");
  record.head_sha = git("hash-object", "-t", "commit", "-w", commit);
  git("-C", wt, "update-ref", "HEAD", record.head_sha);
  git("branch", "revisada", record.head_sha);
  git("config", "log.showSignature", "true");
  git("config", "gpg.program", program);
  git("-C", wt, "reflog", "show", "--format=%H", "HEAD");
  assert.ok(existsSync(mark));
  rmSync(mark);
  git("config", "core.hooksPath", root.replaceAll("\\", "/"));
  git("-C", wt, "update-index", "--force-write-index");
  assert.ok(existsSync(mark));
  rmSync(mark);
  git("config", "core.fsmonitor", '"' + program + '"');
  git("-C", wt, "--no-optional-locks", "status", "--porcelain");
  assert.ok(existsSync(mark));
  rmSync(mark);
  // Force a atualização do índice se o status permitir travas opcionais.
  utimesSync(path.join(wt, "README.md"), 100, 100);
  const index = path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "index");
  const before = readFileSync(index);
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.deepEqual(readFileSync(index), before);
  assert.equal(existsSync(mark), false);
  assert.equal(clean().worktree_removed, true);
  assert.equal(existsSync(mark), false);
  assert.equal(git("config", "log.showSignature"), "true");
  assert.equal(git("config", "core.hooksPath"), root.replaceAll("\\", "/"));
});

test("p02: recusa .git trocado antes de consultar a worktree", (t) => {
  const { repo, root, wt, git, clean, receiptOut } = p02Fixture(t);
  const other = path.join(root, "outro");
  mkdirSync(other);
  const local = initGitRepo(other);
  const mark = path.join(root, "marca");
  const monitor = path.join(root, "monitor.cjs");
  writeFileSync(monitor, "require('node:fs').writeFileSync(" + JSON.stringify(mark) + ", 'executado')");
  local("config", "core.fsmonitor", 'node "' + monitor.replaceAll("\\", "/") + '"');
  local("status", "--porcelain");
  assert.ok(existsSync(mark));
  rmSync(mark);
  const sibling = path.join(root, "vizinha");
  git("worktree", "add", "--detach", sibling);
  const registered = git("-C", wt, "rev-parse", "--absolute-git-dir");
  writeFileSync(path.join(other, ".git", "gitdir"), path.join(wt, ".git") + "\n");
  // Até com gitdir e commondir corretos, um registro fora de worktrees/ é inválido.
  const outside = path.join(root, "fora");
  cpSync(registered, outside, { recursive: true });
  writeFileSync(path.join(outside, "commondir"), path.join(repo, ".git") + "\n");
  const targets = [path.join(other, ".git"), outside, git("-C", sibling, "rev-parse", "--absolute-git-dir")];
  const original = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let queried = false;
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (args[1] === wt) queried = true;
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  for (const target of [...targets, registered]) {
    rmSync(path.join(wt, ".git"));
    writeFileSync(path.join(wt, ".git"), "gitdir: " + target + "\n");
    if (target === registered) writeFileSync(path.join(registered, "commondir"), targets[0] + "\n");
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), /diretório Git.*registro/);
      assert.equal(queried, false);
      assert.equal(existsSync(mark), false);
      assert.equal(existsSync(receiptOut), false);
    }
  }
});

test("p02: remove arquivo regenerável com caminho acima de 260 caracteres", (t) => {
  const { wt, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist", "a".repeat(130), "b".repeat(130));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "gerado"), "ok");
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(clean().worktree_removed, true);
});

test("p02: repositório com caminho longo é conferido ou recebe orientação", (t) => {
  const { wt, repo, root, git, clean } = p02Fixture(t);
  const source = path.join(root, "copia");
  git("clone", "--no-hardlinks", repo, source);
  const dir = path.join(wt, "dist", "a".repeat(130), "b".repeat(130));
  cpSync(source, dir, { recursive: true });
  try {
    assert.equal(clean({ dryRun: true }).ok, true);
  } catch (err) {
    assert.equal(err.code, "p02_nested_repository");
    assert.match(err.message, /caminho longo demais.*Encurte/);
  }
});

test("p02: prazo total da busca vale mesmo sem comandos Git", (t) => {
  const dir = tempDir("prazo-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "dist", "pacote"), { recursive: true });
  let now = 0;
  const clock = t.mock.method(performance, "now", () => now += 10000);
  try {
    assert.throws(() => inspectNestedRepositories(dir), /p02_nested_repository.*prazo esgotado/);
  } finally {
    clock.mock.restore();
  }
});

for (const marker of [".git", "commondir"]) {
  test("p02: submódulo interno com UNC em " + marker + " bloqueia antes de abrir o pai", (t) => {
    const { repo, wt, git, clean, receiptOut } = p02Fixture(t);
    const dir = path.join(wt, "dist");
    git("clone", "--no-hardlinks", repo, dir);
    const child = path.join(dir, "modulo");
    git("-C", dir, "update-index", "--add", "--cacheinfo", "160000," + git("rev-parse", "HEAD") + ",modulo");
    mkdirSync(child);
    if (marker === ".git") {
      writeFileSync(path.join(dir, ".gitmodules"), '[submodule "modulo"]\n path = modulo\n');
      writeFileSync(path.join(child, ".git"), "gitdir: //host.invalid/share\n");
    } else {
      const meta = path.join(dir, ".git", "modules", "modulo");
      mkdirSync(meta, { recursive: true });
      writeFileSync(path.join(child, ".git"), "gitdir: ../.git/modules/modulo\n");
      writeFileSync(path.join(meta, "commondir"), "//host.invalid/share\n");
    }
    const original = childProcess.spawnSync;
    const calls = [];
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
      if (args[1] === dir || args[1].startsWith(dir + path.sep)) {
        calls.push(args);
        return { status: 1 };
      }
      return original(cmd, args, opts);
    });
    syncBuiltinESMExports();
    for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /dist.*submódulo/);
    assert.deepEqual(calls, []);
    assert.equal(existsSync(receiptOut), false);
  });
}

test("p02: submódulo no índice ou só em HEAD impede o status do repositório interno", (t) => {
  const { wt, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  const git = initGitRepo(dir);
  const child = path.join(dir, "modulo");
  const original = childProcess.spawnSync;
  let statuses = 0;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (args[1] === dir && args.includes("status")) statuses++;
    return original(cmd, args, opts);
  });
  syncBuiltinESMExports();
  git("update-index", "--add", "--cacheinfo", "160000," + git("rev-parse", "HEAD") + ",modulo");
  writeFileSync(child, "local");
  assert.throws(() => clean(), /dist.*submódulo/);
  rmSync(child);
  mkdirSync(child);
  writeFileSync(path.join(child, "local"), "novo");
  assert.throws(() => clean({ dryRun: true }), /dist.*submódulo/);
  git("commit", "-m", "módulo");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("update-index", "--force-remove", "modulo");
  assert.throws(() => clean(), /dist.*submódulo/);
  assert.equal(statuses, 0);
});

test("p02: guia orienta a conferência antes de qualquer remoção manual", () => {
  const guide = readFileSync(path.join(STUDIO_ROOT, "docs/ROUTINES-AND-GOVERNANCE.md"), "utf8");
  const section = guide.split("### Limpeza por rodada com p02")[1].split("\n###")[0];
  assert.match(section, /extensions\.worktreeConfig.*core\.bare=false.*config\.worktree/);
  assert.match(section, /refs\/worktree\/\*.*refs\/bisect\/\*.*refs\/rewritten\/\*.*Além do reflog de HEAD, .*confere apenas os reflogs das referências dessas três pastas/);
  assert.match(section, /nunca iniciado precisa existir e estar vazia/);
  assert.match(section, /Antes de entrar.*links ou junções.*destino do arquivo `\.git`.*configuração do módulo.*git -c core\.fsmonitor=false status --ignored --ignore-submodules=all.*dentro de cada módulo/);
  assert.match(section, /Nunca force.*--force.*destrutiva.*autorização.*política de autonomia/);
});

function moduleWarning(reason) {
  return (err) => {
    const [beforeForce] = err.message.split("--force");
    assert.match(beforeForce, reason);
    assert.match(beforeForce, /limpeza parou aqui e não conferiu o restante da worktree.*Preserve o trabalho/);
    assert.match(beforeForce, /Confira a worktree inteira e cada módulo.*deinit.*links.*antes de entrar.*destino do arquivo \.git.*configuração do módulo.*arquivos.*ignorados.*git -c core\.fsmonitor=false status --ignored --ignore-submodules=all.*commits e outros repositórios/);
    assert.match(beforeForce, /git worktree remove comum recusa/);
    assert.match(err.message, /Nunca force.*--force.*destrutiva.*autorização.*política.*apaga tudo o que estiver na pasta.*não publicado/);
    return true;
  };
}

test("p02: recusa módulo iniciado antes de qualquer status, inclusive com módulo aninhado", (t) => {
  const { repo, root, wt, git, clean, record, receiptOut } = p02Fixture(t);
  const parent = path.join(root, "pai");
  git("clone", repo, parent);
  git("-C", parent, "-c", "protocol.file.allow=always", "submodule", "add", repo, "filho");
  git("-C", parent, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "filho");
  git("-C", wt, "-c", "protocol.file.allow=always", "submodule", "add", parent, "modulo");
  git("-C", wt, "commit", "-m", "módulo");
  record.head_sha = git("-C", wt, "rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/auxiliar", record.head_sha);
  forbidStatus(t);
  for (const linked of [false, true]) {
    if (linked) {
      const child = path.join(wt, "modulo", "filho");
      rmSync(child, { recursive: true });
      symlinkSync(repo, child, process.platform === "win32" ? "junction" : "dir");
    }
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), moduleWarning(/modulo .*submódulo iniciado/));
      assert.equal(existsSync(receiptOut), false);
    }
  }
});

test("p02: metadados restantes após desativar o módulo ainda impedem a remoção", (t) => {
  const { wt, git, clean } = p02Fixture(t);
  mkdirSync(path.join(git("-C", wt, "rev-parse", "--absolute-git-dir"), "modules"));
  forbidStatus(t);
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), moduleWarning(/metadados de submódulos/));
});

test("p02: módulo registrado e nunca iniciado permite simulação e remoção", (t) => {
  const { wt, git, clean, record } = p02Fixture(t);
  git("-C", wt, "update-index", "--add", "--cacheinfo", "160000," + record.head_sha + ",modulo");
  writeFileSync(path.join(wt, ".gitmodules"), '[submodule "modulo"]\n path = modulo\n url = ../repo\n');
  git("-C", wt, "add", ".gitmodules");
  git("-C", wt, "commit", "-m", "módulo");
  record.head_sha = git("-C", wt, "rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/modulo", record.head_sha);
  const module = path.join(wt, "modulo");
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /alterações locais.*modulo/);
  writeFileSync(module, "preservar");
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /modulo .*conteúdo no lugar do submódulo/);
  assert.equal(readFileSync(module, "utf8"), "preservar");
  rmSync(module);
  mkdirSync(module);
  const file = path.join(module, ".env");
  writeFileSync(file, "preservar");
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /modulo .*conteúdo/);
  assert.equal(readFileSync(file, "utf8"), "preservar");
  rmSync(file);
  const link = path.join(module, "atalho");
  symlinkSync(path.join(wt, "extra"), link, process.platform === "win32" ? "junction" : "dir");
  for (const dryRun of [true, false]) assert.throws(() => clean({ dryRun }), /modulo .*conteúdo/);
  rmSync(link);
  assert.equal(clean({ dryRun: true }).ok, true);
  assert.equal(clean().worktree_removed, true);
});

test("p02: clone com pushurl, identidade, longpaths e branch com acento aceita só chaves conhecidas", (t) => {
  const { wt, clean } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  const git = initGitRepo(dir);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("config", "core.longpaths", "true");
  git("config", "remote.origin.pushurl", "origem");
  git("config", "branch.correção/#12.vscode-merge-base", "origin/main");
  git("config", "branch.correção/#12.remote", "origin");
  assert.equal(clean({ dryRun: true }).ok, true);
  git("config", "local.teste", "conteudo-privado");
  assert.throws(() => clean(), (err) => err.message.includes("local.teste") && !err.message.includes("conteudo-privado"));
});

test("p02: repositório vazio é descartável e branch sem reflog continua protegida", (t) => {
  const { wt, clean, git } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  git("init", "-b", "main", dir);
  assert.equal(clean({ dryRun: true }).ok, true);
  const local = initGitRepo(dir);
  local("update-ref", "refs/remotes/origin/main", "HEAD");
  const sha = local("commit-tree", "HEAD^{tree}", "-m", "isolado");
  local("-c", "core.logAllRefUpdates=false", "update-ref", "refs/heads/extra", sha);
  assert.equal(existsSync(path.join(dir, ".git", "logs", "refs", "heads", "extra")), false);
  assert.throws(() => clean(), /dist.*commit/);
  local("update-ref", "refs/remotes/origin/extra", sha);
  assert.equal(clean().worktree_removed, true);
});

test("p02: repositório interno exige referências remotas, árvore limpa e ausência de stash", (t) => {
  const { wt, clean, receiptOut, repo } = p02Fixture(t);
  const rel = "node_modules/grupo/pacote";
  const dir = path.join(wt, rel);
  mkdirSync(dir, { recursive: true });
  const git = initGitRepo(dir);
  const blocked = (reason) => {
    for (const dryRun of [true, false]) {
      assert.throws(() => clean({ dryRun }), (err) =>
        err.code === "p02_nested_repository" && err.message.includes(rel) && err.message.includes(reason));
    }
    assert.equal(existsSync(receiptOut), false);
  };
  blocked("commit");
  const cli = runCli(2, "p02", "--repo", repo, "--worktree", wt, "--run-id", "r", "--dry-run");
  assert.equal(cli.code, "p02_nested_repository");
  assert.equal(cli.path, rel);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const readme = path.join(dir, "README.md");
  writeFileSync(readme, "edição");
  blocked("alterações");
  git("add", ".");
  blocked("alterações");
  git("restore", "--staged", "--worktree", "README.md");
  const local = path.join(dir, "local");
  writeFileSync(local, "novo");
  blocked("alterações");
  rmSync(local);
  git("switch", "-c", "outra");
  git("commit", "--allow-empty", "-m", "outro");
  git("switch", "main");
  blocked("commit");
  git("update-ref", "refs/remotes/origin/outra", "outra");
  assert.equal(clean({ dryRun: true }).ok, true);
  git("switch", "--detach");
  git("commit", "--allow-empty", "-m", "isolado");
  const detached = git("rev-parse", "HEAD");
  git("switch", "main");
  blocked("commit");
  git("update-ref", "refs/remotes/origin/isolado", detached);
  writeFileSync(readme, "edição");
  git("stash", "push");
  git("update-ref", "refs/remotes/origin/reserva", "refs/stash");
  blocked("stash");
});

test("p02: repositório interno com arquivo .git e link externo", (t) => {
  const { root, wt, clean } = p02Fixture(t);
  const external = path.join(root, "origem");
  mkdirSync(external);
  const source = path.join(wt, "dist", "origem");
  mkdirSync(source, { recursive: true });
  const git = initGitRepo(source);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const dir = path.join(wt, "dist", "modulo");
  git("worktree", "add", "--detach", dir, "HEAD");
  const gitDir = git("-C", dir, "rev-parse", "--absolute-git-dir");
  assert.equal(path.relative(path.join(source, ".git"), path.resolve(gitDir, readFileSync(path.join(gitDir, "commondir"), "utf8").trim())), "");
  symlinkSync(external, path.join(wt, "dist", "link"), process.platform === "win32" ? "junction" : "dir");
  writeFileSync(path.join(external, "extra"), "preservar");
  writeFileSync(path.join(dir, "local"), "novo");
  assert.throws(() => clean(), /p02_nested_repository.*dist\/modulo/);
  rmSync(path.join(dir, "local"));
  assert.equal(clean({ dryRun: true }).ok, true);
  const marker = path.join(wt, "dist", ".git");
  writeFileSync(marker, "inválido");
  assert.throws(() => clean(), /p02_nested_repository.*dist.*inválido/);
  rmSync(marker);
  assert.equal(clean().worktree_removed, true);
  assert.equal(readFileSync(path.join(external, "extra"), "utf8"), "preservar");
});

test("p02: repositório interno sem tempo para concluir a busca impede a remoção", (t) => {
  const { wt, clean, receiptOut } = p02Fixture(t);
  const dir = path.join(wt, "dist");
  mkdirSync(dir);
  initGitRepo(dir);
  let timeout, code = "ETIMEDOUT";
  const spawnGit = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(childProcess, "spawnSync", (cmd, args, opts) => {
    if (args.includes(dir)) {
      timeout = opts.timeout;
      return { status: null, error: Object.assign(new Error(), { code }) };
    }
    return spawnGit(cmd, args, opts);
  });
  syncBuiltinESMExports();
  assert.throws(() => clean(), /p02_nested_repository.*dist.*prazo/);
  assert.ok(timeout > 0 && timeout <= 30000);
  code = "ENAMETOOLONG";
  assert.throws(() => clean({ dryRun: true }), /dist.*caminho longo demais.*Encurte/);
  assert.equal(existsSync(receiptOut), false);
});
