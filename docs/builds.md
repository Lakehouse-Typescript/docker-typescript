# Build images

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](index.md)

On this page

- [Build a local image](#build-a-local-image)
- [Build with Compose](#build-with-compose)
- [Build with Buildx](#build-with-buildx)
- [Dockerfile rules](#dockerfile-rules)
- [Dockerfile checks](#dockerfile-checks)
- [Platforms and exports](#platforms-and-exports)
- [Build caches and attestations](#build-caches-and-attestations)

Use the daemon with Docker Compose or Buildx to build and export images. Set
`DOCKER_HOST=unix:///tmp/docker-typescript.sock` for the local socket in the
[daemon guide](daemon.md#start-the-daemon).

## Build a local image

With the [daemon running](daemon.md#start-the-daemon), create a small build
context. The image uses a file from the context and a scratch base.

```sh
context=$(mktemp -d)
printf '%s\n' 'FROM scratch' 'COPY message.txt /message.txt' > "$context/Dockerfile"
printf '%s\n' 'Hello from Docker TypeScript' > "$context/message.txt"

export DOCKER_HOST=unix:///tmp/docker-typescript.sock
DOCKER_BUILDKIT=0 docker build --tag example-message:local "$context"
docker image inspect --format '{{.Id}}' example-message:local
```

The final command prints the image ID. The build context is available at
`$context` for inspection.

## Build with Compose

Build a Compose project with the TypeScript Dockerfile builder.

```sh
DOCKER_HOST=unix:///tmp/docker-typescript.sock DOCKER_BUILDKIT=0 COMPOSE_DOCKER_CLI_BUILD=0 docker compose build
```

## Build with Buildx

Docker Buildx can build, load, and push images through the BuildKit connection.
The `dockerfile.v0` frontend reads contexts and Dockerfiles through the client
session and supports build arguments, labels, targets, registry credentials,
secrets, and SSH mounts. BuildKit follows stage dependencies, including forward
references and inherited `ONBUILD` instructions. Contexts can come from local files, stdin tar archives,
HTTP downloads, and Git repositories with branch, subdirectory, and checksum
options. Named build contexts support local directories, images, HTTP sources,
and Git repositories through `--build-context`. Use `docker buildx build --load -t example .` to load
an image or `docker buildx build --call=targets .` to list its stages. `docker buildx du` lists the build cache, and
`docker buildx prune` removes entries from it.
The built-in frontend handles stable `docker/dockerfile` syntax images such as
`docker/dockerfile:1` locally, skipping the image download. Other OCI
frontend images can be selected with a Dockerfile `# syntax=example/frontend:tag`
directive or the `BUILDKIT_SYNTAX` build argument. The gateway also accepts
`gateway.v0` requests and resolves named frontend contexts and registry credentials.
Buildx also supports stage outlines and filesystem or image archives through
`--call=outline`, `--output type=local,dest=./out`,
`--output type=tar,dest=./out.tar`, `--output type=oci,dest=./image.tar`, and
`--output type=docker,dest=./docker.tar`.

## Dockerfile rules

The builder checks the whole Dockerfile and finds the base images of the needed stages before it runs the first step. A
mistake in the last line stops the build at once.

`COPY` and `ADD` follow BuildKit:

- New files belong to root, or to the user of `--chown`. An existing target directory keeps its owner and mode.
- Links inside a copied directory are copied as links. A source that is itself a link is followed.
- A wildcard can match zero files. For example, `COPY package.json yarn.lock* ./` works with just `package.json`.
  The classic builder requires at least one matching source per `COPY`.
- Keep the destination type consistent. Copy files over files and directories over directories. The classic builder also allows a file to replace a directory and vice versa.
- Hard links, FIFOs, extended attributes, and the set-user-ID bits of files from other stages and images are kept.
- With `--link`, the copied files replace what the layers below have at the same path.

Variables from `--build-arg` count in `FROM` only when an `ARG` before the first `FROM` declares them.

Clients send only the files that a build uses. A rebuild after a change of other files starts from the cache.

A step runs again when something that it uses has changed: the files below it, its instruction, the variables in scope of a
`RUN`, or the content, owners, and modes of its sources. Changed labels, commands, exposed ports, timestamps, and secrets
preserve the cache for later steps. `ADD <url>` downloads the file on every build and compares its content.

Client proxy settings such as `HTTP_PROXY` and `NO_PROXY` reach `RUN` steps through the environment.
They stay out of the image, and cached steps remain reusable when those settings change.

`docker commit --change` and `docker import --change` accept `CMD`, `ENTRYPOINT`, `ENV`, `EXPOSE`, `HEALTHCHECK`, `LABEL`,
`ONBUILD`, `STOPSIGNAL`, `USER`, `VOLUME`, and `WORKDIR`. Variables expand, and a relative `WORKDIR` continues the one of
the image.

## Dockerfile checks

`docker build --check .` checks the build definition only and reports any problems. All other builds print them as warnings, also when the build
fails. The daemon knows the 22 checks of BuildKit, such as `UndefinedVar` and `SecretsUsedInArgOrEnv`.

Choose checks at the top of a Dockerfile:

```dockerfile
# check=skip=JSONArgsRecommended,StageNameCasing;error=true
FROM alpine:3.22
```

`skip` turns checks off, and `skip=all` turns all of them off. `error=true` fails the build on a warning, and
`experimental=all` turns on the checks that are off by default. `--build-arg BUILDKIT_DOCKERFILE_CHECK=...` takes precedence
over the line.

## Platforms and exports

Use `--platform linux/amd64,linux/arm64` with image, registry, or OCI exports
to build a multi-platform index. Local and tar outputs organize files by
platform. The `platform-split=false` option combines paths when they are unique.
Cross-platform `RUN` steps use registered Linux binary formats or an installed
`buildkit-qemu-*` executable on the daemon's `PATH`. BuildKit reports detected
platforms in its worker list.
Buildx can write multiple outputs in one build using repeated `--output` options.
Dockerfile HTTP downloads support `ADD --checksum=sha256:<digest>` for
content verification.
Image and OCI exports support SLSA provenance in `v1` and `v0.2` formats.
Use `--provenance=mode=min` for a concise record or
`--provenance=mode=max` to include the Dockerfile and build arguments.
Explicit provenance can also be written alongside local or tar output.

## Build caches and attestations

Registry and local cache exports can be reused by Docker TypeScript instances with
`--cache-to type=registry,ref=registry.example/cache:latest,mode=min` and
`--cache-from type=registry,ref=registry.example/cache:latest`. For a client-side cache
directory, use `--cache-to type=local,dest=./cache` and
`--cache-from type=local,src=./cache`. OCI manifests, OCI indexes, and Docker manifest
lists are supported for cache storage. Cache exports support
`compression=gzip|zstd|estargz|uncompressed`, `compression-level`, and
`force-compression=true` for converting existing layers. Common `COPY`, `ADD`,
`WORKDIR`, and `RUN` steps also support native BuildKit cache graphs. The engine retains
its own reusable cache records for other build paths. Use `mode=max` to include
intermediate instruction snapshots for subsequent builds. Use
`--cache-to type=inline --push -t registry.example/image:latest` to embed cache records
in the image config. Import them with
`--cache-from type=registry,ref=registry.example/image:latest`. Inline cache uses the
image exporter's compression settings and supports `min` mode. Use `--sbom=true` to
generate an SPDX attestation with the default BuildKit scanner, or
`--sbom=generator=<image>` to select a scanner image. Scanner images receive the build
result as a read-only source and write in-toto statements to the designated output
directory. Use `docker buildx build --check .` to review Dockerfile checks. BuildKit
definitions can also use local, image, OCI layout, HTTP, and Git sources, file actions,
merge and diff operations, container execution, independent writable mount outputs, bind
and cache mounts, temporary filesystems, secrets, and SSH agents. HTTP sources support
checksum verification, session authentication, and client uploads. SSH Git sources use
the forwarded agent and verify the server against supplied host keys or the daemon
user's known hosts. OCI layouts can supply named build contexts and digest-addressed
blobs through the build session. Git sources can import pinned bundles from OCI layouts
or registries and export self-contained bundles with BuildKit's bundle checkout option.
Git source signature verification accepts OpenPGP public keys with `gpg` and SSH public
keys with `ssh-keygen`. BuildKit solve requests can include source policies with allow,
deny, and convert rules. Policies can match source identifiers and attributes, including
wildcard and regular expression captures.
