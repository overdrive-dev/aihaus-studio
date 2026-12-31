# Harness Guide: Paseo

## Mapeamento das 5 primitivas
1. **Perfis / Agentes:** crie agentes nomeados por `<Papel> — <Projeto>` e `<Papel Horizontal> — <Org>`, apontando o system prompt para o contrato L2 em `~/.aihaus-agency/compiled-icm/core/roles/<papel>.md` + `.aihaus/memory/roles/<papel>.md`.
2. **Workspaces isolados:** após as 2 Peneiras, aplique a [guarda de disco](../../docs/ROUTINES-AND-GOVERNANCE.md#guarda-de-disco-e-limpeza-incremental) antes da criação e das operações pesadas. Use uma worktree por frente, compartilhada em leitura pelos revisores. Encerre os terminais concluídos do alvo antes do `p02`.
3. **Portão humano:** pause somente a tarefa afetada e solicite aprovação explícita com 3 opções claras (recomendada primeiro). Siga as [decisões reservadas](../../docs/ROUTINES-AND-GOVERNANCE.md#autonomia-e-evolução-do-core), inclusive produção e mudanças no Core (C1).
4. **Rotinas (Piloto Ativo):** cadastre schedules/heartbeats para:
   - `PM Global` (1x/dia, 18h)
   - `Vigia` (10–30 min, executando script zero-IA antes de acordar modelo)
   - Vigia do host a cada 15 min, Varredura Horária do Otimizador e Melhoria Recursiva Diária às 21h. Às 21h faça só a diária, incluindo a poda zero-IA da memória.
5. **Backup de modelos:** use o seletor/fallback de provedor do Paseo seguindo a ordem `1 → 2 → 3` de `~/.aihaus-agency/model-hierarchy.json`. Se um papel crítico ficar sem opção `critical/xhigh`, pare e solicite decisão.

## Vigia do host

Agende uma única [coleta por host](../../docs/ROUTINES-AND-GOVERNANCE.md#coleta-do-vigia) a cada 15 min, com timeout de 180 s. Execute `aihaus-studio watchdog --collect --profile "<perfil.json>" --state-file "<privado>/watchdog-state.json" --precheck`. Somente a saída 0 deve acordar o agente para ler `last_alerts`. Sem Orca, os sinais do host continuam disponíveis. Deixe `--collect` fora dos Vigias por projeto.

## Vault local no Paseo
- Exponha aos agentes somente metadados (`vault list` / `vault check-expiry`). Injeção de segredos ocorre somente no ambiente do host fora do chat.
