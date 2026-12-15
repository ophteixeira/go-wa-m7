/**
 * go-wa — LP intermediária para atribuição de cliques que terminam no WhatsApp.
 *
 *  GET  /wa            grava a origem do clique, gera um ref e redireciona para o wa.me
 *  POST /api/enrich    completa o registro com _ga / _fbp / _fbc (sendBeacon da própria página)
 *  GET  /api/ref/:ref  consulta do agente de atendimento (Bearer API_KEY)
 *  cron diário         apaga registros mais antigos que RETENTION_DAYS
 */

import { mensagemPorCodigo } from "./mensagens";

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  DB: D1Database;
  WA_NUMBER: string;
  GA4_ID?: string;
  META_PIXEL_ID?: string;
  API_KEY?: string;
  RETENTION_DAYS?: string;
  REDIRECT_DELAY_MS?: string;
  WA_LIMITER?: RateLimiter;
  ENRICH_LIMITER?: RateLimiter;
}

// ---------------------------------------------------------------------------
// Constantes e validação
// ---------------------------------------------------------------------------

/** 31 símbolos: a-z e 2-9, sem 0/o/1/l/i. */
const REF_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const REF_LEN = 5;
const REF_RE = /^[a-hjkmnp-z2-9]{5}$/;

const UTM_KEYS = [
  "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "utm_id", "utm_name",
] as const;
const CLICK_ID_KEYS = ["gclid", "fbclid", "wbraid", "gbraid"] as const;

const MAX_UTM = 200;
const MAX_CLICK_ID = 512;
const MAX_UA = 512;
const MAX_REFERRER = 1000;
const ENRICH_WINDOW_S = 3600; // só aceita enrich até 1 h depois do clique
const MAX_ENRICH_BODY = 2048;

const GA_CID_RE = /^\d{1,20}\.\d{1,20}$/;
const FBP_RE = /^fb\.\d\.\d{10,16}\.\d{1,25}$/;
const FBC_RE = /^fb\.\d\.\d{10,16}\.[A-Za-z0-9_\-.]{1,500}$/;
const CLICK_ID_RE = /^[A-Za-z0-9_\-.~]+$/;

// Captura de TODOS os parâmetros da query (coluna `params`, JSON)
const PARAM_KEY_RE = /^[A-Za-z0-9_.\-[\]]{1,64}$/;
const MAX_PARAMS = 50;
const MAX_PARAM_VALUE = 500;
const MAX_PARAMS_JSON = 8000;

/** Prévias de link e robôs: respondem normalmente, mas não gravam nada. */
const BOT_UA_RE =
  /bot\b|bot\/|crawl|spider|slurp|facebookexternalhit|facebookcatalog|meta-externalagent|whatsapp\/|telegram|skypeuri|embedly|preview|headless|lighthouse|pingdom|uptime/i;

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function truncate(s: string, max: number): string {
  const chars = Array.from(s); // não corta emoji/surrogates ao meio
  return chars.length > max ? chars.slice(0, max).join("") : s;
}

/** Texto livre: remove caracteres de controle/bidi, colapsa espaços, limita tamanho. */
function cleanText(v: string | null | undefined, max: number): string | null {
  if (v == null) return null;
  const s = truncate(v.normalize("NFC").replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim(), max).trim();
  return s.length ? s : null;
}

function cleanClickId(v: string | null): string | null {
  const s = v?.trim();
  if (!s || s.length > MAX_CLICK_ID || !CLICK_ID_RE.test(s)) return null;
  return s;
}


function genRef(): string {
  const out: string[] = [];
  const buf = new Uint8Array(16);
  while (out.length < REF_LEN) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      // rejeição para não enviesar: 248 = 31 * 8
      if (b < 248 && out.length < REF_LEN) out.push(REF_ALPHABET[b % REF_ALPHABET.length]);
    }
  }
  return out.join("");
}

const nowS = () => Math.floor(Date.now() / 1000);

