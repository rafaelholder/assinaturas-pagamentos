# assinaturas-pagamentos

API de planos, assinaturas e cobrança recorrente integrada ao Stripe, com regras de negócio
explícitas, concorrência tratada de ponta a ponta e segurança por padrão. TypeScript, NestJS 12,
PostgreSQL 18, Drizzle, Keycloak.

O problema: cobrança recorrente parece simples até o primeiro webhook chegar duas vezes, ou fora
de ordem, ou o cliente clicar duas vezes em "assinar", ou dois atendentes reembolsarem o mesmo
pagamento ao mesmo tempo. Cada um desses casos virou uma regra numerada, com um teste que a prova.

Roda inteiro **sem conta no Stripe**: um simulador fala a mesma API e assina os webhooks do mesmo
jeito. Com uma conta de teste (gratuita), basta trocar três linhas do `.env`.

## Início rápido

Pré-requisitos: Docker Desktop ligado e PowerShell 7 (ou bash). O build roda dentro do Docker.

Depois de clonar, ative o bloqueio de segredos no commit (uma vez por clone):

```powershell
git config core.hooksPath .githooks
```

```powershell
./scripts/gerar-env.ps1          # cria o .env com valores aleatórios (fica fora do Git)
docker compose up -d --wait      # sobe tudo, aplica migrações e o catálogo sintético
./scripts/smoke.ps1              # percorre o ciclo de vida inteiro pela API
```

| O quê | Onde |
|---|---|
| Swagger UI (botão Authorize, login com um usuário abaixo) | http://localhost:3000/docs |
| Página de pagamento do simulador (aberta pelo `checkoutUrl`) | http://localhost:12111 |
| Keycloak (admin / `KC_ADMIN_PASSWORD` do `.env`) | http://localhost:8181 |
| Mailpit (recibos, avisos de falha e suspensão) | http://localhost:8026 |

As portas (8181, 8026) são diferentes das do projeto de estoque, para os dois rodarem juntos.

Usuários de teste (senhas no `.env`, variáveis `KC_SENHA_*`):

| Usuário | Papel | Para ver |
|---|---|---|
| `cliente1`, `cliente2` | CLIENTE | Assinar, trocar de plano, cancelar; um não enxerga nada do outro (404) |
| `suporte` | SUPORTE | Consultar assinaturas, faturas e divergências; reembolso responde 403 |
| `admin` | ADMIN | Reembolso, conciliação manual e trilha de auditoria |

Token pela linha de comando:

```powershell
$t = ./scripts/token.ps1 -Usuario cliente1
Invoke-RestMethod http://localhost:3000/me/assinatura -Headers @{ Authorization = "Bearer $t" }
```

### Um ciclo à mão

1. Em `/docs`, Authorize com `cliente1` e chame `POST /assinaturas/checkout` com o `precoId` de
   `GET /planos` (e um `Idempotency-Key` qualquer, de 8 a 100 caracteres).
2. Abra o `checkoutUrl` da resposta e clique em "Pagar (aprovado)". Nenhum dado de cartão é pedido.
3. `GET /me/assinatura` mostra `TRIAL`: o webhook chegou, foi verificado e processado pelo worker.
4. O resto do ciclo (fim do trial, falha de cobrança, carência, suspensão) é acionado no simulador,
   como faz o `scripts/smoke.ps1`. No Stripe real, o equivalente é o test clock do painel.

## O que a API faz

| Recurso | Rotas |
|---|---|
| Catálogo | `GET /planos` (público) |
| Checkout | `POST /assinaturas/checkout` (CLIENTE; devolve a URL do checkout hospedado) |
| Minha conta | `GET /me/assinatura`, `POST /me/assinatura/plano`, `POST` e `DELETE /me/assinatura/cancelamento`, `GET /me/faturas`, `GET /me/dados` e `DELETE /me` (LGPD) |
| Consulta | `GET /assinaturas/{id}`, `GET /faturas/{id}` (com os pagamentos) |
| Administração | `GET /admin/assinaturas`, `.../{id}/faturas`, `POST` e `GET /admin/pagamentos/{id}/reembolsos`, `GET /admin/divergencias`, `POST /admin/conciliacoes`, `GET /admin/auditoria` |
| Webhook | `POST /webhooks/stripe` (público, autenticado pela assinatura `Stripe-Signature`) |

