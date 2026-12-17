import type { PrecoComPlano } from '../modelos.js';
import type { GatewayDePagamento, UnidadeDeTrabalho } from '../portas.js';

export class ServicoDePlanos {
  constructor(
    private readonly uow: UnidadeDeTrabalho,
    private readonly gateway: GatewayDePagamento,
  ) {}

  listar(): Promise<PrecoComPlano[]> {
    return this.uow.executar((r) => r.planos.precosAtivos());
  }

  /**
   * O banco é a fonte do catálogo. Na subida, cada preço é garantido no gateway (busca pela
   * chave e cria se faltar, com chave de idempotência) e o id do gateway é gravado.
   */
  async sincronizarCatalogo(): Promise<number> {
    const precos = await this.uow.executar((r) => r.planos.todosOsPrecos());
    let alterados = 0;
    for (const preco of precos) {
      const gatewayPrecoId = await this.gateway.garantirPreco(
        { chave: preco.chave, nomeDoProduto: preco.plano.nome, valorCentavos: preco.valorCentavos },
        `preco:${preco.id}`,
      );
      if (gatewayPrecoId !== preco.gatewayPrecoId) {
        await this.uow.executar((r) => r.planos.definirGatewayPrecoId(preco.id, gatewayPrecoId));
        alterados++;
      }
    }
    return alterados;
  }
}
