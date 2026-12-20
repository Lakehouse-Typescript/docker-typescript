# Changelog

## 0.1.2

- Match Docker resource updates by ignoring null fields and skipping empty updates.
- Isolate traffic between managed bridge networks and restore firewall rules at startup.
- Forward IPv4 ports published on loopback and all host addresses.
- Report platform details in image manifest summaries and inherit the host open-file limit by default.
- Check Swarm worker certificate identity before renewal and reject overlong Linux SSH socket paths.
- Include the daemon, build, and capability guides in the npm package.
