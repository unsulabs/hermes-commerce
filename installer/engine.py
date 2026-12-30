"""Prepare a private runtime in a fresh directory. Never distribute this tree."""
from pathlib import Path
import argparse
import os
import shutil
import subprocess
import tempfile


def prepare(dest, cache, compile_api=False):
    root = Path(__file__).resolve().parents[1]
    dest.mkdir(mode=0o700)
    for rel in ("package.json", "package-lock.json", "apps/api/package.json",
                "packages/contracts/package.json", "packages/domain/package.json",
                "db/runtime-grants.sql", "db/hermes-grants.sql", "scripts/offline.cjs", "scripts/desktop-import.mjs",

                "scripts/field/local-ticket.mjs", "scripts/field/ticket.mjs"):
        (dest / rel).parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(root / rel, dest / rel)
    shutil.copytree(root / "db/migrations", dest / "db/migrations", symlinks=True)
    modules = ("packages/contracts", "packages/domain", "apps/api")
    with tempfile.TemporaryDirectory() as home:
        env = dict(HOME=home, PATH=os.environ["PATH"], npm_config_cache=str(cache),
                   npm_config_userconfig=os.devnull, npm_config_globalconfig=str(Path(home) / "global"),
                   npm_config_logs_dir=home, npm_config_update_notifier="false")
        ci = ["npm", "ci", "--offline", "--ignore-scripts", "--no-fund", "--no-audit", "--workspace", "@carniceria/api"]
        if compile_api:
            shutil.copyfile(root / "tsconfig.base.json", dest / "tsconfig.base.json")
            for module in modules:
                shutil.copyfile(root / module / "tsconfig.json", dest / module / "tsconfig.json")
                shutil.copytree(root / module / "src", dest / module / "src")
            subprocess.run([*ci, "--include-workspace-root"], cwd=dest, env=env, check=True)
            for module in modules:
                subprocess.run([dest / "node_modules/.bin/tsc", "-p", module], cwd=dest, env=env, check=True)
                shutil.rmtree(dest / module / "src")
                (dest / module / "tsconfig.json").unlink()
            (dest / "tsconfig.base.json").unlink()
        else:
            for module in modules:
                shutil.copytree(root / module / "dist", dest / module / "dist", symlinks=True)
        subprocess.run([*ci, "--omit=dev"], cwd=dest, env=env, check=True)
    if (dest / "apps/client").exists() or (dest / "node_modules/typescript").exists():
        raise RuntimeError("Engine must contain runtime dependencies only")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dest", type=Path)
    parser.add_argument("--cache", type=Path, default=Path.home() / ".npm")
    parser.add_argument("--compile", action="store_true")
    args = parser.parse_args()
    prepare(args.dest.resolve(), args.cache.resolve(), args.compile)
