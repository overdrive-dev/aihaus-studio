# Setup with LLM — Monte sua própria Software House

Este guia foi escrito para ser executado por **qualquer agente de código LLM** (Orca, Paseo, Hermes, OpenCode, T3, Claude Code, Codex ou CLI equivalente). Ele conduz você passo a passo para transformar este boilerplate neutro na **sua** software house local.

## Prompt pronto (copie e cole no seu agente)

```text
Leia setup/SETUP-WITH-LLM.md e setup/CHECKLIST.md neste repositório e execute o setup guiado da minha software house. Faça uma fase por vez, me faça as perguntas da Fase 1 antes de gerar arquivos personalizados, mantenha este repositório limpo (meus dados reais ficam fora do Git) e NUNCA peça nem grave senhas, tokens ou chaves em claro no chat ou em arquivos Markdown.
```

---

## Regras invioláveis para o agente executor

1. **Nunca peça nem imprima segredos em claro** (senhas, tokens, API keys, passphrase do vault). O Titular digita/exporta localmente na própria máquina.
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
4. **Modelos e backup por cota:** quais provedores/contas autorizados você possui (sem custo extra) para montar a cadeia **`1 (primário) → 2 (backup 1) → 3 (backup 2)`** respeitando diversidade de provedor e piso crítico (`critical/xhigh`)?
5. **Segredos:** quais integrações exigem chaves/tokens (ex.: provedores LLM, Git, cloud/VPS, tracker, SMTP)? Peça apenas os **nomes das referências** (`vault://<scope>/<namespace>/<key>`), **nunca os valores**.

## Fase 2 — Inicializar o Vault local cifrado (Titular executa os segredos)

Instrua o Titular a rodar **no próprio terminal** (não cole a passphrase no chat!):

```bash
# Definir a senha mestra só na sessão atual do terminal
# macOS/Linux:
export AIHAUS_VAULT_PASSPHRASE="coloque-uma-senha-forte-aqui"
node bin/aihaus-studio.mjs vault init

# Registrar cada referência listada na Fase 1 (exemplo):
export AIHAUS_SECRET_VALUE="coloque-o-valor-real-aqui"
node bin/aihaus-studio.mjs vault set --ref vault://global/llm/provider-a --kind api_key --env PROVIDER_A_API_KEY --expires 2027-06-01
unset AIHAUS_SECRET_VALUE
```

*(No Windows/PowerShell, use `$env:AIHAUS_VAULT_PASSPHRASE` e `Remove-Item Env:AIHAUS_SECRET_VALUE` ao final.)*

Depois que o Titular confirmar, o agente pode validar apenas os metadados (zero acesso a valores):
```bash
node bin/aihaus-studio.mjs vault list
node bin/aihaus-studio.mjs vault check-expiry --days 14
node bin/aihaus-studio.mjs vault doctor
```

## Fase 3 — Gerar perfil privado da agência & fluxograma personalizado

1. Copie `setup/templates/agency-profile.example.json` para `~/.aihaus-agency/agency-profile.json` e preencha com as respostas da Fase 1.
2. Copie `setup/templates/model-hierarchy.example.json` para `~/.aihaus-agency/model-hierarchy.json` e preencha com os provedores/modelos reais autorizados (mantendo o piso `critical/xhigh` nos papéis críticos).
3. Copie `setup/templates/vault-refs.example.json` para `~/.aihaus-agency/vault-refs.json` contendo apenas URIs `vault://`, nomes de variáveis e prazos (zero segredos).
4. Gere uma cópia local do workflow (`~/.aihaus-agency/workflow.icm-flow.json`) com os presets das organizações reais do Titular e gere o HTML visual:
   ```bash
   node bin/aihaus-studio.mjs build-flowchart --graph ~/.aihaus-agency/workflow.icm-flow.json --out ~/.aihaus-agency/workflow.html
   ```
5. Peça ao Titular para abrir `~/.aihaus-agency/workflow.html` e confirmar se alguma etapa, rotina ou critério precisa de ajuste.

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

No harness, use o [template do Watcher](templates/souls/watcher.example.md) para consultar a telemetria em somente leitura, classificar o impacto e conferir duplicatas no backlog. O nome `watcher` também identifica o Vigia do Core. Nunca carregue o contrato do Vigia no bot de telemetria. O único destino é `po` (padrão). O PO decide sobre a tarefa. O Watcher nunca edita código ou infraestrutura nem encaminha demandas ao SRE Infra, responsável pela infraestrutura.

## Fase 4 — Traduzir para instruções ICM & criar memória em Git

1. Traduza o fluxograma aprovado e valide com o `doctor` autônomo:
   ```bash
   node bin/aihaus-studio.mjs translate-jornada --graph ~/.aihaus-agency/workflow.icm-flow.json --out ~/.aihaus-agency/compiled-icm
   node bin/aihaus-studio.mjs doctor --dir ~/.aihaus-agency/compiled-icm
   ```
2. Para cada **organização multi-projeto**, crie `.aihaus/orgs/<org>/README.md` a partir de `setup/templates/org-memory.example.md`.
3. Para cada **projeto piloto**, inicialize a fila nativa (`node bin/aihaus-studio.mjs kanban init --repo <repo>`) se não usar rastreador externo, e crie `.aihaus/memory/roles/<papel>.md` a partir de `setup/templates/role-memory.example.md` para os papéis daquele perfil (3 no Simples, 5 no Padrão, 8 no Complexo).
4. Lembre o Titular da regra de **prune e precedência**: `Core > Org > Projeto > Papel`, teto ~150 linhas por papel, substituição no lugar e Git como fonte única de verdade.

## Fase 5 — Configurar o harness escolhido

Abra o guia específico em `setup/harnesses/` e siga os passos para criar os bots/perfis dedicados, isolamento por worktree, portão humano e rotinas **somente do Piloto Ativo**:

- Orca → `setup/harnesses/orca.md`
- Paseo → `setup/harnesses/paseo.md`
- Hermes → `setup/harnesses/hermes.md`
- OpenCode → `setup/harnesses/opencode.md`
- T3 / Claude Code / Codex / CLI → `setup/harnesses/generic-cli.md`

## Fase 6 — Verificação final do piloto

Execute e mostre um resumo curto ao Titular:
- `npm test` (todos passando)
- `node bin/aihaus-studio.mjs vault doctor` (`status: "healthy"`)
- `node bin/aihaus-studio.mjs vault check-expiry --days 14` (exit `0` se nada vencendo)
- Confirmar que nenhum segredo, `.env` ou nome privado entrou no repositório boilerplate (`git status -s`).
- Rodar 1 tarefa trivial de teste ponta a ponta (ex.: ajuste de texto na Via Rápida) e 1 consulta de acompanhamento (sem gastar workers) para validar o piloto.
