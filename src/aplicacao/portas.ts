import type { Centavos } from '../dominio/dinheiro.js';
import type { EstadoAssinatura } from '../dominio/estado-assinatura.js';
import type { SituacaoNoGateway } from '../dominio/sincronizacao.js';
import type {
  Assinatura,
  Cliente,
  EstadoFatura,
  Fatura,
  Pagamento,
  Pagina,
  PrecoComPlano,
  Reembolso,
} from './modelos.js';

// ---------------------------------------------------------------- tempo

export interface Relogio {
  agora(): Date;
}

// ---------------------------------------------------------------- gateway de pagamento

export interface AssinaturaNoGateway {
  id: string;
  clienteGatewayId: string;
  situacao: SituacaoNoGateway;
  cancelarNoFim: boolean;
  itemId: string;
  precoGatewayId: string;
  inicioDoPeriodo: Date;
  fimDoPeriodo: Date;
  trialAte: Date | null;
  /** Id local gravado nos metadados na criação; permite achar a assinatura fora de ordem. */
  assinaturaLocalId: string | null;
}

export interface PagamentoNoGateway {
  gatewayPagamentoId: string;
  valorCentavos: Centavos;
  pagoEm: Date;
}

export interface FaturaNoGateway {
  id: string;
  assinaturaGatewayId: string | null;
  assinaturaLocalId: string | null;
  motivo: Fatura['motivo'];
  valorCentavos: Centavos;
  valorPagoCentavos: Centavos;
  estado: EstadoFatura;
  tentativas: number;
  inicioDoPeriodo: Date;
  fimDoPeriodo: Date;
  pagamentos: PagamentoNoGateway[];
}

export interface SessaoDeCheckout {
  id: string;
  url: string;
  expiraEm: Date;
}

/**
 * O que a aplicação precisa do provedor. Toda operação que cria ou muda algo recebe uma
 * chave de idempotência derivada da operação local (RN-10): repetir a chamada depois de um
 * timeout não cobra duas vezes.
 */
export interface GatewayDePagamento {
  garantirPreco(
    preco: { chave: string; nomeDoProduto: string; valorCentavos: Centavos },
    chaveIdempotencia: string,
  ): Promise<string>;
  /** Minimização: só o e-mail (o recibo precisa dele); o nome não sai daqui. */
  criarCliente(cliente: { clienteId: string; email: string }, chaveIdempotencia: string): Promise<string>;
  /** Exclusão de conta: troca o e-mail por um anônimo e apaga o nome no gateway. */
  anonimizarCliente(gatewayClienteId: string, emailAnonimo: string, chaveIdempotencia: string): Promise<void>;
  criarCheckout(
    pedido: {
      assinaturaId: string;
      gatewayClienteId: string;
      gatewayPrecoId: string;
      diasDeTrial: number | null;
    },
    chaveIdempotencia: string,
  ): Promise<SessaoDeCheckout>;
  obterAssinatura(gatewayAssinaturaId: string): Promise<AssinaturaNoGateway>;
  obterFatura(gatewayFaturaId: string): Promise<FaturaNoGateway>;
  trocarPreco(
    pedido: {
      gatewayAssinaturaId: string;
      itemId: string;
      gatewayPrecoId: string;
      cobrarProporcionalAgora: boolean;
    },
    chaveIdempotencia: string,
  ): Promise<AssinaturaNoGateway>;
  definirCancelamentoNoFim(
    gatewayAssinaturaId: string,
    cancelar: boolean,
    chaveIdempotencia: string,
  ): Promise<AssinaturaNoGateway>;
  reembolsar(
    pedido: { gatewayPagamentoId: string; valorCentavos: Centavos; reembolsoId: string },
    chaveIdempotencia: string,
  ): Promise<{ id: string; estado: 'CONCLUIDO' | 'PENDENTE' | 'FALHOU' }>;
}

export type TipoDeEvento =
  | 'CHECKOUT_CONCLUIDO'
  | 'CHECKOUT_EXPIRADO'
  | 'ASSINATURA_ALTERADA'
  | 'FATURA_PAGA'
  | 'FATURA_FALHOU'
  | 'OUTRO';

/** Evento do gateway já verificado e traduzido. Só referências, sem dado pessoal. */
export interface EventoDoGateway {
  id: string;
  tipo: TipoDeEvento;
  tipoOriginal: string;
  criadoEm: Date;
  assinaturaGatewayId: string | null;
  faturaGatewayId: string | null;
  assinaturaLocalId: string | null;
}

