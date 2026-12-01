import { describe, expect, it } from 'vitest';
import { isUnsupportedUnixSocketFs, resolveHostEndpoint } from './endpoint.js';

const WSL_MOUNTS = [
  '/dev/sdc / ext4 rw,relatime 0 0',
  'C:\\134 /mnt/c 9p rw,noatime,aname=drvfs;path=C:\\;uid=1000 0 0',
  'E:\\134 /mnt/e 9p rw,noatime,aname=drvfs;path=E:\\;uid=1000 0 0',
  'drvfs /mnt/d drvfs rw,noatime 0 0',
].join('\n');

describe('endpoint', () => {
  it('uses a Windows named pipe on win32', () => {
    const result = resolveHostEndpoint('E:\\projects\\example-app', { platform: 'win32' });
    expect(result.endpoint).toBe(`\\\\.\\pipe\\saturn-${result.key}`);
  });

  it('uses .saturn/runtime.sock on native Linux filesystems', () => {
    const result = resolveHostEndpoint('/home/user/project', {
      platform: 'linux',
      tmpdir: '/tmp',
      mountsContent: WSL_MOUNTS,
    });
    expect(result.endpoint).toBe('/home/user/project/.saturn/runtime.sock');
  });

  it('falls back to tmpdir socket on WSL 9p/drvfs mounts', () => {
    const result = resolveHostEndpoint('/mnt/e/projects/example-app', {
      platform: 'linux',
      tmpdir: '/tmp',
      mountsContent: WSL_MOUNTS,
    });
    expect(result.endpoint).toBe(`/tmp/saturn-${result.key.slice(0, 32)}.sock`);
    expect(isUnsupportedUnixSocketFs('/mnt/e/projects/example-app', WSL_MOUNTS)).toBe(true);
    expect(isUnsupportedUnixSocketFs('/mnt/d/work', WSL_MOUNTS)).toBe(true);
    expect(isUnsupportedUnixSocketFs('/home/user/project', WSL_MOUNTS)).toBe(false);
  });

  it('falls back to tmpdir socket when default socket path exceeds Unix sun_path limit', () => {
    const deepRoot = '/tmp/' + 'a'.repeat(100);
    const result = resolveHostEndpoint(deepRoot, {
      platform: 'linux',
      tmpdir: '/tmp',
      mountsContent: WSL_MOUNTS,
    });
    expect(result.endpoint).toBe(`/tmp/saturn-${result.key.slice(0, 32)}.sock`);
  });
});
