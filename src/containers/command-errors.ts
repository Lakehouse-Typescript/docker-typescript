import { ImageEngineError } from '../images/errors.js';

/** The OCI runtime could not start a container. The message is the one of Docker, `runtimeMessage` the one of runc. */
export class RuntimeStartError extends ImageEngineError {
  readonly runtimeMessage: string;

  constructor(statusCode: number, runtimeMessage: string, options?: ErrorOptions) {
    super(statusCode, 'failed to create task for container: failed to create shim task: OCI runtime create failed: '
      + runtimeMessage.replace(/^runc run failed: /, 'runc create failed: '), options);
    this.name = 'RuntimeStartError';
    this.runtimeMessage = runtimeMessage;
  }
}

export type CommandStartFailure = Readonly<{ exitCode: 126 | 127; message: string }>;

/** Returns the last error that the OCI runtime wrote to its output, without the log prefix. */
export function runtimeErrorText(output: string): string {
  const lines = output.trim().split('\n');
  for (const line of [...lines].reverse()) {
    const message = /level=(?:error|fatal) msg=("(?:[^"\\]|\\.)*"|\S+)/.exec(line)?.[1];
    if (!message) {continue;}
    if (!message.startsWith('"')) {return message;}
    try {return JSON.parse(message) as string;}
    catch {return message.slice(1, -1);}
  }
  return lines.at(-1) ?? '';
}

/** Recognizes an OCI runtime message about a container command that is missing (127) or cannot be executed (126). */
export function commandStartFailure(output: string): CommandStartFailure | undefined {
  for (const line of output.split('\n')) {
    const match = /unable to start container process: .*?exec: "(?:[^"\\]|\\.)*": (.+)$/.exec(line.replaceAll('\\"', '"'));
    if (!match) {continue;}
    const reason = match[1]!;
    const exitCode = /executable file not found|no such file or directory/.test(reason) ? 127
      : /permission denied|is a directory|not a directory/.test(reason) ? 126 : undefined;
    if (exitCode === undefined) {continue;}
    const start = match[0].replace(/"$/, '');
    return { exitCode, message: start };
  }
  return undefined;
}

export function isRuntimeStartError<Value extends RuntimeStartError['statusCode']>(
  error: unknown, status: Value, ...others: Value[]
): error is RuntimeStartError & { readonly statusCode: Value };
export function isRuntimeStartError(error: unknown, ...statuses: RuntimeStartError['statusCode'][]): error is RuntimeStartError;
export function isRuntimeStartError(error: unknown, ...statuses: RuntimeStartError['statusCode'][]): error is RuntimeStartError {
  return error instanceof RuntimeStartError &&
    (statuses.length === 0 || statuses.includes(error.statusCode));
}