export class AssinaturaDeWebhookInvalida extends Error {
  constructor(readonly motivo: 'AUSENTE' | 'MALFORMADA' | 'EXPIRADA' | 'NAO_CONFERE' | 'CORPO_INVALIDO') {
    super(`Assinatura do webhook inválida: ${motivo}`);
    this.name = 'AssinaturaDeWebhookInvalida';
  }
}

export interface VerificadorDeWebhook {
  /** Lança AssinaturaDeWebhookInvalida. Só depois de verificar o corpo é interpretado. */
  verificar(corpoCru: Buffer, cabecalho: string | undefined, agora: Date): EventoDoGateway;
}

// ---------------------------------------------------------------- e-mail

/**
 * Provedor de identidade (Keycloak). Só o worker usa, com um cliente de serviço que tem apenas
 * manage-users. Usuário que já não existe conta como excluído.
 */
export interface ProvedorDeIdentidade {
  excluirUsuario(sujeito: string): Promise<void>;
}

export interface EnviadorDeEmail {
  enviar(mensagem: { para: string; assunto: string; texto: string }): Promise<void>;
}

// ---------------------------------------------------------------- persistência

export interface RepositorioDeClientes {
  garantir(dados: { sujeito: string; nome: string; email: string }): Promise<Cliente>;
  porSujeito(sujeito: string): Promise<Cliente | null>;
  porId(id: string): Promise<Cliente | null>;
  travar(id: string): Promise<Cliente>;
  definirGatewayId(id: string, gatewayClienteId: string): Promise<void>;
  anonimizar(id: string, agora: Date): Promise<void>;
}

export interface RepositorioDePlanos {
  precosAtivos(): Promise<PrecoComPlano[]>;
  todosOsPrecos(): Promise<PrecoComPlano[]>;
  precoPorId(id: string): Promise<PrecoComPlano | null>;
  precoPorGatewayId(gatewayPrecoId: string): Promise<PrecoComPlano | null>;
  definirGatewayPrecoId(precoId: string, gatewayPrecoId: string): Promise<void>;
}

export interface FiltroDeAssinaturas {
  estado?: EstadoAssinatura;
  clienteId?: string;
}

export interface RepositorioDeAssinaturas {
  criar(dados: { clienteId: string; precoId: string; comTrial: boolean }): Promise<Assinatura>;
  porId(id: string): Promise<Assinatura | null>;
  travar(id: string): Promise<Assinatura | null>;
  /** A não encerrada do cliente (no máximo uma, RN-11). */
  vigenteDoCliente(clienteId: string, travar: boolean): Promise<Assinatura | null>;
  porGatewayId(gatewayAssinaturaId: string, travar: boolean): Promise<Assinatura | null>;
  /** Trava otimista: grava só se a versão não mudou; devolve a nova versão. */
  atualizar(assinatura: Assinatura, agora: Date): Promise<Assinatura>;
  listar(filtro: FiltroDeAssinaturas, cursor: string | null, limite: number): Promise<Pagina<Assinatura>>;
  /** Inadimplentes desde antes do limite, travadas com SKIP LOCKED. */
  comCarenciaVencida(inadimplentesAntesDe: Date, quantidade: number): Promise<Assinatura[]>;
  paraConciliar(depoisDoId: string | null, quantidade: number): Promise<Assinatura[]>;
}

export interface RepositorioDeTrials {
  /** RN-03: false se o e-mail já tem trial reservado ou usado. */
  reservar(impressaoDoEmail: string, assinaturaId: string): Promise<boolean>;
  consumir(assinaturaId: string): Promise<void>;
  liberar(assinaturaId: string): Promise<void>;
}

export interface RepositorioDeFaturas {
  registrar(fatura: Omit<Fatura, 'id' | 'criadoEm'>): Promise<Fatura>;
  porId(id: string): Promise<(Fatura & { clienteId: string }) | null>;
  doCliente(clienteId: string, cursor: string | null, limite: number): Promise<Pagina<Fatura>>;
  daAssinatura(assinaturaId: string, cursor: string | null, limite: number): Promise<Pagina<Fatura>>;
}

