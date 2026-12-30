"""Model tools can query and propose. Confirmation is exclusive to the UI."""
import json
import os
from uuid import UUID, uuid4
from datetime import date
from pathlib import Path

from .client import CommerceError, client
from .contract import COMMANDS, PROTOCOL, validate

MODEL_COMMANDS = [k for k in COMMANDS if not k.startswith(("operator.", "register.", "customer."))]
PROCEDURES = "alta catalogo apertura recepcion inventario produccion venta verificacion cierre informes recuperacion pedidos".split()


def guide(args):
    from hermes_constants import get_hermes_home
    name = args["tema"]
    if name not in PROCEDURES:
        raise ValueError("UNKNOWN_PROCEDURE")
    root = Path(get_hermes_home()) / "skills"
    directory = root / ("comercio-"+name)
    path = directory / "SKILL.md"
    if root.is_symlink() or directory.is_symlink() or path.is_symlink() or not path.is_file():
        raise CommerceError("GUIDE_UNAVAILABLE")
    return {"procedimiento": path.read_text(encoding="utf-8")[:4000]}


def summary(args):
    state = client("GET", "/state")
    day = state["checkout"].get("day")
    return {"negocio": state["profile"], "revision": state["revision"],
            "alta": state.get("onboarding") if state["role"] == "admin" else None,
            "preferencias": state.get("preferences"),
            "rol": state["role"], "jornada": day["id"] if day else None,
            "productos": [{k: p.get(k) for k in ("id","name","saleUnit","version","priceCentsPerKg","priceCentsPerPiece")}
                           for p in state["catalog"]["products"][:50]]}


def manual_sale(checkout, payload):
    """Resolve IDs, lots, prices and change from the same checkout snapshot as the panel."""
    from .quote import Stop, _quote
    day = checkout.get("day")
    if not day or day["today"] != day["date"]:
        raise CommerceError("CHECK_OPEN_DAY")
    if set(payload) != {"items","cash","card","transfer","received"}:
        raise ValueError("INCOMPLETE_SALE")
    items = payload["items"]
    if not isinstance(items,list) or not 1 <= len(items) <= 100:
        raise ValueError("INVALID_LINES")
    by_id = {p["id"]:p for p in checkout["products"] if p["active"]}
    rows=[]
    for item in items:
        if not isinstance(item,dict) or item.get("product") not in by_id:
            raise CommerceError("UNKNOWN_PRODUCT")
        product=by_id[item["product"]]
        field="pieces" if product["saleUnit"]=="piece" else "grams"
        if set(item)!={"product","version",field} or type(item["version"]) is not int:
            raise ValueError("INVALID_UNIT")
        if item["version"]!=product["version"]:
            raise CommerceError("STALE")
        rows.append((product,item[field],None,product["price"]))
    try:
        lines,total,_=_quote(checkout,rows)
    except Stop:
        raise CommerceError("REVIEW_STOCK_PRICE_AND_QUANTITY") from None
    cash,card,transfer,received=(payload[k] for k in ("cash","card","transfer","received"))
    if (any(type(n) is not int or not 0<=n<=1_000_000_000 for n in (cash,card,transfer,received))
            or cash+card+transfer!=total or received<cash or (received and not cash)):
        raise CommerceError("REVIEW_PAYMENT")
    return dict(day=day["id"],manual=True,draft=None,reviewVersion=0,confirm=True,
                lines=lines,reviewTotal=total,cash=cash,card=card,transfer=transfer,
                received=received,netCash=cash,netCard=card,roundingConfirmed=False,
                cashEntry=dict(received=received,net=cash,change=received-cash,delta=0) if cash else None)


def propose(args):
    if args["type"] not in MODEL_COMMANDS:
        raise CommerceError("PANEL_REQUIRED", 403)
    state = client("GET", "/state")
    if state.get("protocol") != PROTOCOL:
        raise CommerceError("CONTRACT_MISMATCH")
    operation = str(UUID(args["operationId"])) if args.get("operationId") else str(uuid4())
    payload = args["payload"]
    compact = args["type"] == "sale" and "items" in payload
    if compact:
        payload = manual_sale(state["checkout"],payload)
    if args["type"] == "onboarding.save":
        if not isinstance(payload, dict) or state["role"] != "admin":
            raise CommerceError("ADMIN_REQUIRED",403)
        payload = {**payload, "source":"chat"}
    data = client("POST", "/prepare", validate({
        "operationId": operation, "generation": state["generation"], "type": args["type"],
        "payload": payload, "expectedVersions": args.get("expectedVersions", {})}))
    if compact:
        data = {"id":data["id"],"totalCentavos":payload["reviewTotal"],"cambioCentavos":(payload["cashEntry"] or {}).get("change",0)}
    return {"status":"unconfirmed", "estado":"sin confirmar", "operationId": operation,
            "vista": '::comercio{id="' + str(UUID(data["id"])) + '"}', **data}


def receipt(args):
    result = client("GET", "/operations/" + str(UUID(args["operationId"])))
    if result.get("pending") is True and "result" not in result:
        return {"registrado":False, "status":"no confirmed record", "estado":"sin registro confirmado", "operationId":args["operationId"],
                "efectos":{}}
    if not isinstance(result.get("result"),dict):
        raise CommerceError("RECEIPT_UNAVAILABLE")
    money = ("opening","total","change","cash","card","transfer","received","balance","amount")
    fields = money + ("revision","pieces","grams","lossGrams","version")
    effects = {k:v for k,v in result["result"].items() if k in fields and type(v) is int}
    # Format with integers; the model should never have to guess or convert units.
    pesos = {k:f"{'-' if v < 0 else ''}${abs(v)//100}.{abs(v)%100:02d}"
             for k,v in effects.items() if k in money}
    return {"registrado":True, "status":"recorded", "estado":"registrado", "operationId":args["operationId"],
            "efectos":effects, "moneda":"MXN", "unidadImportesDeEfectos":"centavos", "pesosMXN":pesos}


