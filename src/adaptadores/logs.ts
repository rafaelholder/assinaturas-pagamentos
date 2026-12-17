import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Params } from 'nestjs-pino';

const CORRELACAO = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Logs em JSON. Nunca vão para o log: token, cookie, assinatura do webhook, corpo da
 * requisição (pode ter e-mail) e e-mails em qualquer campo.
 */
export function configuracaoDeLogs(nivel: string): Params {
  return {
    pinoHttp: {
      level: nivel,
      genReqId: (req: IncomingMessage, res) => {
        const recebido = req.headers['x-correlation-id'];
        const id = typeof recebido === 'string' && CORRELACAO.test(recebido) ? recebido : randomUUID();
        res.setHeader('x-correlation-id', id);
        return id;
      },
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["stripe-signature"]',
          'req.headers["idempotency-key"]',
          '*.email',
          '*.*.email',
          '*.para',
        ],
        censor: '[removido]',
      },
      serializers: {
        req: (req: { id: unknown; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          url: req.url.split('?')[0],
        }),
      },
      customLogLevel: (_req, res, erro) =>
        erro || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
    },
  };
}
