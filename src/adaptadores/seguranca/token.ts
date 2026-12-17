import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Papel, Principal } from '../../aplicacao/modelos.js';

const PAPEIS: readonly Papel[] = ['CLIENTE', 'SUPORTE', 'ADMIN'];

export class TokenInvalido extends Error {}

/**
 * Valida o JWT do Keycloak: assinatura (RS256, chaves do JWKS), emissor público, audiência e
 * validade. O emissor é a URL que o navegador vê (localhost:8180); as chaves vêm pela rede
 * interna do Compose (keycloak:8080). Mesmo desenho do ADR 0005 do projeto de estoque.
 */
export class VerificadorDeToken {
  constructor(
    private readonly chaves: JWTVerifyGetKey,
    private readonly emissor: string,
    private readonly audiencia: string,
  ) {}

  static remoto(jwksUrl: string, emissor: string, audiencia: string): VerificadorDeToken {
    return new VerificadorDeToken(
      createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: 5_000, cooldownDuration: 30_000 }),
      emissor,
      audiencia,
    );
  }

  async verificar(token: string): Promise<Principal> {
    try {
      const { payload } = await jwtVerify(token, this.chaves, {
        issuer: this.emissor,
        audience: this.audiencia,
        algorithms: ['RS256'],
        clockTolerance: 5,
      });
      if (typeof payload.sub !== 'string' || payload.sub.length === 0) throw new TokenInvalido('sem sub');
      const realm = payload['realm_access'] as { roles?: unknown } | undefined;
      const roles = Array.isArray(realm?.roles) ? realm.roles : [];
      return {
        sujeito: payload.sub,
        email: typeof payload['email'] === 'string' ? payload['email'] : null,
        nome: typeof payload['name'] === 'string' ? payload['name'] : null,
        papeis: PAPEIS.filter((p) => roles.includes(p)),
      };
    } catch (erro) {
      throw new TokenInvalido(erro instanceof Error ? erro.message : 'token inválido');
    }
  }
}
