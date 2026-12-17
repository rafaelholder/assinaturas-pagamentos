import type { EstadoAssinatura } from './estado-assinatura.js';

/**
 * Situação da assinatura no gateway, em vocabulário neutro (o adaptador traduz do Stripe).
 * EM_ATRASO = cobrança falhou e o gateway ainda tenta; NAO_PAGA = o gateway desistiu.
 */
export type SituacaoNoGateway =
  'INCOMPLETA' | 'EXPIRADA' | 'TRIAL' | 'ATIVA' | 'EM_ATRASO' | 'NAO_PAGA' | 'CANCELADA';

/**
 * Estado local que corresponde ao que o gateway informa. A suspensão é decisão local
 * (RN-05): enquanto o gateway ainda está tentando cobrar, uma assinatura já suspensa aqui
 * continua suspensa.
 */
export function estadoCorrespondente(
  situacao: SituacaoNoGateway,
  cancelarNoFim: boolean,
  atual: EstadoAssinatura,
): EstadoAssinatura {
  switch (situacao) {
    case 'INCOMPLETA':
      return 'INCOMPLETA';
    case 'EXPIRADA':
    case 'CANCELADA':
      return 'CANCELADA';
    case 'TRIAL':
      return cancelarNoFim ? 'CANCELAMENTO_AGENDADO' : 'TRIAL';
    case 'ATIVA':
      return cancelarNoFim ? 'CANCELAMENTO_AGENDADO' : 'ATIVA';
    case 'EM_ATRASO':
      return atual === 'SUSPENSA' ? 'SUSPENSA' : 'INADIMPLENTE';
    case 'NAO_PAGA':
      return 'SUSPENSA';
  }
}

export interface PrecosDaAssinatura {
  precoId: string;
  precoAgendadoId: string | null;
}

/**
 * RN-04: no downgrade o gateway já troca o preço (sem cobrança proporcional), mas o cliente
 * fica no plano maior até o fim do período pago. Enquanto o período não vira, o preço local
 * continua o atual e o novo fica agendado.
 */
export function precosAposSincronizar(
  local: PrecosDaAssinatura & { inicioDoPeriodo: Date | null },
  gateway: { precoId: string; inicioDoPeriodo: Date },
): PrecosDaAssinatura {
  const mesmoPeriodo =
    local.inicioDoPeriodo !== null && local.inicioDoPeriodo.getTime() === gateway.inicioDoPeriodo.getTime();
  if (local.precoAgendadoId !== null && gateway.precoId === local.precoAgendadoId && mesmoPeriodo) {
    return { precoId: local.precoId, precoAgendadoId: local.precoAgendadoId };
  }
  return { precoId: gateway.precoId, precoAgendadoId: null };
}
