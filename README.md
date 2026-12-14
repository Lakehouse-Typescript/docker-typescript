# docker-typescript

A TypeScript container engine for Linux. It provides a versioned Docker Engine
API, manages OCI images through registries, prepares container root filesystems,
and runs containers with the Open Container Initiative `runc` runtime.

The Engine API contract is pinned in
[spec/engine-api-v1.57.yaml](spec/engine-api-v1.57.yaml). The daemon negotiates
API versions 1.40 through 1.57.

## Capabilities

- Pull and push OCI and Docker images through registries, including authenticated
  pulls and pushes, platform selection, digest verification, image inspection,
  multi-platform manifest summaries, in-toto build attestation inspection,
  history, tagging, filtered listing, shared layer sizes, search on Docker Hub,
  registry distribution inspection, tar image import, and removal.
- Build OCI images from Dockerfiles with tar, plain-text, HTTP, and Git contexts.
  The TypeScript builder supports parser directives, heredocs, build arguments,
  multi-stage targets, `RUN --network=default|none|host`, `RUN --mount` bind,
  cache, tmpfs, secret, and SSH mounts, `COPY` and `ADD` source exclusions,
  parent-path preservation and linked copies, `ADD --unpack`, Docker-compatible
  `.dockerignore` patterns, environment and image metadata instructions,
  progress streaming, and multiple image tags.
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
  load image archives into the local content store.
- Create containers from image layers, mount local volumes, bind mounts, and
  tmpfs paths, and manage container start, stop, restart, kill, pause, unpause,
  wait, log snapshots and follow streams with timestamps, time windows, and tail
  limits, rename, removal, filesystem archive upload and download, export,
  filesystem change and size inspection, process listing, resource stats, live CPU,
  memory, block I/O, and process limit updates, and container attach over
  upgraded TCP and WebSocket connections, with TTY sessions and terminal
  resizing.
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
  repository tags, author, and comment support.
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
  IPv4 and IPv6 IPAM. Rootful bridges support dual-stack and IPv6-only
  networking. Rootful bridge containers can join multiple bridge networks at
  creation time or through live connect and disconnect requests, with endpoint
  aliases, static IPv4 and IPv6 addresses, MAC settings, and gateway priority.
  Rootless containers can connect to and disconnect from the default bridge
  while running, retaining their published ports when they reconnect.
  Per-network endpoint links resolve aliases to linked containers for the
  querying container on that network. Custom bridges provide network-scoped A
  and AAAA records and forward external lookups to each container's configured
  upstream servers. The `--ipv6` daemon
  option enables IPv6 on the default bridge, including rootless networking
  through `slirp4netns`.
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
- Python 3 for Linux pseudo-terminal bridging
- `runc`
- GNU `tar`
- `slirp4netns` for rootless bridge networking
- `iproute2`, `nsenter`, `iptables`, and `ip6tables` for host bridge networking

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

The default data directory is `~/.local/share/docker-typescript`. Set
`--data-root` to choose another location and `--runc-binary` to select an OCI
runtime executable. Add `--ipv6` to enable IPv6 on the default bridge network.
CDI specifications are read from `/etc/cdi` and `/var/run/cdi`; rootless runs
also read the user CDI locations. Repeat `--cdi-spec-dir` to add directories.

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

## License

Apache License 2.0. See [LICENSE](LICENSE) and
[THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
