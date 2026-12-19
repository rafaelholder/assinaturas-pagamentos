# Regras de negócio

Cada regra tem número, e o teste que a prova leva o número no nome. Valores em centavos de real.

## Catálogo

| Plano | Nível | Preço mensal | Chave no gateway (`lookup_key`) |
|---|---|---|---|
| Básico | 1 | R$ 29,90 (2990) | `basico_mensal` |
| Pro | 2 | R$ 79,90 (7990) | `pro_mensal` |
| Equipe | 3 | R$ 199,90 (19990) | `equipe_mensal` |

Valores sintéticos (`drizzle/0002_catalogo_inicial.sql`). O banco é a fonte da verdade do
catálogo: na subida, a API garante que cada preço existe no gateway (procura pelo `lookup_key`,
cria se faltar, com chave de idempotência) e guarda o id devolvido. Preço é imutável (gatilho
`preco_imutavel`): mudar valor é criar outro preço.

## Máquina de estados da assinatura

```mermaid
stateDiagram-v2
  [*] --> INCOMPLETA: checkout aberto
  INCOMPLETA --> TRIAL: pago, com trial
  INCOMPLETA --> ATIVA: pago, sem trial
  INCOMPLETA --> CANCELADA: checkout expirou
  TRIAL --> ATIVA: fim do trial, cobrança aprovada
  TRIAL --> INADIMPLENTE: fim do trial, cobrança recusada
  ATIVA --> INADIMPLENTE: renovação recusada
  ATIVA --> CANCELAMENTO_AGENDADO: cliente cancela
  TRIAL --> CANCELAMENTO_AGENDADO: cliente cancela
  CANCELAMENTO_AGENDADO --> ATIVA: cliente desfaz
  CANCELAMENTO_AGENDADO --> CANCELADA: fim do período
  INADIMPLENTE --> ATIVA: pagamento aprovado
  INADIMPLENTE --> SUSPENSA: 4a falha ou carência vencida
  SUSPENSA --> ATIVA: pagamento aprovado
  SUSPENSA --> CANCELADA: gateway encerra
  CANCELADA --> [*]
```

A tabela completa está em `src/dominio/estado-assinatura.ts` e é repetida num gatilho do banco
(`assinatura_transicao_valida`); um teste compara as duas, par a par, para os 49 pares possíveis.
Também são permitidas, por serem possíveis no Stripe: `INCOMPLETA -> INADIMPLENTE`,
`CANCELAMENTO_AGENDADO -> TRIAL`, `TRIAL`, `ATIVA` e `INADIMPLENTE -> CANCELADA`.

Quem tem acesso ao produto: `TRIAL`, `ATIVA`, `CANCELAMENTO_AGENDADO` e `INADIMPLENTE` dentro da
carência. `INCOMPLETA`, `SUSPENSA` e `CANCELADA` não têm.

## Regras

