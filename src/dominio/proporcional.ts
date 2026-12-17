import { centavos, type Centavos } from './dinheiro.js';
import { ErroDeDominio } from './erros.js';

export interface EntradaProporcional {
  valorAtual: Centavos;
  valorNovo: Centavos;
  inicioDoPeriodo: Date;
  fimDoPeriodo: Date;
  agora: Date;
}

/**
 * RN-04: no upgrade, cobra-se agora a diferença proporcional ao tempo que falta do período.
 * Arredondamento para baixo (a favor do cliente): o centavo fracionário nunca é cobrado.
 * Downgrade não gera crédito; vale no próximo ciclo (ver ehUpgrade).
 * Conta em BigInt: diferença (centavos) x milissegundos restantes passa de 2^53.
 */
export function valorProporcional(entrada: EntradaProporcional): Centavos {
  const { valorAtual, valorNovo, inicioDoPeriodo, fimDoPeriodo, agora } = entrada;
  const total = fimDoPeriodo.getTime() - inicioDoPeriodo.getTime();
  if (total <= 0) {
    throw new ErroDeDominio('PERIODO_INVALIDO', 'Período de cobrança sem duração.');
  }
  if (valorNovo <= valorAtual) return 0;
  const restante = Math.min(Math.max(fimDoPeriodo.getTime() - agora.getTime(), 0), total);
  const diferenca = BigInt(valorNovo - valorAtual);
  return centavos(Number((diferenca * BigInt(restante)) / BigInt(total)));
}

export interface ReferenciaDePlano {
  nivel: number;
  valorCentavos: Centavos;
}

/** Upgrade é subir de nível; no mesmo nível, decide o preço. */
export function ehUpgrade(atual: ReferenciaDePlano, novo: ReferenciaDePlano): boolean {
  if (novo.nivel !== atual.nivel) return novo.nivel > atual.nivel;
  return novo.valorCentavos > atual.valorCentavos;
}
