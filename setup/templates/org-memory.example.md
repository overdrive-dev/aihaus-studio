# Organização: `<org-name>` (Camada 2)

> Este arquivo fica em `.aihaus/orgs/<org>/README.md`. Nunca grave senhas ou chaves aqui — use apenas referências `vault://org/<org>/<key>`.

## Visão geral
- **Modo:** `org_multi` (com agentes horizontais) | `isolado`
- **Prefixo de prioridade (`owner_prefix`):** `:AIH` *(ou override declarado)*
- **Projetos irmãos:** `<projeto-a>`, `<projeto-b>`
- **Agentes horizontais compartilhados:** `sre_infra`, `auditor_infra`

## Regras compartilhadas entre projetos da Org
- `[org-001]` *(permanente · decisão: Titular YYYY-MM-DD)*: descreva a regra compartilhada.
- `[org-002]` *(temporária · expira: YYYY-MM-DD)*: exceção operacional com prazo claro.

## Referências de infraestrutura e Vault
- `vault://org/<org>/cloud-prod` — ambiente de produção (nunca ler o valor em claro).
- `vault://org/<org>/backup-key` — chave de backup cifrado.

## Overrides declarados sobre o Core
- `overrides: core.owner_prefix` → `:AIH` *(apenas campos configuráveis; travas do Core são invioláveis)*.
