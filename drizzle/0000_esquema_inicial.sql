CREATE TYPE "public"."estado_assinatura" AS ENUM('INCOMPLETA', 'TRIAL', 'ATIVA', 'CANCELAMENTO_AGENDADO', 'INADIMPLENTE', 'SUSPENSA', 'CANCELADA');--> statement-breakpoint
CREATE TABLE "assinatura" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"cliente_id" uuid NOT NULL,
	"preco_id" uuid NOT NULL,
	"preco_agendado_id" uuid,
	"estado" "estado_assinatura" DEFAULT 'INCOMPLETA' NOT NULL,
	"com_trial" boolean DEFAULT false NOT NULL,
	"trial_ate" timestamp with time zone,
	"inicio_do_periodo" timestamp with time zone,
	"fim_do_periodo" timestamp with time zone,
	"inadimplente_desde" timestamp with time zone,
	"tentativas_falhas" integer DEFAULT 0 NOT NULL,
	"gateway_assinatura_id" text,
	"checkout_sessao_id" text,
	"checkout_url" text,
	"checkout_expira_em" timestamp with time zone,
	"ultimo_evento_em" timestamp with time zone,
	"versao" integer DEFAULT 0 NOT NULL,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"atualizado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assinatura_gatewayAssinaturaId_unique" UNIQUE("gateway_assinatura_id"),
	CONSTRAINT "assinatura_tentativas_nao_negativas" CHECK ("assinatura"."tentativas_falhas" >= 0),
	CONSTRAINT "assinatura_periodo_coerente" CHECK ("assinatura"."fim_do_periodo" is null or "assinatura"."fim_do_periodo" > "assinatura"."inicio_do_periodo")
);
--> statement-breakpoint
CREATE TABLE "auditoria" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"ocorrido_em" timestamp with time zone DEFAULT now() NOT NULL,
	"ator" text NOT NULL,
	"acao" text NOT NULL,
	"entidade" text NOT NULL,
	"entidade_id" text NOT NULL,
	"detalhes" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cliente" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"sujeito" text NOT NULL,
	"nome" text NOT NULL,
	"email" text NOT NULL,
	"gateway_cliente_id" text,
	"anonimizado_em" timestamp with time zone,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cliente_sujeito_unique" UNIQUE("sujeito"),
	CONSTRAINT "cliente_gatewayClienteId_unique" UNIQUE("gateway_cliente_id")
);
--> statement-breakpoint
CREATE TABLE "divergencia_conciliacao" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"assinatura_id" uuid NOT NULL,
	"campo" text NOT NULL,
	"valor_local" text NOT NULL,
	"valor_gateway" text NOT NULL,
	"detectada_em" timestamp with time zone NOT NULL,
	"resolvida_em" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "email_saida" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"para" text NOT NULL,
	"assunto" text NOT NULL,
	"texto" text NOT NULL,
	"estado" text DEFAULT 'PENDENTE' NOT NULL,
	"tentativas" integer DEFAULT 0 NOT NULL,
	"disponivel_em" timestamp with time zone DEFAULT now() NOT NULL,
	"erro" text,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"enviado_em" timestamp with time zone,
	CONSTRAINT "email_saida_estado_valido" CHECK ("email_saida"."estado" in ('PENDENTE', 'ENVIANDO', 'ENVIADO', 'ERRO'))
);
--> statement-breakpoint
CREATE TABLE "fatura" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"assinatura_id" uuid NOT NULL,
	"gateway_fatura_id" text NOT NULL,
	"motivo" text NOT NULL,
	"valor_centavos" bigint NOT NULL,
	"valor_pago_centavos" bigint DEFAULT 0 NOT NULL,
	"estado" text NOT NULL,
	"tentativas" integer DEFAULT 0 NOT NULL,
	"inicio_do_periodo" timestamp with time zone NOT NULL,
	"fim_do_periodo" timestamp with time zone NOT NULL,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"atualizado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fatura_gatewayFaturaId_unique" UNIQUE("gateway_fatura_id"),
	CONSTRAINT "fatura_valor_nao_negativo" CHECK ("fatura"."valor_centavos" >= 0),
	CONSTRAINT "fatura_pago_nao_negativo" CHECK ("fatura"."valor_pago_centavos" >= 0),
	CONSTRAINT "fatura_estado_valido" CHECK ("fatura"."estado" in ('ABERTA', 'PAGA', 'FALHOU', 'ANULADA')),
	CONSTRAINT "fatura_motivo_valido" CHECK ("fatura"."motivo" in ('CICLO', 'CRIACAO', 'ALTERACAO', 'OUTRO'))
);
--> statement-breakpoint
CREATE TABLE "idempotencia" (
	"sujeito" text NOT NULL,
	"chave" text NOT NULL,
	"impressao" text NOT NULL,
	"estado" text NOT NULL,
	"status_http" integer,
	"resposta" jsonb,
	"bloqueado_ate" timestamp with time zone NOT NULL,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotencia_sujeito_chave_pk" PRIMARY KEY("sujeito","chave"),
	CONSTRAINT "idempotencia_estado_valido" CHECK ("idempotencia"."estado" in ('EM_ANDAMENTO', 'CONCLUIDA', 'LIBERADA'))
);
--> statement-breakpoint
CREATE TABLE "pagamento" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"fatura_id" uuid NOT NULL,
	"gateway_pagamento_id" text NOT NULL,
	"valor_centavos" bigint NOT NULL,
	"reembolsado_centavos" bigint DEFAULT 0 NOT NULL,
	"pago_em" timestamp with time zone NOT NULL,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pagamento_gatewayPagamentoId_unique" UNIQUE("gateway_pagamento_id"),
	CONSTRAINT "pagamento_valor_positivo" CHECK ("pagamento"."valor_centavos" > 0),
	CONSTRAINT "pagamento_reembolso_dentro_do_pago" CHECK ("pagamento"."reembolsado_centavos" >= 0 and "pagamento"."reembolsado_centavos" <= "pagamento"."valor_centavos")
);
--> statement-breakpoint
CREATE TABLE "plano" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"codigo" text NOT NULL,
	"nome" text NOT NULL,
	"nivel" integer NOT NULL,
	CONSTRAINT "plano_codigo_unique" UNIQUE("codigo")
);
--> statement-breakpoint
CREATE TABLE "preco" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"plano_id" uuid NOT NULL,
	"chave" text NOT NULL,
	"valor_centavos" bigint NOT NULL,
	"intervalo" text DEFAULT 'MES' NOT NULL,
	"ativo" boolean DEFAULT true NOT NULL,
	"gateway_preco_id" text,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "preco_chave_unique" UNIQUE("chave"),
	CONSTRAINT "preco_gatewayPrecoId_unique" UNIQUE("gateway_preco_id"),
	CONSTRAINT "preco_valor_positivo" CHECK ("preco"."valor_centavos" > 0),
	CONSTRAINT "preco_intervalo_valido" CHECK ("preco"."intervalo" in ('MES'))
);
--> statement-breakpoint
CREATE TABLE "reembolso" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"pagamento_id" uuid NOT NULL,
	"valor_centavos" bigint NOT NULL,
	"motivo" text NOT NULL,
	"solicitado_por" text NOT NULL,
	"estado" text DEFAULT 'PENDENTE' NOT NULL,
	"gateway_reembolso_id" text,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"atualizado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reembolso_valor_positivo" CHECK ("reembolso"."valor_centavos" > 0),
	CONSTRAINT "reembolso_motivo_tamanho" CHECK (char_length("reembolso"."motivo") between 5 and 500),
	CONSTRAINT "reembolso_estado_valido" CHECK ("reembolso"."estado" in ('PENDENTE', 'CONCLUIDO', 'FALHOU'))
);
--> statement-breakpoint
CREATE TABLE "uso_de_trial" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"impressao_email" text NOT NULL,
	"assinatura_id" uuid NOT NULL,
	"estado" text DEFAULT 'RESERVADO' NOT NULL,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"atualizado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uso_de_trial_assinaturaId_unique" UNIQUE("assinatura_id"),
	CONSTRAINT "uso_de_trial_estado_valido" CHECK ("uso_de_trial"."estado" in ('RESERVADO', 'CONSUMIDO', 'LIBERADO'))
);
--> statement-breakpoint
CREATE TABLE "webhook_evento" (
	"id" text PRIMARY KEY NOT NULL,
	"tipo" text NOT NULL,
	"tipo_original" text NOT NULL,
	"criado_no_gateway" timestamp with time zone NOT NULL,
	"assinatura_gateway_id" text,
	"fatura_gateway_id" text,
	"assinatura_local_id" uuid,
	"estado" text DEFAULT 'PENDENTE' NOT NULL,
	"tentativas" integer DEFAULT 0 NOT NULL,
	"disponivel_em" timestamp with time zone NOT NULL,
	"observacao" text,
	"recebido_em" timestamp with time zone NOT NULL,
	"processado_em" timestamp with time zone,
	CONSTRAINT "webhook_evento_estado_valido" CHECK ("webhook_evento"."estado" in ('PENDENTE', 'PROCESSANDO', 'PROCESSADO', 'IGNORADO', 'ERRO'))
);
--> statement-breakpoint
ALTER TABLE "assinatura" ADD CONSTRAINT "assinatura_cliente_id_cliente_id_fk" FOREIGN KEY ("cliente_id") REFERENCES "public"."cliente"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assinatura" ADD CONSTRAINT "assinatura_preco_id_preco_id_fk" FOREIGN KEY ("preco_id") REFERENCES "public"."preco"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assinatura" ADD CONSTRAINT "assinatura_preco_agendado_id_preco_id_fk" FOREIGN KEY ("preco_agendado_id") REFERENCES "public"."preco"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "divergencia_conciliacao" ADD CONSTRAINT "divergencia_conciliacao_assinatura_id_assinatura_id_fk" FOREIGN KEY ("assinatura_id") REFERENCES "public"."assinatura"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fatura" ADD CONSTRAINT "fatura_assinatura_id_assinatura_id_fk" FOREIGN KEY ("assinatura_id") REFERENCES "public"."assinatura"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pagamento" ADD CONSTRAINT "pagamento_fatura_id_fatura_id_fk" FOREIGN KEY ("fatura_id") REFERENCES "public"."fatura"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preco" ADD CONSTRAINT "preco_plano_id_plano_id_fk" FOREIGN KEY ("plano_id") REFERENCES "public"."plano"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reembolso" ADD CONSTRAINT "reembolso_pagamento_id_pagamento_id_fk" FOREIGN KEY ("pagamento_id") REFERENCES "public"."pagamento"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uso_de_trial" ADD CONSTRAINT "uso_de_trial_assinatura_id_assinatura_id_fk" FOREIGN KEY ("assinatura_id") REFERENCES "public"."assinatura"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assinatura_uma_vigente_por_cliente" ON "assinatura" USING btree ("cliente_id") WHERE "assinatura"."estado" <> 'CANCELADA';--> statement-breakpoint
CREATE INDEX "assinatura_por_cliente" ON "assinatura" USING btree ("cliente_id","id");--> statement-breakpoint
CREATE INDEX "assinatura_por_estado" ON "assinatura" USING btree ("estado","id");--> statement-breakpoint
CREATE INDEX "assinatura_inadimplentes" ON "assinatura" USING btree ("inadimplente_desde") WHERE "assinatura"."estado" = 'INADIMPLENTE';--> statement-breakpoint
CREATE INDEX "auditoria_por_entidade" ON "auditoria" USING btree ("entidade","entidade_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "divergencia_uma_aberta" ON "divergencia_conciliacao" USING btree ("assinatura_id","campo") WHERE "divergencia_conciliacao"."resolvida_em" is null;--> statement-breakpoint
CREATE INDEX "email_saida_fila" ON "email_saida" USING btree ("disponivel_em") WHERE "email_saida"."estado" in ('PENDENTE', 'ENVIANDO');--> statement-breakpoint
CREATE INDEX "fatura_por_assinatura" ON "fatura" USING btree ("assinatura_id","id");--> statement-breakpoint
CREATE INDEX "pagamento_por_fatura" ON "pagamento" USING btree ("fatura_id");--> statement-breakpoint
CREATE INDEX "reembolso_por_pagamento" ON "reembolso" USING btree ("pagamento_id");--> statement-breakpoint
CREATE INDEX "reembolso_pendentes" ON "reembolso" USING btree ("criado_em") WHERE "reembolso"."estado" = 'PENDENTE';--> statement-breakpoint
CREATE UNIQUE INDEX "uso_de_trial_um_por_email" ON "uso_de_trial" USING btree ("impressao_email") WHERE "uso_de_trial"."estado" <> 'LIBERADO';--> statement-breakpoint
CREATE INDEX "webhook_evento_fila" ON "webhook_evento" USING btree ("disponivel_em") WHERE "webhook_evento"."estado" in ('PENDENTE', 'PROCESSANDO');