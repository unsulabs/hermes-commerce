"""Validate local launch descriptions and exercise the foreground runner manually."""
import configparser
import os
from pathlib import Path
import plistlib
import shlex
import shutil
import subprocess
import sys
import time


def check(base):
    plist, = base.glob("local.hermes.comercio.*.plist")
    unit, = base.glob("local.hermes.comercio.*.service")
    if shutil.which("plutil"):
        subprocess.run(["plutil", "-lint", plist], check=True)
    if shutil.which("systemd-analyze"):
        subprocess.run(["systemd-analyze", "--user", "verify", unit], check=True)
    job = plistlib.loads(plist.read_bytes())
    assert job["RunAtLoad"] and job["Label"] == unit.stem
    env = job["EnvironmentVariables"]
    assert set(env) == {"PATH", "HC_HERMES_PY", "HC_HERMES_SRC", "HC_PG_BIN"}
    config = configparser.ConfigParser(interpolation=None, strict=False)
    config.read(unit)
    assert config.get("Install", "WantedBy") == "default.target"
    assert config.get("Service", "Type") == "simple"
    cmd = shlex.split(config.get("Service", "ExecStart").replace("%%", "%").replace("$$", "$"))
    root = base / "hc-lab-local"
    assert cmd == job["ProgramArguments"]
    assert cmd[0] == str(base / "verified/hermes-comercio") and cmd[1:5] == ["serve", "--root", str(root), "--instance"]
    assert cmd[5] == unit.stem.removeprefix("local.hermes.comercio.") and len(cmd) == 6
    assert not (root / "pgdata/postmaster.pid").exists()
    with subprocess.Popen(cmd, cwd=base, env=env) as proc:
        try:
            for _ in range(120):
                assert proc.poll() is None
                if (root / "socket/api.ctl").exists():
                    result = subprocess.run([cmd[0], "doctor", *cmd[2:]], cwd=base, env=env, capture_output=True)
                    if result.returncode == 0:
                        break
                time.sleep(0.5)
            else:
                raise AssertionError("servicio sin diagnostics")
        finally:
            proc.terminate()
            assert proc.wait(timeout=70) == 0
    assert not (root / "pgdata/postmaster.pid").exists()
    assert not (root / "socket/api.ctl").exists()
    print("Read definitions and verified startup and shutdown without registering services")


if __name__ == "__main__":
    check(Path(sys.argv[1]).resolve(strict=True))
