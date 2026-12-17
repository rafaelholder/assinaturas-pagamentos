import { temAcesso } from '../../dominio/carencia.js';
import type { EstadoAssinatura } from '../../dominio/estado-assinatura.js';
import { ehUpgrade, valorProporcional } from '../../dominio/proporcional.js';
import { conflito, invalido, naoEncontrado } from '../erros.js';
import type { Assinatura, Pagina, Principal } from '../modelos.js';
import type { FiltroDeAssinaturas, GatewayDePagamento, Relogio, UnidadeDeTrabalho } from '../portas.js';
import { noGateway } from './gateway.js';
import { aplicarEstadoDoGateway } from './sincronizador.js';

export interface VisaoDaAssinatura extends Assinatura {
  temAcesso: boolean;
}

export interface ResultadoDaTroca {
  tipo: 'UPGRADE' | 'DOWNGRADE';
  /** Estimativa local (RN-04); o valor cobrado de fato vem na fatura do gateway. */
  valorProporcionalEstimadoCentavos: number;
  vigoraEm: Date;
}

const ehSoLeitura = (p: Principal): boolean => p.papeis.includes('SUPORTE') || p.papeis.includes('ADMIN');

export class ServicoDeAssinaturas {
  constructor(
    private readonly uow: UnidadeDeTrabalho,
    private readonly gateway: GatewayDePagamento,
    private readonly relogio: Relogio,
  ) {}

  async minha(principal: Principal): Promise<VisaoDaAssinatura> {
    const assinatura = await this.uow.executar(async (r) => {
      const cliente = await r.clientes.porSujeito(principal.sujeito);
      return cliente ? r.assinaturas.vigenteDoCliente(cliente.id, false) : null;
    });
    if (!assinatura) throw naoEncontrado('Assinatura');
    return this.visao(assinatura);
  }

  /**
   * OWASP API1 (BOLA): o cliente só enxerga a própria. Assinatura de outro responde 404, igual
   * a uma inexistente, para não confirmar que o id existe.
   */
  async porId(principal: Principal, id: string): Promise<VisaoDaAssinatura> {
    const assinatura = await this.uow.executar(async (r) => {
      const a = await r.assinaturas.porId(id);
      if (!a || ehSoLeitura(principal)) return a;
      const cliente = await r.clientes.porSujeito(principal.sujeito);
      return cliente && cliente.id === a.clienteId ? a : null;
    });
    if (!assinatura) throw naoEncontrado('Assinatura');
    return this.visao(assinatura);
  }

  listar(filtro: FiltroDeAssinaturas, cursor: string | null, limite: number): Promise<Pagina<Assinatura>> {
    return this.uow.executar((r) => r.assinaturas.listar(filtro, cursor, limite));
  }

