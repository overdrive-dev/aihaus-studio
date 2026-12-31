# Harness Guide: Hermes

## Mapeamento das 5 primitivas
1. **Perfis por papel:** registre um perfil por papel-no-projeto (`dev-<proj>`, `po-<proj>`, `rev-<proj>`) e horizontais (`sre-<org>`, `auditor-<org>`), carregando L0 → `core/CONTEXT.md` → L2 → `.aihaus/orgs/<org>/` → `.aihaus/memory/roles/<papel>.md`.
2. **Worktree isolada:** aplique a [guarda de disco](../../docs/ROUTINES-AND-GOVERNANCE.md#guarda-de-disco-e-limpeza-incremental) antes de `git worktree add` e antes de instalar dependências, compilar ou executar qualquer teste. Use uma worktree por frente, compartilhada em leitura pelos revisores. Encerre os terminais concluídos do alvo antes do `p02`.
3. **Portão humano** — siga o [fluxo de dúvidas](../../docs/ROUTINES-AND-GOVERNANCE.md#fluxo-de-dúvidas). Só o PM Global apresenta 3 opções ao titular, inclusive em produção e mudanças do Core. Só sem PM Global configurado, PO ou SRE assume o contato. Pause apenas a tarefa dependente.
4. **Rotinas (Piloto Ativo):** use o scheduler local ou cron do SO chamando primeiro o script determinístico zero-IA (ex.: watchdog e `vault check-expiry --days 14`); acorde o modelo somente quando houver saída acionável.
5. **Backup de modelos:** configure o roteador/fallback de APIs com a cadeia `1 → 2 → 3` de `~/.aihaus-agency/model-hierarchy.json` e bloqueio de piso crítico.

## Vigia do host

Agende uma única [coleta por host](../../docs/ROUTINES-AND-GOVERNANCE.md#coleta-do-vigia) a cada 15 min, com timeout de 180 s. Execute `aihaus-studio watchdog --collect --profile "<perfil.json>" --state-file "<privado>/watchdog-state.json" --precheck`. Somente a saída 0 deve acordar o agente para ler `last_alerts`. Sem Orca, os sinais do host continuam disponíveis. Deixe `--collect` fora dos Vigias por projeto.

## Vault local no Hermes
- Nunca armazene valores do Vault dentro dos arquivos de memória do agente; mantenha apenas referências `vault://`.
