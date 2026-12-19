import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { subirAplicacao, type AplicacaoDeTeste, type Usuario } from '../apoio/aplicacao.js';

let t: AplicacaoDeTeste;
let precoBasico: string;
const chave = () => `tit-${crypto.randomUUID()}`;
const SUB_DO_CLIENTE3 = '00000000-0000-4000-8000-000000000003';

beforeAll(async () => {
  t = await subirAplicacao({ LIMITE_CHECKOUT_POR_MINUTO: '1000' });
  precoBasico = (await t.precos()).find((p) => p.codigo === 'basico')!.id;
});
afterAll(() => t.fechar());

async function comAssinaturaAtiva(usuario: Usuario): Promise<string> {
  const token = await t.token(usuario);
  const r = await t.http
    .post('/assinaturas/checkout')
    .set('authorization', `Bearer ${token}`)
    .set('idempotency-key', chave())
    .send({ precoId: precoBasico })
    .expect(201);
  const [s] = await t.banco.consultar<{ checkout_sessao_id: string }>(
    'select checkout_sessao_id from assinatura where id = $1',
    [r.body.assinaturaId],
  );
  t.simulador.pagarCheckout(s!.checkout_sessao_id, true);
  await t.processarTudo();
  return r.body.assinaturaId;
}

async function idsDoCliente(sql: string, clienteId: string): Promise<string[]> {
  return (await t.banco.consultar<{ id: string }>(sql, [clienteId])).map((l) => l.id).sort();
}

const CONSULTAS = {
  assinaturas: 'select id from assinatura where cliente_id = $1',
  faturas: 'select f.id from fatura f join assinatura a on a.id = f.assinatura_id where a.cliente_id = $1',
  pagamentos: `select p.id from pagamento p join fatura f on f.id = p.fatura_id
               join assinatura a on a.id = f.assinatura_id where a.cliente_id = $1`,
  reembolsos: `select r.id from reembolso r join pagamento p on p.id = r.pagamento_id
               join fatura f on f.id = p.fatura_id join assinatura a on a.id = f.assinatura_id
               where a.cliente_id = $1`,
} as const;

describe('LGPD: exportação dos dados do titular (art. 18, II e V)', () => {
  it('RN-13: a exportação do cliente1 traz todos os registros dele e nenhum do cliente2', async () => {
    const assinatura1 = await comAssinaturaAtiva('cliente1');
    await comAssinaturaAtiva('cliente2');
    // A primeira assinatura começa em trial (sem cobrança): a renovação gera fatura paga.
    const [g] = await t.banco.consultar<{ gateway_assinatura_id: string }>(
      'select gateway_assinatura_id from assinatura where id = $1',
      [assinatura1],
    );
    t.simulador.renovar(g!.gateway_assinatura_id, true);
    await t.processarTudo();
    const [pagamento] = await t.banco.consultar<{ id: string }>(
      'select p.id from pagamento p join fatura f on f.id = p.fatura_id where f.assinatura_id = $1',
      [assinatura1],
    );
    await t.http
      .post(`/admin/pagamentos/${pagamento!.id}/reembolsos`)
      .set('authorization', `Bearer ${await t.token('admin')}`)
      .set('idempotency-key', chave())
      .send({ valorCentavos: 500, motivo: 'Cortesia de teste' })
      .expect(201);

    const r = await t.http
      .get('/me/dados')
      .set('authorization', `Bearer ${await t.token('cliente1')}`)
      .expect(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body.conta).toMatchObject({ nome: 'Cliente Um', email: 'cliente1@exemplo.test' });

    const [{ id: cliente1 }] = (await t.banco.consultar<{ id: string }>(
      `select id from cliente where email = 'cliente1@exemplo.test'`,
    )) as [{ id: string }];
    const [{ id: cliente2 }] = (await t.banco.consultar<{ id: string }>(
      `select id from cliente where email = 'cliente2@exemplo.test'`,
    )) as [{ id: string }];
    for (const [secao, sql] of Object.entries(CONSULTAS)) {
      const exportados = (r.body[secao] as { id: string }[]).map((x) => x.id).sort();
      expect(exportados.length, secao).toBeGreaterThan(0);
      expect(exportados, secao).toEqual(await idsDoCliente(sql, cliente1));
    }
    const [{ emails }] = (await t.banco.consultar<{ emails: string }>(
      'select count(*) as emails from email_saida where cliente_id = $1',
      [cliente1],
    )) as [{ emails: string }];
    expect(r.body.emails).toHaveLength(Number(emails));

    // Nada do cliente2, e nada de terceiro (quem da equipe pediu o reembolso).
    const texto = JSON.stringify(r.body);
    expect(texto).not.toContain('cliente2@exemplo.test');
    for (const sql of Object.values(CONSULTAS)) {
      for (const id of await idsDoCliente(sql, cliente2)) expect(texto).not.toContain(id);
    }
    const [{ solicitado_por }] = (await t.banco.consultar<{ solicitado_por: string }>(
      'select solicitado_por from reembolso limit 1',
    )) as [{ solicitado_por: string }];
    expect(texto).not.toContain(solicitado_por);
    expect(texto).not.toContain('gateway');

    // A exportação fica registrada (LGPD art. 37).
    const auditoria = await t.banco.consultar(
      `select 1 from auditoria where acao = 'DADOS_EXPORTADOS' and entidade_id = $1`,
      [cliente1],
    );
    expect(auditoria).toHaveLength(1);
  });

  it('quem nunca assinou recebe a exportação vazia', async () => {
    const r = await t.http
      .get('/me/dados')
      .set('authorization', `Bearer ${await t.token('cliente3')}`)
      .expect(200);
    expect(r.body).toMatchObject({
      conta: null,
      assinaturas: [],
      faturas: [],
      pagamentos: [],
      reembolsos: [],
      emails: [],
    });
  });
});

