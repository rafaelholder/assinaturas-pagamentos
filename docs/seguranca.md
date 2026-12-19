# Segurança

Modelo de ameaças curto (STRIDE) e cada controle com a ameaça que mitiga, a referência e o teste
que o prova. Referências: OWASP API Security Top 10 2023 (API1 a API10), OWASP ASVS 5.0, CWE,
PCI DSS 4.0 e LGPD.

## Ativos e fronteiras

- **Ativos:** dinheiro (cobranças e reembolsos corretos), estado das assinaturas (acesso pago),
  chaves do Stripe e segredo de webhook, dados pessoais (nome e e-mail), trilha de auditoria.
- **Atores:** cliente, suporte e admin (autenticados no Keycloak); o Stripe (chama o webhook);
  atacante externo sem conta; cliente agindo fora do próprio escopo.
- **Fronteiras:** navegador para a API (Bearer JWT), navegador para o checkout hospedado (o cartão
  só passa por aqui), Stripe para a API (webhook assinado), API para o Stripe (chave restrita),
  API para o Postgres, API para o Keycloak (JWKS). Só a API, o Keycloak, o Mailpit e o simulador
  são publicados no host, sempre em `127.0.0.1`.

## STRIDE

| Ameaça | Exemplo | Controles |
|---|---|---|
| **S**poofing | Webhook forjado dizendo "fatura paga"; token de outro sistema | HMAC-SHA256 do Stripe sobre o corpo cru, comparação em tempo constante, tolerância de 300 s; e mesmo com um evento válido, o estado vem de uma releitura no gateway. JWT verificado por assinatura (RS256), `iss`, `aud = pagamentos-api` e `exp` |
| **T**ampering | Mudar o preço no corpo do checkout; alterar a auditoria; pular estado | Corpo estrito (campo a mais é 400); o valor sempre vem do catálogo, nunca do cliente; preço imutável, auditoria só inserção e transições checadas por gatilhos no banco |
| **R**epudiation | "Não fui eu que reembolsei" | Auditoria com o `sub` do token, ação, entidade e detalhes; reembolso exige motivo |
| **I**nformation disclosure | Ver fatura de outro cliente; vazar chave em log; erro com stack | BOLA devolve 404; logs sem corpo de requisição e com redação de `authorization`, `stripe-signature`, cookies e e-mail; erro de configuração mostra só o nome da variável; problem+json sem detalhe interno |
| **D**enial of service | Rajada de checkouts (custa chamadas ao gateway); corpo enorme | Limite por usuário (120/min) e no checkout (10/min); corpo JSON até 64 KB; `statement_timeout` 5 s, `lock_timeout` 2 s; timeout e retentativas limitadas no SDK |
| **E**levation of privilege | Suporte reembolsando; cliente chamando rota de admin | Papéis por rota com negação por padrão; matriz rota x papel testada |

## Controles

