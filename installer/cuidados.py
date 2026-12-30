"""Private, operator-driven backup and recovery. No model, no credential in argv."""
import fcntl
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile
from uuid import UUID

HERE = Path(__file__).resolve().parent
jobs = runpy.run_path(str(HERE/"rutina.py"))
private, require, save = (jobs[k] for k in ("private", "require", "save"))


def ask_path(label, folder=False):
    p = Path(input(label+" · absolute path ").strip()).expanduser()
    require(p.is_absolute() and not p.is_symlink())
    if folder:
        if not p.exists():
            p.mkdir(mode=0o700)
        p = p.resolve(strict=True)
        jobs["directory"](p)
    return p


def maintenance(root, state, config, action):
    require(re.fullmatch(r"[1-9][0-9]*\.[0-9]+\.[0-9]+",state["Version"]))
    env = dict(PATH=os.environ["PATH"],HOME=str(root/"home"),HC_PG_BIN=os.environ["HC_PG_BIN"])
    engine = root/"engines"/state["Version"]
    with tempfile.NamedTemporaryFile(dir=root) as params:
        params.write(json.dumps(dict(config,root=str(root),instance=state["ID"])).encode())
        params.flush()
        result = subprocess.check_output(["bash",HERE/"guard.sh","node","--require","./scripts/offline.cjs",
            "apps/api/dist/commerce-recovery.js",action,params.name],cwd=engine,env=env)
    return json.loads(result)


def configure(root, state):
    target = root/"desktop-backup.json"
    require(not target.exists() and not target.is_symlink() and not target.with_suffix(".paused").exists())
    vault = ask_path("Private folder for encrypted backups on another drive", True)
    keys = ask_path("Separate private folder for the key and receipts", True)
    require(vault.stat().st_dev not in (root.stat().st_dev,keys.stat().st_dev))
    require(not keys.is_relative_to(root.parent) and not any(vault.iterdir()))
    key = keys/("comercio-"+state["ID"]+".key")
    print("While the service is running, it will create a full backup every ten minutes.")
    print("Keep the key and receipts off this machine. Monitor free space on both drives.")
    if input("Type ENABLE to create the first backup. ")!="ENABLE":
        return
    config = dict(root=str(root),instance=state["ID"],vault=str(vault),keyFile=str(key),
                  automation=dict(enabled=True,intervalMinutes=10,retrySeconds=20))
    if not key.exists():
        maintenance(root,state,config,"create-key")
    require(len(private(key))==32)
    result = maintenance(root,state,config,"auto")
    require(result["status"]=="verified" and result["point"]["secondVolume"])
    save(target,json.dumps(config).encode())
    print("Encrypted backup verified. Keep the key folder and backup drive separate.")


