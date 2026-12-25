# docker-typescript

Node.js 22.15+ · [npm][lh-pkg] · [Ecosystem][lh-hub]

A Linux container engine with a Docker Engine API written in TypeScript.
The daemon supports API versions 1.40 through 1.57.

[Quick start](#quick-start) · [Guides](#guides) · [Development](#development) ·
[License](#license)

## Quick start

You need Linux, Node.js 22.15 or newer, the Docker CLI, and `runc`. Bridge
networking also requires `iproute2`. See the
[daemon guide](docs/daemon.md#requirements) for the full list of host tools.

Install the package and start the daemon on a local Unix socket:

```sh
npm install --global docker-typescript
dockerd-ts --host unix:///tmp/docker-typescript.sock
```

In another terminal, connect the Docker CLI:

```sh
DOCKER_HOST=unix:///tmp/docker-typescript.sock docker version
```

Follow [Build a local image](docs/builds.md#build-a-local-image) to test a
Dockerfile.

## Guides

- [Guide index](docs/index.md)
- [Docker Engine TypeScript client](docs/client.md)
- [Run the daemon](docs/daemon.md)
- [Build images](docs/builds.md), including Compose and Buildx
- [Capabilities](docs/capabilities.md)
- [Engine API contract](spec/engine-api-v1.57.yaml)

## Development

```sh
npm ci
npm run build
npm run typecheck
npm test
```

See [local development](docs/development.md) for rootless networking, Compose,
and native snapshot integration checks.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).

[lh-pkg]: https://www.npmjs.com/package/docker-typescript
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
