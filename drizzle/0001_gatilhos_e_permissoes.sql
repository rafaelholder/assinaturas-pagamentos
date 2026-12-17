-- Escrita à mão (não sai do esquema TypeScript): gatilhos de imutabilidade e permissões.

-- Auditoria só cresce: nem a aplicação nem o dono do schema alteram ou apagam registros.
CREATE FUNCTION impedir_alteracao() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'tabela % é somente inserção', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER auditoria_imutavel BEFORE UPDATE OR DELETE ON auditoria
  FOR EACH ROW EXECUTE FUNCTION impedir_alteracao();
--> statement-breakpoint
CREATE TRIGGER auditoria_sem_truncate BEFORE TRUNCATE ON auditoria
  FOR EACH STATEMENT EXECUTE FUNCTION impedir_alteracao();
--> statement-breakpoint

-- Preço é imutável: mudar valor cria outro preço (assinaturas antigas mantêm o que contrataram).
CREATE FUNCTION preco_imutavel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.valor_centavos IS DISTINCT FROM OLD.valor_centavos
     OR NEW.plano_id IS DISTINCT FROM OLD.plano_id
     OR NEW.intervalo IS DISTINCT FROM OLD.intervalo
     OR NEW.chave IS DISTINCT FROM OLD.chave THEN
    RAISE EXCEPTION 'preço % é imutável; crie outro', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER preco_imutavel BEFORE UPDATE ON preco FOR EACH ROW EXECUTE FUNCTION preco_imutavel();
--> statement-breakpoint

-- Pagamento: o valor recebido e a referência do gateway não mudam depois de gravados.
CREATE FUNCTION pagamento_imutavel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.valor_centavos IS DISTINCT FROM OLD.valor_centavos
     OR NEW.gateway_pagamento_id IS DISTINCT FROM OLD.gateway_pagamento_id
     OR NEW.fatura_id IS DISTINCT FROM OLD.fatura_id THEN
    RAISE EXCEPTION 'pagamento % só pode mudar o valor reembolsado', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER pagamento_imutavel BEFORE UPDATE ON pagamento FOR EACH ROW EXECUTE FUNCTION pagamento_imutavel();
--> statement-breakpoint

-- Menor privilégio para a aplicação: sem DDL e sem DELETE em lugar nenhum.
GRANT USAGE ON SCHEMA public TO pagamentos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON cliente, assinatura, uso_de_trial, fatura, pagamento, reembolso,
  webhook_evento, idempotencia, email_saida, divergencia_conciliacao TO pagamentos_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON auditoria TO pagamentos_app;
--> statement-breakpoint
GRANT SELECT ON plano TO pagamentos_app;
--> statement-breakpoint
GRANT SELECT, UPDATE (gateway_preco_id) ON preco TO pagamentos_app;
--> statement-breakpoint

-- Defesa em profundidade da RN-02: a mesma tabela de transições de src/dominio/estado-assinatura.ts
-- (o teste de esquema confere par a par). Um bug no código não grava uma transição proibida.
CREATE FUNCTION assinatura_transicao_valida() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.estado = OLD.estado THEN
    RETURN NEW;
  END IF;
  IF (OLD.estado, NEW.estado) IN (
    ('INCOMPLETA', 'TRIAL'), ('INCOMPLETA', 'ATIVA'), ('INCOMPLETA', 'INADIMPLENTE'), ('INCOMPLETA', 'CANCELADA'),
    ('TRIAL', 'ATIVA'), ('TRIAL', 'INADIMPLENTE'), ('TRIAL', 'CANCELAMENTO_AGENDADO'), ('TRIAL', 'CANCELADA'),
    ('ATIVA', 'INADIMPLENTE'), ('ATIVA', 'CANCELAMENTO_AGENDADO'), ('ATIVA', 'CANCELADA'),
    ('CANCELAMENTO_AGENDADO', 'ATIVA'), ('CANCELAMENTO_AGENDADO', 'TRIAL'), ('CANCELAMENTO_AGENDADO', 'CANCELADA'),
    ('INADIMPLENTE', 'ATIVA'), ('INADIMPLENTE', 'SUSPENSA'), ('INADIMPLENTE', 'CANCELADA'),
    ('SUSPENSA', 'ATIVA'), ('SUSPENSA', 'CANCELADA')
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'transição de % para % não é permitida', OLD.estado, NEW.estado USING ERRCODE = 'check_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER assinatura_transicao_valida BEFORE UPDATE OF estado ON assinatura
  FOR EACH ROW EXECUTE FUNCTION assinatura_transicao_valida();