| Controle | Ameaça | Referência | Teste |
|---|---|---|---|
| Cartão nunca passa pelo servidor: checkout hospedado do Stripe; nenhuma coluna de cartão | Vazamento de dado de cartão; escopo PCI | PCI DSS SAQ A | `PCI DSS SAQ A: nenhuma coluna guarda dado de cartão` |
| Webhook verificado sobre o corpo cru, antes de qualquer `JSON.parse`; 300 s de tolerância; aceita dois segredos durante a troca | Webhook forjado, replay, adulteração | ASVS V10 (Secure Communication), CWE-345, CWE-294 | `sem assinatura, segredo errado, corpo alterado ou timestamp velho: 400`; contrato com o SDK oficial nos dois sentidos |
| Estado aplicado a partir de releitura no gateway, não do corpo do evento | Evento válido porém velho ou manipulado | CWE-807 | `qualquer ordem de entrega leva ao mesmo estado final` |
| Chave live recusada na subida fora de produção; log só com o prefixo | Cobrança real por engano no `.env` | CWE-798, ASVS V13 | `chave live é recusada fora de produção`; `a mensagem de erro mostra só o prefixo` |
| Chave restrita do Stripe (`rk_test_`) com o mínimo de permissões | Chave vazada com poder total sobre a conta | Princípio do menor privilégio | Documentado no README (permissão por recurso) |
| JWT: RS256, `iss`, `aud`, `exp`, chaves do JWKS | Token forjado ou de outro sistema | API2, ASVS V9 | `token de outro emissor, de outra audiência ou vencido é recusado` |
| Negação por padrão: rota precisa de `@Papeis` ou `@Publico` | Rota nova esquecida aberta | API5, CWE-862 | Matriz de 7 rotas x 4 perfis |
| Cliente só vê o que é dele; fora do escopo responde 404 | BOLA | API1, CWE-639 | `cliente2 não vê assinatura nem fatura do cliente1 (404)` |
| Corpo estrito (`z.strictObject`); usuário vem do token, nunca do corpo; valor vem do catálogo | Mass assignment | API3, CWE-915 | `campo a mais no corpo é recusado` |
| Ids validados como UUID; cursor validado; SQL só pelo Drizzle (parâmetros) | Injeção | CWE-89, ASVS V5 | `id que não é UUID responde 400`; `cursor adulterado é 422`; Semgrep |
| Limite por usuário (ou IP) e menor no checkout | Abuso, custo no gateway | API4 | `checkout passa do limite e recebe 429` |
| `Idempotency-Key` nos comandos e chave derivada em toda chamada ao gateway | Cobrança ou reembolso dobrado por repetição | API6 (fluxos sensíveis) | `mesma chave e mesmo pedido devolvem a mesma resposta`; testes de concorrência |
| Reembolso só ADMIN, com motivo, limitado ao pago (`UPDATE` condicional) | Fraude interna, reembolso acima do pago | API5, CWE-841 | `SUPORTE não reembolsa (403)`; `10 reembolsos paralelos` |
| Usuário de banco sem DDL e sem `DELETE`; `UPDATE` em `preco` só na coluna do id do gateway | Injeção com efeito destrutivo | CWE-250, CIS PostgreSQL | `a aplicação não apaga, não cria tabela e não altera valor de preço` |
| Auditoria, preço e pagamento imutáveis; transição de estado checada também no banco | Adulteração direta no banco | CWE-284 | `auditoria registrou as mudanças e é imutável`; teste do gatilho de transição |
| Timeouts de sessão no banco (statement 5 s, lock 2 s, idle in transaction 30 s) | Transação presa segurando trava | CWE-400 | `a sessão da aplicação tem limites de tempo` |
| problem+json sem stack, com `correlationId` | Vazamento de detalhe interno | API8, CWE-209 | `erros saem como problem+json sem stack` |
| Cabeçalhos (helmet), CSP estrita (relaxada só em `/docs`), CORS por lista, `trust proxy` desligado | XSS, clickjacking, origem cruzada | API8, ASVS V14 | Configuração em `adaptadores/web/http.ts` |
| Saúde numa porta de gestão separada, não publicada | Exposição de informação operacional | API9 | `docker-compose.yml` |
| Contêineres não-root (uid 10001), `read_only`, `cap_drop: ALL`, `no-new-privileges`, imagens por digest, `apk upgrade` | Fuga de contêiner, imagem adulterada, CVE do sistema base | CIS Docker | hadolint e Trivy no CI |
| Segredos só no `.env`; Gitleaks no pre-commit, no CI e push protection | Segredo no Git | CWE-798, CWE-312 | `.gitleaks.toml` com regras para chaves e `whsec_` do Stripe |
| Dependências: versões exatas, `npm ci`, `--ignore-scripts` no build da imagem, osv-scanner, `npm audit signatures`, SBOM | Cadeia de suprimentos | OWASP A06 (componentes vulneráveis), SLSA | `seguranca.yml` |

## LGPD

- **Minimização:** o cliente local guarda `sub`, nome e e-mail, e só. Nenhum dado de cartão, nem
  o payload dos webhooks (a caixa de entrada guarda tipo, ids e datas). O Stripe recebe só o
  e-mail (o recibo precisa dele), nunca o nome.
