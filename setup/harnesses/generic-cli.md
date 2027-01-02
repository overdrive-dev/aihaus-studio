# Harness Guide: T3 / Claude Code / Codex / CLI Genérica

## Mapeamento das 5 primitivas
1. **Contratos por papel:** mantenha `AGENTS.md` (ou `CLAUDE.md` apontando para `@./AGENTS.md`) carregando o L0 compilado em `~/.aihaus-agency/compiled-icm/`, a memória da Org (`.aihaus/orgs/<org>/`) e a memória do papel (`.aihaus/memory/roles/<papel>.md`).
2. **Worktree isolada:** após a [guarda de disco e de worktrees](../../docs/ROUTINES-AND-GOVERNANCE.md#guarda-de-disco-e-limpeza-incremental), rode
   ```bash
   git worktree add ../wt-<run-id> -b aihaus/<run-id> origin/main
   ```
   Use uma worktree por frente, compartilhada em leitura pelos revisores. Ao fim de cada rodada, encerre os terminais concluídos do alvo antes de seguir `core/workflows/p02.md` para limpar as auxiliares ociosas com recibo.
3. **Portão humano** — siga o [fluxo de dúvidas](../../docs/ROUTINES-AND-GOVERNANCE.md#fluxo-de-dúvidas). Só o PM Global apresenta 3 opções ao titular, inclusive em produção e mudanças do Core. Só sem PM Global configurado, PO ou SRE assume o contato. Pause apenas a tarefa dependente.
4. **Rotinas do piloto**. Cadastre apenas as rotinas que o titular escolheu na [melhoria recursiva](../SETUP-WITH-LLM.md#melhoria-recursiva) e no piloto. Use `cron` ou Task Scheduler.
   - Vigia (10–30 min): script zero-IA primeiro; só acorda a CLI se houver anomalia.
   - PM Global diário às 18h e Vigia do host a cada 15 min.
   - Otimizador com Varredura Horária e Melhoria Recursiva Diária às 21h. Às 21h faça só a diária, se autorizada, incluindo a poda de memórias e `soul-audit` sem IA.
   - *(Fase 2)* `node bin/aihaus-studio.mjs vault check-expiry --days 14`.
5. **Backup de modelos:** quando a CLI usar um único provedor por sessão, envolva o disparo em um script wrapper que lê `~/.aihaus-agency/model-hierarchy.json`: ao detectar erro de cota (`quota_exhausted`), troca para o próximo provedor autorizado respeitando o piso `critical/xhigh` e retorna à posição `1` quando normalizar.

## Vigia do host

Se o titular escolheu o Vigia, agende uma única [coleta por host](../../docs/ROUTINES-AND-GOVERNANCE.md#coleta-do-vigia) a cada 15 min, com timeout de 180 s. Execute `aihaus-studio watchdog --collect --profile "<perfil.json>" --state-file "<privado>/watchdog-state.json" --precheck`. Somente a saída 0 deve acordar o agente para ler `last_alerts`. Sem Orca, os sinais do host continuam disponíveis. Deixe `--collect` fora dos Vigias por projeto.

## Vault local na CLI
- Nunca leia `~/.aihaus-vault/vault.enc.json` com o agente.
- Injete apenas o necessário no comando autorizado:
  ```bash
  # Somente na sessão do Titular/host:
  export MY_TOKEN="$(node bin/aihaus-studio.mjs vault get --ref vault://org/atlas/api-key | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.value)")"
  ```
