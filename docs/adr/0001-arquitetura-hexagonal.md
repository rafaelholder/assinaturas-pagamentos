# 0001: Arquitetura hexagonal com fronteiras checadas

**Situação:** aceita.

## Contexto

O valor deste serviço está nas regras de cobrança: a máquina de estados, o proporcional, a
carência, o trial único. Elas precisam de teste rápido e não podem depender de como o Nest monta
a requisição, de como o Drizzle escreve SQL ou de que gateway está do outro lado.

## Decisão

- `src/dominio`: funções e tipos puros, sem dependência além de `node:crypto`.
- `src/aplicacao`: casos de uso e portas (`GatewayDePagamento`, `UnidadeDeTrabalho`,
  `Repositorios`, `Relogio`, `EnviadorDeEmail`, `VerificadorDeWebhook`).
- `src/adaptadores`: Nest, Drizzle, SDK do Stripe, jose, nodemailer, pino.

O `.dependency-cruiser.cjs` faz o lint falhar se `dominio` importar qualquer outra coisa, se
`aplicacao` importar infraestrutura, se houver ciclo, ou se o simulador e o sistema se
importarem. O mesmo conjunto de regras roda em `test/arquitetura`.

## Alternativas descartadas

- Módulos do Nest por funcionalidade, com serviços injetando repositórios do ORM: é o padrão da
  documentação do Nest, mas a regra de negócio acaba no serviço, misturada com o ORM.
- Pacotes separados num monorepo por camada: fronteira mais forte, peso demais para um serviço.

## Consequências

- O domínio é testado em milissegundos, com fast-check gerando sequências de estados.
- O relógio é uma porta: os testes avançam dias sem `sleep` nem mock global de `Date`.
- Há mais tipos e interfaces do que num CRUD do Nest. O registro dos serviços fica num lugar só
  (`NucleoModule`), com fábricas explícitas em vez de decorators nas classes de aplicação.
