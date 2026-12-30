"""Bootstrap desktop or lab from a trusted working copy. No changes to login services."""
import argparse
import fcntl
from functools import partial
import hashlib
from http.client import HTTPConnection, HTTPException
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import plistlib
import re
import runpy
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time


DESKTOP = os.environ.get("HC_DESKTOP") == "1"
VERSION = "1.0.4" if DESKTOP else "0.1.0-lab.1"
BUILD = Path(__file__).resolve().parent / "build"
MARKER = "hermes-comercio-desktop-work-v1" if DESKTOP else "hermes-comercio-work-v1"


class Silent(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def verify(source, pub, dest, version=VERSION):
    if source.is_symlink() or any(entry.is_symlink() for entry in source.rglob("*")):
        raise SystemExit("Releases cannot contain symlinks")
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(Silent, directory=source)) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{server.server_port}"
        try:
            subprocess.run([BUILD / "verify-lab", "--url", origin, "--origin", origin, "--pub", pub,
                            "--version", version, "--out", dest], check=True)
        finally:
            server.shutdown()


def setup(base, root):
    assets = base / "assets"
    if not assets.exists():
        if (Path("../source-manifest.json").is_file()
                and not (Path(os.environ["HC_NPM_CACHE"]) / "_cacache").is_dir()):
            raise SystemExit("Local dependencies missing. To approve the download, run "
                             'bash installer/lab.sh preparar-cache "$lab" --descargar and repeat setup.')
        with tempfile.TemporaryDirectory(dir=base) as tmp:
            fresh = Path(tmp) / "prepared"
            fresh.mkdir()
            subprocess.run([sys.executable, "-IB", "engine.py", fresh / "engine", "--compile",
                            "--cache", os.environ["HC_NPM_CACHE"]], check=True)
            subprocess.run([BUILD / "lab-release", "--generate", fresh / "editor"], check=True)
            subprocess.run([BUILD / "lab-release", "--key", fresh / "editor/firmante.key",
                            "--engine", fresh / "engine", "--out", fresh / "release", "--version", VERSION],
                           check=True)
            fresh.rename(assets)
    editor = assets / "editor/editor.pub"
    with tempfile.TemporaryDirectory(dir=base) as tmp:
        bundle = Path(tmp) / "verified"
        verify(assets / "release", editor, bundle)
        cli = bundle / "hermes-comercio"
        installed = base / "verified"
        if not installed.exists():
            bundle.rename(installed)
            bundle, cli = installed, installed / "hermes-comercio"
        elif cli.read_bytes() != (installed / "hermes-comercio").read_bytes():
            raise SystemExit("The installed binary changed. Review required.")
        common = ["--root", root, "--engine", assets / "engine"]
        subprocess.run([cli, "plan", *common], check=True)
        subprocess.run([cli, "install", *common, "--bundle", bundle, "--pub", editor, "--version", VERSION],
                       check=True)


def import_archive(base, root, command, ident):
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise SystemExit("Use a private terminal to review the source.")
    if not shutil.which("age"):
        raise SystemExit("Reading an encrypted backup requires the age executable.")
    command[1] = "validate-engine"
    subprocess.run(command, check=True, stdout=subprocess.DEVNULL)
    state = json.loads((root / "state.json").read_text())
    engine = root / "engines" / state["Version"]
    print("Use an authorized encrypted live-1 backup. Never paste your key or personal details.")
    print("This creates a copy for review and leaves the current store intact.")
    files = {}
    for key, prompt in (("archive","Path to the .age file "), ("identity","Path to the private age identity file ")):
        path = Path(input(prompt).strip()).expanduser()
        if not path.is_absolute() or path.is_symlink() or not path.is_file():
            raise SystemExit("Enter the absolute path to a private local file.")
        files[key] = str(path.resolve(strict=True))
    digest = input("Backup SHA-256 obtained independently ").strip().lower()
    if not re.fullmatch("[a-f0-9]{64}",digest):
        raise SystemExit("Incorrect checksum.")
    with tempfile.NamedTemporaryFile(dir=base,mode="w") as config:
        json.dump(dict(files,root=str(root),instance=ident,digest=digest),config)
        config.flush()
        result = json.loads(subprocess.check_output(["node","scripts/desktop-import.mjs",config.name],cwd=engine))
    if result.get("status") != "REVIEW_REQUIRED" or not re.fullmatch(r"[a-f0-9-]{36}",result.get("id","")):
        raise SystemExit("The backup did not reach the review stage.")
    path = root / "backups" / result["id"] / "import.json"
    report = json.loads(path.read_text())
    print("Private report",path)
    print("Summary for reconciliation",json.dumps(report["summary"],ensure_ascii=True))
    print("Backup awaiting review",result["id"])
    print("Review SHA-256",result["expectedDigest"])
    print("Check balances and inventory before approving recovery in option 8.")


