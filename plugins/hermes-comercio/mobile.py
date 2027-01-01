"""Native checkout controls. No model tools or local credentials.

The transport must supply for_mobile(...) and verify who approved the
transaction. The current SDK returns text without an authenticated identity.
"""

from datetime import datetime, timezone
import re
from uuid import UUID, uuid4


if __package__:
    from .quote import _translator, _in_language, Stop, _safe, _money, _qty, _lots, _quote
else:
    # The standalone SDK probe loads this module by file path.
    from pathlib import Path
    from runpy import run_path
    _shared = run_path(str(Path(__file__).with_name("quote.py")))
    _translator, _in_language, Stop, _safe, _money, _qty, _lots, _quote = (_shared[n] for n in
        ("_translator", "_in_language", "Stop", "_safe", "_money", "_qty", "_lots", "_quote"))


def _choose(ctx, title, options):
    if not 1 <= len(options) <= 4:
        raise ValueError("options")
    value = ctx.ask_choice(title, [{"value": k, "label": v} for k, v in options])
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


def _receipt(client, operation):
    record = client("GET", "/operations/" + str(UUID(operation)))
    if "result" not in record:
        return _t("Still pending. Check /mobilepos {0} before retrying.", operation)
    result = record["result"]
    suffix = " · " + _money(result["total"]) if type(result.get("total")) is int else ""
    return _t("Transaction recorded{0} · Receipt {1}", suffix, operation)


def _decide(ctx, client, session, state, action, payload, summary):
    if not all(callable(getattr(client,name,None)) for name in ("expect_response","verify_response")):
        raise Stop(_t("This connection cannot verify who responded. Transaction unconfirmed."))
    operation = str(uuid4())
    command = {"type":action,"operationId":operation,"payload":payload,"generation":state["generation"],"expectedVersions":{}}
    proposal = client("POST", "/prepare", command)
    ref = str(UUID(proposal["id"]))
    path = "/drafts/" + ref
    draft = client("GET", path)
    if draft["id"] != ref or any(draft[k] != v for k,v in command.items()):
        raise Stop(_t("The draft changed. Open it again."))
    expires = datetime.fromisoformat(draft["expiresAt"].replace("Z","+00:00"))
    if expires <= datetime.now(timezone.utc):
        raise Stop(_t("The draft expired. Nothing was recorded."))
    challenge = {"session":session,"draft":ref,"operation":operation,"actor":client.user_id,
                 "business":client.business_id,"generation":state["generation"],"summary":draft["summary"],
                 "expiresAt":draft["expiresAt"],"nonce":str(uuid4())}
    question = _t("{0} · {1}\n{2}\nRecord this transaction?", _safe(state['profile']['name']), ref[:8], summary)
    challenge["display"] = question
    # Only the authenticated transport can bind the actual human response to
    # this exact prompt. A typed label, a model answer or a generic grant cannot.
    client.expect_response(challenge, question)
    choice = _choose(ctx, question, [("cancel",_t("Leave unrecorded")),("accept",_t("Confirm transaction"))])
    if client.verify_response(challenge, choice) is not True:
        raise Stop(_t("Could not verify who responded. Transaction unconfirmed."))
    if client("GET", path) != draft or expires <= datetime.now(timezone.utc):
        raise Stop(_t("The draft changed or expired. Transaction unconfirmed."))
    try:
        client("POST", "/confirm", {"id":ref})
    except Exception as exc:
        if getattr(exc,"status",None) in (400,401,403,404,409,422):
            raise Stop(_t("Transaction rejected. Check pending items and the receipt using /mobilepos {0}.", operation)) from None
        # A lost response does not prove failure. Only a durable receipt is final.
        pass
    try:
        return _receipt(client, operation)
    except Exception:
        return _t("Status unknown. Check /mobilepos {0} before retrying.", operation)


def _product(ctx, checkout):
    products = [p for p in checkout["products"] if p["active"]]
    def label(p):
        unit = _t("piece") if p["saleUnit"] == "piece" else "kg"
        return f"{_safe(p['name'])} · {_money(p['price'])}/{unit}"
    if len(products)>3 and callable(getattr(ctx,"catalog",None)):
        return ctx.catalog(products, label)
    return _pick(ctx, _t("Products"), products, label)


def _ticket_rows(draft):
    if draft.get("review"):
        saved = draft["review"]["rows"]
        if draft["original"].get("order") or any("channel" in r for r in saved):
            raise Stop(_t("Review the order or stock source on Desktop."))
        return [dict(row) for row in saved]
    rows = []
    for index, line in enumerate(draft["original"]["lineas"]):
        grams = line.get("gramos")
        weight = f"{grams//1000}.{grams%1000:03d}" if grams else str(line.get("piezas") or "")
        rows.append({"index":index, "product":line.get("product") or "", "weight":weight})
    return rows


