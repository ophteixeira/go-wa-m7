# go-wa: LP intermediária para atribuição de cliques no WhatsApp

Os links de campanha apontam para `go.[meudominio.com]/wa?utm_...`. O Worker grava a origem do clique no D1, gera um
**ref** de 5 caracteres e redireciona para o `wa.me` com `(ref:xxxxx)` no fim da mensagem pré-preenchida. O agente de
atendimento extrai o ref da primeira mensagem e consulta `GET /api/ref/:ref` para saber de onde o lead veio.

```
Anúncio ──► go.dominio.com/wa?utm_* ──► [Worker] grava no D1 + página leve (GA4/Pixel + beacon)
                                              │ ~300 ms
                                              ▼
                              wa.me/55...?text=Olá!... (ref:k7m2q)
                                              │
                                   lead envia a mensagem
                                              ▼
                      Agente IA ──► GET /api/ref/k7m2q (Bearer) ──► CRM
```

**No ar (teste):** https://go-wa.m7fin.workers.dev · D1 `go-wa` (região ENAM) · cron diário 06:00 UTC.

> **Para a TI:** o resumo de arquitetura, segurança, LGPD e permissões está em
> [`docs/anexo-tecnico-TI.md`](docs/anexo-tecnico-TI.md). Para publicar em outra conta Cloudflare, siga o
> "Deploy passo a passo" abaixo: crie um D1 novo (o `database_id` do `wrangler.toml` é da conta de teste), gere uma
> `API_KEY` nova e descomente `routes` com `go.m7financas.com.br`. Os arquivos `.dev.vars` e `.secrets.local` não
> fazem parte do pacote.

> ⚠️ O `WA_NUMBER` publicado ainda é o placeholder `5500000000000` (o DDD 00 não existe, então nenhuma pessoa real
> recebe mensagem). Troque pelo número real antes de usar em campanha (passo 5).

## Estrutura

| Arquivo | O que é |
|---|---|
| `src/index.ts` | Worker completo (rotas, HTML, validação, cron) |
| `schema.sql` | Tabela `clicks` + índice |
| `wrangler.toml` | Config, variáveis, D1, rate limits, cron |
| `tests/smoke.sh` | Teste de ponta a ponta com curl (34 verificações) |
| `agent/ref_lookup.py` / `agent/refLookup.mjs` | Função do agente de atendimento (Python e Node) |
| `.dev.vars` | `API_KEY` local para `wrangler dev` (não versionar) |
| `.secrets.local` | API_KEY de produção gerada no deploy (não versionar, guarde num cofre) |

## Endpoints

### `GET /wa`
**Recebe tudo.** Grava **todos** os parâmetros da URL, exatamente como vieram (mesma caixa, só sanitizados), na
coluna `params` (JSON). Os mais usados também ganham colunas próprias: `utm_source`, `utm_medium`, `utm_campaign`,
`utm_content`, `utm_term`, `utm_id`, `utm_name`, `gclid`, `fbclid`, `wbraid` e `gbraid`. Limites do `params`: 50
chaves, 500 caracteres por valor e 8 KB no total. Chave repetida (`tag=a&tag=b`) vira lista. A mensagem vem **só do catálogo fixo** `src/mensagens.ts`, escolhida
por `?m=<codigo>`; sem `m` ou com código desconhecido, usa `padrao`. Nenhum texto livre da URL (`msg`, `text`…) é usado.

- Gera o ref no alfabeto `abcdefghjkmnpqrstuvwxyz23456789` (sem 0/o/1/l/i; 31⁵ ≈ 28,6 milhões de combinações). A
  unicidade é garantida pela `PRIMARY KEY` + `INSERT … ON CONFLICT DO NOTHING`, com até 6 tentativas.
- Grava ref, UTMs, click IDs, `Referer`, `User-Agent`, `cf-ipcountry` e `created_at`. **O IP não é gravado.**
- `origin` = `utm_source` (como veio). Sem nenhuma UTM: `google` se vier gclid/gbraid/wbraid, `meta` se vier só
  fbclid e `direct` nos demais casos.
- Quando vem `fbclid`, o `fbc` já é derivado no servidor (`fb.1.<ms>.<fbclid>`, formato da Meta). Isso não depende do
  cookie existir a tempo.
