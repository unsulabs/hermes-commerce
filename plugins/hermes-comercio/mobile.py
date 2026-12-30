"""Native checkout controls. No model tools or local credentials.

The transport must supply for_mobile(...) and verify who approved the
transaction. The current SDK returns text without an authenticated identity.
"""

from datetime import datetime, timezone
import re
from uuid import UUID, uuid4


if __package__:
    from .quote import Stop, _safe, _money, _qty, _lots, _quote
else:
    # The standalone SDK probe loads this module by file path.
    from pathlib import Path
    from runpy import run_path
    _shared = run_path(str(Path(__file__).with_name("quote.py")))
    Stop, _safe, _money, _qty, _lots, _quote = (_shared[n] for n in
        ("Stop", "_safe", "_money", "_qty", "_lots", "_quote"))


def _choose(ctx, title, options):
    if not 1 <= len(options) <= 4:
        raise ValueError("options")
    value = ctx.ask_choice(title, [{"value": k, "label": v} for k, v in options])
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


def _receipt(client, operation):
    record = client("GET", "/operations/" + str(UUID(operation)))
    if "result" not in record:
        return f"Still pending. Check /mobilepos {operation} before retrying."
    result = record["result"]
    suffix = " · " + _money(result["total"]) if type(result.get("total")) is int else ""
    return f"Transaction recorded{suffix} · Receipt {operation}"


def _decide(ctx, client, session, state, action, payload, summary):
    if not all(callable(getattr(client,name,None)) for name in ("expect_response","verify_response")):
        raise Stop("This connection cannot verify who responded. Transaction unconfirmed.")
    operation = str(uuid4())
    command = {"type":action,"operationId":operation,"payload":payload,"generation":state["generation"],"expectedVersions":{}}
    proposal = client("POST", "/prepare", command)
    ref = str(UUID(proposal["id"]))
    path = "/drafts/" + ref
    draft = client("GET", path)
    if draft["id"] != ref or any(draft[k] != v for k,v in command.items()):
        raise Stop("The draft changed. Open it again.")
    expires = datetime.fromisoformat(draft["expiresAt"].replace("Z","+00:00"))
    if expires <= datetime.now(timezone.utc):
        raise Stop("The draft expired. Nothing was recorded.")
    challenge = {"session":session,"draft":ref,"operation":operation,"actor":client.user_id,
                 "business":client.business_id,"generation":state["generation"],"summary":draft["summary"],
                 "expiresAt":draft["expiresAt"],"nonce":str(uuid4())}
    question = f"{_safe(state['profile']['name'])} · {ref[:8]}\n{summary}\nRecord this transaction?"
    challenge["display"] = question
    # Only the authenticated transport can bind the actual human response to
    # this exact prompt. A typed label, a model answer or a generic grant cannot.
    client.expect_response(challenge, question)
    choice = _choose(ctx, question, [("cancel","Leave unrecorded"),("accept","Confirm transaction")])
    if client.verify_response(challenge, choice) is not True:
        raise Stop("Could not verify who responded. Transaction unconfirmed.")
    if client("GET", path) != draft or expires <= datetime.now(timezone.utc):
        raise Stop("The draft changed or expired. Transaction unconfirmed.")
    try:
        client("POST", "/confirm", {"id":ref})
    except Exception as exc:
        if getattr(exc,"status",None) in (400,401,403,404,409,422):
            raise Stop(f"Transaction rejected. Check pending items and the receipt using /mobilepos {operation}.") from None
        # A lost response does not prove failure. Only a durable receipt is final.
        pass
    try:
        return _receipt(client, operation)
    except Exception:
        return f"Status unknown. Check /mobilepos {operation} before retrying."


def _product(ctx, checkout):
    products = [p for p in checkout["products"] if p["active"]]
    def label(p):
        unit = "piece" if p["saleUnit"] == "piece" else "kg"
        return f"{_safe(p['name'])} · {_money(p['price'])}/{unit}"
    if len(products)>3 and callable(getattr(ctx,"catalog",None)):
        return ctx.catalog(products, label)
    return _pick(ctx, "Products", products, label)


