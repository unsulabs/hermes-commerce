"""Local catalogue and opening balances. Never execute workbooks or access the database."""
import base64
from collections import defaultdict, deque
import csv
from datetime import date, timedelta
from decimal import Decimal
import hashlib
import io
import json
import math
from pathlib import Path
import posixpath
import re
import runpy
import threading
import time
import unicodedata
from uuid import UUID, uuid5
import xml.etree.ElementTree as ET
import zipfile
import zlib

_client = runpy.run_path(str(Path(__file__).with_name("client.py")))
request = _client["client"]
CommerceError = _client["CommerceError"]
MAX_BYTES = 2 * 1024 * 1024
MAX_ROWS = 2000
MAX_COLUMNS = 64
_lock = threading.Lock()
_calls = deque()


class Invalid(Exception):
    pass


def check(valid, why):
    if not valid:
        raise Invalid(why)


def key(value):
    decomposed = unicodedata.normalize("NFD", value)
    return " ".join("".join(c for c in decomposed if not unicodedata.category(c).startswith("M")).lower().split())


def label(value, length=120):
    value = value.strip()
    check(value and len(value.encode("utf-16-le")) <= 2 * length and key(value)
          and all(unicodedata.category(c) not in ("Cc", "Cf") for c in value),
          f"Enter a valid name of up to {length} characters.")
    return " ".join(value.split())


def _xlsx(raw, stock=False):
    # Only plain values from the first sheet. Never materialize archive paths.
    with zipfile.ZipFile(io.BytesIO(raw)) as book:
        names = book.namelist()
        check(len(names) == len(set(names)) <= 1024 and
              sum(entry.file_size for entry in book.infolist()) <= 20 * 1024 * 1024,
              "The workbook is too large or contains duplicate sheets.")

        def xml(path):
            with book.open(path) as stream:
                buf = stream.read(8 * 1024 * 1024 + 1)
            check(len(buf) <= 8 * 1024 * 1024 and b"\0" not in buf and b"<!" not in buf.upper().replace(b"<!--", b""),
                  "Unsupported XML. Save a CSV copy with plain values.")
            return ET.fromstring(buf)

        workbook = xml("xl/workbook.xml")
        sheets = workbook.findall("{*}sheets/{*}sheet")
        props = workbook.find("{*}workbookPr")
        use_1904 = props is not None and props.get("date1904") in ("true", "1")
        check(sheets and sheets[0].get("state", "visible") == "visible", "Unhide the first sheet before importing.")
        ref = next((v for k, v in sheets[0].attrib.items() if k.endswith("}id")), None)
        target = next((r.get("Target") for r in xml("xl/_rels/workbook.xml.rels")
                       if ref and r.get("Id") == ref and r.get("TargetMode", "Internal") == "Internal"), "")
        path = posixpath.normpath(posixpath.join("xl", target)).lstrip("/")
        check(path.startswith("xl/worksheets/") and path.endswith(".xml"), "Invalid first sheet.")

        def text(el):
            return "".join(t.text or "" for t in el.findall(".//{*}t"))

        shared = [text(v) for v in xml("xl/sharedStrings.xml")] if "xl/sharedStrings.xml" in names else []
        size = 0
        date_columns = None
        for number, row in enumerate(xml(path).findall("{*}sheetData/{*}row"), 1):
            cells = []
            for c in row.findall("{*}c"):
                match = re.fullmatch(r"([A-Z]{1,2})\d+", c.get("r", ""))
                check(match, "A cell has an invalid reference.")
                index = 0
                for letter in match[1]:
                    index = index * 26 + ord(letter) - 64
                check(len(cells) < index <= MAX_COLUMNS, "Check the column order and count.")
                cells.extend([""] * (index - len(cells)))
                check(c.find("{*}f") is None and c.get("t") != "e",
                      "The sheet contains formulas or errors. Paste values only before importing.")
                value = c.findtext("{*}v") or ""
                if c.get("t") == "s":
                    check(value.isdigit() and int(value) < len(shared), "Invalid Excel text.")
                    value = shared[int(value)]
                elif c.get("t") == "inlineStr":
                    value = text(c)
                elif date_columns and index in date_columns and c.get("t", "n") == "n" and re.fullmatch(r"[0-9]{1,7}(?:\.0+)?", value):
                    days = int(Decimal(value))
                    check(use_1904 or days > 60, "Check the Excel date.")
                    base = date(1904, 1, 1) if use_1904 else date(1899, 12, 30)
                    value = (base + timedelta(days=days)).isoformat()
                size += len(value)
                check(size <= MAX_BYTES, "The sheet exceeds the text limit.")
                cells[-1] = value
            if stock and date_columns is None and any(c.strip() for c in cells):
                date_columns = {i for i, value in enumerate(cells, 1) if key(value) in STOCK_HEADERS["date"]}
            yield int(row.get("r", number)), cells


