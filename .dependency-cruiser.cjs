/**
 * Fronteiras da arquitetura hexagonal (rodam no lint e em test/arquitetura).
 * domínio: só ele mesmo e módulos nativos do Node.
 * aplicação: domínio e zod/nada de framework, banco, gateway ou HTTP.
 * simulador: processo à parte; nem ele usa a aplicação, nem a aplicação usa ele.
 */
module.exports = {
  forbidden: [
    {
      name: 'dominio-isolado',
      severity: 'error',
      from: { path: '^src/dominio' },
      to: { pathNot: ['^src/dominio', '^node:'], dependencyTypesNot: ['core'] },
    },
    {
      name: 'aplicacao-sem-infraestrutura',
      severity: 'error',
      from: { path: '^src/aplicacao' },
      to: { pathNot: ['^src/(dominio|aplicacao)', '^node:'], dependencyTypesNot: ['core'] },
    },
    {
      name: 'simulador-isolado',
      severity: 'error',
      from: { path: '^src/simulador' },
      to: { path: '^src/(dominio|aplicacao|adaptadores|config)' },
    },
    {
      name: 'ninguem-usa-o-simulador',
      severity: 'error',
      from: { path: '^src/(dominio|aplicacao|adaptadores|config|main|worker|migrar)' },
      to: { path: '^src/simulador' },
    },
    { name: 'sem-ciclos', severity: 'error', from: {}, to: { circular: true } },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'node', 'default'],
      extensions: ['.ts', '.js'],
    },
  },
};
