import { createHash } from 'node:crypto';
import { inicioDaValidadeDaIdempotencia } from '../../dominio/retencao.js';
import { conflito, invalido } from '../erros.js';
import type { Relogio, UnidadeDeTrabalho } from '../portas.js';

export interface RespostaGuardada {
  status: number;
  corpo: unknown;
  repetida: boolean;
}

const FORMATO_DA_CHAVE = /^[A-Za-z0-9_-]{8,100}$/;

/**
 * RN-10: comandos exigem Idempotency-Key. A mesma chave com o mesmo pedido devolve a mesma
 * resposta sem executar de novo; com pedido diferente é erro 422; enquanto a primeira ainda
 * roda, 409. Se o processo cair no meio, a reserva vence em 60 s e a chave volta a valer.
 * A chave vale 24 h: depois disso o mesmo valor é um comando novo, e o job de retenção a apaga.
 */
export class ServicoDeIdempotencia {
  constructor(
    private readonly uow: UnidadeDeTrabalho,
    private readonly relogio: Relogio,
  ) {}

  static impressao(...partes: unknown[]): string {
    return createHash('sha256').update(JSON.stringify(partes)).digest('hex');
  }

  async executar(
    sujeito: string,
    chave: string | undefined,
    impressao: string,
    comando: () => Promise<{ status: number; corpo: unknown }>,
  ): Promise<RespostaGuardada> {
    if (!chave)
      throw invalido('IDEMPOTENCY_KEY_AUSENTE', 'Envie o cabeçalho Idempotency-Key (8 a 100 caracteres).');
    if (!FORMATO_DA_CHAVE.test(chave)) {
      throw invalido(
        'IDEMPOTENCY_KEY_INVALIDA',
        'Idempotency-Key aceita letras, números, - e _, de 8 a 100 caracteres.',
      );
    }
    const agora = this.relogio.agora();
    const reserva = await this.uow.executar((r) =>
      r.idempotencia.reservar({
        sujeito,
        chave,
        impressao,
        agora,
        bloqueioAte: new Date(agora.getTime() + 60_000),
        validaDesde: inicioDaValidadeDaIdempotencia(agora),
      }),
    );
    switch (reserva.situacao) {
      case 'CONCLUIDA':
        return { status: reserva.status, corpo: reserva.corpo, repetida: true };
      case 'EM_ANDAMENTO':
        throw conflito(
          'IDEMPOTENCIA_EM_ANDAMENTO',
          'Um pedido com esta Idempotency-Key ainda está em andamento.',
        );
      case 'DIVERGENTE':
        throw invalido('IDEMPOTENCIA_DIVERGENTE', 'Esta Idempotency-Key já foi usada com outro pedido.');
      case 'NOVA':
        break;
    }
    try {
      const resposta = await comando();
      await this.uow.executar((r) =>
        r.idempotencia.concluir(sujeito, chave, resposta.status, resposta.corpo),
      );
      return { ...resposta, repetida: false };
    } catch (erro) {
      await this.uow.executar((r) => r.idempotencia.liberar(sujeito, chave));
      throw erro;
    }
  }
}
