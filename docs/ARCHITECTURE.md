# Arquitetura em 4 Camadas & Governança de Memória

O **AIHAUS Studio** usa a **Organização** como unidade principal de agrupamento, mantendo o núcleo de regras (`core/`) 100% agnóstico.

## Convenção de instruções em arquivos

Os níveis L0 a L4 organizam a leitura. As camadas C1 a C4 indicam a quem a regra se aplica. Leia apenas o que a tarefa pede.

- **L0** é o roteador na raiz. Abra o índice do núcleo.
- **L1** é o `CONTEXT.md`. Siga a rota do papel ou da tarefa.
- **L2** é o contrato de até 500 tokens. Descreva entradas, ações e saídas.
- **L3** traz o detalhe sob demanda. Para um guia com várias etapas, use arquivos numerados e abra um por vez, em ordem.
- **L4** guarda estado e recibos em disco, na área privada do projeto. Não os grave em nenhum repositório. Ao terminar uma etapa, grave o resultado parcial, a evidência e o próximo passo. Assim outra pessoa pode conferir o trabalho e retomá-lo.

Em instruções novas, aponte só para o próximo nível. O índice também oferece acesso direto a políticas L3. Há referências entre contratos ou entre políticas. O compilador gera instruções, e quem executa a tarefa grava L4.

Crie um contrato se a tarefa tiver entrada e saída próprias. Junte uma regra curta ao arquivo que já orienta a mesma decisão. Divida o conteúdo quando houver etapas independentes ou o contrato ultrapassar o limite. Aponte para a regra existente em vez de copiá-la.

Exemplo de organização após a instalação

```
AGENTS.md
core/
  CONTEXT.md
  workflows/revisao.md
  governance/etapas-revisao-01.md
  governance/etapas-revisao-02.md
```

Em L4, guarde `revisao/<id>/01.md` e `revisao/<id>/02.md` na pasta privada de cada revisão.

## As 4 camadas

1. **Camada 1 — Core Agnóstico (`core/`)**
   - Regras universais de trabalho, papéis genéricos, travas de segurança (Anti-Chute, limpeza obrigatória, Tribunal em área sensível) e prefixo padrão **`:AIH`**.
   - **Zero** nomes de organizações, clientes, projetos ou credenciais.
2. **Camada 2 — Organização (`.aihaus/orgs/<org>/`)**
   - **Multi-projeto com agentes horizontais:** projetos irmãos compartilham regras, infraestrutura e bots horizontais (como **SRE Infra** e **Auditor Infra**).
   - **Isolada:** sem agentes horizontais; tudo fica contido no próprio repositório.
3. **Camada 3 — Projeto (`.aihaus/`)**
   - Perfil (`Simples`, `Padrão`, `Complexo`), fila (`native` ou externa), ambientes, caminhos sensíveis e stack.
4. **Camada 4 — Memória do Papel no Projeto (`.aihaus/memory/roles/<papel>.md`)**
   - Armadilhas, comandos de teste e lições daquele cargo naquele código, espelhadas no bot dedicado (chat e pasta/worktree isolados por tarefa).

> **Segredos** nunca entram em nenhuma das 4 camadas Git — eles ficam isolados no [Vault local cifrado](VAULT.md).

### Pacote obrigatório de contexto (4 camadas) em workers efêmeros

Como workers efêmeros (`Dev`, `Revisor`, `QA`, `CyberSec`, `Auditor Infra RO`) nascem com sessão limpa por tarefa, o `PO` ou `SRE` responsável deve exigir no topo do prompt de **todo** worker a leitura explícita de:

1. **C1 — Core do Papel:** `core/roles/<papel>.md` (+ política de governança aplicável, ex.: `core/governance/perfis-e-auto-melhoria.md` ou `core/governance/infra-squad.md`);
2. **C2 — Organização:** `.aihaus/orgs/<org>/README.md`;
3. **C3 — Projeto:** configuração do projeto (`config.json` / `.aihaus/` da worktree);
4. **C4 — Memória do Papel no Projeto:** `.aihaus/memory/roles/<papel>.md`.

