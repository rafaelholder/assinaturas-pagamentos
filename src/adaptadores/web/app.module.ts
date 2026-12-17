import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import type { Configuracao } from '../../config/configuracao.js';
import { configuracaoDeLogs } from '../logs.js';
import { NucleoModule } from '../nucleo.module.js';
import { AutenticacaoGuard } from '../seguranca/autenticacao.guard.js';
import { LimiteGuard } from '../seguranca/limite.guard.js';
import { CONTROLLERS } from './controllers.js';
import { FiltroDeErros } from './erros.filter.js';

@Module({})
export class AppModule {
  static com(config: Configuracao): DynamicModule {
    return {
      module: AppModule,
      imports: [
        NucleoModule.com(config),
        LoggerModule.forRoot(configuracaoDeLogs(config.LOG_NIVEL)),
        ThrottlerModule.forRoot([{ name: 'padrao', ttl: 60_000, limit: config.LIMITE_POR_MINUTO }]),
      ],
      controllers: CONTROLLERS,
      providers: [
        // Ordem importa: autentica primeiro, depois limita por usuário.
        { provide: APP_GUARD, useClass: AutenticacaoGuard },
        { provide: APP_GUARD, useClass: LimiteGuard },
        { provide: APP_FILTER, useClass: FiltroDeErros },
      ],
    };
  }
}
