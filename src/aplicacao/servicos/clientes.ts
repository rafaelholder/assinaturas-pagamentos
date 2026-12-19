import { destinatarioAnonimo, sujeitoAnonimo, TEXTO_REMOVIDO } from '../../dominio/retencao.js';
import { conflito, invalido } from '../erros.js';
import type { Cliente, Principal } from '../modelos.js';
import type { DadosDoTitular, Relogio, Repositorios, UnidadeDeTrabalho } from '../portas.js';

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
   * O que está nos terceiros (cliente no Stripe, usuário no Keycloak) é agendado na mesma
   * transação e eliminado pelo worker, fora dela (ServicoDeEliminacaoExterna).
   */
  async anonimizar(principal: Principal): Promise<void> {
    await this.uow.executar(async (r) => {
      const cliente = await r.clientes.porSujeito(principal.sujeito);
      if (!cliente) {
        // Nunca assinou: aqui não há nada, mas a conta no provedor de identidade existe.
        await r.eliminacoes.agendar({
          clienteId: null,
          destino: 'IDENTIDADE',
          referencia: principal.sujeito,
        });
        return;
      }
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
      await r.idempotencia.trocarSujeito(principal.sujeito, sujeitoAnonimo(cliente.id));
      if (cliente.gatewayClienteId) {
        await r.eliminacoes.agendar({
          clienteId: cliente.id,
          destino: 'GATEWAY',
          referencia: cliente.gatewayClienteId,
        });
      }
      await r.eliminacoes.agendar({
        clienteId: cliente.id,
        destino: 'IDENTIDADE',
        referencia: principal.sujeito,
      });
      await r.auditoria.registrar({
        ator: principal.sujeito,
        acao: 'CLIENTE_ANONIMIZADO',
        entidade: 'cliente',
        entidadeId: cliente.id,
        detalhes: {},
      });
    });
  }

  /**
   * LGPD art. 18, II e V: tudo o que este sistema guarda sobre o titular. O volume é limitado
   * (uma assinatura vigente por vez, uma fatura por mês, e-mails apagados em 30 a 90 dias), por
   * isso a exportação é inteira, sem paginação. A exportação fica na auditoria.
   */
  async exportar(principal: Principal): Promise<DadosDoTitular & { geradoEm: Date }> {
    const geradoEm = this.relogio.agora();
    return this.uow.executar(async (r) => {
      const cliente = await r.clientes.porSujeito(principal.sujeito);
      if (!cliente) {
        return {
          geradoEm,
          conta: null,
          assinaturas: [],
          faturas: [],
          pagamentos: [],
          reembolsos: [],
          emails: [],
        };
      }
      const dados = await r.titular.dadosDoCliente(cliente.id);
      await r.auditoria.registrar({
        ator: principal.sujeito,
        acao: 'DADOS_EXPORTADOS',
        entidade: 'cliente',
        entidadeId: cliente.id,
        detalhes: {},
      });
      return {
        geradoEm,
        conta: { nome: cliente.nome, email: cliente.email, criadoEm: cliente.criadoEm },
        ...dados,
      };
    });
  }
}
