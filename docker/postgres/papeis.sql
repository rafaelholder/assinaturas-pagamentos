-- Papéis do banco. Roda uma vez, como superusuário, antes das migrações.
-- Variáveis (psql -v): senha_owner, senha_app, senha_retencao, banco.
--   pagamentos_owner:    dono do schema; só o passo de migração usa.
--   pagamentos_app:      a API e o worker; sem DDL, sem DELETE, com limites de tempo por sessão.
--   pagamentos_retencao: só o job de retenção do worker; lê e apaga a fila de e-mails, nada mais
--                        (as permissões estão em drizzle/0003).

CREATE ROLE pagamentos_owner LOGIN PASSWORD :'senha_owner' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE ROLE pagamentos_app LOGIN PASSWORD :'senha_app' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE ROLE pagamentos_retencao LOGIN PASSWORD :'senha_retencao' NOSUPERUSER NOCREATEDB NOCREATEROLE;

-- Nenhuma consulta passa de 5 s; trava esperada por mais de 2 s vira erro rápido (melhor que
-- fila crescendo atrás de um FOR UPDATE), e transação esquecida aberta é encerrada.
ALTER ROLE pagamentos_app SET statement_timeout = '5s';
ALTER ROLE pagamentos_app SET lock_timeout = '2s';
ALTER ROLE pagamentos_app SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE pagamentos_retencao SET statement_timeout = '30s';
ALTER ROLE pagamentos_retencao SET lock_timeout = '2s';
ALTER ROLE pagamentos_retencao SET idle_in_transaction_session_timeout = '30s';

ALTER DATABASE :"banco" OWNER TO pagamentos_owner;
REVOKE ALL ON DATABASE :"banco" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"banco" TO pagamentos_app, pagamentos_retencao;
ALTER SCHEMA public OWNER TO pagamentos_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
