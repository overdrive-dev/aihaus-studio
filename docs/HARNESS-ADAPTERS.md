# Adaptadores por Harness

O blueprint do **AIHAUS Studio** é agnóstico de ferramenta. Qualquer harness precisa mapear apenas **5 primitivas**:

1. **Perfis / Bots dedicados** (1 por papel-no-projeto + horizontais por organização)
2. **Isolamento por tarefa** (chat separado + Git worktree dedicada)
3. **Portão humano** pelo [fluxo de dúvidas](ROUTINES-AND-GOVERNANCE.md#fluxo-de-dúvidas) do PM Global (card `Needs you` ou pergunta estruturada com 3 opções)
4. **Automações agendadas** (preferencialmente com precheck zero-IA)
5. **Política de modelos** (cadeia `1 → 2 → 3` com proteção de piso crítico)

## Matriz rápida

| Harness | Bots / Perfis | Worktree isolada | Portão humano | Rotinas 0-IA | Guia |
| --- | --- | --- | --- | --- | --- |
| **Orca** | Bots duráveis + subagentes | `orca worktree create` | Card `Needs you` nativo | `orca automations --precheck` | [orca.md](../setup/harnesses/orca.md) |
| **Paseo** | Perfis/agentes por projeto | Workspaces isolados | Aprovação/pergunta na UI | Schedules / heartbeats | [paseo.md](../setup/harnesses/paseo.md) |
| **Hermes** | Perfis/agentes nomeados | Git worktree + cwd isolado | Pergunta estruturada | Cron/scheduler com script prévio | [hermes.md](../setup/harnesses/hermes.md) |
| **OpenCode** | Agents customizados por papel | Git worktree dedicada | Confirmação no terminal/UI | Cron do SO + script wrapper | [opencode.md](../setup/harnesses/opencode.md) |
| **T3 / Claude Code / Codex / CLI** | System prompt + contrato L2 | `git worktree add` | Pergunta no chat/issue | Cron / Task Scheduler + wrapper | [generic-cli.md](../setup/harnesses/generic-cli.md) |

Veja o protocolo completo de ativação em [setup/SETUP-WITH-LLM.md](../setup/SETUP-WITH-LLM.md).
