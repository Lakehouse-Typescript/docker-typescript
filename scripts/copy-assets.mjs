import { copyFile, mkdir } from 'node:fs/promises';

await mkdir('dist/containers', { recursive: true });
await copyFile('src/containers/console-bridge.py', 'dist/containers/console-bridge.py');
await mkdir('dist/swarm', { recursive: true });
await copyFile('src/swarm/swarmkit.proto', 'dist/swarm/swarmkit.proto');
