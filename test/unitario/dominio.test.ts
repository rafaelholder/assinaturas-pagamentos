import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DIAS_DE_CARENCIA,
  carenciaVencida,
  temAcesso,
  tentativasEsgotadas,
} from '../../src/dominio/carencia.js';
import { centavos, formatarBRL, somar, subtrair } from '../../src/dominio/dinheiro.js';
import { ErroDeDominio } from '../../src/dominio/erros.js';
import {
  ESTADOS,
  TRANSICOES,
  podeTransicionar,
  transicionar,
  type EstadoAssinatura,
} from '../../src/dominio/estado-assinatura.js';
import { ehUpgrade, valorProporcional } from '../../src/dominio/proporcional.js';
import {
  estadoCorrespondente,
  precosAposSincronizar,
  type SituacaoNoGateway,
} from '../../src/dominio/sincronizacao.js';
import { impressaoDoEmail, normalizarEmail } from '../../src/dominio/trial.js';

const DIA = 86_400_000;

describe('RN-01 dinheiro em centavos', () => {
  it('aceita só inteiros não negativos', () => {
    expect(centavos(2990)).toBe(2990);
    for (const invalido of [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, Infinity]) {
      expect(() => centavos(invalido)).toThrow(ErroDeDominio);
    }
  });

  it('soma e subtrai sem ficar negativo', () => {
    expect(somar(100, 250)).toBe(350);
    expect(subtrair(250, 100)).toBe(150);
    expect(() => subtrair(100, 250)).toThrow(/negativo/);
  });

  it('formata em reais só para exibição', () => {
    expect(formatarBRL(2990).replace(/\s/g, ' ')).toBe('R$ 29,90');
  });
});

describe('RN-02 máquina de estados', () => {
  it('CANCELADA é final', () => {
    for (const destino of ESTADOS) {
      if (destino !== 'CANCELADA') expect(podeTransicionar('CANCELADA', destino)).toBe(false);
    }
  });

  it('a tabela inteira: só o que está listado passa', () => {
    for (const de of ESTADOS) {
      for (const para of ESTADOS) {
        const permitido = de === para || TRANSICOES[de].includes(para);
        if (permitido) expect(transicionar(de, para)).toBe(para);
        else expect(() => transicionar(de, para)).toThrow(/não é permitida/);
      }
    }
  });

  it('caminhos de negócio esperados existem', () => {
    const caminhos: EstadoAssinatura[][] = [
      ['INCOMPLETA', 'TRIAL', 'ATIVA', 'INADIMPLENTE', 'SUSPENSA', 'ATIVA'],
      ['INCOMPLETA', 'ATIVA', 'CANCELAMENTO_AGENDADO', 'ATIVA', 'CANCELAMENTO_AGENDADO', 'CANCELADA'],
      ['INCOMPLETA', 'CANCELADA'],
    ];
    for (const caminho of caminhos) {
      caminho.reduce((atual, proximo) => transicionar(atual, proximo));
    }
  });

  it('propriedade: qualquer sequência de tentativas mantém um estado válido e nunca sai de CANCELADA', async () => {
    await fc.assert(
      fc.property(fc.array(fc.constantFrom(...ESTADOS), { maxLength: 40 }), (pedidos) => {
        let estado: EstadoAssinatura = 'INCOMPLETA';
        let cancelou = false;
        for (const pedido of pedidos) {
          try {
            estado = transicionar(estado, pedido);
          } catch {
            // recusada: o estado não muda
          }
          if (cancelou) expect(estado).toBe('CANCELADA');
          if (estado === 'CANCELADA') cancelou = true;
          expect(ESTADOS).toContain(estado);
        }
      }),
    );
  });
});