def restore(base,root,state,external):
    require(not state.get("Recovery") and state["Phase"]=="running")
    receipt = json.loads(private(ask_path("Private backup or transfer receipt")))
    config = {"id":str(UUID(receipt["id"]))}
    admins=[str(UUID(v)) for v in receipt.get("adminIds", [receipt.get("adminId")])]
    require(len(admins)>0)
    if len(admins)>1:
        for pos,user in enumerate(admins,1):
            print(pos,user)
        selected=int(input("Enter the number of the administrator who will retain access. "))
        require(1<=selected<=len(admins))
        config["adminId"]=admins[selected-1]
    else:
        config["adminId"]=admins[0]
    digest = receipt["expectedDigest"]
    require(re.fullmatch("[a-f0-9]{64}",digest) and re.fullmatch("[a-f0-9]{32}",receipt["instance"]))
    config.update(expectedDigest=digest,incident="Desktop recovery confirmed by the owner")
    if external:
        vault = ask_path("Folder containing encrypted backups").resolve(strict=True)
        key = ask_path("Backup key file")
        require(len(private(key))==32)
        config.update(vault=str(vault),keyFile=str(key))
    identity,_ = jobs["inbox"](*jobs["validate"](base))
    business = str(UUID(receipt["businessId"]))
    transfer = receipt["instance"]!=state["ID"]
    if transfer:
        require(external)
        config["sourceInstance"]=receipt["instance"]
    if transfer or business!=identity["businessId"]:
        config["adoptBusiness"]=business
        print("Moving a store requires an empty destination. The original store must remain stopped.")
        if input("Type SOURCE STOPPED to continue. ")!="SOURCE STOPPED":
            return
    print("Checkout will pause during review. Reference",config["id"])
    if input("Type REVIEW to prepare a separate database. ")!="REVIEW":
        return
    def run(op):
        subprocess.run(["bash",HERE/"lab.sh","--desktop",op,base],check=True,stdout=subprocess.DEVNULL)
    run("maintenance")
    try:
        if external and not (root/"backups"/config["id"]).exists():
            maintenance(root,state,config,"unseal")
        result = maintenance(root,state,config,"restore")
        s=result["summary"]
        print("Sales",s["sales"],"· Amount in MXN",int(s["gross"])/100,"· Stock in grams",s["grams"],
              "· Pieces",s["pieces"],"· Open shifts",s["openDays"],"· Images",s["images"])
        print("Only the administrator will retain access. Reconnect all other operators.")
        reference=input("Enter the reconciliation record reference or press Enter to cancel. ").strip()
        if not reference or input("Type ENABLE to switch to the reviewed backup. ")!="ENABLE":
            return
        config.update(name=result["name"],generation=result["generation"],reference=reference,
                      prepareActivation=True)
        maintenance(root,state,config,"acknowledge")
        run("activate-recovery")
        print("Recovery activated. Check balances and backup settings.")
    finally:
        if json.loads(private(root/"state.json"))["Phase"]=="maintenance":
            run("resume-service")


def main(base):
    os.umask(0o077)
    require(sys.stdin.isatty() and sys.stdout.isatty() and base.is_absolute())
    profile,state = jobs["validate"](base)
    root=profile.parents[3]
    require(root==base/"hc-desktop" and state["Phase"]=="running")
    subprocess.run([base/"verified/hermes-comercio","validate-engine","--root",root,
                    "--instance",state["ID"]],check=True,stdout=subprocess.DEVNULL)
    target=root/"desktop-backup.json"
    print("Automatic backups", "configured" if target.exists() else "not configured")
    if (root/"runtime/backup-error").exists():
        print("Last backup failed. Check the drive and key.")
    if (root/"desktop-alerts.json").exists():
        if (root/"runtime/alerts-error").exists():
            print("Automatic alert check failed. Verify your identity and enable alerts again with option 7.")
        elif (root/"runtime/alerts-ok").exists():
            print("Last automatic alert check",private(root/"runtime/alerts-ok").decode())
        else:
            print("Alerts authorized. Waiting for the first check.")
    print("1 Enable backups    2 Pause backups    3 Resume backups    4 Create a local backup now")
    print("5 Restore external backup    6 Review import or local backup")
    print("7 Enable alerts    8 View alerts    9 Pause alerts    Press Enter to exit")
    option=input("Choose an option. ").strip()
    if option in ("7","8","9"):
        for action in {"7":["alta","activar"],"8":["ejecutar"],"9":["pausar"]}[option]:
            subprocess.run([sys.executable,"-IB",HERE/"rutina.py",action,base],check=True)
        return
    if option in ("5","6"):
        restore(base,root,state,option=="5")
        return
    with (base/"work.id").open() as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        profile,state=jobs["validate"](base)
        if option=="1":
            configure(root,state)
        elif option in ("2","3"):
            paused=target.with_suffix(".paused")
            old,new=(target,paused) if option=="2" else (paused,target)
            require(not new.exists() and not new.is_symlink() and json.loads(private(old))["instance"]==state["ID"])
            old.rename(new)
            print("Backups paused after the current job." if option=="2" else "Backups resumed.")
        elif option=="4":
            result=maintenance(root,state,{},"snapshot")
            path=root/"backups"/result["id"]/"comprobante.json"
            save(path,json.dumps({k:result[k] for k in ("id","instance","businessId","adminId","expectedDigest")}).encode())
            print("Local backup receipt",path)


if __name__=="__main__":
    try:
        main(Path(sys.argv[1]).resolve(strict=True))
    except (ValueError,TypeError,KeyError,OSError,EOFError,subprocess.CalledProcessError):
        sys.exit("Could not complete this action. Check identity, free space, permissions and service status.")
