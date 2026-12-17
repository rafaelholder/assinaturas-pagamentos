import { ErroDeDominio } from './erros.js';

/**
 * RN-02: máquina de estados explícita da assinatura.
 * O estado local é decidido aqui; o gateway informa fatos (pagou, falhou, cancelou) e a
 * aplicação só aceita a mudança se a transição existir nesta tabela.
 */
export const ESTADOS = [
  'INCOMPLETA',
  'TRIAL',
  'ATIVA',
  'CANCELAMENTO_AGENDADO',
  'INADIMPLENTE',
  'SUSPENSA',
  'CANCELADA',
] as const;

export type EstadoAssinatura = (typeof ESTADOS)[number];

export const TRANSICOES: Readonly<Record<EstadoAssinatura, readonly EstadoAssinatura[]>> = {
  // Checkout aberto. Vira TRIAL ou ATIVA quando o pagamento (ou o trial) é confirmado;
  // vira CANCELADA se a sessão expirar ou o cliente abandonar e começar outra.
  INCOMPLETA: ['TRIAL', 'ATIVA', 'INADIMPLENTE', 'CANCELADA'],
  TRIAL: ['ATIVA', 'INADIMPLENTE', 'CANCELAMENTO_AGENDADO', 'CANCELADA'],
  ATIVA: ['INADIMPLENTE', 'CANCELAMENTO_AGENDADO', 'CANCELADA'],
  // RN-06: dá para desfazer até o fim do período pago (volta para ATIVA ou TRIAL).
  CANCELAMENTO_AGENDADO: ['ATIVA', 'TRIAL', 'CANCELADA'],
  // RN-05: pagamento reativa; carência vencida ou tentativas esgotadas suspendem.
  INADIMPLENTE: ['ATIVA', 'SUSPENSA', 'CANCELADA'],
  SUSPENSA: ['ATIVA', 'CANCELADA'],
  CANCELADA: [],
};

export const ESTADOS_FINAIS: readonly EstadoAssinatura[] = ['CANCELADA'];

export function podeTransicionar(de: EstadoAssinatura, para: EstadoAssinatura): boolean {
  return TRANSICOES[de].includes(para);
}

/** Mesmo estado é aceito sem efeito (evento repetido); o resto precisa estar na tabela. */
export function transicionar(de: EstadoAssinatura, para: EstadoAssinatura): EstadoAssinatura {
  if (de === para) return de;
  if (!podeTransicionar(de, para)) {
    throw new ErroDeDominio('TRANSICAO_INVALIDA', `Transição de ${de} para ${para} não é permitida.`);
  }
  return para;
}

export function ehEstadoValido(valor: string): valor is EstadoAssinatura {
  return (ESTADOS as readonly string[]).includes(valor);
}
