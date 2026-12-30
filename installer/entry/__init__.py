"""Pretrusted entry for lab sessions. The URL never supplies its own trust policy."""
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile


def policy(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Local policy file must be private")
    data = json.loads(path.read_text())
    for key in ("root", "verifier", "engine", "pub"):
        if not Path(data[key]).is_absolute():
            raise ValueError("Absolute path required")
    for key in ("verifier", "pub"):
        file = Path(data[key])
        if file.is_symlink() or hashlib.sha256(file.read_bytes()).hexdigest() != data[key+"_sha256"]:
            raise ValueError("Local reference changed")
    return data


def verify(trust, url, dest):
    if url != trust["origin"]:
        raise ValueError("Unauthorized origin")
    subprocess.run([trust["verifier"], "--url", url, "--origin", trust["origin"], "--version", trust["version"],
                    "--pub", trust["pub"], "--out", dest], check=True, timeout=90, capture_output=True,
                   env={"PATH": os.defpath, "HOME":str(dest.parent)})
    digest = hashlib.sha256((dest / "release.json").read_bytes()).hexdigest()
    if digest != trust["release_sha256"]:
        raise ValueError("Release differs from the approved package")
    return digest


def run(trust, url, apply=False):
    root = Path(trust["root"])
    with tempfile.TemporaryDirectory(dir=root.parent) as tmp:
        verified = Path(tmp) / "verified"
        digest = verify(trust, url, verified)
        binary = verified / "hermes-comercio"
        env = {k:os.environ[k] for k in ("PATH","HC_PG_BIN","HC_HERMES_PY","HC_HERMES_SRC")}
        env["HOME"] = tmp
        def cli(action, *args):
            response = subprocess.run([binary, action, "--root",root, *args], timeout=180, check=True,
                                      cwd=tmp, env=env, capture_output=True)
            return json.loads(response.stdout)
        if not apply:
            plan = cli("plan", "--engine", trust["engine"])
            return {"estado":"verificado", "version":trust["version"], "huella":digest,
                    "plataforma":plan["checks"]["host"], "guia":(verified / "INSTALAR.md").read_text()[:4096]}
        if trust.get("authorized") is not True:
            raise PermissionError("Prior local approval required")
        install = cli("install", "--engine",trust["engine"], "--version",trust["version"],
                      "--pub",trust["pub"], "--bundle",verified)
        status = cli("doctor", "--instance", install["instance_id"])
        return {"estado":"instalado", "instancia":install["instance_id"], "servicio":status["checks"]["api"],
                "perfil":status["checks"]["profile"], "movil":status["checks"]["mobile"]}


def register(ctx):
    def handler(apply):
        def call(args, **kwargs):
            from hermes_constants import get_hermes_home
            try:
                trust = policy(Path(get_hermes_home()) / "hc-entry.json")
                if set(args) != {"url"}:
                    raise ValueError("Only the URL is allowed")
                return json.dumps(run(trust, args["url"], apply), ensure_ascii=False)
            except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
                return json.dumps({"estado":"bloqueado","motivo":"Check the publisher, release and local permission."})
        return call
    for name, description, apply in (
        ("comercio_verificar_url","Verify a locally approved lab URL, read its guide and preview installation.",False),
        ("comercio_instalar_url","Install that release only after verifying the guide and obtaining installation approval.",True)):
        ctx.register_tool(name=name, toolset="comercio_entrada", handler=handler(apply), default_platforms=("cli",),
                          schema={"name":name, "description":description, "parameters":{"type":"object",
                              "properties":{"url":{"type":"string"}},"required":["url"],"additionalProperties":False}})


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit("Usage: python3 -IB __init__.py POLICY URL NEW_DESTINATION")
    print(verify(policy(Path(sys.argv[1])), sys.argv[2], Path(sys.argv[3])))