def simulate(args):
    return client("POST","/simulate",{"id":str(UUID(args["id"]))})


def pending(args):
    info = client("GET", "/inbox")
    for item in info["drafts"]:
        item["vista"] = '::comercio{id="' + str(UUID(item["id"])) + '"}'
    return info


def report(args):
    start, end = date.fromisoformat(args["desde"]), date.fromisoformat(args["hasta"])
    if start > end or (end-start).days > 365:
        raise ValueError("INVALID_RANGE")
    data = client("GET", "/query/reports", query={"from":start.isoformat(), "to":end.isoformat()})
    return {"unidades":"MXN cents, grams and pieces","fuente":"Commerce report",
            **{k:data[k] for k in ("from","to","gross","adjustment","total","grams","pieces","currentDebt","historicalDebt")}}


def inventory(args):
    text = args["producto"].strip().casefold()
    if not text or len(text)>100:
        raise ValueError("INVALID_PRODUCT")
    data = client("GET", "/state")["checkout"]
    matches = [p for p in data["products"] if p["active"] and text in p["name"].casefold()]
    results = []
    for p in matches[:20]:
        lots = [{k:l.get(k) for k in ("lot","grams","pieces","location","version","condition")}
                for l in data["stock"] if l["source"] in p["sources"]]
        results.append({"id":p["id"],"nombre":p["name"],"unidad":p["saleUnit"],
                        "precioCentavos":p["price"],"origenes":p["sources"],"lotes":lots[:30],
                        "masLotes":len(lots)>30,"version":p["version"]})
    return {"coincidencias":len(matches),"productos":results,
            "nota":"Count shared lots only once. If no lots are visible, verify the balance before reporting it."}


def safe(fn, properties, required):
    def handle(args, **kwargs):
        try:
            from gateway.session_context import get_session_env
            surfaces = (os.getenv("HERMES_PLATFORM",""),get_session_env("HERMES_SESSION_PLATFORM"),
                        get_session_env("HERMES_SESSION_SOURCE"))
            # A shared gateway never borrows this profile's local operator.
            if any(surface and surface.lower() not in {"cli","tui","desktop","local"} for surface in surfaces):
                raise CommerceError("LOCAL_PROFILE_ONLY",403)
            if not isinstance(args,dict) or not set(required) <= args.keys() <= properties.keys():
                raise ValueError("INVALID_FIELDS")
            for key,value in args.items():
                field = properties[key]
                if field["type"] == "object":
                    if not isinstance(value,dict):
                        raise ValueError("INVALID_OBJECT")
                elif not isinstance(value,str):
                    raise ValueError("INVALID_STRING")
                if field.get("format") == "uuid" and str(UUID(value)) != value:
                    raise ValueError("INVALID_UUID")
                if field.get("format") == "date" and date.fromisoformat(value).isoformat() != value:
                    raise ValueError("INVALID_DATE")
            return json.dumps(fn(args), ensure_ascii=False, allow_nan=False)
        except CommerceError as exc:
            return json.dumps({"error": str(exc)})
        except (ValueError, KeyError, TypeError, AttributeError):
            return json.dumps({"error": "INVALID_ARGUMENTS"})
    return handle


def register(ctx):
    definitions = [
        ("comercio_guia","Read an installed Commerce procedure to guide the user through a task.",guide,
         {"tema":{"type":"string","enum":PROCEDURES}},["tema"]),
        ("comercio_resumen", "Get the business type, revision, current business day and first catalog page.", summary, {}, []),
        ("comercio_proponer", "Prepare a change without applying it. Show the preview for human approval.", propose,
         {"type": {"type":"string","enum":MODEL_COMMANDS}, "payload":{"type":"object"}, "operationId":{"type":"string","format":"uuid"},
          "expectedVersions":{"type":"object","additionalProperties":{"type":"integer","minimum":1}}}, ["type","payload"]),
        ("comercio_pendientes", "List your drafts, undelivered alerts and the number of overdue reminders.",pending,{},[]),
        ("comercio_simular", "Check a draft without applying it. Results may change before confirmation.",simulate,
         {"id":{"type":"string","format":"uuid"}},["id"]),
        ("comercio_existencias", "Find products by name and list lots by unit and location.",inventory,
         {"producto":{"type":"string"}},["producto"]),
        ("comercio_informe", "Get sales and debt totals for a local date range.",report,
         {"desde":{"type":"string","format":"date"},"hasta":{"type":"string","format":"date"}},["desde","hasta"]),
        ("comercio_recibo", "Verify the receipt reference. Show pesosMXN.total and pesosMXN.change as supplied. Amounts in efectos are in cents.", receipt,
         {"operationId":{"type":"string","format":"uuid"}}, ["operationId"])]
    for name, description, fn, properties, required in definitions:
        ctx.register_tool(name=name, toolset="hermes_comercio", handler=safe(fn,properties,required), default_platforms=("cli","desktop","tui"),
                          schema={"name":name, "description":description,
                                  "parameters":{"type":"object","properties":properties,
                                                "required":required,"additionalProperties":False}})
    if os.environ.get("HC_DESKTOP") != "1" and not (Path(__file__).resolve().parents[2] / "native-desktop.json").is_file():
        from .mobile import register_mobile
        register_mobile(ctx, client)
