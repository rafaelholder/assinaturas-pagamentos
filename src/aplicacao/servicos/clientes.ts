import { destinatarioAnonimo, TEXTO_REMOVIDO } from '../../dominio/retencao.js';
import { conflito, invalido } from '../erros.js';
import type { Cliente, Principal } from '../modelos.js';
import type { Relogio, Repositorios, UnidadeDeTrabalho } from '../portas.js';

/** O cliente nasce do token: o sujeito OIDC é a identidade; nome e e-mail vêm das claims. */
export async function garantirCliente(repositorios: Repositorios, principal: Principal): Promise<Cliente> {
  if (!principal.email) {
    throw invalido(
      'EMAIL_AUSENTE',
      'O token não traz e-mail; o cadastro no provedor de identidade precisa de um.',
    );
  }
  return repositorios.clientes.garantir({
    sujeito: principal.sujeito,
    nome: principal.nome ?? principal.email,
    email: principal.email,
  });
}

export class ServicoDeClientes {
  constructor(
    private readonly uow: UnidadeDeTrabalho,
    private readonly relogio: Relogio,
  ) {}

  /**
   * LGPD (direito de eliminação): nome e e-mail somem; faturas, pagamentos e auditoria ficam
   * (obrigação fiscal), ligados a um cliente anônimo. Exige assinatura encerrada antes.
   */
  async anonimizar(principal: Principal): Promise<void> {
    await this.uow.executar(async (r) => {
      const cliente = await r.clientes.porSujeito(principal.sujeito);
      if (!cliente) return;
      await r.clientes.travar(cliente.id);
      const vigente = await r.assinaturas.vigenteDoCliente(cliente.id, true);
      if (vigente && vigente.estado !== 'INCOMPLETA') {
        throw conflito(
          'ASSINATURA_VIGENTE',
          'Cancele a assinatura e espere o encerramento antes de excluir a conta.',
        );
      }
      if (vigente) {
        await r.assinaturas.atualizar({ ...vigente, estado: 'CANCELADA' }, this.relogio.agora());
        await r.trials.liberar(vigente.id);
      }
      await r.clientes.anonimizar(cliente.id, this.relogio.agora());
      // Os avisos guardados também levam e-mail e nome: saem na mesma transação.
      await r.emails.anonimizarDoCliente(cliente.id, destinatarioAnonimo(cliente.id), TEXTO_REMOVIDO);
      await r.auditoria.registrar({
        ator: principal.sujeito,
        acao: 'CLIENTE_ANONIMIZADO',
        entidade: 'cliente',
        entidadeId: cliente.id,
        detalhes: {},
      });
    });
  }
}
