import Stripe from 'stripe';
import { centavos } from '../../dominio/dinheiro.js';
import type { SituacaoNoGateway } from '../../dominio/sincronizacao.js';
import { ErroDeAplicacao } from '../../aplicacao/erros.js';
import type { EstadoFatura, Fatura } from '../../aplicacao/modelos.js';
import type {
  AssinaturaNoGateway,
  FaturaNoGateway,
  GatewayDePagamento,
  PagamentoNoGateway,
  SessaoDeCheckout,
} from '../../aplicacao/portas.js';

export interface ConfiguracaoStripe {
  chave: string;
  /** Vazio = api.stripe.com. No modo simulado aponta para o simulador; nos testes, para o stripe-mock. */
  urlDaApi: string | null;
  urlDeSucesso: string;
  urlDeCancelamento: string;
  timeoutMs: number;
}

/**
 * Adaptador único para o gateway: SDK oficial do Stripe. O mesmo código fala com o Stripe real
 * (modo de teste), com o simulador local e com o stripe-mock (contrato), mudando só a URL.
 */
export class GatewayStripe implements GatewayDePagamento {
  private readonly stripe: Stripe;

  constructor(private readonly config: ConfiguracaoStripe) {
    const destino = config.urlDaApi ? new URL(config.urlDaApi) : null;
    this.stripe = new Stripe(config.chave, {
      maxNetworkRetries: 2,
      timeout: config.timeoutMs,
      telemetry: false,
      ...(destino
        ? {
            host: destino.hostname,
            port: destino.port || (destino.protocol === 'https:' ? '443' : '80'),
            protocol: destino.protocol === 'https:' ? 'https' : 'http',
          }
        : {}),
    });
  }

  async garantirPreco(
    preco: { chave: string; nomeDoProduto: string; valorCentavos: number },
    chaveIdempotencia: string,
  ): Promise<string> {
    return traduzirErro(async () => {
      const existentes = await this.stripe.prices.list({
        lookup_keys: [preco.chave],
        active: true,
        limit: 1,
      });
      const atual = existentes.data[0];
      if (atual && atual.unit_amount === preco.valorCentavos && atual.currency === 'brl') return atual.id;
      const chave = `${chaveIdempotencia}:${preco.valorCentavos}`;
      const produto = await this.stripe.products.create(
        { name: preco.nomeDoProduto, metadata: { chave: preco.chave } },
        { idempotencyKey: `${chave}:produto` },
      );
      const criado = await this.stripe.prices.create(
        {
          product: produto.id,
          currency: 'brl',
          unit_amount: preco.valorCentavos,
          recurring: { interval: 'month' },
          lookup_key: preco.chave,
          transfer_lookup_key: true,
        },
        { idempotencyKey: chave },
      );
      return criado.id;
    });
  }

  criarCliente(cliente: { clienteId: string; email: string }, chaveIdempotencia: string): Promise<string> {
    return traduzirErro(async () => {
      const criado = await this.stripe.customers.create(
        { email: cliente.email, metadata: { cliente_id: cliente.clienteId } },
        { idempotencyKey: chaveIdempotencia },
      );
      return criado.id;
    });
  }

  anonimizarCliente(
    gatewayClienteId: string,
    emailAnonimo: string,
    chaveIdempotencia: string,
  ): Promise<void> {
    return traduzirErro(async () => {
      // String vazia apaga o campo na API do Stripe. O cliente fica (as faturas apontam para ele),
      // sem nome e com um e-mail que não leva a ninguém.
      await this.stripe.customers.update(
        gatewayClienteId,
        { email: emailAnonimo, name: '', phone: '', description: '' },
        { idempotencyKey: chaveIdempotencia },
      );
    });
  }

