# Harness Guide: OpenCode

## Mapeamento das 5 primitivas
1. **Agentes customizados:** defina um agente por papel (`po`, `tech_lead`, `dev`, `reviewer`, `qa`, `cybersec`, `sre_infra`, `auditor_infra`, `optimizer`) apontando para os contratos L2 compilados e carregando `.aihaus/memory/roles/<papel>.md`.
2. **Worktree isolada:** crie uma worktree Git separada para cada frente ativa após as 2 Peneiras.
3. **Portão humano:** interrompa a execução apenas da tarefa bloqueada e exiba as 3 opções (recomendada marcada).
4. **Rotinas (Piloto Ativo):** use `cron` (Linux/macOS) ou Task Scheduler (Windows) chamando scripts zero-IA primeiro e invocando o agente em modo não interativo apenas quando houver alerta real ou horário do boletim/Otimizador.
5. **Backup de modelos:** configure modelos primário e alternativos por agente seguindo `~/.aihaus-agency/model-hierarchy.json`. Se a cota esgotar em papel `critical`, não rebaixe o esforço — alerte o Titular.

## Vault local no OpenCode
- Use apenas `vault list` e `vault check-expiry` dentro do agente. Injete valores reais via variáveis de ambiente no script wrapper do host.