  /** RN-04: upgrade cobra a diferença agora; downgrade vale no próximo ciclo. */
  async trocarPlano(principal: Principal, novoPrecoId: string): Promise<ResultadoDaTroca> {
    const agora = this.relogio.agora();
    const preparo = await this.uow.executar(async (r) => {
      const assinatura = await this.daVez(principal, r, ['ATIVA', 'TRIAL']);
      const atual = await r.planos.precoPorId(assinatura.precoId);
      const novo = await r.planos.precoPorId(novoPrecoId);
      if (!atual) throw naoEncontrado('Preço atual');
      if (!novo || !novo.ativo || !novo.gatewayPrecoId) throw naoEncontrado('Preço');
      if (novo.id === atual.id) throw conflito('MESMO_PLANO', 'A assinatura já está nesse preço.');
      if (!assinatura.gatewayAssinaturaId || !assinatura.inicioDoPeriodo || !assinatura.fimDoPeriodo) {
        throw conflito('ASSINATURA_SEM_GATEWAY', 'Assinatura ainda não confirmada pelo gateway.');
      }
      const upgrade = ehUpgrade(
        { nivel: atual.plano.nivel, valorCentavos: atual.valorCentavos },
        { nivel: novo.plano.nivel, valorCentavos: novo.valorCentavos },
      );
      const estimado =
        upgrade && assinatura.estado === 'ATIVA'
          ? valorProporcional({
              valorAtual: atual.valorCentavos,
              valorNovo: novo.valorCentavos,
              inicioDoPeriodo: assinatura.inicioDoPeriodo,
              fimDoPeriodo: assinatura.fimDoPeriodo,
              agora,
            })
          : 0;
      const salva = upgrade
        ? assinatura
        : await r.assinaturas.atualizar({ ...assinatura, precoAgendadoId: novo.id }, agora);
      await r.auditoria.registrar({
        ator: principal.sujeito,
        acao: upgrade ? 'UPGRADE_SOLICITADO' : 'DOWNGRADE_AGENDADO',
        entidade: 'assinatura',
        entidadeId: assinatura.id,
        detalhes: { de: atual.id, para: novo.id, estimadoCentavos: estimado },
      });
      return { assinatura: salva, upgrade, estimado, gatewayPrecoId: novo.gatewayPrecoId };
    });

    const { assinatura, upgrade } = preparo;
    const gatewayAssinaturaId = assinatura.gatewayAssinaturaId as string;
    let noGatewayAgora;
    try {
      const atualNoGateway = await noGateway(() => this.gateway.obterAssinatura(gatewayAssinaturaId));
      noGatewayAgora = await noGateway(() =>
        this.gateway.trocarPreco(
          {
            gatewayAssinaturaId,
            itemId: atualNoGateway.itemId,
            gatewayPrecoId: preparo.gatewayPrecoId,
            cobrarProporcionalAgora: upgrade,
          },
          `troca:${assinatura.id}:${preparo.gatewayPrecoId}:${assinatura.versao}`,
        ),
      );
    } catch (erro) {
      if (!upgrade) {
        // Compensação: o agendamento local não vale se o gateway não aceitou.
        await this.uow.executar(async (r) => {
          const atual = await r.assinaturas.travar(assinatura.id);
          if (atual) await r.assinaturas.atualizar({ ...atual, precoAgendadoId: null }, this.relogio.agora());
        });
      }
      throw erro;
    }

    await this.uow.executar(async (r) => {
      const atual = await r.assinaturas.travar(assinatura.id);
      if (atual) {
        await aplicarEstadoDoGateway(r, atual, noGatewayAgora, {
          ator: principal.sujeito,
          agora: this.relogio.agora(),
          momentoDoEvento: null,
        });
      }
    });
    return {
      tipo: upgrade ? 'UPGRADE' : 'DOWNGRADE',
      valorProporcionalEstimadoCentavos: preparo.estimado,
      vigoraEm: upgrade ? agora : (assinatura.fimDoPeriodo as Date),
    };
  }

  /** RN-06: cancelar vale no fim do período pago; até lá dá para desfazer. */
  cancelar(principal: Principal): Promise<VisaoDaAssinatura> {
    return this.definirCancelamento(principal, true);
  }

  desfazerCancelamento(principal: Principal): Promise<VisaoDaAssinatura> {
    return this.definirCancelamento(principal, false);
  }

  private async definirCancelamento(principal: Principal, cancelar: boolean): Promise<VisaoDaAssinatura> {
    const permitidos: EstadoAssinatura[] = cancelar ? ['ATIVA', 'TRIAL'] : ['CANCELAMENTO_AGENDADO'];
    const assinatura = await this.uow.executar((r) => this.daVez(principal, r, permitidos));
    if (!assinatura.gatewayAssinaturaId) {
      throw conflito('ASSINATURA_SEM_GATEWAY', 'Assinatura ainda não confirmada pelo gateway.');
    }
    const gatewayId = assinatura.gatewayAssinaturaId;
    const noGatewayAgora = await noGateway(() =>
      this.gateway.definirCancelamentoNoFim(
        gatewayId,
        cancelar,
        `${cancelar ? 'cancelar' : 'desfazer'}:${assinatura.id}:${assinatura.versao}`,
      ),
    );
    const salva = await this.uow.executar(async (r) => {
      const atual = await r.assinaturas.travar(assinatura.id);
      if (!atual) throw naoEncontrado('Assinatura');
      return aplicarEstadoDoGateway(r, atual, noGatewayAgora, {
        ator: principal.sujeito,
        agora: this.relogio.agora(),
        momentoDoEvento: null,
      });
    });
    return this.visao(salva);
  }

  private async daVez(
    principal: Principal,
    r: Parameters<Parameters<UnidadeDeTrabalho['executar']>[0]>[0],
    permitidos: EstadoAssinatura[],
  ): Promise<Assinatura> {
    const cliente = await r.clientes.porSujeito(principal.sujeito);
    const assinatura = cliente ? await r.assinaturas.vigenteDoCliente(cliente.id, true) : null;
    if (!assinatura) throw naoEncontrado('Assinatura');
    if (!permitidos.includes(assinatura.estado)) {
      throw invalido(
        'ESTADO_NAO_PERMITE',
        `Operação não permitida com a assinatura em ${assinatura.estado}.`,
      );
    }
    return assinatura;
  }

  private visao(a: Assinatura): VisaoDaAssinatura {
    return { ...a, temAcesso: temAcesso(a.estado, a.inadimplenteDesde, this.relogio.agora()) };
  }
}
