"""Verify a fresh workspace snapshot with the selected pnpm and Node toolchain."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pnpm', required=True, type=Path)
    args = parser.parse_args()
    if os.environ.get('PYTHONUTF8') != '1':
        parser.error('Set PYTHONUTF8=1')
    root = Path(__file__).resolve().parent.parent
    destination = Path(tempfile.mkdtemp(prefix='frozen-', dir=root / '.tmp'))
    pnpm = str(args.pnpm.resolve())
    env = {**os.environ, 'SATURN_PNPM': pnpm}
    workspace = json.loads(subprocess.check_output(
        ['node', 'scripts/workspace-packages.mjs'], cwd=root, env=env, encoding='utf-8',
    ))
    for name in ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'vitest.config.ts']:
        shutil.copy2(root / name, destination / name)
    for directory in ['scripts', 'tests', *workspace]:
        shutil.copytree(root / directory, destination / directory, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns('node_modules', 'dist', '__pycache__'))
    print(f'Clean workspace: {destination}', flush=True)
    subprocess.run([pnpm, 'install', '--frozen-lockfile', '--store-dir', str(root / '.pnpm-store'), '--state-dir', str(root / '.tmp/pnpm-state')], cwd=destination, check=True, env=env)
    subprocess.run(['node', 'scripts/verify-all.mjs', '--clean-install'], cwd=destination, check=True, env=env)
    print('Clean frozen install, build, typecheck, boundaries and independent Host/CLI passed', flush=True)


if __name__ == '__main__':
    main()
