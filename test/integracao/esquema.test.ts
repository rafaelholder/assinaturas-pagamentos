import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ESTADOS, podeTransicionar } from '../../src/dominio/estado-assinatura.js';
import { criarBancoDeTeste, type BancoDeTeste } from '../apoio/banco.js';

let b: BancoDeTeste;
let app: pg.Client;

beforeAll(async () => {
  b = await criarBancoDeTeste(2);
  app = new pg.Client({ connectionString: b.urlApp });
  await app.connect();
});
afterAll(async () => {
  await app.end();
  await b.fechar();
});

const comoApp = async (sql: string, valores: unknown[] = []) => {
  await app.query('begin');
  try {
    return await app.query(sql, valores);
  } finally {
    await app.query('rollback');
  }
};

describe('esquema e privilégios', () => {
  it('o enum do banco é a mesma lista do domínio', async () => {
    const linhas = await b.consultar<{ v: string }>(
      `select unnest(enum_range(null::estado_assinatura))::text as v`,
    );
    expect(linhas.map((l) => l.v)).toEqual([...ESTADOS]);
  });

  it('RN-02: o gatilho do banco aceita exatamente as transições do domínio', async () => {
    const [cliente] = await b.consultar<{ id: string }>(
      `insert into cliente (sujeito, nome, email) values ('s-esquema', 'X', 'x@exemplo.test') returning id`,
    );
    const [preco] = await b.consultar<{ id: string }>(`select id from preco limit 1`);
    const dono = new pg.Client({ connectionString: b.urlOwner });
    await dono.connect();
    try {
      for (const de of ESTADOS) {
        for (const para of ESTADOS) {
          await dono.query('begin');
          const { rows } = await dono.query(
            `insert into assinatura (cliente_id, preco_id, estado) values ($1, $2, $3) returning id`,
            [cliente!.id, preco!.id, de],
          );
          let aceitou = true;
          try {
            await dono.query('update assinatura set estado = $1 where id = $2', [para, rows[0].id]);
          } catch {
            aceitou = false;
          }
          await dono.query('rollback');
          expect(aceitou, `${de} -> ${para}`).toBe(de === para || podeTransicionar(de, para));
        }
      }
    } finally {
      await dono.end();
    }
  });

  it('PCI SAQ A: nenhuma coluna guarda dado de cartão', async () => {
    const colunas = await b.consultar<{ column_name: string }>(
      `select column_name from information_schema.columns where table_schema = 'public'`,
    );
    const suspeitas = colunas.filter((c) =>
      /(card|cartao|pan$|cvv|cvc|numero_do_cartao|validade)/i.test(c.column_name),
    );
    expect(suspeitas).toEqual([]);
  });

  it('a aplicação não apaga, não cria tabela e não altera valor de preço', async () => {
    for (const tabela of [
      'cliente',
      'assinatura',
      'fatura',
      'pagamento',
      'reembolso',
      'auditoria',
      'webhook_evento',
    ]) {
      await expect(comoApp(`delete from ${tabela}`)).rejects.toThrow(/permission denied/);
    }
    await expect(comoApp('create table invasora (id int)')).rejects.toThrow(/permission denied/);
    await expect(comoApp('update preco set valor_centavos = 1')).rejects.toThrow(/permission denied/);
    await expect(comoApp('update auditoria set acao = $1', ['X'])).rejects.toThrow(/permission denied/);
    await expect(comoApp(`update preco set gateway_preco_id = 'price_x' where false`)).resolves.toBeDefined();
  });

  it('a sessão da aplicação tem limites de tempo', async () => {
    const { rows } = await app.query(
      `select current_setting('lock_timeout') as lock, current_setting('statement_timeout') as stmt`,
    );
    expect(rows[0]).toEqual({ lock: '2s', stmt: '5s' });
  });

  it('invariantes de dinheiro estão no banco', async () => {
    await expect(
      b.consultar(
        `insert into preco (plano_id, chave, valor_centavos) select id, 'neg', -1 from plano limit 1`,
      ),
    ).rejects.toThrow(/preco_valor_positivo/);
    await expect(b.consultar(`update preco set valor_centavos = valor_centavos + 1`)).rejects.toThrow(
      /imutável/,
    );
  });

  it('RN-11: duas assinaturas não encerradas para o mesmo cliente violam o índice único', async () => {
    const [cliente] = await b.consultar<{ id: string }>(
      `insert into cliente (sujeito, nome, email) values ('s-rn11', 'Y', 'y@exemplo.test') returning id`,
    );
    const [preco] = await b.consultar<{ id: string }>(`select id from preco limit 1`);
    await b.consultar(`insert into assinatura (cliente_id, preco_id) values ($1, $2)`, [
      cliente!.id,
      preco!.id,
    ]);
    await expect(
      b.consultar(`insert into assinatura (cliente_id, preco_id) values ($1, $2)`, [cliente!.id, preco!.id]),
    ).rejects.toThrow(/assinatura_uma_vigente_por_cliente/);
  });
});
