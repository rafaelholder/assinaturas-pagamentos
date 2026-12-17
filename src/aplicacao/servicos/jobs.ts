import { DIAS_DE_CARENCIA } from '../../dominio/carencia.js';
import { estadoCorrespondente, precosAposSincronizar } from '../../dominio/sincronizacao.js';
import type { Assinatura } from '../modelos.js';
import type { EnviadorDeEmail, GatewayDePagamento, Relogio, UnidadeDeTrabalho } from '../portas.js';
import { registrarMudanca } from './sincronizador.js';

const MS_POR_DIA = 86_400_000;

/** RN-05: inadimplente há mais de 7 dias é suspensa, mesmo que o gateway ainda esteja tentando. */
export class ServicoDeCarencia {
  constructor(
    private readonly uow: UnidadeDeTrabalho,
    private readonly relogio: Relogio,
  ) {}

  /**
   * As linhas vêm travadas com SKIP LOCKED: duas instâncias do job não pegam a mesma, e uma
   * assinatura que está recebendo pagamento neste instante (linha travada pelo processador de
   * webhooks) fica para a próxima rodada em vez de ser suspensa por engano.
   */
  async suspenderVencidas(quantidade = 50): Promise<number> {
    return this.uow.executar(async (r) => {
      const agora = this.relogio.agora();
      const limite = new Date(agora.getTime() - DIAS_DE_CARENCIA * MS_POR_DIA);
      const vencidas = await r.assinaturas.comCarenciaVencida(limite, quantidade);
      for (const assinatura of vencidas) {
        const salva = await r.assinaturas.atualizar({ ...assinatura, estado: 'SUSPENSA' }, agora);
        await registrarMudanca(r, assinatura, salva, 'sistema');
      }
      return vencidas.length;
    });
  }
}

/**
 * RN-08: compara o estado local com o do gateway e registra divergências para revisão humana.
 * Não corrige nada sozinho: corrigir errado em cobrança é pior que esperar alguém olhar.
 */
export class ServicoDeConciliacao {
  constructor(
    private readonly uow: UnidadeDeTrabalho,
    private readonly gateway: GatewayDePagamento,
    private readonly relogio: Relogio,
  ) {}

  async conciliar(tamanhoDoLote = 100): Promise<{ verificadas: number; divergencias: number }> {
    let depoisDe: string | null = null;
    let verificadas = 0;
    let divergencias = 0;
    for (;;) {
      const cursor: string | null = depoisDe;
      const lote: Assinatura[] = await this.uow.executar((r) =>
        r.assinaturas.paraConciliar(cursor, tamanhoDoLote),
      );
      if (lote.length === 0) break;
      for (const local of lote) {
        if (!local.gatewayAssinaturaId) continue;
        const gatewayId = local.gatewayAssinaturaId;
        let noGateway;
        try {
          noGateway = await this.gateway.obterAssinatura(gatewayId);
        } catch {
          continue; // indisponível agora; a próxima rodada tenta de novo
        }
        verificadas++;
        const diferencas: { campo: string; valorLocal: string; valorGateway: string }[] = [];
        const esperado = estadoCorrespondente(noGateway.situacao, noGateway.cancelarNoFim, local.estado);
        if (esperado !== local.estado) {
          diferencas.push({ campo: 'estado', valorLocal: local.estado, valorGateway: esperado });
        }
        const precoNoGateway = await this.uow.executar((r) =>
          r.planos.precoPorGatewayId(noGateway.precoGatewayId),
        );
        const precos = precoNoGateway
          ? precosAposSincronizar(
              {
                precoId: local.precoId,
                precoAgendadoId: local.precoAgendadoId,
                inicioDoPeriodo: local.inicioDoPeriodo,
              },
              { precoId: precoNoGateway.id, inicioDoPeriodo: noGateway.inicioDoPeriodo },
            )
          : null;
        if (!precos || precos.precoId !== local.precoId) {
          diferencas.push({
            campo: 'preco',
            valorLocal: local.precoId,
            valorGateway: noGateway.precoGatewayId,
          });
        }
        if (local.fimDoPeriodo?.getTime() !== noGateway.fimDoPeriodo.getTime()) {
          diferencas.push({
            campo: 'fim_do_periodo',
            valorLocal: local.fimDoPeriodo?.toISOString() ?? 'nulo',
            valorGateway: noGateway.fimDoPeriodo.toISOString(),
          });
        }
        if (diferencas.length > 0) {
          const agora = this.relogio.agora();
          const novas = await this.uow.executar(async (r) => {
            let n = 0;
            for (const d of diferencas) {
              if (await r.divergencias.registrar({ assinaturaId: local.id, ...d }, agora)) n++;
            }
            return n;
          });
          divergencias += novas;
        }
      }
      depoisDe = lote[lote.length - 1]?.id ?? null;
      if (lote.length < tamanhoDoLote) break;
    }
    return { verificadas, divergencias };
  }
}

/** Saída transacional de e-mail: o e-mail é gravado na mesma transação da mudança de estado. */
export class ServicoDeEmails {
  constructor(
    private readonly uow: UnidadeDeTrabalho,
    private readonly enviador: EnviadorDeEmail,
    private readonly relogio: Relogio,
  ) {}

  async enviarProximo(): Promise<boolean> {
    const agora = this.relogio.agora();
    const email = await this.uow.executar((r) =>
      r.emails.reivindicar(agora, new Date(agora.getTime() + 60_000)),
    );
    if (!email) return false;
    try {
      await this.enviador.enviar({ para: email.para, assunto: email.assunto, texto: email.texto });
      await this.uow.executar((r) => r.emails.marcarEnviado(email.id, this.relogio.agora()));
    } catch (erro) {
      const tentativas = email.tentativas; // já contada ao reivindicar
      const proxima =
        tentativas >= 6 ? null : new Date(this.relogio.agora().getTime() + 2 ** tentativas * 5000);
      const texto = erro instanceof Error ? erro.message.slice(0, 300) : 'erro desconhecido';
      await this.uow.executar((r) => r.emails.reagendar(email.id, texto, proxima));
    }
    return true;
  }
}
