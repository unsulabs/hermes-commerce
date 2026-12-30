"""Run a disposable, authenticated store next to a lab. Never copy business data."""
from pathlib import Path
from uuid import uuid4
from datetime import datetime, timezone
import hashlib
import json
import os
import runpy
import shutil
import subprocess
import tempfile


def uid():
    return str(uuid4())


def check(ok, message):
    if not ok:
        raise RuntimeError(message)


def ticket(engine):
    # Render a synthetic document through the engine's private sharp dependency.
    source = """
const sharp=require('sharp')
const rows=['SALE 042','GROUND COFFEE 0.750 KG 240.00 180.00','FILTERS 2 PCS 35.00 70.00','TOTAL 250.00']
const svg='<svg width="1300" height="400"><rect width="1300" height="400" fill="white"/>'+
 rows.map((line,i)=>'<text x="36" y="'+(70+i*86)+'" font-size="55" font-family="monospace">'+line+'</text>').join('')+'</svg>'
sharp(Buffer.from(svg)).png().toBuffer().then(buffer=>process.stdout.write(buffer.toString('base64')))
"""
    return subprocess.check_output(["node","--require","./scripts/offline.cjs","-e",source],cwd=engine,text=True,
                                    env=dict(PATH=os.environ["PATH"],HOME=str(engine.parents[1]/"home")))


def evidence(call, root, connection, service, state):
    engine = root / "engines" / state["Version"]
    profile = root / "home/.hermes/profiles/comercio/comercio.json"
    initial = call(connection,"state")
    generation = initial["generation"]
    def api(route, data=None):
        return call(connection, route, data)
    def prepare(kind, payload, versions=None, operation=None):
        item = api("prepare",dict(type=kind,payload=payload,expectedVersions=versions or {},
                                   operationId=operation or uid(),generation=generation))
        return dict(id=item["id"])
    def execute(*args):
        return api("confirm",prepare(*args))["result"]

    group, location, piece, date = uid(), uid(), uid(), "2026-12-01"
    execute("group.create",dict(id=group,name="Practice store"))
    execute("location.create",dict(id=location,name="Counter"))
    execute("product.create",dict(id=piece,name="Filters",saleUnit="piece",groupId=group,
        priceCentsPerPiece="3500",priceCentsPerKg=None,active=True,aliases=[],reason="Trial"))
    execute("piece.opening",dict(productId=piece,reference="I1",date=date,reason="Trial",
        lines=[dict(locationId=location,pieces=18,condition="ambient")]),dict(product=1))
    supplier = execute("supplier.save",dict(name="Practice supplier"))["id"]
    execute("purchase.receive",dict(supplier=supplier,date=date,reference="C1",total=100000,
        lines=[dict(grams=12000,location=location,presentation="bulk",species="otro",condition="ambient",cost=100000,
           source=None,newSource=dict(name="Ground coffee",zeroBefore=True),newProduct=dict(name="Ground coffee",group=group,price=24000))]),
        {"supplier":1,group:1})
    day = execute("open",dict(opening=50000))["day"]
    doc, sale = uid(), uid()
    image = ticket(engine)
    captured = api("capture",dict(id=doc,operationId=uid(),generation=generation,mime="image/png",data=image,purpose="sale"))
    basket = api("state")["checkout"]
    lines = []
    for p in basket["products"]:
        lot = next(x for x in basket["stock"] if x["source"]==p["sources"][0])
        field = "pieces" if p["id"]==piece else "grams"
        lines.append(dict(product=p["id"],price=p["price"],productVersion=p["version"],bindingVersion=p["binding_version"],
            before=lot[field],snapshot=[[lot["lot"],lot["location_id"],lot["version"]]],
            **{field:2 if field=="pieces" else 750}))
    pay = prepare("sale",dict(day=day,lines=lines,manual=True,draft=None,document=doc,revision=captured["version"],
        dateReviewed=True,confirm=True,reviewTotal=25000,cash=10000,received=10000,netCash=10000,
        cashEntry=dict(net=10000,received=10000,change=0,delta=0),card=0,transfer=15000),{},sale)
    preview = api("simulate",pay)
    check(preview["impact"]["total"]==25000 and not api("state")["checkout"]["sales"],"Incorrect preview")
    print("042 · Ground coffee $180 + filters $70. Total $250. Practice only, no real charges.",flush=True)
    api("confirm",pay)  # Discard the response to exercise receipt recovery.
    receipt = api("operations/"+sale)
    check(api("confirm",pay)==receipt,"Receipt changed on retry")
    now = api("state")["checkout"]
    check(len(now["sales"])==1 and now["totals"]==dict(cash=60000,card=0,transfer=15000),"Duplicate payment")
    close = execute("close",dict(day=day,expected=now["totals"],counted=dict(cash=60000,card=None,transfer=None)))
    check(close["difference"]["cash"]==0 and any(x["method"]=="transfer" and x["expected"]==15000 and
        x["verified"] is None for x in close["checks"]),"Unreconciled close")
    service("maintenance")
    conf = dict(root=str(root), instance=state["ID"])
    def recover(action):
        file = root / "review.json"
        file.write_text(json.dumps(conf))
        result = subprocess.check_output(["node","--require","./scripts/offline.cjs","apps/api/dist/commerce-recovery.js",
                                           action,file],cwd=engine,env=dict(PATH=os.environ["PATH"], HOME=str(root/"home"),
                                                                         HC_PG_BIN=os.environ["HC_PG_BIN"]))
        return json.loads(result)
    snapshot = recover("snapshot")
    summary = snapshot["summary"]
    check(summary["grams"]=="11250" and summary["pieces"]=="16" and summary["sales"]==1 and
          summary["images"]==1 and summary["closedCash"]=="60000","Incorrect balances")
    conf.update(id=snapshot["id"],expectedDigest=snapshot["expectedDigest"],incident="Practice 042")
    restored = recover("restore")
    check(restored["summary"]==summary and restored["generation"]!=generation,"Incorrect restore")
    conf.update(name=restored["name"],generation=restored["generation"],adminId=initial["userId"],
                reference="Synthetic practice reconciliation record 042",prepareActivation=True)
    recover("acknowledge")
    service("activate-recovery")
    call(connection,"state",expected=401)
    new = json.loads(profile.read_text())
    check(call(new,"operations/"+sale)==receipt and call(new,"documents/"+doc)["data"]==image,
          "Could not recover receipt or image")
    return dict(ensayo="042",comprobado=datetime.now(timezone.utc).isoformat(),version=state["Version"],
        ventas=summary["sales"],gramos=int(summary["grams"]),paquetes=int(summary["pieces"]),totalCentavos=25000,
        efectivoCentavos=int(summary["closedCash"]),transferenciaPendienteCentavos=15000,
        diferenciaEfectivoCentavos=close["difference"]["cash"],folio=sale,
        reciboSHA256=hashlib.sha256(json.dumps(receipt,sort_keys=True).encode()).hexdigest(),
        reintentoSinDuplicar=True,originalRecuperado=True,reciboRecuperado=True)


