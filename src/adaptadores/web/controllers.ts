import {
  Body,
  Controller,
  Delete,
  type ExecutionContext,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOAuth2, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import type { Assinatura, Fatura, Principal, PrecoComPlano } from '../../aplicacao/modelos.js';
import { ServicoDeAssinaturas, type VisaoDaAssinatura } from '../../aplicacao/servicos/assinaturas.js';
import { ServicoDeCheckout } from '../../aplicacao/servicos/checkout.js';
import { ServicoDeClientes } from '../../aplicacao/servicos/clientes.js';
import { ServicoDeConsultas } from '../../aplicacao/servicos/consultas.js';
import { ServicoDeFaturas } from '../../aplicacao/servicos/faturas.js';
import { ServicoDeIdempotencia } from '../../aplicacao/servicos/idempotencia.js';
import { ServicoDeConciliacao } from '../../aplicacao/servicos/jobs.js';
import { ServicoDePlanos } from '../../aplicacao/servicos/planos.js';
import { ServicoDeReembolsos } from '../../aplicacao/servicos/reembolsos.js';
import { ServicoDeWebhooks } from '../../aplicacao/servicos/webhooks.js';
import { Papeis, Publico, UsuarioAtual } from '../seguranca/autenticacao.guard.js';
import { Validar, esquemas, openapi, type Esquema } from './validacao.js';

// ------------------------------------------------------------------ respostas públicas

const precoPublico = (p: PrecoComPlano) => ({
  id: p.id,
  plano: p.plano.nome,
  codigo: p.plano.codigo,
  nivel: p.plano.nivel,
  valorCentavos: p.valorCentavos,
  intervalo: p.intervalo,
});

/** O cliente não vê ids internos do gateway nem campos de controle. */
const assinaturaDoCliente = (a: VisaoDaAssinatura) => ({
  id: a.id,
  estado: a.estado,
  temAcesso: a.temAcesso,
  precoId: a.precoId,
  precoAgendadoId: a.precoAgendadoId,
  comTrial: a.comTrial,
  trialAte: a.trialAte,
  inicioDoPeriodo: a.inicioDoPeriodo,
  fimDoPeriodo: a.fimDoPeriodo,
  inadimplenteDesde: a.inadimplenteDesde,
  tentativasFalhas: a.tentativasFalhas,
  checkoutUrl: a.estado === 'INCOMPLETA' ? a.checkoutUrl : null,
  criadoEm: a.criadoEm,
});

const assinaturaAdmin = (a: Assinatura) => ({
  ...assinaturaDoCliente({ ...a, temAcesso: false }),
  temAcesso: undefined,
  clienteId: a.clienteId,
  gatewayAssinaturaId: a.gatewayAssinaturaId,
  versao: a.versao,
  atualizadoEm: a.atualizadoEm,
});

const faturaPublica = (f: Fatura) => ({
  id: f.id,
  assinaturaId: f.assinaturaId,
  motivo: f.motivo,
  estado: f.estado,
  valorCentavos: f.valorCentavos,
  valorPagoCentavos: f.valorPagoCentavos,
  tentativas: f.tentativas,
  inicioDoPeriodo: f.inicioDoPeriodo,
  fimDoPeriodo: f.fimDoPeriodo,
  criadoEm: f.criadoEm,
});

const idValido = new Validar(esquemas.uuid);

/** Limite mais baixo no checkout (OWASP API4), lido da configuração da instância (ver http.ts). */
const limiteDoCheckout = (ctx: ExecutionContext): number =>
  Number(ctx.switchToHttp().getRequest<Request>().app.get('limiteDoCheckout') ?? 10);

/** RN-10: executa o comando sob a Idempotency-Key e devolve a resposta guardada nas repetições. */
async function idempotente(
  servico: ServicoDeIdempotencia,
  principal: Principal,
  req: Request,
  res: Response,
  comando: () => Promise<{ status: number; corpo: unknown }>,
): Promise<unknown> {
  const impressao = ServicoDeIdempotencia.impressao(
    req.method,
    (req.route as { path?: string } | undefined)?.path,
    req.params,
    req.body,
  );
  const resultado = await servico.executar(
    principal.sujeito,
    req.header('idempotency-key'),
    impressao,
    async () => {
      const r = await comando();
      return { status: r.status, corpo: JSON.parse(JSON.stringify(r.corpo)) as unknown };
    },
  );
  res.status(resultado.status);
  if (resultado.repetida) res.setHeader('Idempotent-Replayed', 'true');
  return resultado.corpo;
}

const CABECALHO_IDEMPOTENCIA = {
  name: 'Idempotency-Key',
  required: true,
  description: '8 a 100 caracteres [A-Za-z0-9_-]; repita a mesma em novas tentativas.',
};

// ------------------------------------------------------------------ catálogo

@ApiTags('catálogo')
@Controller('planos')
export class CatalogoController {
  constructor(private readonly planos: ServicoDePlanos) {}

  @Get()
  @Publico()
  @ApiOperation({ summary: 'Planos e preços ativos (valores em centavos)' })
  async listar() {
    return (await this.planos.listar()).map(precoPublico);
  }
}

// ------------------------------------------------------------------ checkout

@ApiTags('checkout')
@ApiBearerAuth()
@ApiOAuth2([])
@Controller()
export class CheckoutController {
  constructor(
    private readonly checkout: ServicoDeCheckout,
    private readonly idempotencia: ServicoDeIdempotencia,
  ) {}

  @Post('assinaturas/checkout')
  @Papeis('CLIENTE')
  @Throttle({ padrao: { limit: limiteDoCheckout, ttl: 60_000 } })
  @ApiOperation({ summary: 'Abre o checkout hospedado do gateway (o cartão nunca passa por esta API)' })
  @ApiHeader(CABECALHO_IDEMPOTENCIA)
  @ApiBody({ schema: openapi(esquemas.checkout) })
  iniciar(
    @UsuarioAtual() principal: Principal,
    @Body(new Validar(esquemas.checkout)) corpo: Esquema<'checkout'>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return idempotente(this.idempotencia, principal, req, res, async () => ({
      status: 201,
      corpo: await this.checkout.iniciar(principal, corpo.precoId),
    }));
  }

  // Páginas de retorno do checkout (o estado real chega pelo webhook, não por aqui).
  @Get('checkout/sucesso')
  @Publico()
  @Header('content-type', 'text/html; charset=utf-8')
  sucesso() {
    return '<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Pagamento recebido</title><p>Pagamento recebido. A assinatura é ativada assim que o provedor confirmar (normalmente em segundos).</p></html>';
  }

  @Get('checkout/cancelado')
  @Publico()
  @Header('content-type', 'text/html; charset=utf-8')
  cancelado() {
    return '<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Checkout cancelado</title><p>Checkout cancelado. Nada foi cobrado.</p></html>';
  }
}

// ------------------------------------------------------------------ área do cliente

@ApiTags('minha conta')
@ApiBearerAuth()
@ApiOAuth2([])
@Controller('me')
export class MinhaContaController {
  constructor(
    private readonly assinaturas: ServicoDeAssinaturas,
    private readonly faturas: ServicoDeFaturas,
    private readonly clientes: ServicoDeClientes,
    private readonly idempotencia: ServicoDeIdempotencia,
  ) {}

  @Get('assinatura')
  @Papeis('CLIENTE')
  async minha(@UsuarioAtual() principal: Principal) {
    return assinaturaDoCliente(await this.assinaturas.minha(principal));
  }

  @Post('assinatura/plano')
  @Papeis('CLIENTE')
  @ApiOperation({
    summary: 'Troca de plano: upgrade cobra a diferença agora; downgrade vale no próximo ciclo',
  })
  @ApiHeader(CABECALHO_IDEMPOTENCIA)
  @ApiBody({ schema: openapi(esquemas.trocaDePlano) })
  trocarPlano(
    @UsuarioAtual() principal: Principal,
    @Body(new Validar(esquemas.trocaDePlano)) corpo: Esquema<'trocaDePlano'>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return idempotente(this.idempotencia, principal, req, res, async () => ({
      status: 200,
      corpo: await this.assinaturas.trocarPlano(principal, corpo.precoId),
    }));
  }

  @Post('assinatura/cancelamento')
  @Papeis('CLIENTE')
  @ApiOperation({ summary: 'Agenda o cancelamento para o fim do período pago' })
  @ApiHeader(CABECALHO_IDEMPOTENCIA)
  cancelar(
    @UsuarioAtual() principal: Principal,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return idempotente(this.idempotencia, principal, req, res, async () => ({
      status: 200,
      corpo: assinaturaDoCliente(await this.assinaturas.cancelar(principal)),
    }));
  }

  @Delete('assinatura/cancelamento')
  @Papeis('CLIENTE')
  @ApiOperation({ summary: 'Desfaz o cancelamento agendado' })
  async desfazer(@UsuarioAtual() principal: Principal) {
    return assinaturaDoCliente(await this.assinaturas.desfazerCancelamento(principal));
  }

  @Get('faturas')
  @Papeis('CLIENTE')
  async minhasFaturas(
    @UsuarioAtual() principal: Principal,
    @Query(new Validar(esquemas.pagina)) q: Esquema<'pagina'>,
  ) {
    const pagina = await this.faturas.minhas(principal, q.cursor ?? null, q.limite);
    return { itens: pagina.itens.map(faturaPublica), proximoCursor: pagina.proximoCursor };
  }

  @Get('dados')
  @Papeis('CLIENTE')
  // Exportação inteira é mais cara que as outras leituras e não deve ficar em cache nenhum.
  @Throttle({ padrao: { limit: 5, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'LGPD art. 18, II e V: exporta em JSON tudo o que o sistema guarda sobre o titular',
  })
  async meusDados(@UsuarioAtual() principal: Principal) {
    return this.clientes.exportar(principal);
  }

  @Delete()
  @Papeis('CLIENTE')
  @HttpCode(204)
  @ApiOperation({
    summary: 'LGPD: anonimiza a conta (exige assinatura encerrada); recibos ficam por obrigação fiscal',
  })
  async excluirConta(@UsuarioAtual() principal: Principal) {
    await this.clientes.anonimizar(principal);
  }
}

// ------------------------------------------------------------------ recursos por id (BOLA)

@ApiTags('consulta')
@ApiBearerAuth()
@ApiOAuth2([])
@Controller()
export class ConsultaController {
  constructor(
    private readonly assinaturas: ServicoDeAssinaturas,
    private readonly faturas: ServicoDeFaturas,
  ) {}

  @Get('assinaturas/:id')
  @Papeis('CLIENTE', 'SUPORTE', 'ADMIN')
  @ApiOperation({
    summary: 'Cliente vê só a própria (outra responde 404); SUPORTE e ADMIN veem qualquer uma',
  })
  async assinatura(@UsuarioAtual() principal: Principal, @Param('id', idValido) id: string) {
    return assinaturaDoCliente(await this.assinaturas.porId(principal, id));
  }

  @Get('faturas/:id')
  @Papeis('CLIENTE', 'SUPORTE', 'ADMIN')
  @ApiOperation({ summary: 'Fatura com os pagamentos (sem ids do gateway); cliente vê só as próprias' })
  async fatura(@UsuarioAtual() principal: Principal, @Param('id', idValido) id: string) {
    const f = await this.faturas.porId(principal, id);
    return {
      ...faturaPublica(f),
      pagamentos: f.pagamentos.map((p) => ({
        id: p.id,
        valorCentavos: p.valorCentavos,
        reembolsadoCentavos: p.reembolsadoCentavos,
        pagoEm: p.pagoEm,
      })),
    };
  }
}

// ------------------------------------------------------------------ administração

@ApiTags('administração')
@ApiBearerAuth()
@ApiOAuth2([])
@Controller('admin')
export class AdminController {
  constructor(
    private readonly assinaturas: ServicoDeAssinaturas,
    private readonly reembolsos: ServicoDeReembolsos,
    private readonly consultas: ServicoDeConsultas,
    private readonly conciliacao: ServicoDeConciliacao,
    private readonly idempotencia: ServicoDeIdempotencia,
    private readonly faturas: ServicoDeFaturas,
  ) {}

  @Get('assinaturas/:id/faturas')
  @Papeis('SUPORTE', 'ADMIN')
  @ApiOperation({ summary: 'Faturas de uma assinatura (o detalhe da fatura lista os pagamentos)' })
  async faturasDaAssinatura(
    @Param('id', idValido) id: string,
    @Query(new Validar(esquemas.pagina)) q: Esquema<'pagina'>,
  ) {
    const pagina = await this.faturas.daAssinatura(id, q.cursor ?? null, q.limite);
    return { itens: pagina.itens.map(faturaPublica), proximoCursor: pagina.proximoCursor };
  }

  @Get('assinaturas')
  @Papeis('SUPORTE', 'ADMIN')
  async listar(@Query(new Validar(esquemas.filtroAdmin)) q: Esquema<'filtroAdmin'>) {
    const pagina = await this.assinaturas.listar(
      { ...(q.estado ? { estado: q.estado } : {}), ...(q.clienteId ? { clienteId: q.clienteId } : {}) },
      q.cursor ?? null,
      q.limite,
    );
    return { itens: pagina.itens.map(assinaturaAdmin), proximoCursor: pagina.proximoCursor };
  }

  @Post('pagamentos/:id/reembolsos')
  @Papeis('ADMIN')
  @ApiOperation({ summary: 'Reembolso total ou parcial, com motivo (só ADMIN)' })
  @ApiHeader(CABECALHO_IDEMPOTENCIA)
  @ApiBody({ schema: openapi(esquemas.reembolso) })
  reembolsar(
    @UsuarioAtual() principal: Principal,
    @Param('id', idValido) id: string,
    @Body(new Validar(esquemas.reembolso)) corpo: Esquema<'reembolso'>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return idempotente(this.idempotencia, principal, req, res, async () => ({
      status: 201,
      corpo: await this.reembolsos.reembolsar(principal, id, corpo.valorCentavos, corpo.motivo),
    }));
  }

  @Get('pagamentos/:id/reembolsos')
  @Papeis('SUPORTE', 'ADMIN')
  reembolsosDoPagamento(@Param('id', idValido) id: string) {
    return this.consultas.reembolsosDoPagamento(id);
  }

  @Get('divergencias')
  @Papeis('SUPORTE', 'ADMIN')
  divergencias(@Query(new Validar(esquemas.pagina)) q: Esquema<'pagina'>) {
    return this.consultas.divergencias(q.cursor ?? null, q.limite);
  }

  @Post('conciliacoes')
  @Papeis('ADMIN')
  @HttpCode(200)
  @ApiOperation({ summary: 'Roda a conciliação agora (também roda no worker, uma vez por dia)' })
  conciliar() {
    return this.conciliacao.conciliar();
  }

  @Get('auditoria')
  @Papeis('ADMIN')
  auditoria(@Query(new Validar(esquemas.filtroAuditoria)) q: Esquema<'filtroAuditoria'>) {
    return this.consultas.auditoria(
      {
        ...(q.entidade ? { entidade: q.entidade } : {}),
        ...(q.entidadeId ? { entidadeId: q.entidadeId } : {}),
      },
      q.cursor ?? null,
      q.limite,
    );
  }
}

// ------------------------------------------------------------------ webhook

@ApiTags('webhook')
@Controller('webhooks')
export class WebhookController {
  constructor(private readonly webhooks: ServicoDeWebhooks) {}

  /**
   * Público, mas só aceita corpo assinado pelo gateway (Stripe-Signature sobre o corpo cru).
   * Sem limite por IP: o gateway manda rajadas legítimas e a assinatura já barra o resto.
   */
  @Post('stripe')
  @Publico()
  @SkipThrottle()
  @HttpCode(200)
  async receber(@Req() req: Request & { rawBody?: Buffer }) {
    const corpo = req.rawBody ?? Buffer.alloc(0);
    const { duplicado } = await this.webhooks.receber(corpo, req.header('stripe-signature'));
    return { recebido: true, duplicado };
  }
}

export const CONTROLLERS = [
  CatalogoController,
  CheckoutController,
  MinhaContaController,
  ConsultaController,
  AdminController,
  WebhookController,
];
