# Harness Guide: Paseo

## Mapeamento das 5 primitivas
1. **Perfis / Agentes:** crie agentes nomeados por `<Papel> — <Projeto>` e `<Papel Horizontal> — <Org>`, apontando o system prompt para o contrato L2 em `~/.aihaus-agency/compiled-icm/core/roles/<papel>.md` + `.aihaus/memory/roles/<papel>.md`.
2. **Workspaces isolados:** após as 2 Peneiras, aplique a [guarda de disco](../../docs/ROUTINES-AND-GOVERNANCE.md#guarda-de-disco-e-limpeza-incremental) antes da criação e antes de instalar dependências, compilar ou executar qualquer teste. Use uma worktree por frente, compartilhada em leitura pelos revisores. Encerre os terminais concluídos do alvo antes do `p02`.
3. **Portão humano** — siga o [fluxo de dúvidas](../../docs/ROUTINES-AND-GOVERNANCE.md#fluxo-de-dúvidas). Só o PM Global apresenta 3 opções ao titular, inclusive em produção e mudanças do Core. Só sem PM Global configurado, PO ou SRE assume o contato. Pause apenas a tarefa dependente.
4. **Rotinas do piloto**. Cadastre apenas as rotinas que o titular escolheu na [melhoria recursiva](../SETUP-WITH-LLM.md#melhoria-recursiva) e no piloto. Use os agendamentos do Paseo (schedules/heartbeats).
   - `PM Global` (1x/dia, 18h)
   - `Vigia` (10–30 min, executando script zero-IA antes de acordar modelo)
   - Vigia do host a cada 15 min, Varredura Horária do Otimizador e Melhoria Recursiva Diária às 21h. Às 21h faça só a diária, se autorizada, incluindo a poda de memórias e `soul-audit` sem IA.
5. **Backup de modelos:** use o seletor/fallback de provedor do Paseo seguindo a ordem `1 → 2 → 3` de `~/.aihaus-agency/model-hierarchy.json`. Se um papel crítico ficar sem opção `critical/xhigh`, pare e siga o fluxo de dúvidas.

## Vigia do host

Se o titular escolheu o Vigia, agende uma única [coleta por host](../../docs/ROUTINES-AND-GOVERNANCE.md#coleta-do-vigia) a cada 15 min, com timeout de 180 s. Execute `aihaus-studio watchdog --collect --profile "<perfil.json>" --state-file "<privado>/watchdog-state.json" --precheck`. Somente a saída 0 deve acordar o agente para ler `last_alerts`. Sem Orca, os sinais do host continuam disponíveis. Deixe `--collect` fora dos Vigias por projeto.

## Vault local no Paseo
- Exponha aos agentes somente metadados (`vault list` / `vault check-expiry`). Injeção de segredos ocorre somente no ambiente do host fora do chat.
