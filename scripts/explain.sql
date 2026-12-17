-- Mede os planos das consultas quentes (docs/arquitetura.md). Nada fica gravado: tudo roda numa
-- transação desfeita no fim. Uso, com o Compose de pé:
--   docker compose exec -T postgres psql -U postgres -d pagamentos -q < scripts/explain.sql
\pset pager off
BEGIN;
-- Volume sintético temporário (desfeito no ROLLBACK): 100 mil clientes, uma assinatura cada
-- (80% ATIVA, 1% INADIMPLENTE, o resto CANCELADA), 1,2 milhão de faturas, 1 milhão de eventos
-- de webhook já processados com 20 na fila, e 500 mil e-mails enviados com 10 na fila.
INSERT INTO cliente (id, sujeito, nome, email)
SELECT uuidv7(), 'explain-' || g, 'Cliente sintético ' || g, 'c' || g || '@exemplo.test'
  FROM generate_series(1, 100000) g;
INSERT INTO assinatura (id, cliente_id, preco_id, estado, inicio_do_periodo, fim_do_periodo,
                        inadimplente_desde, gateway_assinatura_id)
SELECT uuidv7(), c.id, (SELECT id FROM preco WHERE chave = 'pro_mensal'),
       (CASE WHEN n % 100 = 0 THEN 'INADIMPLENTE' WHEN n % 5 = 0 THEN 'CANCELADA' ELSE 'ATIVA' END)::estado_assinatura,
       now() - interval '10 days', now() + interval '20 days',
       CASE WHEN n % 100 = 0 THEN now() - ((n / 100) % 14) * interval '1 day' END,
       'sub_explain_' || n
  FROM (SELECT id, row_number() OVER () AS n FROM cliente WHERE sujeito LIKE 'explain-%') c;
INSERT INTO fatura (id, assinatura_id, gateway_fatura_id, motivo, valor_centavos, valor_pago_centavos,
                    estado, inicio_do_periodo, fim_do_periodo)
SELECT uuidv7(), a.id, 'in_explain_' || a.id || '_' || m, 'CICLO', 7990, 7990, 'PAGA',
       now() - m * interval '30 days', now() - (m - 1) * interval '30 days'
  FROM assinatura a CROSS JOIN generate_series(1, 12) m
 WHERE a.gateway_assinatura_id LIKE 'sub_explain_%';
INSERT INTO webhook_evento (id, tipo, tipo_original, criado_no_gateway, estado, disponivel_em, recebido_em, processado_em)
SELECT 'evt_explain_' || g, 'FATURA_PAGA', 'invoice.paid', now(),
       CASE WHEN g <= 20 THEN 'PENDENTE' ELSE 'PROCESSADO' END,
       now() - g * interval '1 second', now(), CASE WHEN g > 20 THEN now() END
  FROM generate_series(1, 1000000) g;
INSERT INTO email_saida (para, assunto, texto, estado, disponivel_em, enviado_em)
SELECT 'c' || g || '@exemplo.test', 'Pagamento confirmado', 'texto sintético',
       CASE WHEN g <= 10 THEN 'PENDENTE' ELSE 'ENVIADO' END, now() - g * interval '1 second',
       CASE WHEN g > 10 THEN now() END
  FROM generate_series(1, 500000) g;
ANALYZE cliente; ANALYZE assinatura; ANALYZE fatura; ANALYZE webhook_evento; ANALYZE email_saida;
SET plan_cache_mode = force_generic_plan;
SELECT id AS cliente FROM cliente WHERE sujeito = 'explain-4242' \gset
SELECT id AS assinatura FROM assinatura WHERE cliente_id = :'cliente' \gset

\echo '== 1. Worker: próximo webhook da fila (FOR UPDATE SKIP LOCKED)'
PREPARE webhook(timestamptz) AS
SELECT id FROM webhook_evento
 WHERE estado IN ('PENDENTE', 'PROCESSANDO') AND disponivel_em <= $1
 ORDER BY disponivel_em LIMIT 1 FOR UPDATE SKIP LOCKED;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY OFF) EXECUTE webhook(now());

\echo '== 2. Worker: próximo e-mail da fila'
PREPARE email(timestamptz) AS
SELECT id FROM email_saida
 WHERE estado IN ('PENDENTE', 'ENVIANDO') AND disponivel_em <= $1
 ORDER BY disponivel_em LIMIT 1 FOR UPDATE SKIP LOCKED;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY OFF) EXECUTE email(now());

\echo '== 3. Job de carência (RN-05): inadimplentes com carência vencida'
PREPARE carencia(timestamptz, int) AS
SELECT * FROM assinatura
 WHERE estado = 'INADIMPLENTE' AND inadimplente_desde < $1
 ORDER BY inadimplente_desde LIMIT $2 FOR UPDATE SKIP LOCKED;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY OFF) EXECUTE carencia(now() - interval '7 days', 100);

\echo '== 4. GET /me/faturas: faturas do cliente, mais recentes primeiro'
PREPARE faturas_do_cliente(uuid, int) AS
SELECT f.* FROM fatura f JOIN assinatura a ON a.id = f.assinatura_id
 WHERE a.cliente_id = $1 ORDER BY f.id DESC LIMIT $2;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY OFF) EXECUTE faturas_do_cliente(:'cliente', 21);

\echo '== 5. GET /admin/assinaturas/:id/faturas'
PREPARE faturas_da_assinatura(uuid, int) AS
SELECT * FROM fatura WHERE assinatura_id = $1 ORDER BY id DESC LIMIT $2;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY OFF) EXECUTE faturas_da_assinatura(:'assinatura', 21);

\echo '== 6. Conciliação (RN-08): lote seguinte por keyset'
PREPARE conciliacao(uuid, int) AS
SELECT * FROM assinatura
 WHERE estado <> 'CANCELADA' AND gateway_assinatura_id IS NOT NULL AND id > $1
 ORDER BY id LIMIT $2;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY OFF) EXECUTE conciliacao(:'assinatura', 100);

ROLLBACK;
