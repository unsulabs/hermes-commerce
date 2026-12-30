"""Routes mounted by the authenticated Hermes Desktop backend."""
import json
import os
import runpy
import subprocess
import sys
from ipaddress import ip_address
from pathlib import Path
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

_transport = runpy.run_path(str(Path(__file__).resolve().parents[1] / "client.py"))
_import_path = Path(__file__).resolve().parents[1] / "catalog_import.py"
_catalog = runpy.run_path(str(_import_path))["run"] if _import_path.is_file() else None
router = APIRouter()


def native_care(body):
    """Run only the installed owner's maintenance actions in a clean process."""
    from hermes_constants import get_hermes_home
    profile = Path(get_hermes_home()).resolve()
    if (profile.name != "comercio" or profile != Path(__file__).resolve().parents[3]
            or body.get("action") not in ("status","snapshot","enable","pause","resume",
                                           "alerts-on","alerts-off","alerts-read")
            or not isinstance(body.get("data",{}), dict)):
        return JSONResponse(status_code=403, content={"error":"LOCAL_PROFILE_ONLY"})
    try:
        state = _transport["client"]("GET","/state")
        if state.get("role") != "admin":
            return JSONResponse(status_code=403, content={"error":"FORBIDDEN"})
        cfg = profile/"native-care.json"
        st = cfg.lstat()
        if st.st_uid != os.getuid() or st.st_mode & 0o077 or cfg.is_symlink():
            raise ValueError
        config = json.loads(cfg.read_bytes())
        base = Path(config["base"])
        if (not base.is_absolute() or base.resolve()!=base or
                (base/"hc-desktop"/"home"/".hermes/profiles/comercio/comercio.json").read_bytes()
                != (profile/"comercio.json").read_bytes()):
            raise ValueError
        env = {k:config["env"][k] for k in ("PATH","HC_PG_BIN","HC_HERMES_SRC","HC_HERMES_PY")}
        env["HOME"] = str(Path.home())
        command = """import json,os,runpy,sys
from pathlib import Path
os.umask(0o077)
action,data=json.load(sys.stdin)
result=runpy.run_path('native_care.py')['run'](Path(sys.argv[1]),action,data)
print(json.dumps(result))
"""
        result = subprocess.run([sys.executable,"-IB","-c",command,str(base)],
            cwd=profile/"care", env=env, capture_output=True, check=True, timeout=160,
            input=json.dumps([body["action"],body.get("data",{})]).encode())
        return json.loads(result.stdout)
    except (KeyError, ValueError, OSError, TypeError, subprocess.SubprocessError, _transport["CommerceError"]):
        return {"ok":False,"message":"Check your connection and backup status before trying again."}


def forward(request, method, path, body=None, query=None):
    try:
        allowed = request.client and ip_address(request.client.host).is_loopback
    except ValueError:
        allowed = False
    if (not allowed or request.headers.get("sec-fetch-site") == "cross-site"
        or "forwarded" in request.headers or "x-forwarded-for" in request.headers):
        return JSONResponse(status_code=403, content={"error": "LOCAL_PROFILE_ONLY"})
    if method == "POST" and path == "/native-care":
        return native_care(body)
    if method == "POST" and path == "/catalog-import":
        action, data = body.get("action"), body.get("data")
        if not _catalog or action not in ("preview", "apply", "stock-preview", "stock-apply") or not isinstance(data, dict):
            return JSONResponse(status_code=400, content={"error":"INVALID_REQUEST"})
        return _catalog(action, data)
    try:
        return _transport["client"](method, path, body, query)
    except _transport["CommerceError"] as exc:
        return JSONResponse(status_code=exc.status, content={"error": str(exc)})


@router.get("/{route:path}")
def read(route: str, request: Request):
    return forward(request, "GET", "/" + route, query=dict(request.query_params))


@router.post("/{route:path}")
def write(route: str, body: dict, request: Request):
    return forward(request, "POST", "/" + route, body)
