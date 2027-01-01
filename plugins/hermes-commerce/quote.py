"""Shared stock, total and line calculations for manual proposals."""


from contextvars import ContextVar
from functools import wraps

_language = ContextVar("commerce_language", default="en")


def _in_language(code, handler):
    """Keep concurrent sessions and nested commands independent."""
    @wraps(handler)
    def run(*args, **kwargs):
        token = _language.set(code)
        try:
            return handler(*args, **kwargs)
        finally:
            _language.reset(token)
    return run


def _translator(**catalogs):
    def translate(english, *values):
        phrase = catalogs.get(_language.get(), {}).get(english, english)
        return phrase.format(*values) if values else phrase
    return translate


class Stop(Exception):
    """Local messages safe to return to chat."""


def _safe(value):
    return " ".join("".join(c for c in str(value) if c.isprintable()).split())[:100]


def _money(n):
    if n is None:
        return _t("Pending")
    return f"{'-' if n < 0 else ''}${abs(n)//100}.{abs(n)%100:02d}"


def _qty(n, piece):
    return _t("{0} pcs", n) if piece else f"{n//1000}.{n%1000:03d} kg"


def _lots(checkout, product):
    if len(product["sources"]) != 1:
        return []
    field = "pieces" if product["saleUnit"] == "piece" else "grams"
    return [l for l in checkout["stock"] if l["source"] == product["sources"][0]
            and l.get(field) is not None and l["condition"] != "unknown"]


def _quote(checkout, rows):
    used, lines, descriptions, total = {}, [], [], 0
    for p, quantity, index, price in rows:
        piece = p["saleUnit"] == "piece"
        field = "pieces" if piece else "grams"
        lots = _lots(checkout, p)
        if not lots or not p["active"] or not price or type(quantity) is not int or quantity <= 0:
            raise Stop(_t("Check the price, quantity and stock source before selling."))
        key = (field, lots[0]["source"])
        before = sum(l[field] for l in lots) - used.get(key, 0)
        if quantity > before:
            raise Stop(_t("Insufficient stock. Check the available quantity."))
        used[key] = used.get(key, 0) + quantity
        amount = price * quantity if piece else (price * quantity + 500) // 1000
        total += amount
        if not amount or total > 1_000_000_000 or len(lines) >= 100:
            raise Stop(_t("Check the amounts and line count."))
        lines.append({"product":p["id"], "productVersion":p["version"], "bindingVersion":p["binding_version"],
                      "index":index, field:quantity, "price":price, "before":before,
                      "snapshot":[[l["lot"], l["location_id"], l["version"]] for l in lots]})
        change = _t(" (current price {0})", _money(p['price'])) if price != p["price"] else ""
        descriptions.append(f"{len(lines)} · {_safe(p['name'])} · {_qty(quantity,piece)} × {_money(price)}{change}" +
                            _t(" = {0} · {1} remaining {2}", _money(amount), _safe(lots[0]['name']), _qty(before - quantity, piece)))
    if not lines:
        raise Stop(_t("Add at least one line item."))
    return lines, total, descriptions


_t = _translator(es={
    " (current price {0})": " (vigente {0})",
    " = {0} · {1} remaining {2}": " = {0} · {1} queda {2}",
    "Add at least one line item.": "Añade al menos una partida.",
    "Check the amounts and line count.": "Revisa los importes y el número de partidas.",
    "Check the price, quantity and stock source before selling.": "Revisa precio, cantidad y origen antes de vender.",
    "Insufficient stock. Check the available quantity.": "Existencias insuficientes. Vuelve a comprobar el saldo.",
    "Pending": "Pendientes",
    "{0} pcs": "{0} pzas"
})
