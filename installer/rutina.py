"""Owner-only local Commerce routine for isolated profiles."""
import argparse
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import stat
import sys
import tempfile
import time
from uuid import UUID

NAME = "Commerce · Local tasks"
JOB_NAMES = (NAME, "Comercio · pendientes locales")
SCRIPT = "hc-pendientes.py"
ME = Path(__file__).resolve()


def require(condition):
    if not condition:
        raise ValueError("invalid lab or job")


def private(path):
    mode = path.lstat()
    require(mode.st_uid == os.getuid() and stat.S_ISREG(mode.st_mode)
            and mode.st_nlink == 1 and not mode.st_mode & 0o077)
    return path.read_bytes()


def directory(path, mask=0o077):
    mode = path.lstat()
    require(mode.st_uid == os.getuid() and stat.S_ISDIR(mode.st_mode)
            and not mode.st_mode & mask and path.resolve() == path)


def validate(base):
    directory(base)
    marker = private(base/"work.id")
    desktop = marker == b"hermes-comercio-desktop-work-v1"
    require(desktop or marker == b"hermes-comercio-work-v1")
    root = base/("hc-desktop" if desktop else "hc-lab-local")
    directory(root)
    if desktop:
        require(private(root/"desktop-production.id") == b"hermes-comercio-desktop-v1")
    else:
        require(private(root/"lab.id") == b"hermes-comercio-lab-v1")
    state = json.loads(private(root/"state.json"))
    if desktop:
        require(private(base/"desktop-instance.id") == state["ID"].encode())
    require(state["Profile"] == "comercio" and re.fullmatch("[0-9a-f]{32}",state["ID"])
            and private(root/"profile.owner") == state["ID"].encode())
    profile = root/"home/.hermes/profiles/comercio"
    directory(profile,0o022)
    for path in (profile/"scripts",profile/"cron"):
        if path.exists() or path.is_symlink():
            directory(path,0o022)
    for path in (profile/"cron/jobs.json",profile/"cron/output"):
        require(not path.is_symlink())
    return profile,state


def inbox(profile,state):
    root = profile.parents[3]
    require(state["Phase"] == "running" and 1024 <= state["Port"] <= 65535)
    login = json.loads(private(profile/"comercio.json"))
    recovery = state.get("Recovery")
    device = "device" if not recovery else "device-"+recovery["Name"]
    require(re.fullmatch("device[-a-z0-9_]*",device) and re.fullmatch("[0-9a-f]{64}",login["token"])
            and private(root/(device+".secret")) == login["token"].encode()
            and login["url"] == "http://127.0.0.1:"+str(state["Port"]))

    def get(route):
        conn = http.client.HTTPConnection("127.0.0.1",state["Port"],timeout=10)
        try:
            conn.request("GET","/v1/hc/"+route,headers={"Authorization":"Bearer "+login["token"]})
            result = conn.getresponse()
            require(result.status == 200)
            return json.loads(result.read(22*1024*1024))
        finally:
            conn.close()

    identity = get("state")
    require(identity["role"] == "admin" and identity["diagnostics"]["purpose"] ==
            ("production" if root.name == "hc-desktop" else "test"))
    return identity,get("inbox")


def save(path,data):
    with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as tmp:
        tmp.write(data)
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name,path)


def number(value):
    require(type(value) is int and value >= 0)
    return str(value)


def closing(close):
    if not close:
        return "No previous close."
    def amount(method):
        value = close["difference"][method]
        if value is None:
            return "pending"
        require(type(value) is int)
        return ("-" if value < 0 else "")+f"${abs(value)//100}.{abs(value)%100:02d}"
    return ("Variance at last close in MXN · cash "+amount("cash")+
            " · card "+amount("card")+" · transfer "+amount("transfer"))


def approval(profile,state,job):
    return {"instance":state["ID"],"job":job["id"],
            "login":hashlib.sha256(private(profile/"comercio.json")).hexdigest()}


