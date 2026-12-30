"""Locate an installed Hermes without loading user profiles or executing the CLI."""
from pathlib import Path
import hashlib
import json
import os
import sys


def detect():
    src = Path(os.environ.get("HC_HERMES_SRC") or Path.home()/".hermes"/"hermes-agent").expanduser().resolve()
    if not (src/"hermes_cli"/"main.py").is_file():
        raise SystemExit("Hermes Agent not found. Set HC_HERMES_SRC to the installed source directory.")
    configured = os.environ.get("HC_HERMES_PY")
    options = []
    if configured:
        options.append(Path(configured))
    else:
        key = hashlib.sha256(str(src).encode()).hexdigest()[:16]
        store = src.parent/"installs"/key
        facts = store/"facts.json"
        if facts.is_file():
            path = json.loads(facts.read_text(encoding="utf-8-sig")).get("packages",{}).get("venv",{}).get("environment")
            if path and Path(path).resolve().is_relative_to((store/"environments").resolve()):
                options.append(Path(path)/"bin"/"python")
        options.extend(src/name/"bin"/"python" for name in (".venv","venv"))
    for path in options:
        if path.is_absolute() and path.is_file() and os.access(path,os.X_OK):
            return src,path
    raise SystemExit("Set HC_HERMES_PY to the Python executable in your Hermes installation.")


if __name__=="__main__":
    if sys.argv[1:] not in (["source"],["python"]):
        raise SystemExit("Usage: detect.py source|python")
    print(detect()[int(sys.argv[1]=="python")])
