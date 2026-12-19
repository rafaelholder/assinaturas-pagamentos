import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';

/*
 * Simulador local do Stripe: só o subconjunto da API que este projeto usa, no mesmo formato
 * (form-urlencoded na ida, JSON na volta, eventos assinados com Stripe-Signature). Serve para
 * rodar e testar tudo sem conta. Não é o gateway da aplicação: a aplicação usa o SDK oficial e
 * só troca a URL. Estado em memória; reiniciar o simulador apaga tudo.
 *
 * Também faz o papel do "test clock" do Stripe: rotas /simulador/* renovam, recusam e expiram
 * sob comando, e a página /pagar/:sessao substitui o checkout hospedado.
 */

export interface OpcoesDoSimulador {
  chaveDaApi: string;
  segredoDoWebhook: string;
  /** Para onde os eventos vão (o endpoint de webhook da aplicação). */
  urlDoWebhook: string | null;
  /** URL que o navegador do cliente usa para chegar na página de pagamento. */
  urlPublica: string;
  /** false nos testes: os eventos ficam na fila até entregarPendentes(). */
  entregaAutomatica: boolean;
}

type Objeto = Record<string, unknown> & { id: string };
interface Evento {
  id: string;
  object: 'event';
  type: string;
  created: number;
  api_version: string;
  livemode: false;
  data: { object: unknown };
}

const MES = 30 * 86_400;
const agoraEmSegundos = (): number => Math.floor(Date.now() / 1000);
const novoId = (prefixo: string): string => `${prefixo}_${randomBytes(12).toString('hex')}`;

class ErroStripe extends Error {
  constructor(
    readonly status: number,
    readonly tipo: string,
    readonly codigo: string,
    mensagem: string,
  ) {
    super(mensagem);
  }
}

export function assinarPayload(payload: string, segredo: string, momento = agoraEmSegundos()): string {
  const v1 = createHmac('sha256', segredo).update(`${momento}.${payload}`).digest('hex');
  return `t=${momento},v1=${v1}`;
}

