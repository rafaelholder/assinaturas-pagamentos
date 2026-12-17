import { ErroDeAplicacao, gatewayIndisponivel } from '../erros.js';

/**
 * Chamada ao gateway sempre fora de transação. Erro de regra (o gateway recusou) passa como
 * está; qualquer outro vira 502, e a operação pode ser repetida com a mesma chave.
 */
export async function noGateway<T>(chamada: () => Promise<T>): Promise<T> {
  try {
    return await chamada();
  } catch (erro) {
    if (erro instanceof ErroDeAplicacao) throw erro;
    throw gatewayIndisponivel(erro);
  }
}
