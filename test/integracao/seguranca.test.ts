import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { assinarPayload } from '../../src/simulador/simulador.js';
import { verificarChaveDoGateway } from '../../src/config/configuracao.js';
import { subirAplicacao, type AplicacaoDeTeste, type Usuario } from '../apoio/aplicacao.js';

let t: AplicacaoDeTeste;
const EMAIL_DO_CLIENTE3 = 'Cliente.Tres+promo@gmail.com';
const SUB_DO_CLIENTE3 = '00000000-0000-4000-8000-000000000003';
let precoBasico: string;
const segredo = 'whsec_teste_local_0123456789abcdef';
const chave = () => `seg-${crypto.randomUUID()}`;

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

describe('autenticação e papéis (negação por padrão)', () => {
  const rotas: { metodo: 'get' | 'post' | 'delete'; caminho: string; permitidos: Usuario[] }[] = [
    { metodo: 'get', caminho: '/me/assinatura', permitidos: ['cliente1'] },
    { metodo: 'get', caminho: '/me/faturas', permitidos: ['cliente1'] },
    { metodo: 'get', caminho: '/me/dados', permitidos: ['cliente1'] },
    { metodo: 'get', caminho: '/admin/assinaturas', permitidos: ['suporte', 'admin'] },
    { metodo: 'get', caminho: '/admin/divergencias', permitidos: ['suporte', 'admin'] },
    { metodo: 'get', caminho: '/admin/auditoria', permitidos: ['admin'] },
    { metodo: 'post', caminho: '/admin/conciliacoes', permitidos: ['admin'] },
    {
      metodo: 'post',
      caminho: '/admin/pagamentos/00000000-0000-7000-8000-000000000000/reembolsos',
      permitidos: ['admin'],
    },
  ];
  const todos: Usuario[] = ['cliente1', 'suporte', 'admin', 'semPapel'];

  for (const rota of rotas) {
    it(`${rota.metodo.toUpperCase()} ${rota.caminho}: sem token 401, papel errado 403`, async () => {
      await t.http[rota.metodo](rota.caminho).expect(401);
      for (const usuario of todos) {
        const r = await t.http[rota.metodo](rota.caminho)
          .set('authorization', `Bearer ${await t.token(usuario)}`)
          .set('idempotency-key', chave())
          .send({ valorCentavos: 100, motivo: 'teste de permissão' });
        if (rota.permitidos.includes(usuario)) expect(r.status).not.toBe(403);
        else expect(r.status).toBe(403);
      }
    });
  }

  it('token de outro emissor, de outra audiência ou vencido é recusado', async () => {
    const outraAudiencia = await t.token('admin', { aud: 'outra-api' });
    await t.http.get('/admin/assinaturas').set('authorization', `Bearer ${outraAudiencia}`).expect(401);
    const outroEmissor = await t.token('admin', { iss: 'http://atacante.test/realms/x' });
    await t.http.get('/admin/assinaturas').set('authorization', `Bearer ${outroEmissor}`).expect(401);
    const vencido = await t.token('admin', { exp: Math.floor(Date.now() / 1000) - 120 });
    await t.http.get('/admin/assinaturas').set('authorization', `Bearer ${vencido}`).expect(401);
    await t.http.get('/admin/assinaturas').set('authorization', 'Bearer nao.e.jwt').expect(401);
  });

  it('erros saem como problem+json sem stack', async () => {
    const r = await t.http.get('/me/assinatura').expect(401);
    expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(r.body).toMatchObject({ status: 401 });
    expect(JSON.stringify(r.body)).not.toMatch(/at .*\.ts/);
  });
});