- Responde com uma página de ~2,7 KB: GA4 `whatsapp_click` e Pixel `Contact` (com `eventID` = ref, pronto para
  deduplicar com a CAPI) quando configurados; beacon com `_ga`/`_fbp`/`_fbc` para `/api/enrich`; `location.replace`
  após `REDIRECT_DELAY_MS`; botão "Abrir WhatsApp" e `<noscript>` com meta refresh.
- Mensagem nova = PR em `src/mensagens.ts` (código em minúsculas/hífen, texto até 200 caracteres, sem `ref:`; validado no build) + deploy.
  Tudo é escapado no HTML, o JSON embutido no `<script>` é seguro e a CSP usa nonce.
- Robôs de prévia (facebookexternalhit, WhatsApp, Telegram, bots…) recebem a página **sem gravar**. Isso evita lixo no
  banco quando o link é colado num chat ou revisado pela Meta.
- Se o D1 falhar ou o rate limit estourar (120 req/min por IP), o lead **ainda vai para o WhatsApp**, só que sem ref.

### `POST /api/enrich`
Corpo `{ ref, ga_client_id, fbp, fbc }` (JSON, aceito como `text/plain` para o sendBeacon não disparar preflight).
Valida o formato de cada campo, aceita só a mesma origem (`Origin`/`Sec-Fetch-Site`), tem limite de 30 req/min por IP
e de 2 KB por corpo. É *write-once*: só preenche campos vazios e só até 1 h depois do clique. Sempre responde 204, então
não revela se o ref existe. Não envia cabeçalhos CORS.

### `GET /api/ref/:ref`
Exige `Authorization: Bearer <API_KEY>`, com comparação em tempo constante. Respostas: 401 sem chave ou com chave
errada, 400 para formato inválido, 404 para ref inexistente ou expirado (mais antigo que `RETENTION_DAYS`, mesmo antes
de o cron apagar) e 200 com:

```json
{
  "ref": "qyadv",
  "origem": "instagram",
  "utm": { "source": "instagram", "medium": "paid_social", "campaign": "teste", "content": "video01", "term": "invest",
           "id": "m7_e70", "name": "2352" },
  "click_ids": { "gclid": null, "fbclid": "IwAR0abc_DEF-123", "wbraid": null, "gbraid": null },
  "params": { "utm_source": "instagram", "utm_id": "m7_e70", "fbclid": "IwAR0abc_DEF-123", "qualquer_outro": "valor" },
  "cookies": { "ga_client_id": "1234567890.1712345678", "fbp": "fb.1.1712345678901.987654321", "fbc": "fb.1.1765...IwAR0abc_DEF-123" },
  "referrer": "https://l.instagram.com/",
  "user_agent": "Mozilla/5.0 (iPhone; ...) Instagram 350.0.0",
  "country": "BR",
  "created_at": "2026-12-11T14:02:11.000Z",
  "enriched_at": "2026-12-11T14:02:11.000Z"
}
```
Não tem CORS: é uma API servidor-a-servidor.

### Cron
Todo dia às 06:00 UTC (03:00 em Brasília) roda `DELETE FROM clicks WHERE created_at < agora - RETENTION_DAYS`.

### `GET /healthz`
Retorna `ok`.

## Variáveis de ambiente

| Nome | Tipo | Exemplo |
|---|---|---|
| `WA_NUMBER` | var | `5511987654321` (só dígitos, com DDI) |
| `GA4_ID` | var, opcional | `G-ABC123XYZ` |
| `META_PIXEL_ID` | var, opcional | `123456789012345` |
| `RETENTION_DAYS` | var | `90` |
| `REDIRECT_DELAY_MS` | var, opcional | `300` (vai de 0 a 3000) |
| `API_KEY` | **secret** | gerada com `python -c "import secrets;print(secrets.token_urlsafe(32))"` |

## Deploy passo a passo

Os passos 1 a 4 já foram executados nesta conta. Repita-os só se for montar em outra conta.

