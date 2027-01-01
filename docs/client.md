# Docker Engine TypeScript client

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](index.md)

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
const { stdout, stderr, exitCode } = await command.run();
console.log(stdout.toString(), stderr.toString(), exitCode);

await container.stop();
console.log(await container.wait());
await container.remove();
```

The `containers` resource also provides `list()` and `get()`. Container handles
provide `start()`, `inspect()`, `logs()`, `wait()`, `stop()`, `remove()`, and
`exec()`. Use `run()` to collect both streams and the exit code in one call.
TTY commands combine both streams in `stdout`. The exit code is `null` while
the command is running or when the engine omits it.

With `start()`, non-TTY exec output is separated into standard output and standard
error buffers. TTY exec output is returned as a buffer. `logs()` returns standard
output and standard error in the order in which the container wrote them. Set
`stdout` or `stderr` to `false` to read one of them.

Pass `host`, `apiVersion`, `timeoutMs`, or `maxResponseBytes` to tune the
connection for a development engine, remote endpoint, or large response.

`timeoutMs` limits how long a request can stay idle and defaults to 30 seconds.
`wait()` and `exec.start()` last as long as the container process, so for them it
limits only the time to connect. Pass a signal to stop waiting earlier:

```typescript
await container.wait('not-running', { signal: AbortSignal.timeout(60_000) });
```

`stop()` adds a grace period to `timeoutMs`. The default is 10 seconds.
Set `timeoutSeconds` to match a container with a longer stop timeout.

Use `tls` to connect to an engine that requires mutual TLS, such as a
`dockerd-ts` [TCP listener](daemon.md#tcp-listeners):

```typescript
import { readFile } from 'node:fs/promises';

const remote = new DockerClient({
  host: 'tcp://engine.example.com:2376',
  tls: {
    ca: await readFile('certs/ca.pem'),
    cert: await readFile('certs/client-cert.pem'),
    key: await readFile('certs/client-key.pem'),
  },
});
```

`DockerApiError` exposes the HTTP status and parsed response body when the
Engine returns an error.

## Narrow caught errors

Import `isDockerApiError` from `docker-typescript` or
`docker-typescript/errors` to narrow a caught value. `isDockerApiError(error,
404)` checks the class and the exact `statusCode`. Pass several values to
handle a group, or just the error to match the whole class.