def _quantity(weight, piece):
    if not isinstance(weight,str) or not re.fullmatch(
            r"[0-9]{1,10}" if piece else r"[0-9]{1,10}(?:[.,][0-9]{1,3})?", weight):
        return None
    whole, _, fraction = weight.replace(",", ".").partition(".")
    value = int(whole) if piece else int(whole)*1000 + int(fraction.ljust(3,"0"))
    return value if 0 < value <= 1_000_000_000 else None


def _edit_ticket(ctx, checkout, draft, ticket, commit):
    original = draft["original"]["lineas"]
    products = {p["id"]:p for p in checkout["products"] if p["active"]}
    def describe(row):
        index = row["index"]
        printed = original[index] if index is not None else {}
        product = products.get(row["product"])
        label = _safe(product["name"]) if product else _t("Unassigned")
        unit = _t("pcs") if product and product["saleUnit"] == "piece" else "kg" if product else ""
        return f"{_safe(printed.get('nombre',_t('Added')))} → {label} · {row['weight'] or '?'} {unit}"
    position = _pick(ctx,_t("Edit line item"),list(range(len(ticket))),lambda i:describe(ticket[i]))
    row = ticket[position]
    before = describe(row)
    index = row["index"]
    if index is None:
        candidates = list(products.values())
    else:
        candidates = [products[k] for k in original[index]["candidates"] if k in products]
    if not candidates:
        raise Stop(_t("No matching products. Ask an administrator to review."))
    product = _product(ctx,{"products":candidates})
    piece = product["saleUnit"] == "piece"
    quantity = _amount(ctx,_safe(product["name"]),"piezas" if piece else "gramos")
    if quantity <= 0:
        raise Stop(_t("Quantity must be greater than zero."))
    row.update(product=product["id"],weight=str(quantity) if piece else f"{quantity//1000}.{quantity%1000:03d}")
    version = (draft.get("review") or {}).get("version",0)
    return commit("saveReview",{"draft":draft["id"],"version":version,"rows":ticket},
                  _t("Ticket {0} · revision {1} · line {2}\n", draft['id'][:8], version, position + 1) +
                  _t("Before · {0}\nAfter · {1}\n", before, describe(row)) +
                  _t("Save without taking payment. Previous approvals will expire. Resume the ticket under Pending."))


