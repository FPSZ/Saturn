import { randomInt } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

export function fixtureProcessEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(environment).filter(([name]) => !name.startsWith('SATURN_PROVIDER_')),
    ),
    SATURN_HOME: environment.SATURN_HOME?.trim() || path.resolve('.tmp/test-saturn-home'),
    SATURN_ENABLE_REAL_PROVIDER_SMOKE: '0',
  };
}

export async function listenLoopbackFixture(server: Server): Promise<AddressInfo> {
  // Windows assigned port 1720 in a failed run; fetch rejects that port before any HTTP request.
  for (let attempt = 0; attempt < 20; attempt++) {
    const error = await new Promise<NodeJS.ErrnoException | undefined>((resolve) => {
      const listening = () => {
        server.off('error', failed);
        resolve(undefined);
      };
      const failed = (error: NodeJS.ErrnoException) => {
        server.off('listening', listening);
        resolve(error);
      };
      server.once('error', failed);
      server.once('listening', listening);
      server.listen(randomInt(49152, 65536), '127.0.0.1');
    });
    if (!error) return server.address() as AddressInfo;
    if (error.code !== 'EADDRINUSE' && !(process.platform === 'win32' && error.code === 'EACCES'))
      throw error;
  }
  throw new Error('No local fixture port available');
}
