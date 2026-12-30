#Requires -Version 7.3
param([string]$RefsPath = (Join-Path $HOME '.aihaus-agency/vault-refs.json'))

$ErrorActionPreference = 'Stop'
$PSNativeCommandArgumentPassing = 'Standard'
$cli = Join-Path $PSScriptRoot '../../bin/aihaus-studio.mjs'

function Invoke-SetupVault {
    & node $cli vault @args
    if ($LASTEXITCODE -ne 0) { throw "Falha no Vault (codigo $LASTEXITCODE)." }
}

function Read-VaultInput([string]$Prompt) {
    $secret = Read-Host -Prompt $Prompt -AsSecureString
    try {
        if (!$secret.Length) { throw 'Entrada vazia ou cancelada.' }
        return [System.Net.NetworkCredential]::new('', $secret).Password
    } finally {
        if ($secret) { $secret.Dispose() }
    }
}

$originalEncoding = [Console]::OutputEncoding
try {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $env:AIHAUS_VAULT_PASSPHRASE = $env:AIHAUS_SECRET_VALUE = $null
    $commands = @(& node (Join-Path $PSScriptRoot 'vault-refs.mjs') $RefsPath)
    if ($LASTEXITCODE -ne 0 -or !$commands.Count) { throw 'Falha ao carregar as referencias.' }
    $env:AIHAUS_VAULT_PASSPHRASE = Read-VaultInput 'Senha mestra do Vault'
    if ($commands[0] -eq 'init' -and ![string]::Equals(
        $env:AIHAUS_VAULT_PASSPHRASE, (Read-VaultInput 'Confirme a senha mestra'), [StringComparison]::Ordinal
    )) {
        throw 'As senhas não coincidem.'
    }
    Invoke-SetupVault $commands[0]
    foreach ($line in ($commands | Select-Object -Skip 1)) {
        $metadata = $line.Split("`t")
        $env:AIHAUS_SECRET_VALUE = Read-VaultInput "Valor de $($metadata[1])"
        Invoke-SetupVault set @metadata
        $env:AIHAUS_SECRET_VALUE = $null
    }
    Invoke-SetupVault list
    Invoke-SetupVault doctor
} finally {
    $env:AIHAUS_SECRET_VALUE = $null
    $env:AIHAUS_VAULT_PASSPHRASE = $null
    [Console]::OutputEncoding = $originalEncoding
}
