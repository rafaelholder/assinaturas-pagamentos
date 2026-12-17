<#
.SYNOPSIS
  Pede um token de acesso ao Keycloak local para um usuário de teste e o escreve na saída.
.EXAMPLE
  $t = ./scripts/token.ps1 -Usuario cliente1
  Invoke-RestMethod http://localhost:3000/me/assinatura -Headers @{ Authorization = "Bearer $t" }
.NOTES
  Usa o cliente pagamentos-cli-dev (password grant), que só existe no realm de desenvolvimento.
  A senha vem do .env gerado localmente; nunca use este fluxo com usuários reais.
#>
param(
  [ValidateSet('cliente1', 'cliente2', 'suporte', 'admin')]
  [string]$Usuario = 'cliente1',
  [string]$Keycloak = 'http://localhost:8181'
)
$ErrorActionPreference = 'Stop'
$arquivo = Join-Path (Split-Path -Parent $PSScriptRoot) '.env'
if (-not (Test-Path $arquivo)) { throw '.env não encontrado. Rode scripts/gerar-env.ps1 primeiro.' }
$chave = "KC_SENHA_$($Usuario.ToUpper())"
$linha = Get-Content $arquivo | Where-Object { $_ -like "$chave=*" } | Select-Object -First 1
if (-not $linha) { throw "$chave não está no .env." }
$resposta = Invoke-RestMethod -Method Post -Uri "$Keycloak/realms/pagamentos/protocol/openid-connect/token" `
  -ContentType 'application/x-www-form-urlencoded' `
  -Body @{ grant_type = 'password'; client_id = 'pagamentos-cli-dev'; username = $Usuario; password = $linha.Substring($chave.Length + 1) }
$resposta.access_token
