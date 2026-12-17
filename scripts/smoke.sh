#!/usr/bin/env bash
# Teste de fumaça contra o Docker Compose em execução, no modo simulado (usado no CI; precisa
# de curl e jq). Mesmos passos do smoke.ps1. Sai com código 1 na primeira falha.
set -euo pipefail
API=${API:-http://localhost:3000}
KC=${KC:-http://localhost:8181}
SIM=${SIM:-http://localhost:12111}
MAILPIT=${MAILPIT:-http://localhost:8026}
raiz=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

env_() { grep -E "^$1=" "$raiz/.env" | cut -d= -f2-; }
token() {
  curl -fsS "$KC/realms/pagamentos/protocol/openid-connect/token" \
    --data-urlencode grant_type=password --data-urlencode client_id=pagamentos-cli-dev \
    --data-urlencode "username=$1" --data-urlencode "password=$(env_ "KC_SENHA_${1^^}")" | jq -r .access_token
}
CLIENTE1=$(token cliente1)
CLIENTE2=$(token cliente2)
SUPORTE=$(token suporte)
ADMIN=$(token admin)

# api <token|-> <método> <caminho> [corpo] -> grava o corpo em $tmp/corpo e imprime o status
api() {
  local args=(-sS -o "$tmp/corpo" -w '%{http_code}' -X "$2")
  if [[ "$1" != - ]]; then args+=(-H "Authorization: Bearer $1"); fi
  if [[ "$2" == POST ]]; then args+=(-H "Idempotency-Key: smoke-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"); fi
  if [[ $# -ge 4 ]]; then args+=(-H 'Content-Type: application/json' -d "$4"); fi
  curl "${args[@]}" "$API$3"
}
corpo() { jq -r "$1" "$tmp/corpo"; }
simulador() { curl -fsS -o /dev/null -X POST -H "Authorization: Bearer $(env_ STRIPE_API_KEY)" -d "resultado=${2:-aprovado}" "$SIM$1"; }
confirmar() { if eval "$2"; then echo "OK: $1"; else echo "FALHOU: $1"; exit 1; fi; }
# Webhooks são assíncronos: espera até 30 s pela condição jq sobre /me/assinatura.
esperar() {
  for _ in $(seq 60); do
    if [[ $(api "$CLIENTE1" GET /me/assinatura) == 200 ]] && jq -e "$1" "$tmp/corpo" >/dev/null; then return 0; fi
    sleep 0.5
  done
  api "$CLIENTE1" GET /me/assinatura >/dev/null || true
}

api - GET /planos >/dev/null
BASICO=$(corpo '.[] | select(.codigo=="basico") | .id')
PRO=$(corpo '.[] | select(.codigo=="pro") | .id')
confirmar 'catálogo público com os três planos' '[[ $(corpo length) == 3 && -n "$BASICO" && -n "$PRO" ]]'

st=$(api "$CLIENTE1" GET /me/assinatura)
confirmar 'cliente1 sem assinatura vigente (se falhar: docker compose down -v)' '[[ $st == 404 || $(corpo .estado) == INCOMPLETA ]]'

st=$(api "$CLIENTE1" POST /assinaturas/checkout "{\"precoId\":\"$BASICO\"}")
URL=$(corpo .checkoutUrl)
confirmar 'checkout do plano básico (201)' '[[ $st == 201 && $URL == */pagar/cs_* ]]'
ASSINATURA=$(corpo .assinaturaId)
TRIAL=$(corpo .comTrial)
echo "   (com trial: $TRIAL)"

# Mesmo caminho do navegador; a URL pública do simulador vira $SIM (no CI são iguais).
final=$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' -d resultado=aprovado "$SIM/pagar/${URL##*/}")
confirmar 'pagamento na página do checkout redireciona para a página de sucesso' '[[ $final == "303 "*"/checkout/sucesso"* ]]'
if [[ $TRIAL == true ]]; then ESPERADO=TRIAL; else ESPERADO=ATIVA; fi
esperar ".estado == \"$ESPERADO\""
confirmar "webhook processado: assinatura em $ESPERADO e com acesso" '[[ $(corpo .estado) == "$ESPERADO" && $(corpo .temAcesso) == true ]]'

api "$SUPORTE" GET '/admin/assinaturas?limite=100' >/dev/null
SUB=$(corpo ".itens[] | select(.id==\"$ASSINATURA\") | .gatewayAssinaturaId")
confirmar 'suporte vê a assinatura com o id do gateway' '[[ -n "$SUB" ]]'

if [[ $TRIAL == true ]]; then
  simulador "/simulador/assinaturas/$SUB/renovar"
  esperar '.estado == "ATIVA"'
  confirmar 'fim do trial com cobrança aprovada: ATIVA' '[[ $(corpo .estado) == ATIVA ]]'
fi

st=$(api "$CLIENTE1" POST /me/assinatura/plano "{\"precoId\":\"$PRO\"}")
confirmar 'upgrade para o Pro com cobrança proporcional (RN-04)' '[[ $st == 200 && $(corpo .tipo) == UPGRADE ]]'
esperar ".precoId == \"$PRO\""
confirmar 'plano trocado para o Pro' '[[ $(corpo .precoId) == "$PRO" ]]'

simulador "/simulador/assinaturas/$SUB/renovar" recusado
esperar '.estado == "INADIMPLENTE"'
confirmar 'renovação recusada: INADIMPLENTE, ainda com acesso (carência, RN-05)' '[[ $(corpo .estado) == INADIMPLENTE && $(corpo .temAcesso) == true ]]'
for _ in 1 2 3; do simulador "/simulador/assinaturas/$SUB/retentar" recusado; done
esperar '.estado == "SUSPENSA"'
confirmar 'quarta falha: SUSPENSA e sem acesso' '[[ $(corpo .estado) == SUSPENSA && $(corpo .temAcesso) == false ]]'
simulador "/simulador/assinaturas/$SUB/retentar"
esperar '.estado == "ATIVA"'
confirmar 'pagamento depois da suspensão reativa' '[[ $(corpo .estado) == ATIVA && $(corpo .tentativasFalhas) == 0 ]]'

api "$ADMIN" GET "/admin/assinaturas/$ASSINATURA/faturas" >/dev/null
FATURA=$(corpo '[.itens[] | select(.estado=="PAGA" and .valorPagoCentavos > 0)][0].id')
api "$ADMIN" GET "/faturas/$FATURA" >/dev/null
PAGAMENTO=$(corpo '.pagamentos[0].id')
VALOR=$(corpo '.pagamentos[0].valorCentavos')
confirmar 'ADMIN chega ao pagamento pela fatura' '[[ -n "$PAGAMENTO" && "$PAGAMENTO" != null ]]'
st=$(api "$SUPORTE" POST "/admin/pagamentos/$PAGAMENTO/reembolsos" '{"valorCentavos":100,"motivo":"Teste de fumaça"}')
confirmar 'SUPORTE não reembolsa (403)' '[[ $st == 403 ]]'
st=$(api "$ADMIN" POST "/admin/pagamentos/$PAGAMENTO/reembolsos" '{"valorCentavos":100,"motivo":"Teste de fumaça"}')
confirmar 'ADMIN reembolsa R$ 1,00 (RN-09)' '[[ $st == 201 && $(corpo .estado) == CONCLUIDO ]]'
st=$(api "$ADMIN" POST "/admin/pagamentos/$PAGAMENTO/reembolsos" "{\"valorCentavos\":$VALOR,\"motivo\":\"Acima do saldo\"}")
confirmar 'reembolso acima do saldo: 409' '[[ $st == 409 ]]'

confirmar 'cliente2 não vê a assinatura do cliente1 (404, BOLA)' '[[ $(api "$CLIENTE2" GET "/assinaturas/$ASSINATURA") == 404 ]]'
confirmar 'sem token: 401' '[[ $(api - GET /me/assinatura) == 401 ]]'
falso=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
  -H "Stripe-Signature: t=$(date +%s),v1=$(printf '0%.0s' $(seq 64))" \
  -d '{"id":"evt_smoke","type":"invoice.paid","created":1,"data":{"object":{"id":"in_x"}}}' "$API/webhooks/stripe")
confirmar 'webhook com assinatura falsa: 400' '[[ $falso == 400 ]]'

for _ in $(seq 30); do
  curl -fsS -G "$MAILPIT/api/v1/search" --data-urlencode 'query=to:cliente1@exemplo.test' --data-urlencode limit=50 >"$tmp/emails"
  if jq -e '[.messages[].Subject] | index("Assinatura reativada")' "$tmp/emails" >/dev/null; then break; fi
  sleep 1
done
confirmar 'e-mails de falha, suspensão e reativação no Mailpit' \
  'jq -e "[.messages[].Subject] as \$s | [\"Não conseguimos cobrar sua assinatura\",\"Assinatura suspensa\",\"Assinatura reativada\"] | all(. as \$x | \$s | index(\$x))" "$tmp/emails" >/dev/null'

st=$(api "$CLIENTE1" POST /me/assinatura/cancelamento)
confirmar 'cancelamento agendado para o fim do período (RN-06)' '[[ $st == 200 && $(corpo .estado) == CANCELAMENTO_AGENDADO ]]'
simulador "/simulador/assinaturas/$SUB/renovar"
for _ in $(seq 60); do [[ $(api "$CLIENTE1" GET /me/assinatura) == 404 ]] && break; sleep 0.5; done
api "$CLIENTE1" GET "/assinaturas/$ASSINATURA" >/dev/null
confirmar 'no fim do período a assinatura fica CANCELADA' '[[ $(corpo .estado) == CANCELADA ]]'

echo 'Teste de fumaça concluído.'
