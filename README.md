# Docker TypeScript - Docker Engine API for Linux containers in Node.js

Connect the Docker CLI or a Node.js client to the TypeScript daemon through a Unix socket. The daemon supports Docker Engine API versions 1.40–1.57.

Node.js 22.15+ · [`docker-typescript` on npm](https://www.npmjs.com/package/docker-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/docker-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Connect the Docker CLI to a local daemon and check its API version. Use Linux, Node.js 22.15+, the Docker CLI and `runc`. The [host requirements](docs/daemon.md#requirements) list the system tools for each setup, including `iproute2` for bridge networks.

In one terminal, install and start the daemon. Use the `dockerd-ts` alias to select the TypeScript version if you also have Docker installed.

```sh
npm install --global docker-typescript
dockerd-ts --host unix:///tmp/docker-typescript.sock
```

In a second terminal, connect the Docker CLI to the same socket.

```sh
export DOCKER_HOST=unix:///tmp/docker-typescript.sock
docker version
```

Check the `Server` section for the daemon and API versions. In this terminal, `DOCKER_HOST` points both the Docker CLI and the Node.js example below at the same daemon. You can also [build a local image](docs/builds.md#build-a-local-image) here.

## Cloud logging

The daemon loads each cloud SDK when a container selects its log driver.
Install the matching packages alongside `docker-typescript`. For a global
daemon, add `--global` to the install command.

| Log driver | Install command |
| --- | --- |
| `awslogs` | `npm install @aws-sdk/client-cloudwatch-logs @aws-sdk/credential-provider-http @aws-sdk/credential-provider-imds` |
| `gcplogs` | `npm install google-auth-library gcp-metadata` |

When sharing a project with MongoDB 7.10, install `google-auth-library` and `gcp-metadata@^7.0.1` for `gcplogs`. Google Auth can install its own newer metadata dependency. Docker TypeScript 0.5.0 required version 9.3 or later and conflicted with the MongoDB driver.

## Connect to an existing daemon

Install the client with `npm install docker-typescript`. Save this as `version.mjs` and run `node version.mjs`. The script prints the API version from `DOCKER_HOST` or the default socket at `/var/run/docker.sock`.

```ts
import { DockerClient } from 'docker-typescript/client';

const docker = new DockerClient(
  process.env.DOCKER_HOST ? { host: process.env.DOCKER_HOST } : {},
);
console.log((await docker.version()).ApiVersion);
```

## Command line

Run `dockerd-ts --help` to see available options. Run `dockerd-ts --version` to check the installed version.

Use the `dockerd-ts` alias when you have another Docker daemon on your path. Check the socket and data directory options before starting a second instance. [Containerd](https://github.com/Lakehouse-Typescript/containerd-typescript) shows how content is organized by namespace.

[Client](docs/client.md) · [Daemon](docs/daemon.md) · [API contract](spec/engine-api-v1.57.yaml) · [Development](docs/development.md) · [Third-party notices](THIRD_PARTY_NOTICES)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `dockerd`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `dockerd-ts` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/dockerd-ts" --version
```
