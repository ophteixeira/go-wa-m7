"""
Função para o agente de atendimento: descobre a origem do lead a partir da
primeira mensagem do WhatsApp.

Sem dependências externas (só stdlib). Nunca lança exceção: em qualquer falha
devolve origem "desconhecida".

Variáveis de ambiente:
    GO_WA_BASE_URL  ex.: https://go.meudominio.com
    GO_WA_API_KEY   mesma API_KEY definida como secret no Worker
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request

REF_RE = re.compile(r"ref:([a-z2-9]{5})", re.IGNORECASE)


def _desconhecida(ref: str | None = None) -> dict:
    return {
        "origem": "desconhecida",
        "midia": None,
        "campanha": None,
        "conteudo": None,
        "termo": None,
        "utm_id": None,
        "utm_name": None,
        "click_ids": {},
        "parametros": {},
        "ref": ref,
    }


def extrair_ref(mensagem: str | None) -> str | None:
    if not mensagem:
        return None
    m = REF_RE.search(mensagem)
    return m.group(1).lower() if m else None


def origem_do_lead(
    primeira_mensagem: str | None,
    base_url: str | None = None,
    api_key: str | None = None,
    timeout: float = 3.0,
) -> dict:
    """Retorna {origem, midia, campanha, conteudo, termo, utm_id, utm_name, click_ids, parametros, ref}."""
    ref = extrair_ref(primeira_mensagem)
    if not ref:
        return _desconhecida()

    base_url = (base_url or os.environ.get("GO_WA_BASE_URL", "")).rstrip("/")
    api_key = api_key or os.environ.get("GO_WA_API_KEY", "")
    if not base_url or not api_key:
        return _desconhecida(ref)

    req = urllib.request.Request(
        f"{base_url}/api/ref/{ref}",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Accept": "application/json",
            # A Cloudflare bloqueia o User-Agent padrão "Python-urllib" (erro 1010).
            "User-Agent": "go-wa-agent/1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.load(resp)
    except (urllib.error.URLError, TimeoutError, ValueError, OSError):
        # 404 (inexistente/expirado), 401, timeout, JSON inválido...
        return _desconhecida(ref)

    utm = data.get("utm") or {}
    click_ids = {k: v for k, v in (data.get("click_ids") or {}).items() if v}
    cookies = data.get("cookies") or {}
    for k in ("fbp", "fbc", "ga_client_id"):  # úteis para Conversions API / Measurement Protocol
        if cookies.get(k):
            click_ids[k] = cookies[k]

    return {
        "origem": data.get("origem") or "desconhecida",
        "midia": utm.get("medium"),
        "campanha": utm.get("campaign"),
        "conteudo": utm.get("content"),
        "termo": utm.get("term"),
        "utm_id": utm.get("id"),
        "utm_name": utm.get("name"),
        "click_ids": click_ids,
        "parametros": data.get("params") or {},  # TODOS os parâmetros da URL, como vieram
        "ref": ref,
    }


if __name__ == "__main__":
    import sys

    msg = " ".join(sys.argv[1:]) or "Olá! Gostaria de mais informações. (ref:abcde)"
    print(json.dumps(origem_do_lead(msg), ensure_ascii=False, indent=2))
