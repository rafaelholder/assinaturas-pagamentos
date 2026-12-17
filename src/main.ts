import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import type pg from 'pg';
import { ServicoDePlanos } from './aplicacao/servicos/planos.js';
import { T } from './adaptadores/nucleo.module.js';
import { servidorDeSaude } from './adaptadores/saude.js';
import { AppModule } from './adaptadores/web/app.module.js';
import { configurarHttp } from './adaptadores/web/http.js';
import { carregarConfiguracao } from './config/configuracao.js';

const config = carregarConfiguracao();
const app = await NestFactory.create<NestExpressApplication>(AppModule.com(config), {
  bufferLogs: true,
  rawBody: true,
});
app.useLogger(app.get(Logger));
configurarHttp(app, config);

// Catálogo do banco garantido no gateway antes de aceitar checkout (idempotente).
const alterados = await app.get(ServicoDePlanos).sincronizarCatalogo();
app.get(Logger).log({ alterados }, 'catálogo sincronizado com o gateway');

const saude = servidorDeSaude(app.get<pg.Pool>(T.POOL), config.PORTA_GESTAO);
app
  .get(Logger)
  .log(
    { prefixoDaChave: config.STRIPE_API_KEY.slice(0, 8), simulado: config.STRIPE_API_URL !== null },
    'gateway configurado',
  );
await app.listen(config.PORTA, '0.0.0.0');
process.on('SIGTERM', () => saude.close());
