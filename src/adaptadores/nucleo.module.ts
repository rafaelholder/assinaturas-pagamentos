import {
  type DynamicModule,
  type FactoryProvider,
  Global,
  Inject,
  Module,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type pg from 'pg';
import { ServicoDeAssinaturas } from '../aplicacao/servicos/assinaturas.js';
import { ServicoDeCheckout } from '../aplicacao/servicos/checkout.js';
import { ServicoDeClientes } from '../aplicacao/servicos/clientes.js';
import { ServicoDeConsultas } from '../aplicacao/servicos/consultas.js';
import { ServicoDeEliminacaoExterna } from '../aplicacao/servicos/eliminacao-externa.js';
import { ServicoDeFaturas } from '../aplicacao/servicos/faturas.js';
import { ServicoDeIdempotencia } from '../aplicacao/servicos/idempotencia.js';
import { ServicoDeCarencia, ServicoDeConciliacao, ServicoDeEmails } from '../aplicacao/servicos/jobs.js';
import { ServicoDePlanos } from '../aplicacao/servicos/planos.js';
import { ServicoDeReembolsos } from '../aplicacao/servicos/reembolsos.js';
import { ServicoDeWebhooks } from '../aplicacao/servicos/webhooks.js';
import type {
  EnviadorDeEmail,
  GatewayDePagamento,
  ProvedorDeIdentidade,
  Relogio,
  UnidadeDeTrabalho,
  VerificadorDeWebhook,
} from '../aplicacao/portas.js';
import type { Configuracao } from '../config/configuracao.js';
import { EnviadorSmtp } from './email/enviador-smtp.js';
import { IdentidadeKeycloak, identidadeNaoConfigurada } from './identidade/keycloak.js';
import { GatewayStripe } from './gateway/gateway-stripe.js';
import { VerificadorStripe } from './gateway/verificador-webhook.js';
import { UnidadeDeTrabalhoPg, criarBanco, criarPool } from './persistencia/banco.js';
import { VerificadorDeToken } from './seguranca/token.js';

/** Tokens de injeção das portas (interfaces não existem em tempo de execução). */
export const T = {
  CONFIG: Symbol('CONFIG'),
  POOL: Symbol('POOL'),
  UOW: Symbol('UOW'),
  RELOGIO: Symbol('RELOGIO'),
  GATEWAY: Symbol('GATEWAY'),
  VERIFICADOR_WEBHOOK: Symbol('VERIFICADOR_WEBHOOK'),
  ENVIADOR_EMAIL: Symbol('ENVIADOR_EMAIL'),
  IDENTIDADE: Symbol('IDENTIDADE'),
} as const;

const relogioDoSistema: Relogio = { agora: () => new Date() };

/**
 * Monta a aplicação: adaptadores concretos ligados às portas, serviços como classes simples
 * (a camada de aplicação não conhece o Nest). Os testes trocam qualquer porta por override.
 */
@Global()
@Module({})
export class NucleoModule implements OnApplicationShutdown {
  constructor(@Inject(T.POOL) private readonly pool: pg.Pool) {}

  static com(config: Configuracao): DynamicModule {
    const servico = <S>(
      classe: abstract new (...a: never[]) => S,
      deps: symbol[],
      fabrica: (...a: never[]) => S,
    ): FactoryProvider<S> => ({
      provide: classe,
      useFactory: fabrica as (...a: unknown[]) => S,
      inject: deps,
    });
    return {
      module: NucleoModule,
      providers: [
        { provide: T.CONFIG, useValue: config },
        {
          provide: T.POOL,
          useFactory: () => criarPool({ url: config.DB_URL, maximoDeConexoes: config.DB_MAX_CONEXOES }),
        },
        {
          provide: T.UOW,
          useFactory: (pool: pg.Pool) => new UnidadeDeTrabalhoPg(criarBanco(pool)),
          inject: [T.POOL],
        },
        { provide: T.RELOGIO, useValue: relogioDoSistema },
        {
          provide: T.GATEWAY,
          useFactory: () =>
            new GatewayStripe({
              chave: config.STRIPE_API_KEY,
              urlDaApi: config.STRIPE_API_URL,
              urlDeSucesso: `${config.URL_PUBLICA}/checkout/sucesso`,
              urlDeCancelamento: `${config.URL_PUBLICA}/checkout/cancelado`,
              timeoutMs: config.STRIPE_TIMEOUT_MS,
            }),
        },
        {
          provide: T.VERIFICADOR_WEBHOOK,
          useFactory: () => new VerificadorStripe(config.STRIPE_WEBHOOK_SECRET),
        },
        {
          provide: T.IDENTIDADE,
          useFactory: () =>
            config.KC_ADMIN_URL && config.KC_SEGREDO_ELIMINACAO
              ? new IdentidadeKeycloak({
                  urlBase: config.KC_ADMIN_URL,
                  realm: config.KC_REALM,
                  clienteId: config.KC_ELIMINACAO_CLIENTE,
                  segredo: config.KC_SEGREDO_ELIMINACAO,
                  timeoutMs: 10_000,
                })
              : identidadeNaoConfigurada,
        },
        {
          provide: T.ENVIADOR_EMAIL,
          useFactory: () => new EnviadorSmtp(config.SMTP_HOST, config.SMTP_PORTA, config.EMAIL_REMETENTE),
        },
        {
          provide: VerificadorDeToken,
          useFactory: () =>
            VerificadorDeToken.remoto(config.OIDC_JWKS_URL, config.OIDC_EMISSOR, config.OIDC_AUDIENCIA),
        },
        servico(
          ServicoDePlanos,
          [T.UOW, T.GATEWAY],
          (u: UnidadeDeTrabalho, g: GatewayDePagamento) => new ServicoDePlanos(u, g),
        ),
        servico(
          ServicoDeClientes,
          [T.UOW, T.RELOGIO],
          (u: UnidadeDeTrabalho, r: Relogio) => new ServicoDeClientes(u, r),
        ),
        servico(
          ServicoDeCheckout,
          [T.UOW, T.GATEWAY, T.RELOGIO],
          (u: UnidadeDeTrabalho, g: GatewayDePagamento, r: Relogio) =>
            new ServicoDeCheckout(u, g, r, config.CHAVE_HASH_EMAIL),
        ),
        servico(
          ServicoDeAssinaturas,
          [T.UOW, T.GATEWAY, T.RELOGIO],
          (u: UnidadeDeTrabalho, g: GatewayDePagamento, r: Relogio) => new ServicoDeAssinaturas(u, g, r),
        ),
        servico(ServicoDeFaturas, [T.UOW], (u: UnidadeDeTrabalho) => new ServicoDeFaturas(u)),
        servico(ServicoDeConsultas, [T.UOW], (u: UnidadeDeTrabalho) => new ServicoDeConsultas(u)),
        servico(
          ServicoDeWebhooks,
          [T.UOW, T.GATEWAY, T.VERIFICADOR_WEBHOOK, T.RELOGIO],
          (u: UnidadeDeTrabalho, g: GatewayDePagamento, v: VerificadorDeWebhook, r: Relogio) =>
            new ServicoDeWebhooks(u, g, v, r),
        ),
        servico(
          ServicoDeReembolsos,
          [T.UOW, T.GATEWAY, T.RELOGIO],
          (u: UnidadeDeTrabalho, g: GatewayDePagamento, r: Relogio) => new ServicoDeReembolsos(u, g, r),
        ),
        servico(
          ServicoDeIdempotencia,
          [T.UOW, T.RELOGIO],
          (u: UnidadeDeTrabalho, r: Relogio) => new ServicoDeIdempotencia(u, r),
        ),
        servico(
          ServicoDeCarencia,
          [T.UOW, T.RELOGIO],
          (u: UnidadeDeTrabalho, r: Relogio) => new ServicoDeCarencia(u, r),
        ),
        servico(
          ServicoDeConciliacao,
          [T.UOW, T.GATEWAY, T.RELOGIO],
          (u: UnidadeDeTrabalho, g: GatewayDePagamento, r: Relogio) => new ServicoDeConciliacao(u, g, r),
        ),
        servico(
          ServicoDeEliminacaoExterna,
          [T.UOW, T.GATEWAY, T.IDENTIDADE, T.RELOGIO],
          (u: UnidadeDeTrabalho, g: GatewayDePagamento, i: ProvedorDeIdentidade, r: Relogio) =>
            new ServicoDeEliminacaoExterna(u, g, i, r),
        ),
        servico(
          ServicoDeEmails,
          [T.UOW, T.ENVIADOR_EMAIL, T.RELOGIO],
          (u: UnidadeDeTrabalho, e: EnviadorDeEmail, r: Relogio) => new ServicoDeEmails(u, e, r),
        ),
      ],
      exports: [
        T.CONFIG,
        T.POOL,
        T.UOW,
        T.RELOGIO,
        T.GATEWAY,
        VerificadorDeToken,
        ServicoDePlanos,
        ServicoDeClientes,
        ServicoDeCheckout,
        ServicoDeAssinaturas,
        ServicoDeFaturas,
        ServicoDeConsultas,
        ServicoDeWebhooks,
        ServicoDeReembolsos,
        ServicoDeIdempotencia,
        ServicoDeCarencia,
        ServicoDeConciliacao,
        ServicoDeEmails,
        ServicoDeEliminacaoExterna,
      ],
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
