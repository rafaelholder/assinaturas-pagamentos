import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { UnidadeDeTrabalhoPg, criarBanco, criarPool } from '../../src/adaptadores/persistencia/banco.js';
import type { Banco } from '../../src/adaptadores/persistencia/repositorios.js';
import { SENHA_APP, SENHA_OWNER, SENHA_RETENCAO } from './global.js';

export interface BancoDeTeste {
  nome: string;
  urlApp: string;
  urlOwner: string;
  /** Papel do job de retenção: só SELECT e DELETE em email_saida. */
  urlRetencao: string;
  pool: pg.Pool;
  banco: Banco;
  uow: UnidadeDeTrabalhoPg;
  /** Consulta como dono (para conferir estado sem passar pela aplicação). */
  consultar<T extends pg.QueryResultRow>(sql: string, valores?: unknown[]): Promise<T[]>;
  fechar(): Promise<void>;
}

/** Banco novo, clonado do modelo migrado. A aplicação conecta como pagamentos_app (sem DDL nem DELETE). */
export async function criarBancoDeTeste(maximoDeConexoes = 20): Promise<BancoDeTeste> {
  const { host, porta, usuario, senha } = inject('pg');
  const nome = `t_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ host, port: porta, user: usuario, password: senha, database: 'postgres' });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${nome} TEMPLATE modelo OWNER pagamentos_owner`);
  await admin.query(`GRANT CONNECT ON DATABASE ${nome} TO pagamentos_app, pagamentos_retencao`);
  await admin.end();

  const urlApp = `postgres://pagamentos_app:${SENHA_APP}@${host}:${porta}/${nome}`;
  const urlOwner = `postgres://pagamentos_owner:${SENHA_OWNER}@${host}:${porta}/${nome}`;
  const urlRetencao = `postgres://pagamentos_retencao:${SENHA_RETENCAO}@${host}:${porta}/${nome}`;
  const pool = criarPool({ url: urlApp, maximoDeConexoes });
  const banco = criarBanco(pool);
  const dono = new pg.Pool({ connectionString: urlOwner, max: 2 });
  return {
    nome,
    urlApp,
    urlOwner,
    urlRetencao,
    pool,
    banco,
    uow: new UnidadeDeTrabalhoPg(banco),
    async consultar(sql, valores) {
      return (await dono.query(sql, valores)).rows;
    },
    async fechar() {
      await pool.end();
      await dono.end();
    },
  };
}