| Nº | Regra | Onde fica | Teste que prova |
|---|---|---|---|
| RN-01 | Dinheiro é inteiro em centavos (BRL), nunca float. Valor fora de inteiro seguro ou negativo é erro de domínio. O banco guarda `bigint` com `CHECK`s. | `dominio/dinheiro.ts`, schema | `RN-01 dinheiro em centavos`; `invariantes de dinheiro estão no banco` |
| RN-02 | Transição de estado só pela tabela. Mesmo estado é aceito sem efeito (evento repetido); qualquer outra fora da tabela é `TRANSICAO_INVALIDA`. | domínio e gatilho do banco | `RN-02 a tabela inteira`; propriedade com fast-check; `RN-02: o gatilho do banco aceita exatamente as transições do domínio` |
| RN-03 | Trial de 14 dias, uma vez por pessoa. A chave é o e-mail normalizado (minúsculas, sem `+sufixo`, sem pontos no Gmail, googlemail vira gmail) passado por HMAC-SHA256 com `CHAVE_HASH_EMAIL`. O uso fica reservado no checkout, consumido no pagamento e liberado se o checkout expirar. | `dominio/trial.ts`, tabela `uso_de_trial` com índice único parcial | `RN-03: o mesmo e-mail não ganha um segundo trial`; `checkout expirado ... devolve o direito ao trial` |
| RN-04 | Upgrade (nível maior, ou mesmo nível e preço maior) vale na hora e cobra agora a diferença proporcional ao tempo que falta, arredondada para baixo (a favor do cliente). Downgrade não cobra nem credita: o preço muda no gateway sem proporcional e, localmente, o plano atual continua até o período virar (`precoAgendadoId`). | `dominio/proporcional.ts`, `dominio/sincronizacao.ts` | `RN-04: upgrade cobra a diferença proporcional`; propriedades do proporcional; `downgrade agendado segura o preço` |
| RN-05 | Renovação recusada leva a `INADIMPLENTE`, com acesso por 7 dias de carência. A 4ª falha (a cobrança original mais 3 retentativas) ou o fim da carência suspendem (`SUSPENSA`, sem acesso). Pagamento aprovado reativa e zera as tentativas. Um e-mail sai em cada etapa. | `dominio/carencia.ts`, job de carência | `RN-05: renovação recusada ... a 4ª falha suspende`; `carência vencida suspende`; corrida carência contra pagamento |
| RN-06 | Cancelamento vale no fim do período pago; até lá o acesso continua e dá para desfazer. | `aplicacao/servicos/assinaturas.ts` | `RN-06: cancelamento vale no fim do período e pode ser desfeito` |
| RN-07 | Cada webhook é processado uma vez por `event.id` (inbox com chave primária). O estado aplicado é sempre o que o gateway diz **agora** (relido no processamento), e um evento mais velho que o último aplicado não muda o estado. Falha de processamento tenta de novo com espera de 2^n segundos (até 1 hora), no máximo 8 vezes; depois fica em `ERRO` para análise. | `aplicacao/servicos/webhooks.ts` | `o mesmo webhook 10 vezes em paralelo entra uma vez só`; `qualquer ordem de entrega leva ao mesmo estado final` (fast-check embaralha 7 eventos) |
| RN-08 | A conciliação (diária, `CONCILIACAO_INTERVALO_MIN`) compara cada assinatura não encerrada com o gateway e registra as diferenças para revisão humana. Ela **não corrige sozinha**, e a mesma divergência aberta não é registrada duas vezes. | `ServicoDeConciliacao`, índice `divergencia_uma_aberta` | `RN-08: conciliação registra divergência uma vez e não corrige sozinha` |
| RN-09 | Reembolso só por ADMIN, com motivo (5 a 500 caracteres), total ou parcial. A soma dos reembolsos nunca passa do valor pago: o valor é reservado num `UPDATE` condicional antes de chamar o gateway. Se o gateway recusar, a reserva é devolvida; se a resposta não vier, o reembolso fica `PENDENTE` e um job tenta de novo com a mesma chave. | `aplicacao/servicos/reembolsos.ts` | `RN-09: ADMIN acha o pagamento pela API e reembolsa`; `10 reembolsos parciais paralelos nunca somam mais que o pago` |
| RN-10 | Todo comando exige `Idempotency-Key` (8 a 100 caracteres de `[A-Za-z0-9_-]`). A mesma chave com o mesmo pedido devolve a resposta guardada (cabeçalho `Idempotent-Replayed: true`); com pedido diferente, 422; ainda em andamento, 409. A chave vale 24 h: depois disso o mesmo valor é um comando novo, e o job de retenção a apaga. Toda chamada ao gateway leva uma chave derivada da operação local (`checkout:<id>`, `troca:<id>:<preço>:<versão>`, `reembolso:<id>`). | `ServicoDeIdempotencia`, `GatewayStripe` | `RN-10: comando sem Idempotency-Key é recusado`; `mesma chave e mesmo pedido devolvem a mesma resposta`; `RN-10: reenvio com uma chave vencida (ainda não apagada) é comando novo` |
| RN-11 | No máximo uma assinatura não encerrada por cliente. Um checkout com assinatura vigente responde 409; com uma `INCOMPLETA`, reaproveita a sessão aberta. | índice único parcial `assinatura_uma_vigente_por_cliente`, trava na linha do cliente | `RN-11: 20 checkouts paralelos do mesmo cliente criam 1 assinatura e 1 sessão`; teste do índice |

## Privacidade

