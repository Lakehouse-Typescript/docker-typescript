# Local development

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](index.md)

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
[Run in rootless mode](daemon.md#run-without-root).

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

The daemon keeps parsed container, image, and volume metadata in memory.
Atomic file replacements refresh the cached view.
Use one daemon per data directory. Restart the daemon to load metadata edited
in place.

Run the listing benchmark to measure filtering, limits, and volume reference
checks. Each run verifies the returned IDs and their order. Pass an earlier
build's dist directory to compare both builds on the same records.

```sh
node scripts/benchmark-listings.mjs --records 1000
node scripts/benchmark-listings.mjs --baseline /path/to/previous/dist --only Running --only "Latest 10"
```

## Build context benchmarks

Run `node scripts/benchmark-build-context.mjs` after building. Pass
`--baseline /path/to/previous/dist` to alternate between two builds on
the same directory. Use `--files 10000` for a larger context.

The default context has 2,000 unrelated 1 KiB files. The benchmark measures
whole-image cache hits and uncached builds that copy two files. It also
tests literal names and a wildcard when BuildKit skips an unused stage.
It checks the output files and compares cache keys outside the timed
section. Times are medians over 11 runs after two warmups. They exclude
context transfer and extraction.

## Stream benchmarks

After building, run `node scripts/benchmark-streams.mjs` to measure attached
stdin, client log and exec decoding, and BuildKit gRPC reassembly. The script
uses in-memory streams and verifies the resulting bytes outside the timed
section. Compare medians using the same Node version on an idle machine.
The measurements exclude network, disk, and container runtime costs.

## Container log benchmarks

After building, run `node scripts/benchmark-logs.mjs`. To compare two builds,
pass the other build's `dist` directory as the first argument. The script
alternates the builds, checks the output bytes
and reports median elapsed and CPU times over 11 runs after two warmups.

The short-line workload replays 25,000 lines from a single write batch in
timestamped and plain formats. The 4 MiB case stresses a single record split across
many reads. The engine normally splits long lines into smaller records.
Both workloads include file reads and Docker framing. They exclude HTTP
and container startup.

The write benchmark sends an 8 MiB line in two writes. The first 16 KiB
starts a partial line. Timing covers opening the writer, writing both parts
and closing it. The benchmark reads back every byte after timing each run.

## Recover a local log

The recovery fixtures reopen a log with a torn final frame. They verify the
complete prefix and distinguish a partial tail from damage between two
complete records.

```sh
npm run build
node --test test/log-recovery.test.mjs
```
