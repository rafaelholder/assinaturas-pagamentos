<#
.SYNOPSIS
  Teste de fumaça contra o Docker Compose em execução, no modo simulado (sem conta no Stripe).
.DESCRIPTION
  Percorre o ciclo de vida inteiro pela API, como um cliente e a equipe fariam:
  checkout com trial, pagamento na página do checkout, fim do trial, upgrade, falha na renovação
  (carência e suspensão), reativação, reembolso pelo ADMIN, BOLA, webhook adulterado, e-mails no
  Mailpit e cancelamento no fim do período. O cancelamento no fim deixa o ambiente pronto para
  rodar de novo (na segunda vez o cliente já não tem direito a trial, RN-03).
  Para no primeiro passo que falhar, com código de saída 1.
#>
param(
  [string]$Api = 'http://localhost:3000',
  [string]$Keycloak = 'http://localhost:8181',
  [string]$Simulador = 'http://localhost:12111',
  [string]$Mailpit = 'http://localhost:8026'
)
$ErrorActionPreference = 'Stop'
$raiz = Split-Path -Parent $PSScriptRoot
$ambiente = @{}
Get-Content (Join-Path $raiz '.env') | Where-Object { $_ -match '^([A-Z0-9_]+)=(.*)$' } | ForEach-Object { $ambiente[$Matches[1]] = $Matches[2] }

