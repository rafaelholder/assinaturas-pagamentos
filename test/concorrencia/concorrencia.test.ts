import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ServicoDeCarencia } from '../../src/aplicacao/servicos/jobs.js';
import { ServicoDeWebhooks } from '../../src/aplicacao/servicos/webhooks.js';
import { assinarPayload } from '../../src/simulador/simulador.js';
import { subirAplicacao, type AplicacaoDeTeste } from '../apoio/aplicacao.js';
import { abrirCheckout, assinaturaNoBanco, chave, clienteNovo } from '../apoio/fluxos.js';

let t: AplicacaoDeTeste;
let precos: Record<string, string>;
const segredo = 'whsec_teste_local_0123456789abcdef';

beforeAll(async () => {
  t = await subirAplicacao({
    LIMITE_CHECKOUT_POR_MINUTO: '10000',
    LIMITE_POR_MINUTO: '10000',
    DB_MAX_CONEXOES: '30',
  });
  precos = Object.fromEntries((await t.precos()).map((p) => [p.codigo, p.id]));
});
afterAll(() => t.fechar());

describe('concorrência', () => {
  it('RN-11: 20 checkouts paralelos do mesmo cliente criam 1 assinatura e 1 sessão', async () => {
    const token = await clienteNovo(t);
    const respostas = await Promise.all(
      Array.from({ length: 20 }, () =>
        t.http
          .post('/assinaturas/checkout')
          .set('authorization', `Bearer ${token}`)
          .set('idempotency-key', chave())
          .send({ precoId: precos['pro'] }),
      ),
    );
    const ok = respostas.filter((r) => r.status === 201);
    expect(ok.length).toBeGreaterThan(0);
    for (const r of respostas) expect([201, 409]).toContain(r.status);
    expect(new Set(ok.map((r) => r.body.assinaturaId)).size).toBe(1);
    expect(new Set(ok.map((r) => r.body.checkoutUrl)).size).toBe(1);
    const [linha] = await t.banco.consultar<{ n: string }>(
      `select count(*) as n from assinatura where id = $1 or cliente_id = (select cliente_id from assinatura where id = $1)`,
      [ok[0]!.body.assinaturaId],
    );
    expect(Number(linha!.n)).toBe(1);
  });

  it('RN-07: o mesmo webhook 10 vezes em paralelo entra uma vez só', async () => {
    const evento = JSON.stringify({
      id: `evt_${crypto.randomUUID()}`,
      type: 'customer.created',
      created: Math.floor(Date.now() / 1000),
      data: { object: {} },
    });
    const respostas = await Promise.all(
      Array.from({ length: 10 }, () =>
        t.http
          .post('/webhooks/stripe')
          .set('content-type', 'application/json')
          .set('stripe-signature', assinarPayload(evento, segredo))
          .send(evento),
      ),
    );
    expect(respostas.every((r) => r.status === 200)).toBe(true);
    expect(respostas.filter((r) => r.body.duplicado === false)).toHaveLength(1);
  });

  it('4 workers e 200 eventos: cada evento é processado exatamente uma vez (SKIP LOCKED)', async () => {
    const prefixo = `evt_lote_${crypto.randomUUID().slice(0, 8)}`;
    for (let i = 0; i < 200; i++) {
      const evento = JSON.stringify({
        id: `${prefixo}_${i}`,
        type: 'customer.updated',
        created: Math.floor(Date.now() / 1000),
        data: { object: {} },
      });
      await t.http
        .post('/webhooks/stripe')
        .set('content-type', 'application/json')
        .set('stripe-signature', assinarPayload(evento, segredo))
        .send(evento)
        .expect(200);
    }
    const servico = t.app.get(ServicoDeWebhooks);
    const contagens = await Promise.all(
      Array.from({ length: 4 }, async () => {
        let n = 0;
        while (await servico.processarProximo()) n++;
        return n;
      }),
    );
    expect(contagens.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(200);
    const linhas = await t.banco.consultar<{ estado: string; tentativas: number }>(
      'select estado, tentativas from webhook_evento where id like $1',
      [`${prefixo}_%`],
    );
    expect(linhas).toHaveLength(200);
    expect(linhas.every((l) => l.estado === 'IGNORADO' && l.tentativas === 1)).toBe(true);
    expect(contagens.filter((c) => c > 0).length).toBeGreaterThan(1);
  });

  it('RN-09: 10 reembolsos parciais paralelos nunca somam mais que o pago', async () => {
    const token = await clienteNovo(t);
    const { sessaoId } = await abrirCheckout(t, token, precos['basico']!);
    // Cliente novo ganha trial; renovar sai do trial e gera o primeiro pagamento real.
    t.simulador.pagarCheckout(sessaoId, true);
    await t.processarTudo();
    const [a] = await t.banco.consultar<{ id: string; gateway_assinatura_id: string }>(
      'select id, gateway_assinatura_id from assinatura where checkout_sessao_id = $1',
      [sessaoId],
    );
    t.simulador.renovar(a!.gateway_assinatura_id, true);
    await t.processarTudo();
    const [p] = await t.banco.consultar<{ id: string; valor_centavos: string }>(
      'select p.id, p.valor_centavos from pagamento p join fatura f on f.id = p.fatura_id where f.assinatura_id = $1',
      [a!.id],
    );
    expect(Number(p!.valor_centavos)).toBe(2990);
    const admin = await t.token('admin');
    const respostas = await Promise.all(
      Array.from({ length: 10 }, () =>
        t.http
          .post(`/admin/pagamentos/${p!.id}/reembolsos`)
          .set('authorization', `Bearer ${admin}`)
          .set('idempotency-key', chave())
          .send({ valorCentavos: 1000, motivo: 'reembolso paralelo de teste' }),
      ),
    );
    expect(respostas.filter((r) => r.status === 201)).toHaveLength(2);
    expect(respostas.filter((r) => r.status === 409)).toHaveLength(8);
    const [depois] = await t.banco.consultar<{ reembolsado_centavos: string }>(
      'select reembolsado_centavos from pagamento where id = $1',
      [p!.id],
    );
    expect(Number(depois!.reembolsado_centavos)).toBe(2000);
  });

  it('RN-05: job de carência e pagamento ao mesmo tempo terminam consistentes', async () => {
    const token = await clienteNovo(t);
    const { assinaturaId, sessaoId } = await abrirCheckout(t, token, precos['basico']!);
    t.simulador.pagarCheckout(sessaoId, true);
    await t.processarTudo();
    const sub = (await assinaturaNoBanco(t, assinaturaId)).gateway_assinatura_id;
    t.simulador.renovar(sub, false);
    await t.processarTudo();
    expect((await assinaturaNoBanco(t, assinaturaId)).estado).toBe('INADIMPLENTE');
    // Carência vencida (como dono, só para montar o cenário).
    await t.banco.consultar(
      `update assinatura set inadimplente_desde = now() - interval '8 days' where id = $1`,
      [assinaturaId],
    );
    t.simulador.retentar(sub, true);
    await t.simulador.entregarPendentes();
    const webhooks = t.app.get(ServicoDeWebhooks);
    const carencia = t.app.get(ServicoDeCarencia);
    await Promise.all([
      (async () => {
        while (await webhooks.processarProximo());
      })(),
      carencia.suspenderVencidas(),
    ]);
    await t.processarTudo();
    const final = await assinaturaNoBanco(t, assinaturaId);
    expect(final.estado).toBe('ATIVA');
    expect(final.inadimplente_desde).toBeNull();
  });
});
