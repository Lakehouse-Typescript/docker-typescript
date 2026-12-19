export type Instance = { zone?: string; name?: string; id?: string };
export type GcpConfig = Readonly<{ project?: string; logCommand: boolean; instance?: Instance }>;
type Resource = { type: string; labels: Record<string, string> };
type Entry = { timestamp: string; jsonPayload: Record<string, unknown> };

export function parseGcpLogsConfig(options: Readonly<Record<string, string>>): GcpConfig {
  const instance = { ...(options['gcp-meta-zone'] ? { zone: options['gcp-meta-zone'] } : {}),
    ...(options['gcp-meta-name'] ? { name: options['gcp-meta-name'] } : {}),
    ...(options['gcp-meta-id'] ? { id: options['gcp-meta-id'] } : {}) };
  return { ...(options['gcp-project'] === undefined ? {} : { project: options['gcp-project'] }),
    logCommand: options['gcp-log-cmd'] === 'true', ...(Object.keys(instance).length ? { instance } : {}) };
}
