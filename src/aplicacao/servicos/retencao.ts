import { inicioDaValidadeDaIdempotencia, limitesDeRetencaoDeEmail } from '../../dominio/retencao.js';
import type { Relogio, RetencaoDeDados } from '../portas.js';

/**
 * Job de retenção (LGPD art. 16): apaga, em lotes, os e-mails enviados há mais de 30 dias, os
 * com erro há mais de 90 e as chaves de idempotência com mais de 24 h. Lotes pequenos: nunca segura uma transação longa, e o envio em curso
 * não é afetado (ele só mexe em PENDENTE e ENVIANDO).
 */
export class ServicoDeRetencao {
  constructor(
    private readonly retencao: RetencaoDeDados,
    private readonly relogio: Relogio,
  ) {}

  /** Devolve true enquanto apagou um lote cheio (há mais a apagar). */
  async apagarLote(lote = 500): Promise<boolean> {
    const agora = this.relogio.agora();
    const emails = await this.retencao.apagarEmailsAntigos(limitesDeRetencaoDeEmail(agora), lote);
    const chaves = await this.retencao.apagarIdempotenciaVencida(inicioDaValidadeDaIdempotencia(agora), lote);
    return emails === lote || chaves === lote;
  }
}