def update(base, root, command):
    # Only a verified source package may create an installation-local envelope.
    # The original trust anchor stays pinned across revisions and rollbacks.
    prior = json.loads((root / "state.json").read_text())["Version"]
    if prior == VERSION:
        raise SystemExit("This version is already installed.")
    if (not re.fullmatch(r"[1-9]\d*\.\d+\.\d+", prior)
            or tuple(map(int,prior.split("."))) >= tuple(map(int,VERSION.split(".")))):
        raise SystemExit("Use the rollback option to restore the previous version.")
    if not sys.stdin.isatty() or input("Have you verified the release source? Type UPDATE to proceed. ").strip() != "UPDATE":
        raise SystemExit("Canceled.")
    with tempfile.TemporaryDirectory(dir=base) as tmp:
        stage = Path(tmp)
        editor = base / "assets/editor"
        subprocess.run([sys.executable, "-IB", "engine.py", stage / "engine", "--compile",
                        "--cache", os.environ["HC_NPM_CACHE"]], check=True)
        subprocess.run([BUILD / "lab-release", "--key", editor / "firmante.key",
                        "--engine", stage / "engine", "--out", stage / "release", "--version", VERSION],
                       check=True)
        verify(stage / "release",root / "editor.pub",stage / "verified")
        subprocess.run([*command, "--version", VERSION, "--engine", stage / "engine",
                        "--bundle", stage / "verified", "--pub", root / "editor.pub"], check=True)


def quote(value):
    if any(ord(c) < 32 for c in value):
        raise SystemExit("Unsupported systemd path")
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%') + '"'


def login(base, command, ident, kind):
    if kind not in ("launchd", "systemd"):
        raise SystemExit("Requires launchd or systemd")
    env = {key: os.environ[key] for key in ("HC_HERMES_SRC", "HC_HERMES_PY", "HC_PG_BIN")}
    bins = [str(Path(p).parent) for p in (shutil.which("node"), shutil.which("tesseract")) if p]
    env["PATH"] = ":".join(dict.fromkeys([*bins, "/usr/bin", "/bin", "/usr/sbin", "/sbin"]))
    label = "local.hermes.comercio." + ident
    if kind == "launchd":
        dest = base / (label + ".plist")
        data = plistlib.dumps(dict(Label=label, ProgramArguments=command, RunAtLoad=True,
                                   EnvironmentVariables=env, WorkingDirectory=str(base)))
    else:
        dest = base / (label + ".service")
        lines = ["[Unit]", "Description=Hermes Commerce Desktop" if DESKTOP else "Description=Hermes Commerce LAB", "", "[Service]", "Type=simple",
                 "ExecStart=" + " ".join(quote(arg).replace("$", "$$") for arg in command),
                 "KillMode=mixed", "TimeoutStopSec=90",
                 *["Environment=" + quote(k+"="+v) for k, v in env.items()],
                 "", "[Install]", "WantedBy=default.target", ""]
        data = "\n".join(lines).encode()
    with dest.open("xb") as output:
        output.write(data)
    print(dest)


