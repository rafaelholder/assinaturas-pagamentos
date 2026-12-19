import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import Stripe from 'stripe';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GatewayStripe } from '../../src/adaptadores/gateway/gateway-stripe.js';
import { VerificadorStripe } from '../../src/adaptadores/gateway/verificador-webhook.js';
import { assinarPayload } from '../../src/simulador/simulador.js';

const STRIPE_MOCK =
  'stripe/stripe-mock:v0.208.0@sha256:ecaee43a151c7313ada1c02db1ef299da6b0d1cee8f0b9414a8ac1df980c5dbf';
const segredo = 'whsec_contrato_0123456789abcdef';

describe('contrato: assinatura de webhook compatível com o SDK oficial', () => {
  const sdk = new Stripe('sk_test_contrato');
  const payload = JSON.stringify({
    id: 'evt_contrato',
    type: 'invoice.paid',
    created: Math.floor(Date.now() / 1000),
    data: { object: { id: 'in_1' } },
  });

  it('o verificador da aplicação aceita o cabeçalho gerado pelo SDK do Stripe', () => {
    const cabecalho = sdk.webhooks.generateTestHeaderString({ payload, secret: segredo });
    const evento = new VerificadorStripe(segredo).verificar(Buffer.from(payload), cabecalho, new Date());
    expect(evento).toMatchObject({ id: 'evt_contrato', tipo: 'FATURA_PAGA', faturaGatewayId: 'in_1' });
  });

  it('o SDK do Stripe aceita o cabeçalho gerado pelo simulador', () => {
    const evento = sdk.webhooks.constructEvent(payload, assinarPayload(payload, segredo), segredo);
    expect(evento.id).toBe('evt_contrato');
  });

  it('aceita segredo novo e antigo durante a troca', () => {
    const verificador = new VerificadorStripe(`whsec_novo_0123456789abcdef,${segredo}`);
    expect(() =>
      verificador.verificar(Buffer.from(payload), assinarPayload(payload, segredo), new Date()),
    ).not.toThrow();
  });
});

describe('contrato: adaptador contra o stripe-mock (API oficial em OpenAPI, sem conta)', () => {
  let mock: StartedTestContainer;
  let gateway: GatewayStripe;

  beforeAll(async () => {
    mock = await new GenericContainer(STRIPE_MOCK)
      .withExposedPorts(12111)
      .withWaitStrategy(Wait.forListeningPorts())
      .start();
    gateway = new GatewayStripe({
      chave: 'sk_test_123',
      urlDaApi: `http://${mock.getHost()}:${mock.getMappedPort(12111)}`,
      urlDeSucesso: 'http://localhost:3000/checkout/sucesso',
      urlDeCancelamento: 'http://localhost:3000/checkout/cancelado',
      timeoutMs: 5000,
    });
  });
  afterAll(() => mock.stop());

  it('cria preço, cliente e sessão de checkout com os parâmetros aceitos pela API', async () => {
    const preco = await gateway.garantirPreco(
      { chave: 'basico_mensal', nomeDoProduto: 'Básico', valorCentavos: 2990 },
      'preco:contrato',
    );
    expect(preco).toMatch(/^price_/);
    const cliente = await gateway.criarCliente(
      { clienteId: 'c1', email: 'cliente@exemplo.test' },
      'cliente:contrato',
    );
    expect(cliente).toMatch(/^cus_/);
    // LGPD: a anonimização na exclusão de conta usa parâmetros que a API aceita (vazio apaga).
    await expect(
      gateway.anonimizarCliente(cliente, 'anonimizado+c1@invalido.test', 'anonimizar:contrato'),
    ).resolves.toBeUndefined();
    const sessao = await gateway.criarCheckout(
      {
        assinaturaId: '00000000-0000-7000-8000-000000000001',
        gatewayClienteId: cliente,
        gatewayPrecoId: preco,
        diasDeTrial: 14,
      },
      'checkout:contrato',
    );
    expect(sessao.id).toMatch(/^cs_/);
    expect(sessao.expiraEm).toBeInstanceOf(Date);
  });

  it('lê assinatura e fatura no formato da versão fixada do SDK', async () => {
    const assinatura = await gateway.obterAssinatura('sub_123');
    expect(assinatura.id).toMatch(/^sub_/);
    expect(assinatura.fimDoPeriodo.getTime()).toBeGreaterThan(0);
    const fatura = await gateway.obterFatura('in_123');
    expect(fatura.id).toMatch(/^in_/);
    expect(Number.isInteger(fatura.valorCentavos)).toBe(true);
  });

  it('troca de preço, cancelamento no fim e reembolso usam parâmetros válidos', async () => {
    await expect(
      gateway.trocarPreco(
        {
          gatewayAssinaturaId: 'sub_123',
          itemId: 'si_123',
          gatewayPrecoId: 'price_123',
          cobrarProporcionalAgora: true,
        },
        'troca:contrato',
      ),
    ).resolves.toBeDefined();
    await expect(
      gateway.definirCancelamentoNoFim('sub_123', true, 'cancelar:contrato'),
    ).resolves.toBeDefined();
    const reembolso = await gateway.reembolsar(
      { gatewayPagamentoId: 'pi_123', valorCentavos: 100, reembolsoId: 'r1' },
      'reembolso:contrato',
    );
    expect(['CONCLUIDO', 'PENDENTE', 'FALHOU']).toContain(reembolso.estado);
  });

  // O stripe-mock valida tipos do OpenAPI (não regras como valor mínimo): inteiro quebrado é recusado.
  it('parâmetro recusado pela API vira erro de aplicação (definitivo), não 502', async () => {
    await expect(
      gateway.reembolsar(
        { gatewayPagamentoId: 'pi_123', valorCentavos: 1.5, reembolsoId: 'r2' },
        'reembolso:invalido',
      ),
    ).rejects.toMatchObject({ name: 'ErroDeAplicacao' });
  });
});
