import { copyFile, mkdir } from 'node:fs/promises';

await mkdir('dist/containers', { recursive: true });
await copyFile('src/containers/console-bridge.py', 'dist/containers/console-bridge.py');
await copyFile('src/containers/unix-datagram.py', 'dist/containers/unix-datagram.py');
await copyFile('src/containers/tty-supervisor.py', 'dist/containers/tty-supervisor.py');
await copyFile('src/containers/detached-exec-supervisor.py', 'dist/containers/detached-exec-supervisor.py');
await mkdir('dist/swarm', { recursive: true });
await copyFile('src/swarm/swarmkit.proto', 'dist/swarm/swarmkit.proto');
await mkdir('dist/daemon', { recursive: true });
await copyFile('src/daemon/buildkit.proto', 'dist/daemon/buildkit.proto');
await copyFile('src/daemon/buildkit-gateway.proto', 'dist/daemon/buildkit-gateway.proto');
await copyFile('src/daemon/buildkit-llb.proto', 'dist/daemon/buildkit-llb.proto');