def _sale(ctx, checkout, commit, draft=None):
    day = checkout.get("day")
    if not day or day["today"] != day["date"]:
        raise Stop(_t("Check whether the register is open for today."))
    rows = []
    reviewed_date = False
    version = 0
    if draft:
        original = draft["original"]
        if original.get("mixed") or original.get("repeated") or original.get("historical"):
            raise Stop(_t("Check this document for sensitive information, date issues or duplicates."))
        if original.get("document") and original.get("date") != day["date"]:
            printed = _safe(original.get("date") or _t("unreadable date"))
            _choose(ctx,_t("Ticket {0} · business day {1} · check the original", printed, day['date']),
                    [("cancel",_t("Exit")),("today",_t("Matches this business day"))])
            reviewed_date = True
        ticket = _ticket_rows(draft)
        version = (draft.get("review") or {}).get("version",0)
        editable = not original.get("order")
        def edit():
            return _edit_ticket(ctx,checkout,draft,ticket,commit)
        exceptions = {}
        needs_review = False
        for position, row in enumerate(ticket):
            index = row["index"]
            line = original["lineas"][index] if index is not None else {}
            p = next((p for p in checkout["products"] if p["active"] and p["id"] == row["product"]),None)
            if p and index is not None and p["id"] not in line["candidates"]:
                p = None
            price = p and ((line.get("approval") or {}).get("price",p["price"])
                            if line.get("product")==p["id"] else p["price"])
            if not p and index is None:
                return edit()
            # A new request supersedes all previous authorizations for this
            # ticket. Group every exception so approvals cannot erase each other.
            if not p or (line.get("precio") and line["precio"] != p["price"]):
                exceptions[index] = f"{index+1} · {_safe(line['nombre'])} · {_money(line.get('precio'))}"
            if not p or (line.get("precio") and line["precio"] != price):
                if not p and editable and line["candidates"]:
                    choice = _choose(ctx, _t("Line item {0} · {1}", position + 1, _safe(line['nombre'])),
                                     [("cancel",_t("Exit")),("edit",_t("Edit line")),("request",_t("Request review"))])
                    if choice == "edit":
                        return edit()
                needs_review = True
                continue
            quantity = _quantity(row["weight"],p["saleUnit"]=="piece")
            if not quantity and editable:
                return edit()
            rows.append((p,quantity,index,price))
        if needs_review:
            request = {"draft":draft["id"],"indices":list(exceptions)}
            if version:
                request.update(version=version,rows=ticket)
            return commit("request",request,
                          _t("Request review of these line items\n")+"\n".join(exceptions.values()))
    while True:
        if not rows:
            action = "add"
        else:
            try:
                lines,total,notes = _quote(checkout,rows)
            except Stop as exc:
                if not draft or not editable:
                    raise
                _choose(ctx,str(exc),[("cancel",_t("Exit")),("edit",_t("Edit line"))])
                return edit()
            opts = [("cancel",_t("Cancel"))]
            if not draft or total == original["total"]:
                opts.append(("pay",_t("Review payment")))
            else:
                notes.append(_t("The original total is {0}. Check the difference before taking payment.", _money(original['total'])))
            if not draft:
                opts += [("add",_t("Add")),("edit",_t("Edit line"))]
            elif editable:
                opts.append(("edit",_t("Edit line")))
            if version:
                notes.append(_t("Ticket {0} · revision {1} · compare each line with the original", draft['id'][:8], version))
            action = _choose(ctx, "\n".join(notes) + f"\nTotal {_money(total)}", opts)
            if action == "pay":
                break
            if draft and action == "edit":
                return edit()
        selected = len(rows)
        if action == "edit":
            selected = _pick(ctx, _t("Line item"), list(range(len(rows))), lambda i: notes[i])
            rows.pop(selected)
        p = _product(ctx, checkout)
        n = _amount(ctx, _safe(p["name"]), "piezas" if p["saleUnit"] == "piece" else "gramos")
        rows.insert(selected,(p,n,None,p["price"]))
    if draft and total != draft["original"]["total"]:
        raise Stop(_t("The total differs from the document. Check the line items."))
    payment = _payments(ctx,total)
    payload = {"day":day["id"],"draft":draft["id"] if draft else None,"manual":not draft,
               "reviewVersion":version,"lines":lines,"reviewTotal":total,"confirm":True,**payment}
    if version:
        payload["corrected"] = True
    if reviewed_date:
        payload["dateReviewed"] = True
        notes.append(_t("Original date checked against the current business day"))
    notes.append(_t("Sale {0} · shift {1}", _money(total), _t("practice") if day['date']=="practice" else day['date']))
    notes += [f"{label} {_money(payment[k])}" + (_t(" awaiting verification") if k != "cash" else "")
              for k,label in _methods().items() if payment[k]]
    if payment["cash"]:
        notes.append(_t("Received {0} · change {1}", _money(payment['received']), _money(payment['cashEntry']['change'])))
    return commit("sale", payload, "\n".join(notes))