```bash
cd "C:\Users\Pedro Fonseca\Documents\Projetos\go-wa-atribuicao"
npm install
npx wrangler login                                   # 0. autenticar

# 1. Criar o D1 (ENAM é a região mais próxima do Brasil)
npx wrangler d1 create go-wa --location=enam
#    copie o database_id para wrangler.toml → [[d1_databases]]

# 2. Rodar a migration (banco novo: só o schema.sql, que já vem completo)
npx wrangler d1 execute go-wa --remote --file=schema.sql
#    Banco criado antes de 14/12/2026: aplicar também migrations/0002_todos_parametros.sql

# 3. Definir o secret
npx wrangler secret put API_KEY

# 4. Publicar
npx wrangler deploy
```

**5. Configurar número, mensagem e tags.** Edite `[vars]` no `wrangler.toml` (`WA_NUMBER`,
`GA4_ID`, `META_PIXEL_ID`); mensagens em `src/mensagens.ts` e rode `npx wrangler deploy` de novo.

**6. Apontar `go.[meudominio.com]`.**
1. O domínio precisa estar na Cloudflare. Hoje a conta não tem nenhuma zona. Vá em *Dashboard → Add a domain*,
   escolha o plano Free e troque os nameservers no registro.br (ou no registrador onde o domínio está) pelos dois
   que a Cloudflare indicar. A propagação costuma levar de minutos a algumas horas.
2. Confira se o domínio raiz continua funcionando: a Cloudflare importa os registros DNS existentes, mas revise-os
   antes de trocar os nameservers, principalmente MX e e-mail.
3. No `wrangler.toml`, descomente e ajuste:
   ```toml
   routes = [{ pattern = "go.meudominio.com", custom_domain = true }]
   ```
4. Rode `npx wrangler deploy`. Com `custom_domain = true` a Cloudflare cria o DNS e o certificado do subdomínio
   sozinha, sem precisar de registro manual.
5. Opcional: desligue o `*.workers.dev` com `workers_dev = false` e faça um novo deploy.

> Com o subdomínio no mesmo domínio do site, os cookies `_ga`/`_fbp` gravados em `.meudominio.com` passam a ser
> lidos pela página intermediária. No `workers.dev` eles nunca existem.

## Testes

```bash
# local
npm run db:init:local
npx wrangler dev                     # em outro terminal
BASE=http://localhost:8787 API_KEY=dev-local-key bash tests/smoke.sh

# produção (no Windows, rode no Git Bash)
source .secrets.local
BASE=https://go-wa.m7fin.workers.dev API_KEY="$API_KEY" bash tests/smoke.sh
```
O script simula um clique do navegador do Instagram e confere: redirect, tamanho da página menor que 5 KB, gravação das
UTMs, 401 sem chave ou com chave errada, 404 para ref inexistente, enrich (mesma origem, outra origem, write-once),
origem `direct`, catálogo de mensagens (texto livre ignorado) e o não registro de robôs. Os registros de teste ficam no banco: para limpar,
rode `npx wrangler d1 execute go-wa --remote --command "DELETE FROM clicks WHERE utm_campaign='teste'"`.

Para disparar o cron localmente, use `curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=0+6+*+*+*"`.

Para consultar o banco:
```bash
npx wrangler d1 execute go-wa --remote --command "SELECT origin, utm_campaign, count(*) n FROM clicks GROUP BY 1,2 ORDER BY n DESC"
```

## Função do agente de atendimento

`agent/ref_lookup.py` usa só a stdlib. `agent/refLookup.mjs` roda em Node 18+. As duas recebem a primeira mensagem,
aplicam `ref:([a-z2-9]{5})` (sem diferenciar maiúsculas, porque alguns teclados capitalizam), chamam a API com timeout
de 3 s e **nunca lançam exceção**. Sem ref, com ref inexistente, com 401, timeout ou API fora do ar, o retorno é
`origem: "desconhecida"`.

```python
from ref_lookup import origem_do_lead   # env: GO_WA_BASE_URL, GO_WA_API_KEY
origem_do_lead("Olá! Gostaria de mais informações. (ref:k7m2q)")
# {'origem': 'instagram', 'midia': 'paid_social', 'campanha': 'bf_2026', 'conteudo': 'reels_depoimento_01',
#  'termo': 'investimentos', 'click_ids': {'fbclid': '...', 'fbc': 'fb.1....', 'fbp': 'fb.1....'}, 'ref': 'k7m2q'}
```

