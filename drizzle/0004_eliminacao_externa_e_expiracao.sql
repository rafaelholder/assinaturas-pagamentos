-- LGPD (docs/seguranca.md): eliminação nos terceiros (Stripe e Keycloak) agendada pela exclusão
-- de conta e executada pelo worker; expiração das chaves de idempotência em 24 h.
-- Gerado pelo drizzle-kit; permissões acrescentadas à mão.
CREATE TABLE "eliminacao_externa" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"cliente_id" uuid,
	"destino" text NOT NULL,
	"referencia" text,
	"estado" text DEFAULT 'PENDENTE' NOT NULL,
	"tentativas" integer DEFAULT 0 NOT NULL,
	"disponivel_em" timestamp with time zone DEFAULT now() NOT NULL,
	"erro" text,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"concluido_em" timestamp with time zone,
	CONSTRAINT "eliminacao_externa_destino_valido" CHECK ("eliminacao_externa"."destino" in ('GATEWAY', 'IDENTIDADE')),
	CONSTRAINT "eliminacao_externa_estado_valido" CHECK ("eliminacao_externa"."estado" in ('PENDENTE', 'EXECUTANDO', 'CONCLUIDA', 'ERRO')),
	CONSTRAINT "eliminacao_externa_referencia_ate_concluir" CHECK ("eliminacao_externa"."estado" = 'CONCLUIDA' or "eliminacao_externa"."referencia" is not null)
);
--> statement-breakpoint
ALTER TABLE "eliminacao_externa" ADD CONSTRAINT "eliminacao_externa_cliente_id_cliente_id_fk" FOREIGN KEY ("cliente_id") REFERENCES "public"."cliente"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "eliminacao_externa_fila" ON "eliminacao_externa" USING btree ("disponivel_em") WHERE "eliminacao_externa"."estado" in ('PENDENTE', 'EXECUTANDO');--> statement-breakpoint
CREATE UNIQUE INDEX "eliminacao_externa_uma_aberta" ON "eliminacao_externa" USING btree ("destino","referencia") WHERE "eliminacao_externa"."estado" in ('PENDENTE', 'EXECUTANDO');--> statement-breakpoint
CREATE INDEX "idempotencia_retencao" ON "idempotencia" USING btree ("criado_em");
--> statement-breakpoint
-- A aplicação agenda e o worker executa; ninguém apaga (a linha concluída fica, sem a referência).
GRANT SELECT, INSERT, UPDATE ON eliminacao_externa TO pagamentos_app;--> statement-breakpoint
-- Papel de retenção: também expira as chaves de idempotência.
GRANT SELECT, DELETE ON idempotencia TO pagamentos_retencao;
