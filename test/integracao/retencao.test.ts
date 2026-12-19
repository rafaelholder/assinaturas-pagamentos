import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ServicoDeIdempotencia } from '../../src/aplicacao/servicos/idempotencia.js';
import { ServicoDeRetencao } from '../../src/aplicacao/servicos/retencao.js';
import { criarBanco, criarPool } from '../../src/adaptadores/persistencia/banco.js';
import { RetencaoPg } from '../../src/adaptadores/persistencia/retencao.js';
import {
  DIAS_DE_RETENCAO_EMAIL_COM_ERRO,
  DIAS_DE_RETENCAO_EMAIL_ENVIADO,
  HORAS_DE_VALIDADE_IDEMPOTENCIA,
} from '../../src/dominio/retencao.js';
import { criarBancoDeTeste, type BancoDeTeste } from '../apoio/banco.js';

const AGORA = new Date('2026-12-17T12:00:00Z');
const diasAtras = (dias: number) => new Date(AGORA.getTime() - dias * 86_400_000);
const horasAtras = (horas: number) => new Date(AGORA.getTime() - horas * 3_600_000);

let b: BancoDeTeste;
let poolDeRetencao: pg.Pool;
let clienteId: string;

beforeAll(async () => {
  b = await criarBancoDeTeste(2);
  poolDeRetencao = criarPool({ url: b.urlRetencao, maximoDeConexoes: 1 });
  const [c] = await b.consultar<{ id: string }>(
    `insert into cliente (sujeito, nome, email) values ('sub-retencao', 'Pessoa Sintética', 'retencao@exemplo.test')
     returning id`,
  );
  clienteId = c!.id;
});
afterAll(async () => {
  await poolDeRetencao.end();
  await b.fechar();
});

async function email(rotulo: string, estado: string, criadoEm: Date, enviadoEm: Date | null): Promise<void> {
  await b.consultar(
    `insert into email_saida (cliente_id, para, assunto, texto, estado, criado_em, enviado_em)
     values ($1, 'retencao@exemplo.test', $2, 'Olá, Pessoa Sintética.', $3, $4, $5)`,
    [clienteId, rotulo, estado, criadoEm, enviadoEm],
  );
}

