import { tentativasEsgotadas } from '../../dominio/carencia.js';
import { podeTransicionar, type EstadoAssinatura } from '../../dominio/estado-assinatura.js';
import { estadoCorrespondente, precosAposSincronizar } from '../../dominio/sincronizacao.js';
import { mensagens, type Mensagem } from '../mensagens.js';
import type { Assinatura } from '../modelos.js';
import type { AssinaturaNoGateway, Repositorios } from '../portas.js';

export interface ContextoDeSincronizacao {
  ator: string;
  agora: Date;
  /** Momento do fato no gateway (created do evento); vira o novo ultimoEventoEm. */
  momentoDoEvento: Date | null;
}

/**
 * Aplica à assinatura local (já travada com FOR UPDATE) o estado lido agora do gateway.
 * Nunca força uma transição fora da tabela (RN-02): o que não encaixa vira divergência para
 * revisão humana (RN-08), sem corrigir sozinho.
 */
export async function aplicarEstadoDoGateway(
  r: Repositorios,
  local: Assinatura,
  gateway: AssinaturaNoGateway,
  contexto: ContextoDeSincronizacao,
): Promise<Assinatura> {
  const alvo = estadoCorrespondente(gateway.situacao, gateway.cancelarNoFim, local.estado);
  let estado: EstadoAssinatura = local.estado;
  if (alvo !== local.estado) {
    if (podeTransicionar(local.estado, alvo)) {
      estado = alvo;
    } else {
      await r.divergencias.registrar(
        { assinaturaId: local.id, campo: 'estado', valorLocal: local.estado, valorGateway: alvo },
        contexto.agora,
      );
    }
  }

  let precos = { precoId: local.precoId, precoAgendadoId: local.precoAgendadoId };
  const precoNoGateway = await r.planos.precoPorGatewayId(gateway.precoGatewayId);
  if (precoNoGateway) {
    precos = precosAposSincronizar(
      { ...precos, inicioDoPeriodo: local.inicioDoPeriodo },
      { precoId: precoNoGateway.id, inicioDoPeriodo: gateway.inicioDoPeriodo },
    );
  } else {
    await r.divergencias.registrar(
      {
        assinaturaId: local.id,
        campo: 'preco',
        valorLocal: local.precoId,
        valorGateway: gateway.precoGatewayId,
      },
      contexto.agora,
    );
  }

  const voltouAPagar = estado === 'ATIVA' || estado === 'TRIAL' || estado === 'CANCELAMENTO_AGENDADO';
  const novo: Assinatura = {
    ...local,
    ...precos,
    estado,
    gatewayAssinaturaId: local.gatewayAssinaturaId ?? gateway.id,
    trialAte: gateway.trialAte,
    inicioDoPeriodo: gateway.inicioDoPeriodo,
    fimDoPeriodo: gateway.fimDoPeriodo,
    inadimplenteDesde:
      estado === 'INADIMPLENTE' || estado === 'SUSPENSA' ? (local.inadimplenteDesde ?? contexto.agora) : null,
    tentativasFalhas: voltouAPagar ? 0 : local.tentativasFalhas,
    ultimoEventoEm: maisRecente(local.ultimoEventoEm, contexto.momentoDoEvento),
  };

  if (local.estado === 'INCOMPLETA' && estado === 'TRIAL') await r.trials.consumir(local.id);
  if (local.estado === 'INCOMPLETA' && estado !== 'TRIAL' && estado !== 'INCOMPLETA')
    await r.trials.liberar(local.id);

  const salvo = await r.assinaturas.atualizar(novo, contexto.agora);
  if (estado !== local.estado) {
    await registrarMudanca(r, local, salvo, contexto.ator);
  }
  return salvo;
}

/** RN-05: na quarta falha a assinatura inadimplente é suspensa. */
export async function registrarFalhaDeCobranca(
  r: Repositorios,
  local: Assinatura,
  tentativas: number,
  contexto: ContextoDeSincronizacao,
): Promise<Assinatura> {
  const total = Math.max(local.tentativasFalhas, tentativas);
  let novo: Assinatura = { ...local, tentativasFalhas: total };
  if (tentativasEsgotadas(total) && local.estado === 'INADIMPLENTE') {
    novo = { ...novo, estado: 'SUSPENSA' };
  }
  const salvo = await r.assinaturas.atualizar(novo, contexto.agora);
  if (salvo.estado !== local.estado) await registrarMudanca(r, local, salvo, contexto.ator);
  return salvo;
}

export async function registrarMudanca(
  r: Repositorios,
  antes: Assinatura,
  depois: Assinatura,
  ator: string,
): Promise<void> {
  await r.auditoria.registrar({
    ator,
    acao: 'ASSINATURA_ESTADO_ALTERADO',
    entidade: 'assinatura',
    entidadeId: depois.id,
    detalhes: { de: antes.estado, para: depois.estado, precoId: depois.precoId },
  });
  const mensagem = mensagemDaTransicao(antes, depois);
  if (!mensagem) return;
  const cliente = await r.clientes.porId(depois.clienteId);
  if (!cliente || cliente.anonimizadoEm) return;
  await r.emails.enfileirar({ clienteId: cliente.id, para: cliente.email, ...mensagem(cliente.nome) });
}

function mensagemDaTransicao(antes: Assinatura, depois: Assinatura): ((nome: string) => Mensagem) | null {
  switch (depois.estado) {
    case 'TRIAL':
      return antes.estado === 'INCOMPLETA' ? (n) => mensagens.trialIniciado(n, depois.trialAte) : null;
    case 'ATIVA':
      return antes.estado === 'SUSPENSA' || antes.estado === 'INADIMPLENTE'
        ? mensagens.assinaturaReativada
        : null;
    case 'CANCELAMENTO_AGENDADO':
      return (n) => mensagens.cancelamentoAgendado(n, depois.fimDoPeriodo);
    case 'SUSPENSA':
      return mensagens.assinaturaSuspensa;
    case 'CANCELADA':
      return antes.estado === 'INCOMPLETA' ? null : mensagens.assinaturaEncerrada;
    case 'INCOMPLETA':
    case 'INADIMPLENTE':
      return null;
  }
}

function maisRecente(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}
