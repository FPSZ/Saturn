"""Copy current source into a new platform workspace without dependencies or credentials."""
import argparse
from pathlib import Path
import shutil
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--destination', type=Path, required=True)
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    destination = args.destination.resolve()
    if destination.exists():
        parser.error('destination must not exist')
    names = subprocess.check_output(['git', '-c', f'safe.directory={root.as_posix()}', 'ls-files',
                                     '--cached', '--others', '--exclude-standard', '-z'], cwd=root).decode().split('\0')
    destination.mkdir(parents=True)
    count = 0
    for name in names:
        source = root / name
        if not name or not source.is_file() or source.is_symlink() or name.startswith('.tmp/'):
            continue
        if source.name.startswith('.env') and source.name != '.env.example':
            continue
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        count += 1
    print(f'Copied {count} source files to {destination}; dependencies and credentials excluded')


if __name__ == '__main__':
    main()
