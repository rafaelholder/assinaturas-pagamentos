import { centavos } from '../../dominio/dinheiro.js';
import { ErroDeAplicacao, conflito, invalido, naoEncontrado } from '../erros.js';
import { mensagens } from '../mensagens.js';
import type { Principal, Reembolso } from '../modelos.js';
import type { GatewayDePagamento, Relogio, UnidadeDeTrabalho } from '../portas.js';

export class ServicoDeReembolsos {
  constructor(
    private readonly uow: UnidadeDeTrabalho,
    private readonly gateway: GatewayDePagamento,
    private readonly relogio: Relogio,
  ) {}

  /**
   * RN-09: só ADMIN (garantido na rota), com motivo, e nunca acima do que sobra do pagamento.
   *
   * Concorrência: a reserva do valor é um UPDATE condicional (reembolsado + valor <= pago)
   * com a linha travada, então dez pedidos paralelos nunca somam mais que o pago. A chamada ao
   * gateway acontece depois do commit, com a chave "reembolso:<id>".
   */
  async reembolsar(
    principal: Principal,
    pagamentoId: string,
    valor: number,
    motivo: string,
  ): Promise<Reembolso> {
    const valorCentavos = centavos(valor);
    if (valorCentavos === 0)
      throw invalido('VALOR_INVALIDO', 'O valor do reembolso deve ser maior que zero.');

    const { reembolso, gatewayPagamentoId, clienteId } = await this.uow.executar(async (r) => {
      const pagamento = await r.pagamentos.travar(pagamentoId);
      if (!pagamento) throw naoEncontrado('Pagamento');
      const reservado = await r.pagamentos.reservarReembolso(pagamento.id, valorCentavos);
      if (!reservado) {
        throw conflito(
          'REEMBOLSO_EXCEDE_PAGO',
          'O valor passa do que ainda pode ser reembolsado neste pagamento.',
        );
      }
      const criado = await r.reembolsos.criar({
        pagamentoId: pagamento.id,
        valorCentavos,
        motivo,
        solicitadoPor: principal.sujeito,
      });
      await r.auditoria.registrar({
        ator: principal.sujeito,
        acao: 'REEMBOLSO_SOLICITADO',
        entidade: 'pagamento',
        entidadeId: pagamento.id,
        detalhes: { reembolsoId: criado.id, valorCentavos, motivo },
      });
      return {
        reembolso: criado,
        gatewayPagamentoId: pagamento.gatewayPagamentoId,
        clienteId: pagamento.clienteId,
      };
    });

    let resultado: { id: string; estado: 'CONCLUIDO' | 'PENDENTE' | 'FALHOU' };
    try {
      resultado = await this.gateway.reembolsar(
        { gatewayPagamentoId, valorCentavos, reembolsoId: reembolso.id },
        `reembolso:${reembolso.id}`,
      );
    } catch (erro) {
      if (erro instanceof ErroDeAplicacao) {
        // Recusa definitiva do gateway: devolve a reserva.
        resultado = { id: '', estado: 'FALHOU' };
      } else {
        // Resultado desconhecido (timeout): fica PENDENTE e reservado; o job repete com a mesma
        // chave, sem risco de reembolsar duas vezes.
        resultado = { id: '', estado: 'PENDENTE' };
      }
    }
    return this.finalizar(reembolso, resultado, clienteId, principal.sujeito);
  }

  /** Job: repete os pendentes com a mesma chave de idempotência. */
  async reprocessarPendentes(quantidade = 20): Promise<number> {
    const limite = new Date(this.relogio.agora().getTime() - 60_000);
    const pendentes = await this.uow.executar((r) => r.reembolsos.pendentes(limite, quantidade));
    for (const p of pendentes) {
      try {
        const resultado = await this.gateway.reembolsar(
          { gatewayPagamentoId: p.gatewayPagamentoId, valorCentavos: p.valorCentavos, reembolsoId: p.id },
          `reembolso:${p.id}`,
        );
        await this.finalizar(p, resultado, p.clienteId, 'sistema');
      } catch (erro) {
        if (erro instanceof ErroDeAplicacao)
          await this.finalizar(p, { id: '', estado: 'FALHOU' }, p.clienteId, 'sistema');
      }
    }
    return pendentes.length;
  }

  private finalizar(
    reembolso: Reembolso,
    resultado: { id: string; estado: 'CONCLUIDO' | 'PENDENTE' | 'FALHOU' },
    clienteId: string,
    ator: string,
  ): Promise<Reembolso> {
    return this.uow.executar(async (r) => {
      if (resultado.estado === 'PENDENTE') return reembolso;
      const final = await r.reembolsos.finalizar(reembolso.id, resultado.estado, resultado.id || null);
      if (!final) return reembolso; // outro processo já finalizou
      if (resultado.estado === 'FALHOU') {
        await r.pagamentos.liberarReembolso(reembolso.pagamentoId, reembolso.valorCentavos);
      }
      if (resultado.estado === 'CONCLUIDO') {
        const cliente = await r.clientes.porId(clienteId);
        if (cliente && !cliente.anonimizadoEm) {
          await r.emails.enfileirar({
            clienteId: cliente.id,
            para: cliente.email,
            ...mensagens.reembolsoConcluido(cliente.nome, reembolso.valorCentavos),
          });
        }
      }
      await r.auditoria.registrar({
        ator,
        acao: `REEMBOLSO_${resultado.estado}`,
        entidade: 'pagamento',
        entidadeId: reembolso.pagamentoId,
        detalhes: { reembolsoId: reembolso.id },
      });
      return final;
    });
  }
}
