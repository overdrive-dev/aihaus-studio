# AIHAUS Studio

Boilerplate **standalone, offline e agnóstico de harness** para montar, visualizar e operar a sua própria software house guiada por agentes de IA (Orca, Paseo, Hermes, OpenCode, T3, Claude Code, Codex ou CLI genérica).

- **Zero dependências NPM** (Node.js 22+).
- **Fluxograma visual editável** em HTML único offline (`dist/aihaus-workflow-v2.html`), traduzível automaticamente para instruções estruturadas no estilo ICM (`core/` + `adapters/`).
- **Arquitetura em 4 camadas** (`Core → Organização → Projeto → Papel-no-Projeto`), com suporte a organizações multi-projeto com agentes horizontais (**Squad Infra: SRE escreve + Auditor RO isolado**, em modo **Ativo + Sob Demanda** ou **Cloud em Repouso**, com gradação Dev/Homolog × Prod e teto de 2 docs) e organizações isoladas.
- **Vault local cifrado de senhas e chaves de API** (`scrypt` + `AES-256-GCM`), totalmente local na máquina e isolado dos agentes.
- **Runtime completo zero-IA integrado (`src/runtime/`)**: `diff-check`, `model-validate`/`model-resolve`, `memory-prune`, `watchdog`, `verify-gate`, `plan-bundle`/`verify-bundle`, `test-queue`, `p02`, `kanban` e `doctor` — **não depende mais de nenhum outro repositório**.
- **Setup guiado por LLM (`setup/SETUP-WITH-LLM.md`)** para que o seu próprio agente entreviste você, inicialize o Vault local e adapte o blueprint para o harness que você usa.

> Este repositório é 100% neutro: todos os nomes de organizações e projetos incluídos (`Atlas`, `Studio`, `Commerce`, `Pessoal`) são exemplos fictícios.

---

## Quickstart (3 passos)

