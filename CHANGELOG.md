# Changelog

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
