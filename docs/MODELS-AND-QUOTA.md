# Hierarquia, Cota e Backup de Modelos

Sim — o modelo da software house prevê **troca e backup automáticos de modelos quando a cota acaba ou há erro inicial**, sem quebrar a segurança nem misturar quem executa com quem revisa.

## 1. Faixas de capacidade por papel (piso configurável por agência)

Cada agência pode personalizar o esforço mínimo por papel usando `"min_effort"` (`low | medium | high | xhigh | max`) em `model-hierarchy.json`. Os padrões abaixo valem quando `min_effort` não é informado:

| Faixa (`agent_tier`) | Esforço padrão (`reasoning_effort`) | Papéis |
| --- | --- | --- |
| **`critical`** | `xhigh` | `Dev`, `CyberSec`, `SRE Infra`, `Auditor Infra` |
| **`standard`** | `high` | `PM Global`, `PO`, `Scrum Master`, `Tech Lead`, `Revisor`, `QA`, `Release Manager`, `Otimizador` |
| **`light`** | `low` | `Vigia` *(só quando o script zero-IA não bastar)* |

## 2. Cadeia customizável de reservas (`1 → 2 → 3 → ... → N`)

Cada papel configura 1 modelo primário e de 1 até **10 reservas** em `model-hierarchy.json` (exemplo em [setup/templates/model-hierarchy.example.json](../setup/templates/model-hierarchy.example.json)), validável e resolvível diretamente pela CLI (`aihaus-studio model-validate` e `aihaus-studio model-resolve`):

1. **Prefira diversidade de provedor:** colocar um provedor diferente em `backup_1` evita parar quando uma conta/API inteira cai ou bate limite.
2. **Ordem determinística:** em `quota_exhausted`, `initial_error` ou `unavailable`, o roteador percorre as reservas configuradas em ordem, pulando opções não autorizadas ou com custo extra (`extraCost: true`).
3. **Piso crítico inviolável:** o esforço configurado em `min_effort` (ou o padrão do papel) nunca é rebaixado — se um papel `critical` ficar sem nenhuma opção elegível dentro do piso, retorna `critical_floor_blocked` (ou `no_eligible_backup`) e encaminha o bloqueio pelo [fluxo de dúvidas](ROUTINES-AND-GOVERNANCE.md#fluxo-de-dúvidas) ao PM Global.
4. **Independência preservada:** nenhuma troca pode colocar o mesmo agente/execução revisando o próprio código.
5. **Retorno automático:** quando o primário normaliza, o papel volta à posição `1` (de qualquer reserva `2..N`) com motivo `primary_normalized` registrado em L4.

## 3. Como cada harness executa isso

| Harness | Suporte a backup automático | O que fazer |
| --- | --- | --- |
| **Orca** | Nativo via configuração de provedor/fallback ou seleção por despacho | Mantenha `backupModels.order` no perfil e respeite `critical_floor_blocked` |
| **Paseo / Hermes / T3** | Depende do provider/router configurado | Configure fallback no roteador (ex.: OpenRouter/proxy próprio) ou aplique a troca manual seguindo a mesma cadeia `1 → 2 → 3` |
| **OpenCode** | Configurável por agente/perfil no JSON local | Defina modelos primário e alternativos por papel mantendo o esforço mínimo |
| **Claude Code / Codex** | Normalmente 1 provedor por sessão | Use um launcher/wrapper que lê `model-hierarchy.json` e escolhe o próximo provedor autorizado ao receber erro de cota |

> **Regra de ouro:** a política L3 é agnóstica de fornecedor — nenhum nome de modelo proprietário precisa ficar travado no `core/`.
