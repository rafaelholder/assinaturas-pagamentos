import { readFileSync } from 'node:fs';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { migrar } from '../../src/adaptadores/persistencia/banco.js';

export const IMAGEM_POSTGRES =
  'postgres:18-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71';
export const SENHA_OWNER = 'senha-owner-de-teste';
export const SENHA_APP = 'senha-app-de-teste';
export const SENHA_RETENCAO = 'senha-retencao-de-teste';

declare module 'vitest' {
  export interface ProvidedContext {
    pg: { host: string; porta: number; usuario: string; senha: string };
  }
}

let container: StartedPostgreSqlContainer | undefined;

/**
 * Um Postgres para a execução inteira. Os papéis vêm do mesmo papeis.sql do Compose e o banco
 * "modelo" recebe as migrações; cada arquivo de teste clona o modelo (CREATE DATABASE ...
 * TEMPLATE), então os arquivos rodam em paralelo sem um ver os dados do outro.
 */
export default async function ({ provide }: TestProject) {
  container = await new PostgreSqlContainer(IMAGEM_POSTGRES)
    .withDatabase('modelo')
    .withUsername('postgres')
    .withPassword('postgres')
    .withCommand(['postgres', '-c', 'max_connections=300', '-c', 'fsync=off'])
    .start();
  const host = container.getHost();
  const porta = container.getPort();

  const sql = readFileSync('docker/postgres/papeis.sql', 'utf8')
    .replaceAll(":'senha_owner'", `'${SENHA_OWNER}'`)
    .replaceAll(":'senha_app'", `'${SENHA_APP}'`)
    .replaceAll(":'senha_retencao'", `'${SENHA_RETENCAO}'`)
    .replaceAll(':"banco"', '"modelo"');
  const admin = new pg.Client({
    host,
    port: porta,
    user: 'postgres',
    password: 'postgres',
    database: 'modelo',
  });
  await admin.connect();
  await admin.query(sql);
  await admin.end();

  await migrar(`postgres://pagamentos_owner:${SENHA_OWNER}@${host}:${porta}/modelo`);
  provide('pg', { host, porta, usuario: 'postgres', senha: 'postgres' });

  return async () => {
    await container?.stop();
  };
}