  criarCheckout(
    pedido: {
      assinaturaId: string;
      gatewayClienteId: string;
      gatewayPrecoId: string;
      diasDeTrial: number | null;
    },
    chaveIdempotencia: string,
  ): Promise<SessaoDeCheckout> {
    return traduzirErro(async () => {
      const metadata = { assinatura_id: pedido.assinaturaId };
      const sessao = await this.stripe.checkout.sessions.create(
        {
          mode: 'subscription',
          customer: pedido.gatewayClienteId,
          client_reference_id: pedido.assinaturaId,
          line_items: [{ price: pedido.gatewayPrecoId, quantity: 1 }],
          subscription_data: {
            metadata,
            ...(pedido.diasDeTrial ? { trial_period_days: pedido.diasDeTrial } : {}),
          },
          metadata,
          success_url: this.config.urlDeSucesso,
          cancel_url: this.config.urlDeCancelamento,
        },
        { idempotencyKey: chaveIdempotencia },
      );
      if (!sessao.url) throw new Error('sessão de checkout sem URL');
      return { id: sessao.id, url: sessao.url, expiraEm: new Date(sessao.expires_at * 1000) };
    });
  }

  obterAssinatura(gatewayAssinaturaId: string): Promise<AssinaturaNoGateway> {
    return traduzirErro(async () =>
      paraAssinatura(await this.stripe.subscriptions.retrieve(gatewayAssinaturaId)),
    );
  }

  obterFatura(gatewayFaturaId: string): Promise<FaturaNoGateway> {
    return traduzirErro(async () =>
      paraFatura(await this.stripe.invoices.retrieve(gatewayFaturaId, { expand: ['payments'] })),
    );
  }

  trocarPreco(
    pedido: {
      gatewayAssinaturaId: string;
      itemId: string;
      gatewayPrecoId: string;
      cobrarProporcionalAgora: boolean;
    },
    chaveIdempotencia: string,
  ): Promise<AssinaturaNoGateway> {
    return traduzirErro(async () =>
      paraAssinatura(
        await this.stripe.subscriptions.update(
          pedido.gatewayAssinaturaId,
          {
            items: [{ id: pedido.itemId, price: pedido.gatewayPrecoId }],
            // Upgrade: fatura da diferença agora. Downgrade: sem cobrança; o novo preço vale na renovação.
            proration_behavior: pedido.cobrarProporcionalAgora ? 'always_invoice' : 'none',
          },
          { idempotencyKey: chaveIdempotencia },
        ),
      ),
    );
  }

  definirCancelamentoNoFim(
    gatewayAssinaturaId: string,
    cancelar: boolean,
    chaveIdempotencia: string,
  ): Promise<AssinaturaNoGateway> {
    return traduzirErro(async () =>
      paraAssinatura(
        await this.stripe.subscriptions.update(
          gatewayAssinaturaId,
          { cancel_at_period_end: cancelar },
          { idempotencyKey: chaveIdempotencia },
        ),
      ),
    );
  }

  reembolsar(
    pedido: { gatewayPagamentoId: string; valorCentavos: number; reembolsoId: string },
    chaveIdempotencia: string,
  ): Promise<{ id: string; estado: 'CONCLUIDO' | 'PENDENTE' | 'FALHOU' }> {
    return traduzirErro(async () => {
      const reembolso = await this.stripe.refunds.create(
        {
          payment_intent: pedido.gatewayPagamentoId,
          amount: pedido.valorCentavos,
          metadata: { reembolso_id: pedido.reembolsoId },
        },
        { idempotencyKey: chaveIdempotencia },
      );
      const estado =
        reembolso.status === 'succeeded'
          ? 'CONCLUIDO'
          : reembolso.status === 'failed' || reembolso.status === 'canceled'
            ? 'FALHOU'
            : 'PENDENTE';
      return { id: reembolso.id, estado };
    });
  }
}

// ------------------------------------------------------------------ tradução

const SITUACOES: Record<string, SituacaoNoGateway> = {
  trialing: 'TRIAL',
  active: 'ATIVA',
  past_due: 'EM_ATRASO',
  unpaid: 'NAO_PAGA',
  paused: 'NAO_PAGA',
  canceled: 'CANCELADA',
  incomplete: 'INCOMPLETA',
  incomplete_expired: 'EXPIRADA',
};

const id = (x: string | { id: string } | null | undefined): string | null =>
  x === null || x === undefined ? null : typeof x === 'string' ? x : x.id;