Os campos `fbc`, `fbp` e `ga_client_id` entram em `click_ids` porque servem para mandar a conversão de volta (Meta
Conversions API / GA4 Measurement Protocol) quando o lead virar oportunidade.

## URL de exemplo para campanhas

```
https://go.meudominio.com/wa?utm_source=instagram&utm_medium=paid_social&utm_campaign=bf_2026_consorcio&utm_content=reels_depoimento_01&utm_term=publico_lookalike_1pct
```
- **Meta Ads:** use a URL sem `fbclid`, porque a Meta acrescenta sozinha. Dá para usar os parâmetros dinâmicos em
  *Parâmetros de URL*: `utm_source=instagram&utm_medium=paid_social&utm_campaign={{campaign.name}}&utm_content={{ad.name}}&utm_term={{adset.name}}`.
- **Google Ads:** o auto-tagging acrescenta `gclid`/`gbraid`/`wbraid`. Para mensagem específica, use o código do catálogo:
  `&m=investimentos` (códigos em `src/mensagens.ts`).
- Bio do Instagram ou QR code: `https://go.meudominio.com/wa?utm_source=instagram&utm_medium=bio`.

## LGPD: texto para a política de privacidade

> Ao clicar em links que levam ao nosso WhatsApp, registramos, por até 90 dias, a origem do clique (os parâmetros
> presentes no link, como os de campanha utm_source e utm_campaign, identificadores de clique de anúncios como gclid e fbclid, e
> identificadores de cookies de análise _ga, _fbp e _fbc), a página de onde você veio, o tipo de navegador/dispositivo
> e o país aproximado. Não armazenamos seu endereço IP. Usamos esses dados apenas para saber qual campanha originou o
> contato e medir o resultado dos nossos anúncios, com base no legítimo interesse, e os apagamos automaticamente após
> esse prazo.

Como o serviço grava **todos** os parâmetros do link, nunca coloque dado pessoal na URL (e-mail, telefone, CPF,
nome). Para identificar o contato, use um ID opaco, como o ID do contato no ActiveCampaign.

O IP é usado só de forma transitória, em memória, como chave do rate limit, e não é gravado. Se o GA4 ou o Pixel
estiverem ativos, o Google e a Meta também recebem dados conforme as políticas deles: mencione isso na seção de cookies.

## Checklist de teste manual (iOS, Android, Instagram)

Depois de configurar o número real, abra `https://go.meudominio.com/wa?utm_source=instagram&utm_campaign=teste` em:

- [ ] iOS / Safari
- [ ] iOS / Chrome
- [ ] iOS / navegador interno do Instagram (mande o link por DM para você mesmo, ou use o link na bio)
- [ ] Android / Chrome
- [ ] Android / navegador interno do Instagram e do Facebook
- [ ] Desktop: deve abrir o WhatsApp Web ou a página do wa.me

Em cada um, confira: o WhatsApp abre com a mensagem terminando em `(ref:xxxxx)`; o botão "Abrir WhatsApp" funciona
quando o redirect automático é bloqueado; e `GET /api/ref/xxxxx` retorna `utm_source=instagram`.

## Limitações conhecidas

- **O lead pode apagar o `(ref:…)`** antes de enviar. Nesse caso o agente retorna `desconhecida`. Isso é inerente ao
  wa.me.
- **Latência:** o D1 grava na região primária (ENAM, leste dos EUA). Do Brasil o `/wa` leva ~0,3–0,4 s até o primeiro
  byte, medido em produção, já contando a conexão TLS. Não há chamada externa no caminho. Essa escrita síncrona é o
  que garante a unicidade do ref.
- **Cookies em 300 ms:** num primeiro acesso, `gtag.js`/`fbevents.js` podem não carregar a tempo, e aí o evento do
  GA4/Pixel ou o `_fbp` se perdem. O registro no D1 (com UTMs, click IDs e `fbc` derivado) não depende disso e é a
  fonte da verdade. Se os eventos de navegador forem prioridade, suba `REDIRECT_DELAY_MS` para 600–800.
- **Navegadores internos (Instagram/Facebook) no Android** às vezes mostram a página intermediária do wa.me ("Continuar
  para o chat") em vez de abrir o app direto. É comportamento do wa.me, não do serviço.
