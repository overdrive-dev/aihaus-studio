#!/usr/bin/env bash
set +x
set -euo pipefail
trap 'unset AIHAUS_VAULT_PASSPHRASE AIHAUS_SECRET_VALUE' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
unset AIHAUS_VAULT_PASSPHRASE AIHAUS_SECRET_VALUE

dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cli="$dir/../../bin/aihaus-studio.mjs"
refs=${1:-"$HOME/.aihaus-agency/vault-refs.json"}
commands=$(node "$dir/vault-refs.mjs" "$refs")
exec 3<<< "$commands"
IFS= read -r first <&3

IFS= read -r -s -p 'Senha mestra do Vault: ' AIHAUS_VAULT_PASSPHRASE
printf '\n'
[[ -n $AIHAUS_VAULT_PASSPHRASE ]] || exit 1
export AIHAUS_VAULT_PASSPHRASE
node "$cli" vault "$first"
while IFS=$'\t' read -r -a metadata <&3; do
  IFS= read -r -s -p "Valor de ${metadata[1]}: " AIHAUS_SECRET_VALUE
  printf '\n'
  [[ -n $AIHAUS_SECRET_VALUE ]] || exit 1
  export AIHAUS_SECRET_VALUE
  node "$cli" vault set "${metadata[@]}"
  unset AIHAUS_SECRET_VALUE
done
exec 3<&-
node "$cli" vault list
node "$cli" vault doctor
