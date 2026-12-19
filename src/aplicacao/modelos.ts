import type { Centavos } from '../dominio/dinheiro.js';
import type { EstadoAssinatura } from '../dominio/estado-assinatura.js';

export type Papel = 'CLIENTE' | 'SUPORTE' | 'ADMIN';

/** Quem chama a API, a partir do token OIDC já validado. */
export interface Principal {
  sujeito: string;
  email: string | null;
  nome: string | null;
  papeis: readonly Papel[];
}

export interface Cliente {
  id: string;
  sujeito: string;
  nome: string;
  email: string;
  gatewayClienteId: string | null;
  anonimizadoEm: Date | null;
  criadoEm: Date;
}

export interface Plano {
  id: string;
  codigo: string;
  nome: string;
  nivel: number;
}

export interface Preco {
  id: string;
  planoId: string;
  chave: string;
  valorCentavos: Centavos;
  intervalo: 'MES';
  ativo: boolean;
  gatewayPrecoId: string | null;
}

export interface PrecoComPlano extends Preco {
  plano: Plano;
}

export interface Assinatura {
  id: string;
  clienteId: string;
  precoId: string;
  precoAgendadoId: string | null;
  estado: EstadoAssinatura;
  comTrial: boolean;
  trialAte: Date | null;
  inicioDoPeriodo: Date | null;
  fimDoPeriodo: Date | null;
  inadimplenteDesde: Date | null;
  tentativasFalhas: number;
  gatewayAssinaturaId: string | null;
  checkoutSessaoId: string | null;
  checkoutUrl: string | null;
  checkoutExpiraEm: Date | null;
  ultimoEventoEm: Date | null;
  versao: number;
  criadoEm: Date;
  atualizadoEm: Date;
}

export type EstadoFatura = 'ABERTA' | 'PAGA' | 'FALHOU' | 'ANULADA';

export interface Fatura {
  id: string;
  assinaturaId: string;
  gatewayFaturaId: string;
  motivo: 'CICLO' | 'CRIACAO' | 'ALTERACAO' | 'OUTRO';
  valorCentavos: Centavos;
  valorPagoCentavos: Centavos;
  estado: EstadoFatura;
  tentativas: number;
  inicioDoPeriodo: Date;
  fimDoPeriodo: Date;
  criadoEm: Date;
}

export interface Pagamento {
  id: string;
  faturaId: string;
  gatewayPagamentoId: string;
  valorCentavos: Centavos;
  reembolsadoCentavos: Centavos;
  pagoEm: Date;
}

export type EstadoReembolso = 'PENDENTE' | 'CONCLUIDO' | 'FALHOU';

export interface Reembolso {
  id: string;
  pagamentoId: string;
  valorCentavos: Centavos;
  motivo: string;
  solicitadoPor: string;
  estado: EstadoReembolso;
  gatewayReembolsoId: string | null;
  criadoEm: Date;
}

export interface Pagina<T> {
  itens: T[];
  proximoCursor: string | null;
}
