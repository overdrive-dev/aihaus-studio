# Rotinas Agendadas, Revisão & Governança

## Ativação por fases

### Piloto Ativo (ligar no Dia 1)
- **PM Global — Boletim Executivo Diário (1x/dia, 18h):** lê estado L4 sem acordar workers e entrega resumo curto.
- **Otimizador — Auto-Análise Diária (1x/dia):** analisa surpresas Anti-Chute, voltas de revisão e gargalos; separa lição em **Projeto × Org × Core**; nunca altera o Core sozinho.
- **Otimizador — Prune & Regras Sobrescritas (`aihaus-studio memory-prune`):** verifica teto >150 linhas, claims `stale`, exceções vencidas, duplicatas já promovidas e conflitos de precedência.
- **Vigia Silencioso (`aihaus-studio watchdog --dry-run`, 10–30 min, 0-IA):** fica mudo em rodada limpa; resolve higiene segura em silêncio e escala só o crítico.
- **Squad Infra Sob Demanda (`SRE + Auditor RO`):** pode ser acionado já no Piloto para tarefas de projeto em Orgs com infra compartilhada (migração DB, VPS/Docker, Cloud/IAM, env, SSL ou storage); permanece em repouso fora das tarefas. *(As rotinas periódicas de madrugada/semanais continuam na Fase 2.)*

### Fase 2 (ligar após validar o 1º piloto)
- **PM Global — Governança & Prazos (1h / 4x dia):** roda `vault check-expiry --days 14` (0-IA) e alerta pushes indevidos.
- **Squad Infra Horizontal (Org multi-projeto):** SRE (saúde VPS/cloud, SSL e backup cifrado diário 05h20), Auditor Infra (isolamento entre projetos irmãos, semanal) e vigia opcional de erros em produção (30 min).
- **PO:** overview matinal (08h) e varredura residual noturna (22h).
- **Scrum Master / Vigia:** reposição de fila/pré-buffer (10 min) e eventos do rastreador (15 min).
- **Release Manager / Tech Lead:** esteira de lotes (5–15 min, Complexo), fila local de testes (5 min) e limpeza segura de caches do host (6h, 0 tokens).

## Os 3 níveis de revisão

| Nível | Critério objetivo | Conferência |
| --- | --- | --- |
| **Via Rápida** | Só texto/typo/docs/CSS simples, **≤30 linhas**, fora de caminhos sensíveis e build/testes verdes | Pula tribunal; comprovante curto em L4 |
| **1 Revisor** | Mudança comum de lógica sem gatilho crítico | 1 bot revisor independente |
| **Tribunal 3/3** | Qualquer 1 dos 4 gatilhos: (1) caminho sensível do projeto, (2) mudança grande/API/infra, (3) entrada em lote (Complexo), (4) pedido explícito do Titular | Revisor + QA + CyberSec em paralelo |

**Enforcement duplo:** o Tech Lead classifica na entrada; ao terminar o código, **`aihaus-studio diff-check`** (zero-IA) lê o diff real e sobe o nível automaticamente se os critérios forem ultrapassados. Portão final validado por **`aihaus-studio verify-gate`** e limpeza por **`aihaus-studio p02`**.

### Caminhos sensíveis no diff

`aihaus-studio diff-check --repo . --base origin/main --config project-config.json --sensitive auth/,billing/` usa a união das regras da ficha e da linha de comando. Com `--input`, o campo `sensitive_paths` do snapshot substitui `--sensitive` quando presente. A ficha sempre se soma ao conjunto resultante.

```json
{
  "sensitive_paths": ["auth/", "backend/app/services/payment_service.py", "**/keys/*.json", "substring:payment_"]
}
```

- Use caminhos relativos ao repositório. Uma pasta como `auth/` vale em qualquer nível. Um caminho completo identifica o arquivo, e um nome isolado como `.env` vale em qualquer pasta.
- Nos globs, `*` aceita qualquer sequência, inclusive separadores, `?` aceita um caractere e `**/` aceita zero ou mais diretórios. O prefixo `substring:` procura um trecho literal. As regras ignoram maiúsculas e aceitam ambas as barras.
- Remoções e renomes também contam. Basta a origem ou o destino corresponder para acionar o Tribunal 3/3. Cada renome conta como um arquivo, com o destino em `files` e os caminhos sensíveis em `triggers`.
- A opção `--config` é facultativa. Quando usada, exige JSON legível com `sensitive_paths` como lista de textos não vazios. Uma lista vazia não acrescenta regras. Erros de configuração retornam JSON com `ok: false` e saída 2.

## Atualização, pausa e cancelamento de tarefas
- **Durante Fazendo / Em Revisão:** ajuste pequeno vai ao mesmo Dev (revalida testes e revisão); mudança grande pausa o Dev na hora e volta para PO, análise prévia e 2 Peneiras.
- **Homologação vs Concluído:** em Homologação corrige na mesma frente; Concluído nunca reabre — cria nova tarefa vinculada.
- **Pausar:** para o agente, sai imediatamente de Fazendo (*Zero tarefa fantasma*) e mantém a branch.
- **Cancelar:** para o agente, pergunta em `Needs you` se guarda ou descarta o rascunho e executa limpeza obrigatória antes de encerrar.

## Intervenções de Infraestrutura (Dev/Homolog × Produção)

| Ambiente / Caso | Fluxo | Veto / Escalonamento | Documentação |
| --- | --- | --- | --- |
| **Dev / Homolog** | Autônomo, rito enxuto + **Auditor RO em paralelo** (sem travar início) | `STOP` exclusivo nos 4 riscos reais (perda de dado, segredo/PII, impacto em prod/vizinho, §4 sem Titular) | Teto de **2 docs** |
| **Produção — aditiva segura ou risco baixo reversível** | **1 GO único** consolidado + **1 conferência final** (sem pausar API) | Dívida antiga = **`GO com ressalvas` + `Backlog sugerido`** ao PO (nunca `NO-GO`) | Teto de **2 docs** |
| **Produção — destrutiva / gasto / §4** | SRE consolida **Pacote Único de Acessos** antes de escalar | Card **`Needs you`** com 3 opções para decisão do Titular | Teto de **2 docs** |

### Ensaio local e isolamento em CI

- **Antes do primeiro disparo remoto**, o SRE valida localmente (dry-run ou agente local equivalente) toda especificação nova ou alterada de pipeline/CI e toda automação nova ou alterada que consuma execução paga em nuvem. O Auditor confere essa validação.
- **Se o ambiente de CI executa código de PR em modo privilegiado ou com acesso ao daemon de containers**, trocar apenas para um usuário sem privilégios não garante isolamento. O Auditor exige (a) bloqueio explícito do acesso do código ao daemon e ao endpoint de metadados do ambiente ou (b) execução sem modo privilegiado e sem acesso ao daemon.
