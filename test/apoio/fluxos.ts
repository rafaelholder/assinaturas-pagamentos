import { randomUUID } from 'node:crypto';
import type { AplicacaoDeTeste } from './aplicacao.js';

export const chave = (): string => `k-${randomUUID()}`;

/** Cliente novo (sub e e-mail únicos) para testes que repetem o fluxo muitas vezes. */
export async function clienteNovo(t: AplicacaoDeTeste): Promise<string> {
  const id = randomUUID();
  return t.token('cliente1', { sub: id, email: `cliente-${id}@exemplo.test`, name: 'Cliente Gerado' });
}

export async function abrirCheckout(t: AplicacaoDeTeste, token: string, precoId: string) {
  const r = await t.http
    .post('/assinaturas/checkout')
    .set('authorization', `Bearer ${token}`)
    .set('idempotency-key', chave())
    .send({ precoId });
  if (r.status !== 201) throw new Error(`checkout ${r.status}: ${JSON.stringify(r.body)}`);
  const [linha] = await t.banco.consultar<{ checkout_sessao_id: string }>(
    'select checkout_sessao_id from assinatura where id = $1',
    [r.body.assinaturaId],
  );
  return { assinaturaId: r.body.assinaturaId as string, sessaoId: linha!.checkout_sessao_id };
}

export async function assinaturaNoBanco(t: AplicacaoDeTeste, id: string) {
  const [linha] = await t.banco.consultar<{
    estado: string;
    gateway_assinatura_id: string;
    preco_id: string;
    fim_do_periodo: Date;
    inadimplente_desde: Date | null;
    versao: number;
  }>('select * from assinatura where id = $1', [id]);
  return linha!;
}
