# 0002: Drizzle ORM com migrações SQL revisadas, em vez de Prisma

**Situação:** aceita. Desvia do plano geral do portfólio, que previa Prisma.

## Contexto

O núcleo da persistência é SQL de concorrência: `SELECT ... FOR UPDATE SKIP LOCKED` nas filas,
`UPDATE` condicional para reservar reembolso, `INSERT ... ON CONFLICT DO NOTHING` na caixa de
entrada, índices parciais, gatilhos e permissões por coluna. Isso precisa ser escrito e revisado
como SQL.

## Decisão

Drizzle ORM com o driver `pg`. O schema em TypeScript gera a migração inicial
(`drizzle-kit generate`), que é revisada e versionada; gatilhos, permissões e o catálogo são
migrações escritas à mão (`drizzle/0001`, `0002`). O serviço `migrate` aplica tudo como
`pagamentos_owner`; a aplicação conecta como `pagamentos_app`.

## Alternativas descartadas

- **Prisma:** não expressa `SKIP LOCKED` nem `UPDATE` condicional sem cair em `$queryRaw`, o que
  divide o acesso ao banco em dois mundos (tipado e cru). O motor separado também pesa na imagem.
- **SQL cru com `pg`:** controle total, mas perde a tipagem das linhas e do resultado.
- **TypeORM:** mesmo problema do Prisma, com mais mágica de entidade.

## Consequências

- Toda consulta é tipada e lê como SQL; as filas e a reserva de reembolso são consultas Drizzle,
  sem string crua, exceto expressões pontuais com `sql\`\`` parametrizado.
- Filtros opcionais usam `and()`, que descarta `undefined`: nada de `(:x IS NULL OR ...)`, a
  lição do projeto de estoque (o plano genérico perdia o índice).