def _ticket_rows(draft):
    if draft.get("review"):
        saved = draft["review"]["rows"]
        if draft["original"].get("order") or any("channel" in r for r in saved):
            raise Stop("Review the order or stock source on Desktop.")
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
        label = _safe(product["name"]) if product else "Unassigned"
        unit = "pcs" if product and product["saleUnit"] == "piece" else "kg" if product else ""
        return f"{_safe(printed.get('nombre','Added'))} → {label} · {row['weight'] or '?'} {unit}"
    position = _pick(ctx,"Edit line item",list(range(len(ticket))),lambda i:describe(ticket[i]))
    row = ticket[position]
    before = describe(row)
    index = row["index"]
    if index is None:
        candidates = list(products.values())
    else:
        candidates = [products[k] for k in original[index]["candidates"] if k in products]
    if not candidates:
        raise Stop("No matching products. Ask an administrator to review.")
    product = _product(ctx,{"products":candidates})
    piece = product["saleUnit"] == "piece"
    quantity = _amount(ctx,_safe(product["name"]),"piezas" if piece else "gramos")
    if quantity <= 0:
        raise Stop("Quantity must be greater than zero.")
    row.update(product=product["id"],weight=str(quantity) if piece else f"{quantity//1000}.{quantity%1000:03d}")
    version = (draft.get("review") or {}).get("version",0)
    return commit("saveReview",{"draft":draft["id"],"version":version,"rows":ticket},
                  f"Ticket {draft['id'][:8]} · revision {version} · line {position+1}\n"
                  f"Before · {before}\nAfter · {describe(row)}\n"
                  "Save without taking payment. Previous approvals will expire. Resume the ticket under Pending.")


def _sale(ctx, checkout, commit, draft=None):
    day = checkout.get("day")
    if not day or day["today"] != day["date"]:
        raise Stop("Check whether the register is open for today.")
    rows = []
    reviewed_date = False
    version = 0
    if draft:
        original = draft["original"]
        if original.get("mixed") or original.get("repeated") or original.get("historical"):
            raise Stop("Check this document for sensitive information, date issues or duplicates.")
        if original.get("document") and original.get("date") != day["date"]:
            printed = _safe(original.get("date") or "unreadable date")
            _choose(ctx,f"Ticket {printed} · business day {day['date']} · check the original",
                    [("cancel","Exit"),("today","Matches this business day")])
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
                    choice = _choose(ctx, f"Line item {position+1} · {_safe(line['nombre'])}",
                                     [("cancel","Exit"),("edit","Edit line"),("request","Request review")])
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
                          "Request review of these line items\n"+"\n".join(exceptions.values()))
    while True:
        if not rows:
            action = "add"
        else:
            try:
                lines,total,notes = _quote(checkout,rows)
            except Stop as exc:
                if not draft or not editable:
                    raise
                _choose(ctx,str(exc),[("cancel","Exit"),("edit","Edit line")])
                return edit()
            opts = [("cancel","Cancel")]
            if not draft or total == original["total"]:
                opts.append(("pay","Review payment"))
            else:
                notes.append(f"The original total is {_money(original['total'])}. Check the difference before taking payment.")
            if not draft:
                opts += [("add","Add"),("edit","Edit line")]
            elif editable:
                opts.append(("edit","Edit line"))
            if version:
                notes.append(f"Ticket {draft['id'][:8]} · revision {version} · compare each line with the original")
            action = _choose(ctx, "\n".join(notes) + f"\nTotal {_money(total)}", opts)
            if action == "pay":
                break
            if draft and action == "edit":
                return edit()
        selected = len(rows)
        if action == "edit":
            selected = _pick(ctx, "Line item", list(range(len(rows))), lambda i: notes[i])
            rows.pop(selected)
        p = _product(ctx, checkout)
        n = _amount(ctx, _safe(p["name"]), "piezas" if p["saleUnit"] == "piece" else "gramos")
        rows.insert(selected,(p,n,None,p["price"]))
    if draft and total != draft["original"]["total"]:
        raise Stop("The total differs from the document. Check the line items.")
    payment = _payments(ctx,total)
    payload = {"day":day["id"],"draft":draft["id"] if draft else None,"manual":not draft,
               "reviewVersion":version,"lines":lines,"reviewTotal":total,"confirm":True,**payment}
    if version:
        payload["corrected"] = True
    if reviewed_date:
        payload["dateReviewed"] = True
        notes.append("Original date checked against the current business day")
    notes.append(f"Sale {_money(total)} · shift {day['date']}")
    notes += [f"{label} {_money(payment[k])}" + (" awaiting verification" if k != "cash" else "")
              for k,label in METHODS.items() if payment[k]]
    if payment["cash"]:
        notes.append(f"Received {_money(payment['received'])} · change {_money(payment['cashEntry']['change'])}")
    return commit("sale", payload, "\n".join(notes))


