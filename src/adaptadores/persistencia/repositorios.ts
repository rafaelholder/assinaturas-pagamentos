import { and, asc, desc, eq, gt, inArray, isNotNull, lt, ne, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { conflito, invalido } from '../../aplicacao/erros.js';
import type {
  Assinatura,
  Cliente,
  EstadoFatura,
  EstadoReembolso,
  Fatura,
  Pagina,
  PrecoComPlano,
  Reembolso,
} from '../../aplicacao/modelos.js';
import type {
  DestinoDeEliminacao,
  Divergencia,
  EliminacaoPendente,
  EmailPendente,
  EventoDoGateway,
  EventoRegistrado,
  FiltroDeAssinaturas,
  RegistroDeAuditoria,
  Repositorios,
  ReservaDeIdempotencia,
  TipoDeEvento,
} from '../../aplicacao/portas.js';
import * as s from './schema.js';
import { destinatarioAnonimo, sujeitoAnonimo } from '../../dominio/retencao.js';

export type Banco = NodePgDatabase<typeof s>;
export type Transacao = Parameters<Parameters<Banco['transaction']>[0]>[0];

// ------------------------------------------------------------------ cursor (keyset)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Cursor opaco: o id (UUIDv7, ordenado pelo tempo) em base64url. */
export function lerCursor(cursor: string | null): string | null {
  if (cursor === null) return null;
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!UUID.test(id)) throw invalido('CURSOR_INVALIDO', 'Cursor de paginação inválido.');
  return id;
}

function pagina<T extends { id: string }>(linhas: T[], limite: number): Pagina<T> {
  const temMais = linhas.length > limite;
  const itens = temMais ? linhas.slice(0, limite) : linhas;
  const ultimo = itens[itens.length - 1];
  return {
    itens,
    proximoCursor: temMais && ultimo ? Buffer.from(ultimo.id, 'utf8').toString('base64url') : null,
  };
}

// ------------------------------------------------------------------ mapeamentos

type LinhaPreco = typeof s.preco.$inferSelect;
type LinhaPlano = typeof s.plano.$inferSelect;
const comPlano = (preco: LinhaPreco, plano: LinhaPlano): PrecoComPlano => ({
  ...preco,
  intervalo: 'MES',
  plano,
});

type LinhaFatura = typeof s.fatura.$inferSelect;
const paraFatura = (f: LinhaFatura): Fatura => ({
  id: f.id,
  assinaturaId: f.assinaturaId,
  gatewayFaturaId: f.gatewayFaturaId,
  motivo: f.motivo as Fatura['motivo'],
  valorCentavos: f.valorCentavos,
  valorPagoCentavos: f.valorPagoCentavos,
  estado: f.estado as EstadoFatura,
  tentativas: f.tentativas,
  inicioDoPeriodo: f.inicioDoPeriodo,
  fimDoPeriodo: f.fimDoPeriodo,
  criadoEm: f.criadoEm,
});

type LinhaReembolso = typeof s.reembolso.$inferSelect;
const paraReembolso = (r: LinhaReembolso): Reembolso => ({
  id: r.id,
  pagamentoId: r.pagamentoId,
  valorCentavos: r.valorCentavos,
  motivo: r.motivo,
  solicitadoPor: r.solicitadoPor,
  estado: r.estado as EstadoReembolso,
  gatewayReembolsoId: r.gatewayReembolsoId,
  criadoEm: r.criadoEm,
});

type LinhaEvento = typeof s.webhookEvento.$inferSelect;
const paraEvento = (e: LinhaEvento): EventoRegistrado => ({
  id: e.id,
  tipo: e.tipo as TipoDeEvento,
  tipoOriginal: e.tipoOriginal,
  criadoEm: e.criadoNoGateway,
  assinaturaGatewayId: e.assinaturaGatewayId,
  faturaGatewayId: e.faturaGatewayId,
  assinaturaLocalId: e.assinaturaLocalId,
  tentativas: e.tentativas,
});

// ------------------------------------------------------------------ repositórios

