"""Explicit, isolated preparation of a private npm cache for the verified lab export."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
from http.client import HTTPSConnection, HTTPException
import json
import os
from pathlib import Path
import platform
import re
import stat
import subprocess
import tempfile


HOST = "registry.npmjs.org"
ORIGIN = "https://registry.npmjs.org/"
WORKSPACES = {"apps/api", "packages/contracts", "packages/domain"}
LIMIT = 48 << 20


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def plan(root):
    require((root / "source-manifest.json").is_file(), "Use the verified source or binary release")
    inventory = json.loads((root / "source-manifest.json").read_bytes())
    require(inventory["format"]=="hermes-comercio-source-v1", "Verified release required")
    files = {item["path"]:item["sha256"] for item in inventory["files"]}
    manifests = {}
    for name in ["package-lock.json","package.json",*(folder+"/package.json" for folder in WORKSPACES)]:
        path = root / name
        require(path.resolve()==path and path.is_file(), "Manifest missing or symlinked")
        data = path.read_bytes()
        require(hashlib.sha256(data).hexdigest()==files[name], "Modified manifest")
        manifests[name] = data
    lock = json.loads(manifests["package-lock.json"])
    require(lock["name"]=="hermes-comercio-lab" and lock["lockfileVersion"]==3, "Incompatible lockfile")
    system = platform.system().lower()
    cpu = {"x86_64":"x64", "aarch64":"arm64"}.get(platform.machine(),platform.machine())
    require((system,cpu) in {("darwin","arm64"), ("linux","x64")}, "Unsupported platform")
    selected = {}
    for key, item in lock["packages"].items():
        if not key or key in WORKSPACES:
            continue
        require(key.startswith("node_modules/"), "Unsupported dependency location")
        if item.get("link"):
            require(item["resolved"] in WORKSPACES, "Link outside project")
            continue
        name = key.split("node_modules/")[-1]
        require(re.fullmatch(r"(?:@[a-z0-9_.-]+/)?[a-z0-9_-][a-z0-9_.-]*", name)
                and re.fullmatch(r"[0-9][a-zA-Z0-9.+-]*", item["version"]), "Invalid name or version")
        url = ORIGIN + name + "/-/" + name.split("/")[-1] + "-" + item["version"] + ".tgz"
        require(url==item["resolved"], "Only exact files from the public registry are allowed")
        integrity = item["integrity"]
        require(integrity.startswith("sha512-"), "SHA-512 integrity required")
        digest = base64.b64decode(integrity[7:], validate=True)
        require(len(digest)==64, "Invalid SHA-512 integrity")
        if system not in item.get("os",[system]) or cpu not in item.get("cpu",[cpu]):
            require(item.get("optional"), "Incompatible required dependency")
            continue
        require(url not in selected or selected[url]==digest, "Conflicting checksums for the same file")
        selected[url]=digest
    require(0 < len(selected) <= 300, "Unexpected dependency count")
    return manifests, selected


def fetch(url):
    require(url.startswith(ORIGIN), "Invalid origin")
    # A direct TLS connection ignores npm credentials, web proxies and redirects.
    conn = HTTPSConnection(HOST, timeout=40)
    try:
        conn.request("GET",url[len(ORIGIN)-1:],headers={"Accept-Encoding":"identity"})
        res = conn.getresponse()
        require(res.status==200, f"Registry unavailable ({res.status})")
        return res.read(LIMIT + 1)
    finally:
        conn.close()


def prepare(root, cache, download=fetch):
    manifests, selected = plan(root)
    require(cache.is_absolute() and cache.name not in ("", ".", ".."), "Enter an absolute path")
    if cache.exists() or cache.is_symlink():
        mode = cache.lstat()
        require(stat.S_ISDIR(mode.st_mode) and not mode.st_mode & 0o077 and mode.st_uid==os.getuid()
                and not any(cache.iterdir()), "Cache folder must be private and empty")
    with tempfile.TemporaryDirectory(dir=cache.parent, prefix=".hc-cache-") as temp:
        scratch = Path(temp)
        project = scratch / "project"
        staging = scratch / "npm"
        for name, data in manifests.items():
            path = project / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_bytes(data)
        staging.mkdir(mode=0o700)
        def save(item):
            url, expected = item
            data = download(url)
            require(0 < len(data) <= LIMIT and hashlib.sha512(data).digest()==expected,
                    "Integrity mismatch in " + url.split("/")[-1])
            path = scratch / (hashlib.sha256(url.encode()).hexdigest()+".tgz")
            path.write_bytes(data)
            return path
        print(f"Downloading pinned files from the public registry ({len(selected)})…", flush=True)
        with ThreadPoolExecutor(max_workers=5) as pool:
            paths=list(pool.map(save,selected.items()))
        env = dict(PATH=os.environ["PATH"],HOME=str(scratch),npm_config_cache=str(staging),
                   npm_config_offline="true",npm_config_ignore_scripts="true",npm_config_update_notifier="false",
                   npm_config_userconfig=os.devnull,npm_config_globalconfig=str(scratch/"empty"),
                   npm_config_logs_dir=str(scratch))
        guard = root / "installer/guard.sh"
        subprocess.run(["bash",guard,"npm","cache","add",*paths],cwd=scratch,env=env,check=True,timeout=180)
        subprocess.run(["bash",guard,"npm","ci","--offline","--ignore-scripts","--no-fund","--no-audit"],
                       cwd=project,env=env,check=True,timeout=180)
        staging.rename(cache)
    print("Private cache verified without running scripts. Continue with setup-paquete for binaries or setup for source.")


if __name__=="__main__":
    os.umask(0o077)
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument("cache",type=Path)
    cli.add_argument("--descargar",action="store_true",required=True)
    args=cli.parse_args()
    try:
        prepare(Path(__file__).resolve().parents[1],args.cache)
    except (HTTPException, ValueError, OSError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        raise SystemExit("Could not prepare cache. "+str(exc))