function retentionDays(env: Env): number {
  const n = parseInt(env.RETENTION_DAYS ?? "90", 10);
  return Number.isFinite(n) && n > 0 ? n : 90;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** JSON seguro para embutir dentro de <script>. */
function jsLiteral(v: unknown): string {
  return JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}

function clientIp(req: Request): string {
  // Usado só como chave do rate limit, em memória. Nunca é gravado.
  return req.headers.get("cf-connecting-ip") ?? "unknown";
}

async function allowed(limiter: RateLimiter | undefined, key: string): Promise<boolean> {
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    return true; // falha do limitador não pode derrubar o redirect
  }
}

// ---------------------------------------------------------------------------
// GET /wa
// ---------------------------------------------------------------------------

interface Click {
  origin: string;
  utm: Record<(typeof UTM_KEYS)[number], string | null>;
  ids: Record<(typeof CLICK_ID_KEYS)[number], string | null>;
  params: string | null; // JSON com todos os parâmetros recebidos
  referrer: string | null;
  userAgent: string | null;
  country: string | null;
  fbc: string | null;
}

/**
 * Todos os parâmetros da query, como vieram (sanitizados): {"utm_id":"m7_e70","qualquer":"coisa",...}.
 * Chave repetida vira lista. Limites: 50 chaves, 64 chars por chave, 500 por valor, 8 KB no total.
 */
function readAllParams(p: URLSearchParams): string | null {
  const out: Record<string, string | string[]> = {};
  let count = 0;
  for (const [rawKey, rawVal] of p) {
    const key = rawKey.trim();
    if (!PARAM_KEY_RE.test(key) || key === "__proto__") continue;
    const val = cleanText(rawVal, MAX_PARAM_VALUE) ?? "";
    const prev = out[key];
    if (prev === undefined) {
      if (count >= MAX_PARAMS) continue;
      out[key] = val;
      count++;
    } else if (Array.isArray(prev)) {
      if (prev.length < 10) prev.push(val);
    } else {
      out[key] = [prev, val];
    }
  }
  if (!count) return null;
  let s = JSON.stringify(out);
  // Se estourar o limite, descarta as últimas chaves até caber.
  const keys = Object.keys(out);
  while (s.length > MAX_PARAMS_JSON && keys.length) {
    delete out[keys.pop()!];
    s = JSON.stringify(out);
  }
  return keys.length ? s : null;
}

function readClick(req: Request, url: URL): Click {
  const p = url.searchParams;
  // Valores gravados exatamente como vieram (sem mudar caixa), só sanitizados.
  const utm = Object.fromEntries(UTM_KEYS.map((k) => [k, cleanText(p.get(k), MAX_UTM)])) as Click["utm"];
  const ids = Object.fromEntries(CLICK_ID_KEYS.map((k) => [k, cleanClickId(p.get(k))])) as Click["ids"];

  const hasUtm = UTM_KEYS.some((k) => utm[k]);
  let origin = "direct";
  if (utm.utm_source) origin = utm.utm_source;
  else if (!hasUtm && (ids.gclid || ids.gbraid || ids.wbraid)) origin = "google";
  else if (!hasUtm && ids.fbclid) origin = "meta";

  const country = req.headers.get("cf-ipcountry");
  return {
    origin,
    utm,
    ids,
    params: readAllParams(p),
    referrer: cleanText(req.headers.get("referer"), MAX_REFERRER),
    userAgent: cleanText(req.headers.get("user-agent"), MAX_UA),
    country: country && /^[A-Z0-9]{2}$/.test(country) ? country : null,
    // formato documentado pela Meta para _fbc: fb.1.<timestamp ms>.<fbclid>
    fbc: ids.fbclid ? `fb.1.${Date.now()}.${ids.fbclid}` : null,
  };
}

const INSERT_SQL = `INSERT INTO clicks (ref, origin, utm_source, utm_medium, utm_campaign, utm_content, utm_term,
  utm_id, utm_name, gclid, fbclid, wbraid, gbraid, fbc, params, referrer, user_agent, country, created_at)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
  ON CONFLICT(ref) DO NOTHING`;

