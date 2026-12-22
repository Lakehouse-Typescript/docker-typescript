# Docker Engine TypeScript client

`DockerClient` connects to the Docker Engine API through a Unix socket or an
HTTP or HTTPS endpoint. The default connection uses
`unix:///var/run/docker.sock`. Versioned requests use the package's Engine API
version, and `version()` reads the daemon's version details.

```typescript
import { DockerClient } from 'docker-typescript';

const docker = new DockerClient();
const engine = await docker.version();
console.log(engine.Version, engine.ApiVersion);

const container = await docker.containers.create({
  Image: 'alpine:3.20',
  Cmd: ['sh', '-c', 'echo ready; sleep 60'],
}, 'example');

await container.start();
console.log((await container.inspect()).State);
console.log((await container.logs({ stdout: true })).toString());

const command = await container.exec({ Cmd: ['echo', 'from exec'] });
const output = await command.start();
if (!Buffer.isBuffer(output)) {
  console.log(output.stdout.toString());
  console.log(output.stderr.toString());
}

await container.stop();
console.log(await container.wait());
await container.remove();
```

The `containers` resource also provides `list()` and `get()`. Container handles
provide `start()`, `inspect()`, `logs()`, `wait()`, `stop()`, `remove()`, and
`exec()`. Non-TTY exec output is separated into standard output and standard
error buffers. TTY exec output is returned as a buffer.

Pass `host`, `apiVersion`, `timeoutMs`, or `maxResponseBytes` to tune the
connection for a development engine, remote endpoint, or large response.
`DockerApiError` exposes the HTTP status and parsed response body when the
Engine returns an error.
