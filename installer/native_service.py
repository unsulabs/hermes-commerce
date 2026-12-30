"""macOS login service for an existing, private Desktop installation.

Use install once with the store stopped. The agent supervises the engine only.
No provider tokens, shell startup files, or sources from the checkout are needed.
Uninstall stops this agent and leaves every business file intact.
"""
import argparse
import fcntl
import json
import os
from pathlib import Path
import plistlib
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import time


def require(ok, message):
    if not ok:
        raise ValueError(message)


def private(path, directory=False):
    st = path.lstat()
    require(path.resolve() == path and st.st_uid == os.getuid() and not st.st_mode & 0o077
            and (path.is_dir() if directory else path.is_file()), "Invalid private path " + str(path))
    return path


def version(pg):
    require(pg.is_absolute(), "Enter an absolute path to PostgreSQL 18.")
    for name in ("postgres", "psql", "pg_ctl", "pg_dump", "pg_restore", "initdb"):
        line = subprocess.check_output([pg/name, "--version"], text=True, timeout=10)
        require("(PostgreSQL) 18." in line, "PostgreSQL 18 is required.")


def copy_postgres(source, target):
    """Relocate a self-contained source build only. Never modify a system installation."""
    version(source)
    origin = source.parent
    require(source.name == "bin" and not target.exists() and not target.is_symlink()
            and (origin/"lib/libpq.5.dylib").is_file() and (origin/"share/postgres.bki").is_file(),
            "Use a self-contained PostgreSQL 18 distribution.")
    with tempfile.TemporaryDirectory(dir=target.parent) as temp:
        stage = Path(temp)/"postgres"
        stage.mkdir()
        for name in ("bin", "lib", "share"):
            shutil.copytree(origin/name, stage/name, symlinks=True)
        for path in stage.rglob("*"):
            if path.is_symlink():
                require(path.resolve(strict=True).is_relative_to(stage), "External link in PostgreSQL.")
        files = [p for p in [*(stage/"bin").iterdir(), *(stage/"lib").rglob("*.dylib")]
                 if p.is_file() and not p.is_symlink()]
        for path in files:
            links = subprocess.check_output(["/usr/bin/otool", "-L", path], text=True)
            args = []
            for line in links.splitlines()[1:]:
                dep = line.strip().split(" (compatibility version", 1)[0]
                if dep.startswith(("/usr/lib/", "/System/Library/", "@loader_path/", "@executable_path/")):
                    continue
                absolute = Path(dep)
                require(absolute.is_relative_to(origin/"lib") and absolute.is_file(),
                        "External PostgreSQL dependency " + dep)
                new = stage/absolute.relative_to(origin)
                relocated = "@loader_path/" + os.path.relpath(new, path.parent)
                args.extend(["-id", relocated] if new == path else ["-change", dep, relocated])
            if args:
                subprocess.run(["/usr/bin/install_name_tool", *args, path], check=True, capture_output=True)
                subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", path],
                               check=True, capture_output=True)
        version(stage/"bin")
        stage.rename(target)


def environment(base, args):
    src, py = runpy.run_path(str(Path(__file__).with_name("detect.py")))["detect"]()
    local = base/"native-postgresql-18"
    pg = args.pg_bin or Path(os.environ.get("HC_PG_BIN", "/opt/homebrew/opt/postgresql@18/bin"))
    if args.copy_postgres or (local.exists() and not args.pg_bin):
        if not local.exists():
            copy_postgres(pg.resolve(strict=True), local)
        pg = private(local, True)/"bin"
    version(pg)
    node = shutil.which("node")
    require(node and subprocess.check_output([node, "--version"], text=True).startswith("v26."),
            "Node 26 is required.")
    dirs = [str(Path(p).parent) for p in (node, shutil.which("tesseract")) if p]
    require(not any(Path(p).resolve().is_relative_to(Path("/") / "Volumes") for p in (src, py, pg, *dirs)),
            "Install dependencies locally or use --copy-postgres with a self-contained distribution.")
    return dict(HC_HERMES_SRC=str(src), HC_HERMES_PY=str(py), HC_PG_BIN=str(pg),
                PATH=":".join(dict.fromkeys([*dirs, "/usr/bin", "/bin", "/usr/sbin", "/sbin"])))