export interface RepositorioDePagamentos {
  registrar(dados: {
    faturaId: string;
    gatewayPagamentoId: string;
    valorCentavos: Centavos;
    pagoEm: Date;
  }): Promise<{ pagamento: Pagamento; novo: boolean }>;
  travar(id: string): Promise<(Pagamento & { clienteId: string }) | null>;
  daFatura(faturaId: string): Promise<Pagamento[]>;
  /** RN-09: reserva o valor só se reembolsado + valor <= pago (atômico). */
  reservarReembolso(id: string, valor: Centavos): Promise<boolean>;
  liberarReembolso(id: string, valor: Centavos): Promise<void>;
  porId(id: string): Promise<Pagamento | null>;
}

export interface RepositorioDeReembolsos {
  criar(dados: {
    pagamentoId: string;
    valorCentavos: Centavos;
    motivo: string;
    solicitadoPor: string;
  }): Promise<Reembolso>;
  /** Só sai de PENDENTE uma vez; devolve null se outro processo já finalizou. */
  finalizar(
    id: string,
    estado: 'CONCLUIDO' | 'PENDENTE' | 'FALHOU',
    gatewayReembolsoId: string | null,
  ): Promise<Reembolso | null>;
  doPagamento(pagamentoId: string): Promise<Reembolso[]>;
  pendentes(
    criadosAntesDe: Date,
    quantidade: number,
  ): Promise<(Reembolso & { gatewayPagamentoId: string; clienteId: string })[]>;
}

export interface EventoRegistrado extends EventoDoGateway {
  tentativas: number;
}

export interface RepositorioDeWebhooks {
  /** RN-07: false se o evento já estava na caixa de entrada. */
  registrar(evento: EventoDoGateway, agora: Date): Promise<boolean>;
  /** Pega o próximo pendente (SKIP LOCKED) e o marca em processamento até o fim do prazo. */
  reivindicar(agora: Date, prazoAte: Date): Promise<EventoRegistrado | null>;
  concluir(
    id: string,
    estado: 'PROCESSADO' | 'IGNORADO',
    observacao: string | null,
    agora: Date,
  ): Promise<void>;
  reagendar(id: string, erro: string, proximaTentativa: Date | null): Promise<void>;
}

export type ReservaDeIdempotencia =
  | { situacao: 'NOVA' }
  | { situacao: 'CONCLUIDA'; status: number; corpo: unknown }
  | { situacao: 'EM_ANDAMENTO' }
  | { situacao: 'DIVERGENTE' };

export interface RepositorioDeIdempotencia {
  reservar(dados: {
    sujeito: string;
    chave: string;
    impressao: string;
    agora: Date;
    bloqueioAte: Date;
    /** Chave criada antes disto está vencida e é reaproveitada como comando novo. */
    validaDesde: Date;
  }): Promise<ReservaDeIdempotencia>;
  concluir(sujeito: string, chave: string, status: number, corpo: unknown): Promise<void>;
  liberar(sujeito: string, chave: string): Promise<void>;
  /** Exclusão de conta: as chaves guardadas deixam de apontar para o sub original. */
  trocarSujeito(sujeitoAtual: string, novoSujeito: string): Promise<void>;
}

export type DestinoDeEliminacao = 'GATEWAY' | 'IDENTIDADE';

export interface EliminacaoPendente {
  id: string;
  clienteId: string | null;
  destino: DestinoDeEliminacao;
  referencia: string;
  tentativas: number;
}

export interface RepositorioDeEliminacoes {
  /** Não duplica: a mesma eliminação já aberta é ignorada. */
  agendar(e: { clienteId: string | null; destino: DestinoDeEliminacao; referencia: string }): Promise<void>;
  reivindicar(agora: Date, prazoAte: Date): Promise<EliminacaoPendente | null>;
  /** Conclui e apaga a referência ao terceiro. */
  concluir(id: string, agora: Date): Promise<void>;
  reagendar(id: string, erro: string, proximaTentativa: Date | null): Promise<void>;
}

