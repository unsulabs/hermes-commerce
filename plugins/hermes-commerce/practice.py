"""Practice checkout adapted from the Desktop register."""
from hermes_sdk import Choice
from .quote import Stop, _safe, _money, _qty, _lots, _quote


def _choose(ctx, title, options):
    if not 1 <= len(options) <= 4:
        raise ValueError("options")
    value = ctx.ask_choice(title, [Choice(value=k, label=v) for k, v in options])
    if value is None or value not in dict(options) or value == "cancel":
        raise Stop("Selection canceled or expired. Nothing was confirmed.")
    return value


def _pick(ctx, title, rows, label):
    if not rows:
        raise Stop("No records available.")
    offset = 0
    while True:
        options = [(str(i), f"{i+1} · {label(rows[i])}") for i in range(offset, min(offset+3, len(rows)))]
        if len(rows) > 3:
            options.append(("page", "Next" if offset+3 < len(rows) else "Back to the first page"))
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
        unit_label = {"piezas":"pieces", "gramos":"grams", "centavos":"MXN cents", "folio":"reference"}[unit]
        question = f"{title} · {unit_label} · {label}"
        key = _choose(ctx, question, [("edit","Done or edit"),("0123","0–3"),("456","4–6"),("789","7–9")])
        if key == "edit":
            action = _choose(ctx, question, [("cancel","Cancel"),("back","Delete digit"),("end","Use amount")])
            if action == "end" and digits:
                return int(digits)
            digits = digits[:-1]
        else:
            digit = _choose(ctx, question, [(d,d) for d in key])
            if len(digits) < 10 and int(digits + digit) <= 1_000_000_000:
                digits += digit


METHODS = {"cash":"Cash","card":"Card","transfer":"Bank transfer"}


def _payments(ctx, total):
    method = _choose(ctx, f"Total {_money(total)} · Choose payment method", [*METHODS.items(),("split","Split payment")])
    values = {k:0 for k in METHODS}
    if method == "split":
        for k in ("cash","card"):
            values[k] = _amount(ctx, METHODS[k], "centavos")
        values["transfer"] = total - values["cash"] - values["card"]
        if values["transfer"] < 0 or sum(n > 0 for n in values.values()) < 2:
            raise Stop("Split the total across at least two payment methods.")
    else:
        values[method] = total
    cash = values["cash"]
    received = _amount(ctx, "Cash received", "centavos") if cash else 0
    if received < cash:
        raise Stop("Insufficient cash. Check the payment.")
    values.update(received=received, netCash=cash, netCard=values["card"], roundingConfirmed=False,
                  cashEntry={"received":received,"net":cash,"change":received-cash,"delta":0} if cash else None)
    return values


def _product(ctx, checkout):
    products = [p for p in checkout["products"] if p["active"]]
    def label(p):
        unit = "piece" if p["saleUnit"] == "piece" else "kg"
        return f"{_safe(p['name'])} · {_money(p['price'])}/{unit}"
    if len(products)>3 and callable(getattr(ctx,"catalog",None)):
        return ctx.catalog(products, label)
    return _pick(ctx, "Products", products, label)


def _sale(ctx, checkout, commit):
    rows = []
    while True:
        selected = len(rows)
        if rows:
            _, total, notes = _quote(checkout, rows)
            action = _choose(ctx, "\n".join(notes) + f"\nTotal {_money(total)}",
                             [("cancel","Cancel"), ("pay","Review payment"), ("add","Add"), ("edit","Edit line")])
            if action == "pay":
                break
            if action == "edit":
                selected = _pick(ctx, "Line item", list(range(len(rows))), lambda i: notes[i])
                rows.pop(selected)
        p = _product(ctx, checkout)
        n = _amount(ctx, _safe(p["name"]), "piezas" if p["saleUnit"] == "piece" else "gramos")
        rows.insert(selected, (p,n,None,p["price"]))
    payment = _payments(ctx,total)
    notes.append(f"Sale {_money(total)}")
    notes += [f"{label} {_money(payment[k])}" + (" awaiting verification" if k != "cash" else "")
              for k,label in METHODS.items() if payment[k]]
    if payment["cash"]:
        notes.append(f"Received {_money(payment['received'])} · change {_money(payment['cashEntry']['change'])}")
    return commit("sale", payment, "\n".join(notes))


def _practice(ctx):
    """One ephemeral ticket. No connection, operator, attachment or writable store."""
    checkout = {"day": {"date": "practice", "today": "practice", "id": "demo"},
                "products": [], "stock": []}
    for name, price, unit, count in (("Rice", 4000, "kg", 3000), ("Bag", 500, "piece", 10)):
        checkout["products"].append(dict(name=name, id=name, active=True, price=price,
                                          saleUnit=unit, sources=[name], version=1, binding_version=1))
        lot = dict(name=name, source=name, lot=name, location_id="demo", condition="ambient", version=1)
        lot["grams" if unit == "kg" else "pieces"] = count
        checkout["stock"].append(lot)

    class Practice:
        def ask_choice(self, title, options):
            return ctx.ask_choice("PRACTICE · " + title, options)

        def amount(self, title, unit):
            if unit == "gramos":
                options = [("250","250 g"),("500","500 g"),("1000","1 kg")]
            elif unit == "piezas":
                options = [("1","1 piece"),("2","2 pieces"),("3","3 pieces")]
            else:
                options = [(str(v),_money(v)) for v in (2000,5000,10000)]
            value = _choose(self, title, options + [("more","Other amount")])
            if value != "more":
                return int(value)
            return _amount(ctx, "PRACTICE · " + title, unit)

    panel = Practice()
    action = _choose(panel, "Practice store · no real sales",
                     [("items","Products"),("sale","Sell"),("cash","Register"),("cancel","Exit")])
    if action == "items":
        product = _product(panel, checkout)
        piece = product["saleUnit"] == "piece"
        lot = _lots(checkout,product)[0]
        return "Practice · " + product["name"] + " · " + _qty(lot["pieces" if piece else "grams"],piece)
    if action == "cash":
        return "Practice · Opening cash $500.00. Each practice run is separate and leaves the register closed."

    def finish(kind, payload, summary):
        _choose(panel, summary, [("cancel","Cancel"),("finish","Finish practice")])
        return ("Practice complete · no real sale\n" + summary +
                "\nSimulated closing cash " + _money(50000 + payload["cash"]))
    return _sale(panel, checkout, finish)