def _csv(raw):
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("cp1252")
    first = next((line for line in text.splitlines() if line.strip()), "")
    delimiter = max((",", ";", "\t"), key=first.count)
    reader = csv.reader(io.StringIO(text, newline=""), delimiter=delimiter, strict=True)
    for cells in reader:
        yield reader.line_num, cells


HEADERS = {
    "name": ("nombre", "producto", "articulo", "descripcion", "nombre del producto", "name", "product", "product name", "item"),
    "group": ("grupo", "categoria", "familia", "departamento", "group", "category", "family", "department"),
    "unit": ("unidad", "unidad de venta", "medida", "unit", "sale unit"),
    "price": ("precio", "precio mxn", "precio de venta", "precio unitario", "price", "price mxn", "unit price", "selling price"),
    "kg": ("precio por kg", "precio kg", "precio/kg", "price/kg", "price per kg"),
    "piece": ("precio por pieza", "precio pieza", "precio/pieza", "price/piece", "price per piece"),
    "active": ("activo", "activa", "estado", "active"),
    "aliases": ("alias", "otros nombres", "aliases"),
    "source": ("origen", "origen de inventario", "fuente", "source", "stock source"),
}


def _price(text):
    if not text:
        return None
    amount = text.removeprefix("$").strip()
    if re.fullmatch(r"[0-9]{1,3}(,[0-9]{3})+\.[0-9]{1,2}", amount):
        amount = amount.replace(",", "")
    check(re.fullmatch(r"[0-9]{1,11}([.,][0-9]{1,2})?", amount),
          "Enter a price in pesos with up to two decimal places and no thousands separators, or leave it blank.")
    cents = int(Decimal(amount.replace(",", ".")) * 100)
    check(0 < cents <= 10**12, "Price must be positive. Leave the cell blank if unknown.")
    return cents / 100


def _parse(record, row):
    if not record.get("name"):
        present = [field for field in record if record[field]]
        check(present in (["group"], ["source"]), "Missing product name.")
        field = present[0]
        row[field] = label(record[field], 80 if field == "group" else 160)
        row.update(kind=field, name=row[field])
        return
    row.update(name=label(record["name"]), group=label(record.get("group") or "General", 80))
    if record.get("source"):
        row["source"] = label(record["source"], 160)
    unit = key(record.get("unit", ""))
    if not unit:
        choices = [k for k in ("kg", "piece") if record.get(k)]
        if not choices:
            choices = [k for k in ("kg", "piece") if k in record]
        if len(choices) == 1:
            unit = choices[0]
    if unit in ("kg", "kilo", "kilos", "kilogramo", "kilogramos", "peso", "kilogram", "kilograms"):
        row["unit"] = "kg"
    elif unit in ("pieza", "piezas", "pza", "pzas", "unidad", "unidades", "pz", "piece", "pieces", "pc", "pcs", "unit", "units"):
        row["unit"] = "piece"
        check(not row["source"], "Products sold by the piece have their own stock. Leave the source blank.")
    else:
        raise Invalid("Choose kg or piece as the unit.")
    check(not record.get("kg" if row["unit"] == "piece" else "piece") and
          not (record.get("price") and record.get(row["unit"])), "Check the unit and price columns.")
    row["price"] = _price(record.get("price") or record.get(row["unit"]))
    active = key(record.get("active", ""))
    row["active"] = active in ("", "1", "si", "activo", "activa", "true", "verdadero", "active", "yes")
    check(row["active"] or active in ("0", "no", "inactivo", "inactiva", "false", "falso", "inactive"), "Active must be yes or no.")
    aliases = [label(a) for a in record.get("aliases", "").split("|") if a.strip()]
    check(len({key(a) for a in aliases}) == len(aliases) <= 20, "Enter up to 20 distinct aliases separated by |.")
    row["aliases"] = aliases


