import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import request from 'supertest';
import type { Papel } from '../../src/aplicacao/modelos.js';
import type { EnviadorDeEmail, ProvedorDeIdentidade, Relogio } from '../../src/aplicacao/portas.js';
import { ServicoDeEliminacaoExterna } from '../../src/aplicacao/servicos/eliminacao-externa.js';
import { ServicoDePlanos } from '../../src/aplicacao/servicos/planos.js';
import { ServicoDeEmails } from '../../src/aplicacao/servicos/jobs.js';
import { ServicoDeWebhooks } from '../../src/aplicacao/servicos/webhooks.js';
import { T } from '../../src/adaptadores/nucleo.module.js';
import { VerificadorDeToken } from '../../src/adaptadores/seguranca/token.js';
import { AppModule } from '../../src/adaptadores/web/app.module.js';
import { configurarHttp } from '../../src/adaptadores/web/http.js';
import { carregarConfiguracao } from '../../src/config/configuracao.js';
import { criarSimulador, type OpcoesDoSimulador, type Simulador } from '../../src/simulador/simulador.js';
import { criarBancoDeTeste, type BancoDeTeste } from './banco.js';

export const EMISSOR = 'http://keycloak.teste/realms/pagamentos';
export const AUDIENCIA = 'pagamentos-api';

export class RelogioDeTeste implements Relogio {
  private deslocamentoMs = 0;
  agora(): Date {
    return new Date(Date.now() + this.deslocamentoMs);
  }
  avancarDias(dias: number): void {
    this.deslocamentoMs += dias * 86_400_000;
  }
  voltarAoNormal(): void {
    this.deslocamentoMs = 0;
  }
}

export class CaixaDeEmails implements EnviadorDeEmail {
  readonly enviados: { para: string; assunto: string; texto: string }[] = [];
  falhar = false;
  enviar(m: { para: string; assunto: string; texto: string }): Promise<void> {
    if (this.falhar) return Promise.reject(new Error('SMTP fora do ar (simulado)'));
    this.enviados.push(m);
    return Promise.resolve();
  }
}

/** Keycloak de mentira: guarda os subs excluídos; pode falhar para testar a retentativa. */
export class IdentidadeDeTeste implements ProvedorDeIdentidade {
  readonly excluidos: string[] = [];
  falhar = false;
  excluirUsuario(sujeito: string): Promise<void> {
    if (this.falhar) return Promise.reject(new Error('Keycloak fora do ar (simulado)'));
    this.excluidos.push(sujeito);
    return Promise.resolve();
  }
}

export type Usuario = 'cliente1' | 'cliente2' | 'cliente3' | 'suporte' | 'admin' | 'semPapel';

const USUARIOS: Record<Usuario, { sub: string; email: string; nome: string; papeis: Papel[] }> = {
  cliente1: {
    sub: '00000000-0000-4000-8000-000000000001',
    email: 'cliente1@exemplo.test',
    nome: 'Cliente Um',
    papeis: ['CLIENTE'],
  },
  cliente2: {
    sub: '00000000-0000-4000-8000-000000000002',
    email: 'cliente2@exemplo.test',
    nome: 'Cliente Dois',
    papeis: ['CLIENTE'],
  },
  cliente3: {
    sub: '00000000-0000-4000-8000-000000000003',
    email: 'Cliente.Tres+promo@gmail.com',
    nome: 'Cliente Três',
    papeis: ['CLIENTE'],
  },
  suporte: {
    sub: '00000000-0000-4000-8000-000000000004',
    email: 'suporte@exemplo.test',
    nome: 'Suporte',
    papeis: ['SUPORTE'],
  },
  admin: {
    sub: '00000000-0000-4000-8000-000000000005',
    email: 'admin@exemplo.test',
    nome: 'Admin',
    papeis: ['ADMIN'],
  },
  semPapel: {
    sub: '00000000-0000-4000-8000-000000000006',
    email: 'nada@exemplo.test',
    nome: 'Sem Papel',
    papeis: [],
  },
};

export interface AplicacaoDeTeste {
  app: INestApplication;
  url: string;
  http: ReturnType<typeof request>;
  banco: BancoDeTeste;
  simulador: Simulador;
  opcoesDoSimulador: OpcoesDoSimulador;
  relogio: RelogioDeTeste;
  emails: CaixaDeEmails;
  identidade: IdentidadeDeTeste;
  chaveDoSimulador: string;
  /** Roda a fila de eliminação nos terceiros até esvaziar (o que o worker faria). */
  eliminarExternos(): Promise<number>;
  token(usuario: Usuario, extras?: Record<string, unknown>): Promise<string>;
  /** Entrega os webhooks pendentes e processa a caixa de entrada até esvaziar. */
  processarTudo(ordem?: Parameters<Simulador['entregarPendentes']>[0]): Promise<void>;
  enviarEmails(): Promise<number>;
  precos(): Promise<{ id: string; codigo: string; valorCentavos: number }[]>;
  fechar(): Promise<void>;
}

