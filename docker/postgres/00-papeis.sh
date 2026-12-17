#!/bin/sh
# Executado pela imagem oficial do Postgres na primeira inicialização do volume.
set -eu
psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v senha_owner="$DB_OWNER_PASSWORD" \
  -v senha_app="$DB_APP_PASSWORD" \
  -v senha_retencao="$DB_RETENCAO_PASSWORD" \
  -v banco="$POSTGRES_DB" \
  -f /papeis/papeis.sql
