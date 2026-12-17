# 0006: Caixa de entrada de webhooks que relê o estado no gateway

**Situação:** aceita.

## Contexto

O Stripe entrega webhooks pelo menos uma vez, sem garantia de ordem, e reenvia se a resposta
demorar. Processar dentro da requisição do webhook segura a conexão e transforma qualquer falha
nossa num reenvio. Aplicar o conteúdo do evento como verdade faz um evento atrasado desfazer um
estado mais novo.

## Decisão

1. A rota verifica a assinatura sobre o corpo cru e grava na tabela `webhook_evento` só o id, o
   tipo, a data no gateway e os ids da assinatura e da fatura, com `ON CONFLICT (id) DO NOTHING`.
   Responde 200 em seguida.
2. O worker reivindica um evento por vez com `FOR UPDATE SKIP LOCKED` e um prazo de 60 s;
   evento em processamento com prazo vencido volta para a fila. As tentativas contam na
   reivindicação; a espera entre elas dobra até 1 hora, e após 8 o evento fica em `ERRO`.
3. O worker **relê** a assinatura e a fatura no gateway, fora da transação, e aplica o estado
   atual com a linha da assinatura travada. Evento com data anterior a `ultimo_evento_em` só é
   registrado.

## Alternativas descartadas

- Processar na própria requisição do webhook: simples, mas acopla a disponibilidade do Stripe à
  nossa e reprocessa a cada reenvio.
- Guardar o payload inteiro: facilita depurar, mas guarda dados pessoais (e-mail, nome) que não
  são necessários, contra a minimização da LGPD.
- Fila externa (RabbitMQ, SQS): o Postgres já dá a garantia necessária com `SKIP LOCKED`; um
  serviço a mais não traria nada nesta escala.

## Consequências

- Duplicado e fora de ordem deixam de ser problema: o fast-check embaralha a entrega e o estado
  final é sempre o mesmo.
- Cada evento custa uma ou duas leituras no gateway. Dentro do limite de leitura do Stripe para
  este volume; com volume alto, agrupar eventos da mesma assinatura seria o próximo passo.