describe('OWASP API1 (BOLA)', () => {
  it('cliente2 não vê assinatura nem fatura do cliente1 (404); SUPORTE vê', async () => {
    const id = await comAssinaturaAtiva('cliente1');
    const [fatura] = await t.banco.consultar<{ id: string }>(
      'select id from fatura where assinatura_id = $1',
      [id],
    );
    const c1 = await t.token('cliente1');
    const c2 = await t.token('cliente2');
    await t.http.get(`/assinaturas/${id}`).set('authorization', `Bearer ${c1}`).expect(200);
    await t.http.get(`/assinaturas/${id}`).set('authorization', `Bearer ${c2}`).expect(404);
    await t.http.get(`/faturas/${fatura!.id}`).set('authorization', `Bearer ${c2}`).expect(404);
    await t.http
      .get(`/assinaturas/${id}`)
      .set('authorization', `Bearer ${await t.token('suporte')}`)
      .expect(200);
    const faturas2 = await t.http.get('/me/faturas').set('authorization', `Bearer ${c2}`).expect(200);
    expect(faturas2.body.itens).toHaveLength(0);
  });

  it('SUPORTE não reembolsa (403); só ADMIN', async () => {
    const [p] = await t.banco.consultar<{ id: string }>('select id from pagamento limit 1');
    const suporte = await t.token('suporte');
    await t.http
      .post(`/admin/pagamentos/${p?.id ?? '00000000-0000-7000-8000-000000000000'}/reembolsos`)
      .set('authorization', `Bearer ${suporte}`)
      .set('idempotency-key', chave())
      .send({ valorCentavos: 100, motivo: 'tentativa do suporte' })
      .expect(403);
  });
});

describe('validação de entrada', () => {
  it('campo a mais no corpo é recusado (mass assignment)', async () => {
    const r = await t.http
      .post('/assinaturas/checkout')
      .set('authorization', `Bearer ${await t.token('cliente2')}`)
      .set('idempotency-key', chave())
      .send({ precoId: precoBasico, valorCentavos: 1 })
      .expect(400);
    expect(r.body.codigo).toBe('VALIDACAO');
  });

  it('id que não é UUID responde 400 sem chegar ao banco', async () => {
    await t.http
      .get('/assinaturas/1%20or%201=1')
      .set('authorization', `Bearer ${await t.token('suporte')}`)
      .expect(400);
  });

  it('cursor adulterado é 422', async () => {
    const cursor = Buffer.from("' or 1=1 --").toString('base64url');
    await t.http
      .get(`/admin/assinaturas?cursor=${cursor}`)
      .set('authorization', `Bearer ${await t.token('suporte')}`)
      .expect(422);
  });

  it('RN-10: comando sem Idempotency-Key é recusado', async () => {
    const r = await t.http
      .post('/assinaturas/checkout')
      .set('authorization', `Bearer ${await t.token('cliente2')}`)
      .send({ precoId: precoBasico })
      .expect(422);
    expect(r.body.codigo).toBe('IDEMPOTENCY_KEY_AUSENTE');
  });

  it('RN-10: mesma chave e mesmo pedido devolvem a mesma resposta; pedido diferente é 422', async () => {
    const token = await t.token('cliente2');
    const k = chave();
    const a = await t.http
      .post('/assinaturas/checkout')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', k)
      .send({ precoId: precoBasico })
      .expect(201);
    const b = await t.http
      .post('/assinaturas/checkout')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', k)
      .send({ precoId: precoBasico })
      .expect(201);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body).toEqual(a.body);
    const outro = (await t.precos()).find((p) => p.codigo === 'pro')!.id;
    await t.http
      .post('/assinaturas/checkout')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', k)
      .send({ precoId: outro })
      .expect(422);
  });
});

