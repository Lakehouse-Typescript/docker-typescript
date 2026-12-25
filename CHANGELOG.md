# Changelog

## Unreleased

### Logs and attached clients

- Read only the end of a log for `docker logs --tail`, and read whole logs in small pieces. A large log could take all
  memory and end the daemon.
- Show every line with `docker logs -f` when the log is rotated and when the container ends. Lines were lost.
- Continue from the log to the live output with `logs=1` on attach without lost or repeated lines.
- Build when the default log driver of the daemon cannot be read, such as `none` or `syslog`. Each `RUN` failed.
- Send a line to a log driver once and whole. A line that came in two pieces became two messages.
- Pass output on to attached clients at once. An attached container prints much faster, and typed characters appear
  without a delay. A client that does not read slows its container down, but does not keep it from ending.
- Keep a container running when its log cannot be written, for example on a full disk. Its output blocked before.
- Keep the log readable after a crash of the daemon left half a record in it.
- Compress rotated logs while the container goes on.
- Drop only the lines that do not fit into `max-buffer-size` of a non-blocking log.

### Rootless daemon

- Run containers, exec commands, and build steps as any user when the daemon user has subordinate IDs in `/etc/subuid` and
  `/etc/subgid`. Files get their real owners. Before, only root worked. `--no-subordinate-ids` keeps the old mode. A data
  directory that has been used with subordinate IDs cannot go back to it.
- Start containers that publish several ports at once. They could fail with `EAGAIN`.
- Create overlay networks. They connect containers on one node.
- Start containers again after the host stopped without a warning.
- Publish ports on IPv6 addresses, and on IPv4 and IPv6 when no address is given.
- End the helper process of a daemon that does not start.

### Swarm

- Fix `docker swarm init`, which failed on fresh installs of 0.2.0 because of a dependency conflict. `selfsigned` is no longer
  a dependency.
- Fix `docker info`, `docker node ls`, `docker swarm join-token`, and other commands that failed with the Docker CLI.
- Update and roll back services step by step, with `--update-*`, `--rollback-*`, monitoring, and failure actions. Before, all
  tasks were replaced at once.
- Replace unhealthy tasks, count restarts per task, apply `--restart-*`, and keep a history for `docker service ps`.
- Move tasks away from drained and lost nodes, and place them by constraints, platform, resources, and free host ports. A
  task of a drained node ends before its replacement starts.
- Keep services, secrets, and workers with `docker swarm init --force-new-cluster`, which erased them. Refuse to remove the
  manager with `docker node rm --force`, which erased the whole swarm.
- Run tasks and answer workers again after `docker swarm unlock`.
- Take the subnets of overlay networks from `--default-addr-pool`. They could overlap networks of other nodes.
- Give services without a name one, and prefer an exact name over the beginning of an ID.
- Refuse service, secret, and node commands on workers.
- Keep registry credentials for tasks that start later, and pass them to workers.
- Serve published ports without root, and spread the connections over the tasks.
- Answer virtual IP addresses for containers on the same bridge when the host does not filter bridged traffic, and only for
  containers of the network.
- Deploy a stack again without errors, and remove its networks once the last tasks have left them. A network that a service
  uses can no longer be removed or pruned.
- Read `docker service logs` from all nodes, follow new tasks, and name the nodes that do not answer. The command failed before.
- Keep the tasks of workers when the manager restarts, and give a node 15 seconds to come back before it counts as down.
  Reports that a worker could not send arrive later.
- Start the other tasks of a node when one of them has no free address, no secret, or no usable network.
- Keep the logs of ended tasks on workers.
- Pause an update when its rollback fails, for example because another service has taken a port.
- Stop tasks on a worker while others are still pulling their images.
- Apply `--availability` of `docker swarm join`.
- Remove containers and networks of the swarm when a node leaves it, also while it still pulls an image.

### Data safety

- Keep a bridge of your own when a network that uses it is removed.
- Leave no volumes behind when the mount options of a new container are wrong.
- Refuse a mount at `/`.
- Keep links in a container from leading uploads, downloads, and mounts out of it. `docker cp` could write to files of the host.
- Keep here-documents, `COPY` targets, and a linked Dockerfile inside the image and the build context. A here-document with a
  path as its name could write to files of the host, and a build context could read them.
- Keep the owners and modes of image files in new volumes.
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
- Share the hostname, `/etc/hosts`, and DNS servers with `--network container:<name>`, also after a restart of either container.
- Support `--ipc container:<name>`.
- Limit `/dev/shm` to 64 MiB by default, and apply `--mount type=tmpfs` sizes and modes and all `--tmpfs` options.
- Accept the older `name:value` form of security options, and allow underscores in hostnames.
- Refuse FIFOs and devices as `/etc/passwd` and `/etc/group` of an image. They stopped the whole daemon.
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
- Report the operating system, cgroup driver, security options, component versions, and warnings in `docker info` and
  `docker version`.
- Report uncompressed image sizes, as Docker does, so images look larger than before. Count shared layers once in
  `docker system df`, and fill it in for older clients.
- List an image with several platforms once for each tag, and show digests with `docker images --digests`.
- Show exposed ports, and show no addresses and ports for stopped containers. Give the built-in networks real IDs.
- Treat networks that only stopped containers use as unused in `docker network rm` and `docker network prune`.
- Publish port ranges, and choose one free port for IPv4 and IPv6.
- Copy files with unusual names, links, and volumes with `docker cp`, with the owners that Docker sets.
- Accept archives with much padding, and stop reporting unpacked files as errors when `tar` ends before its input does.
- Start a stopped container again when a network with the name of its removed network exists.
- Show `docker logs --details`, keep log times in microseconds, and check log options as Docker does.
- Accept every query value but `0`, `no`, `false`, `none`, and the empty one as true, as Docker does. Other words were errors.
- Hide build containers from `docker ps`, and leave parent directories out of `docker diff` when only the daemon changed them.
- Join a relative `WORKDIR`, expand variables, and refuse other instructions in `docker commit --change` and `docker import --change`.
- Explain refused image pulls, images in use, and missing networks and volumes in the Docker form. A missing network no longer
  makes `docker run` pull the image.

### Builds

- Check the whole Dockerfile and find the base images before the first step runs, and print warnings also when a build fails.
- Support all 22 checks of BuildKit for `docker build --check`, with the `check` directive and `BUILDKIT_DOCKERFILE_CHECK`.
- Follow BuildKit in `COPY` and `ADD`: owners and modes of directories, links, hard links, extended attributes, set-user-ID
  bits, conflicts between files and directories, `--link`, and `--exclude`.
- Accept patterns that match nothing, such as `COPY package.json yarn.lock* ./`.
- Accept platforms without an operating system, such as `--platform=amd64`, file names with backslashes, and archives with
  absolute names.
- Stop the build when `COPY --from` has a variable in it or a flag has a value other than `true` or `false`.
- Fix `docker images`, which crashed the Docker CLI when an image had build attestations.
- Use the build cache where BuildKit does. A changed label, command, port, or later `ARG` ran the following steps again, and
  files with other timestamps ran `COPY` again. Files from other stages and bind mounts count by content.
- Pass the proxy settings of the client to `RUN`, without keeping them in the image or the cache.
- Fix `COPY`, which could fail with `Premature close` on a busy host.
- Give files from `ADD <url>` the mode 600 and the name in the URL, as Docker does.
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
