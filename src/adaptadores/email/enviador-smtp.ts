import nodemailer, { type Transporter } from 'nodemailer';
import type { EnviadorDeEmail } from '../../aplicacao/portas.js';

export class EnviadorSmtp implements EnviadorDeEmail {
  private readonly transporte: Transporter;

  constructor(
    host: string,
    porta: number,
    private readonly remetente: string,
  ) {
    // Mailpit no desenvolvimento. Em produção: TLS obrigatório e credenciais por variável.
    this.transporte = nodemailer.createTransport({
      host,
      port: porta,
      secure: false,
      connectionTimeout: 5_000,
    });
  }

  async enviar(m: { para: string; assunto: string; texto: string }): Promise<void> {
    await this.transporte.sendMail({ from: this.remetente, to: m.para, subject: m.assunto, text: m.texto });
  }
}
