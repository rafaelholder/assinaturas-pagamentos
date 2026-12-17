import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import type { Configuracao } from '../../config/configuracao.js';

/** Configuração HTTP comum à aplicação real e aos testes. */
export function configurarHttp(app: NestExpressApplication, config: Configuracao): INestApplication {
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.set('limiteDoCheckout', config.LIMITE_CHECKOUT_POR_MINUTO);
  app.useBodyParser('json', { limit: '64kb' });
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          // A página de retorno do OAuth do Swagger tem script embutido; só /docs precisa disso.
          'script-src': ["'self'"],
          'form-action': ["'self'"],
        },
      },
    }),
  );
  app.use('/docs', (_req: unknown, res: { setHeader: (n: string, v: string) => void }, next: () => void) => {
    res.setHeader(
      'content-security-policy',
      `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ${new URL(config.OIDC_EMISSOR).origin}`,
    );
    next();
  });
  const origens = config.CORS_ORIGENS.split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  app.enableCors({ origin: origens.length > 0 ? origens : false, methods: ['GET', 'POST', 'DELETE'] });
  app.enableShutdownHooks();

  if (config.SWAGGER) {
    const base = `${config.OIDC_EMISSOR}/protocol/openid-connect`;
    const documento = new DocumentBuilder()
      .setTitle('Assinaturas e pagamentos')
      .setDescription('Planos, assinaturas, cobrança recorrente e reembolsos. Valores em centavos (BRL).')
      .setVersion('1.0')
      .addBearerAuth()
      .addOAuth2({
        type: 'oauth2',
        flows: {
          authorizationCode: { authorizationUrl: `${base}/auth`, tokenUrl: `${base}/token`, scopes: {} },
        },
      })
      .build();
    SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, documento), {
      swaggerOptions: {
        initOAuth: { clientId: 'pagamentos-swagger', usePkceWithAuthorizationCodeGrant: true },
      },
    });
  }
  return app;
}
