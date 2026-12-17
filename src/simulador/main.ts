import { criarSimulador } from './simulador.js';

// Processo separado no Compose ("gateway-simulado"). Só para desenvolvimento e CI.
const exigir = (nome: string): string => {
  const valor = process.env[nome];
  if (!valor) throw new Error(`variável ${nome} ausente`);
  return valor;
};

const simulador = criarSimulador({
  chaveDaApi: exigir('STRIPE_API_KEY'),
  segredoDoWebhook: exigir('STRIPE_WEBHOOK_SECRET'),
  urlDoWebhook: exigir('SIMULADOR_URL_DO_WEBHOOK'),
  urlPublica: exigir('SIMULADOR_URL_PUBLICA'),
  entregaAutomatica: true,
});
const porta = Number(process.env['PORTA'] ?? 12111);
const servidor = simulador.app.listen(porta, () => {
  // eslint-disable-next-line no-console -- processo de desenvolvimento, sem o logger da aplicação
  console.log(JSON.stringify({ msg: 'simulador do gateway no ar', porta }));
});
for (const sinal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sinal, () => servidor.close(() => process.exit(0)));
}
