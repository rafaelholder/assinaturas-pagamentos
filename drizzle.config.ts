import { defineConfig } from 'drizzle-kit';

// Só gera SQL a partir do esquema (drizzle-kit generate); não conecta em banco nenhum.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/adaptadores/persistencia/schema.ts',
  out: './drizzle',
  casing: 'snake_case',
});
