"""Stop only Hermes gateways belonging to a private, disposable laboratory."""
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time


def owned(pid, home):
    if sys.platform=="darwin":
        files=subprocess.run(["/usr/sbin/lsof","-nP","-p",str(pid),"-Fn"],
                             capture_output=True,text=True,errors="replace").stdout.splitlines()
        return any(line.startswith(f"n{home.resolve()}/.hermes/logs/") for line in files)
    out = subprocess.run(["ps","eww","-p",str(pid),"-o","command="],
                         capture_output=True,text=True,errors="replace").stdout+" "
    return (" -m hermes_cli.main --profile default gateway run " in out
            and f" HOME={home} " in out
            and f" HERMES_HOME={home.resolve()}/.hermes " in out
            and f" HERMES_RUNTIME_DIR={home}/runtime " in out)


def stop(home):
    if not re.fullmatch(r"/tmp/hc(?:\.[a-zA-Z0-9]{8}|-desktop-[\w-]+)/home",str(home)):
        raise SystemExit("Invalid trial home")
    if home.is_symlink() or home.parent.is_symlink() or home.parent.stat().st_uid != os.getuid():
        raise SystemExit("Trial home belongs to another user")
    found = subprocess.run(["pgrep","-u",str(os.getuid()),"-f","hermes_cli.main --profile default gateway run"],
                           capture_output=True,text=True)
    if found.returncode not in (0,1):
        raise SystemExit("Could not verify Hermes shutdown")
    for pid in map(int,found.stdout.split()):
        if owned(pid,home):
            try:
                os.kill(pid,signal.SIGTERM)
            except ProcessLookupError:
                continue
            for _ in range(60):
                time.sleep(.2)
                if not owned(pid,home):
                    break
            else:
                raise SystemExit("Trial gateway is still in use")


if __name__ == "__main__":
    stop(Path(sys.argv[1]))
