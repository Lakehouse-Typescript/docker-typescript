import { writeFile } from 'node:fs/promises';

const readyPath = process.argv[2];
if (!readyPath) {throw new Error('A readiness path is required');}
await writeFile(readyPath, String(process.pid), { mode: 0o600 });
setInterval(() => undefined, 60_000);
