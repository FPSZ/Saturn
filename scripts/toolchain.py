"""Resolve acceptance tools without binding the entry points to one workstation."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import json
import sys


def add_arguments(parser):
    parser.add_argument('--node', help='Node executable; overrides SATURN_NODE, PATH and project tools')
    parser.add_argument('--pnpm', help='pnpm executable; overrides SATURN_PNPM, PATH and project tools')


def satisfies(version, requirement):
    actual = tuple(int(x) for x in version.split('.'))
    for operator, text in re.findall(r'(>=|<=|>|<|=)?\s*(\d+(?:\.\d+){0,2})', requirement):
        expected = tuple(int(x) for x in text.split('.'))
        expected += (0,) * (3 - len(expected))
        if not {'>=': actual >= expected, '<=': actual <= expected, '>': actual > expected,
                '<': actual < expected, '=': actual == expected, '': actual == expected}[operator]:
            return False
    return True


def resolve(root: Path, args):
    manifest = json.loads((root / 'package.json').read_text(encoding='utf-8'))
    (root / '.tmp').mkdir(exist_ok=True)
    env = {**os.environ, 'PYTHONUTF8': '1', 'PYTHONDONTWRITEBYTECODE': '1',
           'TEMP': str(root / '.tmp'), 'TMP': str(root / '.tmp'),
           'COREPACK_HOME': str(root / '.tmp/corepack'),
           'SATURN_PYTHON': sys.executable, 'PNPM_HOME': str(root / '.tmp/pnpm-home'),
           'XDG_CACHE_HOME': str(root / '.tmp/cache'), 'npm_config_cache': str(root / '.npm-cache')}
    tools = {}
    for name in ('node', 'pnpm'):
        explicit = getattr(args, name, None) or env.get(f'SATURN_{name.upper()}')
        candidates = [explicit] if explicit else [shutil.which(name)]
        if not explicit:
            pattern = '.tools/node-*/node.exe' if name == 'node' else '.tmp/corepack/v1/pnpm/*/pnpm-native.exe'
            candidates += [str(path) for path in sorted(root.glob(pattern), reverse=True)]
        failures = []
        for candidate in dict.fromkeys(path for path in candidates if path):
            executable = shutil.which(candidate) or candidate
            try:
                output = subprocess.check_output([executable, '--version'], cwd=root, env=env, text=True, encoding='utf-8', stderr=subprocess.STDOUT).strip()
                match = re.fullmatch(r'v?(\d+\.\d+\.\d+)', output)
                if not match or not satisfies(match[1], manifest['engines'][name]):
                    raise ValueError(f'{output!r} does not satisfy {manifest["engines"][name]}')
                if name == 'pnpm' and f'pnpm@{match[1]}' != manifest['packageManager']:
                    raise ValueError(f'{output!r} differs from {manifest["packageManager"]}')
                tools[name] = Path(executable).resolve()
                print(f'{name}: {tools[name]} ({output})', flush=True)
                break
            except (OSError, ValueError, subprocess.CalledProcessError) as error:
                failures.append(f'{candidate}: {error}')
        else:
            raise SystemExit(f'No supported {name}. Use --{name} or SATURN_{name.upper()}. ' + '; '.join(failures))
        if name == 'node':
            env['PATH'] = str(tools[name].parent) + os.pathsep + env.get('PATH', '')
    env['SATURN_PNPM'] = str(tools['pnpm'])
    return tools['node'], tools['pnpm'], env
