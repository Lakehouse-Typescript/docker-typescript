# Changelog

## Unreleased

### Data safety

- Reject unknown prune and list filters. A misspelled filter was ignored, so a prune could delete every unused object.
- Honor the `until` filter when pruning networks, and return the names of the deleted networks.
- Keep volumes that are in use when a removal is forced. Force now only ignores a missing volume.
- Keep an anonymous volume when a container that mounted it by name is removed with its volumes.
- Reject unknown bind modes. A misspelled `ro` was mounted read-write.
- Keep linked directories, such as `/lib` in images with a merged `/usr`, when a mount, an image volume, `WORKDIR`, `COPY`, or a
  later layer uses a path below them. They were replaced by empty directories, which left images without their libraries.
  Unpacked images from earlier versions are unpacked again.

### Container security and limits

- Apply `HostConfig.SecurityOpt`, which was ignored: `no-new-privileges`, `seccomp`, `apparmor`, `writable-cgroups`, and
  `label=disable`. Unknown options are errors. `no-new-privileges` stays on by default.
- Block namespace creation through `clone` and `clone3`, and block `io_uring`, in the default seccomp profile. Allow the system
  calls that belong to an added capability, such as `mount` with `SYS_ADMIN`.
- Limit `/dev/shm` to 64 MiB by default, and apply `--mount type=tmpfs` sizes and modes and all `--tmpfs` options.
- Accept the older `name:value` form of security options, and allow underscores in hostnames.
- Give every user write access to a tmpfs mount that has no directory in the image, as Docker does.
- Validate hostnames, environment entries, exposed ports, CPU limits, runtimes, volume and network names, and subnets.

### Docker compatibility

- Discard the image command when a container sets its own entrypoint, clear the entrypoint with `--entrypoint ""`, and merge
  image labels and volumes into the container configuration. A tmpfs mount replaces an image volume at the same path.
- Set `HOSTNAME`, and set `TERM` for terminals.
- Return exit code 127 for a missing exec command and 126 for one that cannot be executed.
- Match names with regular expressions, and image references by repository name. Include stopped containers in `status` filters.
- Keep tagged images in the image list when they have child images, and identify the image on the newest history entry.
- Report host configuration defaults, hostnames, command quoting, status ages, name conflicts, API version errors, version
  details, and log content types in the Docker form.
- Print the configured address when the daemon starts.
- Start the DNS service of a rootless container before its process, so that its first lookup succeeds.
- Resolve `host-gateway` in extra hosts.
- Show the first output of a container to clients that attach while it starts. `docker run` and `docker logs -f` could miss it.
- Deliver all output to attached clients before `--rm` removes the container, and remove the container when its start fails.
- Allow 60 seconds instead of 10 for the runtime to start a container on a busy host.
- Keep the reason of a failed start in `State.Error`, and keep runtime errors out of the container log.
- Report exec failures with the reason and exit code, apply `--privileged` to exec commands, and emit `exec_create`, `exec_start`,
  and `exec_die` events, including for detached commands.
- Continue `docker container prune` when a container changes meanwhile, and leave paused and restarting containers alone.
- Explain refused image pulls, images in use, and missing networks and volumes in the Docker form. A missing network no longer
  makes `docker run` pull the image.

### Builds

- Fix `docker images`, which crashed the Docker CLI when an image had build attestations.
- Support `docker builder prune`, `docker buildx prune`, and `docker buildx du`.
- Print only the image ID for `docker build -q`, show each step before its output, and report the applied tags.
- Exit with the code of a failed `RUN` command in classic builds. Buildx no longer reports errors in a Dockerfile as builder faults.
- Follow links inside the source image, and support wildcards, for `COPY --from`. Copy the target of a linked context source.
- Accept build contexts without tar padding, which the Docker CLI sends for Dockerfiles outside the context.

### TypeScript client

- Remove stream frame headers from `logs()` output.
- Let `wait()` and `exec.start()` last longer than `timeoutMs`, accept an `AbortSignal` for both, and extend the `stop()`
  timeout by its grace period.
- Attach exec output by default, and accept empty exec arguments.
- Add `tls` options for engines that use TLS.

## 0.2.0 — 2026-12-22

- Expands the Docker client and runtime APIs for container, image, network, BuildKit, and Swarm workflows.
- Adds runtime capability reporting, log access, resource controls, and recovery behavior.
- Keeps the daemon-reported version aligned with the npm package version.
- Updates client and daemon guides.

## 0.1.2

- Validate memory and reservation minimums and related swap limits using Docker's resource rules, including the default combined limit.
- Match Docker resource updates by ignoring null fields and skipping empty updates.
- Report rootless cgroup capabilities and memory-limit warnings, and finish terminal cleanup before returning startup failures.
- Isolate traffic between managed bridge networks and restore firewall rules at startup.
- Forward IPv4 ports published on loopback and all host addresses.
- Report platform details in image manifest summaries and inherit the host open-file limit by default.
- Check Swarm worker certificate identity before renewal and reject overlong Linux SSH socket paths.
- Include the daemon, build, and capability guides in the npm package.
