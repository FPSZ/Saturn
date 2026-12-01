import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

// Construct historical or malformed manifests independently of the current backup writer.
export async function writeFixtureBackupManifest(database: string, manifest: object): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const marker = { version: 1, manifestSha256: createHash('sha256').update(bytes).digest('hex') };
  await writeFile(database + '.manifest.json', bytes);
  await writeFile(database + '.complete', JSON.stringify(marker) + '\n', 'utf8');
}
