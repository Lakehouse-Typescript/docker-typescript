# Docker TypeScript — Docker Engine API and Linux containers

Run Linux containers through a Docker Engine API daemon written in TypeScript. Use the Docker CLI or the Node.js client to connect over a Unix socket. The daemon supports API versions 1.40 through 1.57.

Node.js 22.15+ · [`docker-typescript` on npm](https://www.npmjs.com/package/docker-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/docker-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Use Linux, Node.js 22.15+, the Docker CLI and `runc`. For bridge networking, install `iproute2`. Check the [host requirements](docs/daemon.md#requirements) for your setup.

Install the package and start the daemon. The `dockerd-ts` alias selects the TypeScript implementation alongside a system Docker installation.

```sh
npm install --global docker-typescript
dockerd-ts --host unix:///tmp/docker-typescript.sock
```

In a second terminal, connect the Docker CLI to the same socket.

```sh
DOCKER_HOST=unix:///tmp/docker-typescript.sock docker version
```

The `Server` section lists the daemon and API versions. Keep the same `DOCKER_HOST` setting to [build a local image](docs/builds.md#build-a-local-image).

## Connect to an existing daemon

Install the client with `npm install docker-typescript`. Save this as `version.mjs` and run `node version.mjs`. The script prints the API version from `DOCKER_HOST` or the default socket at `/var/run/docker.sock`.

```ts
import { DockerClient } from 'docker-typescript/client';

const docker = new DockerClient(
  process.env.DOCKER_HOST ? { host: process.env.DOCKER_HOST } : {},
);
console.log((await docker.version()).ApiVersion);
```

[Client](docs/client.md) · [Daemon](docs/daemon.md) · [API contract](spec/engine-api-v1.57.yaml) · [Development](docs/development.md) · [Third-party notices](THIRD_PARTY_NOTICES)