describe('webhook: assinatura sobre o corpo cru', () => {
  const evento = JSON.stringify({
    id: 'evt_teste_seguranca',
    type: 'customer.created',
    created: Math.floor(Date.now() / 1000),
    data: { object: {} },
  });

  it('assinatura válida é aceita uma vez; repetição é marcada como duplicada', async () => {
    const a = await t.http
      .post('/webhooks/stripe')
      .set('content-type', 'application/json')
      .set('stripe-signature', assinarPayload(evento, segredo))
      .send(evento)
      .expect(200);
    expect(a.body).toEqual({ recebido: true, duplicado: false });
    const b = await t.http
      .post('/webhooks/stripe')
      .set('content-type', 'application/json')
      .set('stripe-signature', assinarPayload(evento, segredo))
      .send(evento)
      .expect(200);
    expect(b.body.duplicado).toBe(true);
  });

  it('sem assinatura, segredo errado, corpo alterado ou timestamp velho: 400', async () => {
    const enviar = (assinatura: string | null, corpo = evento) => {
      const r = t.http.post('/webhooks/stripe').set('content-type', 'application/json');
      return (assinatura ? r.set('stripe-signature', assinatura) : r).send(corpo);
    };
    const velho = Math.floor(Date.now() / 1000) - 301;
    const casos = [
      await enviar(null),
      await enviar(assinarPayload(evento, 'whsec_outro_segredo_qualquer')),
      await enviar(assinarPayload(evento, segredo), evento.replace('customer.created', 'invoice.paid')),
      await enviar(assinarPayload(evento, segredo, velho)),
    ];
    expect(casos.map((c) => c.status)).toEqual([400, 400, 400, 400]);
    const r = await enviar('t=abc,v1=zz');
    expect(r.body).toEqual(expect.objectContaining({ codigo: 'WEBHOOK_INVALIDO' }));
  });
});

describe('chave do gateway', () => {
  // Montadas em tempo de execução: nenhuma string com formato de chave real fica no repositório
  // (o Gitleaks do pre-commit e do CI barraria, e com razão).
  const chave = (tipo: 'sk' | 'rk', modo: 'live' | 'test', resto = 'qualquercoisa') =>
    [tipo, modo, resto].join('_');

  it('chave live é recusada fora de produção', () => {
    expect(() => {
      verificarChaveDoGateway({ AMBIENTE: 'desenvolvimento', STRIPE_API_KEY: chave('rk', 'live') });
    }).toThrow(/recusada/);
    expect(() => {
      verificarChaveDoGateway({ AMBIENTE: 'teste', STRIPE_API_KEY: chave('sk', 'live') });
    }).toThrow(/recusada/);
    expect(() => {
      verificarChaveDoGateway({ AMBIENTE: 'producao', STRIPE_API_KEY: chave('rk', 'test') });
    }).toThrow(/exige chave live/);
    expect(() => {
      verificarChaveDoGateway({ AMBIENTE: 'desenvolvimento', STRIPE_API_KEY: chave('rk', 'test') });
    }).not.toThrow();
  });

  it('a mensagem de erro mostra só o prefixo da chave', () => {
    expect(() => {
      verificarChaveDoGateway({
        AMBIENTE: 'teste',
        STRIPE_API_KEY: chave('sk', 'live', 'SEGREDOCOMPLETO123'),
      });
    }).toThrow(/^(?!.*SEGREDOCOMPLETO).*recusada/);
  });
});

