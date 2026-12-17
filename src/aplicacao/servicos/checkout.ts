import { DIAS_DE_TRIAL, impressaoDoEmail } from '../../dominio/trial.js';
import { conflito, invalido, naoEncontrado } from '../erros.js';
import type { Principal } from '../modelos.js';
import type { GatewayDePagamento, Relogio, UnidadeDeTrabalho } from '../portas.js';
import { garantirCliente } from './clientes.js';
import { noGateway } from './gateway.js';

export interface ResultadoDoCheckout {
  assinaturaId: string;
  checkoutUrl: string;
  comTrial: boolean;
  expiraEm: Date;
}

export class ServicoDeCheckout {
  constructor(
    private readonly uow: UnidadeDeTrabalho,
    private readonly gateway: GatewayDePagamento,
    private readonly relogio: Relogio,
    private readonly chaveDoHashDeEmail: string,
  ) {}

  /**
   * Abre (ou reaproveita) o checkout hospedado do gateway. O cartão nunca passa por aqui.
   *
   * Concorrência (duplo clique, duas abas): a linha do cliente é travada, então só uma
   * requisição por vez decide; o índice único parcial garante uma assinatura não encerrada por
   * cliente (RN-11) mesmo se alguém esquecer a trava; e a chamada ao gateway usa a chave
   * "checkout:<assinatura>", então repetições recebem a mesma sessão.
   */
  async iniciar(principal: Principal, precoId: string): Promise<ResultadoDoCheckout> {
    const agora = this.relogio.agora();
    const preparo = await this.uow.executar(async (r) => {
      const preco = await r.planos.precoPorId(precoId);
      if (!preco || !preco.ativo) throw naoEncontrado('Preço');
      if (!preco.gatewayPrecoId)
        throw invalido('PRECO_SEM_GATEWAY', 'Preço ainda não sincronizado com o gateway.');

      const cliente = await garantirCliente(r, principal);
      await r.clientes.travar(cliente.id);

      let assinatura = await r.assinaturas.vigenteDoCliente(cliente.id, true);
      if (assinatura && assinatura.estado !== 'INCOMPLETA') {
        throw conflito(
          'ASSINATURA_EXISTENTE',
          'Já existe uma assinatura; para mudar de plano use a troca de plano.',
        );
      }
      if (assinatura) {
        const mesmaOferta = assinatura.precoId === preco.id;
        const sessaoValida =
          assinatura.checkoutUrl !== null &&
          assinatura.checkoutExpiraEm !== null &&
          assinatura.checkoutExpiraEm.getTime() > agora.getTime();
        if (mesmaOferta && sessaoValida) {
          return { pronto: true as const, assinatura };
        }
        if (!mesmaOferta || assinatura.checkoutUrl !== null) {
          // Checkout abandonado (outro plano ou sessão vencida): encerra e começa outro.
          await r.assinaturas.atualizar({ ...assinatura, estado: 'CANCELADA' }, agora);
          await r.trials.liberar(assinatura.id);
          assinatura = null;
        }
      }
      if (!assinatura) {
        assinatura = await r.assinaturas.criar({ clienteId: cliente.id, precoId: preco.id, comTrial: false });
        const comTrial = await r.trials.reservar(
          impressaoDoEmail(cliente.email, this.chaveDoHashDeEmail),
          assinatura.id,
        );
        if (comTrial) {
          assinatura = await r.assinaturas.atualizar({ ...assinatura, comTrial: true }, agora);
        }
        await r.auditoria.registrar({
          ator: principal.sujeito,
          acao: 'CHECKOUT_INICIADO',
          entidade: 'assinatura',
          entidadeId: assinatura.id,
          detalhes: { precoId: preco.id, comTrial },
        });
      }
      return { pronto: false as const, assinatura, cliente, gatewayPrecoId: preco.gatewayPrecoId };
    });

    if (preparo.pronto) {
      return this.resultado(preparo.assinatura);
    }

    const { assinatura, cliente, gatewayPrecoId } = preparo;
    let gatewayClienteId = cliente.gatewayClienteId;
    if (!gatewayClienteId) {
      const criado = await noGateway(() =>
        this.gateway.criarCliente(
          { clienteId: cliente.id, email: cliente.email, nome: cliente.nome },
          `cliente:${cliente.id}`,
        ),
      );
      await this.uow.executar((r) => r.clientes.definirGatewayId(cliente.id, criado));
      gatewayClienteId = criado;
    }

    const sessao = await noGateway(() =>
      this.gateway.criarCheckout(
        {
          assinaturaId: assinatura.id,
          gatewayClienteId,
          gatewayPrecoId,
          diasDeTrial: assinatura.comTrial ? DIAS_DE_TRIAL : null,
        },
        `checkout:${assinatura.id}`,
      ),
    );

    const atualizada = await this.uow.executar(async (r) => {
      const atual = await r.assinaturas.travar(assinatura.id);
      if (!atual) throw naoEncontrado('Assinatura');
      if (atual.checkoutSessaoId === sessao.id) return atual;
      return r.assinaturas.atualizar(
        { ...atual, checkoutSessaoId: sessao.id, checkoutUrl: sessao.url, checkoutExpiraEm: sessao.expiraEm },
        this.relogio.agora(),
      );
    });
    return this.resultado(atualizada);
  }

  private resultado(a: {
    id: string;
    checkoutUrl: string | null;
    comTrial: boolean;
    checkoutExpiraEm: Date | null;
  }): ResultadoDoCheckout {
    if (!a.checkoutUrl || !a.checkoutExpiraEm) throw naoEncontrado('Sessão de checkout');
    return {
      assinaturaId: a.id,
      checkoutUrl: a.checkoutUrl,
      comTrial: a.comTrial,
      expiraEm: a.checkoutExpiraEm,
    };
  }
}
