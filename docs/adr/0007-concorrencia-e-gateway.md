# 0007: Chamadas ao gateway fora da transação, com chave de idempotência derivada

**Situação:** aceita.

## Contexto

Uma chamada HTTP dentro de uma transação segura travas e conexões pelo tempo da rede (até o
timeout do SDK). Fora da transação, o processo pode cair entre a chamada e o registro do
resultado.

## Decisão

- Toda operação com o gateway segue três passos: transação curta que valida e reserva (trava,
  `UPDATE` condicional, registro `PENDENTE`); chamada ao gateway; transação curta que registra o
  resultado.
- Toda chamada leva uma chave de idempotência derivada da operação local: `cliente:<id>`,
  `checkout:<id>`, `troca:<id>:<preço>:<versão>`, `cancelar:<id>:<versão>` e
  `desfazer:<id>:<versão>`, `reembolso:<id>`, `preco:<id>`. Repetir depois de uma queda devolve o mesmo objeto, sem cobrar duas vezes.
- Resultado desconhecido não é tratado como falha: o reembolso fica `PENDENTE` e um job repete.
  Downgrade que falha no gateway é desfeito localmente (compensação).
- A unidade de trabalho repete transações que falham por serialização (`40001`) ou deadlock
  (`40P01`) e transforma trava indisponível (`55P03`) em 409.

## Alternativas descartadas

- Chamada dentro da transação: correto no caminho feliz, perigoso com o gateway lento.
- Saga com orquestrador: mais peças para o mesmo resultado que a chave de idempotência já dá.

## Consequências

- O pool de conexões não fica preso esperando o Stripe.
- O estado local pode ficar alguns instantes atrás do gateway; o webhook e a conciliação
  (RN-08) fecham a diferença.
