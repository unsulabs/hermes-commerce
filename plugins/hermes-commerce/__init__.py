"""Hermes Commerce for the public Hermes SDK."""
import http.client
import json
import re

from hermes_sdk import CommandContext, Plugin, ToolCall
from .practice import _practice
from .quote import _in_language, _translator, Stop, _safe, _qty

plugin = Plugin()
_t = _translator(es={
    "Use a private local owner session.": "Usa una sesión local privada del propietario.",
    "Usage: /commercestock rice": "Uso: /existencias arroz",
    "No store configured. See https://github.com/unsulabs/hermes-commerce for full setup.": "Falta conectar el negocio. Consulta https://github.com/unsulabs/hermes-commerce para la instalación completa.",
    "Verify stock": "Verifica las existencias",
    "No active product matched.": "No se encontró un producto activo.",
    "Recorded balances only. Do not add products sharing stock.\n": "Solo saldos registrados. No sumes productos que comparten existencias.\n",
    "Could not read stock. Check the local Commerce service and pairing.": "No se pudieron leer las existencias. Revisa el servicio local y la vinculación.",
    " Use /practicepos on a surface with choice prompts.": " Usa /ensayocaja en un cliente con botones de selección."
})


@plugin.command("practicepos", description="Practice a simulated checkout with sample goods in MXN.")
def practice(ctx: CommandContext, raw_args: str) -> str:
    try:
        return _practice(ctx)
    except Stop as exc:
        return str(exc) + _t(" Use /practicepos on a surface with choice prompts.")


def _valid(*values):
    return all(type(v) is int and 0 <= v <= 1_000_000_000 for v in values)


@plugin.tool()
def commerce_line(call: ToolCall, unit: str, quantity: int, price_cents: int, tender_cents: int) -> str:
    """Draft a single cash line. Use grams with cents per kg or pieces with cents per piece. Tender is cash received in cents. No writes."""
    if unit not in ("grams", "pieces") or not _valid(quantity, price_cents, tender_cents) or not quantity or not price_cents:
        return "Check unit, positive quantity, positive price and nonnegative cash."
    amount = price_cents * quantity
    if unit == "grams":
        amount = (amount + 500) // 1000
    if not 0 < amount <= 1_000_000_000:
        return "Check amount and units."
    return json.dumps(dict(total_cents=amount, change_cents=max(0, tender_cents-amount),
                           short_cents=max(0, amount-tender_cents)))


@plugin.tool()
def commerce_drawer(call: ToolCall, opening: int, cash_in: int, cash_out: int, counted: int) -> str:
    """Reconcile cash in cents. Exclude electronic payments. Include refunds in cash_out. Negative variance means a shortage."""
    if not _valid(opening, cash_in, cash_out, counted):
        return "Use nonnegative integer cents."
    expected = opening + cash_in - cash_out
    return json.dumps(dict(expected_cents=expected, variance_cents=counted-expected))


def _checkout(secret):
    data = json.loads(secret)
    port = re.fullmatch(r"http://127\.0\.0\.1:([0-9]{4,5})", data["url"])
    if not port or not 1024 <= int(port[1]) <= 65535 or not re.fullmatch("[a-f0-9]{64}", data["token"]):
        raise ValueError()
    conn = http.client.HTTPConnection("127.0.0.1", int(port[1]), timeout=5)
    try:
        conn.request("GET", "/v1/hc/state", headers={"Authorization": "Bearer " + data["token"]})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError()
        return json.loads(response.read(22 * 1024 * 1024))["checkout"]
    finally:
        conn.close()


@plugin.command("commercestock", description="Look up stock by product name in a paired local store.")
def stock(ctx: CommandContext, raw_args: str) -> str:
    if ctx.platform not in ("cli", "desktop", "tui"):
        return _t("Use a private local owner session.")
    query = raw_args.strip().casefold()
    if not 1 <= len(query) <= 100:
        return _t("Usage: /commercestock rice")
    secret = ctx.services.secrets.get("HERMES_COMMERCE_CONNECTION")
    if not secret:
        return _t("No store configured. See https://github.com/unsulabs/hermes-commerce for full setup.")
    try:
        checkout = _checkout(secret)
        results = []
        for p in checkout["products"]:
            if not p["active"] or query not in p["name"].casefold():
                continue
            if len(results) >= 10:
                results.append("More matches available. Narrow your search.")
                break
            piece = p["saleUnit"] == "piece"
            amounts = [row["pieces" if piece else "grams"] for row in checkout["stock"]
                       if row["source"] in p["sources"]]
            known = amounts and len(p["sources"]) == 1 and _valid(*amounts)
            results.append(_safe(p["name"]) + " · " + (_qty(sum(amounts), piece) if known else _t("Verify stock")))
        if not results:
            return _t("No active product matched.")
        return _t("Recorded balances only. Do not add products sharing stock.\n") + "\n".join(results)
    except (ValueError, KeyError, TypeError, AttributeError, OSError, http.client.HTTPException):
        return _t("Could not read stock. Check the local Commerce service and pairing.")


@plugin.command("ensayocaja", description="Ensayar una venta con productos de ejemplo en MXN.")
def practice_es(ctx: CommandContext, raw_args: str) -> str:
    return _in_language("es", practice)(ctx, raw_args)


@plugin.command("existencias", description="Consultar las existencias del negocio local por nombre.")
def stock_es(ctx: CommandContext, raw_args: str) -> str:
    return _in_language("es", stock)(ctx, raw_args)