Todo comando de cliente e de administração exige `Idempotency-Key`. As regras (RN-01 a RN-11),
a máquina de estados, os papéis e os códigos de erro estão em
[`docs/regras-de-negocio.md`](docs/regras-de-negocio.md).

## Arquitetura

```mermaid
flowchart LR
  c[Cliente, suporte, admin] -- OIDC --> kc[Keycloak]
  c -- Bearer JWT --> api[API NestJS]
  c -- paga no checkout hospedado --> gw[Stripe ou simulador]
  api -. JWKS .-> kc
  api -- SDK oficial do Stripe --> gw
  gw -- webhook assinado --> api
  api -- inbox --> pg[(PostgreSQL 18)]
  w[Worker] -- fila SKIP LOCKED --> pg
  w -- relê o estado --> gw
  w -- SMTP --> mail[Mailpit]
```

Hexagonal: `dominio` (regras puras) e `aplicacao` (casos de uso e portas) não importam Nest,
Drizzle, Stripe nem HTTP; os `adaptadores` sim. O dependency-cruiser faz o lint e um teste
falharem se a fronteira vazar. Uma imagem, quatro processos: API, worker, migrações e o
simulador do gateway (só em desenvolvimento e CI).

O caminho de um webhook: a API verifica a assinatura sobre o corpo cru, grava só as referências
do evento numa caixa de entrada (`ON CONFLICT DO NOTHING`) e responde 200. O worker pega um
evento por vez com `FOR UPDATE SKIP LOCKED`, relê a assinatura e a fatura **no gateway** (fora da
transação) e só então aplica o estado, com a linha da assinatura travada. Por isso a ordem de
chegada não importa. Diagramas de sequência, o desenho do banco e as consultas medidas com
`EXPLAIN ANALYZE` estão em [`docs/arquitetura.md`](docs/arquitetura.md).

### Decisões principais

| Decisão | Por quê | ADR |
|---|---|---|
| Hexagonal com fronteira checada | Regras de cobrança testáveis em milissegundos, sem framework | [0001](docs/adr/0001-arquitetura-hexagonal.md) |
| Drizzle em vez de Prisma | SQL explícito com `FOR UPDATE SKIP LOCKED` e `UPDATE` condicional; migrações em SQL revisável | [0002](docs/adr/0002-drizzle-em-vez-de-prisma.md) |
| TypeScript 6, não 7 | typescript-eslint e @nestjs/swagger ainda não aceitam o 7 | [0003](docs/adr/0003-typescript-6.md) |
| Dinheiro em centavos inteiros | Sem float; arredondamento com regra escrita | [0004](docs/adr/0004-dinheiro-em-centavos.md) |
| Simulador HTTP compatível com o Stripe | Um adaptador só (o SDK oficial), testado de verdade nos três modos | [0005](docs/adr/0005-simulador-do-gateway.md) |
| Inbox de webhooks que relê o gateway | Duplicado e fora de ordem viram não-problema; nada de payload guardado | [0006](docs/adr/0006-inbox-de-webhooks.md) |
| Gateway fora da transação, com chave idempotente | Transação curta e repetição segura depois de falha | [0007](docs/adr/0007-concorrencia-e-gateway.md) |

## Segurança

O cartão nunca passa pelo servidor (checkout hospedado, PCI DSS SAQ A, e um teste falha se
aparecer coluna de cartão). Webhook verificado por HMAC sobre o corpo cru, com tolerância de
300 s contra replay. JWT validado por assinatura, emissor e audiência; negação por padrão (rota
sem papel declarado não abre); BOLA devolve 404. Chave `sk_live_`/`rk_live_` é recusada na subida
fora de produção. Usuário de banco sem DDL e sem `DELETE`, auditoria imutável por gatilho, a
máquina de estados repetida num gatilho do banco. LGPD: o controle de trial guarda só um HMAC do
e-mail, e a exclusão de conta anonimiza mantendo os recibos.
Modelo STRIDE e a tabela controle, ameaça, referência e teste: [`docs/seguranca.md`](docs/seguranca.md).

