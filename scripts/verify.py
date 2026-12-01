"""Unified acceptance; offline install and no external model requests by default."""
import argparse
from contextlib import redirect_stdout
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import time

from toolchain import add_arguments, resolve


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_arguments(parser)
    parser.add_argument("--online", action="store_true", help="Allow frozen-install downloads; model smoke stays disabled in the unified entry")
    parser.add_argument("--output", type=Path, help="New or empty evidence directory (default: project .tmp)")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    evidence = prepare_output(root, args.output, parser)
    results = {"startedAt": utc_now(), "root": str(root), "python": platform.python_version(),
               "mode": "no-external-model", "offline": not args.online,
               "checks": []}
    env = acceptance_environment(os.environ)
    results["realProviderSmoke"] = env["SATURN_ENABLE_REAL_PROVIDER_SMOKE"]
    print(f"Evidence: {evidence}", flush=True)
    print(f"Mode: {results['mode']}; offline={results['offline']}; realProviderSmoke={results['realProviderSmoke']}", flush=True)
    # The resolver also launches version probes. Apply the mode before any child exists.
    os.environ.update(env)
    started = time.monotonic()
    with (evidence / "toolchain.log").open("w", encoding="utf-8") as log:
        try:
            with redirect_stdout(log):
                node, pnpm, env = resolve(root, args)
        except (OSError, SystemExit) as error:
            log.write(str(error) + "\n")
            results["checks"].append({"name": "toolchain", "exitCode": 1, "error": type(error).__name__,
                                      "seconds": round(time.monotonic() - started, 3), "log": str(log.name)})
            finish(evidence, results, 1)
            print(f"toolchain: exit 1; see {evidence / 'toolchain.log'}", flush=True)
            return 1
    results["checks"].append({"name": "toolchain", "exitCode": 0,
                              "seconds": round(time.monotonic() - started, 3), "log": str(evidence / "toolchain.log")})
    versions = """const fs = require('node:fs'); const Database = require('better-sqlite3');
const db = new Database(':memory:');
console.log(JSON.stringify({node:process.versions.node,
  ...Object.fromEntries(['typescript','vitest','prettier'].map(name =>
    [name,JSON.parse(fs.readFileSync('node_modules/'+name+'/package.json','utf8')).version])),
  sqlite:db.prepare('select sqlite_version() as version').get().version})); db.close();"""
    commands = [
        ("frozen-install" if args.online else "offline-frozen-install", [str(pnpm), "install", *([] if args.online else ["--offline"]), "--frozen-lockfile", "--store-dir", str(root / ".pnpm-store"), "--state-dir", str(root / ".tmp/pnpm-state")]),
        ("versions", [str(node), "-e", versions]),
        ("generated", [sys.executable, "-B", "scripts/verify-generated.py", "--node", str(node)]),
        ("verify-all", [str(node), "scripts/verify-all.mjs"]),
    ]
    for name, command in commands:
        code = run_check(name, command, root, env, evidence, results)
        if name == "versions" and code == 0:
            results["versions"] = json.loads((evidence / "versions.log").read_text(encoding="utf-8"))
        if code:
            finish(evidence, results, code)
            return code
    finish(evidence, results, 0)
    print("Acceptance passed.", flush=True)
    return 0


def acceptance_environment(environment):
    return {**environment, "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1",
            "SATURN_ENABLE_REAL_PROVIDER_SMOKE": "0"}


def prepare_output(root, output, parser):
    if output:
        evidence = output.resolve()
        if evidence.exists() and (not evidence.is_dir() or any(evidence.iterdir())):
            parser.error("--output must be a new or empty evidence directory")
        evidence.mkdir(parents=True, exist_ok=True)
    else:
        (root / ".tmp").mkdir(exist_ok=True)
        evidence = Path(tempfile.mkdtemp(prefix="acceptance-", dir=root / ".tmp"))
    return evidence


def run_check(name, command, root, env, evidence, results):
    print(f"Running {name}", flush=True)
    started = time.monotonic()
    entry = {"name": name, "command": command, "startedAt": utc_now(), "log": str(evidence / f"{name}.log")}
    with Path(entry["log"]).open("w", encoding="utf-8") as log:
        try:
            process = subprocess.run(command, cwd=root, env=env, stdout=log, stderr=subprocess.STDOUT, check=False)
            entry["exitCode"] = process.returncode
        except OSError as error:
            entry.update(exitCode=1, error=type(error).__name__)
            log.write(f"Unable to start {name}: {type(error).__name__}\n")
    entry["seconds"] = round(time.monotonic() - started, 3)
    results["checks"].append(entry)
    save(evidence, results)
    print(f"{name}: exit {entry['exitCode']}", flush=True)
    return entry["exitCode"]


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def save(evidence, results):
    (evidence / "results.json").write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def finish(evidence, results, code):
    results.update(finishedAt=utc_now(), exitCode=code, status="PASSED" if code == 0 else "FAILED")
    save(evidence, results)


if __name__ == "__main__":
    raise SystemExit(main())
