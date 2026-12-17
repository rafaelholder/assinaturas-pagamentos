-- Catálogo de referência (valores sintéticos, em centavos). Mudar preço = nova migração com
-- outro preço e o antigo marcado como inativo; o gatilho preco_imutavel impede editar valor.
INSERT INTO plano (codigo, nome, nivel) VALUES
  ('basico', 'Básico', 1),
  ('pro', 'Pro', 2),
  ('equipe', 'Equipe', 3);
--> statement-breakpoint
INSERT INTO preco (plano_id, chave, valor_centavos, intervalo)
SELECT p.id, v.chave, v.valor, 'MES'
FROM (VALUES ('basico', 'basico_mensal', 2990), ('pro', 'pro_mensal', 7990), ('equipe', 'equipe_mensal', 19990))
  AS v(codigo, chave, valor)
JOIN plano p ON p.codigo = v.codigo;