describe('retenção da fila de e-mails (LGPD art. 16)', () => {
  it(`apaga enviados há mais de ${DIAS_DE_RETENCAO_EMAIL_ENVIADO} dias e erros há mais de ${DIAS_DE_RETENCAO_EMAIL_COM_ERRO}, em lotes`, async () => {
    const enviado = DIAS_DE_RETENCAO_EMAIL_ENVIADO;
    const erro = DIAS_DE_RETENCAO_EMAIL_COM_ERRO;
    await email('enviado-vencido-1', 'ENVIADO', diasAtras(enviado + 5), diasAtras(enviado + 1));
    await email('enviado-vencido-2', 'ENVIADO', diasAtras(enviado + 5), diasAtras(enviado + 2));
    await email('enviado-no-prazo', 'ENVIADO', diasAtras(enviado + 5), diasAtras(enviado - 1));
    await email('erro-vencido', 'ERRO', diasAtras(erro + 1), null);
    await email('erro-no-prazo', 'ERRO', diasAtras(erro - 1), null);
    // Pendente nunca é apagado pela retenção, por mais velho que seja: ainda tem finalidade.
    await email('pendente-antigo', 'PENDENTE', diasAtras(erro * 3), null);

    const servico = new ServicoDeRetencao(new RetencaoPg(criarBanco(poolDeRetencao)), { agora: () => AGORA });
    // Lote de 1: três lotes cheios (há mais a apagar) e o quarto vazio encerra.
    const rodadas: boolean[] = [];
    while (rodadas.length < 10) {
      const cheio = await servico.apagarLote(1);
      rodadas.push(cheio);
      if (!cheio) break;
    }
    expect(rodadas).toEqual([true, true, true, false]);

    const restantes = await b.consultar<{ assunto: string }>(
      'select assunto from email_saida order by assunto',
    );
    expect(restantes.map((r) => r.assunto)).toEqual(['enviado-no-prazo', 'erro-no-prazo', 'pendente-antigo']);
  });

  it(`RN-10: chave de idempotência com mais de ${HORAS_DE_VALIDADE_IDEMPOTENCIA} h é apagada`, async () => {
    const validade = HORAS_DE_VALIDADE_IDEMPOTENCIA;
    for (const [chave, criada] of [
      ['vencida-a', horasAtras(validade + 1)],
      ['vencida-b', horasAtras(validade * 10)],
      ['valida', horasAtras(validade - 1)],
    ] as const) {
      await b.consultar(
        `insert into idempotencia (sujeito, chave, impressao, estado, bloqueado_ate, criado_em)
         values ('sub-retencao', $1, 'x', 'CONCLUIDA', $2, $2)`,
        [chave, criada],
      );
    }
    const servico = new ServicoDeRetencao(new RetencaoPg(criarBanco(poolDeRetencao)), { agora: () => AGORA });
    expect(await servico.apagarLote()).toBe(false);
    const restantes = await b.consultar<{ chave: string }>('select chave from idempotencia order by chave');
    expect(restantes.map((r) => r.chave)).toEqual(['valida']);
  });

  it('RN-10: reenvio com uma chave vencida (ainda não apagada) é comando novo', async () => {
    let agora = AGORA;
    const servico = new ServicoDeIdempotencia(b.uow, { agora: () => agora });
    let execucoes = 0;
    const comando = () => {
      execucoes++;
      return Promise.resolve({ status: 201, corpo: { execucao: execucoes } });
    };
    const primeira = await servico.executar('sub-reenvio', 'chave-de-reenvio', 'impressao', comando);
    const repetida = await servico.executar('sub-reenvio', 'chave-de-reenvio', 'impressao', comando);
    expect(repetida).toEqual({ ...primeira, repetida: true });
    expect(execucoes).toBe(1);

    agora = new Date(AGORA.getTime() + (HORAS_DE_VALIDADE_IDEMPOTENCIA + 1) * 3_600_000);
    // Depois de vencer, até um pedido diferente com o mesmo valor de chave é aceito.
    const nova = await servico.executar('sub-reenvio', 'chave-de-reenvio', 'outra-impressao', comando);
    expect(nova).toEqual({ status: 201, corpo: { execucao: 2 }, repetida: false });
  });

  it('o papel de retenção só lê e apaga a fila de e-mails e a idempotência', async () => {
    const cliente = new pg.Client({ connectionString: b.urlRetencao });
    await cliente.connect();
    try {
      const negado = /permission denied/;
      await expect(cliente.query('select * from cliente')).rejects.toThrow(negado);
      await expect(cliente.query('delete from fatura')).rejects.toThrow(negado);
      await expect(cliente.query('delete from auditoria')).rejects.toThrow(negado);
      await expect(cliente.query(`update email_saida set para = 'x'`)).rejects.toThrow(negado);
      await expect(
        cliente.query(
          `insert into email_saida (cliente_id, para, assunto, texto) values ($1, 'a', 'b', 'c')`,
          [clienteId],
        ),
      ).rejects.toThrow(negado);
      await expect(cliente.query('create table invasora (id int)')).rejects.toThrow(negado);
      await expect(cliente.query('delete from eliminacao_externa')).rejects.toThrow(negado);
      await expect(cliente.query('delete from idempotencia where false')).resolves.toBeDefined();
    } finally {
      await cliente.end();
    }
  });

  it('a aplicação continua sem DELETE, inclusive na fila de e-mails', async () => {
    const app = new pg.Client({ connectionString: b.urlApp });
    await app.connect();
    try {
      await expect(app.query('delete from email_saida where false')).rejects.toThrow(/permission denied/);
    } finally {
      await app.end();
    }
  });
});
