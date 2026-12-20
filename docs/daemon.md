# Run the daemon

On this page

- [Requirements](#requirements)
- [Start the daemon](#start-the-daemon)
- [Native containerd snapshots](#native-containerd-snapshots)
- [TCP listeners](#tcp-listeners)
- [Local volume driver options](#local-volume-driver-options)

## Requirements

- Linux
- Node.js 22.15 or newer
- Docker CLI for the client commands in this guide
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

Install the published package and check the command:

```sh
npm install --global docker-typescript
dockerd-ts --help
```

Start the daemon on a private Unix socket:

```sh
dockerd-ts --host unix:///tmp/docker-typescript.sock
```

Use a Docker Engine API client with the daemon:

```sh
DOCKER_HOST=unix:///tmp/docker-typescript.sock docker version
```

The default data directory is `~/.local/share/docker-typescript`. Use
`--data-root` to choose another location and `--runc-binary` to select an OCI
runtime executable. Add `--ipv6` to enable IPv6 on the default bridge network.
Set the default logging driver with `--log-driver` and repeat `--log-opt
key=value` to supply its options.

On shutdown, the daemon stops running containers. Containers with `always` or
`unless-stopped` restart policies resume when the daemon starts again. The
daemon also reconciles containers left running after an interrupted exit. CDI
specifications are read from `/etc/cdi` and `/var/run/cdi`. Rootless runs also
read the user CDI locations. Repeat `--cdi-spec-dir` to add directories.

See [Build images](builds.md) for Compose, Buildx, and cache workflows.

## Native containerd snapshots

Connect to a local containerd socket to use its native snapshotter for container root
filesystems. The daemon and containerd share access to the snapshot directory.

```sh
dockerd-ts \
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
dockerd-ts \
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
