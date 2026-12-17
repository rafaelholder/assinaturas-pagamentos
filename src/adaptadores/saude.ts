import { createServer, type Server } from 'node:http';
import type pg from 'pg';

/**
 * Porta de gestão separada (não publicada no host): /saude/vivo (processo responde) e
 * /saude/pronto (banco responde). Fora da API pública, sem autenticação e sem dado.
 */
export function servidorDeSaude(pool: pg.Pool, porta: number): Server {
  const servidor = createServer((req, res) => {
    const responder = (status: number, estado: string) => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ status: estado }));
    };
    if (req.url === '/saude/vivo') {
      responder(200, 'UP');
      return;
    }
    if (req.url === '/saude/pronto') {
      pool
        .query('select 1')
        .then(() => {
          responder(200, 'UP');
        })
        .catch(() => {
          responder(503, 'DOWN');
        });
      return;
    }
    responder(404, 'NAO_ENCONTRADO');
  });
  return servidor.listen(porta, '0.0.0.0');
}
