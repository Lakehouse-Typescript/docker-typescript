# Run the daemon

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](index.md)

On this page

- [Requirements](#requirements)
- [Start the daemon](#start-the-daemon)
- [Read daemon events](#read-daemon-events)
- [Run in rootless mode](#run-without-root)
- [Networks and ports](#networks-and-ports)
- [Swarm](#swarm)
- [Native containerd snapshots](#native-containerd-snapshots)
- [TCP listeners](#tcp-listeners)
- [Local volume driver options](#local-volume-driver-options)

## Requirements

- Linux
- Node.js 22.15 or newer
- Docker CLI for the client commands in this guide
- Python 3 for Linux pseudo-terminal bridging, detached exec tracking, filesystem attributes, and isolated networking
- `nsenter` for entering rootful container network namespaces
- `runc`
- GNU `tar`
- GNU coreutils, including `cp`
- `flock` from util-linux for exclusive data-directory access
- Git for remote Git contexts and BuildKit Git sources
- OpenSSH for Git sources that use SSH forwarding
- `slirp4netns` and `unshare` for rootless bridge networking
- `newuidmap` and `newgidmap` for rootless containers with several users. Debian and Ubuntu have them in the `uidmap` package
- `iproute2`, `nsenter`, `iptables`, `ip6tables`, `iptables-restore`, and `ip6tables-restore` for bridge networking
- `containerd` and `ctr` for the optional native snapshotter
- `zstd` for zstd-compressed image layers and exports

## Start the daemon

Install the published package and check the command:

```sh
npm install --global docker-typescript
dockerd --help
```

Start the daemon on a private Unix socket:

```sh
dockerd --host unix:///tmp/docker-typescript.sock
```

Use a Docker Engine API client with the daemon:

```sh
DOCKER_HOST=unix:///tmp/docker-typescript.sock docker version
```

The daemon uses a private `.dts-*.key` file beside the socket to coordinate
startup and reclaim sockets after a crash.

The default data directory is `~/.local/share/docker-typescript`. Use
`--data-root` to choose another location and `--runc-binary` to select an OCI
runtime executable. Add `--ipv6` to enable IPv6 on the default bridge network.
For `docker run --init`, install `docker-init` or `tini`, or select an executable
with `--init-path`.
Set the default logging driver with `--log-driver` and repeat `--log-opt
key=value` to supply its options.

The daemon reports a startup warning if the `ip` command is absent.
Install `iproute2` and add `ip` to `PATH` to enable bridge networking.

On shutdown, the daemon stops running containers. Containers with `always` or
`unless-stopped` restart policies resume when the daemon starts again. The
daemon also reconciles containers left running after an interrupted exit. CDI
specifications are read from `/etc/cdi` and `/var/run/cdi`. Rootless runs also
read the user CDI locations. Repeat `--cdi-spec-dir` to add directories.

See [Build images](builds.md) for Compose, Buildx, and cache workflows.

The daemon tracks kernel OOM kills through Linux cgroup counters. Systemd 259
and later retain scope counts through exit. On earlier systemd releases, the
daemon uses a dedicated child slice to retain the hierarchical kernel count
when cgroup v2 accounting is available. The slice is removed when the
container exits. If slice creation fails, the daemon continues
tracking the live cgroup counter.

Rootless system information reflects the controllers available to the daemon's
cgroup. On systems using cgroupfs, a rootless daemon lets runc choose the
default cgroup path. Set `--cgroup-parent` to select a delegated parent.
Container creation and resource updates report Docker-compatible
warnings for requested memory limits or reservations outside the host’s capabilities.
Memory limits and reservations start at 6 MiB. A swap limit can be supplied
with a memory limit when creating a container or independently during an update.
For a new container, the default combined memory and swap limit is twice the
memory limit when swap controls are available.

## Read daemon events

Use `docker events` or `GET /events` to watch the daemon. If a connection
stops accepting writes, the daemon queues up to 1 MiB of matching live events
for that reader. A larger backlog closes that stream, including during a burst.

Reconnect with `since` set to the last timestamp you received. The daemon
keeps the latest 512 public events in memory across all event types. Replay
includes the starting timestamp, so allow for duplicates. If you fall behind
that history or the daemon restarts, check current resource state again.

## Container security defaults

Containers start with a seccomp profile and with `no-new-privileges` enabled. Docker leaves
`no-new-privileges` off, so programs that gain privileges through setuid binaries, such as `sudo`, need it
turned off here:

```sh
docker run --security-opt no-new-privileges=false example
```

The daemon also accepts `seccomp=unconfined`, `seccomp=<profile.json>`, `apparmor=<profile>`,
`writable-cgroups=true`, and `label=disable`. The older `name:value` form also works. It rejects unknown options and SELinux labels.

`host-gateway` in `--add-host` stands for the gateway of the default bridge network. A rootless daemon keeps containers
away from services on the host's loopback and bridge addresses, so use another address of the host to reach them.

<a id="run-without-root"></a>

## Run in rootless mode

Start the daemon as an ordinary user. It creates a user namespace in which that user is root, so root in a
container has the rights of the daemon user on the host.

Other users in containers, such as the ones that `--user`, `USER`, or `COPY --chown` select, need subordinate IDs. Most
distributions assign them when they create a user. Check the entries for your user:

```sh
grep "^$(id -un):" /etc/subuid /etc/subgid
```

If there are none, add a range and restart the daemon:

```sh
sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "$(id -un)"
```

When subordinate IDs are absent or `--no-subordinate-ids` is set, containers run only as root. The daemon reports this when it
starts. It then keeps the file owners that an image asks for in a file next to each root filesystem. A data directory
from such a daemon can move on to subordinate IDs. The other direction is refused, because the files already belong to
subordinate users.

An ordinary user embedding `startEngine()` keeps the program in its own namespaces.
In this mode containers run as root with private IPC. Use a separately launched daemon for `--ipc container:<name>`.

Containers of a daemon that was killed keep running, and the next daemon takes them over. Stop them before you switch
between the two modes.

Use a user namespace to remove a data directory that contains files owned by subordinate users.
The namespace supplies the required ownership mapping.

```sh
unshare --user --map-root-user --map-auto rm -rf ~/.local/share/docker-typescript
```

Use a rootful daemon for network driver plugins, a shared Swarm ingress network or device nodes in image layers.

## Networks and ports

Published ports accept ranges, such as `-p 8000-8010:80`, and IPv6 addresses, such as `-p '[::1]:8080:80'`. By
default, a rootless daemon publishes on IPv4 and IPv6, and a rootful daemon on IPv4.

`docker network rm` deletes only bridges that the daemon created. A bridge of your own that a network uses through
`com.docker.network.bridge.name` stays. Networks that only stopped containers use count as unused for `docker network rm`
and `docker network prune`, as in Docker. Such a container starts again once a network with the same name exists, or after
`docker network disconnect` has removed the missing network from it.

Containers can share the network of another container with `--network container:<name>`. They then use its hostname, its
`/etc/hosts`, and its DNS servers. `--pid container:<name>` and `--ipc container:<name>` share the other namespaces.

## Swarm

`docker swarm`, `docker service`, `docker stack`, `docker node`, `docker secret`, and `docker config` work in both rootless and
rootful modes. The manager is a single node, and other nodes join it as workers.

- Updates and rollbacks follow `--update-*` and `--rollback-*`: a few tasks at a time, with a delay, a monitoring time, and
  the chosen action after a failure.
- A failed or unhealthy task is replaced under its restart policy, and `docker service ps` shows the earlier ones.
- Draining a node moves its tasks: each new task starts when the old one has ended. After a 15-second gap in a node’s
  heartbeats, its tasks start on other nodes. A manager that restarts within that time finds the tasks of its workers
  unchanged, and learns what happened to them meanwhile.
- Workers receive the registry credentials of `--with-registry-auth`.
- `docker service logs` collects logs from reachable nodes and names any unreachable ones.
  Nodes retain containers and logs for completed tasks while `docker service ps` lists those tasks.
- Overlay networks take their subnets from `--default-addr-pool`, or from `10.0.0.0/8`.
- `docker swarm init --force-new-cluster` keeps services, secrets, workers, and join tokens, and takes over new addresses.
- With `--autolock`, a restarting manager pauses tasks until `docker swarm unlock`.
- `docker swarm leave` removes the containers and networks of the swarm from the node.

Services get a virtual IP address on each of their networks. Containers on another node reach it only when bridged traffic
passes through the packet filter. Run this on every node with root:

```sh
sudo modprobe br_netfilter
sudo sysctl net.bridge.bridge-nf-call-iptables=1
```

Rootless overlay networks operate within a single node. Use a rootful daemon for cross-node overlays. The rootless daemon listens on
the published ports of services and spreads the connections over the tasks on its node. A rootless worker publishes ports
only with `mode=host`.

## Native containerd snapshots

Connect to a local containerd socket to use its native snapshotter for container root
filesystems. The daemon and containerd share access to the snapshot directory.

```sh
dockerd \
  --containerd-address /run/containerd/containerd.sock \
  --ctr-binary ctr
```

The engine validates native snapshot access at startup and uses a namespace derived from
its data directory. Image metadata and content remain in the engine data directory.
Container snapshots persist across restarts and are released when containers are
removed. The native driver also supports multi-platform Buildx `--load` into the local
image store. Use the same containerd configuration when restarting an engine with
existing native containers.

## TCP listeners

TCP listeners use mutual TLS. Provide a CA certificate, server certificate, and private
key when choosing a `tcp://` address:

```sh
dockerd \
  --host tcp://0.0.0.0:2376 \
  --tls-ca-cert ./certs/ca.pem \
  --tls-cert ./certs/server-cert.pem \
  --tls-key ./certs/server-key.pem
```

## Local volume driver options

Local volumes accept Linux filesystem mount options through `DriverOpts`. The `type`,
`device`, and `o` options are passed to the host `mount` command when a container first
attaches the volume. For example, create an NFS-backed volume:

```sh
docker volume create \
  --driver local \
  --opt type=nfs \
  --opt o=addr=10.0.0.10,rw \
  --opt device=:/exports/app \
  app-data
```

For a temporary filesystem volume, use `type=tmpfs`, `device=tmpfs`, and mount options
such as `o=size=64m,mode=1777`.

## Close an embedded daemon

For an embedded daemon, `await using engine = await startEngine(config)` scopes
the engine to its block. Explicit `engine.close()` and disposal share one shutdown promise.
