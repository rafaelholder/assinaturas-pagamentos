import { randomInt } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { conflito } from '../../aplicacao/erros.js';
import type { Repositorios, UnidadeDeTrabalho } from '../../aplicacao/portas.js';
import { repositoriosDa, type Banco } from './repositorios.js';
import * as schema from './schema.js';

export interface ConfiguracaoDoBanco {
  url: string;
  maximoDeConexoes: number;
}

export function criarPool(config: ConfiguracaoDoBanco): pg.Pool {
  return new pg.Pool({
    connectionString: config.url,
    max: config.maximoDeConexoes,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    application_name: 'assinaturas-pagamentos',
  });
}

export function criarBanco(pool: pg.Pool): Banco {
  return drizzle({ client: pool, schema, casing: 'snake_case' });
}

/** Aplica drizzle/ como dono do schema. Roda no passo "migrate" do Compose e nos testes. */
export async function migrar(url: string, pasta = 'drizzle'): Promise<void> {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await migrate(drizzle({ client: pool, casing: 'snake_case' }), { migrationsFolder: pasta });
  } finally {
    await pool.end();
  }
}

/** Código SQLSTATE, mesmo quando o Drizzle embrulha o erro do driver. */
export function codigoSql(erro: unknown): string | undefined {
  let atual: unknown = erro;
  for (let i = 0; i < 4 && atual && typeof atual === 'object'; i++) {
    const codigo = (atual as { code?: unknown }).code;
    if (typeof codigo === 'string' && /^[0-9A-Z]{5}$/.test(codigo)) return codigo;
    atual = (atual as { cause?: unknown }).cause;
  }
  return undefined;
}

const REPETIVEIS = new Set(['40001', '40P01']); // serialização, deadlock

export class UnidadeDeTrabalhoPg implements UnidadeDeTrabalho {
  constructor(
    private readonly banco: Banco,
    private readonly maximoDeTentativas = 3,
  ) {}

  async executar<T>(trabalho: (r: Repositorios) => Promise<T>): Promise<T> {
    for (let tentativa = 1; ; tentativa++) {
      try {
        return await this.banco.transaction((tx) => trabalho(repositoriosDa(tx)));
      } catch (erro) {
        const codigo = codigoSql(erro);
        if (codigo && REPETIVEIS.has(codigo) && tentativa < this.maximoDeTentativas) {
          await new Promise((r) => setTimeout(r, 10 * tentativa + randomInt(20)));
          continue;
        }
        if (codigo === '23505') {
          throw conflito('CONFLITO_DE_UNICIDADE', 'O registro já existe (pedido concorrente ou repetido).');
        }
        if (codigo === '55P03') {
          throw conflito('RECURSO_OCUPADO', 'O recurso está sendo alterado por outro pedido; tente de novo.');
        }
        throw erro;
      }
    }
  }
}