def _cash(ctx, checkout, commit, admin):
    if checkout.get("multiple") and not checkout.get("registerId"):
        raise Stop("Ask an administrator to assign you a register before opening.")
    day = checkout.get("day")
    if not day:
        last = checkout.get("closed")
        if last:
            action = _choose(ctx,"Register closed",[("last","Last closeout"),("open","Open business day")])
            if action == "last":
                return "\n".join([f"Last closeout · {last['sales']} sales"] + [
                    f"{label} · expected {_money(last['expected'][k])} · counted {_money(last['counted'][k])}"
                    f" · difference {_money(last['difference'][k])}" for k,label in METHODS.items()])
        opening = _amount(ctx, "Opening cash counted", "centavos")
        payload = {"opening":opening}
        if checkout.get("registerId"):
            payload["registerId"] = checkout["registerId"]
        return commit("open", payload, "Open register with " + _money(opening))
    expected = checkout["totals"]
    totals = " · ".join(f"{label} {_money(expected[k])}" for k,label in METHODS.items())
    options = [("cancel","Back"),("move","Cash in or out"),("close","Close register")]
    if admin:
        options.append(("check","Verify payment"))
    action = _choose(ctx, f"Register {day['date']} · {totals}", options)
    if action == "move":
        sign = _choose(ctx, "Cash movement", [("cancel","Cancel"),("in","Cash in"),("out","Cash out")])
        amount = _amount(ctx, "Amount", "centavos")
        reasons = {"Cambio":"Change", "Retiro":"Withdrawal", "Gasto":"Expense"}
        reason = _choose(ctx,"Reason", list(reasons.items()))
        delta = amount if sign == "in" else -amount
        return commit("move",{"day":day["id"],"delta":delta,"method":"cash","reason":reason},
                      f"Cash {_money(delta)} · {reasons[reason]}")
    if action == "check":
        check = _pick(ctx,"Pending payments",[c for c in checkout["checks"] if c["verified"] is None],
                      lambda c: f"{c['sale'][:8]} · {METHODS[c['method']]} {_money(c['expected'])}")
        verified = _amount(ctx, "Verified amount", "centavos")
        reference = str(_amount(ctx, "Numeric reference without leading zeros", "folio"))
        if len(reference) < 3:
            raise Stop("The reference must have at least three digits.")
        sale = next(s for s in checkout["sales"] if s["id"] == check["sale"])
        return commit("verifyPayment",{"sale":sale["id"],"method":check["method"],"version":sale["version"],
                      "closed":False,"confirm":True,"reference":reference,"amount":verified},
                      f"Verify {METHODS[check['method']]} · {sale['id'][:8]} · {_money(verified)} · reference {reference}")
    counted = {}
    for k,label in METHODS.items():
        pending = k != "cash" and _choose(ctx,label,[("pending","Unverified"),("count","Enter amount")]) == "pending"
        counted[k] = None if pending else _amount(ctx, label, "centavos")
    details = [f"{label} {_money(v)} · difference {_money(v-expected[k]) if v is not None else 'pending'}"
               for k,label in METHODS.items() for v in [counted[k]]]
    return commit("close",{"day":day["id"],"expected":expected,"counted":counted},
                  f"Close {day['date']} · expected {totals}\n" + "\n".join(details))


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
        options = [("cancel","Exit"),("read","Read ticket"),("retake","Retake page")]
        if pages < 5:
            options.append(("add","Add page"))
        mode = _choose(ctx,f"Page {slot} saved · {pages} of 5",options)
        if mode == "add":
            slot = pages + 1
            continue
        if mode == "retake":
            slot = _pick(ctx,"Page to retake",list(range(1,pages+1)),lambda n:f"Page {n}")
            continue
        reading = bound("POST","/recognize",{"id":doc["id"],"version":doc["version"]})
        if reading["kind"] == "restricted":
            raise Stop("Restricted document. No sale was created.")
        if reading["kind"] != "sale" or reading.get("repeated"):
            _choose(ctx,"Duplicate or unreadable ticket. Check the original.",
                    [("cancel","Exit"),("retake","Retake photo")])
            continue
        notes = []
        for i,line in enumerate(reading["lines"]):
            qty = _qty(line.get("piezas") or line.get("gramos"),bool(line.get("piezas")))
            notes.append(f"{i+1} · {_safe(line['nombre'])} · {qty} · {_money(line['importe'])}")
        if not notes or len(notes)>100:
            raise Stop("Review the line items in the document.")
        for overlap in reading.get("overlaps") or []:
            notes.append(f"Page {overlap['page']} · duplicate rows skipped {overlap['lines']}")
        notes.append(f"Total {_money(reading['total'])} · {pages} pages · revision {doc['version']}")
        if reading.get("reviewDate"):
            notes.append("Check the date before taking payment.")
        summary = "\n".join(notes)
        action = _choose(ctx,summary,[("cancel","Exit"),("retake","Retake photo"),("draft","Prepare draft")])
        if action == "draft":
            return commit("fromReading",{"document":doc["id"],"version":doc["version"]},
                          "Create draft without taking payment\n"+summary)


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


