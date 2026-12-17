# 0005: Simulador HTTP compatível com o Stripe, em vez de um adaptador falso

**Situação:** aceita. Muda o plano inicial, que previa uma segunda implementação da porta.

## Contexto

O projeto precisa rodar e passar em todos os testes sem conta no Stripe. O plano previa um
`GatewayFalso` implementando a porta ao lado do `GatewayStripe`. O problema: o adaptador real só
seria exercitado com conta, e justamente ele é o que traduz o formato do Stripe (faturas com
`parent.subscription_details`, pagamentos em `invoice.payments`, período no item da assinatura).

## Decisão

Um único adaptador, `GatewayStripe`, com o SDK oficial. Ele aponta para uma de três URLs:

| Onde | URL | Para quê |
|---|---|---|
| Desenvolvimento, integração, smoke e CI | simulador (`src/simulador`) | Fluxo completo, com webhooks assinados e controle do tempo |
| Teste de contrato | `stripe/stripe-mock` (a especificação OpenAPI oficial) | O adaptador manda parâmetros que a API real aceita |
| Modo Stripe em teste | `api.stripe.com` | Demonstração com conta |

O simulador é um processo Express à parte que implementa o subconjunto da API usado (clientes,
produtos, preços com `lookup_key`, sessões de checkout, assinaturas, faturas, reembolsos, com
idempotência), assina os webhooks no mesmo formato `Stripe-Signature` e tem rotas de controle
(renovar, retentar, expirar) que fazem o papel do test clock. O dependency-cruiser impede que ele
importe o sistema ou seja importado por ele.

## Alternativas descartadas

- Adaptador falso em memória: rápido, mas deixa o adaptador real sem teste e não exercita a
  verificação de assinatura nem a releitura pelo SDK.
- Só o stripe-mock: ele não guarda estado nem emite webhooks; serve para contrato, não para
  ciclo de vida.

## Consequências

- O caminho testado é o de produção: SDK, HTTP, assinatura, caixa de entrada, releitura.
- O simulador precisa acompanhar o formato do Stripe. Os testes de contrato contra o stripe-mock
  e a assinatura cruzada com o SDK oficial (`generateTestHeaderString` e `constructEvent`) pegam
  a deriva.