async function saveClick(env: Env, c: Click): Promise<string> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const ref = genRef();
    const r = await env.DB.prepare(INSERT_SQL)
      .bind(
        ref, c.origin,
        c.utm.utm_source, c.utm.utm_medium, c.utm.utm_campaign, c.utm.utm_content, c.utm.utm_term,
        c.utm.utm_id, c.utm.utm_name,
        c.ids.gclid, c.ids.fbclid, c.ids.wbraid, c.ids.gbraid, c.fbc, c.params,
        c.referrer, c.userAgent, c.country, nowS(),
      )
      .run();
    if (r.meta.changes === 1) return ref; // ref inédito gravado
  }
  throw new Error("não foi possível gerar ref único");
}

async function handleWa(req: Request, env: Env, url: URL): Promise<Response> {
  const number = (env.WA_NUMBER ?? "").replace(/\D/g, "");
  if (number.length < 10 || number.length > 15) {
    return new Response("WA_NUMBER não configurado", { status: 500 });
  }

  // Texto SEMPRE do catálogo fixo (src/mensagens.ts); nenhum texto livre vem da URL.
  const base = mensagemPorCodigo(url.searchParams.get("m"));
  const ua = req.headers.get("user-agent") ?? "";
  const isBot = !ua || BOT_UA_RE.test(ua);

  let ref: string | null = null;
  if (req.method === "GET" && !isBot && (await allowed(env.WA_LIMITER, clientIp(req)))) {
    try {
      ref = await saveClick(env, readClick(req, url));
    } catch (err) {
      // Degrada sem ref: o lead chegar no WhatsApp vale mais que a atribuição.
      console.error("saveClick falhou", String(err));
    }
  }

  const text = ref ? `${base} (ref:${ref})` : base;
  const waUrl = `https://wa.me/${number}?text=${encodeURIComponent(text)}`;
  const delay = Math.min(Math.max(parseInt(env.REDIRECT_DELAY_MS ?? "300", 10) || 300, 0), 3000);

  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const html = renderPage({
    waUrl,
    ref,
    delay,
    nonce,
    ga4: isBot || !ref ? null : cleanTagId(env.GA4_ID, /^G-[A-Z0-9]{4,20}$/),
    pixel: isBot || !ref ? null : cleanTagId(env.META_PIXEL_ID, /^\d{5,20}$/),
  });

  return new Response(req.method === "HEAD" ? null : html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "x-robots-tag": "noindex, nofollow",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "content-security-policy": csp(nonce),
    },
  });
}

function cleanTagId(v: string | undefined, re: RegExp): string | null {
  const s = v?.trim();
  return s && re.test(s) ? s : null;
}