def run(base, root, cli):
    call = runpy.run_path("smoke.py")["call"]
    current = json.loads((root/"state.json").read_text())
    check(current["Phase"]=="running" and current["Profile"]=="comercio","Start the lab first.")
    original = json.loads((root/"home/.hermes/profiles/comercio/comercio.json").read_text())
    check(original["url"]=="http://127.0.0.1:"+str(current["Port"]),"Unexpected destination")
    def status():
        source = call(original,"state")
        return {k:source[k] for k in ("businessId","generation","revision","cursor","checkout")}
    before = status()
    work = Path(tempfile.mkdtemp(dir="/tmp",prefix="hc-practica-")).resolve()
    target = work/"hc-lab-042"
    common = ["--root",target]
    version = current["Version"]
    def service(action):
        subprocess.run([cli,action,*common,"--instance",state["ID"]],check=True,stdout=subprocess.DEVNULL)
    try:
        subprocess.run([cli,"install",*common,"--engine",root/"engines"/version,"--version",version,
                        "--pub",root/"editor.pub","--bundle",root/"versions"/version],check=True,stdout=subprocess.DEVNULL)
        state = json.loads((target/"state.json").read_text())
        conn = json.loads((target/"home/.hermes/profiles/comercio/comercio.json").read_text())
        check(conn["url"]!=original["url"] and conn["token"]!=original["token"] and
              call(conn,"state")["businessId"]!=before["businessId"],"Practice store was not isolated")
        result = evidence(call,target,conn,service,state)
    finally:
        if (target/"state.json").exists():
            state = json.loads((target/"state.json").read_text())
            if state["Phase"] in ("maintenance","cutover"):
                service("resume-service")
            service("stop")
        if (target/"pgdata/postmaster.pid").exists() or (target/"socket/api.ctl").exists():
            raise RuntimeError(f"Verify shutdown of {target}")
        shutil.rmtree(work)
    check(status()==before,"Store changed during practice. Review its activity.")
    result["tiendaSinCambios"]=True
    report = base/("ensayo-042-"+uid()+".json")
    with report.open("x") as output:
        json.dump(result,output,indent=2,ensure_ascii=False)
        output.flush()
        os.fsync(output.fileno())
    print("One sale. 11.250 kg and 16 packs left. Cash $600, variance $0 and a $150 transfer to verify.")
    print("Receipt and image recovered. Store unchanged. Report saved in",report)
