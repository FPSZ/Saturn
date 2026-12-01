"""Exercise an unpacked platform archive from outside the source checkout."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
from zipfile import ZipFile


def verify(archive, node, scenarios, core_only=False):
    # Keep socket paths below the POSIX sockaddr_un length limit.
    with tempfile.TemporaryDirectory(prefix='saturn-dist-') as temp:
        root = Path(temp)
        package = root / 'app'
        work = root / 'work'
        work.mkdir()
        with ZipFile(archive) as zip_file:
            unix_shim = zip_file.getinfo('saturn')
            unix_mode = unix_shim.external_attr >> 16
            if unix_shim.create_system != 3 or not (unix_mode & stat.S_IXUSR):
                raise RuntimeError('Archive is missing execute permission on the Unix launcher')
            zip_file.extractall(package)
        launcher = [node, str(package / 'saturn.mjs')]
        saturn_home = root / 'saturn-home'
        saturn_home.mkdir()
        env = {k: v for k, v in os.environ.items() if not k.startswith('SATURN_PROVIDER_') and k != 'NODE_PATH'}
        env['SATURN_ENABLE_REAL_PROVIDER_SMOKE'] = '0'
        env['SATURN_HOME'] = str(saturn_home)

        for shim in ('saturn', 'saturn.cmd', 'saturn.ps1'):
            if not (package / shim).is_file():
                raise RuntimeError(f'Missing CLI shim {shim} in archive')
        if node == 'node':
            if os.name == 'posix':
                (package / 'saturn').chmod(stat.S_IMODE(unix_mode))
                shim_command = [str(package / 'saturn'), 'help']
            else:
                shim_command = ['cmd.exe', '/d', '/c', 'saturn.cmd', 'help']
            shim_help = subprocess.run(shim_command, cwd=package, env=env, timeout=30, capture_output=True, check=True)
        for rel in (
            'plugins/saturn-plugin-ctf/package.json',
            'plugins/saturn-plugin-ctf/index.mjs',
            'plugins/saturn-plugin-ctf/src/board.mjs',
            'plugins/saturn-plugin-ctf/src/ledger.mjs',
            'plugins/saturn-plugin-ctf/src/server.mjs',
            'plugins/saturn-plugin-ctf/src/view.mjs',
            'plugins/saturn-plugin-ctf/src/platform/index.mjs',
            'plugins/saturn-plugin-ctf/src/platform/lease.mjs',
            'plugins/saturn-plugin-ctf/src/platform/http.mjs',
            'plugins/saturn-plugin-ctf/src/platform/ctfd.mjs',
            'plugins/saturn-plugin-ctf/src/platform/ctfplus.mjs',
            'plugins/saturn-plugin-ctf/src/platform/gzctf.mjs',
        ):
            if not (package / rel).is_file():
                raise RuntimeError(f'Missing bundled plugin file {rel} in archive')
        def command(*args, success=True, cwd=root):
            proc = subprocess.run([*launcher, *map(str, args)], cwd=cwd, env=env, capture_output=True,
                                  timeout=30, encoding='utf-8')
            if (proc.returncode == 0) != success:
                raise RuntimeError(f'{args[0]} exit {proc.returncode}: {proc.stderr[:500]}')
            return proc.stdout

        top_help = command('--help')
        if top_help != command('help') or top_help != command('-h') or 'saturn mcp' not in top_help:
            raise RuntimeError('Packaged CLI help aliases disagree')
        if node == 'node' and shim_help.stdout.decode('utf-8').replace('\r\n', '\n') != top_help:
            raise RuntimeError('Packaged shell shim help differs from the CLI')
        if command('help', 'mcp') != command('mcp', '--help'):
            raise RuntimeError('Packaged MCP help aliases disagree')
        if command('help', 'mcp', 'add') != command('mcp', 'add', '--help'):
            raise RuntimeError('Packaged MCP add help aliases disagree')
        if 'saturn mcp add' not in command('mcp', 'add', '--help'):
            raise RuntimeError('Packaged MCP add help is missing its usage')

        def cli(workspace, *args):
            return json.loads(command('cli', workspace, *args, '--json'))['result']

        def with_host(workspace, check, *args, cwd=root):
            with subprocess.Popen([*launcher, 'host', *map(str, args)], cwd=cwd, env=env, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, encoding='utf-8') as host:
                try:
                    with ThreadPoolExecutor(1) as pool:
                        ready = pool.submit(host.stdout.readline)
                        try:
                            line = ready.result(timeout=30)
                        finally:
                            if not ready.done():
                                host.kill()
                    try:
                        status = json.loads(line)
                    except json.JSONDecodeError as error:
                        raise RuntimeError('Packaged Host did not return a JSON ready response') from error
                    if not isinstance(status, dict) or status.get('ready') is not True:
                        raise RuntimeError('Packaged Host did not report readiness')
                    result = check()
                    cli(workspace, 'shutdown')
                    if host.wait(timeout=15):
                        raise RuntimeError('Packaged Host failed to stop')
                    return result
                finally:
                    if host.poll() is None:
                        host.kill()

        backup = root / 'backup' / 'runtime.sqlite'

        def initialize():
            workspace_id = cli(work, 'init')['workspaceId']
            pwd_status = json.loads(command('status', '--json', cwd=work))
            if not pwd_status.get('ok') or 'epoch' not in pwd_status.get('result', {}):
                raise RuntimeError('pwd-default status --json failed')
            cli(work, 'session', '--title', 'Packaged session')
            command('backup', work, backup, success=False)
            return workspace_id

        workspace_id = with_host(work, initialize, '--mode', 'default@1', cwd=work)
        command('backup', work, backup)
        command('restore', work, backup, success=False)
        (work / '.saturn').rename(work / '.saved-state')
        restored = json.loads(command('restore', work, backup))
        if (restored['eventCount'] <= 0
                or with_host(work, lambda: cli(work, 'init')['workspaceId'],
                             work, '--mode', 'default@1') != workspace_id):
            raise RuntimeError('Restore did not reproduce original workspace')
        dashed = root / '-workspace'
        dashed.mkdir()
        with_host(dashed, lambda: cli(dashed, 'status'), dashed.name, '--mode', 'default@1')

        plugin_results = {}
        if not core_only:
            subprocess.run([node, '--input-type=module', '-e',
                            'const { default: plugin } = await import(process.argv[1]); '
                            'if (plugin.id !== "ctf" || typeof plugin.setup !== "function") process.exit(1);',
                            (package / 'plugins/saturn-plugin-ctf/index.mjs').as_uri()],
                           cwd=root, env=env, timeout=30, check=True)
            ctf = with_host(work, lambda: cli(work, 'status'), work, '--mode', 'ctf@1',
                            '--allow-unsafe-sandbox-fallback')
            if (ctf.get('activeMode', {}).get('ref') != 'ctf@1'
                    or not any(plugin.get('id') == 'ctf' and plugin.get('status') == 'active'
                               for plugin in ctf.get('plugins', []))):
                raise RuntimeError('Packaged Host did not activate the bundled CTF mode')
            plugin_results['ctfMode'] = True
        checkout = Path(__file__).resolve().parent.parent
        if core_only or scenarios:
            subprocess.run([node, 'scripts/verify-release-compat.mjs', str(package)], cwd=checkout, env=env, check=True)
        if scenarios:
            vitest = [node, 'node_modules/vitest/vitest.mjs', 'run']
            release_env = {**env, 'SATURN_TEST_RELEASE': str(package)}
            timings_file = root / 'host-ready.json'
            subprocess.run([*vitest, 'tests/external-plugins.test.ts'], cwd=checkout,
                           env={**release_env, 'SATURN_TEST_HOST_READY_REPORT': str(timings_file)}, check=True)
            timings = json.loads(timings_file.read_text(encoding='utf-8'))
            if (timings.keys() != {'baseline', 'trustedExternalPlugin'}
                    or any(type(value) is not int or value <= 0 for value in timings.values())):
                raise RuntimeError('Invalid hostReadyMs in external plugin scenario report')
            print(f"hostReadyMs (ms): baseline={timings['baseline']}, "
                  f"trustedExternalPlugin={timings['trustedExternalPlugin']}", flush=True)
            subprocess.run([*vitest,
                            'tests/cli-single-agent.test.ts',
                            'tests/cli-mcp-approval.test.ts',
                            'tests/cli-team-tree.test.ts'],
                           cwd=checkout, env=release_env, check=True)
            plugin_results.update({
                'externalPlugins': {'trustedRegistrar': True, 'workspaceRejected': True,
                                    'sharedCordis': True, 'duplicateCordisRejected': True},
                'hostReadyMs': timings,
            })
        print(json.dumps({'archive': str(archive), 'startup': True, 'cli': True, 'backup': True,
                          'dashPrefixedWorkspace': True,
                          'restore': True, 'restoredEvents': restored['eventCount'], 'scenarios': scenarios,
                          **plugin_results}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    parser.add_argument('--node', default='node')
    checks = parser.add_mutually_exclusive_group()
    checks.add_argument('--core-only', action='store_true',
                        help='Exercise the launcher, default Host, CLI, backup, restore and database compatibility')
    checks.add_argument('--scenarios', action='store_true',
                        help='Run single-agent, MCP, team and external plugin CLI tests against the extracted release')
    args = parser.parse_args()
    verify(args.archive, args.node, args.scenarios, args.core_only)
