# Vault Local Cifrado (`aihaus-secrets-vault-v1`)

O Vault do **AIHAUS Studio** é um cofre local para **senhas, chaves de API e tokens**, sem nuvem e sem dependências NPM (usa `scrypt` + `AES-256-GCM` nativo do Node.js 22+).

## Onde fica e o que guarda

Por padrão fica em `~/.aihaus-vault/` (fora de qualquer repositório Git). Você pode apontar outro local com `--vault <dir>` ou `AIHAUS_VAULT_DIR`.

```text
~/.aihaus-vault/
  .gitignore        # ignora vault.enc.json, *.key, *.env, *.bak, tmp/
  vault.meta.json   # metadados seguros (refs, tipo, env_hint, validade) — zero segredos
  vault.enc.json    # payload cifrado com AES-256-GCM + scrypt (chmod 0600 onde suportado)
```

### Regra de ouro de isolamento
- **Agentes e scripts zero-IA** só podem ler `vault.meta.json` (via `vault list` e `vault check-expiry`).
- **Agentes nunca leem `vault.enc.json`** nem pedem a passphrase do vault no chat.
- A injeção do segredo real acontece apenas na borda de execução pelo Titular ou script local autorizado (variável de ambiente temporária).

## Formato de referência (`vault://`)

```text
vault://<scope>/<namespace>/<key>
```

- `scope`: `global`, `org` ou `project`
- `namespace` e `key`: letras minúsculas, números, `.`, `_` ou `-` (máx. 64 caracteres; sem `..`)

Exemplos:
- `vault://global/llm/provider-a`
- `vault://org/atlas/aws-prod`
- `vault://project/portal/smtp`

## Uso via CLI

Defina a senha mestra em variável de ambiente (ou use `--passphrase-stdin`) para não deixar senhas no histórico do terminal:

```bash
# 1. Inicializar o vault local
export AIHAUS_VAULT_PASSPHRASE="uma-senha-forte-aqui"
node bin/aihaus-studio.mjs vault init

# 2. Gravar um segredo (com data de validade)
export AIHAUS_SECRET_VALUE="valor-real-do-segredo"
node bin/aihaus-studio.mjs vault set \
  --ref vault://org/atlas/api-key \
  --kind api_key \
  --env ATLAS_API_KEY \
  --expires 2027-06-01 \
  --notes "Chave principal da org Atlas"
unset AIHAUS_SECRET_VALUE

# 3. Listar metadados (NÃO exige passphrase — seguro para agentes)
node bin/aihaus-studio.mjs vault list

# 4. Recuperar valor (somente host/Titular)
node bin/aihaus-studio.mjs vault get --ref vault://org/atlas/api-key

# 5. Checar chaves vencidas ou vencendo em 14 dias (zero IA, exit 3 se atenção)
node bin/aihaus-studio.mjs vault check-expiry --days 14

# 6. Auditar integridade (adiciona verificação GCM se passphrase estiver definida)
node bin/aihaus-studio.mjs vault doctor

# 7. Rotacionar passphrase
export AIHAUS_VAULT_NEW_PASSPHRASE="nova-senha-forte-aqui"
node bin/aihaus-studio.mjs vault rotate-passphrase
```

No PowerShell (Windows), use `$env:AIHAUS_VAULT_PASSPHRASE = "..."` e `Remove-Item Env:AIHAUS_SECRET_VALUE` após gravar.

## Backup seguro
- Faça backup apenas de `vault.enc.json` + `vault.meta.json` em destino cifrado fora do repositório.
- Se perder a passphrase, não há recuperação — `AES-256-GCM` com `scrypt` não possui backdoor.
- Para equipes, prefira cofres compartilhados dedicados (1Password/Bitwarden/Vault/KMS) e mantenha apenas as referências `vault://` nos metadados dos projetos.