def collect(profile,state,show_last=False):
    job = find_job(json.loads(private(profile/"cron/jobs.json"))["jobs"])
    require(job and job["enabled"] is True and not job.get("paused_at") and job["state"] != "paused")
    root = profile.parents[3]
    if root.name == "hc-desktop":
        require(json.loads(private(root/"desktop-alerts.json")) == approval(profile,state,job))
    identity,box = inbox(profile,state)
    routine = box["routines"]
    if not routine["settings"]["enabled"]:
        if show_last:
            print("Set up and enable the routine in My business → Pending.")
        return
    day = routine["day"]
    require(re.fullmatch(r"\d{4}-\d\d-\d\d",day))
    scope = [str(UUID(identity[k])) for k in ("businessId","userId","generation")]
    digest = lambda value: hashlib.sha256(json.dumps([scope,value]).encode()).hexdigest()
    # Store the aggregate together with its high-water marks. A missed cron
    # notification can be retrieved locally without consuming the API inbox.
    memory = profile/"hc-pendientes.json"
    with (profile/"scripts"/SCRIPT).open("rb") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        seen = json.loads(private(memory)) if memory.exists() else {}
        if seen.get("scope") != digest("owner"):
            seen = {"scope":digest("owner"),"exceptions":[]}
        notes = []
        report = next((r for r in box["reports"] if r["day"] == day),None)
        if routine["due"] and report and seen.get("day") != day:
            s = report["summary"]
            notes.extend(["Summary for "+day,
                          "Open shifts · "+number(s["openDays"]),
                          "Pending orders · "+number(s["pendingOrders"]),
                          "Payments to verify · "+number(s["unverified"]),
                          "Low stock alerts · "+number(s["restock"]),
                          closing(s["lastClose"])])
            seen["day"] = day
        if identity["profile"].get("alerts") is True:
            active = {digest([str(UUID(e["request"])),number(e["revision"])])
                      for e in box["exceptions"] if e["pending"] > 0}
            new = active.difference(seen["exceptions"])
            if new:
                notes.append("New requests to review · "+str(len(new)))
            seen["exceptions"] = sorted(active)
        if not notes:
            if show_last and seen.get("last"):
                print("Latest local alert",seen.get("created",""))
                print(seen["last"])
            elif show_last:
                print("No updates.")
            return
        seen["last"] = "\n".join(notes+["See Pending in Commerce."])
        seen["created"] = time.strftime("%Y-%m-%d %H:%M %Z")
        save(memory,json.dumps(seen,ensure_ascii=False).encode())
        print(seen["last"])


def find_job(records):
    candidates = [j for j in records if j["name"] in JOB_NAMES or Path(j.get("script") or "").name == SCRIPT]
    require(len(candidates) <= 1)
    if not candidates:
        return None
    job = candidates[0]
    require(job["name"] in JOB_NAMES and job["script"] == SCRIPT and job["no_agent"] is True
            and job["deliver"] == job["failure_deliver"] == "local"
            and job["attach_to_session"] is False and not job.get("interpreter")
            and not job.get("origin") and not job.get("workdir") and not job.get("prompt")
            and not job.get("monitor_url") and not job.get("monitor_script")
            and job["schedule"]["kind"] == "interval" and job["schedule"]["minutes"] == 15)
    return job


