# Local development

```sh
npm run build
npm run typecheck
npm test
```

Run the rootless networking integration checks as an unprivileged Linux user. They use
the Docker CLI and BusyBox at `/usr/bin/busybox`. Set `BUSYBOX_PATH` to use another
executable.

```sh
DOCKER_TYPESCRIPT_ROOTLESS_TEST=1 npm test
DOCKER_TYPESCRIPT_ROOTLESS_TEST=1 DOCKER_TYPESCRIPT_COMPOSE_TEST=1 npm test
```

The second command also exercises Docker Compose when its CLI plugin is installed.

To exercise native snapshots with a private containerd instance, run the following as an
unprivileged Linux user with `containerd`, `ctr`, Docker Buildx, and BusyBox installed.
The check uses user and mount namespaces.

```sh
DOCKER_TYPESCRIPT_CONTAINERD_TEST=1 npm test
```
