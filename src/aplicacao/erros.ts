/** Erros da aplicação. A camada web traduz cada um para um status HTTP (problem+json). */
export class ErroDeAplicacao extends Error {
  constructor(
    readonly tipo: 'NAO_ENCONTRADO' | 'CONFLITO' | 'PROIBIDO' | 'INVALIDO' | 'GATEWAY_INDISPONIVEL',
    readonly codigo: string,
    mensagem: string,
  ) {
    super(mensagem);
    this.name = 'ErroDeAplicacao';
  }
}

export const naoEncontrado = (recurso: string): ErroDeAplicacao =>
  new ErroDeAplicacao('NAO_ENCONTRADO', 'NAO_ENCONTRADO', `${recurso} não encontrado.`);

export const conflito = (codigo: string, mensagem: string): ErroDeAplicacao =>
  new ErroDeAplicacao('CONFLITO', codigo, mensagem);

export const invalido = (codigo: string, mensagem: string): ErroDeAplicacao =>
  new ErroDeAplicacao('INVALIDO', codigo, mensagem);

export const gatewayIndisponivel = (causa: unknown): ErroDeAplicacao => {
  const erro = new ErroDeAplicacao(
    'GATEWAY_INDISPONIVEL',
    'GATEWAY_INDISPONIVEL',
    'O provedor de pagamento não respondeu. Tente de novo; a operação é idempotente.',
  );
  erro.cause = causa;
  return erro;
};
