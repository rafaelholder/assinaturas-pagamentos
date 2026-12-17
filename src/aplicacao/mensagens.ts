import { formatarBRL, type Centavos } from '../dominio/dinheiro.js';
import { MAXIMO_DE_TENTATIVAS, fimDaCarencia } from '../dominio/carencia.js';

/** Textos dos e-mails transacionais. Sem dado de cartão; só o necessário para o cliente agir. */
export interface Mensagem {
  assunto: string;
  texto: string;
}

const data = (d: Date): string => d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

export const mensagens = {
  trialIniciado: (nome: string, ate: Date | null): Mensagem => ({
    assunto: 'Seu período de teste começou',
    texto: `Olá, ${nome}. Seu teste gratuito de 14 dias começou${ate ? ` e vai até ${data(ate)}` : ''}. A primeira cobrança só acontece depois disso.`,
  }),
  pagamentoConfirmado: (nome: string, valor: Centavos, plano: string): Mensagem => ({
    assunto: 'Pagamento confirmado',
    texto: `Olá, ${nome}. Recebemos ${formatarBRL(valor)} referente ao plano ${plano}. Obrigado.`,
  }),
  pagamentoFalhou: (nome: string, tentativa: number, desde: Date | null): Mensagem => ({
    assunto: 'Não conseguimos cobrar sua assinatura',
    texto:
      `Olá, ${nome}. A cobrança falhou (tentativa ${tentativa} de ${MAXIMO_DE_TENTATIVAS}). ` +
      `Seu acesso continua${desde ? ` até ${data(fimDaCarencia(desde))}` : ''}; atualize a forma de pagamento para evitar a suspensão.`,
  }),
  assinaturaSuspensa: (nome: string): Mensagem => ({
    assunto: 'Assinatura suspensa',
    texto: `Olá, ${nome}. Sua assinatura foi suspensa por falta de pagamento. Quando o pagamento for feito, o acesso volta na hora.`,
  }),
  assinaturaReativada: (nome: string): Mensagem => ({
    assunto: 'Assinatura reativada',
    texto: `Olá, ${nome}. Recebemos o pagamento e sua assinatura está ativa de novo.`,
  }),
  cancelamentoAgendado: (nome: string, fim: Date | null): Mensagem => ({
    assunto: 'Cancelamento agendado',
    texto: `Olá, ${nome}. Sua assinatura será encerrada${fim ? ` em ${data(fim)}` : ' no fim do período pago'}. Até lá, dá para desfazer o cancelamento.`,
  }),
  assinaturaEncerrada: (nome: string): Mensagem => ({
    assunto: 'Assinatura encerrada',
    texto: `Olá, ${nome}. Sua assinatura foi encerrada. Os recibos continuam disponíveis.`,
  }),
  reembolsoConcluido: (nome: string, valor: Centavos): Mensagem => ({
    assunto: 'Reembolso realizado',
    texto: `Olá, ${nome}. Um reembolso de ${formatarBRL(valor)} foi feito para a forma de pagamento original.`,
  }),
};
