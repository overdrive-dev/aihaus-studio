# Harness Guide: OpenCode

## Mapeamento das 5 primitivas
1. **Agentes customizados:** defina um agente por papel (`po`, `tech_lead`, `dev`, `reviewer`, `qa`, `cybersec`, `sre_infra`, `auditor_infra`, `optimizer`) apontando para os contratos L2 compilados e carregando `.aihaus/memory/roles/<papel>.md`.
2. **Worktree isolada:** após as 2 Peneiras, aplique a [guarda de disco](../../docs/ROUTINES-AND-GOVERNANCE.md#guarda-de-disco-e-limpeza-incremental) antes da criação e das operações pesadas. Use uma worktree por frente, compartilhada em leitura pelos revisores. Encerre os terminais concluídos do alvo antes do `p02`.
3. **Portão humano:** interrompa a execução apenas da tarefa bloqueada e exiba as 3 opções (recomendada marcada). Siga as [decisões reservadas](../../docs/ROUTINES-AND-GOVERNANCE.md#autonomia-e-evolução-do-core), inclusive produção e mudanças no Core (C1).
4. **Rotinas (Piloto Ativo):** use `cron` (Linux/macOS) ou Task Scheduler (Windows) chamando scripts zero-IA primeiro e invocando o agente em modo não interativo apenas quando houver alerta real ou horário do boletim/Otimizador.
5. **Backup de modelos:** configure modelos primário e alternativos por agente seguindo `~/.aihaus-agency/model-hierarchy.json`. Se a cota esgotar em papel `critical`, não rebaixe o esforço — alerte o Titular.

## Vigia do host

Agende uma única [coleta por host](../../docs/ROUTINES-AND-GOVERNANCE.md#coleta-do-vigia) a cada 15 min, com timeout de 180 s. Execute `aihaus-studio watchdog --collect --profile "<perfil.json>" --state-file "<privado>/watchdog-state.json" --precheck`. Somente a saída 0 deve acordar o agente para ler `last_alerts`. Sem Orca, os sinais do host continuam disponíveis. Deixe `--collect` fora dos Vigias por projeto.

## Papel opcional de observabilidade
Use o [papel `watcher`](../templates/souls/watcher.example.md) no PO com precheck sem IA. Crie um agente dedicado por organização somente se a observabilidade estiver habilitada em `org_watcher_bot`.

## Vault local no OpenCode
- Use apenas `vault list` e `vault check-expiry` dentro do agente. Injete valores reais via variáveis de ambiente no script wrapper do host.
