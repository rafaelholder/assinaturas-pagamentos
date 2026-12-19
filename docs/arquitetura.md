# Arquitetura

## Componentes

```mermaid
flowchart TB
  subgraph navegador[Navegador ou cliente HTTP]
    sw[Swagger UI com PKCE]
    co[Checkout hospedado]
  end
  subgraph compose[Docker Compose]
    api[app: API NestJS :3000]
    wk[worker: filas e jobs]
    mg[migrate: drizzle/ como dono]
    sim[gateway-simulado :12111]
    kc[Keycloak :8181]
    pg[(PostgreSQL 18)]
    mp[Mailpit :8026]
    cli[stripe-cli, perfil stripe]
  end
  stripe[(Stripe, modo de teste)]
  sw -- OIDC --> kc
  sw -- Bearer --> api
  co -. modo simulado .-> sim
  co -. modo stripe .-> stripe
  api -- SDK do Stripe --> sim
  api -. modo stripe .-> stripe
  sim -- webhook assinado --> api
  stripe -. webhook .-> cli -. encaminha .-> api
  api -- pagamentos_app --> pg
  wk -- pagamentos_app --> pg
  wk -- pagamentos_retencao --> pg
  mg -- pagamentos_owner --> pg
  wk -- relê estado --> sim
  wk -- SMTP --> mp
  wk -- exclusão de usuário, cliente de serviço --> kc
  api -. JWKS .-> kc
```

Uma imagem só (`Dockerfile`), quatro comandos: `dist/main.js` (API), `dist/worker.js`,
`dist/migrar.js` e `dist/simulador/main.js`. O worker e a API compartilham o mesmo
`NucleoModule` (banco, gateway, relógio, e-mail e serviços); a diferença é quem chama os casos de
uso: controllers na API, laços do `Agendador` no worker.

## Camadas

```text
src/
  dominio/        regras puras: dinheiro, máquina de estados, trial, proporcional, carência,
                  tradução da situação do gateway. Só depende de node:crypto.
  aplicacao/      casos de uso (servicos/) e portas (portas.ts): GatewayDePagamento,
                  VerificadorDeWebhook, UnidadeDeTrabalho, Repositorios, Relogio, EnviadorDeEmail.
  adaptadores/    web (Nest, zod, problem+json, Swagger), persistencia (Drizzle), gateway (SDK do
                  Stripe, verificação de webhook), seguranca (JWT, papéis, limite), email, jobs.
  config/         variáveis de ambiente validadas com zod na subida.
  simulador/      processo à parte que fala a API do Stripe; não importa nada do resto.
```

O `.dependency-cruiser.cjs` proíbe `dominio` de importar qualquer coisa além dele mesmo,
`aplicacao` de importar infraestrutura, o simulador de importar o sistema (e o contrário), e
ciclos. Roda no `npm run lint` e em `test/arquitetura`.

## Checkout e primeiro pagamento

```mermaid
sequenceDiagram
  autonumber
  actor C as Cliente
  participant A as API
  participant DB as Postgres
  participant G as Gateway
  participant W as Worker
  C->>A: POST /assinaturas/checkout (Idempotency-Key)
  A->>DB: trava o cliente, reserva o trial (HMAC do e-mail), cria INCOMPLETA
  A->>G: cria cliente e sessão de checkout (chaves cliente:<id>, checkout:<id>)
  A->>DB: grava a sessão e a URL
  A-->>C: 201 checkoutUrl
  C->>G: paga no checkout hospedado
  G->>A: POST /webhooks/stripe (Stripe-Signature)
  A->>A: verifica o HMAC sobre o corpo cru
  A->>DB: INSERT na caixa de entrada ON CONFLICT DO NOTHING
  A-->>G: 200
  W->>DB: reivindica um evento (FOR UPDATE SKIP LOCKED, prazo de 60 s)
  W->>G: relê assinatura e fatura
  W->>DB: trava a assinatura, aplica estado, fatura, pagamento, auditoria e e-mail
```

As chamadas ao gateway nunca acontecem com uma transação aberta: uma transação curta antes
(reserva), a chamada, outra transação curta depois (registro). Se o processo cair entre as duas,
a repetição usa a mesma chave de idempotência e o gateway devolve o mesmo objeto. Ver
[ADR 0007](adr/0007-concorrencia-e-gateway.md).

## Reembolso

```mermaid
sequenceDiagram
  autonumber
  actor A as Admin
  participant API
  participant DB as Postgres
  participant G as Gateway
  A->>API: POST /admin/pagamentos/{id}/reembolsos
  API->>DB: UPDATE pagamento SET reembolsado = reembolsado + v WHERE reembolsado + v <= valor
  alt nenhuma linha atualizada
    API-->>A: 409 REEMBOLSO_EXCEDE_PAGO
  else reservado
    API->>DB: cria reembolso PENDENTE e audita
    API->>G: refund (chave reembolso:<id>)
    alt sucesso
      API->>DB: CONCLUIDO, e-mail, auditoria
    else recusado
      API->>DB: FALHOU e devolve a reserva
    else sem resposta
      Note over API,DB: fica PENDENTE; o job tenta de novo com a mesma chave
    end
    API-->>A: 201 com o estado
  end
```