def choose_local():
    print("The model can read what you type in this trial. Use a trusted local server.")
    number = input("Local model server port [8080] ").strip() or "8080"
    if not re.fullmatch(r"[1-9][0-9]{3,4}", number) or not 1024 <= int(number) <= 65535:
        raise SystemExit("Enter a port number from 1024 to 65535.")
    # No DNS, redirects, proxy configuration or inherited provider credentials.
    conn = HTTPConnection("127.0.0.1", int(number), timeout=4)
    try:
        conn.request("GET", "/v1/models")
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError()
        raw = response.read(65537)
        if len(raw)>65536:
            raise ValueError()
        data = json.loads(raw)
        models = [row["id"] for row in data["data"] if isinstance(row, dict)
                  and isinstance(row.get("id"), str) and re.fullmatch(r"[a-zA-Z0-9_.:/+-]{1,128}", row["id"])]
        if not 1 <= len(models) <= 50:
            raise ValueError()
    except (OSError, HTTPException, ValueError, KeyError, TypeError):
        raise SystemExit("No models found. Check that your local server responds at /v1/models.")
    finally:
        conn.close()
    for i, name in enumerate(models, 1):
        print(f"  {i}. {name}")
    selected = input("Select a model number [1] ").strip() or "1"
    if not selected.isascii() or not selected.isdigit() or len(selected) > 2 or not 1 <= int(selected) <= len(models):
        raise SystemExit("Choose a number from the list.")
    model = models[int(selected)-1]
    return "http://127.0.0.1:" + number + "/v1", model


def consent(model,manual=False):
    print(f"My business will open in a temporary Hermes Desktop session with {model}.")
    if manual:
        print("Controls and checkout only. No chat provider is configured.")
    mode = input("1. Open workspace   2. Test dashboard and close   Any other key cancels " if manual else "1. Open workspace   2. Test chat and close   Any other key cancels ").strip()
    if mode not in ("1", "2"):
        raise SystemExit("Canceled. Hermes Desktop did not open.")
    print("Practice with fictional data only. macOS will restrict networking to this device.")
    print("This test build requires disabling the internal Chromium sandbox.")
    print("Only open the signed dashboard. Do not open external links or files.")
    if input("Type TRIAL to authorize this temporary session or press Enter to cancel. ").strip() != "TRIAL":
        raise SystemExit("Canceled. Hermes Desktop did not open.")
    return "3" if manual and mode=="2" else mode