No fechamento (`worker_done`), todo worker devolve uma seção curta **`Lições novas para memória do papel`** (ou `"Nenhuma"`), para que o `PO` / **Otimizador** promova aprendizados em C4/C2 sem que revisores somente leitura editem memórias diretamente.

**Antes de cada disparo**, salve o prompt final e execute `aihaus-studio spec-check --spec-file prompt.md`. Só dispare com saída 0. Use uma linha por camada com o rótulo e um caminho concreto, por exemplo:

```text
Leia antes de iniciar:
C1 — Core do Papel: core/roles/dev.md
C2 — Organização: org/regras.md
C3 — Projeto: config.json
C4 — Memória do Papel: memoria/roles/dev.md

No worker_done inclua a seção Lições novas para memória do papel (ou Nenhuma).
```

O comando aceita `/` e `\` e verifica a sintaxe sem abrir os arquivos apontados. Mantenha `worker_done` e `Lições novas` no mesmo bloco do fechamento. O JSON lista `found` e `missing`. Itens ausentes, prompt vazio ou erro de leitura bloqueiam o disparo com saída 2.

## Estado local do host

O bloco `host_limits` do perfil privado vale para a máquina inteira. Todos os projetos do host compartilham o mesmo `host-state.json`, fora do Git. Ele guarda amostras, reservas, a fila `heavy` de `testQueue` e os holds. O arquivo pode identificar processos, caminhos e sessões. Mantenha-o separado do estado do Vigia.

A [guarda do host](ROUTINES-AND-GOVERNANCE.md#capacidade-do-host) reaproveita a guarda de disco e o inventário Git. A espera de medição ocorre fora da trava. Sob a trava, o próximo comando verifica os holds, soma as reservas recentes e registra a própria admissão por escrita atômica. A capacidade do host é independente do teto de worktrees por repositório e das vagas do kanban.

## Perfis de projeto

| Perfil | Ambientes | Faixas de risco | Revisão | Bots dedicados | Entrega |
| --- | --- | --- | --- | --- | --- |
| **Simples** | 1 ambiente | Não se aplica | 1 revisor independente. Com gatilho, exige Tribunal 3/3 | ~3 bots | Sem lote, com aval para produção |
| **Padrão** | Homologação + Produção | Só comum vs. sensível | Comum: 1 · Sensível: 3 | ~5 bots | Homologação obrigatória |
| **Complexo** | Dev + Homologação + Produção | Faixas 1, 2 e 3 + pré-análise em 2/3 | 3 revisores independentes. Admite Via Rápida | ~8 bots | Lotes com conferência de pacote |

Ambiente único, branch que publica automaticamente ou destino com usuários ou dados reais conta como produção. Na dúvida, exija `Needs you`.

Siga o [fluxo de dúvidas](ROUTINES-AND-GOVERNANCE.md#fluxo-de-dúvidas) também nas rotinas e no Squad Infra. O Auditor consulta o SRE. O PM Global centraliza as perguntas ao titular e repassa a resposta com referência.

A autonomia de memória exclui a ficha. Mudar `autonomy_policy`, `needs_you_spoc`, perfil, ambientes, caminhos sensíveis ou gates exige `Needs you`.

## Precedência, Prune e Regras Sobrescritas

- **Fonte única no Git:** `.aihaus/memory/roles/<papel>.md` e `.aihaus/orgs/<org>/` são canônicos; a memória do bot apenas espelha o Markdown.
- **Metadados mínimos por item:** `ID` curto, `origem` (arquivo/commit ou decisão do Titular) e `tipo` (`permanente` ou `temporária` com prazo/evento).
- **Precedência:** **`Core (C1) > Organização (C2) > Projeto (C3) > Papel (C4)`**. Travas do Core são invioláveis; `override` explícito só vale para campos configuráveis declarados.
- **Substituição no lugar:** quando uma regra muda, edita-se o item existente (o Git guarda o histórico) em vez de empilhar contradições datadas.
- **Prune em 2 tempos (`aihaus-studio memory-prune`):**
  1. Checagem sem IA aponta arquivo **>150 linhas**, referências **`stale`** (arquivo mudou ou sumiu), exceções vencidas e duplicatas já promovidas para Org ou Core.
  2. O **Otimizador** faz a poda em C2/C3/C4 sem conflito, registra o resultado e ressincroniza o espelho do bot. Encaminhe contradições reais ao PM Global para decisão do titular.

## Squad de Infraestrutura (SRE + Auditor) — Como os projetos acionam

Além das rotinas periódicas da Fase 2, projetos podem acionar o **Squad Infra** da própria Organização **sob demanda** sempre que uma tarefa exige migração de banco, servidor/Docker, Cloud/IAM, variáveis de ambiente, SSL ou storage:

- **Dois modos por Organização (`infra_mode`):**
  - **Ativo + Sob Demanda (`active_plus_on_demand`):** indicado para VPS compartilhada (rotinas diárias de saúde/SSL/backup cifrado + atendimento imediato a projetos).
  - **100% Sob Demanda em repouso (`on_demand_sleep`):** indicado para Cloud gerenciada — custo ocioso zero, acordando apenas quando um projeto solicita execução ou auditoria.
- **Separação estrita e cofres isolados:** **SRE Infra** executa e reverte (`vault://org/<org>/sre-*`); **Auditor Infra** atua somente leitura (`vault://org/<org>/auditor-ro`). Nenhum dos dois edita código de produto, e uma Organização nunca acessa recursos ou credenciais de outra.
- O Release Manager encaminha dúvidas ao PM Global em todos os perfis.
- **Topologia enxuta (bots fixos × workers efêmeros):**
  - **Bots fixos:** apenas coordenação (`PM Global`, `Otimizador`, `PO` por projeto ativo) e **`SRE Infra`** nas organizações com infra compartilhada (VPS/Cloud).
  - **Workers efêmeros (sessão limpa por tarefa/intervenção):** `Tech Lead`, `Dev`, `Revisor`, `QA`, `CyberSec` e **sempre o `Auditor Infra (RO)`** (que nasce limpo sob demanda com `orgs/<org>/README.md` + `infra-squad.md` + `vault://org/<org>/auditor-ro`, garantindo independência máxima sem bot fixo ocioso).
