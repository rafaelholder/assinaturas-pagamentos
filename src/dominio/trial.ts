import { createHmac } from 'node:crypto';

/** RN-03: o trial dura 14 dias e vale uma vez por e-mail. */
export const DIAS_DE_TRIAL = 14;

const DOMINIOS_SEM_PONTOS = new Set(['gmail.com', 'googlemail.com']);

/**
 * Forma canônica do e-mail para a regra de trial: minúsculas, sem "+sufixo" e, no Gmail,
 * sem pontos no usuário (fulano.silva+x@gmail.com e fulanosilva@gmail.com são a mesma caixa).
 */
export function normalizarEmail(email: string): string {
  const limpo = email.trim().toLowerCase();
  const arroba = limpo.lastIndexOf('@');
  if (arroba <= 0 || arroba === limpo.length - 1) {
    throw new TypeError('E-mail sem usuário ou domínio.');
  }
  let usuario = limpo.slice(0, arroba);
  let dominio = limpo.slice(arroba + 1);
  // "+sufixo" só sai se sobrar usuário: "+promo@x" é um endereço válido por si.
  const mais = usuario.indexOf('+');
  if (mais > 0) usuario = usuario.slice(0, mais);
  if (dominio === 'googlemail.com') dominio = 'gmail.com';
  if (DOMINIOS_SEM_PONTOS.has(dominio) && usuario.replaceAll('.', '').length > 0)
    usuario = usuario.replaceAll('.', '');
  if (usuario.length === 0) throw new TypeError('E-mail sem usuário.');
  return `${usuario}@${dominio}`;
}

/**
 * O banco guarda só um HMAC do e-mail normalizado (LGPD: minimização). Com a chave fora do
 * banco, um vazamento da tabela não permite testar e-mails por dicionário.
 */
export function impressaoDoEmail(email: string, chave: string): string {
  return createHmac('sha256', chave).update(normalizarEmail(email)).digest('hex');
}
