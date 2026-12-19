import { z } from 'zod';

const booleano = z.enum(['true', 'false']).transform((v) => v === 'true');

/** Todas as variáveis de ambiente, validadas na subida: configuração errada derruba o processo cedo. */
const esquema = z.object({
  AMBIENTE: z.enum(['desenvolvimento', 'teste', 'producao']).default('desenvolvimento'),
  PORTA: z.coerce.number().int().min(1).max(65535).default(3000),
  PORTA_GESTAO: z.coerce.number().int().min(1).max(65535).default(9000),
  URL_PUBLICA: z.url().default('http://localhost:3000'),

  DB_URL: z.string().startsWith('postgres'),
  DB_MAX_CONEXOES: z.coerce.number().int().min(1).max(100).default(10),
  /** Só o worker usa: papel pagamentos_retencao (lê e apaga a fila de e-mails, nada mais). */
  DB_URL_RETENCAO: z.string().startsWith('postgres').optional(),
  RETENCAO_INTERVALO_MIN: z.coerce.number().int().min(1).default(1440),

  OIDC_EMISSOR: z.url(),
  OIDC_JWKS_URL: z.url(),
  OIDC_AUDIENCIA: z.string().min(1).default('pagamentos-api'),

  STRIPE_API_KEY: z.string().min(8),
  /** Vazio = api.stripe.com. Modo simulado: http://gateway-simulado:12111. */
  STRIPE_API_URL: z
    .string()
    .optional()
    .transform((v) => (v ? v : null)),
  STRIPE_WEBHOOK_SECRET: z.string().min(16),
  STRIPE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),

  CHAVE_HASH_EMAIL: z.string().min(32),

  /** Só o worker: exclusão do usuário no Keycloak quando o cliente exclui a conta (LGPD). */
  KC_ADMIN_URL: z.url().optional(),
  KC_REALM: z.string().min(1).default('pagamentos'),
  KC_ELIMINACAO_CLIENTE: z.string().min(1).default('pagamentos-eliminacao'),
  KC_SEGREDO_ELIMINACAO: z.string().min(16).optional(),

  SMTP_HOST: z.string().default('localhost'),
  SMTP_PORTA: z.coerce.number().int().default(1025),
  EMAIL_REMETENTE: z.string().default('Assinaturas <nao-responda@assinaturas.test>'),

  LIMITE_POR_MINUTO: z.coerce.number().int().min(1).default(120),
  LIMITE_CHECKOUT_POR_MINUTO: z.coerce.number().int().min(1).default(10),
  CORS_ORIGENS: z.string().default(''),
  LOG_NIVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  SWAGGER: booleano.default(true),
  CONCILIACAO_INTERVALO_MIN: z.coerce.number().int().min(1).default(1440),
});

export type Configuracao = z.infer<typeof esquema>;

export function carregarConfiguracao(ambiente: NodeJS.ProcessEnv = process.env): Configuracao {
  const resultado = esquema.safeParse(ambiente);
  if (!resultado.success) {
    // Só os nomes das variáveis com problema; valor nenhum vai para o log.
    const campos = resultado.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Configuração inválida: ${campos}`);
  }
  const config = resultado.data;
  verificarChaveDoGateway(config);
  return config;
}

/**
 * Fora de produção, chave live do Stripe é recusada na subida: um engano no .env não pode
 * gerar cobrança real. O log mostra só o prefixo.
 */
export function verificarChaveDoGateway(config: Pick<Configuracao, 'AMBIENTE' | 'STRIPE_API_KEY'>): void {
  const prefixo = config.STRIPE_API_KEY.slice(0, 8);
  const live = /^(sk|rk)_live_/.test(config.STRIPE_API_KEY);
  if (live && config.AMBIENTE !== 'producao') {
    throw new Error(`Chave do Stripe em modo live (${prefixo}...) recusada fora de produção.`);
  }
  if (!live && config.AMBIENTE === 'producao') {
    throw new Error(`Produção exige chave live; recebida ${prefixo}...`);
  }
}
