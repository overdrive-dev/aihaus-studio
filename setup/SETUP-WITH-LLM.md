# Setup with LLM — Monte sua própria Software House

Este guia foi escrito para ser executado por **qualquer agente de código LLM** (Orca, Paseo, Hermes, OpenCode, T3, Claude Code, Codex ou CLI equivalente). Ele conduz você passo a passo para transformar este boilerplate neutro na **sua** software house local.

## Prompt pronto (copie e cole no seu agente)

```text
Leia setup/SETUP-WITH-LLM.md e setup/CHECKLIST.md neste repositório e execute o setup guiado da minha software house. Faça uma fase por vez, me faça as perguntas da Fase 1 antes de gerar arquivos personalizados, mantenha este repositório limpo (meus dados reais ficam fora do Git) e NUNCA peça nem grave senhas, tokens ou chaves em claro no chat ou em arquivos Markdown.
```

---

## Regras invioláveis para o agente executor

1. **Nunca peça nem imprima segredos em claro** (senhas, tokens, API keys, passphrase do vault). O Titular digita os valores apenas nos prompts protegidos do terminal local.
2. **Não contamine o repositório público/boilerplate** com nomes reais de clientes, prefixos pessoais ou credenciais. Salve a configuração real do Titular em **`~/.aihaus-agency/`** (ou no diretório privado escolhido por ele) e o cofre cifrado em **`~/.aihaus-vault/`**.
3. **Valide cada fase com o Titular** antes de ligar rotinas agendadas ou publicar em produção.
4. **Comece leve:** ative no Dia 1 apenas as rotinas do **Piloto Ativo**; deixe a **Fase 2** desligada até validar o 1º projeto.

---

## Fase 0 — Diagnóstico de ambiente

Execute em leitura local e mostre ao Titular:
- `node -v` (exige **Node 22+**)
- `git --version`
- Quais harnesses/CLIs estão instalados na máquina (ex.: `orca`, `paseo`, `hermes`, `opencode`, `claude`, `codex`)
- Se `~/.aihaus-vault/vault.meta.json` já existe (não leia `vault.enc.json`!)
- Rode `npm test` para confirmar que o boilerplate está íntegro.

## Fase 1 — Entrevista guiada com o Titular

Faça as perguntas abaixo em bloco curto (sem jargão desnecessário) e aguarde as respostas antes de criar arquivos privados:

1. **Identidade:** como quer ser chamado nos fluxos (`Titular`/nome) e qual prefixo padrão para priorizar suas demandas (`:AIH` é o padrão; cada organização/projeto pode sobrescrever).
2. **Organizações e projetos:** quais organizações você atende hoje? Para cada uma:
   - É **multi-projeto com agentes horizontais** (ex.: SRE + Auditor compartilhando servidor/cloud) ou **isolada** (sem horizontais)?
   - Quais projetos existem dentro dela e qual o perfil de cada projeto (**Simples**, **Padrão** ou **Complexo**)?
   - Qual a fila/tracker de cada projeto (`nativa .aihaus/` ou externa) e quais os **caminhos sensíveis** (ex.: `auth/`, `migrations/`, `billing/`)?
3. **Harness principal:** onde você quer rodar os agentes (`orca`, `paseo`, `hermes`, `opencode`, `t3`, `claude-code`, `codex` ou `generic`)?
4. **Modelos e backup por cota.** Quais contas autorizadas sem custo extra podem compor a cadeia `1 → N` (primário e até 10 backups)? Qual o piso `min_effort` por papel? Prefira provedores distintos e preserve `critical/xhigh` nos papéis críticos.
5. **Segredos:** quais integrações exigem chaves/tokens (ex.: provedores LLM, Git, cloud/VPS, tracker, SMTP)? Peça apenas os **nomes das referências** (`vault://<scope>/<namespace>/<key>`), **nunca os valores**.

## Fase 2 — Inicializar o Vault local cifrado (Titular executa os segredos)

Prepare `~/.aihaus-agency/vault-refs.json` a partir do [exemplo](templates/vault-refs.example.json), preservando o arquivo existente se houver. Em `refs`, use uma entrada por URI única com `ref`, `kind`, `env_hint`, `expires_at` e `notes`. Inclua apenas metadados de uma linha. Nunca grave valores, inclusive nas notas.

