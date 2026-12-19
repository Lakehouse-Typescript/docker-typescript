# docker-typescript

A TypeScript container engine for Linux. It provides a versioned Docker Engine
API, manages OCI images through registries, prepares container root filesystems,
and runs containers with the Open Container Initiative `runc` runtime.

[Quick start](#start-the-daemon) · [Development](#development) · [License](#license)


The Engine API contract is pinned in
[spec/engine-api-v1.57.yaml](spec/engine-api-v1.57.yaml). The daemon negotiates
API versions 1.40 through 1.57.

## Capabilities

- Pull and push OCI and Docker images through registries, including authenticated
  pulls and pushes, platform selection, digest verification, image inspection,
  multi-platform manifest summaries, in-toto build attestation inspection,
  history, tagging, filtered listing, shared layer sizes, search on Docker Hub,
  registry distribution inspection, tar image import, and removal.
  Removal prunes unreferenced parent images by default. Set `noprune=1` to keep
  them. Forced untagging preserves images still in use by containers.
- Build OCI images from Dockerfiles with tar, plain-text, HTTP, and Git contexts.
  The TypeScript builder supports parser directives, heredocs, build arguments,
  multi-stage targets, `RUN --network=default|none|host`, `RUN --mount` bind,
  cache, tmpfs, secret, and SSH mounts, `COPY` and `ADD` source exclusions,
  parent-path preservation, linked copies, octal and symbolic `--chmod` modes,
  `ADD --unpack`, Docker-compatible
  `.dockerignore` patterns, environment and image metadata instructions,
  progress streaming, and multiple image tags.
  Built images retain their base layers and record filesystem instructions as
  individual OCI layers. Metadata instructions appear in image history.
  Build `RUN` containers accept memory, swap, CPU, CPU-set, shared-memory, and
  extra-host settings from the Engine API.
  Bind mounts can source the build context, an earlier stage, or an image; their
  writes are discarded when the instruction completes. Cache mounts persist
  locally across builds, support shared, private, and locked access, and can be
  seeded from a context, stage, or image. Cache mount storage appears in build
  cache usage and prune results.
  The `rm` and `forcerm` options control intermediate `RUN` container retention.
  BuildKit h2c sessions provide secrets as temporary read-only files or RUN-only
  environment values and forward SSH agents through temporary Unix sockets.
  Build Engine API version 2 requests use the local Docker image output and can
  push named outputs or publish them by digest to registries.
  Repeated builds reuse matching Dockerfile instruction results. Cache records
  include the prior stage state, build arguments, runtime options, and selected
  context inputs for `COPY`, `ADD`, and context-backed bind mounts; matching files keep
  earlier build steps reusable as later inputs change. The `nocache=1` option
  requests a fresh build. Images produced by this builder can share matching
  complete results through `cachefrom` and OCI manifest annotations.
  `GET /system/df?type=build-cache&verbose=1` lists cached build states, and
  `POST /build/prune` supports ID, parent, type, description, age, and usage
  filters, along with reserved, maximum-used, and minimum-free byte targets.
- Export images as Docker-compatible tar archives with an OCI image layout, and
  load Docker or OCI archives into the local content store. OCI imports verify
  content digests and support multi-platform indexes and platform selection.
- Create containers from image layers, mount local volumes, bind mounts, and
  tmpfs paths, and manage container start, stop, restart, kill, pause, unpause,
  wait, log snapshots and follow streams with timestamps, time windows, and tail
  limits, rename, removal, filesystem archive upload and download, export,
  filesystem change and size inspection, process listing, resource stats, live CPU,
  memory, block I/O, and process limit updates, and container attach over
  upgraded TCP and WebSocket connections, with TTY sessions and terminal
  resizing.
  Resource statistics support cgroup v1 and v2, including previous CPU samples
  for streaming and two-sample requests.
- Configure `json-file`, `local`, `syslog`, `gelf`, `fluentd`, `splunk`, `awslogs`, `gcplogs`, `journald`, or `none` container logging with
  `HostConfig.LogConfig`. File drivers support rotation, compression, selected
  labels and environment variables, and non-blocking buffering. Attach can
  stream live output with the `none` driver. Syslog supports UDP, TCP, TLS, and
  Unix sockets, with a configurable local cache for reading logs. GELF supports
  TCP and compressed or uncompressed UDP messages with chunking. Fluentd supports
  TCP, TLS, Unix sockets, acknowledgments, and asynchronous delivery. Splunk
  supports batched HEC events, gzip, and TLS configuration. CloudWatch supports
  stream creation, batching, multiline events, and service metadata. Google
  Cloud Logging supports application default credentials and instance metadata. Installed
  logging plugins can receive Docker log streams and provide native log reads.
  Journald reads container logs from the host journal using `journalctl`.
- Inherit container mounts through `HostConfig.VolumesFrom`, with read-only and
  read-write access modes. Mount existing relative paths inside named volumes
  with `VolumeOptions.Subpath`.
- Use `HostConfig.VolumeDriver` as the default driver for container-created volumes.
- Install Docker v2 plugins from registries or local archives, review requested
  privileges, configure settings, and manage plugin enablement, upgrades, pushes,
  and removal. Run enabled plugins with `runc` and restart them after exits.
- Create and remove networks with Docker `NetworkDriver` plugins, allocate plugin
  endpoints, and connect them to container network namespaces through the plugin
  Join and Leave callbacks. Plugin-backed volumes use the `VolumeDriver` create,
  path, mount, unmount, and remove callbacks.
- Mount local images read-only, with optional image subpaths.
- Pass `HostConfig.Annotations` through to the OCI runtime.
- Apply `always`, `unless-stopped`, and `on-failure` restart policies with
  retry limits and exponential backoff.
- Run image-inherited and per-container health checks with `CMD` or `CMD-SHELL`
  probes, start-period and retry handling, timeout termination, bounded result
  logs, health events, and inspect and list status.
- Create new images from container snapshots with configuration, metadata changes,
  repository tags, author, and comment support. Commits retain parent layers and
  record filesystem changes, deletions, hard links, and extended attributes in
  a new OCI layer. Mounted paths and runtime-managed files are excluded.
- Run commands inside active containers through the Engine API exec endpoints,
  with Docker stream framing, upgraded interactive connections, TTY sessions,
  and terminal resizing.
- Map host character and block devices into containers with cgroup access rules,
  and inject CDI devices from JSON or YAML specs with device nodes, mounts,
  hooks, environment, supplementary groups, and network interfaces. Privileged
  containers share the host `/dev` tree.
- Report CDI specification directories and discovered CDI devices through the
  versioned `/info` response.
- Configure supplementary Linux groups and POSIX resource limits for container
  processes, along with process umask and OOM-killer score.
- Set per-device block I/O weights and read/write rate limits.
- Share host or container PID and IPC namespaces, and select host UTS and cgroup
  namespaces.
- Set network and IPC namespace-scoped kernel parameters for containers.
- Configure the `/dev/shm` size, disable its mount with `IpcMode=none`, and set
  container paths that are masked or read-only.
- Provide host, none, and bridge network modes, rootless networking through
  `slirp4netns`, published TCP or UDP ports, and local user-defined bridges with
  IPv4 and IPv6 IPAM. Bridges support dual-stack and IPv6-only
  networking. Bridge containers can join multiple bridge networks at
  creation time or through live connect and disconnect requests, with endpoint
  aliases, static IPv4 and IPv6 addresses, MAC settings, and gateway priority.
  Rootless containers share an isolated network namespace for bridges, DNS,
  and port forwarding. Live network changes retain published ports.
  Per-network endpoint links resolve aliases to linked containers for the
  querying container on that network. Custom bridges provide network-scoped A
  and AAAA records and forward external lookups to each container's configured
  upstream servers. The `--ipv6` daemon
  option enables IPv6 on the default bridge, including rootless networking.
  Rootless TCP and UDP ports can bind IPv4 or IPv6 host addresses on IPv4
  container networks. IPv6 host bindings use a local proxy, so containers see
  the proxy's source address.
- Support legacy default-bridge `HostConfig.Links` with `/etc/hosts` aliases,
  linked-container start dependencies, and Moby's environment-variable opt-in.
- Serve the Engine API over a Unix socket or an explicit TCP listener.
- Initialize a Swarm manager with SwarmKit-compatible CA and Dispatcher TLS
  endpoints. Join workers, renew node certificates, and report worker sessions
  and heartbeats. Managers balance eligible service tasks across ready local and
  worker nodes, and send task, service, secret/config, and network assignments
  over the authenticated Dispatcher channel. Workers create and recover task
  containers, report task state, and stop containers when assignments end.
  Update node settings, rotate join tokens,
  manage service lifecycle, and create, inspect, update, list, and remove
  secrets and configs. Replicated, global, and job services support placement
  constraints, restart-policy delays and retry limits, job concurrency and
  completion targets, task status, and service/task log endpoints.
  Rootful Swarm initialization provisions the default IPv4 ingress overlay, and
  service tasks attach to it by default. Tasks can use the predefined host
  network or attach to swarm-scoped bridge and overlay networks with service and
  user aliases. Assigned workers receive shared network IDs, IPAM settings,
  VXLAN IDs, and active data-path peers. Overlay endpoints use Linux VXLAN
  interfaces on each task host. Task inspection includes attached network
  addresses. Managers reserve cluster-wide IPv4 and IPv6 addresses for active
  tasks and service VIPs. Service names resolve to network-scoped VIPs by
  default, while `tasks.<service>` and DNSRR return task addresses. Ingress
  published ports route to running tasks on every node, with dynamic published
  ports allocated from 30000 through 32767. `PublishMode=host` publishes a port
  on the node running its task.
- Encrypt Swarm secret payloads at rest and omit secret data from API inspection
  and listing responses.
- Deliver Swarm secrets and configs into task containers as read-only files
  backed by host tmpfs, with Docker's default targets, custom file paths, modes,
  and image-resolved UID/GID ownership. Temporary files are reclaimed with the
  task container, and orphaned tmpfs directories are reclaimed during daemon
  recovery. Expand Go templates in task environment values, hostnames, mount
  paths and volume options, and render templated secret and config payloads
  with service, node, task, environment, secret, and config context.

The implemented API surface includes system authentication, version and info, container and
image listing and search, image pull, push, build, commit, inspection, archive
export and load, container filesystem archive operations, container lifecycle,
attach and exec streams, TTY allocation and resizing, process listing and stats,
container resource updates, restart policies, image and container pruning, system disk usage,
container health checks and status events, filtered container, image, and volume
event streams with restart intent on container exit events, filtered local volume
listing, pruning with disk usage accounting,
and bridge network create, inspect, filtered listing, prune, removal, connect,
and disconnect operations for local and swarm-scoped local bridge networks.
Plugin APIs cover registry and archive installation, privilege discovery, plugin
inspection and configuration, enablement, disablement, upgrade, push, removal,
VolumeDriver resource calls, and NetworkDriver network and endpoint lifecycle.
Swarm APIs include manager and node management, native CA certificate issuance,
worker join and Dispatcher assignments, encrypted secrets, configs, distributed
service task scheduling with context-aware Go templates and secret/config file
delivery, task status, and service/task logs.

## Requirements

- Linux
- Node.js 22.15 or newer
- Python 3 for Linux pseudo-terminal bridging, detached exec tracking, and filesystem attributes
- `runc`
- GNU `tar`
- GNU coreutils, including `cp`
- Git for remote Git contexts and BuildKit Git sources
- OpenSSH for Git sources that use SSH forwarding
- `slirp4netns` and `unshare` for rootless bridge networking
- `iproute2`, `nsenter`, `iptables`, and `ip6tables` for bridge networking
- `containerd` and `ctr` for the optional native snapshotter
- `zstd` for zstd-compressed image layers and exports

## Start the daemon

```sh
npm install
npm run build
node dist/cli.js --help
```

Start the development daemon on a private Unix socket:

```sh
node dist/cli.js --host unix:///tmp/docker-typescript.sock
```

Use a Docker Engine API client with the daemon:

```sh
DOCKER_HOST=unix:///tmp/docker-typescript.sock docker version
```

Build a Compose project with the TypeScript Dockerfile builder.

```sh
DOCKER_HOST=unix:///tmp/docker-typescript.sock DOCKER_BUILDKIT=0 COMPOSE_DOCKER_CLI_BUILD=0 docker compose build
```

Docker Buildx can build, load, and push images through the BuildKit connection.
The `dockerfile.v0` frontend reads contexts and Dockerfiles through the client
session and supports build arguments, labels, targets, registry credentials,
secrets, and SSH mounts. BuildKit follows stage dependencies, including forward
references and inherited `ONBUILD` instructions. Contexts can come from local files, stdin tar archives,
HTTP downloads, and Git repositories with branch, subdirectory, and checksum
options. Named build contexts support local directories, images, HTTP sources,
and Git repositories through `--build-context`. Use `docker buildx build --load -t example .` to load
an image or `docker buildx build --call=targets .` to list its stages.
OCI frontend images can be selected with a Dockerfile `# syntax=example/frontend:tag`
directive or the `BUILDKIT_SYNTAX` build argument. The gateway also accepts
`gateway.v0` requests and resolves named frontend contexts and registry credentials.
Buildx also supports stage outlines and filesystem or image archives through
`--call=outline`, `--output type=local,dest=./out`,
`--output type=tar,dest=./out.tar`, `--output type=oci,dest=./image.tar`, and
`--output type=docker,dest=./docker.tar`.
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
Registry and local cache exports can be reused by Docker TypeScript instances with
`--cache-to type=registry,ref=registry.example/cache:latest,mode=min` and
`--cache-from type=registry,ref=registry.example/cache:latest`.
For a client-side cache directory, use `--cache-to type=local,dest=./cache`
and `--cache-from type=local,src=./cache`. OCI manifests, OCI indexes, and
Docker manifest lists are supported for cache storage.
Cache exports support `compression=gzip|zstd|estargz|uncompressed`,
`compression-level`, and `force-compression=true` for converting existing layers.
Common `COPY`, `ADD`, `WORKDIR`, and `RUN` steps also support native BuildKit
cache graphs. The engine retains its own reusable cache records for other build paths.
Use `mode=max` to include intermediate instruction snapshots for subsequent builds.
Use `--cache-to type=inline --push -t registry.example/image:latest` to embed
cache records in the image config. Import them with
`--cache-from type=registry,ref=registry.example/image:latest`.
Inline cache uses the image exporter's compression settings and supports `min` mode.
Use `--sbom=true` to generate an SPDX attestation with the default BuildKit
scanner, or `--sbom=generator=<image>` to select a scanner image. Scanner images
receive the build result as a read-only source and write in-toto statements to
the designated output directory.
Use `docker buildx build --check .` to review Dockerfile checks.
BuildKit definitions can also use local, image, OCI layout, HTTP, and Git sources, file actions,
merge and diff operations, container execution, independent writable mount outputs,
bind and cache mounts,
temporary filesystems, secrets, and SSH agents. HTTP sources support checksum
verification, session authentication, and client uploads. SSH Git sources use
the forwarded agent and verify the server against supplied host keys or the
daemon user's known hosts.
OCI layouts can supply named build contexts and digest-addressed blobs through the
build session. Git sources can import pinned bundles from OCI layouts or registries
and export self-contained bundles with BuildKit's bundle checkout option.
Git source signature verification accepts OpenPGP public keys with `gpg` and
SSH public keys with `ssh-keygen`.
BuildKit solve requests can include source policies with allow, deny, and
convert rules. Policies can match source identifiers and attributes, including
wildcard and regular expression captures.

The default data directory is `~/.local/share/docker-typescript`. Set
`--data-root` to choose another location and `--runc-binary` to select an OCI
runtime executable. Add `--ipv6` to enable IPv6 on the default bridge network.
Set the default logging driver with `--log-driver` and repeat `--log-opt key=value`
to supply its options.
On shutdown, the daemon stops running containers. Containers with `always` or
`unless-stopped` restart policies resume when the daemon starts again. The daemon
also reconciles the state of containers left running after an interrupted exit.
CDI specifications are read from `/etc/cdi` and `/var/run/cdi`; rootless runs
also read the user CDI locations. Repeat `--cdi-spec-dir` to add directories.

### Native containerd snapshots

Connect to a local containerd socket to use its native snapshotter for container
root filesystems. The daemon and containerd share access to the snapshot directory.

```sh
node dist/cli.js \
  --containerd-address /run/containerd/containerd.sock \
  --ctr-binary ctr
```

The engine validates native snapshot access at startup and uses a namespace
derived from its data directory. Image metadata and content remain in the engine
data directory. Container snapshots persist across restarts and are released when
containers are removed. The native driver also supports multi-platform Buildx
`--load` into the local image store. Use the same containerd configuration when
restarting an engine with existing native containers.

TCP listeners use mutual TLS. Provide a CA certificate, server certificate, and
private key when choosing a `tcp://` address:

```sh
node dist/cli.js \
  --host tcp://0.0.0.0:2376 \
  --tls-ca-cert ./certs/ca.pem \
  --tls-cert ./certs/server-cert.pem \
  --tls-key ./certs/server-key.pem
```

## Local volume driver options

Local volumes accept Linux filesystem mount options through `DriverOpts`. The
`type`, `device`, and `o` options are passed to the host `mount` command when a
container first attaches the volume. For example, create an NFS-backed volume:

```sh
docker volume create \
  --driver local \
  --opt type=nfs \
  --opt o=addr=10.0.0.10,rw \
  --opt device=:/exports/app \
  app-data
```

For a temporary filesystem volume, use `type=tmpfs`, `device=tmpfs`, and mount
options such as `o=size=64m,mode=1777`.

## Development

```sh
npm run build
npm run typecheck
npm test
```

Run the rootless networking integration checks as an unprivileged Linux user.
They use the Docker CLI and BusyBox at `/usr/bin/busybox`. Set
`BUSYBOX_PATH` to use another executable.

```sh
DOCKER_TYPESCRIPT_ROOTLESS_TEST=1 npm test
DOCKER_TYPESCRIPT_ROOTLESS_TEST=1 DOCKER_TYPESCRIPT_COMPOSE_TEST=1 npm test
```

The second command also exercises Docker Compose when its CLI plugin is installed.

To exercise native snapshots with a private containerd instance, run the following
as an unprivileged Linux user with `containerd`, `ctr`, Docker Buildx, and BusyBox
installed. The check uses user and mount namespaces.

```sh
DOCKER_TYPESCRIPT_CONTAINERD_TEST=1 npm test
```

## License

Apache License 2.0. See [LICENSE](LICENSE) and
[THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
