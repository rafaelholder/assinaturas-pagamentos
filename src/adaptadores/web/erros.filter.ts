import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ErroDeAplicacao } from '../../aplicacao/erros.js';
import { AssinaturaDeWebhookInvalida } from '../../aplicacao/portas.js';
import { ErroDeDominio } from '../../dominio/erros.js';
import { ErroDeValidacao } from './validacao.js';

const STATUS_DA_APLICACAO: Record<ErroDeAplicacao['tipo'], number> = {
  NAO_ENCONTRADO: 404,
  CONFLITO: 409,
  PROIBIDO: 403,
  INVALIDO: 422,
  GATEWAY_INDISPONIVEL: 502,
};

interface Problema {
  status: number;
  title: string;
  detail?: string;
  codigo?: string;
  campos?: { campo: string; mensagem: string }[];
}

/**
 * Todo erro sai como application/problem+json (RFC 9457) com o id de correlação do log.
 * Erro inesperado: mensagem genérica para o cliente, detalhe só no log (sem stack na resposta).
 */
@Catch()
export class FiltroDeErros implements ExceptionFilter {
  private readonly log = new Logger('Erros');

  catch(erro: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<Request & { id?: unknown }>();
    const res = http.getResponse<Response>();
    const problema = this.traduzir(erro);
    if (problema.status >= 500) {
      this.log.error({ err: erro, correlacao: req.id }, 'erro não tratado');
    }
    res
      .status(problema.status)
      .type('application/problem+json')
      .json({
        type: 'about:blank',
        ...problema,
        instance: req.originalUrl.split('?')[0],
        correlationId: req.id,
      });
  }

  private traduzir(erro: unknown): Problema {
    if (erro instanceof ErroDeValidacao) {
      return { status: 400, title: 'Requisição inválida', codigo: 'VALIDACAO', campos: erro.campos };
    }
    if (erro instanceof ErroDeAplicacao) {
      return {
        status: STATUS_DA_APLICACAO[erro.tipo],
        title: erro.tipo,
        detail: erro.message,
        codigo: erro.codigo,
      };
    }
    if (erro instanceof ErroDeDominio) {
      const status = erro.codigo === 'TRANSICAO_INVALIDA' ? 409 : 422;
      return { status, title: 'Regra de negócio', detail: erro.message, codigo: erro.codigo };
    }
    if (erro instanceof AssinaturaDeWebhookInvalida) {
      // Sem dizer qual parte falhou: não ajuda quem está tentando forjar.
      return { status: 400, title: 'Assinatura do webhook inválida', codigo: 'WEBHOOK_INVALIDO' };
    }
    if (erro instanceof HttpException) {
      const status = erro.getStatus();
      return { status, title: erro.message, codigo: status === 429 ? 'LIMITE_EXCEDIDO' : undefined };
    }
    return {
      status: 500,
      title: 'Erro interno',
      detail: 'Tente de novo; se persistir, informe o correlationId.',
    };
  }
}