describe('LGPD: eliminação nos terceiros (art. 18, VI)', () => {
  it('quem nunca assinou: a exclusão agenda só a do Keycloak, uma vez', async () => {
    const token = await t.token('cliente3');
    await t.http.delete('/me').set('authorization', `Bearer ${token}`).expect(204);
    await t.http.delete('/me').set('authorization', `Bearer ${token}`).expect(204);
    const tarefas = await t.banco.consultar<{ destino: string; estado: string }>(
      'select destino, estado from eliminacao_externa where referencia = $1',
      [SUB_DO_CLIENTE3],
    );
    expect(tarefas).toEqual([{ destino: 'IDENTIDADE', estado: 'PENDENTE' }]);
    expect(await t.eliminarExternos()).toBe(1);
    expect(t.identidade.excluidos).toEqual([SUB_DO_CLIENTE3]);
  });

  it('Keycloak fora do ar: tenta de novo depois e conclui; esgotadas as tentativas, fica em ERRO', async () => {
    const [{ id }] = (await t.banco.consultar<{ id: string }>(
      `insert into eliminacao_externa (destino, referencia) values ('IDENTIDADE', $1) returning id`,
      ['11111111-1111-4111-8111-111111111111'],
    )) as [{ id: string }];
    const [{ id: esgotada }] = (await t.banco.consultar<{ id: string }>(
      `insert into eliminacao_externa (destino, referencia, tentativas) values ('IDENTIDADE', $1, 8) returning id`,
      ['22222222-2222-4222-8222-222222222222'],
    )) as [{ id: string }];
    const estado = async (linha: string) =>
      (
        await t.banco.consultar<{
          estado: string;
          tentativas: number;
          erro: string | null;
          referencia: string | null;
        }>('select estado, tentativas, erro, referencia from eliminacao_externa where id = $1', [linha])
      )[0];

    t.identidade.falhar = true;
    expect(await t.eliminarExternos()).toBe(2);
    expect(await estado(id)).toMatchObject({
      estado: 'PENDENTE',
      tentativas: 1,
      erro: 'Keycloak fora do ar (simulado)',
    });
    expect(await estado(esgotada)).toMatchObject({ estado: 'ERRO', tentativas: 9 });

    // Ainda dentro da espera: nada a fazer.
    t.identidade.falhar = false;
    expect(await t.eliminarExternos()).toBe(0);
    t.relogio.avancarDias(1);
    try {
      expect(await t.eliminarExternos()).toBe(1);
    } finally {
      t.relogio.voltarAoNormal();
    }
    expect(await estado(id)).toMatchObject({ estado: 'CONCLUIDA', referencia: null, erro: null });
    // A esgotada continua com a referência, para alguém resolver à mão.
    expect(await estado(esgotada)).toMatchObject({
      estado: 'ERRO',
      referencia: '22222222-2222-4222-8222-222222222222',
    });
  });
});
