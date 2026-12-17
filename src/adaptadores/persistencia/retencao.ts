import { and, eq, inArray, lt, or } from 'drizzle-orm';
import type { RetencaoDeDados } from '../../aplicacao/portas.js';
import type { Banco } from './repositorios.js';
import * as s from './schema.js';

/**
 * Conecta como pagamentos_retencao: só SELECT e DELETE em email_saida (drizzle/0003).
 * Sem FOR UPDATE de propósito: no Postgres ele exige privilégio de UPDATE, que este papel não tem.
 * O próprio DELETE trava as linhas, e as elegíveis (ENVIADO e ERRO antigos) não são disputadas
 * pelo envio, que só reivindica PENDENTE e ENVIANDO. O lock_timeout de 2 s do papel limita a espera.
 */
export class RetencaoPg implements RetencaoDeDados {
  constructor(private readonly banco: Banco) {}

  async apagarEmailsAntigos(
    limites: { enviadosAntesDe: Date; errosAntesDe: Date },
    lote: number,
  ): Promise<number> {
    return this.banco.transaction(async (tx) => {
      const vencidos = tx
        .select({ id: s.emailSaida.id })
        .from(s.emailSaida)
        .where(
          or(
            and(eq(s.emailSaida.estado, 'ENVIADO'), lt(s.emailSaida.enviadoEm, limites.enviadosAntesDe)),
            and(eq(s.emailSaida.estado, 'ERRO'), lt(s.emailSaida.criadoEm, limites.errosAntesDe)),
          ),
        )
        .limit(lote);
      const apagados = await tx
        .delete(s.emailSaida)
        .where(inArray(s.emailSaida.id, vencidos))
        .returning({ id: s.emailSaida.id });
      return apagados.length;
    });
  }
}
