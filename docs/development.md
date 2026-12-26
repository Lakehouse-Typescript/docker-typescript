# Local development

```sh
npm run build
npm run typecheck
npm test
```

With the Docker CLI installed, run `npm run test:docker-cli` to check version and
info output, container and image listings, and the volume lifecycle against a
temporary daemon. Set `DOCKER_CLI_BIN` to use a different CLI executable.

Run `npm run test:docker-cli -- --containers` with `runc` and BusyBox installed to
also check image build, container run, logs, and exec through the Docker CLI. Set
`BUSYBOX_PATH` or `RUNC_BIN` to use a different executable location.

Run the rootless networking integration checks as an unprivileged Linux user. They use
the Docker CLI and BusyBox at `/usr/bin/busybox`. Set `BUSYBOX_PATH` to use another
executable.

```sh
DOCKER_TYPESCRIPT_ROOTLESS_TEST=1 npm test
DOCKER_TYPESCRIPT_ROOTLESS_TEST=1 DOCKER_TYPESCRIPT_COMPOSE_TEST=1 npm test
```

The second command also exercises Docker Compose when its CLI plugin is installed.

The rootless checks with several users need subordinate IDs for your user, as described in
[Run without root](daemon.md#run-without-root).

To exercise native snapshots with a private containerd instance, run the following as an
unprivileged Linux user with `containerd`, `ctr`, Docker Buildx, and BusyBox installed.
The check uses user and mount namespaces.

```sh
DOCKER_TYPESCRIPT_CONTAINERD_TEST=1 npm test
```

## Metadata benchmarks

Build the project and run the local metadata benchmark.

```sh
npm run build
node scripts/benchmark-metadata.mjs --records 1000 --iterations 30
```

The benchmark reports cold and warm lookup times, list times, concurrent
lookups, and update times. It creates and removes its own temporary data.
Use the same temporary filesystem and record count when comparing runs.

The daemon keeps parsed container and image metadata in memory and updates
its indexes after writes. Atomic file replacements refresh the cached view.
Use one daemon per data directory. Restart the daemon to load metadata edited
in place.

## Stream benchmarks

After building, run `node scripts/benchmark-streams.mjs` to measure attached
stdin, client log and exec decoding, and BuildKit gRPC reassembly. The script
uses in-memory streams and verifies the resulting bytes outside the timed
section. Compare medians using the same Node version on an idle machine.
The measurements exclude network, disk, and container runtime costs.
