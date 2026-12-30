"""Exercise a disposable private installation from a loopback release URL."""
from functools import partial
from http.client import HTTPConnection
from pathlib import Path
import json
import os
import shutil
import subprocess
import tempfile
import runpy
from uuid import uuid4


verify = runpy.run_path("lab.py")["verify"]


def execute(name, *args, expected=0):
    done = subprocess.run([Path.cwd() / "build" / name, *args], text=True,
                          capture_output=True, timeout=135, check=False)
    if done.returncode != expected:
        raise AssertionError((name, done.returncode, done.stdout, done.stderr))
    if Path(name).name == "hermes-comercio":
        return json.loads(done.stdout)


def call(connection, route, data=None, expected=200):
    host, port = connection["url"].removeprefix("http://").split(":")
    assert host == "127.0.0.1"
    client = HTTPConnection(host, int(port), timeout=10)
    try:
        client.request("GET" if data is None else "POST", "/v1/hc/" + route,
                       None if data is None else json.dumps(data),
                       {"Authorization": "Bearer " + connection["token"], "Content-Type": "application/json"})
        res = client.getresponse()
        response = json.loads(res.read())
        if res.status != expected:
            raise AssertionError((route, res.status, response.get("error") if isinstance(response,dict) else ""))
        return response
    finally:
        client.close()


def interrupted_updates(tmp, root, delivered, cli, args, engine, editor, operation, connection):
    """All mutations occur in a throwaway editor and engine, never the checkout."""
    source = tmp / "candidate"
    (source / "installer/build").mkdir(parents=True)
    shutil.copyfile(delivered / "hermes-comercio", source / "installer/build/hermes-comercio")
    (source / "release/lab").mkdir(parents=True)
    for name in ("README.md", "INSTALAR.md", ".hermes.md"):
        shutil.copyfile(delivered / name, source / "release/lab" / name)
    shutil.copytree(delivered / "perfil", source / "perfil")
    (source / "perfil/plugins").rename(source / "plugins")
    receipt = call(connection, "operations/" + operation)
    for index, (name, target, content) in enumerate((
        ("incompatible schema", engine / "db/migrations/999_example.sql", "SELECT 1;"),
        ("API startup", engine / "apps/api/dist/comercio.js", "process.exitCode = 1;"),
        ("plugin loading", source / "plugins/hermes-comercio/__init__.py", "raise RuntimeError('LAB')"),
    ), 3):
        original = target.read_bytes() if target.exists() else None
        version = "0.1.0-lab." + str(index)
        try:
            target.write_text(content)
            execute("lab-release", "--root", source, "--key", editor / "firmante.key",
                    "--engine", engine, "--version", version, "--out", tmp / version)
            failure = cli("update", *args, "--bundle", tmp / version, "--version", version, expected=3)
        finally:
            if original is None:
                target.unlink()
            else:
                target.write_bytes(original)
        reason = "dependency or schema changes" if index == 3 else "previous version restored"
        assert reason in failure["next_action"], (name, failure["next_action"])
        state = json.loads((root / "state.json").read_text())
        assert state["Phase"] == "running" and state["Version"] == "0.1.0-lab.1"
        assert cli("session-check", *args)["checks"]["plugin"] == "comercio_resumen"
        assert call(connection, "operations/" + operation) == receipt
        print("Receipt and profile retained after failure of", name, flush=True)


