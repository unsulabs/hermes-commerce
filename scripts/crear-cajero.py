"""Request pairing for a separate local profile. This does not grant access."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets

parser = argparse.ArgumentParser()
parser.add_argument("perfil",metavar="profile",type=Path)
parser.add_argument("--port","--puerto",dest="puerto",required=True,type=int)
args = parser.parse_args()
root = args.perfil
if not root.is_absolute() or not root.is_dir() or root.is_symlink() or root.stat().st_uid != os.getuid():
    parser.error("Use an absolute path to a profile you own")
if not 1024 <= args.puerto <= 65535:
    parser.error("Invalid port")
token = secrets.token_hex(32)
fd = os.open(root/"comercio.json",os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
with os.fdopen(fd, "w") as out:
    json.dump({"url":f"http://127.0.0.1:{args.puerto}", "token":token},out)
    out.flush()
    os.fsync(out.fileno())
print(hashlib.sha256(token.encode()).hexdigest())