export async function subirAplicacao(ambiente: Record<string, string> = {}): Promise<AplicacaoDeTeste> {
  const banco = await criarBancoDeTeste();
  const chaveDoSimulador = 'sk_test_simulador_de_teste_local';
  const segredo = 'whsec_teste_local_0123456789abcdef';
  const opcoesDoSimulador: OpcoesDoSimulador = {
    chaveDaApi: chaveDoSimulador,
    segredoDoWebhook: segredo,
    urlDoWebhook: null,
    urlPublica: 'http://simulador.teste',
    entregaAutomatica: false,
  };
  const simulador = criarSimulador(opcoesDoSimulador);
  const servidorDoSimulador: Server = simulador.app.listen(0);
  const portaDoSimulador = (servidorDoSimulador.address() as AddressInfo).port;

  const config = carregarConfiguracao({
    AMBIENTE: 'teste',
    DB_URL: banco.urlApp,
    OIDC_EMISSOR: EMISSOR,
    OIDC_JWKS_URL: 'http://keycloak.teste/certs',
    STRIPE_API_KEY: chaveDoSimulador,
    STRIPE_API_URL: `http://127.0.0.1:${portaDoSimulador}`,
    STRIPE_WEBHOOK_SECRET: segredo,
    STRIPE_TIMEOUT_MS: '5000',
    CHAVE_HASH_EMAIL: 'chave-de-hash-de-email-so-para-teste-0123456789',
    LOG_NIVEL: 'silent',
    SWAGGER: 'false',
    ...ambiente,
  });

  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'teste', alg: 'RS256' };
  const relogio = new RelogioDeTeste();
  const emails = new CaixaDeEmails();
  const identidade = new IdentidadeDeTeste();

  const modulo = await Test.createTestingModule({ imports: [AppModule.com(config)] })
    .overrideProvider(VerificadorDeToken)
    .useValue(new VerificadorDeToken(createLocalJWKSet({ keys: [jwk] }), EMISSOR, AUDIENCIA))
    .overrideProvider(T.RELOGIO)
    .useValue(relogio)
    .overrideProvider(T.ENVIADOR_EMAIL)
    .useValue(emails)
    .overrideProvider(T.IDENTIDADE)
    .useValue(identidade)
    .compile();
  const app = modulo.createNestApplication<NestExpressApplication>({ rawBody: true, logger: false });
  configurarHttp(app, config);
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  opcoesDoSimulador.urlDoWebhook = `${url.replace('[::1]', '127.0.0.1')}/webhooks/stripe`;
  await app.get(ServicoDePlanos).sincronizarCatalogo();

  const webhooks = app.get(ServicoDeWebhooks);
  const servicoDeEmails = app.get(ServicoDeEmails);
  const eliminacoes = app.get(ServicoDeEliminacaoExterna);

  return {
    app,
    url,
    http: request(app.getHttpServer()),
    banco,
    simulador,
    opcoesDoSimulador,
    relogio,
    emails,
    identidade,
    chaveDoSimulador,
    async eliminarExternos() {
      let n = 0;
      while (await eliminacoes.executarProxima()) n++;
      return n;
    },
    async token(usuario, extras = {}) {
      const u = USUARIOS[usuario];
      // As claims padrão vêm primeiro; extras (iss, aud, exp adulterados) prevalecem.
      const agora = Math.floor(Date.now() / 1000);
      return new SignJWT({
        sub: u.sub,
        iss: EMISSOR,
        aud: AUDIENCIA,
        iat: agora,
        exp: agora + 300,
        email: u.email,
        name: u.nome,
        realm_access: { roles: u.papeis },
        ...extras,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'teste' })
        .sign(privateKey);
    },
    async processarTudo(ordem) {
      for (let rodada = 0; rodada < 50; rodada++) {
        const entregues = await simulador.entregarPendentes(ordem);
        let processados = 0;
        while (await webhooks.processarProximo()) processados++;
        if (entregues === 0 && processados === 0) return;
      }
      throw new Error('a fila de webhooks não esvaziou');
    },
    async enviarEmails() {
      let n = 0;
      while (await servicoDeEmails.enviarProximo()) n++;
      return n;
    },
    async precos() {
      const r = await request(app.getHttpServer()).get('/planos').expect(200);
      return r.body as { id: string; codigo: string; valorCentavos: number }[];
    },
    async fechar() {
      await app.close();
      await new Promise((r) => servidorDoSimulador.close(r));
      await banco.fechar();
    },
  };
}
