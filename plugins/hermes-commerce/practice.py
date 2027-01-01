"""Practice checkout adapted from the Desktop register."""
from hermes_sdk import Choice
from .quote import _translator, Stop, _safe, _money, _qty, _lots, _quote


def _choose(ctx, title, options):
    if not 1 <= len(options) <= 4:
        raise ValueError("options")
    value = ctx.ask_choice(title, [Choice(value=k, label=v) for k, v in options])
    if value is None or value not in dict(options) or value == "cancel":
        raise Stop(_t("Selection canceled or expired. Nothing was confirmed."))
    return value


def _pick(ctx, title, rows, label):
    if not rows:
        raise Stop(_t("No records available."))
    offset = 0
    while True:
        options = [(str(i), f"{i+1} · {label(rows[i])}") for i in range(offset, min(offset+3, len(rows)))]
        if len(rows) > 3:
            options.append(("page", _t("Next") if offset+3 < len(rows) else _t("Back to the first page")))
        value = _choose(ctx, title, options)
        if value != "page":
            return rows[int(value)]
        offset = offset+3 if offset+3 < len(rows) else 0


def _amount(ctx, title, unit):
    """Collect whole subunits without treating free text as an amount."""
    if callable(getattr(ctx, "amount", None)):
        return ctx.amount(title, unit)
    digits = ""
    while True:
        label = _money(int(digits)) if digits and unit == "centavos" else digits or "—"
        unit_label = {"piezas":_t("pieces"), "gramos":_t("grams"), "centavos":_t("MXN cents"), "folio":_t("reference")}[unit]
        question = f"{title} · {unit_label} · {label}"
        key = _choose(ctx, question, [("edit",_t("Done or edit")),("0123","0–3"),("456","4–6"),("789","7–9")])
        if key == "edit":
            action = _choose(ctx, question, [("cancel",_t("Cancel")),("back",_t("Delete digit")),("end",_t("Use amount"))])
            if action == "end" and digits:
                return int(digits)
            digits = digits[:-1]
        else:
            digit = _choose(ctx, question, [(d,d) for d in key])
            if len(digits) < 10 and int(digits + digit) <= 1_000_000_000:
                digits += digit


def _methods():
    return {"cash":_t("Cash"),"card":_t("Card"),"transfer":_t("Bank transfer")}


def _payments(ctx, total):
    method = _choose(ctx, _t("Total {0} · Choose payment method", _money(total)), [*_methods().items(),("split",_t("Split payment"))])
    values = {k:0 for k in _methods()}
    if method == "split":
        for k in ("cash","card"):
            values[k] = _amount(ctx, _methods()[k], "centavos")
        values["transfer"] = total - values["cash"] - values["card"]
        if values["transfer"] < 0 or sum(n > 0 for n in values.values()) < 2:
            raise Stop(_t("Split the total across at least two payment methods."))
    else:
        values[method] = total
    cash = values["cash"]
    received = _amount(ctx, _t("Cash received"), "centavos") if cash else 0
    if received < cash:
        raise Stop(_t("Insufficient cash. Check the payment."))
    values.update(received=received, netCash=cash, netCard=values["card"], roundingConfirmed=False,
                  cashEntry={"received":received,"net":cash,"change":received-cash,"delta":0} if cash else None)
    return values


def _product(ctx, checkout):
    products = [p for p in checkout["products"] if p["active"]]
    def label(p):
        unit = _t("piece") if p["saleUnit"] == "piece" else "kg"
        return f"{_safe(p['name'])} · {_money(p['price'])}/{unit}"
    if len(products)>3 and callable(getattr(ctx,"catalog",None)):
        return ctx.catalog(products, label)
    return _pick(ctx, _t("Products"), products, label)


def _sale(ctx, checkout, commit):
    rows = []
    while True:
        selected = len(rows)
        if rows:
            _, total, notes = _quote(checkout, rows)
            action = _choose(ctx, "\n".join(notes) + f"\nTotal {_money(total)}",
                             [("cancel",_t("Cancel")), ("pay",_t("Review payment")), ("add",_t("Add")), ("edit",_t("Edit line"))])
            if action == "pay":
                break
            if action == "edit":
                selected = _pick(ctx, _t("Line item"), list(range(len(rows))), lambda i: notes[i])
                rows.pop(selected)
        p = _product(ctx, checkout)
        n = _amount(ctx, _safe(p["name"]), "piezas" if p["saleUnit"] == "piece" else "gramos")
        rows.insert(selected, (p,n,None,p["price"]))
    payment = _payments(ctx,total)
    notes.append(_t("Sale {0}", _money(total)))
    notes += [f"{label} {_money(payment[k])}" + (_t(" awaiting verification") if k != "cash" else "")
              for k,label in _methods().items() if payment[k]]
    if payment["cash"]:
        notes.append(_t("Received {0} · change {1}", _money(payment['received']), _money(payment['cashEntry']['change'])))
    return commit("sale", payment, "\n".join(notes))


