"""Independent receiver for a signed lab archive. Never fetch this verifier from the package URL."""
import argparse
import gzip
import hashlib
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from urllib.parse import urlsplit
import io
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import subprocess
import tarfile
import tempfile


def need(ok, reason):
    if not ok:
        raise ValueError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def download(port, name, limit):
    connection = HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        connection.request("GET", "/" + name)
        response = connection.getresponse()
        need(response.status == 200, "Download unavailable or redirected")
        data = response.read(limit + 1)
        need(0 < len(data) <= limit, "Invalid release size")
        return data
    finally:
        connection.close()


def extract(data, manifest_hash, folder, native=False):
    prefix = "Hermes-Comercio/"
    programs = {"installer/build/" + exe for exe in ("lab-release", "verify-lab", "hermes-comercio")}
    expected = programs | {"installer/build/GO-LICENSE", "installer/build/GO-PATENTS", "source-manifest.json"}
    if native:
        programs.add("InstalarComercio.app/Contents/MacOS/Instalar")
        expected.update(programs | {"InstalarComercio.app/Contents/Info.plist",
                                    "InstalarComercio.app/Contents/_CodeSignature/CodeResources"})
    seen = set()
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as f:
        stream = f.read((96 << 20) + 1)
    need(len(stream) <= 96 << 20, "Expanded file too large")
    with tarfile.open(fileobj=io.BytesIO(stream), mode="r:") as tar:
        for entry in tar:
            name = entry.name.removeprefix(prefix)
            rel = PurePosixPath(name)
            need(entry.name.startswith(prefix) and entry.isreg() and not entry.issparse()
                 and not rel.is_absolute() and str(rel) == name and ".." not in rel.parts
                 and re.fullmatch(r"[A-Za-z0-9._/-]+", name) and name not in seen
                 and len(seen) < 2048, "Unsupported package entry")
            seen.add(name)
            target = folder / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as out:
                out.write(tar.extractfile(entry).read())
            target.chmod(0o700 if name in programs else 0o600)
    manifest = (folder / "source-manifest.json").read_bytes()
    need(sha(manifest) == manifest_hash, "Inventory belongs to another release")
    info = json.loads(manifest)
    need(info["format"] == "hermes-comercio-source-v1" and info["license"] == "MIT", "Incorrect format")
    for item in info["files"]:
        name = item["path"]
        need(name in seen and name not in expected, "Duplicate or missing file")
        content = (folder / name).read_bytes()
        need(len(content) == item["bytes"] and sha(content) == item["sha256"], "Modified source")
        expected.add(name)
    need(seen == expected, "Inventory mismatch")


def desktop_reader(url):
    if url.startswith("https:"):
        target=urlsplit(url)
        need(target.hostname and target.scheme=="https" and not target.username and not target.password
             and not target.fragment and not target.query and target.port in (None,443)
             and re.fullmatch(r"/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*entrega\.json",target.path),
             "Publisher HTTPS manifest required")
        def read(name, limit):
            conn=HTTPSConnection(target.hostname,timeout=45)
            try:
                conn.request("GET",target.path[:-len("entrega.json")]+name)
                result=conn.getresponse()
                need(result.status==200,"Download unavailable or redirected")
                content=result.read(limit+1)
                need(0<len(content)<=limit,"Invalid release size")
                return content
            finally:
                conn.close()
    else:
        path=Path(url)
        need(path.is_absolute() and path.name=="entrega.json","Use the absolute path to entrega.json")
        def read(name,limit):
            file=path.parent/name
            need(file.is_file() and not file.is_symlink() and 0<file.stat().st_size<=limit,"Invalid file")
            return file.read_bytes()
    return read


def receive(url, key, destination, desktop=False):
    address = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{3,4})/entrega\.json", url)
    if desktop:
        read=desktop_reader(url)
    else:
        need(address and 1024 <= int(address[1]) <= 65535, "Only a trial URL on 127.0.0.1 is allowed")
        read=lambda name,limit:download(int(address[1]),name,limit)
    need(destination.is_absolute() and destination.name == "Hermes-Comercio", "Choose a new Hermes-Comercio folder")
    need(not destination.exists() and not destination.is_symlink(), "Destination already exists")
    need(key.is_file() and not key.is_symlink(), "Independent key missing")
    system = (platform.system() + "-" + platform.machine()).lower().replace("linux-x86_64", "linux-amd64")
    need(system in ("darwin-arm64", "linux-amd64"), "Unsupported platform")
    descriptor = read("entrega.json", 16384)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        signature = Path(temp) / "firma"
        signature.write_bytes(read("entrega.sig",4096))
        verified = subprocess.run(["openssl","dgst","-sha256","-verify",str(key.resolve()),"-signature",str(signature)],
                                  input=descriptor,capture_output=True,timeout=10)
        need(verified.returncode == 0, "Invalid publisher signature")
        info = json.loads(descriptor)
        if desktop:
            need(info["purpose"]=="desktop" and re.fullmatch(r"1\.0\.(0|[1-9][0-9]*)",info["version"]) and
                 info["channel"]==("release" if url.startswith("https:") else "candidate"),
                 "Does not match the requested Desktop channel")
            if url.startswith("https:"):
                need(info["url"]==url,"Incorrect Desktop origin")
        else:
            need(info["url"] == url and info["version"] == "0.1.0-lab.1"
                 and info["purpose"] == "laboratory", "Version, purpose or origin not authorized")
        name = system + ".tar.gz"
        data = read(name, 48 << 20)
        need(sha(data) == info["sha256"][name], "The artifact changed after signing")
        stage = Path(temp) / "Hermes-Comercio"
        stage.mkdir(mode=0o700)
        extract(data, info["sourceManifest"], stage,
                desktop and system=="darwin-arm64" and int(info["version"].split(".")[2])>=2)
        need(not destination.exists() and not destination.is_symlink(), "Destination already exists")
        stage.rename(destination)
    return name


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url")
    parser.add_argument("--desktop",action="store_true")
    parser.add_argument("--pub", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    try:
        print("Package verified", receive(args.url,args.pub,args.out,args.desktop))
    except (OSError, ValueError, KeyError, TypeError, tarfile.TarError, EOFError, HTTPException, subprocess.SubprocessError) as exc:
        raise SystemExit("Release rejected. " + str(exc))
