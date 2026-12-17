import { mensagens } from '../mensagens.js';
import type { Assinatura } from '../modelos.js';
import type {
  AssinaturaNoGateway,
  EventoRegistrado,
  FaturaNoGateway,
  GatewayDePagamento,
  Relogio,
  Repositorios,
  UnidadeDeTrabalho,
  VerificadorDeWebhook,
} from '../portas.js';
import { aplicarEstadoDoGateway, registrarFalhaDeCobranca } from './sincronizador.js';

/** Quanto tempo um worker segura um evento antes de outro poder pegá-lo (queda no meio). */
const PRAZO_DE_PROCESSAMENTO_MS = 60_000;
export const MAXIMO_DE_TENTATIVAS_DO_EVENTO = 8;
const ATOR = 'gateway';

export class ServicoDeWebhooks {
  constructor(
    private readonly uow: UnidadeDeTrabalho,
    private readonly gateway: GatewayDePagamento,
    private readonly verificador: VerificadorDeWebhook,
    private readonly relogio: Relogio,
  ) {}

  /**
   * Recebe, verifica a assinatura e só grava na caixa de entrada. Responder rápido evita que o
   * gateway reenvie por timeout; o processamento é do worker (RN-07: uma vez por event.id).
   */
  async receber(corpoCru: Buffer, cabecalho: string | undefined): Promise<{ duplicado: boolean }> {
    const agora = this.relogio.agora();
    const evento = this.verificador.verificar(corpoCru, cabecalho, agora);
    const novo = await this.uow.executar((r) => r.webhooks.registrar(evento, agora));
    return { duplicado: !novo };
  }

  /** Processa um evento. Devolve false quando a fila está vazia. */
  async processarProximo(): Promise<boolean> {
    const agora = this.relogio.agora();
    const evento = await this.uow.executar((r) =>
      r.webhooks.reivindicar(agora, new Date(agora.getTime() + PRAZO_DE_PROCESSAMENTO_MS)),
    );
    if (!evento) return false;
    try {
      const observacao = await this.processar(evento);
      await this.uow.executar((r) =>
        r.webhooks.concluir(
          evento.id,
          observacao.aplicado ? 'PROCESSADO' : 'IGNORADO',
          observacao.texto,
          this.relogio.agora(),
        ),
      );
    } catch (erro) {
      const tentativas = evento.tentativas; // já contada ao reivindicar
      const desistir = tentativas >= MAXIMO_DE_TENTATIVAS_DO_EVENTO;
      // Espera exponencial: 2 s, 4 s, 8 s... até 1 h.
      const espera = Math.min(2 ** tentativas * 1000, 3_600_000);
      const mensagem =
        erro instanceof Error ? `${erro.name}: ${erro.message}`.slice(0, 500) : 'erro desconhecido';
      await this.uow.executar((r) =>
        r.webhooks.reagendar(
          evento.id,
          mensagem,
          desistir ? null : new Date(this.relogio.agora().getTime() + espera),
        ),
      );
    }
    return true;
  }

  private async processar(evento: EventoRegistrado): Promise<{ aplicado: boolean; texto: string | null }> {
    switch (evento.tipo) {
      case 'OUTRO':
        return { aplicado: false, texto: `tipo não tratado: ${evento.tipoOriginal}` };
      case 'CHECKOUT_EXPIRADO':
        return this.checkoutExpirado(evento);
      case 'CHECKOUT_CONCLUIDO':
      case 'ASSINATURA_ALTERADA': {
        if (!evento.assinaturaGatewayId) return { aplicado: false, texto: 'evento sem assinatura' };
        // Releitura fora da transação: aplica o estado atual, não o que veio no evento.
        const noGateway = await this.gateway.obterAssinatura(evento.assinaturaGatewayId);
        return this.aplicar(evento, noGateway, null);
      }
      case 'FATURA_PAGA':
      case 'FATURA_FALHOU': {
        if (!evento.faturaGatewayId) return { aplicado: false, texto: 'evento sem fatura' };
        const fatura = await this.gateway.obterFatura(evento.faturaGatewayId);
        if (!fatura.assinaturaGatewayId) return { aplicado: false, texto: 'fatura avulsa' };
        const noGateway = await this.gateway.obterAssinatura(fatura.assinaturaGatewayId);
        return this.aplicar(evento, noGateway, fatura);
      }
    }
  }

