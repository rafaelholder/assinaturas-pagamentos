import 'reflect-metadata';
import { Module, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger, LoggerModule } from 'nestjs-pino';
import type pg from 'pg';
import { ServicoDeEliminacaoExterna } from './aplicacao/servicos/eliminacao-externa.js';
import { ServicoDeCarencia, ServicoDeConciliacao, ServicoDeEmails } from './aplicacao/servicos/jobs.js';
import { ServicoDeReembolsos } from './aplicacao/servicos/reembolsos.js';
import { ServicoDeRetencao } from './aplicacao/servicos/retencao.js';
import type { Relogio } from './aplicacao/portas.js';
import { criarBanco, criarPool } from './adaptadores/persistencia/banco.js';
import { RetencaoPg } from './adaptadores/persistencia/retencao.js';
import { ServicoDeWebhooks } from './aplicacao/servicos/webhooks.js';
import { Agendador } from './adaptadores/jobs/agendador.js';
import { configuracaoDeLogs } from './adaptadores/logs.js';
import { NucleoModule, T } from './adaptadores/nucleo.module.js';
import { servidorDeSaude } from './adaptadores/saude.js';
import { carregarConfiguracao, type Configuracao } from './config/configuracao.js';

@Module({})
class WorkerModule {
  static com(config: Configuracao): DynamicModule {
    return {
      module: WorkerModule,
      imports: [NucleoModule.com(config), LoggerModule.forRoot(configuracaoDeLogs(config.LOG_NIVEL))],
    };
  }
}

const config = carregarConfiguracao();
if (!config.DB_URL_RETENCAO) {
  throw new Error('O worker precisa de DB_URL_RETENCAO (papel pagamentos_retencao) para o job de retenção.');
}
if (!config.KC_ADMIN_URL || !config.KC_SEGREDO_ELIMINACAO) {
  throw new Error(
    'O worker precisa de KC_ADMIN_URL e KC_SEGREDO_ELIMINACAO para excluir usuários no Keycloak.',
  );
}
const contexto = await NestFactory.createApplicationContext(WorkerModule.com(config), { bufferLogs: true });
const log = contexto.get(Logger);
contexto.useLogger(log);

const webhooks = contexto.get(ServicoDeWebhooks);
const emails = contexto.get(ServicoDeEmails);
const carencia = contexto.get(ServicoDeCarencia);
const conciliacao = contexto.get(ServicoDeConciliacao);
const reembolsos = contexto.get(ServicoDeReembolsos);
const eliminacoes = contexto.get(ServicoDeEliminacaoExterna);
// Pool próprio, pequeno, com o papel que só apaga a fila de e-mails.
const poolDeRetencao = criarPool({ url: config.DB_URL_RETENCAO, maximoDeConexoes: 2 });
const retencao = new ServicoDeRetencao(
  new RetencaoPg(criarBanco(poolDeRetencao)),
  contexto.get<Relogio>(T.RELOGIO),
);

const agendador = new Agendador(log);
agendador.iniciar([
  { nome: 'webhooks', executar: () => webhooks.processarProximo(), intervaloMs: 500 },
  { nome: 'emails', executar: () => emails.enviarProximo(), intervaloMs: 1_000 },
  { nome: 'eliminacao-externa', executar: () => eliminacoes.executarProxima(), intervaloMs: 5_000 },
  { nome: 'carencia', executar: async () => (await carencia.suspenderVencidas()) > 0, intervaloMs: 60_000 },
  {
    nome: 'reembolsos-pendentes',
    // Retorna false: o lote inteiro já foi tentado; a próxima rodada espera o intervalo.
    executar: async () => {
      await reembolsos.reprocessarPendentes();
      return false;
    },
    intervaloMs: 60_000,
  },
  {
    nome: 'conciliacao',
    executar: async () => {
      const r = await conciliacao.conciliar();
      log.log(r, 'conciliação concluída');
      return false;
    },
    intervaloMs: config.CONCILIACAO_INTERVALO_MIN * 60_000,
  },
  // Enquanto apaga lotes cheios, repete logo; quando acaba, espera o intervalo (1 dia por padrão).
  {
    nome: 'retencao',
    executar: () => retencao.apagarLote(),
    intervaloMs: config.RETENCAO_INTERVALO_MIN * 60_000,
  },
]);
const saude = servidorDeSaude(contexto.get<pg.Pool>(T.POOL), config.PORTA_GESTAO);
log.log('worker no ar');

for (const sinal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sinal, () => {
    void (async () => {
      await agendador.encerrar();
      saude.close();
      await poolDeRetencao.end();
      await contexto.close();
      process.exit(0);
    })();
  });
}
