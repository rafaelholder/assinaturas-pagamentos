import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ServicoDeCarencia } from '../../src/aplicacao/servicos/jobs.js';
import { subirAplicacao, type AplicacaoDeTeste } from '../apoio/aplicacao.js';
import { abrirCheckout, assinaturaNoBanco, clienteNovo } from '../apoio/fluxos.js';

let t: AplicacaoDeTeste;
let precos: Record<string, string>;

beforeAll(async () => {
  t = await subirAplicacao({ LIMITE_CHECKOUT_POR_MINUTO: '10000', LIMITE_POR_MINUTO: '10000' });
  precos = Object.fromEntries((await t.precos()).map((p) => [p.codigo, p.id]));
});
afterAll(() => t.fechar());

describe('RN-07: webhooks fora de ordem', () => {
  it('qualquer ordem de entrega leva ao mesmo estado final', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: 8, maxLength: 8 }),
        async (pesos) => {
          const token = await clienteNovo(t);
          const { assinaturaId, sessaoId } = await abrirCheckout(t, token, precos['basico']!);
          t.simulador.pagarCheckout(sessaoId, true); // 3 eventos
          const sub = t.simulador.eventosPendentes()[0]!.data.object as { id: string };
          t.simulador.renovar(sub.id, false); // 2 eventos
          t.simulador.retentar(sub.id, true); // 2 eventos
          const embaralhar = <T>(eventos: T[]): T[] =>
            eventos
              .map((e, i) => ({ e, peso: pesos[i % pesos.length]! + i * 1e-9 }))
              .sort((a, b) => a.peso - b.peso)
              .map((x) => x.e);
          await t.processarTudo(embaralhar);
          const final = await assinaturaNoBanco(t, assinaturaId);
          expect(final.estado).toBe('ATIVA');
          expect(final.preco_id).toBe(precos['basico']);
          const faturas = await t.banco.consultar<{ estado: string }>(
            'select estado from fatura where assinatura_id = $1',
            [assinaturaId],
          );
          expect(faturas.map((f) => f.estado).sort()).toEqual(['PAGA', 'PAGA']);
        },
      ),
      { numRuns: 12 },
    );
  });

  it('checkout expirado cancela a INCOMPLETA e devolve o direito ao trial', async () => {
    const token = await clienteNovo(t);
    const primeiro = await abrirCheckout(t, token, precos['basico']!);
    const r1 = await t.banco.consultar<{ com_trial: boolean }>(
      'select com_trial from assinatura where id = $1',
      [primeiro.assinaturaId],
    );
    expect(r1[0]!.com_trial).toBe(true);
    // Como o Stripe faz depois de 24 h sem pagamento.
    t.simulador.expirarCheckout(primeiro.sessaoId);
    await t.processarTudo();
    expect((await assinaturaNoBanco(t, primeiro.assinaturaId)).estado).toBe('CANCELADA');
    const segundo = await abrirCheckout(t, token, precos['basico']!);
    const r2 = await t.banco.consultar<{ com_trial: boolean }>(
      'select com_trial from assinatura where id = $1',
      [segundo.assinaturaId],
    );
    expect(r2[0]!.com_trial).toBe(true);
  });
});

describe('jobs', () => {
  it('RN-05: carência vencida suspende e avisa por e-mail; nova rodada não faz nada', async () => {
    const token = await clienteNovo(t);
    const { assinaturaId, sessaoId } = await abrirCheckout(t, token, precos['basico']!);
    t.simulador.pagarCheckout(sessaoId, true);
    await t.processarTudo();
    t.simulador.renovar((await assinaturaNoBanco(t, assinaturaId)).gateway_assinatura_id, false);
    await t.processarTudo();
    const carencia = t.app.get(ServicoDeCarencia);
    expect(await carencia.suspenderVencidas()).toBe(0);
    t.relogio.avancarDias(8);
    try {
      expect(await carencia.suspenderVencidas()).toBeGreaterThanOrEqual(1);
      expect(await carencia.suspenderVencidas()).toBe(0);
    } finally {
      t.relogio.voltarAoNormal();
    }
    expect((await assinaturaNoBanco(t, assinaturaId)).estado).toBe('SUSPENSA');
  });

  it('RN-08: conciliação registra divergência uma vez e não corrige sozinha', async () => {
    const token = await clienteNovo(t);
    const { assinaturaId, sessaoId } = await abrirCheckout(t, token, precos['basico']!);
    t.simulador.pagarCheckout(sessaoId, true);
    await t.processarTudo();
    await t.banco.consultar(
      `update assinatura set fim_do_periodo = fim_do_periodo + interval '3 days' where id = $1`,
      [assinaturaId],
    );
    const antes = await assinaturaNoBanco(t, assinaturaId);
    const admin = await t.token('admin');
    const r1 = await t.http.post('/admin/conciliacoes').set('authorization', `Bearer ${admin}`).expect(200);
    expect(r1.body.divergencias).toBeGreaterThanOrEqual(1);
    const r2 = await t.http.post('/admin/conciliacoes').set('authorization', `Bearer ${admin}`).expect(200);
    expect(r2.body.divergencias).toBe(0);
    const lista = await t.http
      .get('/admin/divergencias?limite=100')
      .set('authorization', `Bearer ${await t.token('suporte')}`)
      .expect(200);
    expect(
      lista.body.itens.filter(
        (d: { assinaturaId: string; campo: string }) =>
          d.assinaturaId === assinaturaId && d.campo === 'fim_do_periodo',
      ),
    ).toHaveLength(1);
    expect((await assinaturaNoBanco(t, assinaturaId)).fim_do_periodo).toEqual(antes.fim_do_periodo);
  });

  it('e-mail: falha de SMTP reagenda e a próxima tentativa entrega', async () => {
    await t.enviarEmails();
    const token = await clienteNovo(t);
    const { sessaoId } = await abrirCheckout(t, token, precos['basico']!);
    t.simulador.pagarCheckout(sessaoId, true);
    await t.processarTudo();
    t.emails.falhar = true;
    const antes = t.emails.enviados.length;
    await t.enviarEmails();
    expect(t.emails.enviados.length).toBe(antes);
    t.emails.falhar = false;
    t.relogio.avancarDias(1);
    try {
      expect(await t.enviarEmails()).toBeGreaterThanOrEqual(1);
    } finally {
      t.relogio.voltarAoNormal();
    }
    expect(t.emails.enviados.length).toBeGreaterThan(antes);
  });
});