def _cash(ctx, checkout, commit, admin):
    if checkout.get("multiple") and not checkout.get("registerId"):
        raise Stop(_t("Ask an administrator to assign you a register before opening."))
    day = checkout.get("day")
    if not day:
        last = checkout.get("closed")
        if last:
            action = _choose(ctx,_t("Register closed"),[("last",_t("Last closeout")),("open",_t("Open business day"))])
            if action == "last":
                return "\n".join([_t("Last closeout · {0} sales", last['sales'])] + [
                    _t("{0} · expected {1} · counted {2}", label, _money(last['expected'][k]), _money(last['counted'][k])) +
                    _t(" · difference {0}", _money(last['difference'][k])) for k,label in _methods().items()])
        opening = _amount(ctx, _t("Opening cash counted"), "centavos")
        payload = {"opening":opening}
        if checkout.get("registerId"):
            payload["registerId"] = checkout["registerId"]
        return commit("open", payload, _t("Open register with ") + _money(opening))
    expected = checkout["totals"]
    totals = " · ".join(f"{label} {_money(expected[k])}" for k,label in _methods().items())
    options = [("cancel",_t("Back")),("move",_t("Cash in or out")),("close",_t("Close register"))]
    if admin:
        options.append(("check",_t("Verify payment")))
    action = _choose(ctx, _t("Register {0} · {1}", day['date'], totals), options)
    if action == "move":
        sign = _choose(ctx, _t("Cash movement"), [("cancel",_t("Cancel")),("in",_t("Cash in")),("out",_t("Cash out"))])
        amount = _amount(ctx, _t("Amount"), "centavos")
        reasons = {"Cambio":_t("Change"), "Retiro":_t("Withdrawal"), "Gasto":_t("Expense")}
        reason = _choose(ctx,_t("Reason"), list(reasons.items()))
        delta = amount if sign == "in" else -amount
        return commit("move",{"day":day["id"],"delta":delta,"method":"cash","reason":reason},
                      _t("Cash {0} · {1}", _money(delta), reasons[reason]))
    if action == "check":
        check = _pick(ctx,_t("Pending payments"),[c for c in checkout["checks"] if c["verified"] is None],
                      lambda c: f"{c['sale'][:8]} · {_methods()[c['method']]} {_money(c['expected'])}")
        verified = _amount(ctx, _t("Verified amount"), "centavos")
        reference = str(_amount(ctx, _t("Numeric reference without leading zeros"), "folio"))
        if len(reference) < 3:
            raise Stop(_t("The reference must have at least three digits."))
        sale = next(s for s in checkout["sales"] if s["id"] == check["sale"])
        return commit("verifyPayment",{"sale":sale["id"],"method":check["method"],"version":sale["version"],
                      "closed":False,"confirm":True,"reference":reference,"amount":verified},
                      _t("Verify {0} · {1} · {2} · reference {3}", _methods()[check['method']], sale['id'][:8], _money(verified), reference))
    counted = {}
    for k,label in _methods().items():
        pending = k != "cash" and _choose(ctx,label,[("pending",_t("Unverified")),("count",_t("Enter amount"))]) == "pending"
        counted[k] = None if pending else _amount(ctx, label, "centavos")
    details = [_t("{0} {1} · difference {2}", label, _money(v), _money(v - expected[k]) if v is not None else _t('Pending'))
               for k,label in _methods().items() for v in [counted[k]]]
    return commit("close",{"day":day["id"],"expected":expected,"counted":counted},
                  _t("Close {0} · expected {1}\n", day['date'], totals) + "\n".join(details))


def _camera(ctx, bound, state, commit):
    doc = {"id":str(uuid4()),"generation":state["generation"],"purpose":"sale"}
    slot = 1
    while True:
        image = ctx.capture_ticket()
        if "version" in doc:
            doc["slot"] = slot
        capture = bound("POST","/capture",{**doc,"operationId":str(uuid4()),**image})
        doc["version"] = capture["version"]
        pages = capture["pageCount"]
        options = [("cancel",_t("Exit")),("read",_t("Read ticket")),("retake",_t("Retake page"))]
        if pages < 5:
            options.append(("add",_t("Add page")))
        mode = _choose(ctx,_t("Page {0} saved · {1} of 5", slot, pages),options)
        if mode == "add":
            slot = pages + 1
            continue
        if mode == "retake":
            slot = _pick(ctx,_t("Page to retake"),list(range(1,pages+1)),lambda n:_t("Page {0}", n))
            continue
        reading = bound("POST","/recognize",{"id":doc["id"],"version":doc["version"]})
        if reading["kind"] == "restricted":
            raise Stop(_t("Restricted document. No sale was created."))
        if reading["kind"] != "sale" or reading.get("repeated"):
            _choose(ctx,_t("Duplicate or unreadable ticket. Check the original."),
                    [("cancel",_t("Exit")),("retake",_t("Retake photo"))])
            continue
        notes = []
        for i,line in enumerate(reading["lines"]):
            qty = _qty(line.get("piezas") or line.get("gramos"),bool(line.get("piezas")))
            notes.append(f"{i+1} · {_safe(line['nombre'])} · {qty} · {_money(line['importe'])}")
        if not notes or len(notes)>100:
            raise Stop(_t("Review the line items in the document."))
        for overlap in reading.get("overlaps") or []:
            notes.append(_t("Page {0} · duplicate rows skipped {1}", overlap['page'], overlap['lines']))
        notes.append(_t("Total {0} · {1} pages · revision {2}", _money(reading['total']), pages, doc['version']))
        if reading.get("reviewDate"):
            notes.append(_t("Check the date before taking payment."))
        summary = "\n".join(notes)
        action = _choose(ctx,summary,[("cancel",_t("Exit")),("retake",_t("Retake photo")),("draft",_t("Prepare draft"))])
        if action == "draft":
            return commit("fromReading",{"document":doc["id"],"version":doc["version"]},
                          _t("Create draft without taking payment\n")+summary)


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


