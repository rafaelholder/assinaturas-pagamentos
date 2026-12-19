import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/*
 * Esquema do banco. Nomes em camelCase aqui viram snake_case no SQL (casing do Drizzle).
 * As migrações em drizzle/ são geradas daqui (drizzle-kit generate), revisadas e versionadas;
 * gatilhos, permissões e dados de referência ficam em migrações SQL escritas à mão.
 * Invariantes de dinheiro e de unicidade ficam no banco, não só no código.
 */

const id = () =>
  uuid()
    .primaryKey()
    .default(sql`uuidv7()`);
const instante = () => timestamp({ withTimezone: true, mode: 'date' });
const criadoEm = () => instante().notNull().defaultNow();
const centavos = () => bigint({ mode: 'number' });

// Mesma lista de src/dominio/estado-assinatura.ts (o teste de esquema confere).
export const estadoAssinatura = pgEnum('estado_assinatura', [
  'INCOMPLETA',
  'TRIAL',
  'ATIVA',
  'CANCELAMENTO_AGENDADO',
  'INADIMPLENTE',
  'SUSPENSA',
  'CANCELADA',
]);

export const cliente = pgTable('cliente', {
  id: id(),
  sujeito: text().notNull().unique(),
  nome: text().notNull(),
  email: text().notNull(),
  gatewayClienteId: text().unique(),
  anonimizadoEm: instante(),
  criadoEm: criadoEm(),
});

export const plano = pgTable('plano', {
  id: id(),
  codigo: text().notNull().unique(),
  nome: text().notNull(),
  nivel: integer().notNull(),
});

export const preco = pgTable(
  'preco',
  {
    id: id(),
    planoId: uuid()
      .notNull()
      .references(() => plano.id),
    chave: text().notNull().unique(),
    valorCentavos: centavos().notNull(),
    intervalo: text().notNull().default('MES'),
    ativo: boolean().notNull().default(true),
    gatewayPrecoId: text().unique(),
    criadoEm: criadoEm(),
  },
  (t) => [
    check('preco_valor_positivo', sql`${t.valorCentavos} > 0`),
    check('preco_intervalo_valido', sql`${t.intervalo} in ('MES')`),
  ],
);

export const assinatura = pgTable(
  'assinatura',
  {
    id: id(),
    clienteId: uuid()
      .notNull()
      .references(() => cliente.id),
    precoId: uuid()
      .notNull()
      .references(() => preco.id),
    precoAgendadoId: uuid().references(() => preco.id),
    estado: estadoAssinatura().notNull().default('INCOMPLETA'),
    comTrial: boolean().notNull().default(false),
    trialAte: instante(),
    inicioDoPeriodo: instante(),
    fimDoPeriodo: instante(),
    inadimplenteDesde: instante(),
    tentativasFalhas: integer().notNull().default(0),
    gatewayAssinaturaId: text().unique(),
    checkoutSessaoId: text(),
    checkoutUrl: text(),
    checkoutExpiraEm: instante(),
    ultimoEventoEm: instante(),
    versao: integer().notNull().default(0),
    criadoEm: criadoEm(),
    atualizadoEm: criadoEm(),
  },
  (t) => [
    // RN-11: no máximo uma assinatura não encerrada por cliente.
    uniqueIndex('assinatura_uma_vigente_por_cliente')
      .on(t.clienteId)
      .where(sql`${t.estado} <> 'CANCELADA'`),
    index('assinatura_por_cliente').on(t.clienteId, t.id),
    index('assinatura_por_estado').on(t.estado, t.id),
    // Job de carência: só as inadimplentes, ordenadas pela data.
    index('assinatura_inadimplentes')
      .on(t.inadimplenteDesde)
      .where(sql`${t.estado} = 'INADIMPLENTE'`),
    check('assinatura_tentativas_nao_negativas', sql`${t.tentativasFalhas} >= 0`),
    check(
      'assinatura_periodo_coerente',
      sql`${t.fimDoPeriodo} is null or ${t.fimDoPeriodo} > ${t.inicioDoPeriodo}`,
    ),
  ],
);

export const usoDeTrial = pgTable(
  'uso_de_trial',
  {
    id: id(),
    // HMAC do e-mail normalizado; o e-mail em si não fica aqui (ver src/dominio/trial.ts).
    impressaoEmail: text().notNull(),
    assinaturaId: uuid()
      .notNull()
      .unique()
      .references(() => assinatura.id),
    estado: text().notNull().default('RESERVADO'),
    criadoEm: criadoEm(),
    atualizadoEm: criadoEm(),
  },
  (t) => [
    // RN-03: um trial reservado ou usado por e-mail; liberado (checkout abandonado) não conta.
    uniqueIndex('uso_de_trial_um_por_email')
      .on(t.impressaoEmail)
      .where(sql`${t.estado} <> 'LIBERADO'`),
    check('uso_de_trial_estado_valido', sql`${t.estado} in ('RESERVADO', 'CONSUMIDO', 'LIBERADO')`),
  ],
);

