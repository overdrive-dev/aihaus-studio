# Harness Guide: Orca

## Mapeamento das 5 primitivas
1. **Bots fixos × Workers efêmeros:**
   - Crie **bots fixos** apenas para `PM Global`, `Otimizador`, `PO — <projeto>` (projetos ativos) e **`SRE Infra — <org>`** (organizações multi-projeto com infra).
   - Dispare `Dev`, `Revisor`, `QA`, `CyberSec`, `Release` e **sempre `Auditor Infra (RO)`** como **workers efêmeros** em sessão limpa sob o `PO` (código) ou `PM Global` / `SRE` (auditoria independente), carregando a memória curada em `.aihaus/memory/roles/` e `.aihaus/orgs/`.
   - **Trava de roteamento:** `PM Global` nunca abre worktree nem worker de código diretamente — delega sempre por handoff ao `PO — <projeto>`.
2. **Isolamento por tarefa:** cada execução de desenvolvimento abre worktree própria (`orca worktree create`) e chat isolado.
3. **Portão humano:** use cards **`Needs you`** nativos com 3 opções (recomendada marcada) para Peneira 2, conflitos de memória, cancelamento e aprovações diárias do Otimizador.
4. **Rotinas com precheck zero-IA (Piloto Ativo):** *(no Orca, `--precheck` acorda o LLM somente em exit `0` e pula em exit não-zero)*
   - `PM Global` diário (18h) — lê L4 em silêncio.
   - `Vigia` (10–30 min): `orca automations create --name "AIHAUS Vigia" --trigger "*/15 * * * *" --precheck "node <studio>/bin/aihaus-studio.mjs watchdog --state-file <state.json> --precheck" --provider claude --prompt "Tratar alertas do Vigia"`
   - `Otimizador` diário — analisa L4 + roda `aihaus-studio memory-prune --repo <repo>` (use `--precheck` opcional para acordar só quando houver poda ou conflito).
   - *(Fase 2)* `aihaus-studio vault check-expiry --days 14 --precheck` (exit `0` acorda alerta quando há segredo vencendo; exit `1` fica em silêncio).
5. **Backup de modelos:** configure `backupModels.order` conforme `~/.aihaus-agency/model-hierarchy.json`, mantendo piso crítico inviolável.

## Watcher de produto (opcional, desligado por padrão)

Com [observabilidade](../SETUP-WITH-LLM.md#observabilidade-de-produto-opcional) habilitada, aplique o [template de triagem](../templates/souls/watcher.example.md). O papel `watcher` do Core já atende ao Vigia do fluxo (`watchdog`). Compartilhe apenas a seleção de modelo e nunca carregue o contrato do Vigia no bot de telemetria.

- **`automation_precheck` (padrão)** — no `PO — <projeto>`, agende uma automação com `--precheck` local sem IA, sem bot adicional. O script do host deve retornar 0 com novidade acionável e 1 sem novidade. Erros e timeouts também pulam a execução. Teste ambos os casos em rodadas agendadas e confira `skipped_precheck` no histórico. A execução manual ignora o precheck.
- **`org_watcher_bot`** — somente para alto volume, abra a exceção à lista de bots fixos e crie um `Watcher — <Org>`. Desative a automação equivalente para evitar triagem dupla e mantenha cada projeto isolado.

O comando `orca automations trigger-options` não lista um webhook genérico. Se um receptor externo alimentar a automação por webhook, valide a assinatura ou o segredo compartilhado e aplique um limite de frequência antes de aceitar eventos.

Use uma credencial do provedor somente de leitura por projeto, guardada fora da configuração e injetada pelo host. Classifique o impacto, consulte o backlog e entregue a proposta sanitizada apenas ao PO do projeto (`routing: "po"`). Nunca edite código ou infraestrutura. O SRE Infra cuida da infraestrutura e não recebe a triagem de produto.

## Vault local no Orca
- Os bots podem rodar apenas `node bin/aihaus-studio.mjs vault list` e `vault check-expiry`.
- Nunca passe `AIHAUS_VAULT_PASSPHRASE` nas instruções dos bots.
