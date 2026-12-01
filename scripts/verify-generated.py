"""Verify the generated validation tables match the runtime contracts."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile


def main():
    if os.environ.get('PYTHONUTF8') != '1':
        raise SystemExit('Set PYTHONUTF8=1')
    parser = argparse.ArgumentParser()
    parser.add_argument('--node', required=True)
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    schema = Path('packages/storage/src/schema.ts')
    (root / '.tmp').mkdir(exist_ok=True)
    output = Path(tempfile.mkdtemp(prefix='generated-consistency-', dir=root / '.tmp'))
    env = {**os.environ, 'PYTHONUTF8': '1', 'PYTHONDONTWRITEBYTECODE': '1', 'TEMP': str(root / '.tmp'), 'TMP': str(root / '.tmp')}
    subprocess.run([args.node, 'scripts/generate-validation.mjs', '--output-root', str(output)], cwd=root, env=env, check=True)
    print(f'Generated comparison evidence retained: {output}')
    if (root / schema).read_bytes() != (output / schema).read_bytes():
        raise SystemExit(f'Generated files are stale (working tree unchanged): {schema.as_posix()}')
    print('Generated validation tables match the runtime contracts')


if __name__ == '__main__':
    main()
