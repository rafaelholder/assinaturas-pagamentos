# 0004: Dinheiro em centavos inteiros

**Situação:** aceita.

## Contexto

Ponto flutuante não representa 0,10 exatamente, e erro de centavo em cobrança é bug visível.
O Stripe já trabalha em centavos (`unit_amount`, `amount`).

## Decisão

- No domínio, `Centavos` é um `number` inteiro, validado por `centavos()` (inteiro seguro e
  não negativo). Só a exibição converte para reais (`formatarBRL`).
- No banco, `bigint` com `CHECK` de não negativo e `reembolsado <= valor`.
- O proporcional do upgrade é calculado com `BigInt` (diferença x tempo restante / período) e
  arredondado para baixo, a favor do cliente.

## Alternativas descartadas

- `numeric` com biblioteca de decimal: precisão que não é necessária, já que não há fração de
  centavo, e conversão em toda fronteira.
- `bigint` também no TypeScript: o maior valor plausível (centenas de milhões de reais em
  centavos) cabe com folga no inteiro seguro (2^53), e `number` circula sem conversão no JSON.

## Consequências

- Valores na API são inteiros em centavos (`valorCentavos`), documentados assim.
- Teste de propriedade garante que o proporcional é sempre inteiro, entre zero e a diferença.