/** Todos os repositórios presos à mesma transação. */
export function repositoriosDa(tx: Transacao): Repositorios {
  return {
    clientes: {
      async garantir(dados) {
        const [linha] = await tx
          .insert(s.cliente)
          .values(dados)
          .onConflictDoUpdate({
            target: s.cliente.sujeito,
            set: { nome: dados.nome, email: dados.email },
          })
          .returning();
        return linha as Cliente;
      },
      async porSujeito(sujeito) {
        const [linha] = await tx.select().from(s.cliente).where(eq(s.cliente.sujeito, sujeito));
        return linha ?? null;
      },
      async porId(id) {
        const [linha] = await tx.select().from(s.cliente).where(eq(s.cliente.id, id));
        return linha ?? null;
      },
      async travar(id) {
        const [linha] = await tx.select().from(s.cliente).where(eq(s.cliente.id, id)).for('update');
        if (!linha) throw new Error(`cliente ${id} sumiu durante a transação`);
        return linha;
      },
      async definirGatewayId(id, gatewayClienteId) {
        await tx.update(s.cliente).set({ gatewayClienteId }).where(eq(s.cliente.id, id));
      },
      async anonimizar(id, agora) {
        await tx
          .update(s.cliente)
          .set({
            nome: 'Cliente anonimizado',
            email: destinatarioAnonimo(id),
            // Novo login com a mesma conta cria outro cliente, sem religar ao histórico.
            sujeito: sujeitoAnonimo(id),
            anonimizadoEm: agora,
          })
          .where(eq(s.cliente.id, id));
      },
    },

    planos: {
      async precosAtivos() {
        const linhas = await tx
          .select()
          .from(s.preco)
          .innerJoin(s.plano, eq(s.preco.planoId, s.plano.id))
          .where(eq(s.preco.ativo, true))
          .orderBy(asc(s.plano.nivel), asc(s.preco.valorCentavos));
        return linhas.map((l) => comPlano(l.preco, l.plano));
      },
      async todosOsPrecos() {
        const linhas = await tx
          .select()
          .from(s.preco)
          .innerJoin(s.plano, eq(s.preco.planoId, s.plano.id))
          .orderBy(asc(s.preco.chave));
        return linhas.map((l) => comPlano(l.preco, l.plano));
      },
      async precoPorId(id) {
        if (!UUID.test(id)) return null;
        const [l] = await tx
          .select()
          .from(s.preco)
          .innerJoin(s.plano, eq(s.preco.planoId, s.plano.id))
          .where(eq(s.preco.id, id));
        return l ? comPlano(l.preco, l.plano) : null;
      },
      async precoPorGatewayId(gatewayPrecoId) {
        const [l] = await tx
          .select()
          .from(s.preco)
          .innerJoin(s.plano, eq(s.preco.planoId, s.plano.id))
          .where(eq(s.preco.gatewayPrecoId, gatewayPrecoId));
        return l ? comPlano(l.preco, l.plano) : null;
      },
      async definirGatewayPrecoId(precoId, gatewayPrecoId) {
        await tx.update(s.preco).set({ gatewayPrecoId }).where(eq(s.preco.id, precoId));
      },
    },

    assinaturas: {
      async criar(dados) {
        const [linha] = await tx.insert(s.assinatura).values(dados).returning();
        return linha as Assinatura;
      },
      async porId(id) {
        if (!UUID.test(id)) return null;
        const [linha] = await tx.select().from(s.assinatura).where(eq(s.assinatura.id, id));
        return linha ?? null;
      },
      async travar(id) {
        if (!UUID.test(id)) return null;
        const [linha] = await tx.select().from(s.assinatura).where(eq(s.assinatura.id, id)).for('update');
        return linha ?? null;
      },
      async vigenteDoCliente(clienteId, travar) {
        const consulta = tx
          .select()
          .from(s.assinatura)
          .where(and(eq(s.assinatura.clienteId, clienteId), ne(s.assinatura.estado, 'CANCELADA')));
        const [linha] = travar ? await consulta.for('update') : await consulta;
        return linha ?? null;
      },
      async porGatewayId(gatewayAssinaturaId, travar) {
        const consulta = tx
          .select()
          .from(s.assinatura)
          .where(eq(s.assinatura.gatewayAssinaturaId, gatewayAssinaturaId));
        const [linha] = travar ? await consulta.for('update') : await consulta;
        return linha ?? null;
      },
      async atualizar(a, agora) {
        const { id, clienteId: _c, criadoEm: _cr, versao, ...campos } = a;
        const [linha] = await tx
          .update(s.assinatura)
          .set({ ...campos, versao: versao + 1, atualizadoEm: agora })
          .where(and(eq(s.assinatura.id, id), eq(s.assinatura.versao, versao)))
          .returning();
        if (!linha) {
          throw conflito('ASSINATURA_ALTERADA', 'A assinatura foi alterada ao mesmo tempo; tente de novo.');
        }
        return linha;
      },
      async listar(filtro: FiltroDeAssinaturas, cursor, limite) {
        const depoisDe = lerCursor(cursor);
        // Filtros opcionais montados com fragmentos fixos (and() descarta os ausentes): o plano
        // de execução genérico continua usando índice, ao contrário de "(:x IS NULL OR col = :x)".
        const linhas = await tx
          .select()
          .from(s.assinatura)
          .where(
            and(
              filtro.estado ? eq(s.assinatura.estado, filtro.estado) : undefined,
              filtro.clienteId ? eq(s.assinatura.clienteId, filtro.clienteId) : undefined,
              depoisDe ? lt(s.assinatura.id, depoisDe) : undefined,
            ),
          )
          .orderBy(desc(s.assinatura.id))
          .limit(limite + 1);
        return pagina(linhas, limite);
      },
      async comCarenciaVencida(antesDe, quantidade) {
        return tx
          .select()
          .from(s.assinatura)
          .where(and(eq(s.assinatura.estado, 'INADIMPLENTE'), lt(s.assinatura.inadimplenteDesde, antesDe)))
          .orderBy(asc(s.assinatura.inadimplenteDesde))
          .limit(quantidade)
          .for('update', { skipLocked: true });
      },
      async paraConciliar(depoisDoId, quantidade) {
        return tx
          .select()
          .from(s.assinatura)
          .where(
            and(
              ne(s.assinatura.estado, 'CANCELADA'),
              isNotNull(s.assinatura.gatewayAssinaturaId),
              depoisDoId ? gt(s.assinatura.id, depoisDoId) : undefined,
            ),
          )
          .orderBy(asc(s.assinatura.id))
          .limit(quantidade);
      },
    },

    trials: {
      async reservar(impressaoEmail, assinaturaId) {
        const linhas = await tx
          .insert(s.usoDeTrial)
          .values({ impressaoEmail, assinaturaId })
          .onConflictDoNothing()
          .returning({ id: s.usoDeTrial.id });
        return linhas.length > 0;
      },
      async consumir(assinaturaId) {
        await tx
          .update(s.usoDeTrial)
          .set({ estado: 'CONSUMIDO', atualizadoEm: sql`now()` })
          .where(and(eq(s.usoDeTrial.assinaturaId, assinaturaId), eq(s.usoDeTrial.estado, 'RESERVADO')));
      },
      async liberar(assinaturaId) {
        await tx
          .update(s.usoDeTrial)
          .set({ estado: 'LIBERADO', atualizadoEm: sql`now()` })
          .where(and(eq(s.usoDeTrial.assinaturaId, assinaturaId), eq(s.usoDeTrial.estado, 'RESERVADO')));
      },
    },

    faturas: {
      async registrar(f) {
        const [linha] = await tx
          .insert(s.fatura)
          .values(f)
          .onConflictDoUpdate({
            target: s.fatura.gatewayFaturaId,
            set: {
              estado: f.estado,
              valorCentavos: f.valorCentavos,
              valorPagoCentavos: f.valorPagoCentavos,
              tentativas: f.tentativas,
              atualizadoEm: sql`now()`,
            },
          })
          .returning();
        return paraFatura(linha as LinhaFatura);
      },
      async porId(id) {
        if (!UUID.test(id)) return null;
        const [l] = await tx
          .select({ fatura: s.fatura, clienteId: s.assinatura.clienteId })
          .from(s.fatura)
          .innerJoin(s.assinatura, eq(s.fatura.assinaturaId, s.assinatura.id))
          .where(eq(s.fatura.id, id));
        return l ? { ...paraFatura(l.fatura), clienteId: l.clienteId } : null;
      },
      async doCliente(clienteId, cursor, limite) {
        const depoisDe = lerCursor(cursor);
        const linhas = await tx
          .select({ fatura: s.fatura })
          .from(s.fatura)
          .innerJoin(s.assinatura, eq(s.fatura.assinaturaId, s.assinatura.id))
          .where(and(eq(s.assinatura.clienteId, clienteId), depoisDe ? lt(s.fatura.id, depoisDe) : undefined))
          .orderBy(desc(s.fatura.id))
          .limit(limite + 1);
        return pagina(
          linhas.map((l) => paraFatura(l.fatura)),
          limite,
        );
      },
      async daAssinatura(assinaturaId, cursor, limite) {
        // Índice fatura_por_assinatura (assinatura_id, id): busca e ordenação no mesmo índice.
        const depoisDe = lerCursor(cursor);
        const linhas = await tx
          .select()
          .from(s.fatura)
          .where(
            and(eq(s.fatura.assinaturaId, assinaturaId), depoisDe ? lt(s.fatura.id, depoisDe) : undefined),
          )
          .orderBy(desc(s.fatura.id))
          .limit(limite + 1);
        return pagina(linhas.map(paraFatura), limite);
      },
    },

    pagamentos: {
      async registrar(dados) {
        const [novo] = await tx.insert(s.pagamento).values(dados).onConflictDoNothing().returning();
        if (novo) return { pagamento: novo, novo: true };
        const [existente] = await tx
          .select()
          .from(s.pagamento)
          .where(eq(s.pagamento.gatewayPagamentoId, dados.gatewayPagamentoId));
        if (!existente) throw new Error('pagamento em conflito não encontrado');
        return { pagamento: existente, novo: false };
      },
      async travar(id) {
        if (!UUID.test(id)) return null;
        const [l] = await tx
          .select({ pagamento: s.pagamento, clienteId: s.assinatura.clienteId })
          .from(s.pagamento)
          .innerJoin(s.fatura, eq(s.pagamento.faturaId, s.fatura.id))
          .innerJoin(s.assinatura, eq(s.fatura.assinaturaId, s.assinatura.id))
          .where(eq(s.pagamento.id, id))
          .for('update', { of: s.pagamento });
        return l ? { ...l.pagamento, clienteId: l.clienteId } : null;
      },
      async daFatura(faturaId) {
        return tx
          .select()
          .from(s.pagamento)
          .where(eq(s.pagamento.faturaId, faturaId))
          .orderBy(asc(s.pagamento.pagoEm));
      },
      async reservarReembolso(id, valor) {
        // Atômico: a condição e o incremento são o mesmo comando.
        const linhas = await tx
          .update(s.pagamento)
          .set({ reembolsadoCentavos: sql`${s.pagamento.reembolsadoCentavos} + ${valor}` })
          .where(
            and(
              eq(s.pagamento.id, id),
              sql`${s.pagamento.reembolsadoCentavos} + ${valor} <= ${s.pagamento.valorCentavos}`,
            ),
          )
          .returning({ id: s.pagamento.id });
        return linhas.length > 0;
      },
      async liberarReembolso(id, valor) {
        await tx
          .update(s.pagamento)
          .set({ reembolsadoCentavos: sql`${s.pagamento.reembolsadoCentavos} - ${valor}` })
          .where(eq(s.pagamento.id, id));
      },
      async porId(id) {
        if (!UUID.test(id)) return null;
        const [linha] = await tx.select().from(s.pagamento).where(eq(s.pagamento.id, id));
        return linha ?? null;
      },
    },

    reembolsos: {
      async criar(dados) {
        const [linha] = await tx.insert(s.reembolso).values(dados).returning();
        return paraReembolso(linha as LinhaReembolso);
      },
      async finalizar(id, estado, gatewayReembolsoId) {
        const [linha] = await tx
          .update(s.reembolso)
          .set({ estado, gatewayReembolsoId, atualizadoEm: sql`now()` })
          .where(and(eq(s.reembolso.id, id), eq(s.reembolso.estado, 'PENDENTE')))
          .returning();
        return linha ? paraReembolso(linha) : null;
      },
      async doPagamento(pagamentoId) {
        const linhas = await tx
          .select()
          .from(s.reembolso)
          .where(eq(s.reembolso.pagamentoId, pagamentoId))
          .orderBy(asc(s.reembolso.id));
        return linhas.map(paraReembolso);
      },
      async pendentes(criadosAntesDe, quantidade) {
        const linhas = await tx
          .select({
            reembolso: s.reembolso,
            gatewayPagamentoId: s.pagamento.gatewayPagamentoId,
            clienteId: s.assinatura.clienteId,
          })
          .from(s.reembolso)
          .innerJoin(s.pagamento, eq(s.reembolso.pagamentoId, s.pagamento.id))
          .innerJoin(s.fatura, eq(s.pagamento.faturaId, s.fatura.id))
          .innerJoin(s.assinatura, eq(s.fatura.assinaturaId, s.assinatura.id))
          .where(and(eq(s.reembolso.estado, 'PENDENTE'), lt(s.reembolso.criadoEm, criadosAntesDe)))
          .orderBy(asc(s.reembolso.criadoEm))
          .limit(quantidade);
        return linhas.map((l) => ({
          ...paraReembolso(l.reembolso),
          gatewayPagamentoId: l.gatewayPagamentoId,
          clienteId: l.clienteId,
        }));
      },
    },

    webhooks: {
      async registrar(evento: EventoDoGateway, agora) {
        const linhas = await tx
          .insert(s.webhookEvento)
          .values({
            id: evento.id,
            tipo: evento.tipo,
            tipoOriginal: evento.tipoOriginal,
            criadoNoGateway: evento.criadoEm,
            assinaturaGatewayId: evento.assinaturaGatewayId,
            faturaGatewayId: evento.faturaGatewayId,
            assinaturaLocalId:
              evento.assinaturaLocalId && UUID.test(evento.assinaturaLocalId)
                ? evento.assinaturaLocalId
                : null,
            disponivelEm: agora,
            recebidoEm: agora,
          })
          .onConflictDoNothing()
          .returning({ id: s.webhookEvento.id });
        return linhas.length > 0;
      },
      async reivindicar(agora, prazoAte) {
        // Um evento por vez; SKIP LOCKED faz workers paralelos pegarem eventos diferentes.
        // PROCESSANDO com prazo vencido (worker caiu) volta a ser elegível.
        const proximo = tx
          .select({ id: s.webhookEvento.id })
          .from(s.webhookEvento)
          .where(
            and(
              inArray(s.webhookEvento.estado, ['PENDENTE', 'PROCESSANDO']),
              sql`${s.webhookEvento.disponivelEm} <= ${agora}`,
            ),
          )
          .orderBy(asc(s.webhookEvento.disponivelEm))
          .limit(1)
          .for('update', { skipLocked: true });
        const [linha] = await tx
          .update(s.webhookEvento)
          .set({
            estado: 'PROCESSANDO',
            disponivelEm: prazoAte,
            tentativas: sql`${s.webhookEvento.tentativas} + 1`,
          })
          .where(inArray(s.webhookEvento.id, proximo))
          .returning();
        return linha ? paraEvento(linha) : null;
      },
      async concluir(id, estado, observacao, agora) {
        await tx
          .update(s.webhookEvento)
          .set({ estado, observacao, processadoEm: agora })
          .where(eq(s.webhookEvento.id, id));
      },
      async reagendar(id, erro, proximaTentativa) {
        await tx
          .update(s.webhookEvento)
          .set(
            proximaTentativa
              ? { estado: 'PENDENTE', observacao: erro, disponivelEm: proximaTentativa }
              : { estado: 'ERRO', observacao: erro },
          )
          .where(eq(s.webhookEvento.id, id));
      },
    },

    idempotencia: {
      async reservar({
        sujeito,
        chave,
        impressao,
        agora,
        bloqueioAte,
        validaDesde,
      }): Promise<ReservaDeIdempotencia> {
        const inseridas = await tx
          .insert(s.idempotencia)
          .values({
            sujeito,
            chave,
            impressao,
            estado: 'EM_ANDAMENTO',
            bloqueadoAte: bloqueioAte,
            criadoEm: agora,
          })
          .onConflictDoNothing()
          .returning({ chave: s.idempotencia.chave });
        if (inseridas.length > 0) return { situacao: 'NOVA' };
        const [atual] = await tx
          .select()
          .from(s.idempotencia)
          .where(and(eq(s.idempotencia.sujeito, sujeito), eq(s.idempotencia.chave, chave)))
          .for('update');
        if (!atual) return { situacao: 'EM_ANDAMENTO' };
        // Vencida (24 h) e ainda não apagada pelo job de retenção: vale como chave nova.
        if (atual.criadoEm.getTime() < validaDesde.getTime()) {
          await tx
            .update(s.idempotencia)
            .set({
              impressao,
              estado: 'EM_ANDAMENTO',
              bloqueadoAte: bloqueioAte,
              statusHttp: null,
              resposta: null,
              criadoEm: agora,
            })
            .where(and(eq(s.idempotencia.sujeito, sujeito), eq(s.idempotencia.chave, chave)));
          return { situacao: 'NOVA' };
        }
        if (atual.impressao !== impressao) return { situacao: 'DIVERGENTE' };
        if (atual.estado === 'CONCLUIDA') {
          return { situacao: 'CONCLUIDA', status: atual.statusHttp ?? 200, corpo: atual.resposta };
        }
        if (atual.estado === 'EM_ANDAMENTO' && atual.bloqueadoAte.getTime() > agora.getTime()) {
          return { situacao: 'EM_ANDAMENTO' };
        }
        await tx
          .update(s.idempotencia)
          .set({ estado: 'EM_ANDAMENTO', bloqueadoAte: bloqueioAte })
          .where(and(eq(s.idempotencia.sujeito, sujeito), eq(s.idempotencia.chave, chave)));
        return { situacao: 'NOVA' };
      },
      async concluir(sujeito, chave, status, corpo) {
        await tx
          .update(s.idempotencia)
          .set({ estado: 'CONCLUIDA', statusHttp: status, resposta: corpo })
          .where(and(eq(s.idempotencia.sujeito, sujeito), eq(s.idempotencia.chave, chave)));
      },
      async liberar(sujeito, chave) {
        await tx
          .update(s.idempotencia)
          .set({ estado: 'LIBERADA' })
          .where(and(eq(s.idempotencia.sujeito, sujeito), eq(s.idempotencia.chave, chave)));
      },
      async trocarSujeito(sujeitoAtual, novoSujeito) {
        await tx
          .update(s.idempotencia)
          .set({ sujeito: novoSujeito })
          .where(eq(s.idempotencia.sujeito, sujeitoAtual));
      },
    },

    eliminacoes: {
      async agendar(e) {
        await tx
          .insert(s.eliminacaoExterna)
          .values(e)
          .onConflictDoNothing({
            target: [s.eliminacaoExterna.destino, s.eliminacaoExterna.referencia],
            where: sql`${s.eliminacaoExterna.estado} in ('PENDENTE', 'EXECUTANDO')`,
          });
      },
      async reivindicar(agora, prazoAte): Promise<EliminacaoPendente | null> {
        const proxima = tx
          .select({ id: s.eliminacaoExterna.id })
          .from(s.eliminacaoExterna)
          .where(
            and(
              inArray(s.eliminacaoExterna.estado, ['PENDENTE', 'EXECUTANDO']),
              sql`${s.eliminacaoExterna.disponivelEm} <= ${agora}`,
            ),
          )
          .orderBy(asc(s.eliminacaoExterna.disponivelEm))
          .limit(1)
          .for('update', { skipLocked: true });
        const [linha] = await tx
          .update(s.eliminacaoExterna)
          .set({
            estado: 'EXECUTANDO',
            disponivelEm: prazoAte,
            tentativas: sql`${s.eliminacaoExterna.tentativas} + 1`,
          })
          .where(inArray(s.eliminacaoExterna.id, proxima))
          .returning();
        if (!linha?.referencia) return null;
        return {
          id: linha.id,
          clienteId: linha.clienteId,
          destino: linha.destino as DestinoDeEliminacao,
          referencia: linha.referencia,
          tentativas: linha.tentativas,
        };
      },
      async concluir(id, agora) {
        await tx
          .update(s.eliminacaoExterna)
          .set({ estado: 'CONCLUIDA', referencia: null, erro: null, concluidoEm: agora })
          .where(eq(s.eliminacaoExterna.id, id));
      },
      async reagendar(id, erro, proximaTentativa) {
        await tx
          .update(s.eliminacaoExterna)
          .set(
            proximaTentativa
              ? { estado: 'PENDENTE', erro, disponivelEm: proximaTentativa }
              : { estado: 'ERRO', erro },
          )
          .where(eq(s.eliminacaoExterna.id, id));
      },
    },

    titular: {
      async dadosDoCliente(clienteId) {
        const assinaturas = await tx
          .select({
            id: s.assinatura.id,
            plano: s.plano.codigo,
            estado: s.assinatura.estado,
            comTrial: s.assinatura.comTrial,
            trialAte: s.assinatura.trialAte,
            inicioDoPeriodo: s.assinatura.inicioDoPeriodo,
            fimDoPeriodo: s.assinatura.fimDoPeriodo,
            criadoEm: s.assinatura.criadoEm,
          })
          .from(s.assinatura)
          .innerJoin(s.preco, eq(s.preco.id, s.assinatura.precoId))
          .innerJoin(s.plano, eq(s.plano.id, s.preco.planoId))
          .where(eq(s.assinatura.clienteId, clienteId))
          .orderBy(asc(s.assinatura.criadoEm));
        const faturas = await tx
          .select({
            id: s.fatura.id,
            assinaturaId: s.fatura.assinaturaId,
            motivo: s.fatura.motivo,
            valorCentavos: s.fatura.valorCentavos,
            valorPagoCentavos: s.fatura.valorPagoCentavos,
            estado: s.fatura.estado,
            inicioDoPeriodo: s.fatura.inicioDoPeriodo,
            fimDoPeriodo: s.fatura.fimDoPeriodo,
            criadoEm: s.fatura.criadoEm,
          })
          .from(s.fatura)
          .innerJoin(s.assinatura, eq(s.assinatura.id, s.fatura.assinaturaId))
          .where(eq(s.assinatura.clienteId, clienteId))
          .orderBy(asc(s.fatura.criadoEm));
        const pagamentos = await tx
          .select({
            id: s.pagamento.id,
            faturaId: s.pagamento.faturaId,
            valorCentavos: s.pagamento.valorCentavos,
            reembolsadoCentavos: s.pagamento.reembolsadoCentavos,
            pagoEm: s.pagamento.pagoEm,
          })
          .from(s.pagamento)
          .innerJoin(s.fatura, eq(s.fatura.id, s.pagamento.faturaId))
          .innerJoin(s.assinatura, eq(s.assinatura.id, s.fatura.assinaturaId))
          .where(eq(s.assinatura.clienteId, clienteId))
          .orderBy(asc(s.pagamento.pagoEm));
        // Quem pediu o reembolso (sub de alguém da equipe) é dado de terceiro: não sai.
        const reembolsos = await tx
          .select({
            id: s.reembolso.id,
            pagamentoId: s.reembolso.pagamentoId,
            valorCentavos: s.reembolso.valorCentavos,
            motivo: s.reembolso.motivo,
            estado: s.reembolso.estado,
            criadoEm: s.reembolso.criadoEm,
          })
          .from(s.reembolso)
          .innerJoin(s.pagamento, eq(s.pagamento.id, s.reembolso.pagamentoId))
          .innerJoin(s.fatura, eq(s.fatura.id, s.pagamento.faturaId))
          .innerJoin(s.assinatura, eq(s.assinatura.id, s.fatura.assinaturaId))
          .where(eq(s.assinatura.clienteId, clienteId))
          .orderBy(asc(s.reembolso.criadoEm));
        const emails = await tx
          .select({
            assunto: s.emailSaida.assunto,
            texto: s.emailSaida.texto,
            estado: s.emailSaida.estado,
            criadoEm: s.emailSaida.criadoEm,
            enviadoEm: s.emailSaida.enviadoEm,
          })
          .from(s.emailSaida)
          .where(eq(s.emailSaida.clienteId, clienteId))
          .orderBy(asc(s.emailSaida.criadoEm));
        return { assinaturas, faturas, pagamentos, reembolsos, emails };
      },
    },

    emails: {
      async enfileirar(m) {
        await tx.insert(s.emailSaida).values(m);
      },
      async anonimizarDoCliente(clienteId, destinatario, texto) {
        const linhas = await tx
          .update(s.emailSaida)
          .set({
            para: destinatario,
            texto,
            // Aviso ainda não enviado não sai mais: o destinatário pediu a exclusão.
            estado: sql`case when ${s.emailSaida.estado} in ('PENDENTE', 'ENVIANDO') then 'ERRO' else ${s.emailSaida.estado} end`,
            erro: sql`case when ${s.emailSaida.estado} in ('PENDENTE', 'ENVIANDO') then 'Conta excluída antes do envio' else ${s.emailSaida.erro} end`,
          })
          .where(eq(s.emailSaida.clienteId, clienteId))
          .returning({ id: s.emailSaida.id });
        return linhas.length;
      },
      async reivindicar(agora, prazoAte): Promise<EmailPendente | null> {
        const proximo = tx
          .select({ id: s.emailSaida.id })
          .from(s.emailSaida)
          .where(
            and(
              inArray(s.emailSaida.estado, ['PENDENTE', 'ENVIANDO']),
              sql`${s.emailSaida.disponivelEm} <= ${agora}`,
            ),
          )
          .orderBy(asc(s.emailSaida.disponivelEm))
          .limit(1)
          .for('update', { skipLocked: true });
        const [linha] = await tx
          .update(s.emailSaida)
          .set({
            estado: 'ENVIANDO',
            disponivelEm: prazoAte,
            tentativas: sql`${s.emailSaida.tentativas} + 1`,
          })
          .where(inArray(s.emailSaida.id, proximo))
          .returning();
        return linha
          ? {
              id: linha.id,
              para: linha.para,
              assunto: linha.assunto,
              texto: linha.texto,
              tentativas: linha.tentativas,
            }
          : null;
      },
      async marcarEnviado(id, agora) {
        await tx
          .update(s.emailSaida)
          .set({ estado: 'ENVIADO', enviadoEm: agora })
          .where(eq(s.emailSaida.id, id));
      },
      async reagendar(id, erro, proximaTentativa) {
        await tx
          .update(s.emailSaida)
          .set(
            proximaTentativa
              ? { estado: 'PENDENTE', erro, disponivelEm: proximaTentativa }
              : { estado: 'ERRO', erro },
          )
          .where(eq(s.emailSaida.id, id));
      },
    },

    auditoria: {
      async registrar(r: RegistroDeAuditoria) {
        await tx.insert(s.auditoria).values(r);
      },
      async listar(filtro, cursor, limite) {
        const depoisDe = lerCursor(cursor);
        const linhas = await tx
          .select()
          .from(s.auditoria)
          .where(
            and(
              filtro.entidade ? eq(s.auditoria.entidade, filtro.entidade) : undefined,
              filtro.entidadeId ? eq(s.auditoria.entidadeId, filtro.entidadeId) : undefined,
              depoisDe ? lt(s.auditoria.id, depoisDe) : undefined,
            ),
          )
          .orderBy(desc(s.auditoria.id))
          .limit(limite + 1);
        return pagina(
          linhas.map((l) => ({ ...l, detalhes: l.detalhes as Record<string, unknown> })),
          limite,
        );
      },
    },

    divergencias: {
      async registrar(d, agora) {
        const linhas = await tx
          .insert(s.divergencia)
          .values({ ...d, detectadaEm: agora })
          .onConflictDoNothing()
          .returning({ id: s.divergencia.id });
        return linhas.length > 0;
      },
      async abertas(cursor, limite): Promise<Pagina<Divergencia>> {
        const depoisDe = lerCursor(cursor);
        const linhas = await tx
          .select()
          .from(s.divergencia)
          .where(
            and(
              sql`${s.divergencia.resolvidaEm} is null`,
              depoisDe ? lt(s.divergencia.id, depoisDe) : undefined,
            ),
          )
          .orderBy(desc(s.divergencia.id))
          .limit(limite + 1);
        return pagina(linhas, limite);
      },
    },
  };
}
