/**
 * Prazos de retenção (LGPD art. 6, I e III; art. 16). Depois de enviado, o texto de um aviso não
 * tem mais finalidade; o prazo curto existe só para diagnóstico de entrega. Os com erro ficam um
 * pouco mais, para investigar a falha. Decisão registrada em docs/seguranca.md.
 */
export const DIAS_DE_RETENCAO_EMAIL_ENVIADO = 30;
export const DIAS_DE_RETENCAO_EMAIL_COM_ERRO = 90;

const MS_POR_DIA = 86_400_000;

export function limitesDeRetencaoDeEmail(agora: Date): { enviadosAntesDe: Date; errosAntesDe: Date } {
  return {
    enviadosAntesDe: new Date(agora.getTime() - DIAS_DE_RETENCAO_EMAIL_ENVIADO * MS_POR_DIA),
    errosAntesDe: new Date(agora.getTime() - DIAS_DE_RETENCAO_EMAIL_COM_ERRO * MS_POR_DIA),
  };
}

/** Destinatário que substitui o e-mail real nas linhas de um cliente excluído. */
export function destinatarioAnonimo(clienteId: string): string {
  return `anonimizado+${clienteId}@invalido.test`;
}

export const TEXTO_REMOVIDO = '[conteúdo removido na exclusão da conta]';