## Testes

```powershell
npm ci
npm run verify    # formatação, lint, tipos e testes com cobertura (precisa do Docker)
```

91 testes em 11 arquivos, contra um Postgres 18 real (Testcontainers; cada arquivo clona um banco
modelo já migrado) e com a aplicação conectada como o usuário sem privilégio:

| Pasta | O que prova |
|---|---|
| `test/unitario` | Domínio: a tabela de transições inteira, dinheiro, proporcional, carência, trial; propriedades com fast-check |
| `test/integracao` | Ciclo de vida completo pela API com o simulador, matriz de papéis, BOLA, webhook adulterado ou velho, idempotência, LGPD, limite de requisições, esquema e privilégios do banco, ordem aleatória de webhooks |
| `test/concorrencia` | 20 checkouts paralelos viram 1; o mesmo webhook 10 vezes entra 1; 4 workers e 200 eventos sem processamento dobrado; 10 reembolsos paralelos não passam do pago; job de carência contra pagamento |
| `test/contrato` | O adaptador contra o stripe-mock (a especificação OpenAPI oficial) e a assinatura de webhook cruzada com o SDK do Stripe |
| `test/arquitetura` | Fronteiras da arquitetura (dependency-cruiser) |

Cada teste de regra leva o número no nome (`RN-09: 10 reembolsos parciais paralelos nunca somam
mais que o pago`). A cobertura mínima de `dominio` e `aplicacao` é 80% de linhas e 75% de ramos;
o `verify` falha abaixo disso.

Contra o Compose: `scripts/smoke.ps1` (ou `smoke.sh`, que o CI usa) faz 27 verificações de ponta
a ponta (inclusive a exportação dos dados e a exclusão de conta com um usuário descartável no
Keycloak) e pode ser repetido no mesmo ambiente.

## Modo Stripe em teste

Atenção: exige uma conta no Stripe (o modo de teste é gratuito). A conta e as chaves são do dono
do ambiente; nada disso vai para o repositório.

1. No painel do Stripe, em modo de teste, crie uma **chave restrita** (`rk_test_...`) com estas
   permissões, que são as chamadas que o adaptador faz:

   | Recurso | Permissão |
   |---|---|
   | Customers | Write |
   | Products, Prices | Write (o catálogo é criado na subida, pelo `lookup_key`) |
   | Checkout Sessions | Write |
   | Subscriptions | Write (troca de preço e cancelamento no fim do período) |
   | Invoices | Read (inclui os pagamentos da fatura) |
   | Refunds | Write |

   Se alguma chamada responder erro de permissão, o log da API diz qual recurso faltou.
2. No `.env`: `STRIPE_API_KEY=rk_test_...`, `STRIPE_API_URL=` (vazio) e, por enquanto, deixe o
   `STRIPE_WEBHOOK_SECRET` como está.
3. `docker compose --profile stripe up -d --wait`. O serviço `stripe-cli` roda o `stripe listen`
   e imprime o segredo: `docker compose logs stripe-cli` mostra `whsec_...`. Copie para o
   `STRIPE_WEBHOOK_SECRET` do `.env` e rode o mesmo `up` de novo para a API e o worker lerem.
4. Faça o checkout pela API e pague com o cartão de teste `4242 4242 4242 4242` (qualquer data
   futura e qualquer CVC).

Atenção: o `stripe listen` pode recusar uma chave restrita. Nesse caso, defina
`STRIPE_CLI_API_KEY` no `.env` com a chave secreta de teste (`sk_test_...`), que fica só no
contêiner do `stripe-cli`; a API continua com a restrita.

## CI

| Workflow | O que faz |
|---|---|
| `ci.yml` | `npm ci` e `npm run verify` (formatação, ESLint com regras de segurança, dependency-cruiser, tipos, testes com Testcontainers e cobertura) |
| `seguranca.yml` | Semgrep (regras da comunidade e próprias), Gitleaks no histórico inteiro, osv-scanner no `package-lock.json`, `npm audit signatures`, hadolint, Trivy na imagem, SBOM CycloneDX |
| `compose-smoke.yml` | `docker compose up --wait` com `.env` gerado no runner e o `smoke.sh`, no modo simulado (nenhum segredo no CI) |
| `codeql.yml` | CodeQL para JavaScript e TypeScript; só roda quando o repositório for público |