STOCK_HEADERS = {
    "source": HEADERS["source"], "product": HEADERS["name"], "group": HEADERS["group"],
    "kg": ("kg", "kilos", "kilogramos", "peso kg", "kilograms", "weight kg"),
    "historicKg": ("kilos historicos", "kg historicos", "historical kg", "historical kilograms"),
    "pieces": ("piezas", "pieza", "pzas", "unidades", "pieces"),
    "historicPieces": ("piezas historicas", "historical pieces"),
    "date": ("fecha", "fecha de conteo", "corte", "date", "count date"),
    "location": ("ubicacion", "ubicacion registrada", "almacen", "location"),
    "condition": ("condicion", "condicion registrada", "conservacion", "condition"),
    "reference": ("referencia", "lote", "reference", "lot", "lot reference"),
}


def _stock_date(value):
    try:
        if re.fullmatch(r"[0-9]{1,2}/[0-9]{1,2}/[0-9]{4}", value):
            day, month, year = map(int, value.split("/"))
            return date(year, month, day).isoformat()
        if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T00:00:00)?", value):
            return date.fromisoformat(value[:10]).isoformat()
    except ValueError:
        pass
    raise Invalid("Enter the count date as YYYY-MM-DD or DD/MM/YYYY.")


def _parse_stock(record, row, historical):
    origin, product = record.get("source"), record.get("product")
    check(origin or product, "Enter a stock source or a product sold by the piece.")
    row.update(name=label(origin or product, 160), byProduct=not origin)
    if record.get("group"):
        row["group"] = label(record["group"], 80)
    check(not (origin and product), "Fill in either source or product, not both.")
    kg = record.get("kg") or record.get("historicKg")
    pieces = record.get("pieces") or record.get("historicPieces")
    check(bool(kg) != bool(pieces), "Enter one quantity per row in kilograms or pieces.")
    if kg:
        check(re.fullmatch(r"[0-9]{1,7}(?:[.,][0-9]{1,3})?", kg), "Enter kilograms with up to three decimal places and no thousands separators.")
        row["grams"] = int(Decimal(kg.replace(",", ".")) * 1000)
    else:
        check(re.fullmatch(r"[0-9]{1,10}(?:[.,]0+)?", pieces), "Enter a whole number of pieces without thousands separators.")
        row["pieces"] = int(Decimal(pieces.replace(",", ".")))
    check((row["grams"] or row["pieces"] or 0) <= 10**9, "Quantity exceeds the limit per lot.")
    row["date"] = _stock_date(record.get("date", ""))
    check(record.get("reference"), "Enter a lot reference.")
    row["reference"] = label(record["reference"], 160)
    condition = key(record.get("condition", ""))
    for tag, options in (
        ("ambient", ("ambiente", "temperatura ambiente", "ambient", "room temperature")),
        ("fresh", ("fresco", "fresca", "fresh")),
        ("chilled", ("refrigerado", "refrigerada", "frio", "fria", "chilled", "refrigerated")),
        ("frozen", ("congelado", "congelada", "frozen")),
        ("unknown", ("", "desconocida", "desconocido", "unknown", "unconfirmed", "pending", "pending confirmation", "sin confirmar", "pendiente")),
    ):
        if condition in options:
            row["condition"] = tag
            break
    check(row["condition"] and (row["condition"] != "unknown" or (historical and kg)),
          "Use ambient, fresh, chilled or frozen. Only historical weights can have an unknown condition.")
    location = record.get("location", "")
    pending = key(location) in ("", "unknown", "unconfirmed", "pending", "pending confirmation", "sin confirmar", "desconocida", "pendiente de confirmar", "pendiente")
    check(historical or not pending, "Confirm the physical location before importing the count.")
    row["location"] = label(location or "Pending confirmation", 160)