def _practice(ctx):
    """One ephemeral ticket. No connection, operator, attachment or writable store."""
    checkout = {"day": {"date": "practice", "today": "practice", "id": "demo"},
                "products": [], "stock": []}
    for name, price, unit, count in ((_t("Rice"), 4000, "kg", 3000), (_t("Bag"), 500, "piece", 10)):
        checkout["products"].append(dict(name=name, id=name, active=True, price=price,
                                          saleUnit=unit, sources=[name], version=1, binding_version=1))
        lot = dict(name=name, source=name, lot=name, location_id="demo", condition="ambient", version=1)
        lot["grams" if unit == "kg" else "pieces"] = count
        checkout["stock"].append(lot)

    class Practice:
        def ask_choice(self, title, options):
            return ctx.ask_choice(_t("PRACTICE · ") + title, options)

        def amount(self, title, unit):
            if unit == "gramos":
                options = [("250","250 g"),("500","500 g"),("1000","1 kg")]
            elif unit == "piezas":
                options = [("1",_t("1 piece")),("2",_t("2 pieces")),("3",_t("3 pieces"))]
            else:
                options = [(str(v),_money(v)) for v in (2000,5000,10000)]
            value = _choose(self, title, options + [("more",_t("Other amount"))])
            if value != "more":
                return int(value)
            return _amount(ctx, _t("PRACTICE · ") + title, unit)

    panel = Practice()
    action = _choose(panel, _t("Practice store · no real sales"),
                     [("items",_t("Products")),("sale",_t("Sell")),("cash",_t("Register")),("cancel",_t("Exit"))])
    if action == "items":
        product = _product(panel, checkout)
        piece = product["saleUnit"] == "piece"
        lot = _lots(checkout,product)[0]
        return _t("Practice · ") + product["name"] + " · " + _qty(lot["pieces" if piece else "grams"],piece)
    if action == "cash":
        return _t("Practice · Opening cash $500.00. Each practice run is separate and leaves the register closed.")

    def finish(kind, payload, summary):
        _choose(panel, summary, [("cancel",_t("Cancel")),("finish",_t("Finish practice"))])
        return (_t("Practice complete · no real sale\n") + summary +
                _t("\nSimulated closing cash ") + _money(50000 + payload["cash"]))
    return _sale(panel, checkout, finish)


_t = _translator(es={
    "\nSimulated closing cash ": "\nEfectivo simulado al cierre ",
    " awaiting verification": " por comprobar",
    "1 piece": "1 pieza",
    "2 pieces": "2 piezas",
    "3 pieces": "3 piezas",
    "Add": "Añadir",
    "Back to the first page": "Volver al inicio",
    "Bag": "Bolsa",
    "Bank transfer": "Transferencia",
    "Cancel": "Cancelar",
    "Card": "Tarjeta",
    "Cash": "Efectivo",
    "Cash received": "Efectivo recibido",
    "Delete digit": "Borrar dígito",
    "Done or edit": "Listo o corregir",
    "Edit line": "Corregir línea",
    "Exit": "Salir",
    "Finish practice": "Terminar práctica",
    "Insufficient cash. Check the payment.": "Falta efectivo. Revisa el pago.",
    "Line item": "Partida",
    "MXN cents": "centavos MXN",
    "Next": "Siguientes",
    "No records available.": "No hay registros disponibles.",
    "Other amount": "Otra cantidad",
    "PRACTICE · ": "PRÁCTICA · ",
    "Practice complete · no real sale\n": "Práctica terminada · sin venta real\n",
    "Practice store · no real sales": "Tienda de práctica · sin ventas reales",
    "Practice · ": "Práctica · ",
    "Practice · Opening cash $500.00. Each practice run is separate and leaves the register closed.": "Práctica · Fondo inicial $500.00. Cada ensayo es independiente y deja la caja cerrada.",
    "Products": "Productos",
    "Received {0} · change {1}": "Recibido {0} · cambio {1}",
    "Register": "Caja",
    "Review payment": "Revisar pago",
    "Rice": "Arroz",
    "Sale {0}": "Venta {0}",
    "Selection canceled or expired. Nothing was confirmed.": "Selección cancelada o vencida. No se confirmó la operación.",
    "Sell": "Vender",
    "Split payment": "Mixto",
    "Split the total across at least two payment methods.": "La distribución no corresponde a un pago mixto.",
    "Total {0} · Choose payment method": "Total {0} · Elige cómo te pagaron",
    "Use amount": "Usar cantidad",
    "grams": "gramos",
    "piece": "pieza",
    "pieces": "piezas",
    "reference": "referencia"
})