- **Trial sem e-mail em claro:** `uso_de_trial` guarda o HMAC do e-mail normalizado. A regra de
  um trial por pessoa continua valendo depois que a conta é excluída.
- **Logs:** o pino remove e-mail, `authorization`, `stripe-signature`, `idempotency-key` e
  cookies, não registra o corpo das requisições e grava a URL sem a query string.
- **Eliminação (`DELETE /me`):** com assinatura encerrada, nome e e-mail viram valores anônimos
  no cadastro **e nos avisos guardados na fila de e-mails** (cada linha de `email_saida` pertence
  a um cliente); os avisos que ainda não tinham saído viram `ERRO` e não são mais enviados. Tudo
  na mesma transação, e a ação é auditada. Faturas, pagamentos e auditoria ficam, porque
  comprovam cobrança e têm guarda fiscal; eles se ligam a um cliente sem identificação. O teste
  varre todas as colunas de texto e JSON do schema (lidas do catálogo, então tabelas novas entram
  sozinhas) atrás do e-mail e do nome do cliente excluído. As chaves de idempotência do cliente
  deixam de apontar para o `sub` original.
- **Eliminação nos terceiros:** a mesma transação agenda, em `eliminacao_externa`, o que precisa
  sair do Stripe e do Keycloak. O worker executa fora da transação (como toda chamada ao
  gateway), com retentativa de 2^n x 5 s e no máximo 8 tentativas: no Stripe, o cliente fica sem
  nome e com um e-mail anônimo (ele continua existindo, porque as faturas apontam para ele); no
  Keycloak, o usuário é excluído. Para isso o worker usa um cliente de serviço próprio,
  `pagamentos-eliminacao`, cujo único papel é `manage-users`, com os escopos `basic`, `roles` e
  `kc-admin-api` (este último põe no token a audiência que a API de administração do Keycloak
  26.8 exige). Ao concluir, a referência ao terceiro (`cus_...`, `sub`) é apagada da linha; uma
  tarefa que esgota as tentativas fica em `ERRO`, com a referência, para alguém resolver à mão.
- **Acesso e portabilidade (`GET /me/dados`, RN-13):** devolve em JSON conta, assinaturas,
  faturas, pagamentos, reembolsos e e-mails do titular. Não entram ids do gateway nem quem da
  equipe pediu um reembolso (dado de terceiro). Resposta com `Cache-Control: no-store`, limite de
  5 por minuto, e cada exportação fica na auditoria (`DADOS_EXPORTADOS`). Sem paginação de
  propósito: o volume por titular é limitado (uma assinatura vigente, uma fatura por mês, e-mails
  apagados em 30 a 90 dias).
- **Retenção (RN-12):** o texto de um aviso não tem finalidade depois do envio. Um job diário do
  worker apaga, em lotes, os e-mails enviados há mais de 30 dias, os com erro há mais de 90 e as
  chaves de idempotência com mais de 24 h (RN-10). Ele conecta com um papel próprio,
  `pagamentos_retencao`, que só lê e apaga `email_saida` e `idempotencia`; a API e o resto do
  worker continuam sem `DELETE` em lugar nenhum. Uma chave vencida que o job ainda não apagou já
  vale como comando novo. Atenção: os prazos são uma decisão de
  projeto registrada aqui, não uma exigência legal conferida.
- **Limitações conhecidas:** a auditoria guarda o `sub` de quem agiu e o motivo livre do
  reembolso (achado P6 da revisão de privacidade, em aberto). O Stripe guarda o histórico de
  faturas com o e-mail da época; a anonimização do cliente não reescreve faturas já emitidas.
  `manage-users` permite mais do que excluir (criar e alterar usuários); o Keycloak não tem um
  papel mais estreito, e o segredo do cliente de serviço só existe no worker.

## O que fica de fora (escopo de portfólio)

- Limite de requisições em memória: vale por instância. Com várias réplicas, trocar por Redis.
- Sem rotação automática de `CHAVE_HASH_EMAIL` (trocar a chave apagaria o histórico de trial).
