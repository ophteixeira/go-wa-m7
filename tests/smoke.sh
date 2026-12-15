#!/usr/bin/env bash
# Teste de fumaça do go-wa.
# Uso:
#   BASE=http://localhost:8787 API_KEY=dev-local-key bash tests/smoke.sh
#   BASE=https://go.meudominio.com API_KEY=<sua chave> bash tests/smoke.sh
set -uo pipefail

BASE="${BASE:-http://localhost:8787}"
API_KEY="${API_KEY:?defina API_KEY}"
UA="Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0"
ORIGIN="$(printf '%s' "$BASE" | sed -E 's#^(https?://[^/]+).*#\1#')"
TMP="$(mktemp -d)"
PASS=0; FAIL=0

ok()   { echo "  ✔ $1"; PASS=$((PASS+1)); }
fail() { echo "  ✘ $1"; FAIL=$((FAIL+1)); }
check(){ if eval "$2"; then ok "$1"; else fail "$1"; fi; }

echo "== 1. Clique com UTMs (simulando navegador do Instagram)"
code=$(curl -s -o "$TMP/page.html" -w '%{http_code}' -A "$UA" -H "Referer: https://l.instagram.com/" \
  "$BASE/wa?utm_source=instagram&utm_medium=paid_social&utm_campaign=teste&utm_content=video01&utm_term=invest&fbclid=IwAR0abc_DEF-123")
check "GET /wa responde 200" '[ "$code" = 200 ]'
REF=$(grep -oE 'ref%3A[a-hjkmnp-z2-9]{5}' "$TMP/page.html" | head -1 | sed 's/ref%3A//')
check "página contém ref no link do wa.me (ref=$REF)" '[ -n "$REF" ]'
check "link aponta para https://wa.me/<numero>?text=" 'grep -qE "href=\"https://wa\.me/[0-9]+\?text=" "$TMP/page.html"'
check "tem <noscript> com meta refresh" 'grep -q "<noscript><meta http-equiv=\"refresh\"" "$TMP/page.html"'
check "tem link visível \"Abrir WhatsApp\"" 'grep -q ">Abrir WhatsApp</a>" "$TMP/page.html"'
size=$(wc -c < "$TMP/page.html" | tr -d ' ')
check "página < 5 KB ($size bytes)" '[ "$size" -lt 5120 ]'

echo "== 2. Consulta /api/ref/$REF"
code=$(curl -s -o "$TMP/ref.json" -w '%{http_code}' -H "Authorization: Bearer $API_KEY" "$BASE/api/ref/$REF")
check "com API key → 200" '[ "$code" = 200 ]'
check "utm_source gravado (instagram)" 'grep -q "\"source\":\"instagram\"" "$TMP/ref.json"'
check "utm_campaign gravado (teste)" 'grep -q "\"campaign\":\"teste\"" "$TMP/ref.json"'
check "fbclid gravado e fbc derivado" 'grep -q "\"fbclid\":\"IwAR0abc_DEF-123\"" "$TMP/ref.json" && grep -q "\"fbc\":\"fb.1." "$TMP/ref.json"'
check "referrer gravado" 'grep -q "l.instagram.com" "$TMP/ref.json"'
check "nenhum campo de IP" '! grep -qi "\"ip\"" "$TMP/ref.json"'
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/ref/$REF")
check "sem API key → 401" '[ "$code" = 401 ]'
code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer errada" "$BASE/api/ref/$REF")
check "API key errada → 401" '[ "$code" = 401 ]'
code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $API_KEY" "$BASE/api/ref/zzzzz")
check "ref inexistente → 404" '[ "$code" = 404 ]'
code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $API_KEY" "$BASE/api/ref/abc01")
check "ref com formato inválido → 400" '[ "$code" = 400 ]'
acao=$(curl -s -D - -o /dev/null -H "Origin: https://evil.example" -H "Authorization: Bearer $API_KEY" "$BASE/api/ref/$REF" | grep -ci "access-control-allow-origin")
check "/api/ref sem cabeçalho CORS" '[ "$acao" = 0 ]'

echo "== 3. /api/enrich"
BODY="{\"ref\":\"$REF\",\"ga_client_id\":\"1234567890.1712345678\",\"fbp\":\"fb.1.1712345678901.987654321\",\"fbc\":null}"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Origin: $ORIGIN" -H "Content-Type: text/plain" --data "$BODY" "$BASE/api/enrich")
check "enrich da própria origem → 204" '[ "$code" = 204 ]'
curl -s -H "Authorization: Bearer $API_KEY" "$BASE/api/ref/$REF" > "$TMP/ref2.json"
check "ga_client_id e fbp gravados" 'grep -q "\"ga_client_id\":\"1234567890.1712345678\"" "$TMP/ref2.json" && grep -q "\"fbp\":\"fb.1.1712345678901.987654321\"" "$TMP/ref2.json"'
check "fbc derivado preservado (write-once)" 'grep -q "\"fbc\":\"fb.1.[0-9]*.IwAR0abc_DEF-123\"" "$TMP/ref2.json"'
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Origin: https://evil.example" --data "$BODY" "$BASE/api/enrich")
check "enrich de outra origem → 403" '[ "$code" = 403 ]'
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Origin: $ORIGIN" --data '{"ref":"<script>"}' "$BASE/api/enrich")
check "enrich com ref inválido → 400" '[ "$code" = 400 ]'
code=$(curl -s -o /dev/null -w '%{http_code}' -X OPTIONS -H "Origin: https://evil.example" "$BASE/api/enrich")
check "preflight CORS no enrich recusado" '[ "$code" = 405 ]'

