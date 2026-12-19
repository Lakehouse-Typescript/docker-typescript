type Named = { name: string; description: string };
type Subrequest = {
  name: string; version: string; type: 'rpc'; description: string;
  opts: Named[] | null; inputs: Named[] | null; metadata: Named[]; refs: Named[] | null;
};

const metadata = (): Named[] => ['result.json', 'result.txt'].map((name) => ({ name, description: '' }));

export function unsupportedDockerfileCapability(value: string | undefined): string | undefined {
  const supported = new Set(['moby.buildkit.frontend.inputs', 'moby.buildkit.frontend.subrequests',
    'moby.buildkit.frontend.contexts', 'moby.buildkit.frontend.gitquerystring']);
  return value?.split(',').map((cap) => cap.split('+', 1)[0]!).find((cap) => cap && !supported.has(cap));
}

export function describeDockerfileSubrequests(): Readonly<Record<string, Buffer>> {
  const requests: Subrequest[] = [
    { name: 'frontend.outline', version: '1.0.0', type: 'rpc', description: 'List all parameters current build target supports',
      opts: [{ name: 'target', description: 'Target build stage' }], inputs: null, metadata: metadata(), refs: null },
    { name: 'frontend.targets', version: '1.0.0', type: 'rpc', description: 'List all targets current build supports',
      opts: [], inputs: null, metadata: metadata(), refs: null },
    { name: 'frontend.subrequests.describe', version: '1.0.0', type: 'rpc', description: 'List available subrequest types',
      opts: null, inputs: null, metadata: metadata(), refs: null },
  ];
  const rows = [['NAME', 'VERSION', 'DESCRIPTION'], ...requests.map((request) =>
    [request.name.slice('frontend.'.length), request.version, request.description])];
  const nameWidth = Math.max(...rows.map((row) => row[0]!.length)) + 1;
  const versionWidth = Math.max(...rows.map((row) => row[1]!.length)) + 1;
  const text = rows.map(([name, version, description]) => name!.padEnd(nameWidth) + version!.padEnd(versionWidth) + description).join('\n') + '\n';
  return { 'result.json': Buffer.from(JSON.stringify(requests, null, 2)), 'result.txt': Buffer.from(text), version: Buffer.from('1.0.0') };
}