const data = (segundos: number): Date => new Date(segundos * 1000);

export function paraAssinatura(a: Stripe.Subscription): AssinaturaNoGateway {
  const item = a.items.data[0];
  if (!item) throw new Error(`assinatura ${a.id} sem item`);
  const situacao = SITUACOES[a.status];
  if (!situacao) throw new Error(`status desconhecido: ${a.status}`);
  return {
    id: a.id,
    clienteGatewayId: id(a.customer) ?? '',
    situacao,
    cancelarNoFim: a.cancel_at_period_end,
    itemId: item.id,
    precoGatewayId: item.price.id,
    inicioDoPeriodo: data(item.current_period_start),
    fimDoPeriodo: data(item.current_period_end),
    trialAte: a.trial_end ? data(a.trial_end) : null,
    assinaturaLocalId: a.metadata['assinatura_id'] ?? null,
  };
}

const MOTIVOS: Record<string, Fatura['motivo']> = {
  subscription_cycle: 'CICLO',
  subscription_create: 'CRIACAO',
  subscription_update: 'ALTERACAO',
};

export function paraFatura(f: Stripe.Invoice): FaturaNoGateway {
  if (!f.id) throw new Error('fatura sem id');
  const detalhes = f.parent?.subscription_details ?? null;
  let estado: EstadoFatura;
  switch (f.status) {
    case 'paid':
      estado = 'PAGA';
      break;
    case 'void':
      estado = 'ANULADA';
      break;
    case 'uncollectible':
      estado = 'FALHOU';
      break;
    default:
      estado = f.attempt_count > 0 ? 'FALHOU' : 'ABERTA';
  }
  const periodo = f.lines.data[0]?.period;
  const pagamentos: PagamentoNoGateway[] = [];
  for (const p of f.payments?.data ?? []) {
    const intent = id(p.payment.payment_intent);
    if (p.status === 'paid' && intent && (p.amount_paid ?? 0) > 0) {
      pagamentos.push({
        gatewayPagamentoId: intent,
        valorCentavos: centavos(p.amount_paid ?? 0),
        pagoEm: data(p.status_transitions.paid_at ?? f.status_transitions.paid_at ?? f.created),
      });
    }
  }
  return {
    id: f.id,
    assinaturaGatewayId: id(detalhes?.subscription),
    assinaturaLocalId: detalhes?.metadata?.['assinatura_id'] ?? null,
    motivo: MOTIVOS[f.billing_reason ?? ''] ?? 'OUTRO',
    valorCentavos: centavos(f.amount_due),
    valorPagoCentavos: centavos(f.amount_paid),
    estado,
    tentativas: f.attempt_count,
    inicioDoPeriodo: data(periodo?.start ?? f.period_start),
    fimDoPeriodo: data(periodo?.end ?? f.period_end),
    pagamentos,
  };
}

/**
 * Recusa do Stripe (4xx de regra: parâmetro inválido, cartão recusado, valor acima do
 * reembolsável) é definitiva e vira erro de aplicação. Rede, 5xx e limite de taxa ficam como
 * estão: o resultado é desconhecido e a operação pode ser repetida com a mesma chave.
 */
async function traduzirErro<T>(chamada: () => Promise<T>): Promise<T> {
  try {
    return await chamada();
  } catch (erro) {
    const tipo = (erro as { type?: string }).type;
    const status = (erro as { statusCode?: number }).statusCode;
    if (
      (tipo === 'StripeInvalidRequestError' || tipo === 'StripeCardError') &&
      status !== undefined &&
      status < 500 &&
      status !== 409
    ) {
      const codigo = (erro as { code?: string }).code ?? 'RECUSADO';
      const excecao = new ErroDeAplicacao(
        status === 404 ? 'NAO_ENCONTRADO' : 'INVALIDO',
        `GATEWAY_${codigo.toUpperCase()}`,
        'O provedor de pagamento recusou a operação.',
      );
      excecao.cause = erro;
      throw excecao;
    }
    throw erro;
  }
}