def desktop(base, root, command,offline=None):
    openai = command[1] == "chat-openai"
    terminal = openai or command[1] == "chat-go"
    web = command[1] in ("panel-web","panel-web-go")
    cloud = terminal or command[1] in ("escritorio-go","panel-web-go")
    desktop = Path(os.environ["HC_HERMES_SRC"]) / "apps/desktop"
    if web:
        import socket
        if not (desktop / "dist-webapp/index.html").is_file():
            raise SystemExit("The compiled Webapp is missing from your Hermes installation.")
        if not sys.stdin.isatty() or not sys.stdout.isatty():
            raise SystemExit("Open a private terminal to use the web dashboard.")
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            web_port = probe.getsockname()[1]
    if not terminal and not web and (sys.platform != "darwin" or os.environ.get("HC_LOOPBACK_GUARD") != "1" or not all((desktop / f).exists() for f in
            ["dist", "node_modules/@playwright/test/index.mjs", "e2e/ui-preferences-seed.ts",
             "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"])):
        raise SystemExit("This option requires macOS and a compiled Hermes Desktop build with its testing tools.")
    command[1] = "session-check"
    if subprocess.run(command, stdout=subprocess.DEVNULL).returncode:
        raise SystemExit("Run doctor and restart the service before opening Desktop.")
    state = json.loads((root / "state.json").read_text())
    version = state["Version"]
    if (not DESKTOP and version != VERSION) or state["Profile"] != "comercio":
        raise SystemExit("The Desktop version and profile must match this installation.")
    connection = root / "home/.hermes/profiles/comercio/comercio.json"
    link = json.loads(connection.read_text())
    expected = "http://127.0.0.1:" + str(state["Port"])
    credential = "device-" + state["Recovery"]["Name"] if state.get("Recovery") else "device"
    if link != {"url": expected, "token": (root / (credential + ".secret")).read_text()}:
        raise SystemExit("The profile does not match the active service.")
    nonce = "local-demo-only"
    if offline:
        url, model = offline, "chat-disabled"
    elif cloud:
        nonce = os.environ.pop("HC_FLASH_NONCE","")
        port = os.environ.pop("HC_FLASH_PORT","")
        if not re.fullmatch("[a-f0-9]{64}",nonce) or not re.fullmatch("[0-9]{4,5}",port):
            raise SystemExit("Use the OpenCode Go setup assistant.")
        url, model = "http://127.0.0.1:"+port+"/v1", "gpt-6-sol" if openai else "deepseek-v4.1-flash"
    else:
        url, model = choose_local()
    if web:
        print("Owner only. Hermes Webapp can access files and the terminal on this computer.")
        print("Use a private window with extensions disabled. Never share the link or paste it into chat.")
        if input("Type OWNER to continue. ").strip() != "OWNER":
            raise SystemExit("Canceled.")
        mode = "web"
    else:
        mode = input("1. Chat   2. Ask for the store name and exit   Any other key cancels ").strip() if terminal else consent(model, bool(offline))
    if terminal and mode not in ("1","2"):
        raise SystemExit("Canceled.")
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="hc-desktop-") as tmp:
        work = Path(tmp)
        package = root / "versions" / version
        verify(package if DESKTOP else base / "assets/release", root / "editor.pub", work / "signed",version)
        if (work / "signed/release.json").read_bytes() != (package / "release.json").read_bytes():
            raise SystemExit("The verified release differs from the installed version.")
        home = work / "home"
        target = home / ".hermes"
        shutil.copytree(work / "signed/perfil", target)
        shutil.copytree(target / "plugins/hermes-comercio/desktop", target / "desktop-plugins/hermes-comercio")
        (target / "comercio.json").write_text(json.dumps(link))
        with (target / "config.yaml").open("a") as config:
            if web:
                config.write(f"\nwebapp:\n  enabled: true\n  host: 127.0.0.1\n  port: {web_port}\n")
            config.write(f"""
model:
  default: {json.dumps(model)}
  provider: custom
  api_mode: chat_completions
  base_url: {url}
custom_providers:
  - name: Local
    base_url: {url}
    key_env: OPENAI_API_KEY
auxiliary:
  title_generation:
    enabled: false
onboarding:
  run: false
stt:
  enabled: false
""")
        (target / ".env").write_text("OPENAI_API_KEY="+nonce+"\nOPENAI_BASE_URL=" + url + "\n")
        env = {k: os.environ[k] for k in ("PATH", "HC_HERMES_SRC", "HC_HERMES_PY", "HC_LOOPBACK_GUARD")}
        env.update(HOME=str(home), HERMES_HOME=str(target))
        if DESKTOP:
            env.update(USER="hc_desktop", HC_DESKTOP="1")
        else:
            env.update(USER="hc_lab", HC_E2E_CONSENT="TRIAL")
        if web:
            env["HERMES_WEBAPP_DIST"] = str(desktop / "dist-webapp")
        if terminal or web:
            env.update(OPENAI_API_KEY=nonce,OPENAI_BASE_URL=url,
                       HERMES_DISABLE_LAZY_INSTALLS="1",UV_OFFLINE="1",PIP_NO_INDEX="1",
                       HERMES_RUNTIME_DIR=str(home/"runtime"),HERMES_INSTALL_STATE_DIR=str(home/"state"))
            boot = """
import sys
def local(event,args):
    if event in ('socket.connect','socket.getaddrinfo','socket.sendto'):
        if event!='socket.getaddrinfo' and args[0].family==socket.AF_UNIX:
            return
        dest=args[0] if event=='socket.getaddrinfo' else args[1]
        if (dest[0] if isinstance(dest,tuple) else dest) not in ('127.0.0.1','::1','localhost'):
            raise PermissionError('loopback only')
import socket
sys.addaudithook(local)
sys.path.insert(0,sys.argv.pop(1))
import os
if sys.argv[1]=='chat':
    sys.argv.extend(['--api-key',os.environ['OPENAI_API_KEY']])
import hermes_bootstrap
from hermes_cli.main import main
sys.exit(main())
"""
            args = ["chat","--provider","custom","--base-url",url,"--model",model]
            if mode == "2":
                args.extend(["--oneshot","-Q","-q","Use comercio_resumen and reply with only the business name."])
            prefix = [env["HC_HERMES_PY"],"-IB","-c",boot,env["HC_HERMES_SRC"]]
            with subprocess.Popen([*prefix,"gateway","run","--no-supervise"],env=env,cwd=target,
                                  stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL) as gateway:
                try:
                    for _ in range(300):
                        if gateway.poll() is not None:
                            raise SystemExit("Hermes could not start the temporary gateway.")
                        if (target/"gateway.lock").exists() and (not web or (target/"webapp/session-token").is_file()):
                            break
                        time.sleep(.1)
                    else:
                        raise SystemExit("Hermes did not confirm the temporary gateway.")
                    if web:
                        result = subprocess.run([*prefix,"webapp","--no-open"],env=env,cwd=target,
                            stdin=subprocess.DEVNULL,capture_output=True,text=True,timeout=30)
                        links = [line.strip() for line in result.stdout.splitlines()
                                 if re.fullmatch(rf"http://127\.0\.0\.1:{web_port}/webapp/launch#[!-~]+",line.strip())]
                        if result.returncode or len(links) != 1 or gateway.poll() is not None:
                            raise SystemExit("Hermes did not provide private local access.")
                        print("Open this single-use link on this computer now.", flush=True)
                        print(links[0],flush=True)
                        print("When Hermes loads, open this page in the same tab.")
                        print(f"http://127.0.0.1:{web_port}/#/capabilities?tab=plugins&plugin=hermes-comercio")
                        print("Enable Desktop, press Escape and select My business in the sidebar.")
                        input("Close the private window and press Enter to stop the dashboard. ")
                    elif subprocess.call([*prefix,*args],env=env,cwd=target):
                        raise SystemExit("Chat interrupted. Your store is still available.")
                finally:
                    gateway.terminate()
                    try:
                        gateway.wait(15)
                    except subprocess.TimeoutExpired:
                        gateway.kill()
            return
        if cloud:
            env["HC_PROVIDER"]="go"
        try:
            subprocess.run(["node", "escritorio.mjs", mode], env=env, check=True)
        finally:
            runpy.run_path("stop_trial.py")["stop"](home)
        if mode == "2":
            with tempfile.NamedTemporaryFile(dir=root, delete=False) as f:
                f.write(f'{state["ID"]} {VERSION}'.encode())
            os.replace(f.name, root / "desktop-check")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["setup", "start", "stop", "doctor", "session", "session-check",
                                           "uninstall", "login-config", "maintenance", "activate-recovery",
                                           "rollback-recovery", "resume-service", "escritorio", "escritorio-go", "chat-go", "panel", "panel-web", "panel-web-go", "ensayo",
                                           "update", "rollback", "chat-openai", "import"])
    parser.add_argument("base", type=Path)
    parser.add_argument("kind", nargs="?", choices=["launchd", "systemd"])
    args = parser.parse_args()
    base = args.base.parent.resolve(strict=True) / args.base.name
    root = base / ("hc-desktop" if DESKTOP else "hc-lab-local")
    if DESKTOP:
        if args.action in ("session","panel","escritorio","escritorio-go","ensayo"):
            raise SystemExit("Use panel-web or an authorized chat from the Desktop menu.")
        if any(root.is_relative_to(p) for p in ("/tmp","/private/tmp","/var/tmp","/private/var/tmp","/dev/shm","/run")):
            raise SystemExit("Use a private, persistent directory.")
    elif args.action in ("update","rollback","chat-openai","import"):
        raise SystemExit("This option requires Desktop.")
    if len(bytes(root)) > 76 or any(c in str(root) for c in "'\n\r\\,"):
        raise SystemExit("Enter a shorter, simpler private path")
    if args.action == "setup" and not base.exists():
        base.mkdir(mode=0o700)
        (base / "work.id").write_text(MARKER)
    mode = base.lstat()
    if (not stat.S_ISDIR(mode.st_mode) or mode.st_mode & 0o077 or mode.st_uid != os.getuid()
            or (base / "work.id").is_symlink() or not (base / "work.id").is_file() or (base / "work.id").read_text() != MARKER):
        raise SystemExit("Directory is not private or belongs to another user")
    os.environ["HOME"] = str(base)
    with (base / "work.id").open() as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        pinned = base / "desktop-instance.id"
        if DESKTOP and (pinned.is_symlink() or root.is_symlink() or (root / "state.json").is_symlink()):
            raise SystemExit("Store identity files must not be symlinks.")
        if DESKTOP and pinned.exists():
            if not (root / "state.json").is_file() or pinned.read_text() != json.loads((root / "state.json").read_text()).get("ID"):
                raise SystemExit("The original store is missing or its identity changed. Check the drive before proceeding.")
        if args.action == "setup":
            setup(base, root)
        ident = json.loads((root / "state.json").read_text())["ID"]
        if len(ident) != 32 or any(c not in "0123456789abcdef" for c in ident):
            raise SystemExit("Invalid instance")
        if DESKTOP and not pinned.exists():
            if args.action != "setup":
                raise SystemExit("External identity missing. Resume verified setup at the same path.")
            with pinned.open("x") as f:
                f.write(ident)
                f.flush()
                os.fsync(f.fileno())
        cli = base / "verified/hermes-comercio"
        original = base / "assets/release/hermes-comercio"
        if hashlib.sha256(original.read_bytes()).digest() != hashlib.sha256(cli.read_bytes()).digest():
            raise SystemExit("Local binary differs from the release")
        action = "doctor" if args.action == "setup" else args.action
        command = [str(cli), action, "--root", str(root), "--instance", ident]
        if action == "import":
            import_archive(base,root,command,ident)
            return
        if action == "update":
            update(base,root,command)
            return
        if action == "rollback" and (not sys.stdin.isatty() or
                input("Type ROLLBACK to restore the previous version and retain sales. ").strip() != "ROLLBACK"):
            raise SystemExit("Canceled.")
        if action == "ensayo":
            command[1] = "session-check"
            subprocess.run(command, check=True, stdout=subprocess.DEVNULL)
            runpy.run_path("ensayo.py")["run"](base,root,cli)
            return
        if action in ("panel", "panel-web"):
            # Reserve the local port without listening so no other process can receive chat.
            import socket
            with socket.socket() as reserved:
                reserved.bind(("127.0.0.1",0))
                desktop(base,root,command,"http://127.0.0.1:%d/v1" % reserved.getsockname()[1])
            return
        if action in ("escritorio", "escritorio-go", "chat-go", "panel-web-go", "chat-openai"):
            desktop(base, root, command)
            return
        if action == "login-config":
            command[1] = "serve"
            login(base, command, ident, args.kind)
            return
    os.execv(cli, command)


if __name__ == "__main__":
    try:
        main()
    except (EOFError, OSError, RuntimeError, AssertionError, subprocess.CalledProcessError) as exc:
        raise SystemExit(str(exc))
