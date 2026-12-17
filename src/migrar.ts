import { migrar } from './adaptadores/persistencia/banco.js';

// Passo "migrate" do Compose: aplica drizzle/ como dono do schema e termina.
const url = process.env['DB_URL_MIGRACAO'];
if (!url) throw new Error('DB_URL_MIGRACAO ausente');
await migrar(url, process.env['PASTA_MIGRACOES'] ?? 'drizzle');
// Processo de uma linha só, sem o logger da aplicação: stdout em JSON basta.
// eslint-disable-next-line no-console
console.log(JSON.stringify({ msg: 'migrações aplicadas' }));