export const fatura = pgTable(
  'fatura',
  {
    id: id(),
    assinaturaId: uuid()
      .notNull()
      .references(() => assinatura.id),
    gatewayFaturaId: text().notNull().unique(),
    motivo: text().notNull(),
    valorCentavos: centavos().notNull(),
    valorPagoCentavos: centavos().notNull().default(0),
    estado: text().notNull(),
    tentativas: integer().notNull().default(0),
    inicioDoPeriodo: instante().notNull(),
    fimDoPeriodo: instante().notNull(),
    criadoEm: criadoEm(),
    atualizadoEm: criadoEm(),
  },
  (t) => [
    index('fatura_por_assinatura').on(t.assinaturaId, t.id),
    check('fatura_valor_nao_negativo', sql`${t.valorCentavos} >= 0`),
    check('fatura_pago_nao_negativo', sql`${t.valorPagoCentavos} >= 0`),
    check('fatura_estado_valido', sql`${t.estado} in ('ABERTA', 'PAGA', 'FALHOU', 'ANULADA')`),
    check('fatura_motivo_valido', sql`${t.motivo} in ('CICLO', 'CRIACAO', 'ALTERACAO', 'OUTRO')`),
  ],
);

export const pagamento = pgTable(
  'pagamento',
  {
    id: id(),
    faturaId: uuid()
      .notNull()
      .references(() => fatura.id),
    gatewayPagamentoId: text().notNull().unique(),
    valorCentavos: centavos().notNull(),
    reembolsadoCentavos: centavos().notNull().default(0),
    pagoEm: instante().notNull(),
    criadoEm: criadoEm(),
  },
  (t) => [
    index('pagamento_por_fatura').on(t.faturaId),
    check('pagamento_valor_positivo', sql`${t.valorCentavos} > 0`),
    // RN-09 no banco: nenhum caminho de código consegue reembolsar mais que o pago.
    check(
      'pagamento_reembolso_dentro_do_pago',
      sql`${t.reembolsadoCentavos} >= 0 and ${t.reembolsadoCentavos} <= ${t.valorCentavos}`,
    ),
  ],
);

export const reembolso = pgTable(
  'reembolso',
  {
    id: id(),
    pagamentoId: uuid()
      .notNull()
      .references(() => pagamento.id),
    valorCentavos: centavos().notNull(),
    motivo: text().notNull(),
    solicitadoPor: text().notNull(),
    estado: text().notNull().default('PENDENTE'),
    gatewayReembolsoId: text(),
    criadoEm: criadoEm(),
    atualizadoEm: criadoEm(),
  },
  (t) => [
    index('reembolso_por_pagamento').on(t.pagamentoId),
    index('reembolso_pendentes')
      .on(t.criadoEm)
      .where(sql`${t.estado} = 'PENDENTE'`),
    check('reembolso_valor_positivo', sql`${t.valorCentavos} > 0`),
    check('reembolso_motivo_tamanho', sql`char_length(${t.motivo}) between 5 and 500`),
    check('reembolso_estado_valido', sql`${t.estado} in ('PENDENTE', 'CONCLUIDO', 'FALHOU')`),
  ],
);

// Caixa de entrada de webhooks (RN-07). Guarda só referências, não o payload (LGPD).
export const webhookEvento = pgTable(
  'webhook_evento',
  {
    id: text().primaryKey(),
    tipo: text().notNull(),
    tipoOriginal: text().notNull(),
    criadoNoGateway: instante().notNull(),
    assinaturaGatewayId: text(),
    faturaGatewayId: text(),
    assinaturaLocalId: uuid(),
    estado: text().notNull().default('PENDENTE'),
    tentativas: integer().notNull().default(0),
    // Pendente: quando tentar. Em processamento: até quando o worker segura o evento.
    disponivelEm: instante().notNull(),
    observacao: text(),
    recebidoEm: instante().notNull(),
    processadoEm: instante(),
  },
  (t) => [
    index('webhook_evento_fila')
      .on(t.disponivelEm)
      .where(sql`${t.estado} in ('PENDENTE', 'PROCESSANDO')`),
    check(
      'webhook_evento_estado_valido',
      sql`${t.estado} in ('PENDENTE', 'PROCESSANDO', 'PROCESSADO', 'IGNORADO', 'ERRO')`,
    ),
  ],
);

