import { destinatarioAnonimo } from '../../dominio/retencao.js';
import type { GatewayDePagamento, ProvedorDeIdentidade, Relogio, UnidadeDeTrabalho } from '../portas.js';

const MAXIMO_DE_TENTATIVAS = 8;

/**
 * LGPD art. 18, VI: elimina nos terceiros o que a exclusão de conta agendou. A chamada externa
 * fica fora da transação (como todas as do gateway): reivindica com SKIP LOCKED, chama, e grava o
 * resultado em outra transação. Falha tenta de novo com espera de 2^n x 5 s; depois de 8
 * tentativas fica em ERRO para alguém olhar (a referência continua na linha até concluir).
 */
export class ServicoDeEliminacaoExterna {
  constructor(
    private readonly uow: UnidadeDeTrabalho,
    private readonly gateway: GatewayDePagamento,
    private readonly identidade: ProvedorDeIdentidade,
    private readonly relogio: Relogio,
  ) {}

  /** Devolve true se havia trabalho (o agendador repete logo). */
  async executarProxima(): Promise<boolean> {
    const agora = this.relogio.agora();
    const tarefa = await this.uow.executar((r) =>
      r.eliminacoes.reivindicar(agora, new Date(agora.getTime() + 60_000)),
    );
    if (!tarefa) return false;
    try {
      if (tarefa.destino === 'GATEWAY') {
        const dono = tarefa.clienteId ?? tarefa.id;
        await this.gateway.anonimizarCliente(
          tarefa.referencia,
          destinatarioAnonimo(dono),
          `anonimizar:${dono}`,
        );
      } else {
        await this.identidade.excluirUsuario(tarefa.referencia);
      }
      await this.uow.executar((r) => r.eliminacoes.concluir(tarefa.id, this.relogio.agora()));
    } catch (erro) {
      const proxima =
        tarefa.tentativas >= MAXIMO_DE_TENTATIVAS
          ? null
          : new Date(this.relogio.agora().getTime() + 2 ** tarefa.tentativas * 5000);
      // Só a mensagem, curta: nunca o corpo da resposta do terceiro.
      const texto = erro instanceof Error ? erro.message.slice(0, 300) : 'erro desconhecido';
      await this.uow.executar((r) => r.eliminacoes.reagendar(tarefa.id, texto, proxima));
    }
    return true;
  }
}