  private async aplicar(
    evento: EventoRegistrado,
    noGateway: AssinaturaNoGateway,
    fatura: FaturaNoGateway | null,
  ): Promise<{ aplicado: boolean; texto: string | null }> {
    return this.uow.executar(async (r) => {
      const local = await this.localizar(
        r,
        evento.assinaturaLocalId ?? noGateway.assinaturaLocalId,
        noGateway.id,
      );
      if (!local) return { aplicado: false, texto: 'assinatura desconhecida' };
      const contexto = { ator: ATOR, agora: this.relogio.agora(), momentoDoEvento: evento.criadoEm };

      let atual: Assinatura = local;
      if (fatura) atual = await this.registrarFatura(r, atual, fatura, evento.tipo === 'FATURA_FALHOU');

      // RN-07: evento mais antigo que o último aplicado não muda estado (os fatos da fatura,
      // que são idempotentes, já foram gravados acima).
      if (local.ultimoEventoEm && evento.criadoEm.getTime() < local.ultimoEventoEm.getTime()) {
        return { aplicado: false, texto: 'evento mais antigo que o último aplicado' };
      }
      atual = await aplicarEstadoDoGateway(r, atual, noGateway, contexto);
      if (fatura && evento.tipo === 'FATURA_FALHOU') {
        await registrarFalhaDeCobranca(r, atual, fatura.tentativas, contexto);
      }
      return { aplicado: true, texto: null };
    });
  }

  private async registrarFatura(
    r: Repositorios,
    assinatura: Assinatura,
    fatura: FaturaNoGateway,
    falhou: boolean,
  ): Promise<Assinatura> {
    const salva = await r.faturas.registrar({
      assinaturaId: assinatura.id,
      gatewayFaturaId: fatura.id,
      motivo: fatura.motivo,
      valorCentavos: fatura.valorCentavos,
      valorPagoCentavos: fatura.valorPagoCentavos,
      estado: fatura.estado,
      tentativas: fatura.tentativas,
      inicioDoPeriodo: fatura.inicioDoPeriodo,
      fimDoPeriodo: fatura.fimDoPeriodo,
    });
    const cliente = await r.clientes.porId(assinatura.clienteId);
    const preco = await r.planos.precoPorId(assinatura.precoId);
    for (const pagamento of fatura.pagamentos) {
      if (pagamento.valorCentavos <= 0) continue;
      const { novo } = await r.pagamentos.registrar({ faturaId: salva.id, ...pagamento });
      if (novo && cliente && !cliente.anonimizadoEm) {
        await r.emails.enfileirar({
          clienteId: cliente.id,
          para: cliente.email,
          ...mensagens.pagamentoConfirmado(cliente.nome, pagamento.valorCentavos, preco?.plano.nome ?? ''),
        });
      }
    }
    if (falhou && cliente && !cliente.anonimizadoEm) {
      await r.emails.enfileirar({
        clienteId: cliente.id,
        para: cliente.email,
        ...mensagens.pagamentoFalhou(
          cliente.nome,
          fatura.tentativas,
          assinatura.inadimplenteDesde ?? this.relogio.agora(),
        ),
      });
    }
    return assinatura;
  }

  private async checkoutExpirado(
    evento: EventoRegistrado,
  ): Promise<{ aplicado: boolean; texto: string | null }> {
    return this.uow.executar(async (r) => {
      const local = evento.assinaturaLocalId ? await r.assinaturas.travar(evento.assinaturaLocalId) : null;
      if (!local || local.estado !== 'INCOMPLETA') return { aplicado: false, texto: 'nada a expirar' };
      await r.assinaturas.atualizar({ ...local, estado: 'CANCELADA' }, this.relogio.agora());
      await r.trials.liberar(local.id);
      await r.auditoria.registrar({
        ator: ATOR,
        acao: 'CHECKOUT_EXPIRADO',
        entidade: 'assinatura',
        entidadeId: local.id,
        detalhes: {},
      });
      return { aplicado: true, texto: null };
    });
  }

  private async localizar(
    r: Repositorios,
    localId: string | null,
    gatewayId: string,
  ): Promise<Assinatura | null> {
    if (localId) {
      const porLocal = await r.assinaturas.travar(localId);
      if (porLocal) return porLocal;
    }
    return r.assinaturas.porGatewayId(gatewayId, true);
  }
}