def historical_menu(ctx, snapshot):
    """Read-only export for a dedicated private owner gateway. No store credentials."""
    if snapshot.get("historical") is not True:
        raise Stop(_t("This snapshot is missing the historical flag."))
    products, lots = snapshot["products"], snapshot["lots"]
    total = sum(row["grams"] for row in lots)
    heading = _t("{0} · HISTORICAL · Read only", _safe(snapshot['name']))
    summary = _t("{0} products · {1} lots · {2}", len(products), len(lots), _qty(total, False))
    while True:
        mode = _choose(ctx, heading + "\n" + summary,
                       [("catalog",_t("Catalog")), ("lots",_t("Historical lots")),
                        ("practice",_t("Practice with sample data")), ("exit",_t("Close"))])
        if mode == "exit":
            return _t("Historical view closed. No changes made.")
        if mode == "practice":
            return _practice(ctx)
        if mode == "catalog":
            families = sorted(set(p["family"] for p in products))
            family = _pick(ctx, heading + _t("\nProduct families"), families, _safe)
            rows = [p for p in products if p["family"] == family]
            item = _pick(ctx, heading + "\n" + _safe(family), rows, lambda p: _safe(p["name"]))
            unit = _t("piece") if item["saleUnit"] == "piece" else "kg"
            price = _t("Price pending") if item["price"] is None else _money(item["price"]) + "/" + unit
            detail = _safe(item["name"]) + "\n" + price
        else:
            def label(row):
                return _safe(row["name"]) + " · " + _qty(row["grams"], False)
            lot = _pick(ctx, heading + _t("\nLots"), lots, label)
            detail = label(lot) + _t("\nCurrent stock unverified")
        if _choose(ctx, heading + "\n" + detail, [("home",_t("Menu")), ("exit",_t("Close"))]) == "exit":
            return _t("Historical view closed. No changes made.")


def register_mobile(ctx, client):
    """Keep decisions out of model tools. The diagnostic command has no side effects."""
    def probe(raw_args="", **kwargs):
        try:
            key = _choose(ctx,_t("Sample transaction · Reference 101 · $250.00"),
                          [("cancel",_t("Cancel")),("review",_t("Review")),("next",_t("Continue"))])
            return _t("Selection received · {0}. Identity unverified. No sales recorded.", key)
        except Exception:
            return _t("No valid selection. Nothing was recorded.")

    def mobile(raw_args="", *, session_id="", session_key="", platform="", source=None):
        try:
            if raw_args.strip() and not re.fullmatch(r"[a-f0-9-]{36}",raw_args.strip()):
                raise Stop(_t("Only a receipt reference is accepted."))
            factory = getattr(client, "for_mobile", None)
            if not session_id or not callable(factory):
                raise Stop(_t("A verified register connection is required. Try /testpos to check the controls with sample data."))
            bound = factory(session_id=session_id,session_key=session_key,platform=platform,source=source)
            if not callable(bound) or bound is client or not getattr(bound,"user_id",None) or not getattr(bound,"business_id",None):
                raise Stop(_t("Mobile access unverified."))
            state = bound("GET","/state")
            if (state["userId"],state["businessId"]) != (bound.user_id,bound.business_id):
                raise Stop(_t("The user or business changed."))
            if raw_args.strip():
                return _receipt(bound,raw_args.strip())
            def commit(kind,payload,summary):
                return _decide(ctx,bound,session_id,state,kind,payload,summary)
            s = state["checkout"]
            admin = state["role"] == "admin"
            action = _choose(ctx,_safe(state["profile"]["name"]),[("items",_t("Products")),("sale",_t("Sell")),
                                                                  ("cash",_t("Register")),("pending",_t("Pending"))])
            if action == "items":
                p = _product(ctx,s)
                lots = _lots(s,p)
                piece = p["saleUnit"] == "piece"
                available = _qty(sum(l["pieces" if piece else "grams"] for l in lots),piece) if lots else _t("Needs review")
                return _t("{0} · {1} · available {2}", _safe(p['name']), _money(p['price']), available)
            if action == "cash":
                return _cash(ctx,s,commit,admin)
            if action == "pending":
                d = _pick(ctx,_t("Pending tickets"),s["drafts"],lambda d:f"{d['id'][:8]} · {_money(d['original']['total'])}")
                if d.get("requested"):
                    if not admin:
                        raise Stop(_t("Awaiting administrator review. Resume this ticket later."))
                    index = d["pending"][0]
                    if index >= len(d["original"]["lineas"]):
                        raise Stop(_t("Check the added line item on Desktop."))
                    line = d["original"]["lineas"][index]
                    options = [p for p in s["products"] if p["active"] and p["id"] in line["candidates"]]
                    p = next((p for p in options if p["id"] == line.get("product")),None)
                    if not p and options:
                        p = _product(ctx,{"products":options})
                    if not p or len(p["sources"]) != 1 or not line.get("precio"):
                        raise Stop(_t("Check the product and stock source before approving."))
                    return commit("resolve",{"draft":d["id"],"index":index,"request":d["requestId"],
                                  "product":p["id"],"productVersion":p["version"],"source":p["sources"][0],
                                  "price":line["precio"],"authorizePrice":True},
                                  _t("Approve only {0} · line {1} · ", d['id'][:8], index + 1) +
                                  f"{_safe(line['nombre'])} → {_safe(p['name'])} · "
                                  f"{_money(p['price'])} → {_money(line['precio'])}")
                return _sale(ctx,s,commit,d)
            if callable(getattr(ctx,"capture_ticket",None)):
                mode = _choose(ctx,_t("New ticket"),[("manual",_t("Manual sale")),("camera",_t("Photograph ticket"))])
                if mode == "camera":
                    return _camera(ctx,bound,state,commit)
            return _sale(ctx,s,commit)
        except Stop as exc:
            return str(exc)
        except Exception:
            return _t("Could not verify the status. Check your session and pending items.")

    def practice(raw_args="", **kwargs):
        try:
            return _practice(ctx)
        except Stop as exc:
            return str(exc)
        except Exception:
            return _t("No selection received. Practice mode never records sales.")

    import os
    if os.environ.get("HC_PRIVATE_HISTORY") == "1":
        def history(raw_args="", **kwargs):
            import json
            import stat
            from pathlib import Path
            try:
                path = Path(os.environ["HERMES_HOME"]) / "historical-menu.json"
                with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "r") as stream:
                    info = os.fstat(stream.fileno())
                    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                        raise Stop(_t("The snapshot requires a private file."))
                    snapshot = json.loads(stream.read(2_000_000))
                return historical_menu(ctx, snapshot)
            except Stop as exc:
                return str(exc)
            except Exception:
                return _t("Could not open the historical view.")
        ctx.register_command("commerce", handler=history, description="Historical catalog, lots and practice")
        ctx.register_command("comercio", handler=_in_language("es", history), description="Catálogo histórico, lotes y práctica")

    for english, spanish, handler, description, descripcion in (
        ("practicepos", "ensayocaja", practice, "Practice checkout with sample products", "Ensayar la caja con productos de ejemplo"),
        ("testpos", "pruebacaja", probe, "Test the controls with sample data", "Probar los controles con datos de ejemplo"),
        ("mobilepos", "cajamovil", mobile, "Open the linked register or look up a receipt", "Abrir la caja vinculada o consultar un recibo"),
    ):
        ctx.register_command(english, handler=handler, description=description)
        ctx.register_command(spanish, handler=_in_language("es", handler), description=descripcion)