function csp(nonce: string): string {
  const g = "https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com https://*.google.com https://*.doubleclick.net";
  const fb = "https://www.facebook.com https://connect.facebook.net";
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' https://www.googletagmanager.com https://connect.facebook.net`,
    `style-src 'nonce-${nonce}'`,
    `connect-src 'self' ${g} ${fb}`,
    `img-src 'self' data: ${g} ${fb}`,
    "frame-src https://*.doubleclick.net https://www.googletagmanager.com",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function renderPage(o: {
  waUrl: string;
  ref: string | null;
  delay: number;
  nonce: string;
  ga4: string | null;
  pixel: string | null;
}): string {
  const href = escapeHtml(o.waUrl);
  const n = escapeHtml(o.nonce);
  // Script compacto, sem framework. Ordem: tags (se houver) -> após `delay` envia beacon e redireciona.
  const js = `(function(){var R=${jsLiteral(o.ref)},U=${jsLiteral(o.waUrl)},D=${o.delay},G=${jsLiteral(o.ga4)},P=${jsLiteral(o.pixel)},s=0;
function c(n){var m=document.cookie.match('(?:^|; )'+n+'=([^;]*)');try{return m?decodeURIComponent(m[1]):null}catch(e){return null}}
function b(){if(s||!R)return;s=1;try{var g=c('_ga'),i=null;if(g){var p=g.split('.');if(p.length>=4)i=p[2]+'.'+p[3]}
var d=JSON.stringify({ref:R,ga_client_id:i,fbp:c('_fbp'),fbc:c('_fbc')});
if(!(navigator.sendBeacon&&navigator.sendBeacon('/api/enrich',new Blob([d],{type:'text/plain'}))))fetch('/api/enrich',{method:'POST',body:d,keepalive:true,credentials:'same-origin'})}catch(e){}}
if(G){window.dataLayer=window.dataLayer||[];window.gtag=function(){dataLayer.push(arguments)};gtag('js',new Date());gtag('config',G);gtag('event','whatsapp_click',{ref:R,transport_type:'beacon'});
var t=document.createElement('script');t.async=1;t.src='https://www.googletagmanager.com/gtag/js?id='+G;document.head.appendChild(t)}
if(P){!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
fbq('init',P);fbq('track','PageView');fbq('track','Contact',{},{eventID:R})}
document.getElementById('w').addEventListener('click',b);addEventListener('pagehide',b);
setTimeout(function(){b();location.replace(U)},D)})();`;

  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>Abrindo o WhatsApp…</title>
<noscript><meta http-equiv="refresh" content="0;url=${href}"></noscript>
<style nonce="${n}">body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:16px/1.4 system-ui,-apple-system,sans-serif;background:#f4f6f5;color:#1b1f1d;text-align:center}main{padding:24px}a{display:inline-block;margin-top:16px;padding:14px 28px;border-radius:999px;background:#1fa855;color:#fff;font-weight:600;text-decoration:none}</style>
</head><body><main><p>Abrindo o WhatsApp…</p><a id="w" href="${href}" rel="noopener">Abrir WhatsApp</a></main>
<script nonce="${n}">${js}</script></body></html>`;
}

// ---------------------------------------------------------------------------
// POST /api/enrich
// ---------------------------------------------------------------------------

function sameOrigin(req: Request, url: URL): boolean {
  const origin = req.headers.get("origin");
  if (origin) return origin === url.origin;
  const site = req.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  return true; // navegador antigo sem Origin nem Sec-Fetch-Site: segue, protegido pelo rate limit
}

async function handleEnrich(req: Request, env: Env, url: URL): Promise<Response> {
  if (!sameOrigin(req, url)) return new Response(null, { status: 403 });
  if (!(await allowed(env.ENRICH_LIMITER, clientIp(req)))) return new Response(null, { status: 429 });

  const declared = parseInt(req.headers.get("content-length") ?? "0", 10);
  if (declared > MAX_ENRICH_BODY) return new Response(null, { status: 413 });
  const raw = await req.text();
  if (raw.length > MAX_ENRICH_BODY) return new Response(null, { status: 413 });

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    body = parsed;
  } catch {
    return new Response(null, { status: 400 });
  }

  const ref = typeof body.ref === "string" ? body.ref : "";
  if (!REF_RE.test(ref)) return new Response(null, { status: 400 });

  const pick = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : null);
  const ga = pick(body.ga_client_id, GA_CID_RE);
  const fbp = pick(body.fbp, FBP_RE);
  const fbc = pick(body.fbc, FBC_RE);

  if (ga || fbp || fbc) {
    // Só preenche campos vazios (write-once) e só dentro da janela de 1 h após o clique.
    await env.DB.prepare(
      `UPDATE clicks SET ga_client_id = COALESCE(ga_client_id, ?1), fbp = COALESCE(fbp, ?2),
         fbc = COALESCE(fbc, ?3), enriched_at = ?4
       WHERE ref = ?5 AND created_at >= ?6`,
    )
      .bind(ga, fbp, fbc, nowS(), ref, nowS() - ENRICH_WINDOW_S)
      .run();
  }
  // Sempre 204: não revela se o ref existe.
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

// ---------------------------------------------------------------------------
// GET /api/ref/:ref
// ---------------------------------------------------------------------------

async function sha256(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
}

async function authorized(req: Request, env: Env): Promise<boolean> {
  const key = env.API_KEY;
  if (!key) return false;
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return false;
  const [a, b] = await Promise.all([sha256(m[1].trim()), sha256(key)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

interface ClickRow {
  ref: string;
  origin: string;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  utm_term: string | null;
  utm_id: string | null;
  utm_name: string | null;
  params: string | null;
  gclid: string | null;
  fbclid: string | null;
  wbraid: string | null;
  gbraid: string | null;
  ga_client_id: string | null;
  fbp: string | null;
  fbc: string | null;
  referrer: string | null;
  user_agent: string | null;
  country: string | null;
  created_at: number;
  enriched_at: number | null;
}

function parseParams(s: string | null): Record<string, unknown> {
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

const iso = (s: number | null) => (s == null ? null : new Date(s * 1000).toISOString());

async function handleRef(req: Request, env: Env, ref: string): Promise<Response> {
  if (!env.API_KEY) return json({ error: "API_KEY não configurada" }, 503);
  if (!(await authorized(req, env))) return json({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
  if (!REF_RE.test(ref)) return json({ error: "ref inválido" }, 400);

  const minCreated = nowS() - retentionDays(env) * 86400;
  const row = await env.DB.prepare("SELECT * FROM clicks WHERE ref = ?1 AND created_at >= ?2")
    .bind(ref, minCreated)
    .first<ClickRow>();
  if (!row) return json({ error: "not_found" }, 404);

  return json({
    ref: row.ref,
    origem: row.origin,
    utm: {
      source: row.utm_source,
      medium: row.utm_medium,
      campaign: row.utm_campaign,
      content: row.utm_content,
      term: row.utm_term,
      id: row.utm_id,
      name: row.utm_name,
    },
    click_ids: { gclid: row.gclid, fbclid: row.fbclid, wbraid: row.wbraid, gbraid: row.gbraid },
    params: parseParams(row.params),
    cookies: { ga_client_id: row.ga_client_id, fbp: row.fbp, fbc: row.fbc },
    referrer: row.referrer,
    user_agent: row.user_agent,
    country: row.country,
    created_at: iso(row.created_at),
    enriched_at: iso(row.enriched_at),
  });
}

// ---------------------------------------------------------------------------
// Roteamento
// ---------------------------------------------------------------------------

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const m = req.method;

    try {
      if (path === "/wa") {
        if (m === "GET" || m === "HEAD") return await handleWa(req, env, url);
        return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
      }

      if (path === "/api/enrich") {
        // Sem cabeçalhos CORS: preflight de outra origem falha por design.
        if (m === "POST") return await handleEnrich(req, env, url);
        return new Response(null, { status: 405, headers: { allow: "POST" } });
      }

      const refMatch = /^\/api\/ref\/([^/]+)$/.exec(path);
      if (refMatch) {
        if (m === "GET") return await handleRef(req, env, decodeURIComponent(refMatch[1]).toLowerCase());
        return new Response(null, { status: 405, headers: { allow: "GET" } });
      }

      if (path === "/healthz") return new Response("ok", { headers: { "cache-control": "no-store" } });

      return new Response("Not found", { status: 404, headers: { "x-robots-tag": "noindex" } });
    } catch (err) {
      console.error("erro não tratado", String(err));
      return json({ error: "internal_error" }, 500);
    }
  },

  async scheduled(_ctrl: ScheduledController, env: Env): Promise<void> {
    const cutoff = nowS() - retentionDays(env) * 86400;
    const r = await env.DB.prepare("DELETE FROM clicks WHERE created_at < ?1").bind(cutoff).run();
    console.log(`limpeza: ${r.meta.changes} registro(s) com mais de ${retentionDays(env)} dias apagados`);
  },
} satisfies ExportedHandler<Env>;
