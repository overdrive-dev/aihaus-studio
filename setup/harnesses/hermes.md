# Harness Guide: Hermes

## Mapeamento das 5 primitivas
1. **Perfis por papel:** registre um perfil por papel-no-projeto (`dev-<proj>`, `po-<proj>`, `rev-<proj>`) e horizontais (`sre-<org>`, `auditor-<org>`), carregando L0 → `core/CONTEXT.md` → L2 → `.aihaus/orgs/<org>/` → `.aihaus/memory/roles/<papel>.md`.
2. **Worktree isolada:** execute cada tarefa de código em `git worktree add` dedicada (nunca na branch principal).
3. **Portão humano:** use confirmação estruturada (3 opções) para Peneira 2, cancelamento e conflitos de memória.
4. **Rotinas (Piloto Ativo):** use o scheduler local ou cron do SO chamando primeiro o script determinístico zero-IA (ex.: watchdog e `vault check-expiry --days 14`); acorde o modelo somente quando houver saída acionável.
5. **Backup de modelos:** configure o roteador/fallback de APIs com a cadeia `1 → 2 → 3` de `~/.aihaus-agency/model-hierarchy.json` e bloqueio de piso crítico.

## Vault local no Hermes
- Nunca armazene valores do Vault dentro dos arquivos de memória do agente; mantenha apenas referências `vault://`.