function Get-Token([string]$usuario) {
  & (Join-Path $PSScriptRoot 'token.ps1') -Usuario $usuario -Keycloak $Keycloak
}
function Invoke-Api([string]$token, [string]$metodo, [string]$caminho, $corpo = $null) {
  $cabecalhos = @{}
  if ($token) { $cabecalhos['Authorization'] = "Bearer $token" }
  if ($metodo -eq 'POST') { $cabecalhos['Idempotency-Key'] = "smoke-$([guid]::NewGuid())" }
  $parametros = @{ Method = $metodo; Uri = "$Api$caminho"; Headers = $cabecalhos; SkipHttpErrorCheck = $true; StatusCodeVariable = 'status' }
  if ($null -ne $corpo) { $parametros['Body'] = ($corpo | ConvertTo-Json -Compress); $parametros['ContentType'] = 'application/json' }
  $resposta = Invoke-RestMethod @parametros
  [pscustomobject]@{ Status = [int]$status; Corpo = $resposta }
}
function Invoke-Simulador([string]$caminho, [string]$resultado = 'aprovado') {
  Invoke-RestMethod -Method Post -Uri "$Simulador$caminho" -Headers @{ Authorization = "Bearer $($ambiente['STRIPE_API_KEY'])" } `
    -ContentType 'application/x-www-form-urlencoded' -Body @{ resultado = $resultado } | Out-Null
}
function Confirmar([string]$descricao, [bool]$condicao) {
  if ($condicao) { Write-Host "OK: $descricao" } else { Write-Host "FALHOU: $descricao" -ForegroundColor Red; exit 1 }
}
# Webhooks são assíncronos (simulador -> API -> inbox -> worker): espera até 30 s pelo estado.
function Wait-Assinatura([string]$token, [scriptblock]$condicao) {
  for ($i = 0; $i -lt 60; $i++) {
    $r = Invoke-Api $token GET '/me/assinatura'
    if ($r.Status -eq 200 -and (& $condicao $r.Corpo)) { return $r.Corpo }
    Start-Sleep -Milliseconds 500
  }
  return (Invoke-Api $token GET '/me/assinatura').Corpo
}

$cliente1 = Get-Token cliente1
$cliente2 = Get-Token cliente2
$suporte = Get-Token suporte
$admin = Get-Token admin

$planos = (Invoke-Api $null GET '/planos').Corpo
$basico = ($planos | Where-Object codigo -EQ 'basico').id
$pro = ($planos | Where-Object codigo -EQ 'pro').id
Confirmar 'catálogo público com os três planos' ($planos.Count -eq 3 -and $basico -and $pro)

$atual = Invoke-Api $cliente1 GET '/me/assinatura'
Confirmar 'cliente1 sem assinatura vigente (se falhar: docker compose down -v e suba de novo)' ($atual.Status -eq 404 -or $atual.Corpo.estado -eq 'INCOMPLETA')

$r = Invoke-Api $cliente1 POST '/assinaturas/checkout' @{ precoId = $basico }
Confirmar 'checkout do plano básico (201)' ($r.Status -eq 201 -and $r.Corpo.checkoutUrl -like "$Simulador/pagar/cs_*")
$assinaturaId = $r.Corpo.assinaturaId
$comTrial = [bool]$r.Corpo.comTrial
Write-Host "   (com trial: $comTrial)"

# O cliente paga na página do checkout simulado (no Stripe real, o checkout hospedado).
$pagar = Invoke-WebRequest -Method Post -Uri $r.Corpo.checkoutUrl -Body @{ resultado = 'aprovado' }
Confirmar 'pagamento na página do checkout leva à página de sucesso da API' (
  $pagar.StatusCode -eq 200 -and $pagar.BaseResponse.RequestMessage.RequestUri.AbsolutePath -eq '/checkout/sucesso')
$esperado = if ($comTrial) { 'TRIAL' } else { 'ATIVA' }
$a = Wait-Assinatura $cliente1 { param($x) $x.estado -eq $esperado }
Confirmar "webhook processado: assinatura em $esperado e com acesso" ($a.estado -eq $esperado -and $a.temAcesso)

$lista = (Invoke-Api $suporte GET '/admin/assinaturas?limite=100').Corpo.itens
$sub = ($lista | Where-Object id -EQ $assinaturaId).gatewayAssinaturaId
Confirmar 'suporte vê a assinatura com o id do gateway' ([bool]$sub)

if ($comTrial) {
  Invoke-Simulador "/simulador/assinaturas/$sub/renovar"
  $a = Wait-Assinatura $cliente1 { param($x) $x.estado -eq 'ATIVA' }
  Confirmar 'fim do trial com cobrança aprovada: ATIVA' ($a.estado -eq 'ATIVA')
}

$r = Invoke-Api $cliente1 POST '/me/assinatura/plano' @{ precoId = $pro }
Confirmar 'upgrade para o Pro com cobrança proporcional (RN-04)' ($r.Status -eq 200 -and $r.Corpo.tipo -eq 'UPGRADE')
$a = Wait-Assinatura $cliente1 { param($x) $x.precoId -eq $pro }
Confirmar 'plano trocado para o Pro' ($a.precoId -eq $pro)

Invoke-Simulador "/simulador/assinaturas/$sub/renovar" 'recusado'
$a = Wait-Assinatura $cliente1 { param($x) $x.estado -eq 'INADIMPLENTE' }
Confirmar 'renovação recusada: INADIMPLENTE, ainda com acesso (carência, RN-05)' ($a.estado -eq 'INADIMPLENTE' -and $a.temAcesso)
1..3 | ForEach-Object { Invoke-Simulador "/simulador/assinaturas/$sub/retentar" 'recusado' }
$a = Wait-Assinatura $cliente1 { param($x) $x.estado -eq 'SUSPENSA' }
Confirmar 'quarta falha: SUSPENSA e sem acesso' ($a.estado -eq 'SUSPENSA' -and -not $a.temAcesso)
Invoke-Simulador "/simulador/assinaturas/$sub/retentar"
$a = Wait-Assinatura $cliente1 { param($x) $x.estado -eq 'ATIVA' }
Confirmar 'pagamento depois da suspensão reativa' ($a.estado -eq 'ATIVA' -and $a.temAcesso -and $a.tentativasFalhas -eq 0)

$faturas = (Invoke-Api $admin GET "/admin/assinaturas/$assinaturaId/faturas").Corpo.itens
$paga = $faturas | Where-Object { $_.estado -eq 'PAGA' -and $_.valorPagoCentavos -gt 0 } | Select-Object -First 1
$pagamento = (Invoke-Api $admin GET "/faturas/$($paga.id)").Corpo.pagamentos[0]
Confirmar 'ADMIN chega ao pagamento pela fatura' ([bool]$pagamento.id)
$r = Invoke-Api $suporte POST "/admin/pagamentos/$($pagamento.id)/reembolsos" @{ valorCentavos = 100; motivo = 'Teste de fumaça' }
Confirmar 'SUPORTE não reembolsa (403)' ($r.Status -eq 403)
$r = Invoke-Api $admin POST "/admin/pagamentos/$($pagamento.id)/reembolsos" @{ valorCentavos = 100; motivo = 'Teste de fumaça' }
Confirmar 'ADMIN reembolsa R$ 1,00 (RN-09)' ($r.Status -eq 201 -and $r.Corpo.estado -eq 'CONCLUIDO')
$r = Invoke-Api $admin POST "/admin/pagamentos/$($pagamento.id)/reembolsos" @{ valorCentavos = $pagamento.valorCentavos; motivo = 'Acima do saldo' }
Confirmar 'reembolso acima do saldo: 409' ($r.Status -eq 409)

Confirmar 'cliente2 não vê a assinatura do cliente1 (404, BOLA)' ((Invoke-Api $cliente2 GET "/assinaturas/$assinaturaId").Status -eq 404)
Confirmar 'sem token: 401' ((Invoke-Api $null GET '/me/assinatura').Status -eq 401)
$evento = '{"id":"evt_smoke","type":"invoice.paid","created":1,"data":{"object":{"id":"in_x"}}}'
$falso = Invoke-WebRequest -Method Post -Uri "$Api/webhooks/stripe" -Body $evento -ContentType 'application/json' `
  -Headers @{ 'Stripe-Signature' = "t=$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds()),v1=$('0' * 64)" } -SkipHttpErrorCheck
Confirmar 'webhook com assinatura falsa: 400' ($falso.StatusCode -eq 400)

$assuntos = @()
for ($i = 0; $i -lt 30 -and $assuntos -notcontains 'Assinatura reativada'; $i++) {
  $busca = Invoke-RestMethod "$Mailpit/api/v1/search?query=$([uri]::EscapeDataString('to:cliente1@exemplo.test'))&limit=50"
  $assuntos = @($busca.messages | ForEach-Object Subject)
  Start-Sleep -Seconds 1
}
Confirmar 'e-mails de falha, suspensão e reativação no Mailpit' (
  $assuntos -contains 'Não conseguimos cobrar sua assinatura' -and $assuntos -contains 'Assinatura suspensa' -and $assuntos -contains 'Assinatura reativada')

$r = Invoke-Api $cliente1 POST '/me/assinatura/cancelamento'
Confirmar 'cancelamento agendado para o fim do período (RN-06)' ($r.Status -eq 200 -and $r.Corpo.estado -eq 'CANCELAMENTO_AGENDADO' -and $r.Corpo.temAcesso)
Invoke-Simulador "/simulador/assinaturas/$sub/renovar"
for ($i = 0; $i -lt 60 -and (Invoke-Api $cliente1 GET '/me/assinatura').Status -ne 404; $i++) { Start-Sleep -Milliseconds 500 }
$fim = Invoke-Api $cliente1 GET "/assinaturas/$assinaturaId"
Confirmar 'no fim do período a assinatura fica CANCELADA' ($fim.Corpo.estado -eq 'CANCELADA')

Write-Host 'Teste de fumaça concluído.' -ForegroundColor Green