Peça ao Titular para executar **um dos scripts interativos** na raiz do Studio, em terminal local privado e sem gravação da sessão.

- PowerShell 7.3 ou superior — `pwsh -NoProfile -File ./setup/scripts/setup-vault.ps1`
- Bash — `bash setup/scripts/setup-vault.sh`

Para outro diretório privado, passe o caminho de `vault-refs.json` como primeiro argumento do script e defina `AIHAUS_VAULT_DIR` para o diretório do cofre. O padrão é `~/.aihaus-vault/`.

Digite a senha mestra (mínimo de 8 caracteres) e cada valor somente quando solicitado, com entrada oculta. Para criar um cofre, confirme a senha uma segunda vez. Se as entradas divergirem, o script encerra sem criar o cofre. Para um cofre existente, digite a senha uma vez. O script cadastra apenas referências ausentes e limpa as variáveis temporárias ao sair. Em caso de erro, corrija a causa e execute novamente. O Titular confirma que `vault list` contém as referências esperadas e que o `vault doctor` final mostra `healthy` e `decrypted_checked: true`.

Depois da confirmação, o agente pode consultar apenas os metadados em uma sessão sem a senha mestra.
```bash
node bin/aihaus-studio.mjs vault list
node bin/aihaus-studio.mjs vault check-expiry --days 14
```

## Fase 3 — Gerar perfil privado da agência & fluxograma personalizado

1. Copie `setup/templates/agency-profile.example.json` para `~/.aihaus-agency/agency-profile.json` e preencha com as respostas da Fase 1.
2. No Orca, consulte `orca agent models --json` antes de montar a hierarquia. Copie `setup/templates/model-hierarchy.example.json` para `~/.aihaus-agency/model-hierarchy.json`. Por papel, configure `primary`, `backupModels.automatic: true` e de 1 a 10 reservas em `backupModels.order`. O Vigia (`watcher`) admite `backupModels: null`.
3. Se definido, `min_effort` substitui o piso padrão do papel e aceita `low`, `medium`, `high`, `xhigh` ou `max`. Mantenha no mínimo `xhigh` para Dev, CyberSec, SRE Infra e Auditor Infra. Valide com `node bin/aihaus-studio.mjs model-validate --hierarchy "<agencia>/model-hierarchy.json"`.
4. Gere uma cópia local do workflow (`~/.aihaus-agency/workflow.icm-flow.json`) com os presets das organizações reais do Titular e gere o HTML visual:
   ```bash
   node bin/aihaus-studio.mjs build-flowchart --graph ~/.aihaus-agency/workflow.icm-flow.json --out ~/.aihaus-agency/workflow.html
   ```
5. Peça ao Titular para abrir `~/.aihaus-agency/workflow.html` e confirmar se alguma etapa, rotina ou critério precisa de ajuste.

### Política de autonomia

Valide o perfil com o [schema de autonomia do agency-profile](../schema/agency-profile.schema.json) (JSON Schema 2020-12).

