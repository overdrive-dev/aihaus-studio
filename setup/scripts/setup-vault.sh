#!/usr/bin/env bash
set +x
set -euo pipefail
# O Git Bash converte valores iniciados por / em caminhos ao chamar o Node.
export MSYS2_ENV_CONV_EXCL='AIHAUS_VAULT_PASSPHRASE;AIHAUS_SECRET_VALUE'
tty_state=
cleanup() {
  unset AIHAUS_VAULT_PASSPHRASE AIHAUS_SECRET_VALUE confirmation
  # O Bash 3.2 pode deixar o eco desligado quando um sinal interrompe read -s.
  if [[ -n $tty_state ]]; then stty "$tty_state"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
unset AIHAUS_VAULT_PASSPHRASE AIHAUS_SECRET_VALUE confirmation
if [[ -t 0 ]]; then tty_state=$(stty -g); fi

read_secret() {
  if ! IFS= read -r -s -p "$1" "$2" || [[ -z ${!2} ]]; then
    printf '\nEntrada vazia ou cancelada.\n' >&2
    exit 1
  fi
  printf '\n'
}

dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cli="$dir/../../bin/aihaus-studio.mjs"
refs=${1:-"$HOME/.aihaus-agency/vault-refs.json"}
commands=$(node "$dir/vault-refs.mjs" "$refs")
exec 3<<< "$commands"
IFS= read -r first <&3

read_secret 'Senha mestra do Vault: ' AIHAUS_VAULT_PASSPHRASE
if [[ $first == init ]]; then
  read_secret 'Confirme a senha mestra: ' confirmation
  if [[ $confirmation != "$AIHAUS_VAULT_PASSPHRASE" ]]; then
    printf 'As senhas não coincidem.\n' >&2
    exit 1
  fi
  unset confirmation
fi
export AIHAUS_VAULT_PASSPHRASE
node "$cli" vault "$first"
while IFS=$'\t' read -r -a metadata <&3; do
  read_secret "Valor de ${metadata[1]}: " AIHAUS_SECRET_VALUE
  export AIHAUS_SECRET_VALUE
  node "$cli" vault set "${metadata[@]}"
  unset AIHAUS_SECRET_VALUE
done
exec 3<&-
node "$cli" vault list
node "$cli" vault doctor
