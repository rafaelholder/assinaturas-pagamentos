import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  ForbiddenException,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { Papel, Principal } from '../../aplicacao/modelos.js';
import { TokenInvalido, VerificadorDeToken } from './token.js';

const PUBLICO = 'rota:publica';
const PAPEIS = 'rota:papeis';

/** Rota sem autenticação (webhook, catálogo, páginas de retorno do checkout). */
export const Publico = () => SetMetadata(PUBLICO, true);
/** Papéis aceitos na rota. Sem @Papeis e sem @Publico, a rota é recusada (negação por padrão). */
export const Papeis = (...papeis: Papel[]) => SetMetadata(PAPEIS, papeis);

export const UsuarioAtual = createParamDecorator((_: unknown, ctx: ExecutionContext): Principal => {
  const req = ctx.switchToHttp().getRequest<Request & { principal?: Principal }>();
  if (!req.principal) throw new UnauthorizedException();
  return req.principal;
});

@Injectable()
export class AutenticacaoGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: VerificadorDeToken,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const alvos = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLICO, alvos)) return true;
    const papeis = this.reflector.getAllAndOverride<Papel[] | undefined>(PAPEIS, alvos);
    if (!papeis || papeis.length === 0) throw new ForbiddenException('Rota sem papéis declarados.');

    const req = ctx.switchToHttp().getRequest<Request & { principal?: Principal }>();
    const cabecalho = req.headers.authorization;
    if (!cabecalho?.startsWith('Bearer ')) throw new UnauthorizedException('Token ausente.');
    try {
      req.principal = await this.tokens.verificar(cabecalho.slice(7));
    } catch (erro) {
      if (erro instanceof TokenInvalido) throw new UnauthorizedException('Token inválido ou expirado.');
      throw erro;
    }
    if (!req.principal.papeis.some((p) => papeis.includes(p))) {
      throw new ForbiddenException('Seu papel não permite esta operação.');
    }
    return true;
  }
}