def historical_menu(ctx, snapshot):
    """Read-only export for a dedicated private owner gateway. No store credentials."""
    if snapshot.get("historical") is not True:
        raise Stop("This snapshot is missing the historical flag.")
    products, lots = snapshot["products"], snapshot["lots"]
    total = sum(row["grams"] for row in lots)
    heading = f"{_safe(snapshot['name'])} · HISTORICAL · Read only"
    summary = f"{len(products)} products · {len(lots)} lots · {_qty(total, False)}"
    while True:
        mode = _choose(ctx, heading + "\n" + summary,
                       [("catalog","Catalog"), ("lots","Historical lots"),
                        ("practice","Practice with sample data"), ("exit","Close")])
        if mode == "exit":
            return "Historical view closed. No changes made."
        if mode == "practice":
            return _practice(ctx)
        if mode == "catalog":
            families = sorted(set(p["family"] for p in products))
            family = _pick(ctx, heading + "\nProduct families", families, _safe)
            rows = [p for p in products if p["family"] == family]
            item = _pick(ctx, heading + "\n" + _safe(family), rows, lambda p: _safe(p["name"]))
            unit = "piece" if item["saleUnit"] == "piece" else "kg"
            price = "Price pending" if item["price"] is None else _money(item["price"]) + "/" + unit
            detail = _safe(item["name"]) + "\n" + price
        else:
            def label(row):
                return _safe(row["name"]) + " · " + _qty(row["grams"], False)
            lot = _pick(ctx, heading + "\nLotes", lots, label)
            detail = label(lot) + "\nCurrent stock unverified"
        if _choose(ctx, heading + "\n" + detail, [("home","Menu"), ("exit","Close")]) == "exit":
            return "Historical view closed. No changes made."


