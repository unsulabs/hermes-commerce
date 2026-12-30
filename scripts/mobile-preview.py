"""Start a separate, password-protected Hermes gateway for mobile practice."""
import argparse
import getpass
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import socket
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
PLUGIN = "hermes-comercio"
PORT = 9120


def configuration(host):
    if not re.fullmatch(r"[a-z0-9-]+\.[a-z0-9-]+\.ts\.net", host):
        raise SystemExit("Expected this computer's Tailscale DNS name.")
    return f"""webapp:
  enabled: true
  host: 127.0.0.1
  port: {PORT}
  public_url: {"https:" + "//" + host}
plugins:
  enabled: [{PLUGIN}]
model:
  default: deepseek-v4.1-flash
  provider: opencode-go
  api_mode: chat_completions
agent:
  disabled_toolsets: [terminal, file, browser, web, code_execution, delegation, cronjob, computer_use, skills, mcp, hermes_comercio]
memory:
  memory_enabled: false
  user_profile_enabled: false
security:
  allow_lazy_installs: false
auxiliary:
  title_generation:
    enabled: false
stt:
  enabled: false
"""


def install_preview(profile):
    target = profile / "plugins" / PLUGIN
    target.mkdir(parents=True)
    for name in ("__init__.py", "client.py", "contract.py", "quote.py", "plugin.yaml", "mobile.py"):
        shutil.copyfile(ROOT / "plugins" / PLUGIN / name, target / name)
    snapshot = dict(historical=True, name="Sample store",
                    products=[dict(name="Rice", family="Grains", saleUnit="kg", price=4000),
                              dict(name="Bag", family="Supplies", saleUnit="piece", price=500)],
                    lots=[dict(name="Rice", grams=3000)])
    (profile / "historical-menu.json").write_text(json.dumps(snapshot))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="check dependencies without starting a gateway")
    args = parser.parse_args()
    os.umask(0o077)
    src, python = runpy.run_path(str(ROOT / "installer/detect.py"))["detect"]()
    status = json.loads(subprocess.check_output(["tailscale", "status", "--json"], timeout=10))
    if status.get("BackendState") != "Running" or not status["Self"]["Online"]:
        raise SystemExit("Connect Tailscale first.")
    host = status["Self"]["DNSName"].rstrip(".")
    config = configuration(host)
    serve = json.loads(subprocess.check_output(["tailscale", "serve", "status", "--json"], timeout=10))
    if any((serve.get("AllowFunnel") or {}).values()):
        raise SystemExit("Public access is enabled. Disable Funnel before continuing.")
    if not (src / "hermes_cli/plugin_choices.py").is_file():
        raise SystemExit("This Hermes installation lacks interactive plugin choices.")
    if args.check:
        print("Hermes and Tailscale detected. No changes made.")
        if serve.get("Web") or serve.get("TCP"):
            print("An existing Serve route prevents a new preview on this machine.")
        return
    if serve.get("Web") or serve.get("TCP"):
        raise SystemExit("This device already serves traffic. Use a separate preview computer.")
    if not os.isatty(0):
        raise SystemExit("Run in a private interactive terminal.")
    with socket.socket() as probe:
        try:
            probe.bind(("127.0.0.1", PORT))
        except OSError:
            raise SystemExit("Port 9120 is unavailable. Leave existing services running and use another computer.")
    with tempfile.TemporaryDirectory(prefix="hermes-commerce-") as directory:
        home = Path(directory)
        profile = home / ".hermes"
        for folder in ("runtime", "state"):
            (home / folder).mkdir(mode=0o700)
        install_preview(profile)
        (profile / "config.yaml").write_text(config)
        env = dict(PATH=os.environ["PATH"], USER=getpass.getuser(), HOME=directory,
                   HERMES_HOME=str(profile), HERMES_RUNTIME_DIR=str(home/"runtime"),
                   HERMES_INSTALL_STATE_DIR=str(home/"state"), HERMES_DISABLE_LAZY_INSTALLS="1",
                   HC_PRIVATE_HISTORY="1")
        cli = [str(python), "-B", "-m", "hermes_cli.main"]
        password = getpass.getpass("New temporary password (16+ characters): ")
        if len(password.strip()) < 16 or password != getpass.getpass("Repeat password: "):
            raise SystemExit("Use matching passwords of at least 16 characters.")
        subprocess.run(cli + ["webapp", "password", "--username", "commerce", "--password-stdin"],
                       cwd=src, env=env, input=password+"\n", text=True, check=True)
        del password
        print("Connect to", "https:" + "//" + host + ":443", "as commerce after starting private Serve.")
        print("End Serve before stopping this gateway. Temporary sessions are discarded on exit.", flush=True)
        subprocess.run(cli + ["gateway", "run"], cwd=src, env=env, check=True)


if __name__ == "__main__":
    main()
