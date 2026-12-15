-- Para bancos criados com a versão inicial do schema.sql (já aplicado em produção em 2026-12-14).
ALTER TABLE clicks ADD COLUMN utm_id TEXT;
ALTER TABLE clicks ADD COLUMN utm_name TEXT;
ALTER TABLE clicks ADD COLUMN params TEXT;
