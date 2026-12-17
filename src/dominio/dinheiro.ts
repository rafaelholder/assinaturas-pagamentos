import { ErroDeDominio } from './erros.js';

/**
 * RN-01: dinheiro é inteiro em centavos (BRL), nunca ponto flutuante.
 * No banco a coluna é bigint; no código, number restrito a inteiros seguros (até 2^53 - 1
 * centavos, muito acima de qualquer valor deste sistema). Ver docs/adr/0004.
 */
export type Centavos = number;

export function centavos(valor: number): Centavos {
  if (!Number.isSafeInteger(valor) || valor < 0) {
    throw new ErroDeDominio('VALOR_INVALIDO', 'Valor em centavos deve ser um inteiro não negativo.');
  }
  return valor;
}

export function somar(a: Centavos, b: Centavos): Centavos {
  return centavos(a + b);
}

export function subtrair(a: Centavos, b: Centavos): Centavos {
  if (b > a) {
    throw new ErroDeDominio('VALOR_NEGATIVO', 'Subtração resultaria em valor negativo.');
  }
  return centavos(a - b);
}

const formatador = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

/** Só para exibição (e-mails, mensagens). Cálculo nunca passa por aqui. */
export function formatarBRL(valor: Centavos): string {
  return formatador.format(valor / 100);
}
