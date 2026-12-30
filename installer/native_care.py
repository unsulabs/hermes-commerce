"""Private Desktop maintenance. Called only after authorization by the owner UI."""
import contextlib
import fcntl
import io
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
from uuid import UUID

HERE = Path(__file__).resolve().parent
care = runpy.run_path(str(HERE/"cuidados.py"))
jobs = care["jobs"]
private, require, save, maintenance = (care[k] for k in ("private", "require", "save", "maintenance"))
MESSAGES = {
    "status": "Status updated.",
    "snapshot": "Local backup and receipt created. Also keep a backup on another drive.",
    "enable": "Encrypted backup verified. Keep the key and receipts off this device.",
    "pause": "Backups will pause when the current job finishes.",
    "resume": "Automatic backups resumed.",
    "alerts-on": "Alerts enabled. Set up the routine in Pending.",
    "alerts-off": "Alerts paused.",
    "alerts-read": "Alert check complete.",
}


def _folder(value, base):
    require(isinstance(value, str))
    path = Path(value)
    require(path.is_absolute() and path == path.resolve() and not path.is_relative_to(base))
    if not path.exists():
        path.mkdir(mode=0o700)
    jobs["directory"](path)
    return path


def _backup(base, state, action, data, target, paused):
    root = target.parent
    if action == "snapshot":
        result = maintenance(root, state, {}, "snapshot")
        require(result["instance"] == state["ID"])
        folder = root/"backups"/str(UUID(result["id"]))
        jobs["directory"](folder)
        receipt = {k: result[k] for k in ("id", "instance", "businessId", "adminId", "expectedDigest")}
        save(folder/"comprobante.json", json.dumps(receipt).encode())
    elif action == "enable":
        require(not target.exists() and not paused.exists())
        vault = _folder(data["vault"], base)
        keys = _folder(data["keys"], base)
        require(vault.stat().st_dev not in (root.stat().st_dev, keys.stat().st_dev))
        require(not any(vault.iterdir()))
        key = keys/("comercio-"+state["ID"]+".key")
        config = dict(root=str(root), instance=state["ID"], vault=str(vault), keyFile=str(key),
                      automation=dict(enabled=True, intervalMinutes=10, retrySeconds=20))
        if not key.exists():
            maintenance(root, state, config, "create-key")
        require(len(private(key)) == 32)
        result = maintenance(root, state, config, "auto")
        require(result["status"] == "verified" and result["point"]["secondVolume"])
        point = str(UUID(result["point"]["id"]))
        receipt = json.loads(private(Path(str(key)+"."+point+".json")))
        require(receipt["instance"] == state["ID"] and receipt["id"] == point
                and receipt["expectedDigest"] == result["point"]["expectedDigest"])
        save(target, json.dumps(config).encode())
    else:
        old, new = (target, paused) if action == "pause" else (paused, target)
        require(not new.exists() and json.loads(private(old))["instance"] == state["ID"])
        old.rename(new)


def _switch(base, action, source):
    # Run with Hermes' venv and isolated home, never the user's active agent.
    sys.path.insert(0, source)
    profile, state = jobs["validate"](base)
    require(profile.parents[3] == base/"hc-desktop" and state["Phase"] == "running"
            and Path(os.environ["HERMES_HOME"]) == profile)
    if action == "alerts-off":
        jobs["manage"]("pausar", profile, state)
        return
    require(action == "alerts-on")
    jobs["manage"]("alta", profile, state)
    from cron import jobs as scheduler
    job = jobs["find_job"](scheduler.load_jobs())
    require(job)
    if not scheduler.is_job_runnable(job):
        job = scheduler.resume_job(job["id"])
    require(job and scheduler.is_job_runnable(job))
    root = profile.parents[3]
    save(root/"desktop-alerts.json", json.dumps(jobs["approval"](profile, state, job)).encode())
    (root/"runtime/alerts-ok").unlink(missing_ok=True)


