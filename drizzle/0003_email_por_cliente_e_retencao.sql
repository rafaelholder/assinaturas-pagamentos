-- LGPD (docs/seguranca.md): cada e-mail da fila passa a pertencer a um cliente, para que a
-- exclusão de conta alcance também os avisos guardados, e o papel de retenção apaga os antigos.
-- Gerado pelo drizzle-kit e ajustado à mão: a coluna nasce sem NOT NULL, as linhas existentes
-- são ligadas ao cliente pelo e-mail, e só então a coluna vira obrigatória.
ALTER TABLE "email_saida" ADD COLUMN "cliente_id" uuid;--> statement-breakpoint
UPDATE "email_saida" e SET "cliente_id" = c."id" FROM "cliente" c WHERE c."email" = e."para";--> statement-breakpoint
-- Um aviso sem cliente correspondente não tem dono nem finalidade: sai (o dono do schema pode).
DELETE FROM "email_saida" WHERE "cliente_id" IS NULL;--> statement-breakpoint
ALTER TABLE "email_saida" ALTER COLUMN "cliente_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "email_saida" ADD CONSTRAINT "email_saida_cliente_id_cliente_id_fk" FOREIGN KEY ("cliente_id") REFERENCES "public"."cliente"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "email_saida_do_cliente" ON "email_saida" USING btree ("cliente_id");--> statement-breakpoint
CREATE INDEX "email_saida_retencao_enviados" ON "email_saida" USING btree ("enviado_em") WHERE "email_saida"."estado" = 'ENVIADO';--> statement-breakpoint
CREATE INDEX "email_saida_retencao_erros" ON "email_saida" USING btree ("criado_em") WHERE "email_saida"."estado" = 'ERRO';--> statement-breakpoint
-- Papel de retenção (criado em docker/postgres/papeis.sql): lê e apaga só a fila de e-mails.
-- A API e o worker continuam sem DELETE em lugar nenhum.
GRANT USAGE ON SCHEMA public TO pagamentos_retencao;--> statement-breakpoint
GRANT SELECT, DELETE ON email_saida TO pagamentos_retencao;
