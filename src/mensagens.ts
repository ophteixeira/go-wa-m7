/**
 * Catálogo FIXO de mensagens pré-preenchidas. O link escolhe pelo código: /wa?m=<codigo>
 * Nenhum texto vem da URL. Mensagem nova = PR neste arquivo + deploy pela esteira.
 *
 * Regras (validadas no carregamento):
 *  - código: minúsculas, números e hífen, até 40 caracteres
 *  - texto: até 200 caracteres, sem "ref:" (o ref é colocado pelo serviço)
 *  - "padrao" é obrigatório (usado sem ?m= ou com código desconhecido)
 */
export const MENSAGENS: Record<string, string> = {
  padrao: "Olá! Quero conversar com um especialista da M7.",
  investimentos: "Olá! Quero conversar com um especialista da M7 sobre investimentos.",
  "conta-global": "Olá! Quero entender como investir no exterior com a Conta Global da M7.",
  "check-up-360": "Olá! Quero fazer o Check-Up Financeiro 360 da M7.",
  consorcio: "Olá! Quero entender como funciona o consórcio e simular uma carta de crédito.",
  credito: "Olá! Quero conversar sobre as opções de crédito da M7.",
  consignado: "Olá! Quero saber mais sobre o crédito consignado da M7.",
  "credito-empresa": "Olá! Tenho uma empresa e quero conversar sobre crédito com a M7.",
  seguros: "Olá! Quero conversar sobre seguros para proteger a mim e a minha família.",
};

const CODIGO_RE = /^[a-z0-9-]{1,40}$/;

for (const [codigo, texto] of Object.entries(MENSAGENS)) {
  if (!CODIGO_RE.test(codigo)) throw new Error(`mensagens.ts: código inválido "${codigo}"`);
  if (Array.from(texto).length > 200) throw new Error(`mensagens.ts: "${codigo}" passa de 200 caracteres`);
  if (/ref\s*:/i.test(texto)) throw new Error(`mensagens.ts: "${codigo}" não pode conter "ref:"`);
}
if (!MENSAGENS.padrao) throw new Error('mensagens.ts: falta a mensagem "padrao"');

export function mensagemPorCodigo(codigo: string | null): string {
  const c = codigo?.trim().toLowerCase() ?? "";
  return CODIGO_RE.test(c) && Object.hasOwn(MENSAGENS, c) ? MENSAGENS[c] : MENSAGENS.padrao;
}
