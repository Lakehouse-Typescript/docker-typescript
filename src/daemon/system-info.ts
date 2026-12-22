import { readFile } from 'node:fs/promises';
import { compareApiVersions } from '../engine/api-version.js';
import { detectCgroups } from '../containers/cgroup-capabilities.js';

export async function collectEngineSystemInfo(apiVersion: string, eventListeners: number): Promise<Record<string, unknown>> {
  const [cgroups, forwarding, bridgeIptables, bridgeIp6tables] = await Promise.all([
    detectCgroups(),
    readFile('/proc/sys/net/ipv4/ip_forward', 'utf8').catch(() => ''),
    readFile('/proc/sys/net/bridge/bridge-nf-call-iptables', 'utf8').catch(() => ''),
    readFile('/proc/sys/net/bridge/bridge-nf-call-ip6tables', 'utf8').catch(() => ''),
  ]);
  const info: Record<string, unknown> = {
    MemoryLimit: cgroups.memoryLimit,
    SwapLimit: cgroups.swapLimit,
    CpuCfsPeriod: cgroups.cpuCfs,
    CpuCfsQuota: cgroups.cpuCfs,
    CPUShares: cgroups.cpuShares,
    CPUSet: cgroups.cpuSet,
    PidsLimit: cgroups.pidsLimit,
    IPv4Forwarding: forwarding.trim() === '1',
    Debug: false,
    NFd: 0,
    OomKillDisable: cgroups.oomKillDisable,
    NGoroutines: 0,
    CgroupDriver: cgroups.driver,
    NEventsListener: eventListeners,
  };

  if (cgroups.version && compareApiVersions(apiVersion, '1.41') >= 0) {
    info.CgroupVersion = cgroups.version;
  }
  if (compareApiVersions(apiVersion, '1.50') < 0) {
    const legacyBridgeFields = compareApiVersions(apiVersion, '1.48') < 0;
    info.BridgeNfIptables = legacyBridgeFields && bridgeIptables.trim() === '1';
    info.BridgeNfIp6tables = legacyBridgeFields && bridgeIp6tables.trim() === '1';
  }
  if (compareApiVersions(apiVersion, '1.57') < 0 && cgroups.kernelMemory) {
    info.KernelMemory = true;
  }
  if (compareApiVersions(apiVersion, '1.52') < 0 && cgroups.kernelMemoryTCP) {
    info.KernelMemoryTCP = true;
  }
  return info;
}
