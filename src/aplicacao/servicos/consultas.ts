import type { Pagina } from '../modelos.js';
import type { Divergencia, RegistroDeAuditoria, UnidadeDeTrabalho } from '../portas.js';

/** Leituras administrativas (SUPORTE e ADMIN). */
export class ServicoDeConsultas {
  constructor(private readonly uow: UnidadeDeTrabalho) {}

  divergencias(cursor: string | null, limite: number): Promise<Pagina<Divergencia>> {
    return this.uow.executar((r) => r.divergencias.abertas(cursor, limite));
  }

  auditoria(
    filtro: { entidade?: string; entidadeId?: string },
    cursor: string | null,
    limite: number,
  ): Promise<Pagina<RegistroDeAuditoria & { id: string; ocorridoEm: Date }>> {
    return this.uow.executar((r) => r.auditoria.listar(filtro, cursor, limite));
  }

  reembolsosDoPagamento(pagamentoId: string) {
    return this.uow.executar((r) => r.reembolsos.doPagamento(pagamentoId));
  }
}
