import type { Logger } from '@nestjs/common';

export interface Tarefa {
  nome: string;
  /** Devolve true se fez algo (então roda de novo na hora); false = esperar o intervalo. */
  executar: () => Promise<boolean>;
  intervaloMs: number;
}

/**
 * Laços simples, um por tarefa. Várias instâncias do worker podem rodar juntas: as filas usam
 * FOR UPDATE SKIP LOCKED, então ninguém pega o mesmo item. Para no SIGTERM terminando o item atual.
 */
export class Agendador {
  private parar = false;
  private readonly lacos: Promise<void>[] = [];

  constructor(private readonly log: Pick<Logger, 'error' | 'log'>) {}

  iniciar(tarefas: Tarefa[]): void {
    for (const tarefa of tarefas) this.lacos.push(this.laco(tarefa));
  }

  async encerrar(): Promise<void> {
    this.parar = true;
    await Promise.all(this.lacos);
  }

  private async laco(tarefa: Tarefa): Promise<void> {
    while (!this.parar) {
      let trabalhou = false;
      try {
        trabalhou = await tarefa.executar();
      } catch (erro) {
        this.log.error({ err: erro, tarefa: tarefa.nome }, 'tarefa falhou');
      }
      if (!trabalhou) await this.esperar(tarefa.intervaloMs);
    }
  }

  private async esperar(ms: number): Promise<void> {
    const fim = Date.now() + ms;
    while (!this.parar && Date.now() < fim) {
      await new Promise((r) => setTimeout(r, Math.min(250, fim - Date.now())));
    }
  }
}
