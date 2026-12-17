import { naoEncontrado } from '../erros.js';
import type { Fatura, Pagamento, Pagina, Principal } from '../modelos.js';
import type { UnidadeDeTrabalho } from '../portas.js';

export class ServicoDeFaturas {
  constructor(private readonly uow: UnidadeDeTrabalho) {}

  minhas(principal: Principal, cursor: string | null, limite: number): Promise<Pagina<Fatura>> {
    return this.uow.executar(async (r) => {
      const cliente = await r.clientes.porSujeito(principal.sujeito);
      return cliente ? r.faturas.doCliente(cliente.id, cursor, limite) : { itens: [], proximoCursor: null };
    });
  }

  /** BOLA: fatura de outro cliente responde 404. Vem com os pagamentos (o ADMIN reembolsa por eles). */
  async porId(principal: Principal, id: string): Promise<Fatura & { pagamentos: Pagamento[] }> {
    const resultado = await this.uow.executar(async (r) => {
      const f = await r.faturas.porId(id);
      if (!f) return null;
      const equipe = principal.papeis.includes('SUPORTE') || principal.papeis.includes('ADMIN');
      if (!equipe) {
        const cliente = await r.clientes.porSujeito(principal.sujeito);
        if (!cliente || cliente.id !== f.clienteId) return null;
      }
      return { fatura: f, pagamentos: await r.pagamentos.daFatura(f.id) };
    });
    if (!resultado) throw naoEncontrado('Fatura');
    const { clienteId: _omitido, ...publica } = resultado.fatura;
    return { ...publica, pagamentos: resultado.pagamentos };
  }

  /** Suporte e administração: faturas de uma assinatura qualquer (404 se ela não existe). */
  async daAssinatura(assinaturaId: string, cursor: string | null, limite: number): Promise<Pagina<Fatura>> {
    return this.uow.executar(async (r) => {
      if (!(await r.assinaturas.porId(assinaturaId))) throw naoEncontrado('Assinatura');
      return r.faturas.daAssinatura(assinaturaId, cursor, limite);
    });
  }
}
