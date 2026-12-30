# Harness Guide: Paseo

## Mapeamento das 5 primitivas
1. **Perfis / Agentes:** crie agentes nomeados por `<Papel> — <Projeto>` e `<Papel Horizontal> — <Org>`, apontando o system prompt para o contrato L2 em `~/.aihaus-agency/compiled-icm/core/roles/<papel>.md` + `.aihaus/memory/roles/<papel>.md`.
2. **Workspaces isolados:** abra um workspace/branch dedicado por tarefa após as 2 Peneiras.
3. **Portão humano:** pause somente a tarefa afetada e solicite aprovação explícita com 3 opções claras (recomendada primeiro).
4. **Rotinas (Piloto Ativo):** cadastre schedules/heartbeats para:
   - `PM Global` (1x/dia, 18h)
   - `Vigia` (10–30 min, executando script zero-IA antes de acordar modelo)
   - `Otimizador` (1x/dia, incluindo prune zero-IA da memória)
5. **Backup de modelos:** use o seletor/fallback de provedor do Paseo seguindo a ordem `1 → 2 → 3` de `~/.aihaus-agency/model-hierarchy.json`. Se um papel crítico ficar sem opção `critical/xhigh`, pare e solicite decisão.

## Vault local no Paseo
- Exponha aos agentes somente metadados (`vault list` / `vault check-expiry`). Injeção de segredos ocorre somente no ambiente do host fora do chat.