## Banco

```mermaid
erDiagram
  cliente ||--o{ assinatura : tem
  plano ||--o{ preco : tem
  preco ||--o{ assinatura : cobra
  assinatura ||--o{ fatura : gera
  assinatura ||--o| uso_de_trial : consome
  fatura ||--o{ pagamento : recebe
  pagamento ||--o{ reembolso : devolve
  assinatura ||--o{ divergencia_conciliacao : aponta
```

Tabelas de apoio sem relação: `webhook_evento` (caixa de entrada), `idempotencia`,
`email_saida` (fila de e-mails), `eliminacao_externa` (o que a exclusão de conta precisa apagar
no Stripe e no Keycloak) e `auditoria`.

| Decisão | Motivo |
|---|---|
| Ids UUIDv7 (`uuidv7()` do Postgres 18) | Ordenados no tempo: a chave primária serve de cursor e o índice não fragmenta |
| Paginação por cursor (keyset) com `limite + 1` | Custo constante em qualquer página; o cursor é base64url de um UUID e é validado |
| Estado como `enum` do Postgres e transição checada por gatilho | A regra RN-02 vale mesmo para quem escreve direto no banco |
| Índices parciais nas filas (`WHERE estado IN (...)`) | O índice tem só as linhas pendentes; não cresce com o histórico |
| `versao` na assinatura | Trava otimista nas trocas de plano feitas pela API |
| `ultimo_evento_em` na assinatura | RN-07: evento mais velho não muda o estado |
| Papéis `pagamentos_owner` (migrações), `pagamentos_app` (sem DDL, sem `DELETE`) e `pagamentos_retencao` (só `SELECT` e `DELETE` em `email_saida` e `idempotencia`, usado pelo job de retenção) | Menor privilégio; timeouts por sessão; quem apaga dado é um papel separado que não faz mais nada |

### Consultas quentes medidas

`scripts/explain.sql` cria, dentro de uma transação desfeita no fim, 100 mil clientes e
assinaturas, 1,2 milhão de faturas, 1 milhão de eventos de webhook (20 na fila) e 500 mil
e-mails (10 na fila), e roda `EXPLAIN (ANALYZE, BUFFERS)` com plano genérico, como o driver
executa. Resultado em 17/12/2026, Postgres 18 no Docker Desktop:

| Consulta | Plano | Tempo |
|---|---|---|
| Worker: próximo webhook (`FOR UPDATE SKIP LOCKED`) | Index Scan em `webhook_evento_fila` (parcial), 1 linha | 0,02 ms |
| Worker: próximo e-mail | Index Scan em `email_saida_fila` (parcial), 1 linha | 0,03 ms |
| Job de carência, lote de 100 | Index Scan em `assinatura_inadimplentes` (parcial) | 0,75 ms |
| `GET /me/faturas` | Index Only Scan em `assinatura_por_cliente`, Nested Loop com `fatura_por_assinatura`, Sort de 12 linhas | 1,2 ms |
| `GET /admin/assinaturas/{id}/faturas` | Index Scan Backward em `fatura_por_assinatura` | 0,08 ms |
| Conciliação, lote de 100 por keyset | Index Scan na chave primária | 0,54 ms |

O Sort em `/me/faturas` é sobre as faturas das assinaturas de um cliente (dezenas), não sobre a
tabela; o custo não cresce com o volume total. As filas ficam abaixo de 0,1 ms com 1 milhão de
eventos já processados porque os índices parciais só contêm os pendentes.

## Concorrência

| Problema | Solução | Teste |
|---|---|---|
| Duplo clique em "assinar" | `Idempotency-Key`, trava na linha do cliente, índice único parcial e chave `checkout:<id>` no gateway | 20 checkouts paralelos: 1 assinatura, 1 sessão |
| Gateway reenvia o mesmo webhook | Caixa de entrada com chave primária no `event.id`, `ON CONFLICT DO NOTHING` | O mesmo evento 10 vezes em paralelo: 1 entrada |
| Webhooks fora de ordem | Releitura do objeto atual no gateway; `ultimo_evento_em` | fast-check embaralha 7 eventos em 12 ordens: estado final sempre o mesmo |
| Dois workers no mesmo evento | `FOR UPDATE SKIP LOCKED` com prazo (lease) e tentativas contadas na reivindicação | 4 workers e 200 eventos: cada um processado uma vez |
| Worker cai no meio | Evento `PROCESSANDO` com prazo vencido volta a ser elegível | Desenho da consulta de reivindicação |
| Reembolsos simultâneos | `UPDATE` condicional atômico antes de chamar o gateway | 10 reembolsos paralelos de R$ 10,00 sobre R$ 29,90: 2 aceitos, 8 recusados |
| Carência contra pagamento | O job pega as assinaturas com `FOR UPDATE SKIP LOCKED` (a travada por um pagamento em processamento fica para a próxima rodada); se o job suspender antes, o pagamento leva de `SUSPENSA` para `ATIVA`. Em qualquer ordem, o pagamento vence | Corrida dos dois: termina ATIVA e sem `inadimplente_desde` |
| Deadlock ou serialização | A unidade de trabalho repete `40001` e `40P01`; `55P03` vira 409 | Testes de concorrência acima |