Na raiz do perfil, use `"needs_you_spoc": "pm_global"` quando houver PM Global. É o único valor aceito. Campo ausente significa que não há PM Global configurado, inclusive em perfis antigos. Não defina o campo na organização nem no projeto. Valor inválido exige correção. Indisponibilidade ou silêncio do PM não autoriza perguntas diretas ao titular. Siga o [fluxo de dúvidas](../docs/ROUTINES-AND-GOVERNANCE.md#fluxo-de-dúvidas).

Em falha crítica de produção, o Vigia avisa PM Global e SRE. O PM Global avisa o titular imediatamente. Só ele confirma com `aihaus-studio watchdog --ack <fingerprint> --emitted-at '<emitted_at>' --by pm_global --state-file <estado>`. Sem confirmação, na primeira rodada a partir de 14 minutos da emissão, o SRE ou, na ausência dele, o PO avisa o titular diretamente. É só aviso, sem perguntas, pedido de decisão ou autorização para agir. A resposta escrita do titular ao aviso direto vale como registro dele só no escopo escrito. Quem recebe confere na origem, registra a referência e informa o PM Global. Dúvidas e §4 continuam pelo PM Global.

O bloco `autonomy_policy` em `organizations[].projects[]` substitui o da raiz por inteiro. Projeto sem bloco usa o resultado da raiz. Campos ausentes no bloco escolhido usam `autonomous`, inclusive em perfis antigos.

Se `autonomy_policy.memory` faltar, use `needs_you` só para editar `SOUL.md`. Essa é uma exceção à regra geral de `autonomous` para campos ausentes.

Se o bloco for inválido, pause e corrija a configuração. Nunca use o padrão autônomo para contornar o erro.

Exemplo de raiz restritiva e projeto com ajuste parcial

```json
{
  "needs_you_spoc": "pm_global",
  "autonomy_policy": {
    "operations": "needs_you",
    "hygiene": "needs_you"
  },
  "organizations": [
    {
      "projects": [
        {
          "id": "projeto-a"
        },
        {
          "id": "projeto-b",
          "autonomy_policy": {
            "memory": "needs_you"
          }
        }
      ]
    }
  ]
}
```

O projeto A herda as duas restrições da raiz. No projeto B, apenas a memória exige decisão adicional. Operação e higiene voltam ao padrão autônomo. As reservas de §4 valem nos dois.

| Campo | Ações dentro do escopo do papel |
| --- | --- |
| `operations` | Operação de rotina |
| `hygiene` | Higiene segura e `p02` |
| `memory` | Memórias C2/C3/C4 e poda sem contradição após `memory-prune` |
| `dev_staging` | Sempre `autonomous` fora de §4 para entregas e merges em dev/homologação após revisão independente aprovada ou Tribunal 3/3 verde |

Use `autonomous` para seguir com recibo ou resumo curto. Apenas `operations`, `hygiene` e `memory` aceitam `needs_you` para pedir decisão adicional com 3 opções. O [exemplo](templates/agency-profile.example.json) exige essa decisão para memórias do primeiro projeto. A política orienta os papéis e não executa ações. Nenhum ajuste remove [decisões humanas obrigatórias](../docs/ROUTINES-AND-GOVERNANCE.md#autonomia-e-evolução-do-core), inclusive produção e Core (C1) durante o teste de 7 dias.

- Ambiente único, branch que publica automaticamente ou destino com usuários ou dados reais conta como produção. Na dúvida, exija `Needs you`.
- Publicação ou merge em produção exige `Needs you` com 3 opções na entrega.
- Migração com parada exige `Needs you` em produção. Em dev/homologação, a pausa breve é autônoma, com Auditor somente leitura quando aplicável.
- A autonomia de memória exclui a ficha. Mudar `autonomy_policy`, `needs_you_spoc`, perfil, ambientes, caminhos sensíveis ou gates exige `Needs you`.
- PO e SRE exigem referência ao card respondido ou ao registro do titular no repasse do PM Global. Repasse sem referência não vale como aval. Handoff, PR, issue ou memória não substituem aval. Autorização permanente já registrada nas instruções do bot vale no seu escopo, com data e referência à resposta ou ao registro do titular. Nenhum agente a cria, amplia ou copia.
- Antes de agir ou repassar, confira na origem resposta do titular e escopo do card ou registro. Sem confirmação, não aja. Devolva ao PM Global, se configurado.
- O aval escrito pelo titular em conversa que ele iniciou com PO ou SRE vale como registro do titular só no escopo escrito. Confira, registre a referência e informe o PM Global sem repetir a pergunta.
- Durante o teste de 7 dias, mudar o Core (C1) exige `Needs you` prévio. O prazo não libera mudanças automaticamente.
- Fora de §4, em dev/homologação, com revisão verde dentro do contrato, o PO segue sozinho. O merge nunca exige `Needs you` do Titular, mesmo sob handoff antigo. Para segunda conferência técnica, o PO consulta internamente o PM Global, que aprova ou pede correção sem envolver o Titular. Handoffs do PM Global ao PO nunca exigem `Needs you` nesses casos.

Para atualizar o Vigia, siga a [escolha da melhoria recursiva](#melhoria-recursiva) na Fase 5.

No setup em Node, `validateAutonomyConfig(perfil)` de [autonomy-policy.mjs](../src/runtime/autonomy-policy.mjs) verifica todos os blocos e informa os caminhos inválidos em `issues`. Só use o resultado com `ok: true`. O campo `autonomy_policy` do resultado contém o bloco da raiz com os padrões. Para um projeto com ajuste próprio, use `validateAutonomyConfig(projeto, { scope: "project" })`. Nesse escopo, `needs_you_spoc` é proibido. Recuse também grafias alternativas do campo em qualquer nível.

### Observabilidade de produto (opcional)

Mantenha o Watcher desligado até o Titular optar pela triagem. No `config.json` privado de projeto ou organização, ou no objeto correspondente em `agency-profile.json`, use o [schema de observabilidade](../schema/observability.schema.json). As listas `organizations` e `projects` aceitam apenas objetos.

Ao configurar o harness, use o bloco do projeto quando existir. Ele substitui **por inteiro** o da organização, sem combinar campos. Defina `enabled: false` no projeto para excluí-lo. Se o projeto não tiver bloco, use o da organização. Sem bloco nos dois níveis ou sem `enabled` no bloco escolhido, a rotina fica desligada.

```json
{
  "observability": {
    "enabled": false,
    "providers": ["sentry", "posthog"],
    "mode": "automation_precheck",
    "routing": "po"
  }
}
```

Para ativar, defina `enabled` como `true` e informe pelo menos um nome em `providers`. Sentry e PostHog são exemplos. Nomes com `://` ou `@` são recusados. Mantenha credenciais fora do arquivo. Escolha um único modo para cada projeto atendido.

- **`automation_precheck` (padrão)** — para volume baixo ou moderado, use uma automação agendada com precheck sem IA no PO do projeto, sem bot fixo adicional. Se usar um webhook externo, valide a assinatura ou o segredo compartilhado e limite a frequência dos eventos.
- **`org_watcher_bot`** — para alto volume compartilhado, configure um único bot fixo `Watcher — <Org>` e separe a triagem e o backlog de cada projeto.

Valide o arquivo privado com `node bin/aihaus-studio.mjs observability-validate --config config.json` (ou informe o perfil completo). O comando verifica os blocos individualmente e retorna 0 se válidos ou 2 em caso de erro. Confira em `blocks` o caminho, `enabled` e `mode` de cada bloco declarado, antes da herança. Se esperava um bloco e ele não aparece, confira a grafia de `observability`. A configuração não agenda rotinas nem conecta provedores.

No harness, use o [template do Watcher](templates/souls/watcher.example.md) para consultar a telemetria em somente leitura, classificar o impacto e conferir duplicatas no backlog. O nome `watcher` também identifica o Vigia do Core. Nunca carregue o contrato do Vigia no bot de telemetria. O destino das propostas é `po` (padrão). Em falha crítica de produção, avise imediatamente o PM Global sem esperar triagem do PO. Só sem PM Global configurado, avise o PO para que ele informe o titular. O PO decide sobre a tarefa. O Watcher nunca edita código ou infraestrutura nem encaminha demandas ao SRE Infra, responsável pela infraestrutura.

## Fase 4 — Traduzir para instruções ICM & criar memória em Git

1. Traduza o fluxograma aprovado e valide com o `doctor` autônomo:
   ```bash
   node bin/aihaus-studio.mjs translate-jornada --graph ~/.aihaus-agency/workflow.icm-flow.json --out ~/.aihaus-agency/compiled-icm
   node bin/aihaus-studio.mjs doctor --dir ~/.aihaus-agency/compiled-icm
   ```
2. Para cada organização, inclusive isolada, prepare `.aihaus/orgs/<org>/README.md` a partir de `setup/templates/org-memory.example.md`. Confirme a ficha `.aihaus/config.json` em cada projeto privado.
3. Para cada **projeto piloto**, inicialize a fila nativa (`node bin/aihaus-studio.mjs kanban init --repo <repo>`) se não usar rastreador externo, e crie `.aihaus/memory/roles/<papel>.md` a partir de `setup/templates/role-memory.example.md` para os papéis daquele perfil (3 no Simples, 5 no Padrão, 8 no Complexo).
4. Lembre o Titular da regra de **prune e precedência**: `Core > Org > Projeto > Papel`, teto ~150 linhas por papel, substituição no lugar e Git como fonte única de verdade.

## Fase 5 — Configurar o harness escolhido

Inclua as regras comuns de `core/roles/templates/SOUL.md` do pacote compilado nas instruções dos bots, respeitando os limites de cada papel. Confira a [guarda de disco e limpeza incremental](../docs/ROUTINES-AND-GOVERNANCE.md#guarda-de-disco-e-limpeza-incremental). Na ficha de projeto, configure `min_free_gb` e `max_worktrees` se os padrões de 10 GB e 12 auxiliares não atenderem ao host.

Use um único perfil privado por máquina, fora do Git. Revise [a capacidade do host](../docs/ROUTINES-AND-GOVERNANCE.md#capacidade-do-host) e copie o bloco opcional `host_limits` do exemplo para ajustar os padrões. Confira com `aihaus-studio hold --profile "<perfil.json>" --operation status`. Use `--reserve reviewer` só para revisão somente leitura e `--reserve worker` nos demais casos. Com teste em execução, worker e revisor compartilham uma reserva de 240 s por vez. O worker pode editar em outra worktree. Testes, builds e containers de ambos só rodam pela fila `heavy-run`.

### Melhoria recursiva

Antes de configurar as rotinas do piloto, apresente as quatro partes ao titular e pergunte **“Quais delas você quer ativar?”**

- **Vigia sem IA** verifica cada projeto a cada 10–30 minutos e coleta sinais do host a cada 15 minutos. A verificação inicial leva até 180 segundos. Um alerta aciona um agente com IA.
- **Varredura horária do Otimizador** confere o relatório em leitura e aponta desvios. Às 21h encerra antes da leitura.
- **Melhoria diária do Otimizador** analisa falhas e lições às 21h locais, faz a poda de memórias com `memory-prune` e audita os `SOUL.md` com `soul-audit`.
- **Guias sob demanda** orientam revisões pontuais sem agendamento. No perfil Complexo, sugira o [guia da suíte de testes](../docs/ROUTINES-AND-GOVERNANCE.md#higiene-e-otimização-da-suíte-de-testes).

Registre a escolha por parte. Não ative nada sem resposta do titular. Se ele recusar uma ou todas as partes, siga com o restante do setup. No Orca, mostre os três modelos de `automation_templates` em `adapters/orca/blueprint.json` e agende apenas os aprovados conforme o [guia do piloto](harnesses/orca.md#5-iniciar-o-piloto). Para a diária, prepare a pasta privada de prompts finais para `--spec-dir` ou omita a opção. Siga o [procedimento do Otimizador](templates/souls/optimizer.example.md).

Se o titular escolher o Vigia, aplique a migração a seguir.

Atualize as automações existentes do Vigia de projeto. Troque `watchdog --state-file` por `watchdog --profile "<perfil.json>" --state-file` e mantenha `--precheck` sem `--collect`. Sem perfil ou com perfil inválido, falhas de produção vão ao PM Global e ao SRE. Só um perfil válido sem `needs_you_spoc` encaminha ao PO.

### Configuração por ambiente

Abra o guia específico em `setup/harnesses/` e siga os passos para criar os bots/perfis dedicados, isolamento por worktree, portão humano e rotinas autorizadas **somente do Piloto Ativo**:

- Orca → `setup/harnesses/orca.md`
- Paseo → `setup/harnesses/paseo.md`
- Hermes → `setup/harnesses/hermes.md`
- OpenCode → `setup/harnesses/opencode.md`
- T3 / Claude Code / Codex / CLI → `setup/harnesses/generic-cli.md`

Respeite as [escolhas do titular](#melhoria-recursiva) também nas verificações finais.

## Fase 6 — Verificação final do piloto

Execute e mostre um resumo curto ao Titular:
- `npm test` (todos passando)
- Confirmação do Titular sobre o `vault doctor` da Fase 2 (`healthy` e verificação cifrada concluída).
- `node bin/aihaus-studio.mjs vault check-expiry --days 14` (exit `0` se nada vencendo)
- Confirmar que nenhum segredo, `.env` ou nome privado entrou no repositório boilerplate (`git status -s`).
- Rode uma tarefa trivial de ponta a ponta. Confirme o encaminhamento PM Global → PO, o pacote no topo do prompt de cada worker (C1 papel, C2 organização, C3 projeto, C4 memória do papel no projeto) e **Lições novas** no `worker_done`. Teste também uma consulta de acompanhamento sem acionar workers.
- Se o titular autorizou a varredura ou a diária, confira `optimizer-report` com o perfil e o estado privados. No Orca, consulte `orca search --index-status --json`. Só com `enabled: true` e indexação concluída, localize a tarefa autorizada pelo marcador do piloto conforme o [guia do Orca](harnesses/orca.md). Registre lacunas e confira a primeira auditoria do Otimizador se a diária foi autorizada.