describe('RN-03 trial uma vez por e-mail', () => {
  it('normaliza maiúsculas, +sufixo e pontos do Gmail', () => {
    expect(normalizarEmail('  Fulano.Silva+promo@GMAIL.com ')).toBe('fulanosilva@gmail.com');
    expect(normalizarEmail('fulano.silva@googlemail.com')).toBe('fulanosilva@gmail.com');
    expect(normalizarEmail('a.b+x@exemplo.test')).toBe('a.b@exemplo.test');
    // Achado do teste de propriedade: '+x' sozinho é um usuário válido e não pode sumir.
    expect(normalizarEmail('+promo@exemplo.test')).toBe('+promo@exemplo.test');
  });

  it('recusa e-mail sem usuário ou domínio', () => {
    for (const ruim of ['semarroba', '@exemplo.test', 'fulano@']) {
      expect(() => normalizarEmail(ruim)).toThrow(TypeError);
    }
  });

  it('a impressão é igual para variações do mesmo e-mail e depende da chave', () => {
    const a = impressaoDoEmail('Fulano.Silva+1@gmail.com', 'chave-1');
    expect(impressaoDoEmail('fulanosilva@gmail.com', 'chave-1')).toBe(a);
    expect(impressaoDoEmail('fulanosilva@gmail.com', 'chave-2')).not.toBe(a);
    expect(a).not.toContain('fulano');
  });

  it('propriedade: normalizar é idempotente', async () => {
    await fc.assert(
      fc.property(fc.emailAddress(), (email) => {
        const uma = normalizarEmail(email);
        expect(normalizarEmail(uma)).toBe(uma);
      }),
    );
  });
});

describe('RN-04 proporcional e upgrade', () => {
  const inicio = new Date('2026-12-01T00:00:00Z');
  const fim = new Date('2026-12-31T00:00:00Z');

  it('metade do período restante cobra metade da diferença, arredondando para baixo', () => {
    const agora = new Date(inicio.getTime() + (fim.getTime() - inicio.getTime()) / 2);
    expect(
      valorProporcional({
        valorAtual: 2990,
        valorNovo: 7990,
        inicioDoPeriodo: inicio,
        fimDoPeriodo: fim,
        agora,
      }),
    ).toBe(2500);
    expect(
      valorProporcional({
        valorAtual: 2990,
        valorNovo: 7991,
        inicioDoPeriodo: inicio,
        fimDoPeriodo: fim,
        agora,
      }),
    ).toBe(2500);
  });

  it('downgrade não gera crédito nem cobrança', () => {
    expect(
      valorProporcional({
        valorAtual: 7990,
        valorNovo: 2990,
        inicioDoPeriodo: inicio,
        fimDoPeriodo: fim,
        agora: inicio,
      }),
    ).toBe(0);
  });

  it('período sem duração é erro', () => {
    expect(() =>
      valorProporcional({ valorAtual: 1, valorNovo: 2, inicioDoPeriodo: fim, fimDoPeriodo: fim, agora: fim }),
    ).toThrow(ErroDeDominio);
  });

  it('propriedade: o proporcional fica entre 0 e a diferença cheia e nunca é fracionário', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: -5 * DIA, max: 40 * DIA }),
        (atual, novo, deslocamento) => {
          const agora = new Date(inicio.getTime() + deslocamento);
          const v = valorProporcional({
            valorAtual: atual,
            valorNovo: novo,
            inicioDoPeriodo: inicio,
            fimDoPeriodo: fim,
            agora,
          });
          expect(Number.isInteger(v)).toBe(true);
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(Math.max(novo - atual, 0));
        },
      ),
    );
  });

  it('upgrade é subir de nível; no mesmo nível decide o preço', () => {
    expect(ehUpgrade({ nivel: 1, valorCentavos: 9000 }, { nivel: 2, valorCentavos: 100 })).toBe(true);
    expect(ehUpgrade({ nivel: 2, valorCentavos: 100 }, { nivel: 1, valorCentavos: 9000 })).toBe(false);
    expect(ehUpgrade({ nivel: 1, valorCentavos: 100 }, { nivel: 1, valorCentavos: 200 })).toBe(true);
  });
});

