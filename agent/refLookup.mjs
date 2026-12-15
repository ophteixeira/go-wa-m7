/**
 * Versão Node (>= 18, fetch nativo) da função do agente de atendimento.
 * Nunca lança: em qualquer falha devolve origem "desconhecida".
 *
 * Env: GO_WA_BASE_URL (ex.: https://go.meudominio.com), GO_WA_API_KEY
 */

const REF_RE = /ref:([a-z2-9]{5})/i;

const desconhecida = (ref = null) => ({
  origem: "desconhecida",
  midia: null,
  campanha: null,
  conteudo: null,
  termo: null,
  utm_id: null,
  utm_name: null,
  click_ids: {},
  parametros: {},
  ref,
});

export function extrairRef(mensagem) {
  const m = typeof mensagem === "string" ? REF_RE.exec(mensagem) : null;
  return m ? m[1].toLowerCase() : null;
}

export async function origemDoLead(
  primeiraMensagem,
  { baseUrl = process.env.GO_WA_BASE_URL, apiKey = process.env.GO_WA_API_KEY, timeoutMs = 3000 } = {},
) {
  const ref = extrairRef(primeiraMensagem);
  if (!ref) return desconhecida();
  if (!baseUrl || !apiKey) return desconhecida(ref);

  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/ref/${ref}`, {
      // User-Agent explícito: a Cloudflare bloqueia alguns UAs padrão de bibliotecas (erro 1010).
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json", "User-Agent": "go-wa-agent/1.0" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return desconhecida(ref); // 404 = inexistente/expirado
    const data = await res.json();

    const utm = data.utm ?? {};
    const clickIds = Object.fromEntries(Object.entries(data.click_ids ?? {}).filter(([, v]) => v));
    for (const k of ["fbp", "fbc", "ga_client_id"]) if (data.cookies?.[k]) clickIds[k] = data.cookies[k];

    return {
      origem: data.origem || "desconhecida",
      midia: utm.medium ?? null,
      campanha: utm.campaign ?? null,
      conteudo: utm.content ?? null,
      termo: utm.term ?? null,
      utm_id: utm.id ?? null,
      utm_name: utm.name ?? null,
      click_ids: clickIds,
      parametros: data.params ?? {}, // TODOS os parâmetros da URL, como vieram
      ref,
    };
  } catch {
    return desconhecida(ref);
  }
}

// node agent/refLookup.mjs "Olá (ref:abcde)"
if (process.argv[1]?.endsWith("refLookup.mjs")) {
  const msg = process.argv.slice(2).join(" ") || "Olá! (ref:abcde)";
  console.log(JSON.stringify(await origemDoLead(msg), null, 2));
}