def register_mobile(ctx, client):
    """Keep decisions out of model tools. The diagnostic command has no side effects."""
    def probe(raw_args="", **kwargs):
        try:
            key = _choose(ctx,"Sample transaction · Reference 101 · $250.00",
                          [("cancel","Cancel"),("review","Review"),("next","Continue")])
            return f"Selection received · {key}. Identity unverified. No sales recorded."
        except Exception:
            return "No valid selection. Nothing was recorded."

    def mobile(raw_args="", *, session_id="", session_key="", platform="", source=None):
        try:
            if raw_args.strip() and not re.fullmatch(r"[a-f0-9-]{36}",raw_args.strip()):
                raise Stop("Only a receipt reference is accepted.")
            factory = getattr(client, "for_mobile", None)
            if not session_id or not callable(factory):
                raise Stop("A verified register connection is required. Try /testpos to check the controls with sample data.")
            bound = factory(session_id=session_id,session_key=session_key,platform=platform,source=source)
            if not callable(bound) or bound is client or not getattr(bound,"user_id",None) or not getattr(bound,"business_id",None):
                raise Stop("Mobile access unverified.")
            state = bound("GET","/state")
            if (state["userId"],state["businessId"]) != (bound.user_id,bound.business_id):
                raise Stop("The user or business changed.")
            if raw_args.strip():
                return _receipt(bound,raw_args.strip())
            def commit(kind,payload,summary):
                return _decide(ctx,bound,session_id,state,kind,payload,summary)
            s = state["checkout"]
            admin = state["role"] == "admin"
            action = _choose(ctx,_safe(state["profile"]["name"]),[("items","Products"),("sale","Sell"),
                                                                  ("cash","Register"),("pending","Pending")])
            if action == "items":
                p = _product(ctx,s)
                lots = _lots(s,p)
                piece = p["saleUnit"] == "piece"
                available = _qty(sum(l["pieces" if piece else "grams"] for l in lots),piece) if lots else "Needs review"
                return f"{_safe(p['name'])} · {_money(p['price'])} · available {available}"
            if action == "cash":
                return _cash(ctx,s,commit,admin)
            if action == "pending":
                d = _pick(ctx,"Pending tickets",s["drafts"],lambda d:f"{d['id'][:8]} · {_money(d['original']['total'])}")
                if d.get("requested"):
                    if not admin:
                        raise Stop("Awaiting administrator review. Resume this ticket later.")
                    index = d["pending"][0]
                    if index >= len(d["original"]["lineas"]):
                        raise Stop("Check the added line item on Desktop.")
                    line = d["original"]["lineas"][index]
                    options = [p for p in s["products"] if p["active"] and p["id"] in line["candidates"]]
                    p = next((p for p in options if p["id"] == line.get("product")),None)
                    if not p and options:
                        p = _product(ctx,{"products":options})
                    if not p or len(p["sources"]) != 1 or not line.get("precio"):
                        raise Stop("Check the product and stock source before approving.")
                    return commit("resolve",{"draft":d["id"],"index":index,"request":d["requestId"],
                                  "product":p["id"],"productVersion":p["version"],"source":p["sources"][0],
                                  "price":line["precio"],"authorizePrice":True},
                                  f"Approve only {d['id'][:8]} · line {index+1} · "
                                  f"{_safe(line['nombre'])} → {_safe(p['name'])} · "
                                  f"{_money(p['price'])} → {_money(line['precio'])}")
                return _sale(ctx,s,commit,d)
            if callable(getattr(ctx,"capture_ticket",None)):
                mode = _choose(ctx,"New ticket",[("manual","Manual sale"),("camera","Photograph ticket")])
                if mode == "camera":
                    return _camera(ctx,bound,state,commit)
            return _sale(ctx,s,commit)
        except Stop as exc:
            return str(exc)
        except Exception:
            return "Could not verify the status. Check your session and pending items."

    def practice(raw_args="", **kwargs):
        try:
            return _practice(ctx)
        except Stop as exc:
            return str(exc)
        except Exception:
            return "No selection received. Practice mode never records sales."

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
                        raise Stop("The snapshot requires a private file.")
                    snapshot = json.loads(stream.read(2_000_000))
                return historical_menu(ctx, snapshot)
            except Stop as exc:
                return str(exc)
            except Exception:
                return "Could not open the historical view."
        for name in ("commerce", "comercio"):
            ctx.register_command(name, handler=history, description="Historical catalog, lots and practice")

    for name in ("practicepos", "ensayocaja"):
        ctx.register_command(name,handler=practice,description="Practice with sample products without changing your store")
    for name in ("testpos", "pruebacaja"):
        ctx.register_command(name,handler=probe,description="Test the controls with sample data")
    for name in ("mobilepos", "cajamovil"):
        ctx.register_command(name,handler=mobile,description="Open the linked register or look up a receipt")