def rows_for(data, stock=False):
    encoded, name = data["base64"], data["name"]
    check(isinstance(encoded, str) and 0 < len(encoded) <= 4*((MAX_BYTES+2)//3), "File size must be 2 MB or less.")
    raw = base64.b64decode(encoded, validate=True)
    check(len(raw) <= MAX_BYTES and isinstance(name, str) and name.lower().endswith((".xlsx", ".csv")),
          "Choose a CSV or XLSX file up to 2 MB.")
    rows = []
    header = None
    columns = STOCK_HEADERS if stock else HEADERS
    fields = {alias: k for k in columns for alias in columns[k]}
    for number, cells in (_xlsx(raw, stock) if name.lower().endswith(".xlsx") else _csv(raw)):
        if not any(c.strip() for c in cells):
            continue
        check(len(cells) <= MAX_COLUMNS, "Use up to 64 columns.")
        if header is None:
            header = [fields.get(key(c)) for c in cells]
            known = list(filter(None, header))
            check(len(known) == len(set(known)), "Remove duplicate column headers.")
            if stock:
                check("source" in known or "product" in known, "Include a source or product column.")
                historic = {"historicKg", "historicPieces"}.intersection(known)
                current = {"kg", "pieces"}.intersection(known)
                check(historic or current, "Include a kilograms or pieces column.")
                check(not (historic and current), "Keep historical and current counts separate.")
                check(data["historical"] or not historic,
                      "Import this historical list into a historical practice store.")
            else:
                check("name" in known, "Include a name or product column.")
            continue
        check(len(rows) < MAX_ROWS, "Split the file into batches of up to 2,000 rows.")
        row = dict(row=number, name="", group="", status="create", issue="")
        if stock:
            row.update(reference="", location="", condition="", date="", grams=None, pieces=None)
        else:
            row.update(kind="product", unit="", price=None, active=True, source="", aliases=[])
        record = {k: v.strip() for k, v in zip(header, cells) if k}
        try:
            check(not any(c.strip() for c in cells[len(header):]), "Extra columns found. Check quotation marks and delimiters.")
            if stock:
                _parse_stock(record, row, data["historical"])
            else:
                _parse(record, row)
        except Invalid as e:
            row.update(status="conflict", issue=str(e))
        rows.append(row)
    check(rows, "No rows to import.")
    return rows


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def plan(rows, state):
    """Only add missing data. Never infer a stock count or rewrite an existing product."""
    namespace = UUID(state["generation"])
    checkout = state["checkout"]
    groups = {key(v["name"]): v["id"] for v in checkout["groups"]}
    sources = {key(v["name"]): v["source"] for v in checkout["origins"]}
    products = {(v["group_id"], key(v["name"])): v for v in checkout["products"]}
    seen = set()
    commands = []
    reason = "Local catalog import"

    def entity(table, kind, name, number):
        if not name:
            return None
        k = key(name)
        if k not in table:
            table[k] = str(uuid5(namespace, canonical([kind, k])))
            commands.append((number, kind + ".create", {"id": table[k], "name": name}, {}))
        return table[k]

    for row in rows:
        if row["status"] == "conflict":
            continue
        n, name = row["row"], row["name"]
        unique = row["kind"], key(row["group"]), key(name)
        if unique in seen:
            row.update(status="conflict", issue="Duplicate row in file.")
            continue
        seen.add(unique)
        before = len(commands)
        group = entity(groups, "group", row["group"], n)
        source = entity(sources, "source", row["source"], n)
        if row["kind"] != "product":
            if before == len(commands):
                row["status"] = "existing"
            continue
        product = products.get((group, key(name)))
        identifier = str(uuid5(namespace, canonical(["product", group, key(name)])))
        piece = row["unit"] == "piece"
        cents = None if row["price"] is None else int(Decimal(str(row["price"])) * 100)
        if product:
            if (product["active"] != row["active"] or product["price"] != cents
                    or product["saleUnit"] != row["unit"]
                    or sorted(map(key, product["aliases"])) != sorted(map(key, row["aliases"]))):
                row.update(status="conflict", issue="A record with different details already exists. Review it under Products.")
                continue
            # A weight item can have an inferred source even before an explicit link.
            if not source or (product["binding_version"] > 1 and product["sources"] == [source]):
                row["status"] = "existing"
                continue
            if product["id"] != identifier or product["version"] != 1 or product["binding_version"] != 1:
                row.update(status="conflict", issue="Check the existing product's stock source.")
                continue
        else:
            amount = None if cents is None else str(cents)
            payload = dict(id=identifier, groupId=group, name=name, active=row["active"],
                           aliases=row["aliases"], reason=reason, saleUnit=row["unit"],
                           priceCentsPerKg=None if piece else amount, priceCentsPerPiece=amount if piece else None)
            commands.append((n, "product.create", payload, {}))
        if source:
            commands.append((n, "product.bind-sources",
                             dict(productId=identifier, sourceIds=[source], reason=reason), {"binding": 1}))
    items = [r for r in rows if r["kind"] == "product"]
    active = [r for r in items if r["active"]]
    summary = dict(total=len(rows), products=len(items), inactive=len(items)-len(active),
                   groups=len({key(r["group"]) for r in rows if r["group"]}),
                   sources=len({key(r["source"]) for r in rows if r["source"]}),
                   create=sum(r["status"] == "create" for r in rows),
                   existing=sum(r["status"] == "existing" for r in rows),
                   conflicts=sum(r["status"] == "conflict" for r in rows),
                   missingPrice=sum(r["price"] is None for r in active),
                   missingSource=sum(r["unit"] == "kg" and not r["source"] for r in active))
    return commands, summary


def stock_plan(rows, state, historical):
    """One immutable opening per source or piece product, including all its lots."""
    inv = state["inventory"]
    namespace = UUID(state["generation"])
    sources = {key(s["name"]): s for s in inv["sources"]}
    locations = {key(p["name"]): p["id"] for p in inv["locations"]}
    opened = {s["sourceId"]: s for s in inv["openings"]}
    opened_pieces = {p["productId"]: p for p in inv["pieceOpenings"]}
    counted = {p["id"] for p in inv["counted"] if p["opened"]}
    original = defaultdict(list)
    for lot in inv["lots"]:
        if lot["origin"] == "opening":
            original[lot["sourceId"]].append(lot)
    products = defaultdict(list)
    for product in state["checkout"]["products"]:
        products[(product["saleUnit"], key(product["name"]))].append(product)
    batches = defaultdict(list)
    bindings, commands, targets = {}, [], defaultdict(set)
    reason = "Historical stock import" if historical else "Opening count import"

    def identifier(*parts):
        return str(uuid5(namespace, canonical(parts)))

    def issue(batch, message):
        for row in batch:
            row.update(status="conflict", issue=message)

    for row in rows:
        if row["status"] == "conflict":
            continue
        number = row["row"]
        piece = row["pieces"] is not None
        name = key(row["name"])
        product = None
        if piece or row["byProduct"]:
            candidates = [p for p in products["piece" if piece else "kg", name] if p["active"]
                          and (not row["group"] or key(p["family"]) == key(row["group"]))]
            if len(candidates) != 1:
                issue([row], "Specify a group to distinguish products." if candidates else
                      "Check the active product and its unit in the catalog.")
                continue
            product = candidates[0]
        if piece:
            batches[True, product["id"]].append((row, product))
            continue
        if product and product["sources"] and (
                name not in sources or product["sources"] != [sources[name]["id"]]):
            issue([row], "Enter the shared stock name in the source column and count it only once.")
            continue
        if name not in sources:
            source_id = identifier("source", name)
            sources[name] = dict(id=source_id, version=1, openingDocumented=False)
            commands.append((number, "source.create", dict(id=source_id, name=row["name"]), {}))
        entity = sources[name]
        source_id = entity["id"]
        if product and not product["sources"]:
            if product["binding_version"] != 1 or entity["openingDocumented"]:
                issue([row], "Check the previous stock source under Products before importing.")
                continue
            bindings[product["id"]] = (number, "product.bind-sources",
                dict(productId=product["id"], sourceIds=[source_id], reason=reason), {"binding": 1})
        if product:
            targets[source_id].add(product["id"])
        batches[False, source_id].append((row, entity))

    commands.extend(bindings.values())
    for (piece, uid), group in batches.items():
        batch = [r for r, _ in group]
        first, entity = group[0]
        number, stamp, ref = first["row"], first["date"], first["reference"]
        if not piece and len(targets[uid]) > 1:
            issue(batch, "Products have the same name. Create separate stock sources or specify one shared source.")
            continue
        if len(batch) > 100 or any(r["date"] != stamp for r in batch):
            issue(batch, "Use one count date and up to 100 lots per source.")
            continue
        if piece:
            if any(r["reference"] != ref for r in batch):
                issue(batch, "Use one count reference per product sold by the piece.")
                continue
            distinct = {(key(r["location"]), r["condition"]) for r in batch}
        else:
            distinct = {key(r["reference"]) for r in batch}
        if len(distinct) != len(batch):
            issue(batch, "Combine pieces with the same location and condition into one row." if piece else
                  "Duplicate lot reference for this source.")
            continue
        lines = []
        for row in batch:
            place = key(row["location"])
            if place not in locations:
                locations[place] = identifier("location", place)
                commands.append((row["row"], "location.create", dict(id=locations[place], name=row["location"]), {}))
            line = dict(locationId=locations[place], condition=row["condition"])
            if piece:
                line.update(pieces=row["pieces"])
            else:
                line.update(id=identifier("lot", uid, key(row["reference"])),
                            reference=row["reference"], grams=str(row["grams"]))
            lines.append(line)

        if piece:
            if uid not in counted and uid not in opened_pieces:
                payload = dict(productId=uid, date=stamp, reference=ref, reason=reason, lines=lines)
                commands.append((number, "piece.opening", payload,
                                 {"product": entity["version"], "profile": state["revision"]}))
                continue
            old = opened_pieces.get(uid)
            same = old and old["reference"] == ref and old["date"] == stamp and (
                sorted(map(canonical, old["lines"])) == sorted(map(canonical, lines)))
        else:
            if not entity["openingDocumented"]:
                payload = dict(sourceId=uid, observedOn=stamp, reference=ref, reason=reason, lines=lines)
                commands.append((number, "inventory.opening", payload,
                                 {"source": entity["version"], "profile": state["revision"]}))
                continue
            old = opened.get(uid)
            # Compare original received quantities, never today's available balance.
            same = old and old["observedOn"] == stamp and sorted(
                (l["id"], l["reference"], l["receivedGrams"], l["originalCondition"], l["locationId"])
                for l in original[uid]) == sorted(
                (l["id"], l["reference"], l["grams"], l["condition"], l["locationId"]) for l in lines)
        if same:
            for r in batch:
                r["status"] = "existing"
        else:
            issue(batch, "A different opening balance exists. Check the count under Stock movements.")

    summary = dict(total=len(rows), sources=len(batches),
                   create=sum(r["status"] == "create" for r in rows),
                   existing=sum(r["status"] == "existing" for r in rows),
                   conflicts=sum(r["status"] == "conflict" for r in rows),
                   grams=sum(r["grams"] or 0 for r in rows),
                   pieces=sum(r["pieces"] or 0 for r in rows),
                   unknown=sum(r["condition"] == "unknown" for r in rows))
    return commands, summary


def _remaining():
    # Leave 120 requests per minute to the UI's event polling and the operator.
    now = time.monotonic()
    while _calls and now - _calls[0] >= 61:
        _calls.popleft()
    return 180 - len(_calls)


def _call(*args):
    _calls.append(time.monotonic())
    return request(*args)


def _more(remaining, delay=0):
    return dict(ok=True, done=False, remaining=remaining, retryAfter=delay,
                message="Importing in batches. Saved data is preserved.")


def _apply(commands, state, digest):
    end = time.monotonic() + 6
    for index, (number, kind, payload, versions) in enumerate(commands):
        left = len(commands) - index
        if _remaining() < 4:
            return _more(left, 61)
        if index == 24 or time.monotonic() >= end:
            return _more(left)
        # Reuse interrupted proposals, but do not get stuck on an expired 10-minute draft.
        operation = str(uuid5(UUID(state["generation"]), canonical(
            [digest, kind, payload, versions, int(time.time()) // 300])))
        body = dict(type=kind, payload=payload, expectedVersions=versions,
                    operationId=operation, generation=state["generation"])
        try:
            draft = _call("POST", "/prepare", body)
            check(draft["summary"] == kind + " · " + canonical(payload), "Review the proposal again.")
            receipt = _call("POST", "/confirm", {"id": draft["id"]})
            result = receipt["result"]
            if kind == "piece.opening":
                check(result["id"] == operation and result["productId"] == payload["productId"]
                      and result["lines"] == payload["lines"], "Check the receipt for the piece count.")
            elif kind == "inventory.opening":
                check(result["id"] == payload["sourceId"] and result["lots"] == len(payload["lines"]),
                      "Check the receipt for the lots.")
            else:
                check(result["id"] == payload.get("id", payload.get("productId")),
                      "Check the reference before continuing.")
        except CommerceError as exc:
            if exc.status == 429:
                return _more(left, 61)
            if str(exc) in ("SOURCE", "OWN_STOCK"):
                raise Invalid(f"Row {number}. Check that the stock source fits the business type. "
                          "Saved data is preserved.") from None
            raise Invalid(f"Row {number}. Could not verify the record. Review the file again "
                          "to resume without duplicating saved data.") from None
    return dict(ok=True, done=True, remaining=0, retryAfter=0,
                message="Import verified. Check pending items before continuing.")


def run(action, data):
    """Called by the local owner's panel. No paths, commands or IDs supplied by the workbook."""
    try:
        stock = action in ("stock-preview", "stock-apply")
        check((stock or action in ("preview", "apply")) and isinstance(data, dict), "Choose a file.")
        if stock:
            check(isinstance(data.get("historical"), bool), "Choose current count or historical practice.")
        rows = rows_for(data, stock)
        with _lock:
            if _remaining() < 1:
                if action.endswith("apply"):
                    return _more(len(rows), 61)
                raise Invalid("Wait one minute before previewing again.")
            state = _call("GET", "/state")
            check(state["role"] == "admin", "Only administrators can import data.")
            scope = [state["businessId"], state["generation"], state["userId"], rows]
            if stock:
                historical = data["historical"]
                check(state["profile"].get("historical", False) is historical,
                      "Enable and save historical practice in the first step before importing." if historical else
                      "This store uses historical data. Import current counts into an active store.")
                scope.extend(["stock", historical, state["revision"]])
            digest = hashlib.sha256(canonical(scope).encode()).hexdigest()
            commands, summary = stock_plan(rows, state, historical) if stock else plan(rows, state)
            if action.endswith("preview"):
                message = ("Correct the marked rows before importing." if summary["conflicts"] else
                           "Review opening counts by source. Existing balances are preserved." if stock else
                           "Review the records. Importing will preserve existing stock and prices.")
                return dict(ok=True, digest=digest, rows=rows, summary=summary, message=message)
            check(data.get("digest") == digest, "The file or store changed. Review the list again.")
            check(not summary["conflicts"], "Resolve conflicts in the list before continuing.")
            return _apply(commands, state, digest)
    except Invalid as exc:
        return {"ok": False, "message": str(exc)}
    except CommerceError as exc:
        if exc.status == 429 and action in ("apply", "stock-apply"):
            return _more(len(rows), 61)
        return {"ok": False, "message": "Check your store connection and preview the list again."}
    except (ValueError, OSError, KeyError, TypeError, IndexError, OverflowError, RuntimeError,
            ET.ParseError, csv.Error, zipfile.BadZipFile, zlib.error):
        return {"ok": False, "message": "Could not read the list. Use CSV or XLSX with plain values."}