export function criarSimulador(opcoes: OpcoesDoSimulador) {
  const clientes = new Map<string, Objeto>();
  const produtos = new Map<string, Objeto>();
  const precos = new Map<string, Objeto>();
  const sessoes = new Map<string, Objeto & { trial_days: number | null; price: string; status: string }>();
  const assinaturas = new Map<string, Objeto>();
  const faturas = new Map<string, Objeto>();
  const intencoes = new Map<string, { id: string; amount: number; amount_refunded: number }>();
  const reembolsos = new Map<string, Objeto>();
  const idempotencia = new Map<string, { impressao: string; status: number; corpo: unknown }>();
  const fila: Evento[] = [];
  const entregues: Evento[] = [];
  let entregando = false;

  function clienteExistente(id: string): Objeto {
    const c = clientes.get(id);
    if (!c)
      throw new ErroStripe(404, 'invalid_request_error', 'resource_missing', `No such customer: '${id}'`);
    return c;
  }

  // ---------------------------------------------------------------- eventos

  function emitir(type: string, objeto: unknown): void {
    const evento: Evento = {
      id: novoId('evt'),
      object: 'event',
      type,
      created: agoraEmSegundos(),
      api_version: 'simulador',
      livemode: false,
      data: { object: structuredClone(objeto) },
    };
    fila.push(evento);
    if (opcoes.entregaAutomatica) setImmediate(() => void entregarPendentes());
  }

  async function entregar(evento: Evento): Promise<number> {
    if (!opcoes.urlDoWebhook) return 0;
    const payload = JSON.stringify(evento);
    const resposta = await fetch(opcoes.urlDoWebhook, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': assinarPayload(payload, opcoes.segredoDoWebhook),
      },
      body: payload,
    });
    return resposta.status;
  }

  /** Entrega a fila em ordem (ou na ordem dada); repete com espera quando a aplicação falha. */
  async function entregarPendentes(ordem?: (eventos: Evento[]) => Evento[]): Promise<number> {
    if (entregando) return 0;
    entregando = true;
    let total = 0;
    try {
      while (fila.length > 0) {
        const lote = ordem ? ordem(fila.splice(0)) : fila.splice(0);
        for (const evento of lote) {
          for (let tentativa = 1; tentativa <= 5; tentativa++) {
            const status = await entregar(evento).catch(() => 0);
            if (status >= 200 && status < 300) break;
            await new Promise((r) => setTimeout(r, 200 * tentativa));
          }
          entregues.push(evento);
          total++;
        }
      }
    } finally {
      entregando = false;
    }
    return total;
  }

  // ---------------------------------------------------------------- regras simuladas

  function preco(id: string): Objeto {
    const p = precos.get(id);
    if (!p) throw new ErroStripe(404, 'invalid_request_error', 'resource_missing', `No such price: '${id}'`);
    return p;
  }

  function assinatura(id: string): Objeto {
    const a = assinaturas.get(id);
    if (!a)
      throw new ErroStripe(404, 'invalid_request_error', 'resource_missing', `No such subscription: '${id}'`);
    return a;
  }

  const itemDe = (a: Objeto) =>
    (a['items'] as { data: Record<string, unknown>[] }).data[0] as Record<string, unknown>;

  function novaFatura(
    a: Objeto,
    valor: number,
    motivo: string,
    periodo: { start: number; end: number },
    pago: boolean,
  ): Objeto {
    const agora = agoraEmSegundos();
    const fatura: Objeto = {
      id: novoId('in'),
      object: 'invoice',
      customer: a['customer'],
      currency: 'brl',
      amount_due: valor,
      amount_paid: 0,
      attempt_count: 0,
      billing_reason: motivo,
      status: 'open',
      created: agora,
      period_start: periodo.start,
      period_end: periodo.end,
      parent: {
        type: 'subscription_details',
        subscription_details: { subscription: a.id, metadata: a['metadata'] },
        quote_details: null,
      },
      lines: { object: 'list', data: [{ period: periodo, amount: valor }] },
      status_transitions: { paid_at: null },
      payments: { object: 'list', data: [] },
    };
    faturas.set(fatura.id, fatura);
    a['latest_invoice'] = fatura.id;
    tentarCobrar(fatura, pago);
    return fatura;
  }

  function tentarCobrar(fatura: Objeto, aprovado: boolean): void {
    const valor = fatura['amount_due'] as number;
    if (valor === 0 || aprovado) {
      const agora = agoraEmSegundos();
      fatura['status'] = 'paid';
      fatura['amount_paid'] = valor;
      fatura['attempt_count'] = (fatura['attempt_count'] as number) + (valor === 0 ? 0 : 1);
      fatura['status_transitions'] = { paid_at: agora };
      if (valor > 0) {
        const intencao = { id: novoId('pi'), amount: valor, amount_refunded: 0 };
        intencoes.set(intencao.id, intencao);
        (fatura['payments'] as { data: unknown[] }).data.push({
          id: novoId('inpay'),
          object: 'invoice_payment',
          amount_paid: valor,
          amount_requested: valor,
          status: 'paid',
          is_default: true,
          invoice: fatura.id,
          payment: { type: 'payment_intent', payment_intent: intencao.id },
          status_transitions: { paid_at: agora },
        });
      }
    } else {
      fatura['attempt_count'] = (fatura['attempt_count'] as number) + 1;
    }
  }

  function pagarCheckout(id: string, aprovado: boolean): Objeto {
    const sessao = sessoes.get(id);
    if (!sessao || sessao.status !== 'open')
      throw new ErroStripe(
        404,
        'invalid_request_error',
        'resource_missing',
        'Sessão inexistente ou encerrada.',
      );
    if (!aprovado) return sessao; // cartão recusado: o checkout continua aberto, sem evento
    const agora = agoraEmSegundos();
    const p = preco(sessao.price);
    const fimTrial = sessao.trial_days ? agora + sessao.trial_days * 86_400 : null;
    const periodo = { start: agora, end: fimTrial ?? agora + MES };
    const a: Objeto = {
      id: novoId('sub'),
      object: 'subscription',
      customer: sessao['customer'],
      status: fimTrial ? 'trialing' : 'active',
      cancel_at_period_end: false,
      trial_end: fimTrial,
      created: agora,
      metadata: (sessao['subscription_data'] as { metadata?: unknown } | undefined)?.metadata ?? {},
      latest_invoice: null,
      items: {
        object: 'list',
        data: [
          {
            id: novoId('si'),
            object: 'subscription_item',
            price: p,
            quantity: 1,
            current_period_start: periodo.start,
            current_period_end: periodo.end,
          },
        ],
      },
    };
    assinaturas.set(a.id, a);
    const fatura = novaFatura(
      a,
      fimTrial ? 0 : (p['unit_amount'] as number),
      'subscription_create',
      periodo,
      true,
    );
    sessao.status = 'complete';
    sessao['subscription'] = a.id;
    emitir('customer.subscription.created', a);
    emitir('invoice.paid', fatura);
    emitir('checkout.session.completed', sessao);
    return sessao;
  }

  function expirarCheckout(id: string): Objeto {
    const s = sessoes.get(id);
    if (!s || s.status !== 'open')
      throw new ErroStripe(404, 'invalid_request_error', 'resource_missing', 'Sessão inexistente');
    s.status = 'expired';
    emitir('checkout.session.expired', s);
    return s;
  }

  function renovar(id: string, aprovado: boolean): Objeto {
    const a = assinatura(id);
    const item = itemDe(a);
    if (a['status'] === 'canceled')
      throw new ErroStripe(400, 'invalid_request_error', 'subscription_canceled', 'Assinatura encerrada.');
    if (a['cancel_at_period_end']) {
      a['status'] = 'canceled';
      a['ended_at'] = agoraEmSegundos();
      emitir('customer.subscription.deleted', a);
      return a;
    }
    const inicio = item['current_period_end'] as number;
    const periodo = { start: inicio, end: inicio + MES };
    item['current_period_start'] = periodo.start;
    item['current_period_end'] = periodo.end;
    const fatura = novaFatura(
      a,
      (item['price'] as Objeto)['unit_amount'] as number,
      'subscription_cycle',
      periodo,
      aprovado,
    );
    a['status'] = aprovado ? 'active' : 'past_due';
    emitir(aprovado ? 'invoice.paid' : 'invoice.payment_failed', fatura);
    emitir('customer.subscription.updated', a);
    return a;
  }

  function retentar(id: string, aprovado: boolean): Objeto {
    const a = assinatura(id);
    const fatura = faturas.get(a['latest_invoice'] as string);
    if (!fatura || fatura['status'] !== 'open')
      throw new ErroStripe(400, 'invalid_request_error', 'invoice_not_open', 'Nada a retentar.');
    tentarCobrar(fatura, aprovado);
    if (aprovado) {
      a['status'] = 'active';
      emitir('invoice.paid', fatura);
    } else {
      // Configuração equivalente no painel do Stripe: depois de 4 falhas, marcar como "unpaid".
      if ((fatura['attempt_count'] as number) >= 4) a['status'] = 'unpaid';
      emitir('invoice.payment_failed', fatura);
    }
    emitir('customer.subscription.updated', a);
    return a;
  }

  function atualizarAssinatura(id: string, corpo: Record<string, unknown>): Objeto {
    const a = assinatura(id);
    if (corpo['cancel_at_period_end'] !== undefined) {
      a['cancel_at_period_end'] = corpo['cancel_at_period_end'] === 'true';
    }
    const itens = corpo['items'] as
      Record<string, Record<string, string>> | Record<string, string>[] | undefined;
    const pedido = itens ? (Array.isArray(itens) ? itens[0] : itens['0']) : undefined;
    if (pedido?.['price']) {
      const item = itemDe(a);
      const antigo = item['price'] as Objeto;
      const novo = preco(pedido['price']);
      item['price'] = novo;
      if (corpo['proration_behavior'] === 'always_invoice' && a['status'] === 'active') {
        const inicio = item['current_period_start'] as number;
        const fim = item['current_period_end'] as number;
        // Como no Stripe: o restante nunca passa do período (renovações simuladas adiantam o período).
        const restante = Math.min(Math.max(fim - agoraEmSegundos(), 0), fim - inicio);
        const diferenca = (novo['unit_amount'] as number) - (antigo['unit_amount'] as number);
        const valor = diferenca > 0 ? Math.floor((diferenca * restante) / (fim - inicio)) : 0;
        if (valor > 0) {
          const fatura = novaFatura(
            a,
            valor,
            'subscription_update',
            { start: agoraEmSegundos(), end: fim },
            true,
          );
          emitir('invoice.paid', fatura);
        }
      }
    }
    emitir('customer.subscription.updated', a);
    return a;
  }

  // ---------------------------------------------------------------- HTTP

  const app: Express = express();
  app.disable('x-powered-by');
  app.set('query parser', 'extended');
  app.use(express.urlencoded({ extended: true, limit: '64kb' }));

  app.get('/simulador/saude', (_req, res) => {
    res.json({ ok: true });
  });

  // Autenticação igual à do Stripe: Bearer com a chave secreta.
  function autenticar(req: Request, _res: Response, next: NextFunction): void {
    const recebida = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
    const esperada = Buffer.from(opcoes.chaveDaApi);
    if (recebida.length !== esperada.length || !timingSafeEqual(recebida, esperada)) {
      next(new ErroStripe(401, 'authentication_error', 'invalid_api_key', 'Invalid API Key provided.'));
      return;
    }
    next();
  }

  /** Idempotency-Key: mesma chave e mesmo pedido devolvem a mesma resposta. */
  function rota(manipulador: (req: Request) => unknown, status = 200) {
    return (req: Request, res: Response, next: NextFunction): void => {
      try {
        const chave = req.headers['idempotency-key'];
        const impressao = JSON.stringify([req.method, req.path, req.body]);
        if (typeof chave === 'string' && req.method === 'POST') {
          const anterior = idempotencia.get(chave);
          if (anterior) {
            if (anterior.impressao !== impressao) {
              throw new ErroStripe(
                400,
                'idempotency_error',
                'idempotency_key_reused',
                'Keys for idempotent requests can only be used with the same parameters they were first used with.',
              );
            }
            res.setHeader('idempotent-replayed', 'true').status(anterior.status).json(anterior.corpo);
            return;
          }
          const corpo = manipulador(req);
          idempotencia.set(chave, { impressao, status, corpo: structuredClone(corpo) });
          res.status(status).json(corpo);
          return;
        }
        res.status(status).json(manipulador(req));
      } catch (erro) {
        next(erro);
      }
    };
  }

  const v1 = express.Router();
  v1.use(autenticar);

  v1.post(
    '/customers',
    rota((req) => {
      const c: Objeto = {
        id: novoId('cus'),
        object: 'customer',
        email: req.body.email ?? null,
        name: req.body.name ?? null,
        metadata: req.body.metadata ?? {},
        created: agoraEmSegundos(),
      };
      clientes.set(c.id, c);
      return c;
    }),
  );
  v1.get(
    '/customers/:id',
    rota((req) => clienteExistente(String(req.params.id))),
  );
  v1.post(
    '/customers/:id',
    rota((req) => {
      const c = clienteExistente(String(req.params.id));
      // Como na API: campo enviado vazio é apagado.
      for (const campo of ['email', 'name', 'phone', 'description'] as const) {
        if (campo in req.body) c[campo] = req.body[campo] === '' ? null : req.body[campo];
      }
      return c;
    }),
  );
  v1.post(
    '/products',
    rota((req) => {
      const p: Objeto = {
        id: novoId('prod'),
        object: 'product',
        name: req.body.name,
        metadata: req.body.metadata ?? {},
        active: true,
      };
      produtos.set(p.id, p);
      return p;
    }),
  );
  v1.get(
    '/prices',
    rota((req) => {
      const chaves = ([] as string[]).concat(
        (req.query['lookup_keys'] as string[] | string | undefined) ?? [],
      );
      const data = [...precos.values()].filter(
        (p) => p['active'] && (chaves.length === 0 || chaves.includes(p['lookup_key'] as string)),
      );
      return { object: 'list', data, has_more: false, url: '/v1/prices' };
    }),
  );
  v1.post(
    '/prices',
    rota((req) => {
      if (!produtos.has(req.body.product))
        throw new ErroStripe(400, 'invalid_request_error', 'resource_missing', 'No such product');
      if (req.body.transfer_lookup_key === 'true') {
        for (const p of precos.values()) if (p['lookup_key'] === req.body.lookup_key) p['lookup_key'] = null;
      }
      const p: Objeto = {
        id: novoId('price'),
        object: 'price',
        product: req.body.product,
        currency: req.body.currency,
        unit_amount: Number(req.body.unit_amount),
        recurring: { interval: req.body.recurring?.interval ?? 'month' },
        lookup_key: req.body.lookup_key ?? null,
        active: true,
      };
      precos.set(p.id, p);
      return p;
    }),
  );
  v1.post(
    '/checkout/sessions',
    rota((req) => {
      const preco0 = req.body.line_items?.[0]?.price ?? req.body.line_items?.['0']?.price;
      preco(preco0);
      if (!clientes.has(req.body.customer))
        throw new ErroStripe(400, 'invalid_request_error', 'resource_missing', 'No such customer');
      const id = novoId('cs_test');
      const sessao = {
        id,
        object: 'checkout.session',
        mode: 'subscription',
        status: 'open',
        customer: req.body.customer,
        client_reference_id: req.body.client_reference_id ?? null,
        metadata: req.body.metadata ?? {},
        subscription: null,
        subscription_data: req.body.subscription_data ?? {},
        success_url: req.body.success_url,
        cancel_url: req.body.cancel_url,
        url: `${opcoes.urlPublica}/pagar/${id}`,
        expires_at: agoraEmSegundos() + 86_400,
        price: preco0 as string,
        trial_days: req.body.subscription_data?.trial_period_days
          ? Number(req.body.subscription_data.trial_period_days)
          : null,
      };
      sessoes.set(id, sessao);
      return sessao;
    }),
  );
  v1.get(
    '/subscriptions/:id',
    rota((req) => assinatura(String(req.params['id']))),
  );
  v1.post(
    '/subscriptions/:id',
    rota((req) => atualizarAssinatura(String(req.params['id']), req.body)),
  );
  v1.get(
    '/invoices/:id',
    rota((req) => {
      const f = faturas.get(String(req.params['id']));
      if (!f) throw new ErroStripe(404, 'invalid_request_error', 'resource_missing', 'No such invoice');
      return f;
    }),
  );
  v1.post(
    '/refunds',
    rota((req) => {
      const intencao = intencoes.get(req.body.payment_intent);
      if (!intencao)
        throw new ErroStripe(400, 'invalid_request_error', 'resource_missing', 'No such payment_intent');
      const valor = req.body.amount ? Number(req.body.amount) : intencao.amount - intencao.amount_refunded;
      if (!Number.isInteger(valor) || valor <= 0 || valor > intencao.amount - intencao.amount_refunded) {
        throw new ErroStripe(
          400,
          'invalid_request_error',
          'amount_too_large',
          'Refund amount is greater than unrefunded amount on charge.',
        );
      }
      intencao.amount_refunded += valor;
      const r: Objeto = {
        id: novoId('re'),
        object: 'refund',
        amount: valor,
        payment_intent: intencao.id,
        status: 'succeeded',
        metadata: req.body.metadata ?? {},
      };
      reembolsos.set(r.id, r);
      emitir('charge.refunded', r);
      return r;
    }),
  );
  app.use('/v1', v1);

  // Controle do simulador (equivale ao "test clock"): renovar, recusar, expirar.
  const controle = express.Router();
  controle.use(autenticar);
  const resultado = (req: Request): boolean => req.body?.resultado !== 'recusado';
  controle.post(
    '/assinaturas/:id/renovar',
    rota((req) => renovar(String(req.params['id']), resultado(req))),
  );
  controle.post(
    '/assinaturas/:id/retentar',
    rota((req) => retentar(String(req.params['id']), resultado(req))),
  );
  controle.post(
    '/checkout/:id/pagar',
    rota((req) => pagarCheckout(String(req.params['id']), resultado(req))),
  );
  controle.post(
    '/checkout/:id/expirar',
    rota((req) => expirarCheckout(String(req.params['id']))),
  );
  app.use('/simulador', controle);

  // Página que faz o papel do checkout hospedado (no Stripe real o cartão é digitado lá).
  app.get('/pagar/:id', (req, res) => {
    const sessao = sessoes.get(req.params['id']);
    if (!sessao) {
      res.status(404).type('text/plain').send('Sessão não encontrada.');
      return;
    }
    const p = precos.get(sessao.price);
    const valor = ((p?.['unit_amount'] as number) / 100).toFixed(2).replace('.', ',');
    res
      .setHeader(
        'content-security-policy',
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
      )
      .type('html')
      .send(paginaDePagamento(valor, sessao.trial_days ?? 0, sessao.status));
  });
  app.post('/pagar/:id', (req, res, next) => {
    try {
      const aprovado = resultado(req);
      const sessao = pagarCheckout(req.params['id'], aprovado);
      if (aprovado) {
        res.redirect(303, String(sessao['success_url']));
      } else {
        res.status(402).type('text/plain').send('Pagamento recusado (simulado). A sessão continua aberta.');
      }
    } catch (erro) {
      next(erro);
    }
  });

  app.use((erro: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (erro instanceof ErroStripe) {
      res.status(erro.status).json({ error: { type: erro.tipo, code: erro.codigo, message: erro.message } });
      return;
    }
    res.status(500).json({ error: { type: 'api_error', message: 'Erro interno do simulador.' } });
  });

  return {
    app,
    entregarPendentes,
    eventosPendentes: () => [...fila],
    eventosEntregues: () => [...entregues],
    pagarCheckout,
    expirarCheckout,
    renovar,
    retentar,
    sessaoPorUrl: (url: string) => sessoes.get(url.split('/').pop() ?? ''),
    cliente: (id: string) => structuredClone(clientes.get(id)),
  };
}

export type Simulador = ReturnType<typeof criarSimulador>;

/** Página que faz o papel do checkout hospedado. Todo valor passa por escapar(); a CSP não deixa rodar script. */
function paginaDePagamento(valor: string, diasDeTrial: number, situacao: string): string {
  const trial = diasDeTrial > 0 ? ` (teste grátis de ${escapar(String(diasDeTrial))} dias)` : '';
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Checkout simulado</title>
<body style="font-family:sans-serif;max-width:32rem;margin:3rem auto">
<h1>Checkout simulado</h1>
<p>Nenhum dado de cartão é pedido: este simulador substitui o checkout hospedado do Stripe.</p>
<p>Valor do plano: R$ ${escapar(valor)} por mês${trial}.</p>
<p>Situação da sessão: ${escapar(situacao)}</p>
<form method="post"><input type="hidden" name="resultado" value="aprovado"><button>Pagar (aprovado)</button></form>
<form method="post"><input type="hidden" name="resultado" value="recusado"><button>Simular cartão recusado</button></form>
</body></html>`;
}

function escapar(texto: string): string {
  return texto.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
