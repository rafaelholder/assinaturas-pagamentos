import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  AssinaturaDeWebhookInvalida,
  type EventoDoGateway,
  type TipoDeEvento,
  type VerificadorDeWebhook,
} from '../../aplicacao/portas.js';

/** Tolerância contra replay: evento assinado há mais de 5 min é recusado (padrão do Stripe). */
export const TOLERANCIA_SEGUNDOS = 300;

/**
 * Verificação do cabeçalho Stripe-Signature ("t=<unix>,v1=<hex>[,v1=...]"): HMAC-SHA256 com o
 * segredo do endpoint sobre "<t>.<corpo cru>". É o mesmo esquema que o simulador usa, então o
 * caminho de verificação é um só nos dois modos; o teste de contrato confere contra o gerador
 * oficial do SDK. Aceita mais de um segredo (troca sem janela de recusa).
 */
export class VerificadorStripe implements VerificadorDeWebhook {
  private readonly segredos: string[];

  constructor(segredos: string) {
    this.segredos = segredos
      .split(',')
      .map((x) => x.trim())
      .filter((x) => x.length > 0);
    if (this.segredos.length === 0) throw new Error('STRIPE_WEBHOOK_SECRET vazio');
  }

  verificar(corpoCru: Buffer, cabecalho: string | undefined, agora: Date): EventoDoGateway {
    if (!cabecalho) throw new AssinaturaDeWebhookInvalida('AUSENTE');
    const partes = cabecalho.split(',').map((p) => p.trim().split('='));
    const t = partes.find(([k]) => k === 't')?.[1];
    const assinaturas = partes.filter(([k, v]) => k === 'v1' && v).map(([, v]) => v as string);
    if (!t || !/^\d{1,12}$/.test(t) || assinaturas.length === 0)
      throw new AssinaturaDeWebhookInvalida('MALFORMADA');

    const conteudo = Buffer.concat([Buffer.from(`${t}.`, 'utf8'), corpoCru]);
    const confere = this.segredos.some((segredo) => {
      const esperado = createHmac('sha256', segredo).update(conteudo).digest();
      return assinaturas.some((hex) => {
        if (!/^[0-9a-f]{64}$/.test(hex)) return false;
        return timingSafeEqual(Buffer.from(hex, 'hex'), esperado);
      });
    });
    if (!confere) throw new AssinaturaDeWebhookInvalida('NAO_CONFERE');
    if (Math.abs(agora.getTime() / 1000 - Number(t)) > TOLERANCIA_SEGUNDOS) {
      throw new AssinaturaDeWebhookInvalida('EXPIRADA');
    }

    // Só depois da assinatura conferir o corpo é interpretado.
    let json: unknown;
    try {
      json = JSON.parse(corpoCru.toString('utf8'));
    } catch {
      throw new AssinaturaDeWebhookInvalida('CORPO_INVALIDO');
    }
    const evento = esquemaDoEvento.safeParse(json);
    if (!evento.success) throw new AssinaturaDeWebhookInvalida('CORPO_INVALIDO');
    return traduzirEvento(evento.data);
  }
}

const texto = z.string().min(1).max(255);
const esquemaDoEvento = z.object({
  id: texto,
  type: texto,
  created: z.number().int().nonnegative(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});
type EventoStripe = z.infer<typeof esquemaDoEvento>;

function campo(objeto: unknown, ...caminho: string[]): string | null {
  let atual: unknown = objeto;
  for (const chave of caminho) {
    if (!atual || typeof atual !== 'object') return null;
    atual = (atual as Record<string, unknown>)[chave];
  }
  if (typeof atual === 'string' && atual.length > 0 && atual.length <= 255) return atual;
  if (atual && typeof atual === 'object' && typeof (atual as { id?: unknown }).id === 'string') {
    return (atual as { id: string }).id;
  }
  return null;
}

/** Do vocabulário do Stripe para o da aplicação; guarda só referências. */
export function traduzirEvento(e: EventoStripe): EventoDoGateway {
  const o = e.data.object;
  const base = {
    id: e.id,
    tipoOriginal: e.type,
    criadoEm: new Date(e.created * 1000),
    assinaturaGatewayId: null as string | null,
    faturaGatewayId: null as string | null,
    assinaturaLocalId: null as string | null,
  };
  let tipo: TipoDeEvento = 'OUTRO';
  switch (e.type) {
    case 'checkout.session.completed':
      tipo = 'CHECKOUT_CONCLUIDO';
      base.assinaturaGatewayId = campo(o, 'subscription');
      base.assinaturaLocalId = campo(o, 'client_reference_id');
      break;
    case 'checkout.session.expired':
      tipo = 'CHECKOUT_EXPIRADO';
      base.assinaturaLocalId = campo(o, 'client_reference_id');
      break;
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed':
      tipo = 'ASSINATURA_ALTERADA';
      base.assinaturaGatewayId = campo(o, 'id');
      base.assinaturaLocalId = campo(o, 'metadata', 'assinatura_id');
      break;
    case 'invoice.paid':
    case 'invoice.payment_failed':
      tipo = e.type === 'invoice.paid' ? 'FATURA_PAGA' : 'FATURA_FALHOU';
      base.faturaGatewayId = campo(o, 'id');
      base.assinaturaGatewayId = campo(o, 'parent', 'subscription_details', 'subscription');
      base.assinaturaLocalId = campo(o, 'parent', 'subscription_details', 'metadata', 'assinatura_id');
      break;
  }
  return { ...base, tipo };
}
