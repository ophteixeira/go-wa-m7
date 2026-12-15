# Anexo técnico: go-wa (rastreamento de cliques para WhatsApp)

## O que é
Um link intermediário usado nas campanhas (`go.m7financas.com.br/wa?utm_...`). Ele registra a origem do clique, gera
um código curto (ref) e redireciona para o WhatsApp da M7 com esse código dentro da mensagem. O agente de atendimento
lê o código e consulta a origem do lead.

## Arquitetura
- Cloudflare Workers (TypeScript, sem dependências de runtime) + Cloudflare D1 (SQLite), região ENAM.
- Rotas: `GET /wa` (redirect), `POST /api/enrich` (cookies de analytics, só da mesma origem), `GET /api/ref/:ref`
  (consulta do agente, Bearer token), `GET /healthz`.
- Cron diário que apaga registros com mais de 90 dias.
- Nenhuma chamada externa no caminho do redirect. O código tem ~450 linhas e todos os endpoints têm teste automatizado.

## Segurança
- Não grava IP. O IP é usado só em memória, como chave de rate limit.
- Todas as entradas são validadas e sanitizadas, o HTML é escapado e a CSP usa nonce.
- `X-Robots-Tag: noindex` e nenhum redirect aberto: o destino é fixo, sempre `wa.me/<número da M7>`.
- A API de consulta é protegida por uma chave (secret do Worker) comparada em tempo constante. Não tem CORS.
- Rate limit nativo: 120 req/min por IP no `/wa` e 30 req/min por IP no `/api/enrich`.
- Logs automáticos por requisição da Cloudflare desligados (`invocation_logs = false`). Ficam só os logs do código, sem dado pessoal.
- Sem redirect aberto: o destino é sempre `https://wa.me/` + `WA_NUMBER` (variável versionada no repositório). Nenhum parâmetro da URL altera o destino. O texto pré-preenchido também vem de um catálogo fixo versionado (`src/mensagens.ts`), escolhido por código (`?m=`); nenhum texto livre da URL é usado.

## Dados (LGPD)
O serviço guarda todos os parâmetros do link (UTMs etc.), click IDs de anúncios (gclid/fbclid/wbraid/gbraid), cookies de analytics (_ga/_fbp/_fbc),
referrer, user-agent e país. A retenção é de 90 dias, com exclusão automática. A finalidade é atribuir a origem do
contato. A base legal é o legítimo interesse.

## O que muda no DNS de m7financas.com.br
Só **um** registro novo, `go`, criado automaticamente pela Cloudflare ao vincular o domínio personalizado ao Worker,
com certificado automático. Nenhum registro existente (site, MX/Outlook, SPF/DKIM/DMARC) é alterado.

## Acesso necessário (opção A, deploy feito pelo Pedro)
Membro na conta Cloudflare da M7, ou um API token, com escopo mínimo:
- Conta: Workers Scripts (Edit), D1 (Edit), Account Settings (Read)
- Zona `m7financas.com.br`: Workers Routes (Edit) e DNS (Edit), necessário para o domínio personalizado

O modelo de token "Edit Cloudflare Workers" + D1 Edit, restrito à zona m7financas.com.br, cobre esse escopo.

## Opção B (deploy feito pela TI)
Siga o `README.md` do repositório: `wrangler d1 create`, executar `schema.sql`, `wrangler secret put API_KEY`,
`wrangler deploy` com `routes = [{ pattern = "go.m7financas.com.br", custom_domain = true }]`. Leva ~15 minutos.

## Custo
O plano gratuito do Workers cobre 100 mil requisições por dia, e o D1 gratuito cobre 100 mil escritas por dia, o que é
folgado para o volume de campanhas. Se passar disso, o Workers Paid custa US$ 5/mês.
