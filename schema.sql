-- go-wa: um registro por clique em /wa. Nenhum IP é gravado.
CREATE TABLE IF NOT EXISTS clicks (
  ref           TEXT PRIMARY KEY,          -- 5 chars [a-hjkmnp-z2-9]
  origin        TEXT NOT NULL,             -- utm_source, "google"/"meta" (só click id) ou "direct"
  utm_source    TEXT,
  utm_medium    TEXT,
  utm_campaign  TEXT,
  utm_content   TEXT,
  utm_term      TEXT,
  utm_id        TEXT,
  utm_name      TEXT,
  gclid         TEXT,
  fbclid        TEXT,
  wbraid        TEXT,
  gbraid        TEXT,
  params        TEXT,                      -- JSON com TODOS os parâmetros da URL, como vieram
  ga_client_id  TEXT,                      -- de _ga, via /api/enrich
  fbp           TEXT,                      -- _fbp, via /api/enrich
  fbc           TEXT,                      -- derivado do fbclid ou _fbc via /api/enrich
  referrer      TEXT,
  user_agent    TEXT,
  country       TEXT,                      -- cf-ipcountry
  created_at    INTEGER NOT NULL,          -- unix epoch (s)
  enriched_at   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_clicks_created_at ON clicks (created_at);
