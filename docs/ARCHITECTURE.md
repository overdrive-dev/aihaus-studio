# Arquitetura em 4 Camadas & Governança de Memória

O **AIHAUS Studio** usa a **Organização** como unidade principal de agrupamento, mantendo o núcleo de regras (`core/`) 100% agnóstico.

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

## Perfis de projeto

| Perfil | Ambientes | Faixas de risco | Revisão | Bots dedicados | Entrega |
| --- | --- | --- | --- | --- | --- |
| **Simples** | 1 ambiente | Não se aplica | Via Rápida ou 1 revisor *(3/3 se gatilho)* | ~3 bots | Direta após limpeza |
| **Padrão** | Homolog + Prod | Comum vs sensível | Via Rápida / 1 / 3 | ~5 bots | Homologação obrigatória |
| **Complexo** | Dev + Homolog + Prod | Faixas 1, 2 e 3 + pré-análise em 2/3 | Via Rápida / 1 / 3 | ~8 bots | Lotes com conferência |

## Precedência, Prune e Regras Sobrescritas

- **Fonte única no Git:** `.aihaus/memory/roles/<papel>.md` e `.aihaus/orgs/<org>/` são canônicos; a memória do bot apenas espelha o Markdown.
- **Metadados mínimos por item:** `ID` curto, `origem` (arquivo/commit ou decisão do Titular) e `tipo` (`permanente` ou `temporária` com prazo/evento).
- **Precedência:** **`Core (C1) > Organização (C2) > Projeto (C3) > Papel (C4)`**. Travas do Core são invioláveis; `override` explícito só vale para campos configuráveis declarados.
- **Substituição no lugar:** quando uma regra muda, edita-se o item existente (o Git guarda o histórico) em vez de empilhar contradições datadas.
- **Prune em 2 tempos (`aihaus-studio memory-prune`):**
  1. Checagem sem IA aponta arquivo **>150 linhas**, referências **`stale`** (arquivo mudou ou sumiu), exceções vencidas e duplicatas já promovidas para Org ou Core.
  2. O **Otimizador** propõe a poda/compactação e ressincroniza o espelho do bot; contradição real entre regras abre card **`Needs you`** para o Titular decidir.
