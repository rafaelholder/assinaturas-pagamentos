import type { ProvedorDeIdentidade } from '../../aplicacao/portas.js';

export interface ConfiguracaoDoKeycloak {
  /** URL interna do Keycloak (no Compose, http://keycloak:8080). */
  urlBase: string;
  realm: string;
  clienteId: string;
  segredo: string;
  timeoutMs: number;
}

const FORMATO_DO_SUB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Exclui usuários pela API de administração do Keycloak, com um cliente de serviço
 * (client credentials) que só tem o papel manage-users do realm. O token é guardado até perto
 * de vencer. Nenhum corpo de resposta vai para mensagens de erro ou logs.
 */
export class IdentidadeKeycloak implements ProvedorDeIdentidade {
  private token: { valor: string; venceEm: number } | null = null;

  constructor(private readonly config: ConfiguracaoDoKeycloak) {}

  async excluirUsuario(sujeito: string): Promise<void> {
    // O sub vai na URL: só um UUID passa (nada de "../" montando outro caminho).
    if (!FORMATO_DO_SUB.test(sujeito))
      throw new Error('sub fora do formato UUID; nada foi enviado ao Keycloak');
    const url = `${this.config.urlBase}/admin/realms/${encodeURIComponent(this.config.realm)}/users/${sujeito}`;
    const resposta = await fetch(url, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${await this.tokenDeServico()}` },
      signal: AbortSignal.timeout(this.config.timeoutMs),
    });
    if (resposta.status === 401) this.token = null;
    // 404: o usuário já não existe (exclusão repetida ou feita à mão); o objetivo está cumprido.
    if (resposta.status !== 204 && resposta.status !== 404) {
      throw new Error(`Keycloak respondeu ${resposta.status} ao excluir o usuário`);
    }
  }

  private async tokenDeServico(): Promise<string> {
    if (this.token && this.token.venceEm > Date.now()) return this.token.valor;
    const resposta = await fetch(
      `${this.config.urlBase}/realms/${encodeURIComponent(this.config.realm)}/protocol/openid-connect/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: this.config.clienteId,
          client_secret: this.config.segredo,
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      },
    );
    if (!resposta.ok) throw new Error(`Keycloak recusou o token de serviço (${resposta.status})`);
    const corpo = (await resposta.json()) as { access_token: string; expires_in: number };
    this.token = { valor: corpo.access_token, venceEm: Date.now() + (corpo.expires_in - 30) * 1000 };
    return this.token.valor;
  }
}

/** Para a API, que nunca exclui usuários: falha alto se alguém tentar usar. */
export const identidadeNaoConfigurada: ProvedorDeIdentidade = {
  excluirUsuario() {
    return Promise.reject(new Error('provedor de identidade não configurado neste processo (KC_ADMIN_URL)'));
  },
};
