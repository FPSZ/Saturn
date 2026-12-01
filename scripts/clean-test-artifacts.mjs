import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const artifactDir = path.join(root, '.tmp', 'm0.2');
if (fs.existsSync(artifactDir)) {
  fs.rmSync(artifactDir, { recursive: true, force: true });
  console.log(`removed ${artifactDir}`);
} else {
  console.log(`no test artifacts at ${artifactDir}`);
}