- **Deploy contínuo sem congelar a fila:** mudanças sobem por prontidão (sem janelas fixas), e nenhuma migração ou dependência congela branch/fila por mais de **2 horas**.
- **[Ensaio local e isolamento em CI](ROUTINES-AND-GOVERNANCE.md#ensaio-local-e-isolamento-em-ci).** O SRE valida as mudanças antes do primeiro disparo remoto. O Auditor confere a validação e o isolamento do código de PR.
- **Gradação por ambiente (anti-deadlock):**
  - **Dev e Homolog** seguem a [política de autonomia](ROUTINES-AND-GOVERNANCE.md#autonomia-e-evolução-do-core). O Auditor acompanha **em paralelo sem bloquear o início**, com veto **`STOP`** exclusivo nos **4 riscos reais** (perda de dado, vazamento segredo/PII, impacto em produção/vizinho ou §4 sem Titular).
  - **Produção** exige **1 único GO consolidado do Titular** em **`Needs you`** (3 opções) e **1 conferência final** depois. Dentro do escopo aprovado, execute migração aditiva segura (validada em homologação, snapshot, timeouts curtos, sem pausar API) e ajuste operacional reversível de baixo risco (PM Global + Auditor RO). Consolide ações destrutivas, novos acessos externos e demais reservas §4 no **Pacote Único de Acessos** antes do GO.
- **Dívida pré-existente & teto documental:** dívida antiga nunca emite `NO-GO` — vira **`GO com ressalvas` + `Backlog sugerido`** para o PO. Cada intervenção gera no máximo **2 documentos** (`1 Checklist de Execução` + `1 Recibo Final consolidado`).