echo "== 4. Clique sem UTM → origem direct"
curl -s -A "$UA" "$BASE/wa" -o "$TMP/direct.html"
REF2=$(grep -oE 'ref%3A[a-hjkmnp-z2-9]{5}' "$TMP/direct.html" | head -1 | sed 's/ref%3A//')
check "gerou ref ($REF2)" '[ -n "$REF2" ]'
check "origem = direct" 'curl -s -H "Authorization: Bearer $API_KEY" "$BASE/api/ref/$REF2" | grep -q "\"origem\":\"direct\""'

echo "== 5. Mensagem só do catálogo fixo (?m=codigo); texto livre da URL é ignorado"
B5="$BASE/wa?utm_source=teste"
curl -s -A "$UA" "$B5&m=investimentos" -o "$TMP/m1.html"
check "?m=investimentos usa o texto do catálogo" 'grep -q "sobre%20investimentos" "$TMP/m1.html"'
curl -s -A "$UA" "$B5&msg=Texto%20livre%20do%20golpista%20(ref%3Aaaaaa)&text=outro" -o "$TMP/m2.html"
check "?msg= / ?text= ignorados (cai na padrão)" '! grep -q "golpista" "$TMP/m2.html" && ! grep -q "ref%3Aaaaaa" "$TMP/m2.html" && grep -q "Quero%20conversar%20com%20um%20especialista%20da%20M7." "$TMP/m2.html"'
curl -s -A "$UA" "$B5&m=nao-existe" -o "$TMP/m3.html"
check "código desconhecido cai na padrão" 'grep -q "Quero%20conversar%20com%20um%20especialista%20da%20M7." "$TMP/m3.html"'
curl -s -A "$UA" "$B5&m=%3Cscript%3Ealert(1)%3C%2Fscript%3E" -o "$TMP/m4.html"
check "código malicioso não aparece no HTML" '! grep -q "<script>alert" "$TMP/m4.html"'

echo "== 6. Robô de prévia não grava"
curl -s -A "facebookexternalhit/1.1" "$BASE/wa?utm_source=bot" -o "$TMP/bot.html"
check "sem ref para crawler" '! grep -q "ref%3A" "$TMP/bot.html"'

echo "== 7. Recebe TUDO: padrão M7 (utm_id/utm_name, caixa original) + parâmetros extras"
Q='utm_id=m7_e70&utm_source=2222&utm_medium=EMAIL_MKT&utm_campaign=20261222-regua-continua-s52-inv&utm_name=2352&utm_term=base-regua-continua&utm_content=email-cta-v1&ac_contato=98765&qualquer_coisa=Valor%20Com%20Espa%C3%A7o&tag=a&tag=b'
curl -s -A "$UA" "$BASE/wa?$Q" -o "$TMP/all.html"
REF3=$(grep -oE 'ref%3A[a-hjkmnp-z2-9]{5}' "$TMP/all.html" | head -1 | sed 's/ref%3A//')
curl -s -H "Authorization: Bearer $API_KEY" "$BASE/api/ref/$REF3" > "$TMP/all.json"
check "utm_id e utm_name gravados" 'grep -q "\"id\":\"m7_e70\"" "$TMP/all.json" && grep -q "\"name\":\"2352\"" "$TMP/all.json"'
check "utm_medium com caixa original (EMAIL_MKT)" 'grep -q "\"medium\":\"EMAIL_MKT\"" "$TMP/all.json"'
check "parâmetro desconhecido guardado em params" 'grep -q "\"ac_contato\":\"98765\"" "$TMP/all.json"'
check "acento preservado em params" 'python -c "import json,sys;d=json.load(open(sys.argv[1],encoding=\"utf-8\"));sys.exit(0 if d[\"params\"][\"qualquer_coisa\"]==\"Valor Com Espaço\" else 1)" "$TMP/all.json"'
check "parâmetro repetido vira lista" 'grep -q "\"tag\":\[\"a\",\"b\"\]" "$TMP/all.json"'

echo
echo "Resultado: $PASS ok, $FAIL falha(s)"
rm -rf "$TMP"
[ "$FAIL" = 0 ]