def smoke(tmp, root):
    editor = tmp / "editor"
    pub = editor / "editor.pub"
    engine = tmp / "engine"
    subprocess.run(["python3", "-IB", "engine.py", engine, "--cache", os.environ["HC_NPM_CACHE"]], check=True)
    profile = root / "home/.hermes/profiles/comercio"
    version = "0.1.0-lab.1"
    second = "0.1.0-lab.2"
    execute("lab-release", "--generate", editor)
    for v in (version, second):
        execute("lab-release", "--key", editor / "firmante.key", "--engine", engine, "--version", v, "--out", tmp / v)
    delivered = tmp / "verified"
    verify(tmp / version, pub, delivered, version)
    assert (delivered / ".hermes.md").exists() and (delivered / "INSTALAR.md").exists()
    cli = partial(execute, delivered / "hermes-comercio")
    common = ["--root", root, "--engine", engine, "--pub", pub]
    install = ["install", *common, "--version", version, "--bundle", delivered]
    cli("plan", *common)
    assert not root.exists()
    first = cli(*install)
    assert first["checks"]["plugin"] == "comercio_resumen"
    instance = first["instance_id"]
    args = [*common, "--instance", instance]
    assert cli(*install)["instance_id"] == instance
    assert len(list((profile / "skills").glob("*/SKILL.md"))) >= 12
    settings = profile / "comercio.json"
    assert settings.stat().st_mode & 0o777 == 0o600
    conn = json.loads(settings.read_text())
    state = call(conn, "state")
    assert not state["checkout"]["products"] and not state["checkout"]["sales"]
    runpy.run_path("ensayo.py")["run"](tmp, root, delivered / "hermes-comercio")
    report, = tmp.glob("ensayo-042-*.json")
    proof = json.loads(report.read_text())
    assert proof["tiendaSinCambios"] and proof["reciboRecuperado"] and proof["originalRecuperado"]
    assert conn["token"] not in report.read_text() and report.stat().st_mode & 0o077 == 0
    assert call(conn, "state")["checkout"] == state["checkout"]
    operation = str(uuid4())
    pending = call(conn, "prepare", {"generation": state["generation"], "expectedVersions": {},
                   "operationId": operation, "type": "open", "payload": {"opening": 15000}})
    decision = {"id": pending["id"]}
    assert call(conn, "confirm", decision) == call(conn, "confirm", decision)
    assert call(conn, "operations/" + operation)["result"]["day"] == operation
    personal = profile / "memories/laboratorio.txt"
    personal.write_text("synthetic preference")
    update = ["update", *args, "--bundle", tmp / second, "--version", second]
    plugin = tmp / second / "perfil/plugins/hermes-comercio/client.py"
    original = plugin.read_bytes()
    plugin.write_bytes(original + b"# alteration")
    cli(*update, expected=3)
    plugin.write_bytes(original)
    interrupted_updates(tmp, root, delivered, cli, args, engine, editor, operation, conn)
    assert cli(*update)["checks"]["version"] == second
    assert call(conn, "state")["checkout"]["day"]["id"] == operation
    assert cli("rollback", *args)["checks"]["version"] == version
    assert personal.read_text() == "synthetic preference"
    assert len(list((root / "backups").glob("*/database.dump"))) >= 2
    shutil.rmtree(engine)
    cli("stop", *args)
    subprocess.run(["node", "--require", "./scripts/offline.cjs", "--input-type=module", "-e",
                    "await import('./scripts/field/local-ticket.mjs')"],
                   cwd=root / "engines" / version, check=True)
    private = root / "engines" / version / "node_modules/pg/package.json"
    saved = private.read_bytes()
    private.write_bytes(saved + b" ")
    assert "manifiesto" in cli("start", *args, expected=3)["next_action"]
    private.write_bytes(saved)
    cli("start", *args)
    assert cli("doctor", *args)["checks"]["api"] == "ok"
    cli("uninstall", *args)
    assert not settings.exists() and personal.exists()
    assert cli(*install)["instance_id"] == instance
    call(conn, "state", expected=401)
    new = json.loads(settings.read_text())
    assert call(new, "state")["checkout"]["day"]["id"] == operation
    cli("uninstall", *args)
    assert not (root / "pgdata/postmaster.pid").exists() and not (root / "socket/api.ctl").exists()
    assert conn["token"] not in (root / "events.log").read_text()
    print("Verified signed local URL, profile, tool, single opening, update, rollback and removal")


if __name__ == "__main__":
    work = Path(tempfile.mkdtemp(dir="/tmp", prefix="hc-smoke-"))
    os.environ["HOME"] = str(work)
    target = work / "hc-lab-café 1"
    try:
        smoke(work, target)
    finally:
        if (target / "state.json").is_file():
            state = json.loads((target / "state.json").read_text())
            if state["Phase"] != "retired":
                execute("hermes-comercio", "stop", "--root", target, "--instance", state["ID"])
        if (target / "pgdata/postmaster.pid").exists() or (target / "socket/api.ctl").exists():
            raise RuntimeError(f"Check services before removing {work}")
        shutil.rmtree(work)
