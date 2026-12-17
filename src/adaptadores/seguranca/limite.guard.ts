import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { Principal } from '../../aplicacao/modelos.js';

/**
 * OWASP API4 (consumo de recursos): limite por usuário autenticado; sem token, por IP.
 * Armazenamento em memória: vale por instância. Com várias réplicas, trocar por Redis.
 */
@Injectable()
export class LimiteGuard extends ThrottlerGuard {
  protected override getTracker(req: Record<string, unknown>): Promise<string> {
    const principal = req['principal'] as Principal | undefined;
    return Promise.resolve(principal ? `u:${principal.sujeito}` : `ip:${String(req['ip'])}`);
  }
}
