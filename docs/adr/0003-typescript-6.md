# 0003: TypeScript 6.0, não 7

**Situação:** aceita em 16/12/2026. Rever quando as dependências abaixo aceitarem o 7.

## Contexto

O TypeScript 7 (compilador nativo) é a versão mais nova. O plano previa conferir se ele
funcionaria com os decorators do Nest.

## Decisão

Fixar `typescript@6.0.3`. Na data da decisão:

- `typescript-eslint@8.76.0` declara `typescript >=4.8.4 <6.1.0` como dependência par;
- `@nestjs/swagger@12.1.3` declara `typescript ^5.5 || ^6.0`.

Com o 7, o lint com checagem de tipos não instala sem `--force` e o Swagger fica fora do
suportado. Os decorators legados (`experimentalDecorators` e `emitDecoratorMetadata`) funcionam
no 6; nos testes, o Vitest compila com SWC, que também os suporta.

## Alternativas descartadas

- TypeScript 7 com `--force` ou `overrides`: funciona até o dia em que não funciona, e ninguém
  sabe por quê.
- TypeScript 7 sem typescript-eslint: perde as regras que pegaram bugs reais aqui
  (`no-floating-promises` achou testes de propriedade que não aguardavam o `fc.assert`).

## Consequências

- O Dependabot vai propor o 7; a atualização só entra quando as duas dependências o aceitarem.
