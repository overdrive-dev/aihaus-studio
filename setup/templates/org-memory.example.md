# Organização: `<org-name>` (Camada 2)

> Este arquivo fica em `.aihaus/orgs/<org>/README.md`. Nunca grave senhas ou chaves aqui — use apenas referências `vault://org/<org>/<key>`.

## Visão geral
- **Modo:** `org_multi` (com agentes horizontais) | `isolado`
- **Modo de infra (`infra_mode`):** `active_plus_on_demand` (VPS) | `on_demand_sleep` (Cloud em repouso) | `none`
- **Prefixo de prioridade (`owner_prefix`):** `:AIH` *(ou override declarado)*
- **Projetos irmãos:** `<projeto-a>`, `<projeto-b>`
- **Agentes horizontais compartilhados:** `sre_infra` (escreve), `auditor_infra` (somente leitura)

## Regras compartilhadas entre projetos da Org
- `[org-001]` *(permanente · decisão: Titular YYYY-MM-DD)*: deploy contínuo por prontidão (sem janelas fixas, sem congelar fila `> 2h`), teto duro de **2 documentos** por intervenção (`Checklist + Recibo Final`) e dívida pré-existente sempre como `GO com ressalvas` → `Backlog sugerido`.
- `[org-002]` *(temporária · expira: YYYY-MM-DD)*: exceção operacional com prazo claro.

## Referências de infraestrutura e Vault
- `vault://org/<org>/sre-write` — credencial operacional exclusiva do SRE Infra (nunca ler o valor em claro).
- `vault://org/<org>/auditor-ro` — credencial somente leitura isolada do Auditor Infra (nunca compartilha chave do SRE).
- `vault://org/<org>/backup-key` — chave de backup cifrado.

## Overrides declarados sobre o Core
- `overrides: core.owner_prefix` → `:AIH` *(apenas campos configuráveis; travas do Core são invioláveis)*.