### 1. Pré-requisitos
- Node.js **22+**
- Git **2.39.0+** para o `p02`, que usa [`git symbolic-ref --no-recurse`](https://git-scm.com/docs/git-symbolic-ref/2.39.0)
- Pelo menos um harness/CLI de agentes (Orca, Paseo, Hermes, OpenCode, T3, Claude Code, Codex ou equivalente)

### 2. Visualizar e validar o blueprint
```bash
node bin/aihaus-studio.mjs build-flowchart --graph graphs/orca-workflow-v2.icm-flow.json --out dist/aihaus-workflow-v2.html
node --run test
```
Abra `dist/aihaus-workflow-v2.html` no navegador (ou rode `npm run serve:workflow` para salvar edições no disco).

### 3. Configurar a sua própria software house com um agente LLM
Cole este prompt no seu agente preferido:

> Leia `setup/SETUP-WITH-LLM.md` e `setup/CHECKLIST.md` neste repositório e conduza o setup guiado da minha software house passo a passo. Nunca grave senhas, tokens ou chaves no chat ou no Git.

---

## O que vem pronto nas 7 abas do workflow (`v3.2.0`)

| Aba | O que cobre |
| --- | --- |
| `1. Jornada & Entrada` | Do pedido do Titular até a entrega limpa, incluindo Acompanhamento sem gastar workers, Atualização, 2 Peneiras, Diff Check, Via Rápida e acionamento **Squad Infra sob demanda (SRE + Auditor RO)** |
| `2. Atualização de Tarefa` | Ajuste pequeno vs mudança grande em andamento, homologação, concluído (nova tarefa vinculada), pausa e cancelamento |
| `3. Fluxo de Status` | 6 etapas base + extras de perfil (`Pré-buffer`, `Homologação / Lote`) + desvios laterais e `Via Rápida` |
| `4. Regras, Perfis & Ciclos` | 7 colunas: **A)** Fila · **B)** Perfis · **C)** Ciclos 1/2/3+ · **D)** Tribunal × Via Rápida · **E)** Prune & Conflito de Memória · **F)** Cota & Backup de Modelos · **G)** Squad Infra (Dev/Homolog paralelo × Prod 1 GO + Pacote Único) |
| `5. Rotinas por Agente` | Tarefas agendadas por escopo (**Global** → **Org Horizontal** → **Projeto**) + intervenção **Squad Infra sob demanda**, distinguindo Piloto Ativo vs Fase 2 |
| `6. Motor: Vigia & Otimizador` | Vigia silencioso, [relatório horário e auditoria às 21h](docs/ROUTINES-AND-GOVERNANCE.md#relatório-do-otimizador), poda sem conflito e [evolução medida do Core com decisão humana](docs/ROUTINES-AND-GOVERNANCE.md#autonomia-e-evolução-do-core) |
| `7. Core × Org × Projeto & Memória` | As 4 camadas + Vault local cifrado + 4 exemplos de organização + aprendizado em 3 alcances + Prune/Precedência |

---

## Comandos principais (CLI)

```bash
# Builds visuais (HTML offline < 512 KB)
npm run build:all
npm run build:workflow
npm run build:flowchart
npm run build:html

# Validação, compilação e tradução do fluxograma para ICM + blueprint
node bin/aihaus-studio.mjs validate --graph graphs/factory-v8.icm-flow.json
node bin/aihaus-studio.mjs compile --graph graphs/factory-v8.icm-flow.json --out dist/compiled-icm --check
node bin/aihaus-studio.mjs translate-jornada --graph graphs/orca-workflow-v2.icm-flow.json --out dist/compiled-icm

# Servidor local para editar e salvar direto no disco
npm run serve:workflow

# Vault local cifrado (padrão: ~/.aihaus-vault/)
node bin/aihaus-studio.mjs vault init --passphrase-stdin
node bin/aihaus-studio.mjs vault set --ref vault://org/atlas/api-key --env ATLAS_API_KEY --expires 2027-06-01 --passphrase-stdin
node bin/aihaus-studio.mjs vault list
node bin/aihaus-studio.mjs vault check-expiry --days 14
node bin/aihaus-studio.mjs vault doctor

# Runtime zero-IA (100% standalone, sem outros repos)
node bin/aihaus-studio.mjs spec-check --spec-file prompt.md
# Após build e testes verdes, inclua a saída inteira em diffReport no JSON de verify-gate.
node bin/aihaus-studio.mjs diff-check --repo <repo> --base origin/main --sensitive auth/,migrations/ --checks-green
node bin/aihaus-studio.mjs diff-check --repo . --base origin/main --config project-config.json --checks-green
node bin/aihaus-studio.mjs model-validate --hierarchy ~/.aihaus-agency/model-hierarchy.json
node bin/aihaus-studio.mjs observability-validate --config config.json # Watcher opcional, desligado por padrão
node bin/aihaus-studio.mjs model-resolve --hierarchy ~/.aihaus-agency/model-hierarchy.json --role dev --input state.json
node bin/aihaus-studio.mjs memory-prune --repo <repo> [--org-dir <org>] [--core-dir <core>]
node bin/aihaus-studio.mjs watchdog --profile <perfil.json> --state-file state.json --precheck # --precheck: exit 0 = acordar LLM, 1 = silêncio
node bin/aihaus-studio.mjs watchdog --collect --profile "<perfil.json>" --state-file "<privado>/watchdog-state.json" --precheck
node bin/aihaus-studio.mjs optimizer-report --profile "<perfil.json>" --state-file "<privado>/watchdog-state.json" --summary
node bin/aihaus-studio.mjs watchdog --worktree "<pasta-pai>" --repo "<repo>" --config config.json # antes de criar
node bin/aihaus-studio.mjs watchdog --worktree "<wt>" --config config.json # antes de instalar, compilar ou testar
# Use `--reserve reviewer` só para revisão somente leitura e `--reserve worker` nos demais casos.
node bin/aihaus-studio.mjs watchdog --worktree "<wt>" --profile "<perfil.json>" --config config.json --reserve worker
# Se o revisor precisar testar, use a fila heavy-run.
node bin/aihaus-studio.mjs heavy-run --profile "<perfil.json>" --config config.json --command "npm test"
node bin/aihaus-studio.mjs hold --profile "<perfil.json>" --operation status
node bin/aihaus-studio.mjs verify-gate --input <gate.json> --repo <wt> # guarde o JSON fora da worktree
node bin/aihaus-studio.mjs plan-bundle --input bundle.json
node bin/aihaus-studio.mjs verify-bundle --repo <repo> --base origin/main --input manifest.json
node bin/aihaus-studio.mjs test-queue --state-file queue.json --operation status --lane default
node bin/aihaus-studio.mjs p02 --repo <repo> --worktree <wt> --run-id <id> --input estado.json --config config.json --dry-run
node bin/aihaus-studio.mjs kanban <init|create|move|list|next> --repo <repo>
node bin/aihaus-studio.mjs doctor --dir ~/.aihaus-agency/compiled-icm

# As 6 suítes locais e do CI incluem o Otimizador em telemetry e flowchart
node --run test
```

Use caminhos relativos com `/` nos grafos, com até 1024 bytes UTF-8 no total e 255 por componente. O `validate` aponta `invalid_output_path` no nó para caminhos absolutos, unidades, UNC, barras invertidas, segmentos vazios, `.`, `..`, `.git`, seu nome curto e nomes incompatíveis com o Windows. Também identifica conflitos entre destinos, inclusive com arquivos gerados, sem distinguir maiúsculas. A regra vale para nomes derivados de papéis e etapas.

O `compile --check` confere o destino sem gravar. Remova `--check` para gerar o pacote. Antes de sobrescrever arquivos com conteúdo diferente, o compilador lista os caminhos na saída de erro e segue sem pedir confirmação. A compilação, a tradução e o servidor local conferem todos os destinos antes de gravar, inclusive com `--force`. A raiz escolhida pode ser link ou junção. Dentro dela, o destino de cada link precisa existir e ficar na saída. Arquivos com outros vínculos físicos bloqueiam a gravação. Não altere links durante a operação, pois a conferência prévia não cobre trocas simultâneas. A importação lê o Factory sem aplicar a ele as restrições físicas da saída.

Acesse o servidor por `127.0.0.1` ou `localhost` na porta impressa ao iniciar. Ele escuta em IPv4 e exige `Content-Type: application/json` (com ou sem `charset`) nos pedidos POST. O `Origin` do POST deve coincidir com a origem do servidor e, se estiver ausente, o servidor aceita `Sec-Fetch-Site` igual a `same-origin` ou `none`, ou ambos os cabeçalhos ausentes para uso pela linha de comando.

Na [limpeza com `p02`](docs/ROUTINES-AND-GOVERNANCE.md#limpeza-por-rodada-com-p02), confira também os repositórios Git nas pastas ignoradas. A simulação e a execução indicam `p02_nested_repository` e o caminho relativo se houver trabalho local ou se a verificação ficar incompleta.

Agende a [coleta do Vigia](docs/ROUTINES-AND-GOVERNANCE.md#coleta-do-vigia) uma vez por host. Ela mede o host e consulta o Orca local sem IA. Use `--dry-run` para inspecionar as fontes sem alterar os estados. O agente acordado lê `last_alerts`. Os Vigias de projeto continuam sem `--collect`.

O pacote traz os três modelos em `adapters/orca/blueprint.json`. A instalação não agenda nada. Com aval do Titular, siga o [guia do Orca](setup/harnesses/orca.md#5-iniciar-o-piloto). O Otimizador mede a carga e propõe ajustes ao PM Global. O relatório não muda os limites.

Atualize as automações existentes do Vigia de projeto. Troque `watchdog --state-file` por `watchdog --profile "<perfil.json>" --state-file` e mantenha `--precheck` sem `--collect`. Sem perfil ou com perfil inválido, falhas de produção vão ao PM Global e ao SRE. Só um perfil válido sem `needs_you_spoc` encaminha ao PO.

No [fluxo de dúvidas](docs/ROUTINES-AND-GOVERNANCE.md#fluxo-de-dúvidas), PO e SRE resolvem o que puderem e consultam o PM Global. Com `needs_you_spoc` definido como `pm_global`, só ele abre `Needs you` e devolve a resposta com referência. Sem o campo, PO ou SRE assume o contato. §4 continua exigindo decisão do titular.

> Os testes opcionais de paridade com o antigo `aihaus-factory` em `tests/studio.test.mjs` são ignorados automaticamente em clones standalone.

Veja como [configurar os limites, pausar e limpar por rodada](docs/ROUTINES-AND-GOVERNANCE.md#guarda-de-disco-e-limpeza-incremental). Só prossiga com a operação pesada se a guarda retornar `clean` e saída 0.

Use um [perfil privado por host](docs/ROUTINES-AND-GOVERNANCE.md#capacidade-do-host) para executar um teste por vez. Testes pesados começam abaixo de 80% de RAM, pequenos abaixo de 88% e workers abaixo de 90%. Acima de 92%, a guarda encerra apenas a árvore do teste pequeno.

---

## Documentação

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 4 camadas, organizações multi-projeto vs isoladas, memória em Git e prune
- [docs/VAULT.md](docs/VAULT.md) — Vault local cifrado (`AES-256-GCM` + `scrypt`), referências `vault://`, rotação e expiração
- [docs/MODELS-AND-QUOTA.md](docs/MODELS-AND-QUOTA.md) — cadeia de backup de modelos (`1 → 2 → 3`), piso crítico e cota
- [docs/ROUTINES-AND-GOVERNANCE.md](docs/ROUTINES-AND-GOVERNANCE.md) — rotinas agendadas, Piloto vs Fase 2 e critérios do Tribunal 3/3
- [docs/HARNESS-ADAPTERS.md](docs/HARNESS-ADAPTERS.md) — mapeamento para Orca, Paseo, Hermes, OpenCode, T3, Claude Code, Codex e CLI
- [setup/SETUP-WITH-LLM.md](setup/SETUP-WITH-LLM.md) — roteiro executável de instalação guiada por LLM
- [setup/CHECKLIST.md](setup/CHECKLIST.md) — checklist rápido de segurança e ativação do 1º piloto

## Licença

[MIT](LICENSE)