| RN | Regra | Onde | Teste |
|---|---|---|---|
| RN-12 | Exclusão de conta alcança tudo o que identifica a pessoa fora da guarda fiscal: o cadastro e os avisos da fila de e-mails ficam anônimos, aviso pendente não sai mais, as chaves de idempotência perdem o `sub`, o cliente no Stripe fica sem nome e com e-mail anônimo e o usuário no Keycloak é excluído (esses dois pelo worker, com retentativa). Retenção: e-mail enviado é apagado depois de 30 dias e com erro depois de 90, por um papel do banco que só pode isso. | `ServicoDeClientes.anonimizar`, `dominio/retencao.ts`, `ServicoDeRetencao`, papel `pagamentos_retencao` | `com assinatura vigente é 409; depois de encerrada anonimiza e mantém recibos` (varredura do schema); `apaga enviados há mais de 30 dias e erros há mais de 90, em lotes`; `RN-10: chave de idempotência com mais de 24 h é apagada`; `o papel de retenção só lê e apaga a fila de e-mails e a idempotência`; `Keycloak fora do ar: tenta de novo depois e conclui; esgotadas as tentativas, fica em ERRO` |
| RN-13 | O titular exporta tudo o que o sistema guarda sobre ele (`GET /me/dados`): conta, assinaturas, faturas, pagamentos, reembolsos e e-mails. Nada de outro cliente, nada de terceiro (quem pediu o reembolso), nenhum id do gateway. Sem cache, 5 por minuto, registrado na auditoria. | `ServicoDeClientes.exportar`, `RepositorioDoTitular` | `RN-13: a exportação do cliente1 traz todos os registros dele e nenhum do cliente2`; `quem nunca assinou recebe a exportação vazia` |

## Papéis

| Ação | CLIENTE | SUPORTE | ADMIN |
|---|---|---|---|
| Ver o catálogo | sim (público) | sim | sim |
| Assinar, trocar de plano, cancelar, ver as próprias faturas | sim | não | não |
| Ver assinatura ou fatura por id | só as próprias (outras: 404) | qualquer | qualquer |
| Listar assinaturas, faturas de uma assinatura, divergências, reembolsos de um pagamento | não | sim | sim |
| Reembolsar, rodar a conciliação, ver a auditoria | não | não | sim |
| Excluir a própria conta (LGPD) | sim | não | não |

Rota sem papel declarado não abre (negação por padrão): o guard exige `@Papeis` ou `@Publico`.

## Erros

Formato problem+json (RFC 9457) com `status`, `title`, `codigo`, `detail` quando ajuda, e
`correlationId` (o mesmo do log e do cabeçalho `x-correlation-id`). Nunca há stack trace.

| Status | `codigo` | Quando |
|---|---|---|
| 400 | `VALIDACAO` | Corpo, parâmetro ou consulta fora do esquema (inclui campo a mais e id que não é UUID); `campos` lista os problemas |
| 400 | `WEBHOOK_INVALIDO` | Assinatura do webhook ausente, errada ou com mais de 300 s |
| 401 | | Sem token ou token inválido |
| 403 | | Papel sem permissão |
| 404 | `NAO_ENCONTRADO` | Recurso inexistente ou de outro cliente |
| 409 | `ASSINATURA_EXISTENTE`, `MESMO_PLANO`, `ASSINATURA_SEM_GATEWAY`, `ASSINATURA_VIGENTE` | Conflito com o estado da assinatura |
| 409 | `REEMBOLSO_EXCEDE_PAGO` | RN-09 |
| 409 | `TRANSICAO_INVALIDA` | RN-02 |
| 409 | `ASSINATURA_ALTERADA`, `RECURSO_OCUPADO`, `CONFLITO_DE_UNICIDADE`, `IDEMPOTENCIA_EM_ANDAMENTO` | Concorrência: outro pedido mexeu no mesmo recurso; repetir |
| 422 | `IDEMPOTENCY_KEY_AUSENTE`, `IDEMPOTENCY_KEY_INVALIDA`, `IDEMPOTENCIA_DIVERGENTE` | RN-10 |
| 422 | `ESTADO_NAO_PERMITE`, `VALOR_INVALIDO`, `PRECO_SEM_GATEWAY`, `CURSOR_INVALIDO`, `EMAIL_AUSENTE` | Pedido válido no formato, mas não nesta situação |
| 429 | `LIMITE_EXCEDIDO` | Limite por minuto (geral 120, checkout 10) por usuário, ou por IP sem token |
| 502 | `GATEWAY_INDISPONIVEL` | O gateway não respondeu ou respondeu erro temporário; repetir com a mesma `Idempotency-Key` |

## Trilha de auditoria

Tabela `auditoria`, só inserção (gatilho bloqueia `UPDATE`, `DELETE` e `TRUNCATE`; o usuário da
aplicação nem tem permissão). Ações registradas: `CHECKOUT_INICIADO`, `CHECKOUT_EXPIRADO`,
`ASSINATURA_ESTADO_ALTERADO` (com estado anterior, novo e evento de origem),
`UPGRADE_SOLICITADO`, `DOWNGRADE_AGENDADO`, `REEMBOLSO_SOLICITADO`, `REEMBOLSO_CONCLUIDO`,
`REEMBOLSO_FALHOU` e `CLIENTE_ANONIMIZADO`. O ator é o `sub` do token, ou `gateway` e `sistema`
nos processos automáticos.