describe('LGPD: exclusão de conta', () => {
  it('com assinatura vigente é 409; depois de encerrada anonimiza e mantém recibos', async () => {
    const token = await t.token('cliente3');
    const id = await comAssinaturaAtiva('cliente3');
    await t.http.delete('/me').set('authorization', `Bearer ${token}`).expect(409);
    await t.http
      .post('/me/assinatura/cancelamento')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', chave())
      .expect(200);
    const [g] = await t.banco.consultar<{ gateway_assinatura_id: string }>(
      'select gateway_assinatura_id from assinatura where id = $1',
      [id],
    );
    t.simulador.renovar(g!.gateway_assinatura_id, true);
    await t.processarTudo();
    // Sem esta pré-condição a varredura abaixo passaria no vazio: a fila tem avisos do cliente3,
    // e ainda não enviados (o teste não chamou enviarEmails).
    const [{ avisos }] = (await t.banco.consultar<{ avisos: string }>(
      `select count(*) as avisos from email_saida where para = $1 and estado = 'PENDENTE'`,
      [EMAIL_DO_CLIENTE3],
    )) as [{ avisos: string }];
    expect(Number(avisos)).toBeGreaterThan(0);
    // Minimização: o gateway recebeu só o e-mail, nunca o nome.
    const [{ gateway_cliente_id: cus, cliente_id: clienteId }] = (await t.banco.consultar<{
      gateway_cliente_id: string;
      cliente_id: string;
    }>('select c.gateway_cliente_id, c.id as cliente_id from cliente c where c.sujeito = $1', [
      SUB_DO_CLIENTE3,
    ])) as [{ gateway_cliente_id: string; cliente_id: string }];
    expect(t.simulador.cliente(cus)).toMatchObject({ email: EMAIL_DO_CLIENTE3, name: null });
    const chavesAntes = await t.banco.consultar('select 1 from idempotencia where sujeito = $1', [
      SUB_DO_CLIENTE3,
    ]);
    expect(chavesAntes.length).toBeGreaterThan(0);

    await t.http.delete('/me').set('authorization', `Bearer ${token}`).expect(204);
    const [c] = await t.banco.consultar<{ nome: string; email: string; sujeito: string }>(
      'select c.nome, c.email, c.sujeito from cliente c join assinatura a on a.cliente_id = c.id where a.id = $1',
      [id],
    );
    expect(c!.nome).toBe('Cliente anonimizado');
    expect(c!.email).not.toContain('gmail');
    const [{ total }] = (await t.banco.consultar<{ total: string }>(
      'select count(*) as total from fatura where assinatura_id = $1',
      [id],
    )) as [{ total: string }];
    expect(Number(total)).toBeGreaterThan(0);
    // RN-03 continua valendo depois da anonimização: o banco guarda só o HMAC do e-mail.
    const [trial] = await t.banco.consultar<{ impressao_email: string }>(
      'select impressao_email from uso_de_trial where assinatura_id = $1',
      [id],
    );
    expect(trial!.impressao_email).toMatch(/^[0-9a-f]{64}$/);

    // LGPD art. 18, VI: nenhuma coluna de texto de nenhuma tabela guarda mais o e-mail ou o nome.
    // A varredura lê o catálogo, então também cobre tabelas que surgirem depois.
    const colunas = await t.banco.consultar<{ tabela: string; coluna: string }>(
      `select table_name as tabela, column_name as coluna from information_schema.columns
        where table_schema = 'public' and data_type in ('text', 'character varying', 'jsonb')`,
    );
    expect(colunas.length).toBeGreaterThan(20);
    const restos: string[] = [];
    for (const { tabela, coluna } of colunas) {
      for (const valor of [EMAIL_DO_CLIENTE3, 'Cliente Três']) {
        const [{ n }] = (await t.banco.consultar<{ n: string }>(
          `select count(*) as n from "${tabela}" where "${coluna}"::text ilike $1`,
          [`%${valor}%`],
        )) as [{ n: string }];
        if (Number(n) > 0) restos.push(`${tabela}.${coluna} (${n})`);
      }
    }
    expect(restos).toEqual([]);

    // Os avisos que ainda estavam na fila não saem mais para o endereço antigo.
    await t.enviarEmails();
    expect(t.emails.enviados.filter((m) => m.para === EMAIL_DO_CLIENTE3)).toEqual([]);

    // P4: as chaves de idempotência deixam de apontar para o sub original.
    expect(
      await t.banco.consultar('select 1 from idempotencia where sujeito = $1', [SUB_DO_CLIENTE3]),
    ).toEqual([]);

    // P3: o worker elimina nos terceiros, fora da transação da exclusão.
    expect(await t.eliminarExternos()).toBe(2);
    expect(t.simulador.cliente(cus)).toMatchObject({
      email: `anonimizado+${clienteId}@invalido.test`,
      name: null,
    });
    expect(t.identidade.excluidos).toEqual([SUB_DO_CLIENTE3]);
    const tarefas = await t.banco.consultar<{ destino: string; estado: string; referencia: string | null }>(
      'select destino, estado, referencia from eliminacao_externa where cliente_id = $1 order by destino',
      [clienteId],
    );
    expect(tarefas).toEqual([
      { destino: 'GATEWAY', estado: 'CONCLUIDA', referencia: null },
      { destino: 'IDENTIDADE', estado: 'CONCLUIDA', referencia: null },
    ]);
  });
});
