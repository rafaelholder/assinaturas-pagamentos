import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { subirAplicacao, type AplicacaoDeTeste } from '../apoio/aplicacao.js';
import { chave } from '../apoio/fluxos.js';

let t: AplicacaoDeTeste;
beforeAll(async () => {
  t = await subirAplicacao({ LIMITE_CHECKOUT_POR_MINUTO: '3', LIMITE_POR_MINUTO: '1000' });
});
afterAll(() => t.fechar());

describe('OWASP API4: limite de requisições', () => {
  it('checkout passa do limite por minuto e recebe 429 em problem+json', async () => {
    const token = await t.token('cliente2');
    const precoId = (await t.precos())[0]!.id;
    const status: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await t.http
        .post('/assinaturas/checkout')
        .set('authorization', `Bearer ${token}`)
        .set('idempotency-key', chave())
        .send({ precoId });
      status.push(r.status);
      if (r.status === 429) {
        expect(r.headers['content-type']).toMatch(/problem\+json/);
        expect(r.body.codigo).toBe('LIMITE_EXCEDIDO');
      }
    }
    expect(status.slice(0, 3).every((s) => s === 201)).toBe(true);
    expect(status.slice(3)).toEqual([429, 429]);
  });

  it('o limite é por usuário: outro cliente continua passando', async () => {
    const token = await t.token('cliente1');
    const precoId = (await t.precos())[0]!.id;
    await t.http
      .post('/assinaturas/checkout')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', chave())
      .send({ precoId })
      .expect(201);
  });
});
