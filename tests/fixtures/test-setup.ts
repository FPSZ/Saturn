import { mkdirSync } from 'node:fs';
import path from 'node:path';

mkdirSync('.tmp', { recursive: true });
if (!process.env.SATURN_HOME?.trim()) {
  process.env.SATURN_HOME = path.resolve('.tmp/test-saturn-home');
}
mkdirSync(process.env.SATURN_HOME, { recursive: true });
