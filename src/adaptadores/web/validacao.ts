import { type PipeTransform } from '@nestjs/common';
import { z } from 'zod';
import { ESTADOS } from '../../dominio/estado-assinatura.js';

export class ErroDeValidacao extends Error {
  constructor(readonly campos: { campo: string; mensagem: string }[]) {
    super('Requisição inválida');
  }
}

/** Valida com zod. Os esquemas são strict(): campo a mais é erro (mass assignment). */
export class Validar<T> implements PipeTransform<unknown, T> {
  constructor(private readonly esquema: z.ZodType<T>) {}

  transform(valor: unknown): T {
    const r = this.esquema.safeParse(valor ?? {});
    if (!r.success) {
      throw new ErroDeValidacao(
        r.error.issues.map((i) => ({ campo: i.path.join('.') || '(corpo)', mensagem: i.message })),
      );
    }
    return r.data;
  }
}

export const esquemas = {
  checkout: z.object({ precoId: z.uuid() }).strict(),
  trocaDePlano: z.object({ precoId: z.uuid() }).strict(),
  reembolso: z
    .object({
      valorCentavos: z.number().int().positive().max(100_000_000),
      motivo: z.string().trim().min(5).max(500),
    })
    .strict(),
  pagina: z
    .object({
      cursor: z.string().max(200).optional(),
      limite: z.coerce.number().int().min(1).max(100).default(20),
    })
    .strict(),
  filtroAdmin: z
    .object({
      cursor: z.string().max(200).optional(),
      limite: z.coerce.number().int().min(1).max(100).default(20),
      estado: z.enum(ESTADOS).optional(),
      clienteId: z.uuid().optional(),
    })
    .strict(),
  filtroAuditoria: z
    .object({
      cursor: z.string().max(200).optional(),
      limite: z.coerce.number().int().min(1).max(100).default(20),
      entidade: z.string().max(50).optional(),
      entidadeId: z.string().max(100).optional(),
    })
    .strict(),
  uuid: z.uuid(),
};

export type Esquema<K extends keyof typeof esquemas> = z.infer<(typeof esquemas)[K]>;

/** Documentação OpenAPI a partir do mesmo esquema que valida. */
export const openapi = (esquema: z.ZodType): Record<string, unknown> =>
  z.toJSONSchema(esquema, { target: 'openapi-3.0' });