def launch(*args, check=True):
    return subprocess.run(["/bin/launchctl", *args], check=check, capture_output=True, text=True, timeout=100)


def manage(args, base):
    root = private(base/"hc-desktop", True)
    ident = private(base/"desktop-instance.id").read_text()
    require(re.fullmatch(r"[0-9a-f]{32}", ident)
            and private(base/"work.id").read_text() == "hermes-comercio-desktop-work-v1"
            and private(root/"desktop-production.id").read_text() == "hermes-comercio-desktop-v1",
            "No valid Desktop installation found.")
    state = json.loads(private(root/"state.json").read_bytes())
    require(state["ID"] == ident, "The store identity changed.")
    label = "local.hermes.comercio." + ident
    domain = "gui/" + str(os.getuid())
    service = domain + "/" + label
    folder = Path.home()/"Library/LaunchAgents"
    folder.mkdir(exist_ok=True)
    require(folder.resolve() == folder and folder.stat().st_uid == os.getuid(), "Invalid login items folder.")
    plist = folder/(label + ".plist")
    cli = base/"verified/hermes-comercio"
    prefix = ["/usr/bin/sandbox-exec", "-p", '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))', str(cli)]
    flags = ["--root", str(root), "--instance", ident]
    command = [*prefix, "serve", *flags]

    def current():
        result = launch("print", service, check=False)
        if result.returncode:
            require(result.returncode == 113 or "Could not find service" in result.stderr,
                    "Could not query the user service.")
            return ""
        require("path = " + str(plist) + "\n" in result.stdout, "Another service already uses this identifier.")
        return result.stdout

    loaded = current()
    job = None
    if plist.exists() or plist.is_symlink():
        job = plistlib.loads(private(plist).read_bytes())
        require(job["Label"] == label and job["ProgramArguments"] == command
                and job["WorkingDirectory"] == str(base), "The existing service belongs to another installation.")
    require(job or not loaded, "The registered service has no local file.")
    if args.action == "uninstall":
        if loaded:
            launch("bootout", service)
            for _ in range(160):
                if not current():
                    break
                time.sleep(.5)
            require(not current(), "The store is still shutting down.")
        if job:
            plist.unlink()
        print("Automatic startup disabled. Your data is intact.")
        return

    require(private(cli).read_bytes() == private(base/"assets/release/hermes-comercio").read_bytes(),
            "The store executable does not match this release.")
    if args.action == "install":
        if not loaded:
            require(state["Phase"] == "stopped" and not (root/"pgdata/postmaster.pid").exists()
                    and not (root/"socket/api.ctl").exists(), "Stop the store before registering the service.")
            env = environment(base, args)
            desired = dict(Label=label, ProgramArguments=command, WorkingDirectory=str(base),
                           EnvironmentVariables=env, RunAtLoad=True, KeepAlive=dict(SuccessfulExit=False),
                           ThrottleInterval=30, ExitTimeOut=90, Umask=0o077)
            if job:
                require(job == desired, "Uninstall the previous service before changing dependencies.")
            else:
                with tempfile.NamedTemporaryFile(dir=folder, delete=False) as out:
                    plistlib.dump(desired, out)
                try:
                    os.link(out.name, plist)
                finally:
                    os.unlink(out.name)
            job = desired
            launch("bootstrap", domain, str(plist))
        elif "state = running" not in loaded:
            launch("kickstart", service)
    require(job, "Service is not installed.")
    env = job["EnvironmentVariables"]
    timeout = time.monotonic() + (90 if args.action == "install" else 0)
    while True:
        if "state = running" in current() and (root/"socket/api.ctl").exists():
            result = subprocess.run([*prefix, "session-check", *flags], env=env, cwd=base,
                                    timeout=35, capture_output=True)
            if result.returncode == 0:
                print("Login service running. Commerce session verified.")
                return
        require(time.monotonic() < timeout, "The service did not confirm a valid session. Check diagnostics.")
        time.sleep(.5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("install", "status", "uninstall"))
    parser.add_argument("base", type=Path)
    parser.add_argument("--pg-bin", type=Path)
    parser.add_argument("--copy-postgres", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        require(sys.platform == "darwin" and os.getuid() != 0, "Use a private macOS account.")
        base = private(args.base, True)
        with private(base/"work.id").open() as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            manage(args, base)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError, plistlib.InvalidFileException) as error:
        sys.exit(str(error))