/** LGPD art. 18, II e V: tudo o que o sistema guarda sobre o titular, num formato legível. */
export interface DadosDoTitular {
  conta: { nome: string; email: string; criadoEm: Date } | null;
  assinaturas: {
    id: string;
    plano: string;
    estado: string;
    comTrial: boolean;
    trialAte: Date | null;
    inicioDoPeriodo: Date | null;
    fimDoPeriodo: Date | null;
    criadoEm: Date;
  }[];
  faturas: {
    id: string;
    assinaturaId: string;
    motivo: string;
    valorCentavos: number;
    valorPagoCentavos: number;
    estado: string;
    inicioDoPeriodo: Date;
    fimDoPeriodo: Date;
    criadoEm: Date;
  }[];
  pagamentos: {
    id: string;
    faturaId: string;
    valorCentavos: number;
    reembolsadoCentavos: number;
    pagoEm: Date;
  }[];
  reembolsos: {
    id: string;
    pagamentoId: string;
    valorCentavos: number;
    motivo: string;
    estado: string;
    criadoEm: Date;
  }[];
  emails: { assunto: string; texto: string; estado: string; criadoEm: Date; enviadoEm: Date | null }[];
}

export interface RepositorioDoTitular {
  dadosDoCliente(clienteId: string): Promise<Omit<DadosDoTitular, 'conta'>>;
}

export interface EmailPendente {
  id: string;
  para: string;
  assunto: string;
  texto: string;
  tentativas: number;
}

export interface RepositorioDeEmails {
  enfileirar(mensagem: { clienteId: string; para: string; assunto: string; texto: string }): Promise<void>;
  /**
   * Exclusão de conta: troca destinatário e texto de todos os e-mails do cliente por valores
   * anônimos; os que ainda não saíram viram ERRO e não são mais enviados.
   */
  anonimizarDoCliente(clienteId: string, destinatario: string, texto: string): Promise<number>;
  reivindicar(agora: Date, prazoAte: Date): Promise<EmailPendente | null>;
  marcarEnviado(id: string, agora: Date): Promise<void>;
  reagendar(id: string, erro: string, proximaTentativa: Date | null): Promise<void>;
}

/**
 * Retenção (LGPD). Implementada com o papel pagamentos_retencao, que só lê e apaga a fila de
 * e-mails; a API e o worker continuam sem DELETE. Apaga em lotes e devolve quantos apagou.
 */
export interface RetencaoDeDados {
  apagarEmailsAntigos(limites: { enviadosAntesDe: Date; errosAntesDe: Date }, lote: number): Promise<number>;
  apagarIdempotenciaVencida(criadasAntesDe: Date, lote: number): Promise<number>;
}

export interface RegistroDeAuditoria {
  ator: string;
  acao: string;
  entidade: string;
  entidadeId: string;
  detalhes: Record<string, unknown>;
}

export interface RepositorioDeAuditoria {
  registrar(registro: RegistroDeAuditoria): Promise<void>;
  listar(
    filtro: { entidade?: string; entidadeId?: string },
    cursor: string | null,
    limite: number,
  ): Promise<Pagina<RegistroDeAuditoria & { id: string; ocorridoEm: Date }>>;
}

export interface Divergencia {
  id: string;
  assinaturaId: string;
  campo: string;
  valorLocal: string;
  valorGateway: string;
  detectadaEm: Date;
}

export interface RepositorioDeDivergencias {
  /** RN-08: uma divergência aberta por assinatura e campo; repetir não duplica. */
  registrar(d: Omit<Divergencia, 'id' | 'detectadaEm'>, agora: Date): Promise<boolean>;
  abertas(cursor: string | null, limite: number): Promise<Pagina<Divergencia>>;
}

export interface Repositorios {
  clientes: RepositorioDeClientes;
  planos: RepositorioDePlanos;
  assinaturas: RepositorioDeAssinaturas;
  trials: RepositorioDeTrials;
  faturas: RepositorioDeFaturas;
  pagamentos: RepositorioDePagamentos;
  reembolsos: RepositorioDeReembolsos;
  webhooks: RepositorioDeWebhooks;
  idempotencia: RepositorioDeIdempotencia;
  emails: RepositorioDeEmails;
  eliminacoes: RepositorioDeEliminacoes;
  titular: RepositorioDoTitular;
  auditoria: RepositorioDeAuditoria;
  divergencias: RepositorioDeDivergencias;
}

/**
 * Transação. Tudo dentro de executar() é atômico; conflito de serialização ou deadlock faz
 * a unidade repetir o trabalho inteiro. Chamada ao gateway nunca vai aqui dentro.
 */
export interface UnidadeDeTrabalho {
  executar<T>(trabalho: (repositorios: Repositorios) => Promise<T>): Promise<T>;
}
