import type { EstadoAssinatura } from './estado-assinatura.js';

/** RN-05: 7 dias de carência depois da primeira falha de cobrança. */
export const DIAS_DE_CARENCIA = 7;
/** RN-05: a cobrança original mais 3 retentativas; a quarta falha suspende. */
export const MAXIMO_DE_TENTATIVAS = 4;

const MS_POR_DIA = 86_400_000;

export function fimDaCarencia(inadimplenteDesde: Date): Date {
  return new Date(inadimplenteDesde.getTime() + DIAS_DE_CARENCIA * MS_POR_DIA);
}

export function carenciaVencida(inadimplenteDesde: Date, agora: Date): boolean {
  return agora.getTime() >= fimDaCarencia(inadimplenteDesde).getTime();
}

export function tentativasEsgotadas(tentativas: number): boolean {
  return tentativas >= MAXIMO_DE_TENTATIVAS;
}

/** Quem pode usar o produto agora. INADIMPLENTE mantém o acesso só dentro da carência. */
export function temAcesso(estado: EstadoAssinatura, inadimplenteDesde: Date | null, agora: Date): boolean {
  switch (estado) {
    case 'TRIAL':
    case 'ATIVA':
    case 'CANCELAMENTO_AGENDADO':
      return true;
    case 'INADIMPLENTE':
      return inadimplenteDesde !== null && !carenciaVencida(inadimplenteDesde, agora);
    case 'INCOMPLETA':
    case 'SUSPENSA':
    case 'CANCELADA':
      return false;
  }
}