Ações fixadas por SHA, imagens por digest, permissões mínimas, Dependabot semanal para npm,
Docker e Actions.

### Vazamento de segredos

Três barreiras com o mesmo [`.gitleaks.toml`](.gitleaks.toml): as regras padrão do Gitleaks mais
chave `sk_live_`/`rk_live_`, chave de teste e `whsec_` com valor real, senha em URL de conexão,
valor real nas variáveis do `.env` e senha fixa no realm.

1. **Antes do commit:** `.githooks/pre-commit` roda o Gitleaks no que está no stage.
2. **No CI:** `seguranca.yml` varre todos os commits a cada push e pull request.
3. **No GitHub:** secret scanning com proteção de push.

## Se der erro

| Sintoma | Causa provável | O que fazer |
|---|---|---|
| `required variable POSTGRES_PASSWORD is missing` | Falta o `.env` | `./scripts/gerar-env.ps1` |
| `Cannot connect to the Docker daemon` | Docker Desktop desligado | Ligar o Docker Desktop e repetir |
| `Bind for 127.0.0.1:3000 failed: port is already allocated` | Porta ocupada (3000, 8181, 8026 ou 12111) | Parar o outro processo ou mudar a porta no `docker-compose.yml` |
| `migrate` termina com erro de senha | `.env` regenerado com o volume antigo | `docker compose down -v` e subir de novo |
| `faltou KC_SEGREDO_ELIMINACAO no .env` | `.env` de antes da eliminação no Keycloak | Acrescentar `KC_SEGREDO_ELIMINACAO` com um valor aleatório de 32 caracteres (ou `./scripts/gerar-env.ps1 -Forcar`) e `docker compose down -v` |
| Exclusão de conta não some do Keycloak (`eliminacao_externa` em `ERRO` com 401) | Realm importado antes do escopo `kc-admin-api` no cliente de serviço | `docker compose down -v` e subir de novo (o realm é reimportado) |
| `faltou DB_RETENCAO_PASSWORD no .env` ou `role "pagamentos_retencao" does not exist` | `.env` e volume de antes do job de retenção | `./scripts/gerar-env.ps1 -Forcar`, `docker compose down -v` e subir de novo (os dados locais são sintéticos) |
| A API não sobe e o log diz `Configuração inválida: X` | Variável `X` ausente ou fora do formato | Conferir com o `.env.example` (o log nunca mostra o valor) |
| `Chave do Stripe em modo live (...) recusada` | Chave `sk_live_`/`rk_live_` no `.env` | Usar a chave de teste; live só com `AMBIENTE=producao` |
| 401 com um token que parecia válido | Token vencido (5 minutos) ou emitido em outro host que não `localhost:8181` | Gerar outro com `scripts/token.ps1` |
| 404 numa assinatura que existe | É de outro cliente (controle de BOLA) | Usar `suporte` ou `admin` |
| Webhook responde 400 no modo Stripe | `STRIPE_WEBHOOK_SECRET` diferente do que o `stripe listen` imprimiu | Copiar o `whsec_` do log do `stripe-cli` e subir de novo |
| Assinatura parada em `INCOMPLETA` | O pagamento não foi feito, ou o worker está parado | `docker compose ps worker` e `docker compose logs worker` |
| `smoke.ps1` para em "cliente1 sem assinatura vigente" | Um teste anterior parou no meio | `docker compose down -v` e subir de novo |

Para inspecionar o banco: `docker compose exec postgres psql -U postgres -d pagamentos`.
Para medir as consultas: `docker compose exec -T postgres psql -U postgres -d pagamentos -q < scripts/explain.sql`.

## Dados

Todos os dados são sintéticos: os três planos do catálogo (`drizzle/0002_catalogo_inicial.sql`),
os usuários do realm em `exemplo.test` e os valores gerados pelos testes. Nenhum segredo está no
repositório: o `.env` é gerado localmente e fica fora do Git.
