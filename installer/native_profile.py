"""Install a separate Commerce agent and the app-level Hermes Desktop extension."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import runpy
import shlex
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
PLUGIN = HERE.parent / "plugins/hermes-comercio"
jobs = runpy.run_path(str(HERE / "rutina.py"))
directory, private, save = (jobs[k] for k in ("directory", "private", "save"))


def require(test, message):
    if not test:
        raise ValueError(message)


def model_config(home, target, files, go):
    config = """
model:
  default: deepseek-v4.1-flash
  provider: opencode-go
  api_mode: chat_completions
auxiliary:
  title_generation:
    enabled: false
stt:
  enabled: false
onboarding:
  run: false
"""
    if go:
        # Hermes resolves the key into the profile's own secret scope at startup.
        # The profile stores no provider secret and no link to another agent's .env.
        try:
            runpy.run_path(str(HERE / "flash.py"))["credential"](home)
        except ValueError:
            raise ValueError("Configure exactly one OpenCode Go key in Hermes.") from None
        files["comercio_flash.py"] = (HERE / "flash.py").read_bytes()
        helper = """import os, sys
from pathlib import Path
import runpy
if os.getenv('HERMES_SECRET_KEY') != '' or sys.stdout.isatty():
    sys.exit(1)
helper = Path(__file__).resolve()
key = runpy.run_path(str(helper.with_name('comercio_flash.py')))['credential'](helper.parents[2])
print('OPENCODE_GO_API_KEY=' + key)
"""
        files["comercio_go.py"] = helper.encode()
        command = shlex.join([sys.executable, "-IB", str(target / "comercio_go.py")])
        config += "secrets:\n  command:\n    enabled: true\n    command: " + json.dumps(command) + "\n"
    return config.encode()


def care_config(base, instance):
    """Bind maintenance to the same private macOS service as the store."""
    label = "local.hermes.comercio." + instance
    plist = Path.home() / "Library/LaunchAgents" / (label + ".plist")
    if not plist.exists() and not plist.is_symlink():
        return None
    require(plist.resolve() == plist, "Invalid service path.")
    job = plistlib.loads(private(plist))
    arguments = [str(base / "verified/hermes-comercio"), "serve", "--root",
                 str(base / "hc-desktop"), "--instance", instance]
    require(job["Label"] == label and job["WorkingDirectory"] == str(base)
            and job["ProgramArguments"][-len(arguments):] == arguments,
            "The registered service belongs to another store.")
    env = {key: job["EnvironmentVariables"][key]
           for key in ("HC_PG_BIN", "PATH", "HC_HERMES_SRC", "HC_HERMES_PY")}
    require(all(isinstance(value, str) and all(Path(p).is_absolute() for p in value.split(":"))
                for value in env.values()), "The service requires absolute paths.")
    return json.dumps(dict(base=str(base), env=env)).encode()


def prepare(base, home, target, go):
    source, state = jobs["validate"](base)
    root = base / "hc-desktop"
    require(root == source.parents[3], "A private Desktop store is required.")
    jobs["inbox"](source, state)
    version = state["Version"]
    require(re.fullmatch(r"[1-9]\d*\.\d+\.\d+", version), "Incompatible version.")
    with tempfile.TemporaryDirectory(dir=base) as tmp:
        signed = Path(tmp) / "signed"
        verify = runpy.run_path(str(HERE / "lab.py"))["verify"]
        verify(root / "versions" / version, root / "editor.pub", signed, version)
        template = signed / "perfil"
        files = {"SOUL.md": (template / "SOUL.md").read_bytes(),
                 "comercio.json": private(source / "comercio.json"),
                 ".no-bundled-skills": b"", "native-desktop.json": b'{"desktop":true}\n'}
        files["SOUL.md"] += (
            "\nThe internal setup field step starts at zero. When speaking to the user, "
            "number the steps from 1 to 4. For example, step 0 means step 1.\n"
        ).encode()
        for skill in (template / "skills").glob("comercio-*/SKILL.md"):
            files[str(skill.relative_to(template))] = skill.read_bytes()
        files["config.yaml"] = (template / "config.yaml").read_bytes() + model_config(home, target, files, go)
    for name in ("__init__.py", "plugin.yaml", "client.py", "contract.py", "quote.py", "catalog_import.py",
                 "dashboard/manifest.json", "dashboard/plugin_api.py"):
        files["plugins/hermes-comercio/" + name] = (PLUGIN / name).read_bytes()
    care = care_config(base, state["ID"])
    if care:
        for name in ("native_care.py", "cuidados.py", "rutina.py", "guard.sh", "detect.py"):
            files["care/" + name] = (HERE / name).read_bytes()
        files["native-care.json"] = care
    # A standalone Desktop contribution is discovered globally. Its Python routes
    # and the local operator's private connection belong exclusively to comercio.
    entry = (PLUGIN / "desktop/plugin.js").read_bytes()
    require(entry.count(b"const nativeProfile = null") == 1, "This dashboard does not support the native profile.")
    panel = entry.replace(b"const nativeProfile = null", b"const nativeProfile = 'comercio'")
    return state["ID"], files, panel


def digest(data):
    return hashlib.sha256(data).hexdigest()


def install(base, home, go):
    directory(home, 0o022)
    profiles, desktop = home / "profiles", home / "desktop-plugins"
    target = profiles / "comercio"
    panel = desktop / "hermes-comercio"
    receipt = base / "native-install.json"
    instance, files, js = prepare(base, home, target, go)
    for parent in (profiles, desktop):
        parent.mkdir(mode=0o700, exist_ok=True)
        directory(parent, 0o022)
    paths = {target / name: content for name, content in files.items()}
    paths[panel / "plugin.js"] = js
    record = dict(home=str(home), instance=instance, go=go, files={})
    if receipt.exists():
        record = json.loads(private(receipt))
        require(record["instance"] == instance and record["home"] == str(home),
                "Check the previous installation and its store.")
    else:
        require(not any(p.exists() or p.is_symlink() for p in (target, panel)),
                "Another Commerce agent or dashboard exists. It was left intact.")
        # Reserve this pair before writing any files so a failed first installation
        # can be resumed without taking over a different agent or losing changes.
        save(receipt, json.dumps(record).encode())
    previous = record["files"]
    stale = target / "native-care.json"
    if stale not in paths and str(stale) in previous and stale.exists():
        directory(target)
        require(digest(private(stale)) == previous[str(stale)], "Check the custom local maintenance settings.")
        stale.unlink()
    changed = {}
    for path, data in paths.items():
        if path.is_symlink() or path.exists():
            directory(path.parent)
            current = digest(private(path))
            if current == digest(data):
                continue
            if str(path) in previous and path in (target / "config.yaml", target / "SOUL.md") and previous[str(path)] != current:
                require(path.name != "config.yaml" or record["go"] == go,
                        "Review model authorization in the custom configuration.")
                continue
            require(previous.get(str(path)) == current,
                    "Preserved local customization for " + path.name)
        changed[path] = data
    parents = {p for file in paths for p in file.parents if p.is_relative_to(target) or p == panel}
    for path in sorted(parents):
        path.mkdir(mode=0o700, exist_ok=True)
        directory(path)
    for name in ("home", "memories", "sessions", "skins", "logs", "plans", "workspace", "cron"):
        (target / name).mkdir(mode=0o700, exist_ok=True)
    for path, data in changed.items():
        save(path, data)
    save(receipt, json.dumps(dict(home=str(home), instance=instance, go=go,
                                  files={str(p):digest(b) for p,b in paths.items()})).encode())


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", type=Path)
    parser.add_argument("--home", type=Path, default=Path.home() / ".hermes")
    parser.add_argument("--go", action="store_true", help="Authorize the existing OpenCode Go key")
    args = parser.parse_args()
    directory(args.base)
    with (args.base / "work.id").open() as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        install(args.base, args.home, args.go)
    print("Installed the comercio profile. Open Hermes Desktop and select My business.")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error) if isinstance(error, ValueError) else
                 "Check the active store, private folder permissions and release signature.")
