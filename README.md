# Docker TypeScript — Linux container engine

Run Linux containers through the Docker Engine API with a daemon written in TypeScript. Choose an API version from 1.40 through 1.57 when connecting a client.

Node.js 22.15+ · [`docker-typescript` on npm][lh-pkg] · [Ecosystem][lh-hub]

[Quick start](#quick-start) · [Existing daemon](#connect-to-an-existing-daemon) · [Features](https://github.com/Lakehouse-Typescript/docker-typescript/blob/main/FEATURES.md) · [Guides](#guides) · [Development](#development) ·
[License](#license)

## Connect to an existing daemon

Run `npm install docker-typescript` in your project. Save the example as `version.mjs`
and run `node version.mjs` to print the daemon’s API version.
The default socket is `/var/run/docker.sock`. To connect to the daemon in the
[quick start](#quick-start), run `DOCKER_HOST=unix:///tmp/docker-typescript.sock node version.mjs`.

```ts
import { DockerClient } from 'docker-typescript/client';

const docker = new DockerClient(
  process.env.DOCKER_HOST ? { host: process.env.DOCKER_HOST } : {},
);
console.log((await docker.version()).ApiVersion);
```

For an embedded daemon, `await using engine = await startEngine(config)` scopes
the engine to its block. Explicit `engine.close()` and disposal share one shutdown promise.

## Quick start

The installed command is `dockerd`. Its aliases are `dockerd-ts` and `dockerd-typescript`.
Use `dockerd-ts` to select this daemon alongside a system Docker installation.

You need Linux, Node.js 22.15 or newer, the Docker CLI, and `runc`. Bridge
networking also requires `iproute2`. See the
[daemon guide](docs/daemon.md#requirements) for the full list of host tools.

Install the package and start the daemon on a local Unix socket. Keep this terminal open.

```sh
npm install --global docker-typescript
dockerd-ts --host unix:///tmp/docker-typescript.sock
```

In a second terminal, point the Docker CLI at the same socket for this command.

```sh
DOCKER_HOST=unix:///tmp/docker-typescript.sock docker version
```

Check the `Server` section of the output for the daemon version and API version.
Keep using the same `DOCKER_HOST` value when you [build a local image](docs/builds.md#build-a-local-image).

## Guides

- [Guide index](docs/index.md)
- [Docker Engine TypeScript client](docs/client.md)
- [Run the daemon](docs/daemon.md)
- [Build images](docs/builds.md), including Compose and Buildx
- [Capabilities](docs/capabilities.md)
- [Engine API contract](spec/engine-api-v1.57.yaml)

## Narrow caught errors

Import `isDockerApiError` from `docker-typescript` or
`docker-typescript/errors` to narrow a caught value. `isDockerApiError(error,
404)` checks the class and the exact `statusCode`. Pass several values to
handle a group, or just the error to match the whole class.

## Development

```sh
npm ci
npm run build
npm run typecheck
npm test
```

See [local development](docs/development.md) for rootless networking, Compose,
and native snapshot integration checks.

### Recover a local log

The recovery fixtures reopen a log with a torn final frame. They verify the
complete prefix and distinguish a partial tail from damage between two
complete records.

```sh
npm run build
node --test test/log-recovery.test.mjs
```

## License

Apache License 2.0. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).

[lh-pkg]: https://www.npmjs.com/package/docker-typescript
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
