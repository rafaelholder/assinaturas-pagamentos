import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { subirAplicacao, type AplicacaoDeTeste } from '../apoio/aplicacao.js';

let t: AplicacaoDeTeste;
let precos: Record<string, string>;

beforeAll(async () => {
  t = await subirAplicacao();
  precos = Object.fromEntries((await t.precos()).map((p) => [p.codigo, p.id]));
});
afterAll(() => t.fechar());

const chave = () => `teste-${crypto.randomUUID()}`;

async function gatewayId(assinaturaId: string): Promise<string> {
  const [linha] = await t.banco.consultar<{ gateway_assinatura_id: string }>(
    'select gateway_assinatura_id from assinatura where id = $1',
    [assinaturaId],
  );
  return linha!.gateway_assinatura_id;
}

describe('ciclo de vida completo de uma assinatura (simulador do gateway)', () => {
  let token: string;
  let assinaturaId: string;

  it('catálogo público lista os três planos com valores em centavos', async () => {
    const lista = await t.precos();
    expect(lista.map((p) => [p.codigo, p.valorCentavos])).toEqual([
      ['basico', 2990],
      ['pro', 7990],
      ['equipe', 19990],
    ]);
  });

  it('RN-03: primeiro checkout ganha trial; a assinatura nasce INCOMPLETA', async () => {
    token = await t.token('cliente1');
    const r = await t.http
      .post('/assinaturas/checkout')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', chave())
      .send({ precoId: precos['basico'] })
      .expect(201);
    expect(r.body.comTrial).toBe(true);
    expect(r.body.checkoutUrl).toMatch(/^http:\/\/simulador\.teste\/pagar\/cs_test_/);
    assinaturaId = r.body.assinaturaId;
    const minha = await t.http.get('/me/assinatura').set('authorization', `Bearer ${token}`).expect(200);
    expect(minha.body).toMatchObject({ estado: 'INCOMPLETA', temAcesso: false });
  });

  it('pagamento no checkout hospedado: webhook leva a TRIAL e manda e-mail', async () => {
    const sessao = (
      await t.banco.consultar<{ checkout_sessao_id: string }>(
        'select checkout_sessao_id from assinatura where id = $1',
        [assinaturaId],
      )
    )[0]!;
    t.simulador.pagarCheckout(sessao.checkout_sessao_id, true);
    await t.processarTudo();
    const minha = await t.http.get('/me/assinatura').set('authorization', `Bearer ${token}`).expect(200);
    expect(minha.body).toMatchObject({ estado: 'TRIAL', temAcesso: true, checkoutUrl: null });
    await t.enviarEmails();
    expect(t.emails.enviados.map((e) => e.assunto)).toContain('Seu período de teste começou');
  });

  it('fim do trial com pagamento aprovado: ATIVA, fatura paga e recibo', async () => {
    t.simulador.renovar(await gatewayId(assinaturaId), true);
    await t.processarTudo();
    const minha = await t.http.get('/me/assinatura').set('authorization', `Bearer ${token}`).expect(200);
    expect(minha.body.estado).toBe('ATIVA');
    const faturas = await t.http.get('/me/faturas').set('authorization', `Bearer ${token}`).expect(200);
    const pagas = faturas.body.itens.filter(
      (f: { estado: string; valorPagoCentavos: number }) => f.estado === 'PAGA' && f.valorPagoCentavos > 0,
    );
    expect(pagas).toHaveLength(1);
    expect(pagas[0].valorPagoCentavos).toBe(2990);
  });

  it('RN-04: upgrade cobra a diferença proporcional agora e troca o plano', async () => {
    const r = await t.http
      .post('/me/assinatura/plano')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', chave())
      .send({ precoId: precos['pro'] })
      .expect(200);
    expect(r.body.tipo).toBe('UPGRADE');
    expect(r.body.valorProporcionalEstimadoCentavos).toBeGreaterThan(4900);
    expect(r.body.valorProporcionalEstimadoCentavos).toBeLessThanOrEqual(5000);
    await t.processarTudo();
    const minha = await t.http.get('/me/assinatura').set('authorization', `Bearer ${token}`).expect(200);
    expect(minha.body.precoId).toBe(precos['pro']);
    const [soma] = await t.banco.consultar<{ total: string }>(
      `select sum(p.valor_centavos) as total from pagamento p join fatura f on f.id = p.fatura_id where f.motivo = 'ALTERACAO'`,
    );
    expect(Number(soma!.total)).toBe(r.body.valorProporcionalEstimadoCentavos);
  });

  it('RN-05: renovação recusada deixa INADIMPLENTE com acesso; a 4ª falha suspende', async () => {
    const sub = await gatewayId(assinaturaId);
    t.simulador.renovar(sub, false);
    await t.processarTudo();
    let minha = await t.http.get('/me/assinatura').set('authorization', `Bearer ${token}`).expect(200);
    expect(minha.body).toMatchObject({ estado: 'INADIMPLENTE', temAcesso: true, tentativasFalhas: 1 });

    for (let i = 0; i < 3; i++) t.simulador.retentar(sub, false);
    await t.processarTudo();
    minha = await t.http.get('/me/assinatura').set('authorization', `Bearer ${token}`).expect(200);
    expect(minha.body).toMatchObject({ estado: 'SUSPENSA', temAcesso: false, tentativasFalhas: 4 });
  });

  it('RN-05: pagamento depois da suspensão reativa', async () => {
    t.simulador.retentar(await gatewayId(assinaturaId), true);
    await t.processarTudo();
    const minha = await t.http.get('/me/assinatura').set('authorization', `Bearer ${token}`).expect(200);
    expect(minha.body).toMatchObject({
      estado: 'ATIVA',
      temAcesso: true,
      tentativasFalhas: 0,
      inadimplenteDesde: null,
    });
    await t.enviarEmails();
    const assuntos = t.emails.enviados.map((e) => e.assunto);
    expect(assuntos).toEqual(
      expect.arrayContaining([
        'Não conseguimos cobrar sua assinatura',
        'Assinatura suspensa',
        'Assinatura reativada',
      ]),
    );
  });

  it('RN-09: ADMIN acha o pagamento pela API e reembolsa parcialmente; o total nunca passa do pago', async () => {
    const admin = await t.token('admin');
    // Caminho do operador: assinatura -> faturas -> detalhe da fatura (com pagamentos).
    const faturas = await t.http
      .get(`/admin/assinaturas/${assinaturaId}/faturas`)
      .set('authorization', `Bearer ${admin}`)
      .expect(200);
    const ciclo = faturas.body.itens.find(
      (f: { motivo: string; estado: string }) => f.motivo === 'CICLO' && f.estado === 'PAGA',
    );
    const detalhe = await t.http
      .get(`/faturas/${ciclo.id}`)
      .set('authorization', `Bearer ${admin}`)
      .expect(200);
    expect(detalhe.body.pagamentos).toHaveLength(1);
    expect(JSON.stringify(detalhe.body)).not.toMatch(/pi_|in_|gateway/);
    const pagamento = {
      id: detalhe.body.pagamentos[0].id as string,
      valor_centavos: String(detalhe.body.pagamentos[0].valorCentavos),
    };
    await t.http
      .get(`/admin/assinaturas/${assinaturaId}/faturas`)
      .set('authorization', `Bearer ${await t.token('cliente1')}`)
      .expect(403);
    const r = await t.http
      .post(`/admin/pagamentos/${pagamento.id}/reembolsos`)
      .set('authorization', `Bearer ${admin}`)
      .set('idempotency-key', chave())
      .send({ valorCentavos: 1000, motivo: 'Cortesia por indisponibilidade' })
      .expect(201);
    expect(r.body.estado).toBe('CONCLUIDO');
    await t.http
      .post(`/admin/pagamentos/${pagamento.id}/reembolsos`)
      .set('authorization', `Bearer ${admin}`)
      .set('idempotency-key', chave())
      .send({ valorCentavos: Number(pagamento.valor_centavos), motivo: 'Tentativa acima do saldo' })
      .expect(409);
    const [linha] = await t.banco.consultar<{ reembolsado_centavos: string }>(
      'select reembolsado_centavos from pagamento where id = $1',
      [pagamento.id],
    );
    expect(Number(linha!.reembolsado_centavos)).toBe(1000);
  });

  it('RN-06: cancelamento vale no fim do período e pode ser desfeito', async () => {
    let r = await t.http
      .post('/me/assinatura/cancelamento')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', chave())
      .expect(200);
    expect(r.body).toMatchObject({ estado: 'CANCELAMENTO_AGENDADO', temAcesso: true });
    r = await t.http
      .delete('/me/assinatura/cancelamento')
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(r.body.estado).toBe('ATIVA');
    await t.http
      .post('/me/assinatura/cancelamento')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', chave())
      .expect(200);
    t.simulador.renovar(await gatewayId(assinaturaId), true);
    await t.processarTudo();
    await t.http.get('/me/assinatura').set('authorization', `Bearer ${token}`).expect(404);
    const a = await t.http
      .get(`/assinaturas/${assinaturaId}`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(a.body.estado).toBe('CANCELADA');
  });

  it('RN-03: o mesmo e-mail não ganha um segundo trial', async () => {
    const r = await t.http
      .post('/assinaturas/checkout')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', chave())
      .send({ precoId: precos['basico'] })
      .expect(201);
    expect(r.body.comTrial).toBe(false);
  });

  it('auditoria registrou as mudanças e é imutável', async () => {
    const admin = await t.token('admin');
    const r = await t.http
      .get(`/admin/auditoria?entidade=assinatura&entidadeId=${assinaturaId}&limite=100`)
      .set('authorization', `Bearer ${admin}`)
      .expect(200);
    const acoes = r.body.itens.map((i: { acao: string }) => i.acao);
    expect(acoes).toContain('ASSINATURA_ESTADO_ALTERADO');
    expect(acoes).toContain('UPGRADE_SOLICITADO');
    await expect(t.banco.consultar('update auditoria set acao = $1', ['ADULTERADO'])).rejects.toThrow(
      /somente inserção/,
    );
  });
});
