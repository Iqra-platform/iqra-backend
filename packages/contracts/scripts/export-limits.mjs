import { writeFile } from 'node:fs/promises';
import { limits } from '../limits.ts';

await writeFile(new URL('../generated/limits.json', import.meta.url), JSON.stringify(limits, null, 2) + '\n');