describe('RN-05 carência e tentativas', () => {
  const desde = new Date('2026-12-01T12:00:00Z');

  it('acesso continua por 7 dias depois da falha', () => {
    expect(temAcesso('INADIMPLENTE', desde, new Date(desde.getTime() + (DIAS_DE_CARENCIA * DIA - 1)))).toBe(
      true,
    );
    expect(temAcesso('INADIMPLENTE', desde, new Date(desde.getTime() + DIAS_DE_CARENCIA * DIA))).toBe(false);
    expect(carenciaVencida(desde, new Date(desde.getTime() + 8 * DIA))).toBe(true);
  });

  it('quem tem acesso por estado', () => {
    const agora = new Date();
    expect(temAcesso('TRIAL', null, agora)).toBe(true);
    expect(temAcesso('ATIVA', null, agora)).toBe(true);
    expect(temAcesso('CANCELAMENTO_AGENDADO', null, agora)).toBe(true);
    expect(temAcesso('INADIMPLENTE', null, agora)).toBe(false);
    expect(temAcesso('SUSPENSA', desde, agora)).toBe(false);
    expect(temAcesso('CANCELADA', null, agora)).toBe(false);
    expect(temAcesso('INCOMPLETA', null, agora)).toBe(false);
  });

  it('a quarta falha esgota as tentativas', () => {
    expect(tentativasEsgotadas(3)).toBe(false);
    expect(tentativasEsgotadas(4)).toBe(true);
  });
});

describe('Sincronização com o gateway', () => {
  const situacoes: SituacaoNoGateway[] = [
    'INCOMPLETA',
    'EXPIRADA',
    'TRIAL',
    'ATIVA',
    'EM_ATRASO',
    'NAO_PAGA',
    'CANCELADA',
  ];

  it('mapeia cada situação', () => {
    expect(estadoCorrespondente('TRIAL', false, 'INCOMPLETA')).toBe('TRIAL');
    expect(estadoCorrespondente('ATIVA', true, 'ATIVA')).toBe('CANCELAMENTO_AGENDADO');
    expect(estadoCorrespondente('TRIAL', true, 'TRIAL')).toBe('CANCELAMENTO_AGENDADO');
    expect(estadoCorrespondente('EM_ATRASO', false, 'ATIVA')).toBe('INADIMPLENTE');
    expect(estadoCorrespondente('EM_ATRASO', false, 'SUSPENSA')).toBe('SUSPENSA');
    expect(estadoCorrespondente('NAO_PAGA', false, 'INADIMPLENTE')).toBe('SUSPENSA');
    expect(estadoCorrespondente('EXPIRADA', false, 'INCOMPLETA')).toBe('CANCELADA');
    expect(estadoCorrespondente('CANCELADA', false, 'ATIVA')).toBe('CANCELADA');
    expect(estadoCorrespondente('INCOMPLETA', false, 'INCOMPLETA')).toBe('INCOMPLETA');
  });

  it('propriedade: o resultado é sempre um estado conhecido', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...situacoes), fc.boolean(), fc.constantFrom(...ESTADOS), (s, c, atual) => {
        expect(ESTADOS).toContain(estadoCorrespondente(s, c, atual));
      }),
    );
  });

  it('downgrade agendado segura o preço até o período virar', () => {
    const inicio = new Date('2026-12-01T00:00:00Z');
    const local = { precoId: 'pro', precoAgendadoId: 'basico', inicioDoPeriodo: inicio };
    expect(precosAposSincronizar(local, { precoId: 'basico', inicioDoPeriodo: inicio })).toEqual({
      precoId: 'pro',
      precoAgendadoId: 'basico',
    });
    expect(
      precosAposSincronizar(local, { precoId: 'basico', inicioDoPeriodo: new Date('2026-12-31T00:00:00Z') }),
    ).toEqual({
      precoId: 'basico',
      precoAgendadoId: null,
    });
    expect(
      precosAposSincronizar(
        { ...local, precoAgendadoId: null },
        { precoId: 'equipe', inicioDoPeriodo: inicio },
      ),
    ).toEqual({
      precoId: 'equipe',
      precoAgendadoId: null,
    });
  });
});
