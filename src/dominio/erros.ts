/** Violação de regra de negócio. A camada web traduz para 409 ou 422 (problem+json). */
export class ErroDeDominio extends Error {
  constructor(
    readonly codigo: string,
    mensagem: string,
  ) {
    super(mensagem);
    this.name = 'ErroDeDominio';
  }
}