def manage(action,profile,state):
    from hermes_constants import get_hermes_home
    require(Path(get_hermes_home()).resolve() == profile)
    from cron import jobs
    script = profile/"scripts"/SCRIPT
    root = profile.parents[3]
    desktop = root.name == "hc-desktop"
    enabled = root/"desktop-alerts.json"
    job = find_job(jobs.load_jobs())
    if action == "alta":
        inbox(profile,state)
        if not job:
            script.parent.mkdir(mode=0o700,exist_ok=True)
            if script.exists() or script.is_symlink():
                require(private(script) == ME.read_bytes())
            else:
                save(script,ME.read_bytes())
            job = jobs.create_job(prompt="",schedule="every 15m",name=NAME,deliver="local",
                failure_deliver="local",script=SCRIPT,no_agent=True,attach_to_session=False,paused=True)
    if not job:
        require(action in ("estado","retirar"))
        print("No local task.")
        return
    key = job["id"]
    if desktop and action in ("pausar","retirar"):
        enabled.unlink(missing_ok=True)
    if action == "pausar":
        jobs.pause_job(key)
        print("Local task paused.")
        return
    if action == "retirar":
        jobs.pause_job(key)
        require(jobs.remove_job(key))
        if script.exists() and private(script) == ME.read_bytes():
            script.unlink()
        print("Task removed. Local reports retained.")
        return
    require(private(script) == ME.read_bytes())
    if action == "activar":
        inbox(profile,state)
        if desktop:
            print("The service will check Pending every 15 minutes and keep the latest alert on this device without using AI.")
            if not sys.stdin.isatty() or not sys.stdout.isatty() or input("Type ALERTS to approve. ").strip()!="ALERTS":
                raise SystemExit("Canceled.")
        if not jobs.is_job_runnable(job):
            job = jobs.resume_job(key)
        if desktop:
            require(jobs.is_job_runnable(job))
            save(enabled,json.dumps(approval(profile,state,job)).encode())
            (root/"runtime/alerts-ok").unlink(missing_ok=True)
            print("Enable the routine in My business → Pending and see the latest alert in Backups and alerts.")
    active = jobs.is_job_runnable(job)
    if desktop:
        active = active and enabled.exists() and json.loads(private(enabled)) == approval(profile,state,job)
    if action == "ejecutar" and active:
        if desktop:
            collect(profile,state,show_last=True)
            return
        from cron.scheduler import run_job
        ok,document,answer,error = run_job(job)
        require(ok and not error)
        if answer.startswith(("Summary for ","New requests to review")):
            jobs.save_job_output(key,document)
            print(answer)
        else:
            print("No updates.")
        return
    print("Local task runs every 15 minutes." if active else "Local task paused.")


def dispatch():
    action,base,src = sys.argv[2:]
    base = Path(base)
    profile,state = validate(base)
    require(Path(os.environ["HERMES_HOME"]).resolve() == profile)
    sys.path.insert(0,src)
    with (base/"work.id").open() as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        profile,state = validate(base)
        manage(action,profile,state)


def main():
    os.umask(0o077)
    if ME.name == SCRIPT:
        profile,state = validate(ME.parents[6])
        require(ME == profile/"scripts"/SCRIPT and Path(os.environ["HERMES_HOME"]).resolve() == profile)
        collect(profile,state)
        return
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action",choices=["alta","estado","activar","ejecutar","pausar","retirar"])
    p.add_argument("lab",type=Path)
    args = p.parse_args()
    base = args.lab.parent.resolve(strict=True)/args.lab.name
    profile,state = validate(base)
    src,python = runpy.run_path(str(ME.with_name("detect.py")))["detect"]()
    root = profile.parents[3]
    env = dict(PATH=os.environ["PATH"],HOME=str(root/"home"),HERMES_HOME=str(profile),
               HERMES_RUNTIME_DIR=str(root/"runtime"),HERMES_INSTALL_STATE_DIR=str(root/"state"),
               HERMES_DISABLE_LAZY_INSTALLS="1")
    boot = 'import runpy,sys; runpy.run_path(sys.argv[1])["safe"](True)'
    os.execve("/bin/bash",["bash",str(ME.with_name("guard.sh")),str(python),"-IB","-c",boot,
                          str(ME),args.action,str(base),str(src)],env)


def safe(isolated=False):
    try:
        dispatch() if isolated else main()
    except Exception:
        sys.exit("Could not verify the private routine. Check the profile and local service.")


if __name__ == "__main__":
    safe()