export const idempotencia = pgTable(
  'idempotencia',
  {
    sujeito: text().notNull(),
    chave: text().notNull(),
    impressao: text().notNull(),
    estado: text().notNull(),
    statusHttp: integer(),
    resposta: jsonb(),
    bloqueadoAte: instante().notNull(),
    criadoEm: criadoEm(),
  },
  (t) => [
    primaryKey({ columns: [t.sujeito, t.chave] }),
    check('idempotencia_estado_valido', sql`${t.estado} in ('EM_ANDAMENTO', 'CONCLUIDA', 'LIBERADA')`),
    // Expiração em 24 h (job de retenção).
    index('idempotencia_retencao').on(t.criadoEm),
  ],
);

// Eliminação nos terceiros (LGPD art. 18, VI): a exclusão de conta grava aqui, na mesma transação,
// o que precisa sair do Stripe e do Keycloak; o worker executa fora da transação, com retentativa.
// "referencia" é o id no terceiro (cus_..., sub do Keycloak) e é apagada ao concluir.
export const eliminacaoExterna = pgTable(
  'eliminacao_externa',
  {
    id: id(),
    clienteId: uuid().references(() => cliente.id),
    destino: text().notNull(),
    referencia: text(),
    estado: text().notNull().default('PENDENTE'),
    tentativas: integer().notNull().default(0),
    disponivelEm: instante().notNull().defaultNow(),
    erro: text(),
    criadoEm: criadoEm(),
    concluidoEm: instante(),
  },
  (t) => [
    check('eliminacao_externa_destino_valido', sql`${t.destino} in ('GATEWAY', 'IDENTIDADE')`),
    check(
      'eliminacao_externa_estado_valido',
      sql`${t.estado} in ('PENDENTE', 'EXECUTANDO', 'CONCLUIDA', 'ERRO')`,
    ),
    check(
      'eliminacao_externa_referencia_ate_concluir',
      sql`${t.estado} = 'CONCLUIDA' or ${t.referencia} is not null`,
    ),
    index('eliminacao_externa_fila')
      .on(t.disponivelEm)
      .where(sql`${t.estado} in ('PENDENTE', 'EXECUTANDO')`),
    // Um pedido repetido de exclusão não agenda a mesma eliminação duas vezes.
    uniqueIndex('eliminacao_externa_uma_aberta')
      .on(t.destino, t.referencia)
      .where(sql`${t.estado} in ('PENDENTE', 'EXECUTANDO')`),
  ],
);

// Fila de e-mails (outbox). Cada linha pertence a um cliente: a exclusão de conta anonimiza as
// linhas dele, e o job de retenção apaga as antigas (docs/seguranca.md, LGPD).
export const emailSaida = pgTable(
  'email_saida',
  {
    id: id(),
    clienteId: uuid()
      .notNull()
      .references(() => cliente.id),
    para: text().notNull(),
    assunto: text().notNull(),
    texto: text().notNull(),
    estado: text().notNull().default('PENDENTE'),
    tentativas: integer().notNull().default(0),
    disponivelEm: instante().notNull().defaultNow(),
    erro: text(),
    criadoEm: criadoEm(),
    enviadoEm: instante(),
  },
  (t) => [
    index('email_saida_fila')
      .on(t.disponivelEm)
      .where(sql`${t.estado} in ('PENDENTE', 'ENVIANDO')`),
    index('email_saida_do_cliente').on(t.clienteId),
    // Retenção: o job procura enviados pela data de envio e erros pela data de criação.
    index('email_saida_retencao_enviados')
      .on(t.enviadoEm)
      .where(sql`${t.estado} = 'ENVIADO'`),
    index('email_saida_retencao_erros')
      .on(t.criadoEm)
      .where(sql`${t.estado} = 'ERRO'`),
    check('email_saida_estado_valido', sql`${t.estado} in ('PENDENTE', 'ENVIANDO', 'ENVIADO', 'ERRO')`),
  ],
);

export const auditoria = pgTable(
  'auditoria',
  {
    id: id(),
    ocorridoEm: criadoEm(),
    ator: text().notNull(),
    acao: text().notNull(),
    entidade: text().notNull(),
    entidadeId: text().notNull(),
    detalhes: jsonb().notNull(),
  },
  (t) => [index('auditoria_por_entidade').on(t.entidade, t.entidadeId, t.id)],
);

export const divergencia = pgTable(
  'divergencia_conciliacao',
  {
    id: id(),
    assinaturaId: uuid()
      .notNull()
      .references(() => assinatura.id),
    campo: text().notNull(),
    valorLocal: text().notNull(),
    valorGateway: text().notNull(),
    detectadaEm: instante().notNull(),
    resolvidaEm: instante(),
  },
  (t) => [
    // RN-08: uma divergência aberta por assinatura e campo.
    uniqueIndex('divergencia_uma_aberta')
      .on(t.assinaturaId, t.campo)
      .where(sql`${t.resolvidaEm} is null`),
  ],
);