_t = _translator(es={
    "\nCurrent stock unverified": "\nExistencias actuales sin verificar",
    "\nLots": "\nLotes",
    "\nProduct families": "\nFamilias de productos",
    "\nSimulated closing cash ": "\nEfectivo simulado al cierre ",
    " awaiting verification": " por comprobar",
    " · difference {0}": " · diferencia {0}",
    "1 piece": "1 pieza",
    "2 pieces": "2 piezas",
    "3 pieces": "3 piezas",
    "A verified register connection is required. Try /testpos to check the controls with sample data.": "Falta un vínculo verificado de caja. /pruebacaja permite ensayar el selector sin datos.",
    "Add": "Añadir", "Added": "Añadida",
    "Add page": "Añadir página",
    "Amount": "Importe",
    "Approve only {0} · line {1} · ": "Autorizar solo {0} · línea {1} · ",
    "Ask an administrator to assign you a register before opening.": "Pide a administración que te asigne una caja antes de abrir.",
    "Awaiting administrator review. Resume this ticket later.": "En espera de administración. Retoma el mismo ticket.",
    "Back": "Volver",
    "Back to the first page": "Volver al inicio",
    "Bag": "Bolsa",
    "Bank transfer": "Transferencia",
    "Before · {0}\nAfter · {1}\n": "Antes · {0}\nAhora · {1}\n",
    "Cancel": "Cancelar",
    "Card": "Tarjeta",
    "Cash": "Efectivo",
    "Cash in": "Entrada",
    "Cash in or out": "Entrada o salida",
    "Cash movement": "Movimiento de efectivo",
    "Cash out": "Salida",
    "Cash received": "Efectivo recibido",
    "Cash {0} · {1}": "Efectivo {0} · {1}",
    "Catalog": "Catálogo",
    "Change": "Cambio",
    "Check the added line item on Desktop.": "Revisa la partida añadida en el escritorio.",
    "Check the date before taking payment.": "Revisar fecha antes del cobro.",
    "Check the product and stock source before approving.": "Revisa el producto y su origen antes de autorizar.",
    "Check this document for sensitive information, date issues or duplicates.": "Documento pendiente de revisión de privacidad, fecha o duplicado.",
    "Check whether the register is open for today.": "Revisa la apertura y la fecha de caja.",
    "Close": "Cerrar",
    "Close register": "Cierre",
    "Close {0} · expected {1}\n": "Cerrar {0} · esperado {1}\n",
    "Confirm transaction": "Confirmar registro",
    "Continue": "Continuar",
    "Could not open the historical view.": "No se pudo abrir la vista histórica.",
    "Could not verify the status. Check your session and pending items.": "No se pudo verificar el estado. Revisa la sesión y los pendientes.",
    "Could not verify who responded. Transaction unconfirmed.": "No se pudo comprobar quién respondió. Operación sin confirmar.",
    "Create draft without taking payment\n": "Crear borrador sin cobrar\n",
    "Delete digit": "Borrar dígito",
    "Done or edit": "Listo o corregir",
    "Duplicate or unreadable ticket. Check the original.": "Ticket repetido o ilegible. Revisar el original.",
    "Edit line": "Corregir línea",
    "Edit line item": "Corregir partida",
    "Enter amount": "Indicar importe",
    "Exit": "Salir",
    "Expense": "Gasto",
    "Finish practice": "Terminar práctica",
    "Historical lots": "Lotes históricos",
    "Historical view closed. No changes made.": "Vista histórica cerrada. Sin cambios.",
    "Insufficient cash. Check the payment.": "Falta efectivo. Revisa el pago.",
    "Last closeout": "Último corte",
    "Last closeout · {0} sales": "Último corte · {0} ventas",
    "Leave unrecorded": "Dejar sin registrar",
    "Line item": "Partida",
    "Line item {0} · {1}": "Partida {0} · {1}",
    "MXN cents": "centavos MXN",
    "Manual sale": "Venta manual",
    "Matches this business day": "Corresponde a esta jornada",
    "Menu": "Menú",
    "Mobile access unverified.": "Acceso móvil sin verificar.",
    "Needs review": "Por revisar",
    "New ticket": "Nuevo ticket",
    "Next": "Siguientes",
    "No matching products. Ask an administrator to review.": "Sin productos compatibles. Solicita revisión a administración.",
    "No records available.": "No hay registros disponibles.",
    "No selection received. Practice mode never records sales.": "No se recibió una selección. La práctica nunca registra ventas.",
    "No valid selection. Nothing was recorded.": "Selector sin respuesta válida. Ningún efecto comercial.",
    "Numeric reference without leading zeros": "Folio numérico sin ceros iniciales",
    "Only a receipt reference is accepted.": "Solo se admite una referencia de recibo.",
    "Open business day": "Abrir jornada",
    "Open register with ": "Abrir caja con ",
    "Opening cash counted": "Fondo contado",
    "Original date checked against the current business day": "Fecha del original cotejada con la jornada activa",
    "Other amount": "Otra cantidad",
    "PRACTICE · ": "PRÁCTICA · ",
    "Page to retake": "Página a repetir",
    "Page {0}": "Página {0}",
    "Page {0} saved · {1} of 5": "Página {0} guardada · {1} de 5",
    "Page {0} · duplicate rows skipped {1}": "Página {0} · filas repetidas omitidas {1}",
    "Pending": "Pendientes",
    "Pending payments": "Pagos pendientes",
    "Pending tickets": "Tickets pendientes",
    "Photograph ticket": "Fotografiar ticket",
    "Practice complete · no real sale\n": "Práctica terminada · sin venta real\n",
    "Practice store · no real sales": "Tienda de práctica · sin ventas reales",
    "Practice with sample data": "Practicar con datos de ejemplo",
    "Practice · ": "Práctica · ", "practice": "práctica",
    "Practice · Opening cash $500.00. Each practice run is separate and leaves the register closed.": "Práctica · Fondo inicial $500.00. Cada ensayo es independiente y deja la caja cerrada.",
    "Prepare draft": "Preparar borrador",
    "Price pending": "Precio pendiente",
    "Products": "Productos",
    "Quantity must be greater than zero.": "La cantidad debe ser mayor a cero.",
    "Read ticket": "Leer ticket",
    "Reason": "Motivo",
    "Received {0} · change {1}": "Recibido {0} · cambio {1}",
    "Register": "Caja",
    "Register closed": "Caja cerrada",
    "Register {0} · {1}": "Caja {0} · {1}",
    "Request review": "Pedir revisión",
    "Request review of these line items\n": "Solicitar revisión de las partidas\n",
    "Restricted document. No sale was created.": "Documento restringido. No se creó una venta.",
    "Retake page": "Repetir página",
    "Retake photo": "Repetir foto",
    "Review": "Revisar",
    "Review payment": "Revisar pago",
    "Review the line items in the document.": "Revisa las líneas en el expediente.",
    "Review the order or stock source on Desktop.": "Revisa el pedido o la selección de origen en el escritorio.",
    "Rice": "Arroz",
    "Sale {0} · shift {1}": "Venta {0} · turno {1}",
    "Sample transaction · Reference 101 · $250.00": "Ensayo sin datos · Folio 101 · $250.00",
    "Save without taking payment. Previous approvals will expire. Resume the ticket under Pending.": "Guardar sin cobrar. Las autorizaciones anteriores caducan. Retoma el ticket en Pendientes.",
    "Selection canceled or expired. Nothing was confirmed.": "Selección cancelada o vencida. No se confirmó la operación.",
    "Selection received · {0}. Identity unverified. No sales recorded.": "Selector recibido · {0}. No acredita identidad ni registra ventas.",
    "Sell": "Vender",
    "Split payment": "Mixto",
    "Split the total across at least two payment methods.": "La distribución no corresponde a un pago mixto.",
    "Status unknown. Check /mobilepos {0} before retrying.": "Resultado incierto. Consulta /cajamovil {0} antes de repetir.",
    "Still pending. Check /mobilepos {0} before retrying.": "Resultado pendiente. Consulta /cajamovil {0} antes de repetir.",
    "The draft changed or expired. Transaction unconfirmed.": "La revisión cambió o venció. Operación sin confirmar.",
    "The draft changed. Open it again.": "Cambió la revisión. Vuelve a abrirla.",
    "The draft expired. Nothing was recorded.": "La revisión venció. No se registró.",
    "The original total is {0}. Check the difference before taking payment.": "El original suma {0}. Revisa la diferencia antes de cobrar.",
    "The reference must have at least three digits.": "El folio debe tener al menos tres dígitos.",
    "The snapshot requires a private file.": "El corte requiere un archivo privado.",
    "The total differs from the document. Check the line items.": "El total difiere del documento. Revisa las partidas.",
    "The user or business changed.": "El usuario o comercio cambió.",
    "This connection cannot verify who responded. Transaction unconfirmed.": "La conexión no acredita el origen de la respuesta. Operación sin confirmar.",
    "This snapshot is missing the historical flag.": "Falta el indicador de corte histórico.",
    "Ticket {0} · business day {1} · check the original": "Ticket {0} · jornada {1} · revisa el original",
    "Ticket {0} · revision {1} · compare each line with the original": "Ticket {0} · revisión {1} · coteja las partidas con el original",
    "Ticket {0} · revision {1} · line {2}\n": "Ticket {0} · revisión {1} · partida {2}\n",
    "Total {0} · Choose payment method": "Total {0} · Elige cómo te pagaron",
    "Total {0} · {1} pages · revision {2}": "Total {0} · {1} páginas · revisión {2}",
    "Transaction recorded{0} · Receipt {1}": "Operación registrada{0} · Recibo {1}",
    "Transaction rejected. Check pending items and the receipt using /mobilepos {0}.": "El motor rechazó el registro. Revisa los pendientes y el recibo /cajamovil {0}.",
    "Unassigned": "Sin asignar",
    "Unverified": "Sin comprobar",
    "Use amount": "Usar cantidad",
    "Verified amount": "Importe comprobado",
    "Verify payment": "Comprobar pago",
    "Verify {0} · {1} · {2} · reference {3}": "Comprobar {0} · {1} · {2} · folio {3}",
    "Withdrawal": "Retiro",
    "grams": "gramos",
    "pcs": "pzas",
    "piece": "pieza",
    "pieces": "piezas",
    "reference": "referencia",
    "unreadable date": "sin fecha legible",
    "{0} products · {1} lots · {2}": "{0} productos · {1} lotes · {2}",
    "{0} {1} · difference {2}": "{0} {1} · diferencia {2}",
    "{0} · HISTORICAL · Read only": "{0} · HISTÓRICO · Solo lectura",
    "{0} · expected {1} · counted {2}": "{0} · esperado {1} · contado {2}",
    "{0} · {1}\n{2}\nRecord this transaction?": "{0} · {1}\n{2}\n¿Registrar esta operación?",
    "{0} · {1} · available {2}": "{0} · {1} · disponible {2}"
})