def _alerts(base, profile, state, action):
    if action == "alerts-read":
        # The stored last notice is local text. Return only known aggregate formats.
        with contextlib.redirect_stdout(io.StringIO()) as output:
            jobs["collect"](profile, state, show_last=True)
        lines = output.getvalue().strip().splitlines()
        amount = r"(?:pending|-?\$\d+\.\d\d)"
        allowed = re.compile(
            r"Summary for \d{4}-\d\d-\d\d|No updates\.|No previous close\.|"
            r"Set up and enable the routine in My business → Pending\.|"
            r"See Pending in Commerce\.|Latest local alert \d{4}-\d\d-\d\d \d\d:\d\d [A-Za-z0-9+-]*|"
            r"(?:Open shifts|Pending orders|Payments to verify|Low stock alerts|"
            r"New requests to review) · \d+|"
            rf"Variance at last close in MXN · cash {amount} · card {amount} · transfer {amount}")
        require(0 < len(lines) <= 10 and all(len(line) < 220 and allowed.fullmatch(line) for line in lines))
        return "\n".join(lines)
    src, python = runpy.run_path(str(HERE/"detect.py"))["detect"]()
    root = profile.parents[3]
    env = dict(PATH=os.environ["PATH"], HOME=str(root/"home"), HERMES_HOME=str(profile),
               HERMES_RUNTIME_DIR=str(root/"runtime"), HERMES_INSTALL_STATE_DIR=str(root/"state"),
               HERMES_DISABLE_LAZY_INSTALLS="1", UV_OFFLINE="1", PIP_NO_INDEX="1")
    code = 'import runpy,sys,pathlib; runpy.run_path(sys.argv[1])["_switch"](pathlib.Path(sys.argv[2]),*sys.argv[3:])'
    subprocess.run(["/bin/bash", HERE/"guard.sh", python, "-IB", "-c", code, HERE/"native_care.py",
                    base, action, src], cwd=profile, env=env, capture_output=True, check=True, timeout=40)
    return ""


def run(base: Path, action: str, data: dict) -> dict:
    """Serialize with the installer and disclose neither private paths nor IDs."""
    result = dict(ok=False, backups="unknown", backupError=False, alerts=False, alertsError=False,
                  notice="", message="Check the connection, store status and permissions.")
    try:
        require(action in MESSAGES and type(data) is dict)
        jobs["validate"](base)
        with (base/"work.id").open() as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            profile, state = jobs["validate"](base)
            root = profile.parents[3]
            require(root == base/"hc-desktop" and state["Phase"] == "running")
            target = root/"desktop-backup.json"
            paused = target.with_suffix(".paused")
            require(not target.is_symlink() and not paused.is_symlink() and not (target.exists() and paused.exists()))

            def status():
                result.update(backups="active" if target.exists() else "paused" if paused.exists() else "off",
                              backupError=(root/"runtime/backup-error").exists(),
                              alerts=(root/"desktop-alerts.json").exists(),
                              alertsError=(root/"runtime/alerts-error").exists())

            status()
            if action.startswith("alerts-"):
                if action == "alerts-read" and not result["alerts"]:
                    result["message"] = "Enable alerts to view them."
                    return result
                result["notice"] = _alerts(base, profile, state, action)
            elif action != "status":
                if action == "enable":
                    result["message"] = ("Choose an empty private folder on another drive and a private folder "
                                         "on a separate volume for the key. Check free space and permissions.")
                subprocess.run([base/"verified/hermes-comercio", "validate-engine", "--root", root,
                                "--instance", state["ID"]], check=True, capture_output=True, timeout=30)
                _backup(base, state, action, data, target, paused)
            status()
            result.update(ok=True, message=MESSAGES[action])
    except (ValueError, OSError, TypeError, KeyError, AttributeError, subprocess.SubprocessError, SystemExit):
        pass
    return result
